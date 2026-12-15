import { assert, assertEquals, assertRejects } from '@std/assert';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { config } from '#engine/config.ts';
import { canonicalJson } from '#engine/canonical.ts';
import {
  deviceIdentity,
  replayTransaction,
  transactionPayload,
  transactionSubmission,
} from '#engine/tenant/txns.ts';
import { deleteDevices, updateDeviceName } from '#engine/tenant/devices.ts';
import { hashToken } from '#engine/tenant/auth.ts';
import { validateUpload } from '#engine/tenant/e2ee.ts';
import {
  ownedDeviceGeneration,
  publicDeviceKeys,
} from '#engine/tenant/device-operations.ts';
import {
  AccountSnapshots,
  exportSessionAuthority,
} from '#engine/facade/accounts.ts';
import { OwnerControls } from '#engine/facade/ownership.ts';
import { readRoomRetirement } from '#engine/tenant/roaming-access.ts';
import type { DeviceCut } from '#engine/tenant/roaming-devices.ts';
import { roomRetirementReason } from '#engine/tenant/roaming-room-admission.ts';
import {
  other,
  type RoamingHttp,
  sides,
  withRoamingHttp,
} from './support/roaming-http.ts';
import { createRoom } from '#engine/room/create.ts';
import { finalizeBuilt } from '#engine/room/build.ts';
import { openRoom } from '#engine/room/index.ts';
import {
  exportRoomReplica,
  RoomReplicas,
  verifyReverseRoomAdmissions,
} from '#engine/facade/replication.ts';
import {
  exportReplicaRoom,
  importReplicaRoom,
  type ReplicaRoom,
} from '#engine/room/replica.ts';
import { quarantinedRoomOpening } from '#engine/room/replica-import.ts';
import { acceptLocal, sendLocal } from '#engine/room/ingest.ts';
import { setRoomHooks } from '#engine/room/hooks.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
  verifyJson,
} from '#engine/signing-primitives.js';
import { redact } from '#engine/eventid.ts';
import { getRulebook } from '#engine/rulebook/index.ts';
import type { KeyResolver } from '#engine/room/deps.ts';
import { project } from '#engine/server/project.ts';
import { registerRoom } from '#engine/server/registry.ts';
import { limits, nodeId } from './support/roaming-pair.ts';
import {
  LinkError,
  type LinkRecord,
  recordOf,
  type Stream,
  streamOf,
} from '#engine/facade/protocol.ts';
import { startHomeLinkWorker } from '#engine/facade/worker.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { facadeOperations } from '#root/api/admin/facade.ts';
import type { Database } from '#engine/store/db.ts';
import { Turso } from '#engine/store/ffi.ts';
import {
  authorityPublication,
  stableAuthorityEpoch,
} from '#engine/facade/authority-publication.ts';

async function login(f: RoamingHttp, side: typeof sides[number], id: string) {
  const staged = f.waitForStage(side);
  const pending = f.login(side, id);
  await Promise.race([staged, pending]);
  await f.transfer(side);
  const result = await pending;
  assertEquals(result.status, 200);
  assert(typeof result.body.access_token === 'string');
  return result.body.access_token;
}

Deno.test('public device generation requires the local node and incarnation', function publicDeviceGeneration() {
  const identity = { node: 'home', incarnation: 'current' };
  assertEquals(ownedDeviceGeneration({ ...identity }, identity, 42), 42);
  assertEquals(
    ownedDeviceGeneration({ ...identity, node: nodeId }, identity, 42),
    undefined,
  );
  assertEquals(
    ownedDeviceGeneration(
      { ...identity, incarnation: 'previous' },
      identity,
      42,
    ),
    undefined,
  );
});

Deno.test('roaming v3 stages wake only the changed stream once', async function scopedRoamingWake() {
  await withRoamingHttp(async function testScopedRoamingWake(f) {
    const id = 'WAKE';
    await login(f, 'home', id);
    // Login commits its cut; waiting for the peer is not a second change.
    const homeWake = { side: 'home' as const, streams: [f.streams.home] };
    assertEquals(f.wakes.splice(0), [homeWake]);
    assert(await updateDeviceName(f.home.tenant, 'alice', id, 'rename'));
    assertEquals(f.wakes.splice(0), [homeWake]);
    await f.transfer('home');
    await f.transfer('home');
    assertEquals(f.wakes, []);
  }, true);
});

Deno.test('roaming v3 settlement wakes its exact home stream before journal completion', async function inboundSettlementWake() {
  await withRoamingHttp(async function testInboundSettlementWake(f) {
    await login(f, 'edge', 'SETTLEMENT');
    const { hj, pairing } = f.pair;
    const { home, edge } = f.streams;
    const received = async () => (await hj.heads(nodeId, 'in', edge)).received;
    const applied = async () => (await hj.heads(nodeId, 'in', edge)).applied;
    const before = await applied();
    assert(
      await updateDeviceName(f.edge.tenant, 'alice', 'SETTLEMENT', 'edge edit'),
    );
    // The incoming edit makes the home sign the matching settlement in the
    // tenant commit.
    await f.receive('edge');
    const wanted = await received();
    assert(wanted.sequence > before.sequence);
    const wakes: Stream[][] = [];
    function changed(streams: readonly Stream[]) {
      wakes.push([...streams]);
    }
    function apply() {
      return f.cuts.home.apply(hj, edge, pairing, changed);
    }
    const finish = hj.finishTenantStage;
    const refused = new Error('journal completion refused');
    hj.finishTenantStage = function refuseCompletion() {
      return Promise.reject(refused);
    };
    try {
      assertEquals(await assertRejects(apply), refused);
      assertEquals(await applied(), before);
      assertEquals(wakes.splice(0), [[home]]);
    } finally {
      hj.finishTenantStage = finish;
    }
    assert(await apply());
    assertEquals(await applied(), wanted);
    assertEquals(await apply(), false);
    assertEquals(wakes, []);
  }, true);
});

Deno.test('roaming v3 worker delivers a settlement staged during publication without a poll', async function settlementDuringPublish() {
  await withRoamingHttp(async function testSettlementDuringPublish(f) {
    const id = 'WORKER_SETTLEMENT';
    await login(f, 'edge', id);
    await f.transfer('home');
    await f.transfer('edge');
    await f.transfer('home');
    const { hj, fj, pairing, client } = f.pair;
    const { home, edge } = f.streams;
    const before = (await fj.heads('home', 'in', home)).applied;
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const bootstrap = new Map((await hj.streams(nodeId, 'out')).map(
      ({ stream }) => [stream, Promise.withResolvers<void>()],
    ));
    const scopedPass = Promise.withResolvers<void>();
    const acknowledged = Promise.withResolvers<void>();
    const failure = Promise.withResolvers<unknown>();
    const deliveries: LinkRecord[] = [];
    let scoped = false;
    let publishPasses = 0;
    const worker: ReturnType<typeof startHomeLinkWorker> = startHomeLinkWorker({
      client: {
        peer: client.peer,
        hello: client.hello.bind(client),
        notices: client.notices.bind(client),
        pull: client.pull.bind(client),
        ack: client.ack.bind(client),
        async push(...args) {
          const [stream, records] = args;
          if (scoped) assertEquals(streamOf(stream), home);
          const cut = await client.push(...args);
          bootstrap.get(stream.stream)?.resolve();
          if (!scoped) return cut;
          if (records.length) {
            deliveries.push(...records.map(recordOf));
            await f.apply('home');
          } else scopedPass.resolve();
          return cut;
        },
      },
      journal: hj,
      limits,
      notify: 'poll',
      pollseconds: 3600,
      reconnectmaxseconds: 3600,
      verifyRoaming: (records) => f.cuts.home.verify(pairing, records),
      apply: (stream) => f.cuts.home.apply(hj, stream, pairing, worker.wake),
      async publishRoaming(changed) {
        publishPasses++;
        const published = await f.cuts.home.publish(pairing, changed);
        if (publishPasses === 1) {
          // The initial publication has scanned all its sources, but the
          // worker cannot admit a second publisher until it completes.
          held.resolve();
          await release.promise;
        }
        return published;
      },
      acknowledged(stream) {
        if (!scoped) return;
        assertEquals(streamOf(stream), home);
        acknowledged.resolve();
      },
      failed: failure.resolve,
    });
    async function waitFor(barrier: Promise<unknown>) {
      await Promise.race([
        barrier,
        failure.promise.then(function propagateFailure(error) {
          throw error;
        }),
      ]);
    }
    try {
      await waitFor(Promise.all([
        held.promise,
        ...Array.from(bootstrap.values(), ({ promise }) => promise),
      ]));
      assert(await updateDeviceName(f.edge.tenant, 'alice', id, 'settle me'));
      await f.receive('edge');
      scoped = true;
      assert(await f.cuts.home.apply(hj, edge, pairing, worker.wake));
      await waitFor(scopedPass.promise);
      assertEquals(publishPasses, 1);
      assertEquals((await fj.heads('home', 'in', home)).applied, before);
      release.resolve();
      // Finishing the held promise and admitting the queued publisher needs
      // only promise continuations, not another transport or timer event.
      await nextTurn();
      assertEquals(
        publishPasses,
        2,
        'settlement wake did not retain publication',
      );
      await waitFor(acknowledged.promise);
      const [settlement] = deliveries;
      assertEquals(deliveries.length, 1);
      assertEquals(settlement.sequence, before.sequence + 1);
      assertEquals((await fj.heads('home', 'in', home)).applied, {
        sequence: settlement.sequence,
        hash: settlement.hash,
      });
      assertEquals((await hj.acknowledged(nodeId, home)).applied, {
        sequence: settlement.sequence,
        hash: settlement.hash,
      });
      assertEquals(
        (await f.home.tenant.tx((tx) => tx.devices.byId(id, 'alice')))
          ?.display_name,
        'settle me',
      );
    } finally {
      release.resolve();
      await worker.close();
    }
  }, true);
});

Deno.test('roaming device edit publishes authority at native commit', async function deviceAuthorityCommit() {
  await withRoamingHttp(async function testDeviceAuthority(f) {
    const id = 'EPOCH';
    await login(f, 'home', id);
    // Settle the first-use marks before making the device-only suffix.
    await f.transfer('home');
    await f.transfer('edge');
    await f.transfer('home');
    assert(await updateDeviceName(f.home.tenant, 'alice', id, 'new name'));
    await f.receive('home');

    const publication = authorityPublication(f.edge.server);
    const epoch = publication.epoch;
    const observed: (number | undefined)[] = [];
    const commit = Turso.prototype.commit;
    Turso.prototype.commit = async function observeDeviceAuthority(handle) {
      if (stableAuthorityEpoch(publication) !== undefined) {
        return await commit.call(this, handle);
      }
      observed.push(stableAuthorityEpoch(publication));
      await commit.call(this, handle);
      observed.push(stableAuthorityEpoch(publication));
    };
    try {
      await f.apply('home');
    } finally {
      Turso.prototype.commit = commit;
    }
    assertEquals(
      (await f.edge.tenant.tx((tx) => tx.devices.byId(id, 'alice')))
        ?.display_name,
      'new name',
    );
    assertEquals(observed, [undefined, undefined]);
    assertEquals(stableAuthorityEpoch(publication), epoch + 1);
    await f.ack('home');
    await f.transfer('home');
    assertEquals(stableAuthorityEpoch(publication), epoch + 1);
  }, true);
});

async function sharedRoom(f: RoamingHttp) {
  const self = f.home.tenant.serverName;
  const user = '@alice:' + self;
  const { roomId } = await createRoom(
    f.home.store,
    { creator: user },
    f.home.tenant.signer(),
  );
  const home = await openRoom(f.home.store, roomId);
  const keys: KeyResolver = {
    async verifyEventSignature({ server, keyId, roomVersion, pdu }) {
      const found = sides.map((side) => f[side].tenant).find((tenant) =>
        tenant.serverName === server && tenant.keyId === keyId
      );
      if (!found) return false;
      const signed = redact(
        pdu as unknown as Record<string, unknown>,
        roomVersion,
      );
      delete signed.event_id;
      signed.signatures = pdu.signatures;
      return await verifyJson(
        signed,
        server,
        keyId,
        await importPublicKeyFromRaw(matrixBase64(found.publicB64, 32)),
      );
    },
  };
  const manifest = await exportReplicaRoom(home, self);
  await importReplicaRoom(f.edge.store, manifest, { self, keys });
  return {
    self,
    user,
    roomId,
    home,
    edge: await openRoom(f.edge.store, roomId),
    keys,
  };
}

Deno.test('a proof-required event cannot advance its reverse room export', async function reverseRoomAdmissionRequired() {
  setRoomHooks({ project, register: registerRoom, enroll: () => {} });
  await withRoamingHttp(async (f) => {
    const room = await sharedRoom(f);
    const { edge, pair } = f;
    const grant = await pair.fp.active();
    const db = await edge.store.tenant(room.self);
    const prior = await exportRoomReplica(
      edge.store,
      room.edge,
      room.self,
      'home',
      pair.pairing,
    );
    assert(prior);
    const cut = (await pair.fj.heads('home', 'out', prior)).received;
    const event = await sendLocal(room.edge, {
      type: 'm.room.message',
      sender: room.user,
      content: { msgtype: 'm.text', body: 'missing durable admission' },
    }, edge.tenant.signer());
    const manifest = await exportReplicaRoom(room.edge, room.self);
    assert(manifest.events.some((pdu) => pdu.event_id === event.eventId));

    for (
      const operation of [
        () =>
          db.tx((conn) => verifyReverseRoomAdmissions(conn, grant, manifest)),
        () =>
          exportRoomReplica(
            edge.store,
            room.edge,
            room.self,
            'home',
            pair.pairing,
          ),
      ]
    ) {
      const error = await assertRejects(
        operation,
        LinkError,
        'room admission evidence missing',
      );
      assertEquals([error.status, error.code], [503, 'LINK_UNAVAILABLE']);
    }
    assertEquals((await pair.fj.heads('home', 'out', prior)).received, cut);
    assertEquals(
      await (await edge.store.server()).query(
        'SELECT source_cut FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
        ['home', pair.pairing, prior.stream],
      ),
      [{
        source_cut: (prior.payload as { manifest: ReplicaRoom }).manifest.cut,
      }],
    );
  }, true);
});

for (const source of sides) {
  Deno.test(`roaming receipt-only cuts from ${source} do not publish authority`, async function receiptOnlyAuthority() {
    setRoomHooks({ project, register: registerRoom, enroll: () => {} });
    await withRoamingHttp(async function testReceiptOnlyAuthority(f) {
      const id = 'RECEIPT_EPOCH';
      await login(f, 'home', id);
      await f.transfer('home');
      await f.transfer('edge');
      await f.transfer('home');
      const room = await sharedRoom(f);
      const local = f[source], remote = f[other(source)];
      // Settle a prior edit too: the next edge suffix drops already-signed
      // edits from its payload without changing its edit head.
      assert(await updateDeviceName(local.tenant, 'alice', id, 'edited'));
      await f.transfer(source);
      await f.transfer(other(source));
      const endpoint = {
        kind: 'send',
        roomId: room.roomId,
        eventType: 'm.room.message',
      } as const;
      const content = { msgtype: 'm.text', body: 'receipt-only' };
      const payload = transactionPayload(content);
      const device = await deviceIdentity(local.tenant, 'alice', id);
      const publication = authorityPublication(local.server);
      const remotePublication = authorityPublication(remote.server);
      const epoch = stableAuthorityEpoch(publication);
      const remoteEpoch = stableAuthorityEpoch(remotePublication);
      await f.disconnect();
      const sent = await acceptLocal(
        room[source],
        {
          type: endpoint.eventType,
          sender: room.user,
          content,
          origin_server_ts: 10,
        },
        local.tenant.signer(),
        transactionSubmission(
          local.tenant,
          device,
          endpoint,
          'receipt-only',
          payload,
        )!,
      );
      assertEquals(sent.standing, 'accepted');
      await f.reconnect();
      await f.transfer(source);
      const remoteDevice = await deviceIdentity(remote.tenant, 'alice', id);
      assertEquals(
        await remote.tenant.tx(async (tx) =>
          await tx.txns.portable(
            remoteDevice,
            endpoint,
            'receipt-only',
            payload,
            true,
          )
        ),
        sent.eventId,
      );
      assertEquals(stableAuthorityEpoch(publication), epoch);
      assertEquals(stableAuthorityEpoch(remotePublication), remoteEpoch);
    }, true);
  });
}

Deno.test('v3 receipt suffix carries each status once and deduplicates later retries', async function receiptSuffix() {
  setRoomHooks({ project, register: registerRoom, enroll: () => {} });
  await withRoamingHttp(async function exchangeReceipts(f) {
    const id = 'RECEIPT_SUFFIX';
    await login(f, 'home', id);
    await f.transfer('edge');
    await f.transfer('home');
    const room = await sharedRoom(f);
    const endpoint = {
      kind: 'send',
      roomId: room.roomId,
      eventType: 'm.room.message',
    } as const;
    const content = { msgtype: 'm.text', body: 'prepared then accepted' };
    const payload = transactionPayload(content);
    const device = await deviceIdentity(f.edge.tenant, 'alice', id);
    const remote = await deviceIdentity(f.home.tenant, 'alice', id);
    const submission = transactionSubmission(
      f.edge.tenant,
      device,
      endpoint,
      'receipt-suffix',
      payload,
    )!;
    const journal = f.pair.fj;
    const stream = f.streams.edge;
    let through =
      (await journal.heads('home', 'out', stream)).received.sequence;
    async function sentReceipts() {
      await f.transfer('edge');
      const page = await journal.page('home', 'out', stream, through, limits);
      through = page.head.sequence;
      return page.records.flatMap((record) =>
        (record.payload as {
          body: { state: { deviceCut: DeviceCut } };
        }).body.state.deviceCut.receipts
      );
    }
    function portableReceipt() {
      return f.home.tenant.tx(async (tx) =>
        await tx.txns.portable(
          remote,
          endpoint,
          'receipt-suffix',
          payload,
          true,
        )
      );
    }
    const sent = await acceptLocal(
      room.edge,
      { type: endpoint.eventType, sender: room.user, content },
      f.edge.tenant.signer(),
      {
        ...submission,
        async prepare(...args) {
          const prepared = await submission.prepare(...args);
          assertEquals(
            (await sentReceipts()).map(({ txnId, status }) => [txnId, status]),
            [['receipt-suffix', 'prepared']],
          );
          const held = await assertRejects(portableReceipt, MatrixError);
          assertEquals([held.status, held.errcode], [503, 'M_UNAVAILABLE']);
          return prepared;
        },
      },
    );
    assertEquals(sent.standing, 'accepted');
    assertEquals(
      (await sentReceipts()).map(({ txnId, status, eventId }) => [
        txnId,
        status,
        eventId,
      ]),
      [['receipt-suffix', 'accepted', sent.eventId]],
    );
    assertEquals(await portableReceipt(), sent.eventId);
    const db = await f.edge.store.tenant(f.edge.tenant.serverName);
    // The v64 migration initially marks previously signed receipts pending.
    await db.execute(
      'UPDATE roaming_client_receipts SET capture_pending=1 WHERE txn_id=?',
      ['receipt-suffix'],
    );
    assertEquals(await f.cuts.edge.pin(f.pair.pairing, 'alice'), through);
    assertEquals(await sentReceipts(), []);
    await updateDeviceName(f.edge.tenant, 'alice', id, 'unrelated device edit');
    const beforeEdit = through;
    assertEquals(await sentReceipts(), []);
    assertEquals(through, beforeEdit + 1);
    assertEquals(await f.cuts.edge.pin(f.pair.pairing, 'alice'), through);
    assertEquals(await portableReceipt(), sent.eventId);
  }, true);
});

Deno.test('quarantined opening receipt names only retained evidence from the record', function quarantinedOpeningEvidence() {
  assertEquals(
    quarantinedRoomOpening(
      ['b', 'c', 'a'],
      new Map([
        ['d', 'concurrent'],
        ['b', 'quarantined-dependency'],
        ['a', 'post-block'],
      ]),
    ),
    {
      disposition: 'quarantined',
      evidence: [
        { eventId: 'a', reason: 'post-block' },
        { eventId: 'b', reason: 'quarantined-dependency' },
      ],
    },
  );
});

Deno.test('reverse replica settles an entirely quarantined opening and its suffix', async function quarantinedOpening() {
  setRoomHooks({ project, register: registerRoom, enroll: () => {} });
  await withRoamingHttp(async function testQuarantinedOpening(f) {
    const id = 'BLOCKED_OPENING';
    const token = await login(f, 'home', id);
    const self = f.home.tenant.serverName;
    const fixture = await sharedRoom(f);
    const { pair, edge, home } = f;
    const author = {
      device: await deviceIdentity(edge.tenant, 'alice', id),
      session: await hashToken(token),
    };
    await f.disconnect();
    await deleteDevices(home.tenant, 'alice', [id]);
    const signer = edge.tenant.signer(author);
    const { roomId } = await createRoom(
      edge.store,
      { creator: fixture.user },
      signer,
    );
    const room = await openRoom(edge.store, roomId);
    const first = await exportRoomReplica(
      edge.store,
      room,
      self,
      'home',
      pair.pairing,
    );
    assert(first);
    await sendLocal(room, {
      type: 'm.room.message',
      sender: fixture.user,
      content: { msgtype: 'm.text', body: 'after the withheld opening' },
    }, signer);
    const second = await exportRoomReplica(
      edge.store,
      room,
      self,
      'home',
      pair.pairing,
    );
    assert(second);
    await f.reconnect();
    const peer = await pair.connect();
    const page = await peer.pull(first, 0);
    await pair.hj.receive(nodeId, page.records);
    const replicas = new RoomReplicas(home.store, pair.hp, self, fixture.keys);
    const db = await home.store.tenant(self);
    const results: unknown[] = [];
    for (const record of [first, second]) {
      assertEquals(await pair.hj.next(nodeId, record), record);
      assert(await replicas.apply(pair.hj, record, pair.pairing));
      const cut = { sequence: record.sequence, hash: record.hash };
      const result = await pair.hj.result(nodeId, 'in', record, cut);
      const { manifest } = record.payload as {
        manifest: Awaited<ReturnType<typeof exportReplicaRoom>>;
      };
      const evidence = await db.query(
        'SELECT event_id,reason,pdu_json FROM roaming_room_quarantine WHERE room_id=? ORDER BY event_id',
        [roomId],
      );
      assertEquals(result, {
        result: {
          roomId,
          cut: manifest.cut,
          disposition: 'quarantined',
          evidence: evidence.filter(({ event_id }) =>
            manifest.events.some((pdu) => pdu.event_id === event_id)
          )
            .map(function evidenceReference({ event_id, reason }) {
              return { eventId: event_id, reason };
            }),
        },
      });
      results.push(result);
      assert(evidence.length > 0);
      for (const pdu of manifest.events) {
        const saved = evidence.find(({ event_id }) =>
          event_id === pdu.event_id
        );
        assertEquals(saved?.pdu_json, canonicalJson(pdu));
      }
      assertEquals((await pair.hj.heads(nodeId, 'in', record)).applied, cut);
      const scope = (await replicas.scopes(pair.pairing)).find(({ scope }) =>
        scope === record.stream
      );
      assertEquals(scope, {
        scope: record.stream,
        cut: manifest.cut,
        ready: false,
        pending: null,
      });
      assert(!(await home.store.rooms()).includes(roomId));
    }
    await pair.hj.receive(nodeId, page.records);
    assertEquals(await replicas.apply(pair.hj, first, pair.pairing), false);
    for (const [index, record] of [first, second].entries()) {
      assertEquals(
        await pair.hj.result(nodeId, 'in', record, record),
        results[index],
      );
    }
  }, true);
});

Deno.test('reverse replica installs an independent opening after a quarantined cut', async function independentOpeningAfterQuarantine() {
  setRoomHooks({ project, register: registerRoom, enroll: () => {} });
  await withRoamingHttp(async function testIndependentOpening(f) {
    const id = 'FIRST_OPENING';
    const token = await login(f, 'home', id);
    const { self, user, keys } = await sharedRoom(f);
    const { pair, edge, home } = f;
    const author = {
      device: await deviceIdentity(edge.tenant, 'alice', id),
      session: await hashToken(token),
    };
    const homeSigner = home.tenant.signer();
    const { roomId } = await createRoom(
      edge.store,
      { creator: user },
      homeSigner,
    );
    const source = await openRoom(edge.store, roomId);
    const eligible = await exportReplicaRoom(source, self);
    const [stay] = eligible.stays;
    const { eventId: eligibleJoin, createId } = stay.opening;
    const create = eligible.events.find((pdu) => pdu.event_id === createId)!;
    const join = eligible.events.find((pdu) => pdu.event_id === eligibleJoin)!;
    const { event_id: _id, ...raw } = join;

    await f.disconnect();
    await deleteDevices(home.tenant, 'alice', [id]);
    // The two signed joins share the create, but neither depends on the other.
    // Only this first branch is authored under the stale facade session.
    const blocked = await finalizeBuilt(
      { ...raw, origin_server_ts: join.origin_server_ts - 1 },
      getRulebook(eligible.roomVersion),
      edge.tenant.signer(author),
    );
    const blockedId = String(blocked.event_id);
    assert(blockedId !== eligibleJoin);
    const edgeDb = await edge.store.tenant(self);
    const [proof] = await edgeDb.query(
      'SELECT proof_json FROM roaming_room_admissions WHERE event_id=?',
      [blockedId],
    );
    assert(proof);
    const blockedStay = {
      ...stay,
      opening: { ...stay.opening, eventId: blockedId },
    };
    const firstManifest = {
      ...eligible,
      cut: 1,
      stays: [blockedStay],
      steps: [],
      events: [create, blocked],
      boundaries: [],
    };
    assert(eligible.cut > firstManifest.cut);
    const stream = {
      source: nodeId,
      incarnation: pair.node.incarnation,
      stream: 'room:' + roomId,
    };
    function appendManifest(
      manifest: ReplicaRoom,
      admissions?: Record<string, unknown>,
    ) {
      return pair.fj.append('home', {
        ...stream,
        type: 'room-replica',
        version: 2,
        operationId: `room:${pair.pairing}:${nodeId}:${roomId}:${manifest.cut}`,
        payload: {
          kind: 'room-replica',
          manifest,
          ...admissions && { admissions },
        },
      });
    }
    const first = await appendManifest(firstManifest, {
      [blockedId]: JSON.parse(String(proof.proof_json)),
    });
    await f.reconnect();
    const peer = await pair.connect();
    const replicas = new RoomReplicas(home.store, pair.hp, self, keys);
    const db = await home.store.tenant(self);
    function evidence() {
      return db.query(
        'SELECT event_id,reason,pdu_json,proof_json FROM roaming_room_quarantine WHERE room_id=? ORDER BY event_id',
        [roomId],
      );
    }
    async function applyRecord(record: LinkRecord) {
      const page = await peer.pull(record, record.sequence - 1);
      await pair.hj.receive(nodeId, page.records);
      assertEquals(await pair.hj.next(nodeId, record), record);
      assert(await replicas.apply(pair.hj, record, pair.pairing));
      assertEquals((await pair.hj.heads(nodeId, 'in', record)).applied, {
        sequence: record.sequence,
        hash: record.hash,
      });
      return await pair.hj.result(nodeId, 'in', record, record);
    }
    async function assertScope(cut: number, ready: boolean) {
      assertEquals(
        (await replicas.scopes(pair.pairing)).find(({ scope }) =>
          scope === stream.stream
        ),
        { scope: stream.stream, cut, ready, pending: null },
      );
    }
    const quarantined = await applyRecord(first);
    await assertScope(firstManifest.cut, false);
    assert(!(await home.store.rooms()).includes(roomId));
    const original = await evidence();
    assertEquals(original.length, 1);
    assertEquals(original[0].event_id, blockedId);
    assertEquals(original[0].pdu_json, canonicalJson(blocked));
    assertEquals(original[0].proof_json, proof.proof_json);
    assertEquals(quarantined, {
      result: {
        roomId,
        cut: firstManifest.cut,
        disposition: 'quarantined',
        evidence: [{ eventId: blockedId, reason: original[0].reason }],
      },
    });

    const second = await appendManifest({
      ...eligible,
      after: firstManifest.cut,
      stays: [blockedStay, stay],
      events: [...eligible.events, blocked],
    });
    const installed = await applyRecord(second);
    assertEquals(installed, { result: { roomId, cut: eligible.cut } });
    await assertScope(eligible.cut, true);
    const replica = await openRoom(home.store, roomId);
    const status = await replica.tx((tx) => tx.events.getStatus(eligibleJoin));
    assertEquals(status?.standing, 'accepted');
    assertEquals(status?.grounding, 'grounded');

    const message = await sendLocal(source, {
      type: 'm.room.message',
      sender: user,
      content: { msgtype: 'm.text', body: 'after the eligible opening' },
    }, homeSigner);
    const suffix = await exportReplicaRoom(source, self, eligible.cut);
    await applyRecord(await appendManifest(suffix));
    await assertScope(suffix.cut, true);
    assertEquals(
      (await replica.tx((tx) => tx.events.getStatus(message.eventId)))
        ?.grounding,
      'grounded',
    );

    const retry = await peer.pull(first, 0);
    await pair.hj.receive(nodeId, retry.records);
    assertEquals(await replicas.apply(pair.hj, first, pair.pairing), false);
    assertEquals(await pair.hj.result(nodeId, 'in', first, first), quarantined);
    assertEquals(await pair.hj.result(nodeId, 'in', second, second), installed);
    assertEquals(await evidence(), original);
    assertEquals(await replica.tx((tx) => tx.events.get(blockedId)), null);
  }, true);
});

for (const race of [false, true]) {
  Deno.test(`roaming account block retains a concurrent original PDU (${race ? 'commit race' : 'partition'})`, async () => {
    setRoomHooks({ project, register: registerRoom, enroll: () => {} });
    await withRoamingHttp(async (f) => {
      const id = 'CAUSAL';
      const token = await login(f, 'home', id);
      const session = await hashToken(token);
      const room = await sharedRoom(f);
      const pair = f.pair;
      await exportRoomReplica(
        f.home.store,
        room.home,
        room.self,
        nodeId,
        pair.pairing,
      );
      const replicas = new RoomReplicas(
        f.home.store,
        pair.hp,
        room.self,
        room.keys,
      );
      let last: LinkRecord | null = null;
      async function receiveReplica() {
        const record = await exportRoomReplica(
          f.edge.store,
          room.edge,
          room.self,
          'home',
          pair.pairing,
        );
        if (record) {
          const peer = await pair.connect();
          const page = await peer.pull(record, record.sequence - 1);
          await pair.hj.receive(nodeId, page.records);
          last = record;
        }
        assert(last);
        return last;
      }
      function applyReplica(record: LinkRecord) {
        return replicas.apply(pair.hj, record, pair.pairing);
      }
      const edge = f.edge.tenant;
      const device = await deviceIdentity(edge, 'alice', id);
      const endpoint = {
        kind: 'send',
        roomId: room.roomId,
        eventType: 'm.room.message',
      } as const;
      const send = (body: string, time: number) =>
        acceptLocal(
          room.edge,
          {
            type: endpoint.eventType,
            sender: room.user,
            content: { msgtype: 'm.text', body },
            origin_server_ts: time,
          },
          edge.signer(),
          transactionSubmission(
            edge,
            device,
            endpoint,
            body,
            undefined,
            session,
          )!,
        );
      // Deliberately reverse the relative origin timestamps.
      const before = await send('applied before block', 9000);
      const prior = await receiveReplica();
      assert(await applyReplica(prior));
      assertEquals(
        (await room.home.tx((tx) => tx.events.getStatus(before.eventId)))
          ?.standing,
        'accepted',
      );
      await f.disconnect();
      // The edge keeps serving the applied pre-block cut through the outage.
      function block() {
        return deleteDevices(f.home.tenant, 'alice', [id]);
      }
      if (!race) await block();
      assertEquals((await f.call('edge', 'account/whoami', token)).status, 200);
      const authored = await send('concurrent original', 1);
      assertEquals(authored.standing, 'accepted');
      const dependent = await send('depends on concurrent original', 2);
      const original = await room.edge.tx((tx) =>
        tx.events.get(authored.eventId)
      );
      assert(original);
      await f.reconnect();
      const record = await receiveReplica();
      const cut = { sequence: record.sequence, hash: record.hash };
      const previous = { sequence: prior.sequence, hash: prior.hash };
      const payload = record.payload as {
        admissions: Record<string, unknown>;
        manifest: { cut: number };
      };
      const proof = payload.admissions[authored.eventId];
      assert(proof);
      const db = await f.home.store.tenant(room.self);
      function quarantined() {
        return db.query(
          'SELECT reason,pdu_json,proof_json FROM roaming_room_quarantine WHERE room_id=? AND event_id=?',
          [room.roomId, authored.eventId],
        );
      }
      if (race) {
        const store = f.home.store;
        const open = store.room.bind(store);
        let blocked = false;
        store.room = async function interceptReplicaCommit(roomId, options) {
          const roomDb = await open(roomId, options);
          if (roomId !== room.roomId) return roomDb;
          const run: Database['tx'] = function runBeforeNativeCommit(
            body,
            txOptions,
          ) {
            return roomDb.tx(async function blockAfterStaging(conn) {
              const value = await body(conn);
              // Only the classified, eligible event stages this receipt. Run
              // the real authority write after the room body, before commit.
              if (
                !blocked && (await conn.query(
                  'SELECT 1 FROM roaming_room_applied WHERE event=?',
                  [authored.eventId],
                )).length
              ) {
                await block();
                blocked = true;
              }
              return value;
            }, txOptions);
          };
          return { ...roomDb, tx: run };
        };
        try {
          const error = await assertRejects(
            () => applyReplica(record),
            LinkError,
            'room authority changed',
          );
          assertEquals(error.status, 503);
          assertEquals(error.message, 'room authority changed');
        } finally {
          store.room = open;
        }
        assert(blocked, 'the block must commit after the room body');
        assertEquals(
          (await pair.hj.heads(nodeId, 'in', record)).applied,
          previous,
        );
        assertEquals(await pair.hj.result(nodeId, 'in', record, cut), null);
        assertEquals(await pair.hj.next(nodeId, record), record);
        await room.home.tx(async function noCommittedRoomEffects(tx) {
          for (const id of [authored.eventId, dependent.eventId]) {
            assertEquals(await tx.events.getStatus(id), null);
            assertEquals(await tx.events.appliedAdmission(id), null);
          }
        });
        assertEquals(await quarantined(), []);
      }
      await f.transfer('home');
      assert(await applyReplica(record), 'the record must settle on retry');
      assertEquals((await pair.hj.heads(nodeId, 'in', record)).applied, cut);
      assertEquals(await pair.hj.result(nodeId, 'in', record, cut), {
        result: { roomId: room.roomId, cut: payload.manifest.cut },
      });
      assertEquals(await applyReplica(record), false);
      const status = await room.home.tx((tx) =>
        tx.events.getStatus(authored.eventId)
      );
      assert(
        status?.standing !== 'accepted',
        'concurrent event must not be live at home',
      );
      assertEquals(
        await room.home.tx((tx) => tx.events.getStatus(dependent.eventId)),
        null,
      );
      assertEquals(
        (await room.home.tx((tx) => tx.events.getStatus(before.eventId)))
          ?.standing,
        'accepted',
      );
      const receipt = await room.home.tx((tx) =>
        tx.events.appliedAdmission(before.eventId)
      );
      const [deletion] = await db.query(
        "SELECT seq FROM authority_facts WHERE localpart='alice' AND node='home' AND kind='delete'",
      );
      assert(receipt && receipt.homeSequence < Number(deletion?.seq));
      assertEquals(
        await room.home.tx((tx) =>
          tx.events.appliedAdmission(authored.eventId)
        ),
        null,
      );
      const [saved] = await quarantined();
      assertEquals(saved?.reason, 'concurrent');
      assertEquals(saved?.pdu_json, canonicalJson(JSON.parse(original.pdu)));
      assertEquals(JSON.parse(String(saved?.pdu_json)).prev_events, [
        before.eventId,
      ]);
      assertEquals(saved?.proof_json, canonicalJson(proof));
    }, true);
  });
}

Deno.test('roaming room projection waits for device admission evidence', async () => {
  setRoomHooks({ project, register: registerRoom, enroll: () => {} });
  await withRoamingHttp(async (f) => {
    const token = await login(f, 'home', 'STATE');
    const room = await sharedRoom(f);
    const pair = f.pair;
    await exportRoomReplica(
      f.home.store,
      room.home,
      room.self,
      nodeId,
      pair.pairing,
    );
    const device = await deviceIdentity(f.edge.tenant, 'alice', 'STATE');
    const state = (topic: string, origin_server_ts: number) => ({
      type: 'm.room.topic',
      state_key: '',
      sender: room.user,
      content: { topic },
      origin_server_ts,
    });
    const replicas = new RoomReplicas(
      f.home.store,
      pair.hp,
      room.self,
      room.keys,
    );
    const relay = async () => {
      const record = await exportRoomReplica(
        f.edge.store,
        room.edge,
        room.self,
        'home',
        pair.pairing,
      );
      assert(record);
      const peer = await pair.connect();
      await pair.hj.receive(
        nodeId,
        (await peer.pull(record, record.sequence - 1)).records,
      );
      return await replicas.apply(pair.hj, record, pair.pairing);
    };
    const session = await hashToken(token);
    const admitted = await sendLocal(
      room.edge,
      state('admitted state', 10),
      f.edge.tenant.signer({ device, session }),
    );
    assertEquals(admitted.standing, 'accepted');
    assert(await relay());
    assertEquals(
      (await room.home.tx((tx) => tx.events.getStatus(admitted.eventId)))
        ?.standing,
      'accepted',
    );
    assertEquals(
      JSON.parse(
        (await room.home.tx((tx) =>
          tx.events.appliedAdmission(admitted.eventId)
        ))!.proof,
      ).session,
      session,
    );

    const authored = await sendLocal(
      room.edge,
      state('needs its own admission', 20),
      f.edge.tenant.signer(),
    );
    assertEquals(authored.standing, 'accepted');
    const row = await room.edge.tx((tx) => tx.events.stored(authored.eventId));
    assert(row);
    await assertRejects(
      () => room.home.tx((tx) => tx.events.insert(authored.eventId, row)),
      MatrixError,
      'awaits pair evidence',
    );
    await assertRejects(relay, LinkError, 'room admission evidence missing');
    assertEquals(
      await room.home.tx((tx) => tx.events.getStatus(authored.eventId)),
      null,
    );
  }, true);
});

for (const source of sides) {
  Deno.test(`PAIR503: a connected switch from ${source} waits for the original room receipt`, async () => {
    setRoomHooks({ project, register: registerRoom, enroll: () => {} });
    await withRoamingHttp(async (f) => {
      const id = 'IN_FLIGHT', destination = other(source);
      const session = await hashToken(await login(f, 'home', id));
      const room = await sharedRoom(f);
      const endpoint = {
        kind: 'send',
        roomId: room.roomId,
        eventType: 'm.room.message',
      } as const;
      const content = { msgtype: 'm.text', body: 'first submission' };
      const payload = transactionPayload(content);
      const device = (side: typeof sides[number]) =>
        deviceIdentity(f[side].tenant, 'alice', id);
      const retry = async (hash = payload) =>
        await replayTransaction(
          f[destination].tenant,
          await device(destination),
          endpoint,
          'in-flight',
          hash,
        );
      const first = f[source].tenant;
      const staged = Promise.withResolvers<string>(),
        release = Promise.withResolvers<void>();
      const submission = transactionSubmission(
        first,
        await device(source),
        endpoint,
        'in-flight',
        payload,
        session,
      )!;
      const writing = acceptLocal(
        room[source],
        {
          type: endpoint.eventType,
          sender: room.user,
          content,
          origin_server_ts: 10,
        },
        first.signer(),
        {
          ...submission,
          async confirm(receipt) {
            staged.resolve(receipt.eventId);
            await release.promise;
            await submission.confirm?.(receipt);
          },
        },
      );
      const pending = async () => {
        const error = await assertRejects(() => retry(), MatrixError);
        assertEquals(error.status, 503);
      };
      const preparedId = await Promise.race([
        staged.promise,
        writing.then(() => {
          throw new Error('missing prepared identity');
        }),
      ]);
      try {
        await pending(); // The peer claim exists, but has not arrived.
        await f.receive(source);
        await pending(); // Received is not applied.
        await f.apply(source);
        await f.ack(source);
        await pending(); // Applying preparation does not return success.
        const mismatch = await assertRejects(
          () => retry(transactionPayload({ ...content, body: 'different' })),
          MatrixError,
        );
        assertEquals(mismatch.status, 409);
      } finally {
        release.resolve();
        await writing;
      }
      const original = await writing;
      assertEquals(original.standing, 'accepted');
      assertEquals(original.eventId, preparedId);
      await pending(); // The completed result has not arrived either.
      await f.receive(source);
      await pending();
      await f.apply(source);
      await f.ack(source);
      assertEquals(await retry(), original.eventId);
      const mismatch = await assertRejects(
        () => retry(transactionPayload({ ...content, body: 'different' })),
        MatrixError,
      );
      assertEquals(mismatch.status, 409);
    }, true);
  });
}

Deno.test('PAIR503: disconnected duplicates remain accepted and count once after reconciliation', async () => {
  setRoomHooks({ project, register: registerRoom, enroll: () => {} });
  await withRoamingHttp(async (f) => {
    const id = 'OFFLINE_TXN';
    const session = await hashToken(await login(f, 'home', id));
    const room = await sharedRoom(f);
    const endpoint = {
      kind: 'send',
      roomId: room.roomId,
      eventType: 'm.room.message',
    } as const;
    const content = { msgtype: 'm.text', body: 'sent during the partition' };
    const payload = transactionPayload(content), txn = 'offline-txn';
    const send = async (side: typeof sides[number], time: number) => {
      const { tenant } = f[side];
      const device = await deviceIdentity(tenant, 'alice', id);
      assertEquals(
        await replayTransaction(tenant, device, endpoint, txn, payload),
        null,
      );
      const result = await acceptLocal(
        room[side],
        {
          type: endpoint.eventType,
          sender: room.user,
          content,
          origin_server_ts: time,
        },
        tenant.signer(),
        transactionSubmission(tenant, device, endpoint, txn, payload, session)!,
      );
      assertEquals(result.standing, 'accepted');
      return result.eventId;
    };
    const status = async (side: typeof sides[number]) => {
      const result = await facadeOperations({
        role: side === 'edge' ? 'facade' : 'home',
        pairings: () =>
          Promise.resolve(side === 'edge' ? f.pair.fp : f.pair.hp),
        tenant: () => Promise.resolve(f[side].tenant),
      })['/v1/facade/status']({});
      return (result as { roamingDuplicateTransactions?: number }[])[0]
        ?.roamingDuplicateTransactions;
    };
    await f.disconnect();
    const home = await send('home', 100), edge = await send('edge', 200);
    assert(home !== edge);
    await f.reconnect();
    for (const side of sides) await f.transfer(side);
    assertEquals(await status('home'), 1);
    assertEquals(await status('edge'), 1);
    for (const side of sides) await f.transfer(side);
    assertEquals(await status('home'), 1);
    assertEquals(await status('edge'), 1);
  }, true);
});

Deno.test('connected switch retries the original signed room transaction', async () => {
  setRoomHooks({ project, register: registerRoom, enroll: () => {} });
  await withRoamingHttp(async (f) => {
    const deviceId = 'TXN';
    const session = await hashToken(await login(f, 'home', deviceId));
    const room = await sharedRoom(f);
    const endpoint = {
      kind: 'send',
      roomId: room.roomId,
      eventType: 'm.room.message',
    } as const;
    const content = { msgtype: 'm.text', body: 'original result' };
    const payload = transactionPayload(content);
    const send = async (
      side: typeof sides[number],
      origin_server_ts: number,
    ) => {
      const { tenant } = f[side];
      const device = await deviceIdentity(tenant, 'alice', deviceId);
      const replay = await replayTransaction(
        tenant,
        device,
        endpoint,
        'stable-txn',
        payload,
      );
      if (replay !== null) return replay;
      const submission = transactionSubmission(
        tenant,
        device,
        endpoint,
        'stable-txn',
        payload,
        session,
      )!;
      const result = await acceptLocal(
        room[side],
        {
          type: endpoint.eventType,
          sender: room.user,
          content,
          origin_server_ts,
        },
        tenant.signer(),
        submission,
      );
      assertEquals(result.standing, 'accepted');
      return result.eventId;
    };
    const original = await send('home', 20);
    await f.transfer('home');
    const retry = await send('edge', 10);
    assertEquals(retry, original);
  }, true);
});

Deno.test('roaming device retirement cut requires an exact earlier home witness', function retirementOrder() {
  const cut = { homeIncarnation: 'home-a', homeSequence: 6 };
  const earlier = { ...cut, homeSequence: 5 };
  assertEquals(roomRetirementReason(undefined), null);
  assertEquals(roomRetirementReason(cut, earlier), null);
  assertEquals(roomRetirementReason(cut), 'concurrent-device-id');
  assertEquals(roomRetirementReason(cut, cut), 'concurrent-device-id');
  assertEquals(
    roomRetirementReason(cut, { ...cut, homeSequence: 7 }),
    'concurrent-device-id',
  );
  assertEquals(
    roomRetirementReason(cut, { ...earlier, homeIncarnation: 'home-b' }),
    'concurrent-device-id',
  );
  assertEquals(roomRetirementReason(null, earlier), 'concurrent-device-id');
});

for (const race of [false, true]) {
  Deno.test(`roaming room admission uses the device retirement cut (${race ? 'commit race' : 'reconciled first'})`, async function retirementCut() {
    setRoomHooks({ project, register: registerRoom, enroll: () => {} });
    await withRoamingHttp(async function exerciseRetirementCut(f) {
      const id = 'RETIRED_ROOM_AUTHOR';
      const room = await sharedRoom(f);
      const { hj, hp, fp, node, pairing } = f.pair;
      await exportRoomReplica(
        f.home.store,
        room.home,
        room.self,
        nodeId,
        pairing,
      );
      const replicas = new RoomReplicas(f.home.store, hp, room.self, room.keys);
      await f.disconnect();
      const homeLogin = await f.login('home', id);
      const edgeLogin = await f.login('edge', id);
      assertEquals(homeLogin.status, 200);
      assertEquals(edgeLogin.status, 200);
      assert(typeof edgeLogin.body.access_token === 'string');
      const session = await hashToken(edgeLogin.body.access_token);
      const edge = f.edge.tenant;
      const device = await deviceIdentity(edge, 'alice', id);
      const endpoint = {
        kind: 'send',
        roomId: room.roomId,
        eventType: 'm.room.message',
      } as const;
      async function author(body: string) {
        const sent = await acceptLocal(
          room.edge,
          {
            type: endpoint.eventType,
            sender: room.user,
            content: { msgtype: 'm.text', body },
          },
          edge.signer(),
          transactionSubmission(
            edge,
            device,
            endpoint,
            body,
            undefined,
            session,
          )!,
        );
        assertEquals(sent.standing, 'accepted');
        return sent.eventId;
      }
      const before = await author('applied before reconciliation');
      await f.reconnect();
      const peer = await f.pair.connect();
      async function receive(record: LinkRecord) {
        const page = await peer.pull(record, record.sequence - 1);
        assertEquals(page.records.map(({ hash }) => hash), [record.hash]);
        await hj.receive(nodeId, page.records);
      }
      // The ordinary authority stream may retain the creation and digest
      // before the device stream attests the collision retirement.
      const owners = new OwnerControls(
        f.edge.server,
        await f.edge.store.tenant(room.self),
        fp,
        node,
      );
      const provenance = await exportSessionAuthority(
        f.edge.store,
        edge,
        fp,
        owners,
        node,
        'alice',
      );
      await receive(provenance);
      assert(
        await new AccountSnapshots(f.home.store, f.home.tenant, hp)
          .applyFromFacade(hj, pairing, provenance),
      );

      async function receiveRoom() {
        const record = await exportRoomReplica(
          f.edge.store,
          room.edge,
          room.self,
          'home',
          pairing,
        );
        assert(record);
        await receive(record);
        return record;
      }
      function applyRoom(record: LinkRecord) {
        return replicas.apply(hj, record, pairing);
      }
      const prior = await receiveRoom();
      assert(await applyRoom(prior));
      const witness = await room.home.tx((tx) =>
        tx.events.appliedAdmission(before)
      );
      assert(witness);
      const late = await author('not applied before reconciliation');
      const record = await receiveRoom();
      const { admissions } = record.payload as {
        admissions: Record<string, unknown>;
      };
      const pdu = await room.edge.tx((tx) => tx.events.get(late));
      assert(pdu && admissions[late]);
      const db = await f.home.store.tenant(room.self);
      const loser = {
        id:
          (admissions[late] as { deviceIncarnation: string }).deviceIncarnation,
        node: nodeId,
        incarnation: node.incarnation,
      };
      assertEquals(await readRoomRetirement(db, loser), undefined);
      await f.receive('edge');
      if (race) {
        const store = f.home.store;
        const open = store.room.bind(store);
        let retired = false;
        store.room = async function interceptRetirement(roomId, options) {
          const db = await open(roomId, options);
          if (roomId !== room.roomId) return db;
          const tx: Database['tx'] = function applyRetirementBeforeCommit(
            body,
            options,
          ) {
            return db.tx(async function applyAfterRoomBody(conn) {
              const result = await body(conn);
              if (
                !retired && (await conn.query(
                  'SELECT 1 FROM roaming_room_applied WHERE event=?',
                  [late],
                )).length
              ) {
                await f.apply('edge');
                retired = true;
              }
              return result;
            }, options);
          };
          return { ...db, tx };
        };
        try {
          await assertRejects(
            () => applyRoom(record),
            LinkError,
            'room authority changed',
          );
        } finally {
          store.room = open;
        }
        assert(retired);
        assertEquals(await hj.result(nodeId, 'in', record, record), null);
        assertEquals(
          await room.home.tx((tx) => tx.events.appliedAdmission(late)),
          null,
        );
      } else {
        await f.apply('edge');
      }
      // The native authority cut already exists before the wire ACK.
      const retirement = await readRoomRetirement(db, loser);
      assert(retirement);
      assertEquals(retirement.homeIncarnation, witness.homeIncarnation);
      assert(witness.homeSequence < retirement.homeSequence);
      const applied = (await hj.heads(nodeId, 'in', f.streams.edge)).applied;
      const receipt = await hj.result(nodeId, 'in', f.streams.edge, applied);
      assert(receipt);
      assert(!Object.hasOwn(receipt.result as object, 'roomRetirement'));
      await f.ack('edge');
      assert(await applyRoom(record));
      assertEquals(await applyRoom(record), false);
      assertEquals((await hj.heads(nodeId, 'in', record)).applied, {
        sequence: record.sequence,
        hash: record.hash,
      });
      await room.home.tx(async function checkRetirementOutcome(tx) {
        assertEquals((await tx.events.getStatus(before))?.standing, 'accepted');
        assertEquals(await tx.events.appliedAdmission(before), witness);
        assertEquals(
          await tx.events.getStatus(late),
          null,
          'the retired device must not publish an unapplied event',
        );
        assertEquals(await tx.events.appliedAdmission(late), null);
      });
      const saved = await db.query(
        'SELECT event_id,reason,pdu_json,proof_json FROM roaming_room_quarantine WHERE room_id=?',
        [room.roomId],
      );
      assertEquals(saved, [{
        event_id: late,
        reason: 'concurrent-device-id',
        pdu_json: canonicalJson(JSON.parse(pdu.pdu)),
        proof_json: canonicalJson(admissions[late]),
      }]);
    }, true);
  });
}

for (const first of sides) {
  Deno.test(`roaming exact ID: home wins concurrent enrollment when ${first} sends first`, async () => {
    await withRoamingHttp(async (f) => {
      const id = 'EXACT_COLLISION';
      await f.disconnect();
      const tokens = await Promise.all(sides.map(async (side) => {
        const result = await f.login(side, id);
        assertEquals(result.status, 200);
        assert(typeof result.body.access_token === 'string');
        assertEquals(
          (await f.call(side, 'account/whoami', result.body.access_token))
            .status,
          200,
        );
        return result.body.access_token;
      }));
      const incarnation = async (side: typeof sides[number]) => {
        const db = await f[side].store.tenant('logical.test');
        const [row] = await db.query(
          'SELECT incarnation FROM authority_devices WHERE localpart=? AND device_id=?',
          ['alice', id],
        );
        assert(typeof row?.incarnation === 'string');
        return row.incarnation;
      };
      const winner = await incarnation('home');
      const loser = await incarnation('edge');
      assert(winner !== loser);
      await f.reconnect();
      await f.transfer(first);
      await f.transfer(other(first));
      await f.transfer(first);
      for (const side of sides) {
        assertEquals(await incarnation(side), winner);
        assertEquals(
          (await f.call(side, 'account/whoami', tokens[0])).status,
          200,
        );
        const retired = await f.call(side, 'account/whoami', tokens[1]);
        assertEquals(retired.status, 401);
        assertEquals(retired.body.errcode, 'M_UNKNOWN_TOKEN');
        assertEquals(retired.body.soft_logout, true);
        const db = await f[side].store.tenant('logical.test');
        assertEquals(
          (await db.query('SELECT kind FROM authority_facts WHERE id=?', [
            loser,
          ]))[0]?.kind,
          'device',
        );
        const dispositions = await db.query(
          `SELECT DISTINCT
          json_extract(retired.value, '$.winner') AS winner,
          json_extract(retired.value, '$.reason') AS reason
          FROM facade_link_applications a JOIN json_each(a.result_json, '$.retired') retired
          WHERE json_extract(retired.value, '$.incarnation')=?`,
          [loser],
        );
        assertEquals(dispositions, [{
          winner,
          reason: 'concurrent-device-id',
        }]);
      }
    }, true);
  });
}

for (const creator of sides) {
  const writer = other(creator);
  Deno.test(`roaming ${creator} device: peer rename and public keys converge, concurrent deletion wins`, async () => {
    await withRoamingHttp(async (f) => {
      const id = 'ROAMING';
      const token = await login(f, creator, id);
      const device = await deviceIdentity(f[writer].tenant, 'alice', id);
      const rename = (side: typeof sides[number], name: string) =>
        updateDeviceName(f[side].tenant, 'alice', id, name);
      const name = async (side: typeof sides[number]) =>
        (await f[side].tenant.tx((tx) => tx.devices.byId(id, 'alice')))
          ?.display_name;
      assertEquals((await f.call(writer, 'account/whoami', token)).status, 200);
      assertEquals(await rename(writer, 'peer name'), true);
      const key = {
        user_id: '@alice:logical.test',
        device_id: id,
        algorithms: [],
        keys: { ['ed25519:' + id]: 'public-device-key' },
        signatures: {},
      };
      async function latestCut(side: typeof sides[number]) {
        const db = await f[side].store.tenant('logical.test');
        const [row] = await db.query(
          `SELECT sequence,signed_json FROM roaming_device_cuts
           WHERE localpart='alice' AND source=? ORDER BY sequence DESC LIMIT 1`,
          [writer === 'home' ? 'home' : nodeId],
        );
        assert(row);
        return row;
      }
      const beforeUpload = await latestCut(writer);
      await f[writer].tenant.tx((tx) =>
        tx.e2ee.upload(
          device,
          validateUpload({ device_keys: key }, key.user_id, id, config().e2ee),
        )
      );
      const writerDb = await f[writer].store.tenant('logical.test');
      const writerKeys = await writerDb.tx((conn) =>
        publicDeviceKeys(conn, 'alice')
      );
      assertEquals(writerKeys?.map((row) => JSON.parse(row.key_json)), [key]);
      const afterUpload = await latestCut(writer);
      const { deviceCut } = JSON.parse(String(afterUpload.signed_json)).body
        .state;
      const updates: { deviceId: string; keys?: unknown }[] = writer === 'home'
        ? deviceCut.settled
        : deviceCut.edits;
      assertEquals(
        updates.find((update) => update.deviceId === id)?.keys,
        key,
        'the committed signed cut must carry the public key',
      );
      assertEquals(
        Number(afterUpload.sequence),
        Number(beforeUpload.sequence) + 1,
      );
      await f.transfer(writer);
      assertEquals(await latestCut(creator), afterUpload);
      await f.transfer('home');
      for (const side of sides) {
        assertEquals(await name(side), 'peer name');
        const keys = await (await f[side].store.tenant('logical.test'))
          .tx((conn) => publicDeviceKeys(conn, 'alice'));
        assert(keys !== null);
        assertEquals(keys.map((row) => JSON.parse(row.key_json)), [key]);
        assertEquals(keys[0].generation !== undefined, side === creator);
      }

      await f.disconnect();
      await deleteDevices(f[creator].tenant, 'alice', [id]);
      assertEquals(await rename(writer, 'stale name'), true);
      await f.reconnect();
      await f.transfer(writer);
      await f.transfer(creator);
      await f.transfer(writer);
      for (const side of sides) {
        assertEquals(await name(side), undefined);
        assertEquals((await f.call(side, 'account/whoami', token)).status, 401);
      }
    }, true);
  });
}
