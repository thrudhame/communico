import { assert, assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { localMatrixDrain } from '#root/api/facade.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { initializeNode } from '#engine/facade/identity.ts';
import {
  type Grant,
  homePublicKeys,
  Pairings,
} from '#engine/facade/pairing.ts';
import { describePayload } from '#engine/backup/manifest.ts';
import { createBackup } from '#engine/backup/bundle.ts';
import { restoreBackup } from '#engine/backup/restore.ts';
import { loadedConfig } from '#engine/config.ts';
import { exportAccountAuth } from '#engine/facade/accounts.ts';
import { homeVerificationKeys } from '#engine/facade/control.ts';
import { HomeEgress } from '#engine/facade/home-egress.ts';
import { EgressOwner } from '#engine/facade/egress.ts';
import { DomainOperations } from '#engine/facade/domain.ts';
import { Journal } from '#engine/facade/journal.ts';
import { enrollLink, linkHandler } from '#engine/facade/link.ts';
import { startLinkTransport } from '#engine/facade/transport.ts';
import { facadeTls } from '#tests/support/facade-tls.ts';
import {
  captureBoundCustody,
  custodyCut as readCustodyCut,
  publishBoundCustodyCut,
  publishCustodySettlement,
} from '#engine/facade/egress-custody.ts';
import { openLocalView } from '#engine/facade/local-view.ts';
import { exportOwnerControl } from '#engine/facade/ownership.ts';
import { RoomReplicas } from '#engine/facade/replication.ts';
import { startRestoreReplay } from '#engine/facade/restore-replay.ts';
import {
  EMPTY_CUT,
  LINK_CAPABILITIES,
  LinkError,
  RESTORE_SEAL_CAPABILITY,
  RETAINED_DOMAIN_CAPABILITY,
  RETAINED_EGRESS_CAPABILITY,
  RETAINED_REPLAY_READERS,
  RETAINED_ROOM_CAPABILITY,
} from '#engine/facade/protocol.ts';
import {
  appendLocalReceipt,
  appendLocalRoomEvent,
  finishLocalCustody,
  localRestoreSealed,
  type LogIdentity,
  recordRestoreAck,
  recordRestoreResult,
  recordRetainedArchiveFile,
  type ReplayResult,
  reserveLocalCustody,
  RESTORE_OPERATION_PREFIX,
  restoredReplayEntries,
  restoreLogWriteTx,
  sealedLocalDispatch,
  sealLocalRestore,
  writeArchivePrefix,
} from '#engine/facade/restore-log.ts';
import { productionKeyResolver } from '#engine/federation/keyresolver.ts';
import { FederationHttpError } from '#engine/federation/client.ts';
import type { Pdu } from '#engine/pdu.ts';
import { buildInTx, roomCreateId } from '#engine/room/build.ts';
import { createRoom } from '#engine/room/create.ts';
import { openRoom } from '#engine/room/index.ts';
import { foldLocalRoom } from '#engine/room/local-cut.ts';
import { roomSchema } from '#engine/room/schema.ts';
import { receiptRows } from '#engine/server/ephemeral.ts';
import {
  enqueueEdu,
  enqueueRoomDelivery,
  freezeBatch,
  frozenBatch,
} from '#engine/server/delivery.ts';
import { project } from '#engine/server/project.ts';
import { receiptOperations } from '#engine/server/receipt-operations.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { applySchema } from '#engine/store/create.ts';
import { type Conn, type Database, Db } from '#engine/store/db.ts';
import { StoreError, Turso } from '#engine/store/ffi.ts';
import { openStore } from '#engine/store/index.ts';
import { keyFor } from '#engine/store/layout.ts';
import {
  archiveBlobName,
  installArchiveBlob,
  restoreArchiveRoot,
  withVerifiedArchiveFile,
} from '#engine/store/restore-archive.ts';
import { openTenant } from '#engine/tenant/index.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';

async function exerciseSealedDispatchVerdict(
  homeDb: Database,
  edgeDb: Database,
  pairing: Pairings,
  slot: string,
  replacement: string,
  candidate: { destination: string; txnId: string; body: string },
) {
  const home = new Journal(homeDb, LINK_CAPABILITIES);
  const edge = new Journal(edgeDb, LINK_CAPABILITIES);
  const stream = {
    source: 'home',
    incarnation: replacement,
    stream: 'egress:' + candidate.destination,
  };
  const observed: unknown[] = [];
  const refusal = {
    status: 403,
    errcode: 'M_FORBIDDEN',
    error: 'peer refusal',
  };
  const owner = new EgressOwner(
    edgeDb,
    pairing,
    function attempt(envelope) {
      observed.push(envelope);
      const http = observed.length === 1
        ? { status: 503, errcode: 'M_UNAVAILABLE', error: 'retry' }
        : refusal;
      return Promise.reject(
        new FederationHttpError(http.status, true, http.errcode, http.error),
      );
    },
    function devicePublished() {
      return Promise.resolve(true);
    },
  );
  const exact = { ...candidate, mode: 'facade' };
  assertEquals(await sealedLocalDispatch(edgeDb, 'other', exact), null);
  await assertRejects(
    function changedEnvelope() {
      return sealedLocalDispatch(edgeDb, replacement, {
        ...exact,
        body: exact.body + ' ',
      });
    },
    Error,
    'differs from retained bytes',
  );
  const proposal = await home.append(slot, {
    ...stream,
    type: 'egress',
    version: 1,
    operationId: 'egress:propose:' + canonicalJson([
      candidate.destination,
      candidate.txnId,
    ]),
    payload: { kind: 'propose', ...exact },
  });
  await edge.receive('home', [proposal]);
  await assertRejects(function uncertainAttempt() {
    return owner.apply(edge, stream);
  }, FederationHttpError);
  assertEquals(await edge.result('home', 'in', proposal, proposal), null);
  assertEquals(await owner.apply(edge, stream), true);
  const result = await edge.result('home', 'in', proposal, proposal);
  assert(result);
  const { fence } = result.result as { fence: string };
  assert(fence);
  assertEquals(result?.result, {
    fence,
    response: refusal,
  });
  assertEquals(await owner.apply(edge, stream), false);
  assertEquals(observed, [exact, exact]);

  const ordinary = { ...exact, txnId: 'ordinary-unchanged' };
  const next = await home.append(slot, {
    ...stream,
    type: 'egress',
    version: 1,
    operationId: 'egress:propose:' + canonicalJson([
      ordinary.destination,
      ordinary.txnId,
    ]),
    payload: { kind: 'propose', ...ordinary },
  });
  await edge.receive('home', [next]);
  await assertRejects(function ordinaryRefusal() {
    return owner.apply(edge, stream);
  }, FederationHttpError);
  assertEquals(await edge.result('home', 'in', next, next), null);
  assertEquals(observed, [exact, exact, ordinary]);
}

Deno.test('restore custody: a seal freezes exact sent envelopes and only pre-seal verdicts', async function custodyCut() {
  const dir = await Deno.makeTempDir({ prefix: 'seal-custody-' });
  const store = await openStore({
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65_536,
    maxopenfiles: 8,
    idleseconds: 300,
  }, {
    schemas: { server: serverSchema, tenant: tenantSchema, room: roomSchema },
  });
  try {
    const identity = {
      id: 'custody-log',
      archiveDigest: 'a'.repeat(64),
      oldBinding: 'b'.repeat(64),
    };
    const first = {
      destination: 'settled.example',
      txnId: 'restore-custody-log-1',
      body: '{ "pdus": [] }',
    };
    const second = {
      ...first,
      destination: 'uncertain.example',
      txnId: 'restore-custody-log-2',
    };
    const refusal = {
      status: 403,
      errcode: 'M_FORBIDDEN',
      error: 'not allowed',
    };
    const db = await store.server();
    await db.tx(function initialize(conn) {
      return writeArchivePrefix(conn, identity, []);
    });
    await db.tx(async function beforeSeal(conn) {
      assertEquals(await reserveLocalCustody(conn, identity, first), null);
      assertEquals(
        await finishLocalCustody(conn, identity, first, refusal),
        true,
      );
      assertEquals(await reserveLocalCustody(conn, identity, first), refusal);
      await assertRejects(
        () => reserveLocalCustody(conn, identity, { ...first, body: '{}' }),
        Error,
        'envelope differs',
      );
      assertEquals(await reserveLocalCustody(conn, identity, second), null);
    });
    const ordinaryBatch = {
      txnId: 'ordinary-id',
      body: first.body,
      rows: [],
      sources: [],
    };
    for (const fact of [first, second]) {
      assert(
        await freezeBatch(db, fact.destination, {
          ...ordinaryBatch,
          txnId: fact.txnId,
        }),
      );
    }
    assert(await freezeBatch(db, 'unrelated.example', ordinaryBatch));
    const seal = await db.tx(function complete(conn) {
      return sealLocalRestore(conn, 'new-grant');
    });
    const tenant = await openTenant(store, 'home.example', { create: true });
    const pairings = new Pairings(
      db,
      tenant.signer(),
      tenant.publicB64,
      'a'.repeat(64),
    );
    const { recovery } = new EgressOwner(
      db,
      pairings,
      function unexpectedSend() {
        throw new Error('selection must not dispatch');
      },
      function noDeviceDependency() {
        return Promise.resolve(false);
      },
    ).localDelivery();
    assertEquals<unknown>(await recovery.select(first.destination), 'held');
    assertEquals<unknown>(await recovery.select(second.destination), 'held');
    assertEquals(await recovery.select('unrelated.example'), null);
    assertEquals(await frozenBatch(db, first.destination, true), {
      ...ordinaryBatch,
      txnId: first.txnId,
    });
    const entries = (await restoredReplayEntries(db)).filter(
      function localCustody(entry) {
        return entry.provenance === 'local' && entry.family === 'egress';
      },
    );
    assertEquals(entries.map(({ custody }) => custody), [
      { ...first, logId: identity.id, verdict: refusal },
      { ...second, logId: identity.id, verdict: null },
    ]);
    assertEquals(
      seal.manifest,
      entries.map(function member(entry, index) {
        return {
          family: 'egress',
          id: entry.id,
          digest: entry.digest,
          destination: entry.resource,
          unsettled: index === 1,
        };
      }),
    );
    await db.tx(async function afterSeal(conn) {
      assertEquals(
        await finishLocalCustody(conn, identity, second, {
          status: 200,
          pdus: {},
        }),
        false,
      );
      await assertRejects(
        () => reserveLocalCustody(conn, identity, second),
        MatrixError,
        'local restore is sealed',
      );
    });
    assertEquals(await restoredReplayEntries(db), entries);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('restore custody: only the exact application ACK completes the frozen rows', async function applyFrozenCustodyAck() {
  const dir = await Deno.makeTempDir({ prefix: 'seal-custody-ack-' });
  const store = await openStore({
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65_536,
    maxopenfiles: 8,
    idleseconds: 300,
  }, {
    schemas: { server: serverSchema, tenant: tenantSchema, room: roomSchema },
  });
  try {
    const db = await store.server();
    const identity = {
      id: 'custody-log',
      archiveDigest: 'a'.repeat(64),
      oldBinding: 'b'.repeat(64),
    };
    const destination = 'peer.example';
    const room = '!room:home.example', event = '$same-event';
    const source = 'exact-edu', successor = 'successor-edu';
    const edu = { sequence: 1 };
    const batch = {
      txnId: 'restore-custody-log-1',
      body: '{ "origin": "home.example", "pdus": [], "edus": [] }',
      rows: [{
        room,
        event,
        pos: -1,
        addedMs: 1,
        destination,
        seq: 0,
        attempts: 0,
      }],
      sources: [source],
    };
    const envelope = { destination, txnId: batch.txnId, body: batch.body };
    await db.tx(async function writeSameContentAtDistinctPositions(conn) {
      await writeArchivePrefix(conn, identity, []);
      await enqueueRoomDelivery(conn, room, -1, event, [destination], 1);
      await enqueueRoomDelivery(conn, room, 1, event, [destination], 2);
      await enqueueEdu(conn, source, destination, 'm.test', edu);
      await enqueueEdu(conn, successor, destination, 'm.test', edu);
      await reserveLocalCustody(conn, identity, envelope);
      await sealLocalRestore(conn, 'replacement');
    });
    assert(await freezeBatch(db, destination, batch));
    const [entry] = await restoredReplayEntries(db);
    const journal = new Journal(db, [
      ...LINK_CAPABILITIES,
      ...RETAINED_REPLAY_READERS,
    ]);
    const record = await journal.append('home', {
      ...RETAINED_EGRESS_CAPABILITY,
      source: 'edge',
      incarnation: 'replacement',
      stream: 'retained-egress:' + destination,
      operationId: 'restore-log:' + entry.id,
      payload: { restore: { id: entry.id, digest: entry.digest } },
    });
    const received = { sequence: record.sequence, hash: record.hash };
    const unapplied = {
      sequence: 0,
      hash: record.previous,
    };
    await journal.ack(
      'home',
      record,
      received,
      unapplied,
      [],
      true,
      recordRestoreAck,
    );
    await assertRejects(
      async function acknowledgeNondefinitiveVerdict() {
        await journal.ack(
          'home',
          record,
          received,
          received,
          [{
            ...received,
            result: {
              disposition: 'terminal',
              receipt: {
                status: 503,
                errcode: 'M_UNAVAILABLE',
                error: 'retry',
              },
            },
          }],
          true,
          recordRestoreAck,
        );
      },
      Error,
      'local egress verdict differs',
    );
    assertEquals(await frozenBatch(db, destination, true), batch);
    assertEquals((await restoredReplayEntries(db))[0].result, null);
    assertEquals(await journal.acknowledged('home', record), {
      received,
      applied: unapplied,
    });
    const result: ReplayResult = {
      disposition: 'applied',
      receipt: { status: 200, pdus: {} },
    };
    await journal.ack(
      'home',
      record,
      received,
      received,
      [{
        ...received,
        result,
      }],
      true,
      recordRestoreAck,
    );
    assertEquals(await frozenBatch(db, destination, true), null);
    assertEquals((await restoredReplayEntries(db))[0].result, result);
    assertEquals(await db.query('SELECT pos,state FROM outbox ORDER BY pos'), [
      { pos: -1, state: 'sent' },
      { pos: 1, state: 'pending' },
    ]);
    assertEquals(
      await db.query('SELECT source,state FROM edu_outbox ORDER BY source'),
      [
        { source, state: 'sent' },
        { source: successor, state: 'pending' },
      ],
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('restore seal: enrollment completion contains the exact local manifest after restart', async function sealRetiresKey() {
  await completionSeal(null);
});

Deno.test('restore seal: an ordinary retirement survives confirmation and refuses sealed room replay', async function previouslyRetiredKey() {
  await completionSeal(12);
});

Deno.test('restore seal: replacing an abandoned replacement uses ordinary retirement', async function replaceAfterAbandonment() {
  await completionSeal(12, true);
});

const raceLibrary = './.native/libturso_ffi.so';
const raceServer = 'seal.example';
const raceSlot = 'replacement';
const raceHomePin = 'a'.repeat(64);
const raceEdgePin = 'b'.repeat(64);
const raceVerdict = { status: 200 as const, pdus: {} };

type RestoreWriter = 'finish custody' | 'reserve custody' | 'event' | 'receipt';
type RaceOrder = 'seal first' | 'writer first';

function localWriter(
  writer: RestoreWriter,
  identity: LogIdentity,
  envelope: { destination: string; txnId: string; body: string },
) {
  const userId = '@alice:' + raceServer;
  const roomId = '!room:' + raceServer;
  const pdu: Pdu = {
    type: 'm.room.message',
    room_id: roomId,
    sender: userId,
    content: { msgtype: 'm.text', body: 'local message' },
    prev_events: ['$parent'],
    auth_events: ['$create'],
    depth: 2,
    origin_server_ts: 12,
    hashes: { sha256: 'fixture' },
    signatures: {},
    event_id: '$local',
  };
  return async function write(conn: Conn) {
    switch (writer) {
      case 'finish custody':
        return await finishLocalCustody(conn, identity, envelope, raceVerdict);
      case 'reserve custody':
        return await reserveLocalCustody(conn, identity, envelope);
      case 'event':
        return await appendLocalRoomEvent(
          conn,
          identity,
          `store/rooms/${await keyFor(roomId)}/data.db`,
          roomId,
          pdu.event_id!,
          { pdu, stay: 1, createId: '$create' },
          function commitRoomFixture() {},
        );
      case 'receipt':
        return await appendLocalReceipt(conn, identity, raceSlot, {
          roomId,
          userId,
          receiptType: 'm.read',
          threadId: null,
          eventIds: ['$parent'],
          ts: 12,
          admission: { membershipEvent: '$join' },
        }, []);
    }
  };
}

async function raceRestoreTransactions<A, B>(
  ffi: Turso,
  seal: () => Promise<A>,
  write: () => Promise<B>,
  order: RaceOrder,
  written: Promise<void>,
  release: () => void,
) {
  const begin = ffi.begin;
  const excluded = Promise.withResolvers<void>();
  let sawConflict = false;
  let sealing = order === 'seal first' ? seal() : undefined;
  let writing = order === 'writer first' ? write() : undefined;
  const running = sealing ?? writing!;
  try {
    await Promise.race([
      written,
      running.then(function committedTooEarly() {
        throw new Error(
          'first restore transaction committed before its barrier',
        );
      }),
    ]);
    ffi.begin = async function observeSecondBegin(conn, mode) {
      try {
        await begin.call(this, conn, mode);
      } catch (error) {
        if (error instanceof StoreError && error.conflict) {
          sawConflict = true;
          excluded.resolve();
        }
        throw error;
      }
    };
    // The first has written, but cannot commit. Wait for its contender either
    // to be refused at native BEGIN or to finish under an overlapping snapshot.
    const contending = order === 'seal first'
      ? (writing = write())
      : (sealing = seal());
    await Promise.race([
      excluded.promise,
      contending.then(() => {}, () => {}),
    ]);
  } finally {
    release();
    await Promise.allSettled([sealing, writing]);
    ffi.begin = begin;
  }
  const [sealResult, writeResult] = await Promise.allSettled([
    sealing!,
    writing!,
  ]);
  return { sealResult, writeResult, sawConflict };
}

async function applyRacingCustody(
  home: Database,
  edge: Database,
  pairings: Pairings,
  replacement: string,
  retired: string,
  claim: { archive: string; oldBinding: string; log: string },
  entry: Extract<Awaited<ReturnType<typeof restoredReplayEntries>>[number], {
    family: 'egress';
    provenance: 'local';
  }>,
) {
  await home.tx(function publishCut(conn) {
    return publishBoundCustodyCut(conn, raceSlot, replacement);
  });
  const outgoing = new Journal(edge, RETAINED_REPLAY_READERS);
  const incoming = new Journal(home, RETAINED_REPLAY_READERS);
  const binding = await pairings.captureReplicaBinding(replacement);
  const stream = {
    source: raceSlot,
    incarnation: binding.nodeIncarnation,
    stream: 'retained-egress:' + entry.resource,
  };
  const record = await outgoing.append('home', {
    ...RETAINED_EGRESS_CAPABILITY,
    ...stream,
    operationId: RESTORE_OPERATION_PREFIX + entry.id,
    payload: {
      restore: { id: entry.id, digest: entry.digest },
      source: { ...claim, retired },
      custody: entry.custody,
    },
  });
  await incoming.receive(raceSlot, [record]);
  const owner = new HomeEgress(
    home,
    pairings,
    incoming,
    [raceSlot],
    'direct',
    function noArchiveFact(): never {
      throw new Error('local custody cannot fall back to archive proof');
    },
    function changed() {},
  );
  assert(
    await owner.applyLocalCustody(incoming, stream, raceSlot, replacement),
  );
  return (await incoming.result(raceSlot, 'in', stream, record))?.result;
}

async function restoreSealRace(writer: RestoreWriter, order: RaceOrder) {
  const root = await Deno.makeTempDir({ prefix: 'seal-race-' });
  const ffi = new Turso(raceLibrary);
  const edge = await Db.open(ffi, join(root, 'data.db'), 2 ** 20);
  const schemas = {
    server: serverSchema,
    tenant: tenantSchema,
    room: roomSchema,
  };
  const settings = {
    library: raceLibrary,
    checkpointlogbytes: 2 ** 20,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  const home = await openStore({ ...settings, dir: join(root, 'home') }, {
    schemas,
  });
  const old = await openStore({ ...settings, dir: join(root, 'old') }, {
    schemas,
  });
  try {
    await applySchema(edge, serverSchema);
    const tenant = await openTenant(home, raceServer, { create: true });
    const homeDb = await home.server();
    const hp = new Pairings(
      homeDb,
      tenant.signer(),
      tenant.publicB64,
      raceHomePin,
    );
    const oldDb = await old.server();
    const oldNode = await initializeNode(oldDb, raceServer, raceSlot);
    const predecessor = new Pairings(
      oldDb,
      oldNode.signer(),
      oldNode.publicKey,
      raceEdgePin,
      oldNode,
    );
    const input = {
      node: raceSlot,
      url: 'https://localhost:8448',
      facadePin: raceEdgePin,
      expires: Date.now() + 60_000,
      required: [...LINK_CAPABILITIES],
    };
    const previous = await hp.create(input);
    await predecessor.accept(previous);
    const oldGrant = await hp.grant(
      previous.id,
      await predecessor.challenge(previous.id, previous.secret, raceHomePin),
    );
    await hp.confirm(
      previous.id,
      await predecessor.complete(previous.id, oldGrant, raceHomePin),
    );
    // This fixture makes an unsettled handoff finish without any remote I/O.
    // Home must prove the exact member before it can record the retirement.
    await hp.revoke(previous.id, 8);
    const bundle = await hp.create({
      ...input,
      required: [...input.required, RESTORE_SEAL_CAPABILITY],
    });
    const identity = {
      id: 'race',
      archiveDigest: 'c'.repeat(64),
      oldBinding: createHash('sha256').update(canonicalJson(oldGrant)).digest(
        'hex',
      ),
    };
    await homeDb.tx(async function bindRace(conn) {
      await bindSealFixture(
        conn,
        hp,
        oldGrant,
        bundle.id,
        identity.archiveDigest,
      );
      await captureBoundCustody(conn, bundle.id, previous.id, []);
    });
    const envelope = {
      destination: 'peer.example',
      txnId: 'restore-race-1',
      body: canonicalJson({ origin: raceServer, pdus: [] }),
    };
    await edge.tx(async function initializeRaceLog(conn) {
      await writeArchivePrefix(conn, identity, []);
      if (writer === 'finish custody') {
        await reserveLocalCustody(conn, identity, envelope);
      }
    });
    const node = await initializeNode(edge, raceServer, raceSlot);
    const signer = node.signer();
    const written = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const fp = new Pairings(
      edge,
      {
        ...signer,
        async sign(bytes) {
          if (
            order === 'seal first' &&
            JSON.parse(bytes).kind === 'facade-enrollment-receipt'
          ) {
            written.resolve();
            await release.promise;
          }
          return await signer.sign(bytes);
        },
      },
      node.publicKey,
      raceEdgePin,
      node,
    );
    await fp.accept(bundle);
    const grant = await hp.grant(
      bundle.id,
      await fp.challenge(bundle.id, bundle.secret, raceHomePin),
    );
    const seal = () => fp.complete(bundle.id, grant, raceHomePin);
    const mutate = localWriter(writer, identity, envelope);
    const write = () =>
      restoreLogWriteTx(edge, async function writeLocalRestore(conn) {
        const result = await mutate(conn);
        if (order === 'writer first') {
          written.resolve();
          await release.promise;
        }
        return result;
      });
    const {
      sealResult: sealing,
      writeResult: writing,
      sawConflict,
    } = await raceRestoreTransactions(
      ffi,
      seal,
      write,
      order,
      written.promise,
      release.resolve,
    );
    assert(
      sawConflict,
      'expected native immediate lock exclusion between contenders',
    );
    if (sealing.status === 'rejected') throw sealing.reason;
    const receipt = sealing.value;
    assert(receipt.body.seal);
    await hp.confirm(bundle.id, receipt, 9);

    const entries = await restoredReplayEntries(edge);
    const manifest = entries.map(function member(entry) {
      assert(entry.provenance === 'local');
      const { id, digest, family } = entry;
      return family === 'egress'
        ? {
          id,
          digest,
          family,
          destination: entry.resource,
          unsettled: entry.custody.verdict === null,
        }
        : { id, digest, family };
    });
    const [entry] = entries;
    let applied: unknown;
    if (entry?.provenance === 'local' && entry.family === 'egress') {
      try {
        applied = await applyRacingCustody(
          homeDb,
          edge,
          hp,
          bundle.id,
          previous.id,
          {
            archive: identity.archiveDigest,
            oldBinding: identity.oldBinding,
            log: identity.id,
          },
          entry,
        );
      } catch (error) {
        throw new Error(
          `signed manifest ${
            canonicalJson(receipt.body.seal.manifest)
          } differs from rows ${
            canonicalJson(manifest)
          }; both transactions committed: ${writing.status === 'fulfilled'}`,
          {
            cause: error,
          },
        );
      }
    }
    assertEquals(receipt.body.seal.manifest, manifest);
    if (writer === 'finish custody') {
      assert(entry?.provenance === 'local' && entry.family === 'egress');
      const settled = order === 'writer first';
      assertEquals(writing, { status: 'fulfilled', value: settled });
      assertEquals(entry.custody.verdict, settled ? raceVerdict : null);
      assertEquals(
        applied,
        settled ? { disposition: 'known', receipt: raceVerdict } : {
          disposition: 'refused',
          receipt: { reason: 'key retired before local mode' },
        },
      );
    } else if (order === 'writer first') {
      assertEquals(writing.status, 'fulfilled');
      assertEquals(entries.length, 1);
    } else {
      assert(writing.status === 'rejected');
      assert(writing.reason instanceof MatrixError);
      assertEquals(writing.reason.status, 503);
      assertEquals(writing.reason.errcode, 'M_UNAVAILABLE');
      assertEquals(
        writing.reason.message,
        'M_UNAVAILABLE: local restore is sealed',
      );
      assertEquals(entries, []);
    }
  } finally {
    await old.close();
    await home.close();
    await edge.close();
    ffi.close();
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test('restoreLogWriteTx: enforces immediate mode and serializes disjoint writers', async function restoreLogWriteTxUnit() {
  const seen: unknown[] = [];
  const abort = new AbortController();
  const admit = function check() {};
  const stub: Database = {
    path: 'stub',
    tx(fn, options) {
      seen.push(options);
      return fn({} as Conn);
    },
    query() {
      return Promise.resolve([]);
    },
    execute() {
      return Promise.resolve(0);
    },
    exec() {
      return Promise.resolve();
    },
  };
  assertEquals(
    await restoreLogWriteTx(stub, () => Promise.resolve('default')),
    'default',
  );
  assertEquals(
    await restoreLogWriteTx(stub, () => Promise.resolve('opts'), {
      signal: abort.signal,
      admit,
    }),
    'opts',
  );
  assertEquals(seen, [
    { mode: 'immediate' },
    { signal: abort.signal, admit, mode: 'immediate' },
  ]);

  const root = await Deno.makeTempDir({ prefix: 'restore-write-tx-' });
  const ffi = new Turso(raceLibrary);
  const db = await Db.open(ffi, join(root, 'data.db'), 2 ** 20);
  try {
    await db.exec(
      'CREATE TABLE left_rows(v INTEGER); CREATE TABLE right_rows(v INTEGER);',
    );
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const {
      sealResult: first,
      writeResult: second,
      sawConflict,
    } = await raceRestoreTransactions(
      ffi,
      () =>
        restoreLogWriteTx(db, async function firstWriter(conn) {
          await conn.execute('INSERT INTO left_rows VALUES(1)');
          entered.resolve();
          await release.promise;
          return 'first';
        }),
      () =>
        restoreLogWriteTx(db, async function secondWriter(conn) {
          const rows = await conn.query('SELECT v FROM left_rows');
          await conn.execute('INSERT INTO right_rows VALUES(?)', [rows.length]);
          return rows.length;
        }),
      'seal first',
      entered.promise,
      release.resolve,
    );
    assert(sawConflict);
    assertEquals(first, { status: 'fulfilled', value: 'first' });
    assertEquals(second, { status: 'fulfilled', value: 1 });
    assertEquals(await db.query('SELECT v FROM right_rows'), [{ v: 1 }]);
  } finally {
    await db.close();
    ffi.close();
    await Deno.remove(root, { recursive: true });
  }
});

for (
  const writer of [
    'finish custody',
    'reserve custody',
    'event',
    'receipt',
  ] as const
) {
  for (const order of ['seal first', 'writer first'] as const) {
    Deno.test(`restore seal race: ${writer}, ${order}`, async function serializedRestoreWrites() {
      for (let iteration = 0; iteration < 3; iteration++) {
        await restoreSealRace(writer, order);
      }
    });
  }
}

async function completionSeal(priorCut: number | null, abandonFirst = false) {
  const root = await Deno.makeTempDir({ prefix: 'seal-' });
  const tls = await facadeTls();
  const { homePin, facadePin: edgePin } = tls;
  const server = 'seal.example', slot = 'replacement';
  const schemas = {
    server: serverSchema,
    tenant: tenantSchema,
    room: roomSchema,
  };
  function settings(id: string) {
    return {
      dir: join(root, id),
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65_536,
      maxopenfiles: 8,
      idleseconds: 300,
    };
  }
  let home = await openStore(settings('home'), { schemas });
  let edge = await openStore(settings('edge'), { schemas });
  const oldStore = await openStore(settings('old'), { schemas });
  let oldTransport: Awaited<ReturnType<typeof startLinkTransport>> | undefined;
  let replayWorker: ReturnType<typeof startRestoreReplay> | undefined;
  async function edgePairings(store = edge) {
    const db = await store.server();
    const node = await initializeNode(db, server, slot);
    return {
      node,
      pairing: new Pairings(db, node.signer(), node.publicKey, edgePin, node),
    };
  }
  function noArchiveFact(): never {
    throw new Error('local receipts cannot fall back to archive proof');
  }
  try {
    const tenant = await openTenant(home, server, { create: true });
    let hp = new Pairings(
      await home.server(),
      tenant.signer(),
      tenant.publicB64,
      homePin,
    );
    const oldIdentity = await edgePairings(oldStore);
    oldTransport = await startLinkTransport({
      hostname: '127.0.0.1',
      port: 0,
      tls: tls.facade,
      authorize: (pin) => oldIdentity.pairing.allowsHome(pin),
      handle: linkHandler({
        server,
        node: slot,
        incarnation: oldIdentity.node.incarnation,
        pairings: () => Promise.resolve(oldIdentity.pairing),
        journal: new Journal(await oldStore.server(), LINK_CAPABILITIES),
        limits: { maxItems: 10, maxBytes: 1024 * 1024 },
      }),
    });
    const input = {
      node: slot,
      url: oldTransport.url,
      facadePin: edgePin,
      expires: Date.now() + 60_000,
      required: [...LINK_CAPABILITIES],
    };
    const old = await hp.create(input);
    const archive = join(root, 'archive-snapshot');
    await Deno.mkdir(archive);
    const enrollOld = async function enrollOld() {
      const { node, pairing } = oldIdentity;
      await pairing.accept(old);
      const grant = await hp.grant(
        old.id,
        await pairing.challenge(old.id, old.secret, homePin),
      );
      await hp.confirm(
        old.id,
        await pairing.complete(old.id, grant, homePin),
      );
      await oldStore.snapshot(join(archive, 'store'));
      return {
        key: node.keyId,
        oldSigner: node.signer(),
        oldGrant: grant,
        oldBinding: createHash('sha256').update(canonicalJson(grant)).digest(
          'hex',
        ),
      };
    };
    const { key, oldBinding, oldGrant, oldSigner } = await enrollOld();
    const revocation = priorCut === null || abandonFirst
      ? await hp.revokeForRestore(old.id)
      : await hp.revoke(old.id, priorCut);
    const restoreInput = {
      ...input,
      required: [...input.required, RESTORE_SEAL_CAPABILITY],
    };
    const identity = {
      id: 'recovery-log',
      archiveDigest: 'c'.repeat(64),
      oldBinding,
    };
    const registry = await home.server();
    if (abandonFirst) {
      assert(priorCut !== null);
      const abandoned = await hp.create(restoreInput);
      await registry.tx(function bindAbandoned(conn) {
        return bindSealFixture(
          conn,
          hp,
          oldGrant,
          abandoned.id,
          identity.archiveDigest,
        );
      });
      await hp.revoke(abandoned.id, priorCut);
      await hp.revokeForRestore(old.id);
    }
    const bundle = await hp.create(restoreInput);
    const file = await describePayload(archive, 'store/server/data.db');
    await installArchiveBlob(join(archive, file.path), edge.directory, file);
    await tenant.tx(function createAlice(tx) {
      return tx.users.insert('alice', 'Alice');
    });
    const userId = '@alice:' + server;
    const { roomId } = await createRoom(home, {
      creator: userId,
      preset: 'private_chat',
    }, tenant.signer());
    await project(home, roomId);
    const room = await openRoom(home, roomId);
    const { stay, createId } = await room.tx(async function opening(tx) {
      const stay = await tx.segments.openStay();
      assert(stay);
      const createId = await roomCreateId(tx, stay.id);
      assert(createId);
      return { stay: stay.id, createId };
    });
    const archivedRoom = join(root, 'room-snapshot');
    await Deno.mkdir(archivedRoom);
    await home.snapshot(join(archivedRoom, 'store'));
    const roomFile = await describePayload(
      archivedRoom,
      `store/rooms/${await keyFor(roomId)}/data.db`,
    );
    await installArchiveBlob(
      join(archivedRoom, roomFile.path),
      edge.directory,
      roomFile,
    );
    const localMessage = function localMessage(body: string, ts = 12) {
      return {
        type: 'm.room.message',
        sender: userId,
        content: { msgtype: 'm.text', body },
        origin_server_ts: ts,
      };
    };
    const parent = await room.tx(function buildParent(tx) {
      return buildInTx(tx, roomId, localMessage('parent'), oldSigner);
    });
    const folded = await foldLocalRoom(room, [{
      id: parent.event_id!,
      pdu: parent,
      createId,
      stay,
      ordinal: 1,
    }]);
    const child = await folded.room.tx(function buildChild(tx) {
      return buildInTx(tx, roomId, localMessage('child', 13), oldSigner);
    });
    assertEquals(child.prev_events, [parent.event_id]);
    const nonmember = await room.tx(function buildNonmember(tx) {
      return buildInTx(tx, roomId, localMessage('not committed'), oldSigner);
    });
    const [joinEvent] = await (await home.room(roomId)).query(
      "SELECT id FROM events WHERE json_extract(pdu,'$.type')='m.room.member' AND json_extract(pdu,'$.state_key')=?",
      [userId],
    );
    assert(joinEvent);
    const mark = {
      roomId,
      userId,
      receiptType: 'm.read' as const,
      threadId: null,
      eventIds: [String(joinEvent.id)],
      ts: 1,
      admission: { membershipEvent: String(joinEvent.id) },
    };
    const uncertain = {
      destination: 'held.example',
      txnId: 'restore-recovery-log-1',
      body: canonicalJson({ origin: server, pdus: [] }),
    };
    const acknowledged = {
      ...uncertain,
      destination: 'acknowledged.example',
      txnId: 'restore-recovery-log-2',
    };
    const localOnly = {
      ...uncertain,
      destination: 'local-only.example',
      txnId: 'restore-recovery-log-3',
    };
    const archived = {
      ...uncertain,
      txnId: 'archived-batch',
      mode: 'facade',
    };
    await (await home.server()).tx(async function bindVerifiedFixture(conn) {
      await bindSealFixture(
        conn,
        hp,
        oldGrant,
        bundle.id,
        identity.archiveDigest,
      );
      await captureBoundCustody(conn, bundle.id, old.id, [{
        destination: archived.destination,
        txn_id: archived.txnId,
        body: archived.body,
        mode: archived.mode,
        fence: 'archived-fence',
        result_json: null,
      }]);
    });
    const retiredKey = async function retiredKey() {
      return (await homePublicKeys(await home.server(), {
        server,
        keyId: tenant.signer().keyId,
        publicKey: tenant.publicB64,
      })).keys.find((entry) => entry.keyId === key)?.retiredAt;
    };
    assertEquals(await retiredKey(), priorCut);
    // Delivery can resume after the state change was committed but the signed
    // receipt was not. Its retry must reuse that receipt and not retire the key.
    const revocations = await home.server();
    await revocations.execute(
      'UPDATE facade_pairings SET revocation_json=NULL WHERE id=?',
      [old.id],
    );
    for (const _delivery of [1, 2]) {
      await enrollLink(hp, old.id, tls.home);
      assertEquals((await oldIdentity.pairing.status())[0].state, 'revoked');
      assertEquals(await retiredKey(), priorCut);
      const [saved] = await revocations.query(
        'SELECT revocation_json FROM facade_pairings WHERE id=?',
        [old.id],
      );
      assertEquals(JSON.parse(String(saved.revocation_json)), revocation);
    }
    await hp.revoke(old.id, 8);
    assertEquals(await retiredKey(), priorCut);
    const localDb = await edge.server();
    await localDb.tx(async function addReceipt(conn) {
      await writeArchivePrefix(conn, identity, []);
      await recordRetainedArchiveFile(conn, identity.archiveDigest, file);
      await appendLocalReceipt(conn, identity, slot, mark, []);
      await recordRetainedArchiveFile(conn, identity.archiveDigest, roomFile);
      await reserveLocalCustody(conn, identity, uncertain);
      await reserveLocalCustody(conn, identity, acknowledged);
      await finishLocalCustody(conn, identity, acknowledged, {
        status: 200,
        pdus: {},
      });
      await reserveLocalCustody(conn, identity, localOnly);
    });
    const { node, pairing: fp } = await edgePairings();
    await fp.accept(bundle);
    const grant = await hp.grant(
      bundle.id,
      await fp.challenge(bundle.id, bundle.secret, homePin),
    );
    const beforeRollback = await restoredReplayEntries(localDb);
    await assertRejects(
      () =>
        localDb.tx(async function rollBackSeal(conn) {
          await sealLocalRestore(conn, bundle.id);
          assertEquals(await localRestoreSealed(conn), true);
          throw new Error('abort enrollment transaction after seal insertion');
        }),
      Error,
      'abort enrollment transaction after seal insertion',
    );
    assertEquals(await localRestoreSealed(localDb), false);
    assertEquals(await restoredReplayEntries(localDb), beforeRollback);
    const appended = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const admitted = Promise.withResolvers<void>();
    const finishRequest = Promise.withResolvers<void>();
    const localMatrix = localMatrixDrain(
      () => localRestoreSealed(localDb),
      async function holdAdmittedRead() {
        admitted.resolve();
        await finishRequest.promise;
        return new Response(null, { status: 204 });
      },
    );
    const request = new Request('http://localhost/_matrix/client/v3/sync');
    const info = {} as Deno.ServeHandlerInfo<Deno.NetAddr>;
    const reading = localMatrix.handle(request, info);
    await Promise.race([admitted.promise, reading]);
    const writing = localDb.tx(async function commitAdmittedEvents(conn) {
      for (const pdu of [parent, child]) {
        await appendLocalRoomEvent(
          conn,
          identity,
          roomFile.path,
          roomId,
          pdu.event_id!,
          { pdu, stay, createId },
          function admitFixture() {},
        );
      }
      appended.resolve();
      await release.promise;
    });
    await Promise.race([appended.promise, writing]);
    const sealing = fp.complete(bundle.id, grant, homePin);
    release.resolve();
    const [first] = await Promise.all([sealing, writing]);
    const draining = localMatrix.drain();
    finishRequest.resolve();
    await draining;
    assertEquals((await reading).status, 204);
    const entries = await restoredReplayEntries(localDb);
    const [local, ...localEvents] = entries.filter(function replayed(entry) {
      return entry.family !== 'egress';
    });
    const { seal } = first.body;
    assert(seal, 'fresh grant receipt must carry the local seal');
    assertEquals(
      seal.manifest,
      entries.map(function member(entry) {
        assert(entry.provenance === 'local');
        const { id, digest } = entry;
        return entry.family === 'egress'
          ? {
            family: entry.family,
            id,
            digest,
            destination: entry.custody.destination,
            unsettled: entry.custody.verdict === null,
          }
          : { family: entry.family, id, digest };
      }),
    );
    assertEquals(await retiredKey(), priorCut);
    await edge.close();
    edge = await openStore(settings('edge'), { schemas });
    assertEquals(
      await openLocalView(settings('edge'), edge, server),
      undefined,
    );
    const retried = await (await edgePairings()).pairing.complete(
      bundle.id,
      grant,
      homePin,
    );
    assertEquals(retried, first);
    const edgeDb = await edge.server();
    const refused = await assertRejects(
      () =>
        edgeDb.tx((conn) => appendLocalReceipt(conn, identity, slot, mark, [])),
      MatrixError,
      'local restore is sealed',
    );
    assertEquals(refused.status, 503);
    assertEquals(await restoredReplayEntries(edgeDb), entries);
    assertEquals(await describePayload(archive, file.path), file);
    assertEquals(await describePayload(archivedRoom, roomFile.path), roomFile);
    for (const payload of [file, roomFile]) {
      await withVerifiedArchiveFile(
        join(
          restoreArchiveRoot(edge.directory),
          archiveBlobName(payload.sha256),
        ),
        payload,
        async function verifyUnchangedBlob() {},
      );
    }
    const altered = {
      ...first.body,
      seal: { ...seal, digest: '0'.repeat(64) },
    };
    await assertRejects(
      async function confirmBadDigest() {
        await hp.confirm(bundle.id, {
          body: altered,
          signature: await node.signer().sign(canonicalJson(altered)),
        });
      },
      Error,
      'restore seal differs from its manifest',
    );
    assertEquals(await retiredKey(), priorCut);
    const confirmation = priorCut === null ? 9 : 14;
    await hp.confirm(bundle.id, retried, confirmation);
    assertEquals(await retiredKey(), priorCut ?? confirmation);
    assertEquals(
      (await hp.connection(bundle.id))?.state,
      'paired',
    );
    const homeDb = await home.server();
    const loaded = loadedConfig();
    const media = join(root, 'home-media');
    await Deno.mkdir(media);
    const backup = join(root, 'home-backup');
    const sourceConfig = {
      ...loaded.config,
      server: { ...loaded.config.server, name: server },
      store: { ...loaded.config.store, ...settings('home') },
      media: { ...loaded.config.media, root: media },
      federation: { ...loaded.config.federation, enabled: false },
      backup: { ...loaded.config.backup, encrypt: false },
    };
    await createBackup(home, backup, {
      ...loaded,
      config: sourceConfig,
      configPath: null,
    });
    const restoredConfig = {
      ...sourceConfig,
      store: { ...sourceConfig.store, ...settings('restored-home') },
      media: { ...sourceConfig.media, root: join(root, 'restored-media') },
    };
    await restoreBackup(backup, {}, {
      ...loaded,
      config: restoredConfig,
      configPath: null,
    });
    const restored = await openStore(restoredConfig.store, { schemas });
    try {
      const db = await restored.server();
      const pairings = new Pairings(
        db,
        tenant.signer(),
        tenant.publicB64,
        homePin,
      );
      const key = await db.tx(function readRestoredRetirement(conn) {
        return pairings.retiredReplayKey(conn, old.id, oldBinding, bundle.id);
      });
      assertEquals(key.retirementKind, priorCut === null ? 'seal' : 'ordinary');
      assertEquals(key.retiredAt, priorCut ?? confirmation);
    } finally {
      await restored.close();
    }
    const cut = await readCustodyCut(homeDb, bundle.id);
    assert(cut);
    // A recorded verdict does not need a retry, but the home journal must
    // account for it before releasing the lane to ordinary work.
    const held = [
      acknowledged.destination,
      uncertain.destination,
      localOnly.destination,
    ];
    assertEquals(cut.destinations, held);
    assertEquals(cut.published, false);
    const claim = {
      archive: identity.archiveDigest,
      oldBinding,
      retired: old.id,
      log: identity.id,
    };
    const member = seal.manifest.find(function localOnlyFact(fact) {
      return fact.family === 'egress' &&
        fact.destination === localOnly.destination;
    });
    assert(member?.family === 'egress');
    await homeDb.tx(async function checkCustodyProof(conn) {
      assert(await hp.provesSealedLocal(conn, bundle.id, claim, member));
      assertEquals(
        await hp.provesSealedLocal(conn, bundle.id, claim, {
          ...member,
          destination: acknowledged.destination,
        }),
        false,
      );
      assertEquals(
        await hp.provesSealedLocal(conn, bundle.id, claim, {
          ...member,
          unsettled: false,
        }),
        false,
      );
    });
    await homeDb.tx(async function publishAndSettleArchived(conn) {
      assertEquals(await publishBoundCustodyCut(conn, slot, bundle.id), held);
      assertEquals(
        await publishCustodySettlement(conn, slot, bundle.id, old.id, archived),
        { settled: false },
      );
    });
    assertEquals((await readCustodyCut(homeDb, bundle.id))?.destinations, held);
    for (const mode of ['facade', 'direct'] as const) {
      const owner = new HomeEgress(
        homeDb,
        hp,
        new Journal(homeDb, LINK_CAPABILITIES),
        [slot],
        mode,
        noArchiveFact,
        function changed() {},
      );
      const select =
        owner.delivery(settings('home'), home, server).recovery!.select;
      assertEquals(await select(uncertain.destination), 'held');
      assertEquals(await select(localOnly.destination), 'held');
      assertEquals(await select(acknowledged.destination), 'held');
      assertEquals(await select('unaffected.example'), null);
    }
    if (priorCut === null) {
      await exerciseSealedDispatchVerdict(
        homeDb,
        edgeDb,
        (await edgePairings()).pairing,
        slot,
        bundle.id,
        localOnly,
      );
    }
    assert(local.provenance === 'local' && local.family === 'domain');
    const errors: string[] = [];
    let roomReady = false;
    let publishAfterReadiness: (() => Promise<void>) | undefined;
    const firstAttempt = Promise.withResolvers<void>();
    const releaseAttempt = Promise.withResolvers<void>();
    const replayApp = {
      store: settings('edge'),
      directory: edge.directory,
      async requireScope(scope: string) {
        if (scope !== 'room:' + roomId || roomReady) return;
        firstAttempt.resolve();
        await releaseAttempt.promise;
        throw new MatrixError(503, 'M_UNAVAILABLE', 'replica unavailable');
      },
      watchReadiness(publish: () => Promise<void>) {
        publishAfterReadiness = publish;
        return function unwatch() {
          publishAfterReadiness = undefined;
        };
      },
      changed() {},
      blocked(_entry: unknown, error: unknown) {
        errors.push(String(error));
      },
    };
    const replay = replayWorker = startRestoreReplay(edgeDb, replayApp);
    const fresh = (await edgePairings()).pairing;
    const binding = await fresh.captureReplicaBinding();
    const edgeCustody = new Journal(edgeDb, RETAINED_REPLAY_READERS);
    const firstRoom = () =>
      edgeCustody.outgoing('home', {
        source: slot,
        incarnation: binding.nodeIncarnation,
        stream: 'room:' + roomId,
      }, RESTORE_OPERATION_PREFIX + localEvents[0].id);
    const firstScan = replay.hello(binding, true);
    await Promise.race([firstAttempt.promise, firstScan]);
    try {
      assertEquals(await localRestoreSealed(edgeDb), true);
      assertEquals(
        (await restoredReplayEntries(edgeDb)).find((entry) =>
          entry.id === localEvents[0].id
        )?.result,
        null,
      );
      assertEquals(await firstRoom(), null);
    } finally {
      releaseAttempt.resolve();
      await firstScan;
    }
    assertEquals(await firstRoom(), null);
    roomReady = true;
    await publishAfterReadiness?.();
    assert(
      await firstRoom(),
      'scope publication must place the sealed event without another hello or ACK',
    );
    assertEquals(errors, []);
    const homeCustody = new Journal(homeDb, RETAINED_REPLAY_READERS);
    const custodyOwner = new HomeEgress(
      homeDb,
      hp,
      homeCustody,
      [slot],
      'direct',
      noArchiveFact,
      function changed() {},
    );
    const receiveLocalCustody = async function receiveLocalCustody(
      destination: string,
    ) {
      const stream = {
        source: slot,
        incarnation: binding.nodeIncarnation,
        stream: 'retained-egress:' + destination,
      };
      const page = await edgeCustody.page(
        'home',
        'out',
        stream,
        0,
        { maxItems: 10, maxBytes: 100_000 },
        true,
      );
      assertEquals(page.records.length, 1);
      await homeCustody.receive(slot, page.records);
      return {
        apply: function apply() {
          return custodyOwner.applyLocalCustody(
            homeCustody,
            stream,
            slot,
            bundle.id,
          );
        },
        result: async function result() {
          return (await homeCustody.result(slot, 'in', stream, page.head))
            ?.result;
        },
      };
    };
    const known = await receiveLocalCustody(acknowledged.destination);
    assert(
      await known.apply(),
      'home must apply the definitive local custody without transport',
    );
    assertEquals(await known.result(), {
      disposition: 'known',
      receipt: { status: 200, pdus: {} },
    });
    assertEquals(
      await readCustodyCut(homeDb, bundle.id),
      cut && {
        ...cut,
        archive: [],
        destinations: [uncertain.destination, localOnly.destination],
        local: cut.local.filter(function stillOwed(fact) {
          return fact.destination !== acknowledged.destination;
        }),
        published: true,
      },
    );
    const retry = await receiveLocalCustody(localOnly.destination);
    if (priorCut === null) {
      await assertRejects(
        retry.apply,
        LinkError,
        'awaits its destination owner',
      );
      assertEquals(await retry.result(), undefined);
      assertEquals((await readCustodyCut(homeDb, bundle.id))?.destinations, [
        uncertain.destination,
        localOnly.destination,
      ]);
    } else {
      assert(await retry.apply());
      assertEquals(await retry.result(), {
        disposition: 'refused',
        receipt: { reason: 'key retired before local mode' },
      });
    }
    const proposal = await homeCustody.outgoing(
      slot,
      {
        source: 'home',
        incarnation: bundle.id,
        stream: 'egress:' + localOnly.destination,
      },
      'egress:propose:' +
        canonicalJson([localOnly.destination, localOnly.txnId]),
    );
    if (priorCut === null) {
      assert(proposal);
      const accepted = await edgeCustody.acknowledgement(
        'home',
        proposal.record,
        EMPTY_CUT,
        { maxItems: 10, maxBytes: 100_000 },
        true,
      );
      assertEquals(accepted.applied.sequence, proposal.record.sequence);
      await homeCustody.ack(
        slot,
        proposal.record,
        accepted.received,
        accepted.applied,
        accepted.results,
      );
      assert(await retry.apply());
      assertEquals(await retry.result(), {
        disposition: 'terminal',
        receipt: { status: 403, errcode: 'M_FORBIDDEN', error: 'peer refusal' },
      });
    } else assertEquals(proposal, null);
    assertEquals(await retry.apply(), false);
    assertEquals((await readCustodyCut(homeDb, bundle.id))?.destinations, [
      uncertain.destination,
    ]);
    const journal = new Journal(edgeDb, [RETAINED_DOMAIN_CAPABILITY]);
    const { records } = await journal.page(
      'home',
      'out',
      {
        source: slot,
        incarnation: node.incarnation,
        stream: 'domain:' + userId,
      },
      0,
      { maxBytes: 100_000, maxItems: 10 },
    );
    assertEquals(records.map((record) => record.payload), [{
      kind: 'retained-domain',
      restore: { id: local.id, digest: local.digest, local: identity.id },
      claim: { archive: identity.archiveDigest, retired: old.id, oldBinding },
      operation: local.receipt,
    }]);
    const homeDB = await home.server();
    const source = {
      archive: identity.archiveDigest,
      retired: old.id,
      oldBinding,
      log: identity.id,
    };
    await homeDB.tx(async function checkManifestIdentities(conn) {
      const [fact] = seal.manifest;
      assert(await hp.provesSealedLocal(conn, bundle.id, source, fact));
      for (const change of [{ id: 'other' }, { digest: 'f'.repeat(64) }]) {
        assert(
          !await hp.provesSealedLocal(conn, bundle.id, source, {
            ...fact,
            ...change,
          }),
        );
      }
      assert(
        !await hp.provesSealedLocal(conn, bundle.id, {
          ...source,
          log: 'other',
        }, fact),
      );
      const digest = createHash('sha256').update(canonicalJson(nonmember))
        .digest('hex');
      assert(
        !await hp.provesSealedLocal(conn, bundle.id, source, {
          family: 'room',
          id: `room:${roomId}:${nonmember.event_id}`,
          digest,
        }),
      );
    });
    await exportOwnerControl(home, tenant, hp, bundle.id);
    await exportAccountAuth(home, tenant, hp, bundle.id, 'alice', false);
    const [record] = records;
    const incoming = new Journal(homeDB, [RETAINED_DOMAIN_CAPABILITY]);
    const owner = new DomainOperations(home, tenant, hp);
    await incoming.receive(slot, [record]);
    assert(await owner.apply(incoming, record, bundle.id, noArchiveFact));
    const applied = await incoming.result(slot, 'in', record, record);
    assertEquals((applied?.result as ReplayResult)?.disposition, 'applied');
    await incoming.receive(slot, [record]);
    assertEquals(
      await owner.apply(incoming, record, bundle.id, noArchiveFact),
      false,
    );
    assertEquals(await receiptOperations(homeDB, userId), [local.receipt]);
    assertEquals(
      (await receiptRows(homeDB, roomId)).map((row) => row.eventIds),
      [mark.eventIds],
    );
    const roomStream = { ...record, stream: 'room:' + roomId };
    const outRoom = new Journal(edgeDb, [RETAINED_ROOM_CAPABILITY]);
    const inRoom = new Journal(homeDB, [RETAINED_ROOM_CAPABILITY]);
    const receiver = new RoomReplicas(
      home,
      hp,
      server,
      productionKeyResolver(
        homeVerificationKeys(homeDB, tenant.signer(), tenant.publicB64),
      ),
      () => settings('home'),
    );
    let after = 0;
    for (const [index, pdu] of [parent, child].entries()) {
      const { records } = await outRoom.page('home', 'out', roomStream, after, {
        maxBytes: 100_000,
        maxItems: 10,
      });
      const [candidate] = records;
      assert(
        candidate,
        'sealed local event must be placed in the room journal',
      );
      assertEquals(records.length, 1);
      assertEquals((candidate.payload as { bytes: string[] }).bytes, [
        canonicalJson(pdu),
      ]);
      await inRoom.receive(slot, records);
      assert(await receiver.apply(inRoom, roomStream, bundle.id));
      const applied = await inRoom.result(slot, 'in', roomStream, candidate);
      const refused = priorCut !== null;
      assertEquals(
        (applied?.result as ReplayResult)?.disposition,
        refused ? 'refused' : 'applied',
      );
      if (refused) {
        assertEquals(applied?.result, {
          disposition: 'refused',
          receipt: { roomId, reason: 'key retired before local mode' },
        });
      }
      await inRoom.receive(slot, records);
      assertEquals(await receiver.apply(inRoom, roomStream, bundle.id), false);
      assertEquals(
        (await room.tx((tx) => tx.events.getStatus(pdu.event_id!)))?.standing,
        refused ? undefined : 'accepted',
      );
      after = candidate.sequence;
      await edgeDb.tx(function acceptFixtureResult(conn) {
        return recordRestoreResult(
          conn,
          localEvents[index],
          applied!.result as ReplayResult,
        );
      });
      if (refused) {
        const saved = (await restoredReplayEntries(edgeDb)).find(
          function exactRefusal(entry) {
            return entry.id === localEvents[index].id;
          },
        );
        assertEquals(saved?.result, applied?.result);
      }
      await replay.hello(await fresh.captureReplicaBinding(), true);
    }
    const published = await (await home.room(roomId)).query(
      "SELECT event FROM changes WHERE kind='event' AND event IN (?,?) ORDER BY pos",
      [parent.event_id!, child.event_id!],
    );
    assertEquals(
      published.map(({ event }) => event),
      priorCut === null ? [parent.event_id!, child.event_id!] : [],
    );
    assertEquals(
      await room.tx((tx) => tx.events.getStatus(nonmember.event_id!)),
      null,
    );
    await home.close();
    home = await openStore(settings('home'), { schemas });
    hp = new Pairings(
      await home.server(),
      tenant.signer(),
      tenant.publicB64,
      homePin,
    );
    await hp.confirm(bundle.id, first, confirmation + 1);
    assertEquals(await retiredKey(), priorCut ?? confirmation);
    const changed = {
      ...first.body,
      seal: {
        ...seal,
        manifest: [],
        last: null,
        digest: createHash('sha256').update('[]').digest('hex'),
      },
    };
    await assertRejects(
      async function confirmChangedManifest() {
        await hp.confirm(bundle.id, {
          body: changed,
          signature: await node.signer().sign(canonicalJson(changed)),
        });
      },
      Error,
      'enrollment transcript collision',
    );
    assertEquals(await retiredKey(), priorCut ?? confirmation);
  } finally {
    await oldTransport?.close();
    await oldStore.close();
    await replayWorker?.close();
    await edge.close();
    await home.close();
    await Deno.remove(root, { recursive: true });
    await tls.close();
  }
}

async function bindSealFixture(
  conn: Conn,
  pairings: Pairings,
  grant: Grant,
  replacement: string,
  archive: string,
) {
  const proof = await pairings.checkArchiveReplacement(
    conn,
    grant,
    replacement,
    true,
  );
  await conn.execute(
    'INSERT INTO facade_restore_bindings(replacement,archive,retired,old_binding) VALUES(?,?,?,?)',
    [proof.replacement, archive, proof.retired, proof.fingerprint],
  );
}
