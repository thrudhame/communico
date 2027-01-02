import { assert, assertEquals, assertRejects } from '@std/assert';
import { freezeHistoricalEduBatch } from '#tests/fixtures/historical-frozen-batch.ts';
import {
  completeBatch,
  enqueueEdu,
  freezeBatch,
  frozenBatch,
  pendingEdus,
  retireUngrantableBatch,
  UnattemptedBatch,
} from '#engine/server/delivery.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { historicalServerSchema } from './fixtures/server-schema-history.ts';
import {
  completeHistoricalPairing,
  confirmHistoricalPairing,
} from './fixtures/historical-pairing.ts';
import {
  openHistoricalJournalForSeed,
  sealHistoricalJournalSeed,
} from './fixtures/historical-journal.ts';
import { openStore } from '#engine/store/index.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import { enrolledTenant, initializeNode } from '#engine/facade/identity.ts';
import { exportPublicReplica, PublicReplicas } from '#engine/facade/public.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import { Journal } from '#engine/facade/journal.ts';
import {
  type DevicePublicationCheck,
  type EgressEnvelope,
  EgressOwner,
} from '#engine/facade/egress.ts';
import { LINK_CAPABILITIES, LINK_SUPPORTED } from '#engine/facade/protocol.ts';
import type { Database } from '#engine/store/db.ts';
import {
  HomeEgress,
  prepareHomeDeviceReset,
} from '#engine/facade/home-egress.ts';
import type { Dispatch } from '#engine/server/delivery.ts';
import {
  dispatchBatch,
  peerStatus,
  recordFailure,
  startSender,
} from '#engine/federation/sender.ts';
import { resetCaCertsForTests } from '#engine/federation/client.ts';
import { bounded } from './helpers/server-process.ts';
import { watchdog } from './support/ordering.ts';
import { config, setConfigForTests } from '#engine/config.ts';
import { updateDeviceName, upsertDevice } from '#engine/tenant/devices.ts';
import { validateUpload } from '#engine/tenant/e2ee.ts';
import { deviceIdentity } from '#engine/tenant/txns.ts';
import { projectTenant } from '#engine/server/project-tenant.ts';
import { project } from '#engine/server/project.ts';
import { roomSchema } from '#engine/room/index.ts';
import { sendLocal } from '#engine/room/ingest.ts';
import { genesis } from './fixtures/genesis.ts';
import { startFakeServer } from './federation/fake-server.ts';
import { fixture as f2Fixture } from './support/facade-device-link-fixture.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { StoragePressureError } from '#engine/store/pressure.ts';
import { deviceDelta, remoteDeviceSnapshot } from '#engine/e2ee-remote.ts';
import {
  acceptDeviceDelta,
  cachedDeviceKeys,
  installDeviceSnapshot,
  recoveryCut,
} from '#engine/server/remote-devices.ts';
import { reconcileDeviceRoom } from '#engine/server/e2ee.ts';

function localDispatch(owner: EgressOwner): Dispatch {
  const dispatch = Reflect.get(owner, 'dispatchLocal');
  assertEquals(
    typeof dispatch,
    'function',
    'destination owner must publish facade-authored work',
  );
  return dispatch.bind(owner);
}

async function requeueSerialDelta(t: Deno.TestContext) {
  const f = await f2Fixture(true, 2);
  let remote: Awaited<ReturnType<typeof f.open>> | undefined;
  try {
    remote = await f.open('remote');
    const user = '@alice:logical.test', destination = 'remote.test';
    const homeDb = await f.home.server();
    await homeDb.execute(
      'INSERT INTO device_subscriptions VALUES(?,?,1,1,0,NULL)',
      [user, destination],
    );
    await projectTenant(f.home, 'logical.test');
    const legacy = (await pendingEdus(homeDb, destination, 10)).at(-1)!;
    assertEquals(legacy.content.device_display_name, 'legacy home 1');
    // The retirement boundary preserves distinct offered payloads even when
    // the tenant owner identifies them by the same publication ID.
    const sameCut = {
      ...legacy.content,
      device_id: '',
      prev_id: [],
      deleted: true,
    };
    await homeDb.tx((tx) =>
      enqueueEdu(tx, 'same-cut', destination, legacy.edu_type, sameCut)
    );
    const other = {
      sender: user,
      message_id: 'frozen-message',
      type: 'm.test',
      messages: { '@bob:remote.test': { PHONE: { exact: 1 } } },
    };
    await homeDb.tx((tx) =>
      enqueueEdu(tx, 'other', destination, 'm.direct_to_device', other)
    );
    await homeDb.tx((tx) =>
      enqueueEdu(
        tx,
        legacy.source,
        'other.test',
        legacy.edu_type,
        legacy.content,
      )
    );
    const freeze = async function freeze(
      txnId: string,
      reliable: Awaited<ReturnType<typeof pendingEdus>>,
    ) {
      const batch = {
        txnId,
        body: JSON.stringify({
          origin: 'logical.test',
          origin_server_ts: 1,
          pdus: [],
          edus: reliable.map(({ edu_type, content }) => ({
            edu_type,
            content,
          })),
        }),
        rows: [],
        sources: reliable.map(({ source }) => source),
      };
      assert(await freezeBatch(homeDb, destination, batch));
      return { ...batch, destination };
    };
    const original = await freeze(
      'frozen-before-f2',
      await pendingEdus(homeDb, destination, 10),
    );
    const device = await deviceIdentity(f.ht, 'alice', 'LAN');
    assert(device);
    await f.ht.tx((tx) =>
      tx.e2ee.upload(
        device,
        validateUpload(
          {
            device_keys: {
              user_id: user,
              device_id: 'LAN',
              algorithms: [],
              keys: {},
              signatures: {},
            },
          },
          user,
          'LAN',
          config().e2ee,
        ),
      )
    );
    await updateDeviceName(f.ht, 'alice', 'LAN', 'covered update');
    await projectTenant(f.home, 'logical.test');
    const covered = (await pendingEdus(homeDb, destination, 10)).at(-1)!;
    assertEquals(covered.content.device_display_name, 'covered update');
    assert(!original.sources.includes(covered.source));
    // This ancestor is durable on the tenant but the server projector has not
    // reached it yet. It must not reappear in the queue behind the reset.
    await updateDeviceName(f.ht, 'alice', 'LAN', 'covered projection lag');
    const sent: EgressEnvelope[] = [];
    const wakes: unknown[] = [];
    const owner = new EgressOwner(await f.edge.server(), f.fp, (envelope) => {
      sent.push({ ...envelope, mode: 'facade' });
      return Promise.resolve({ pdus: {} });
    }, async (user, id) => {
      try {
        return await f.et.tx((tx) =>
          tx.e2ee.coversDevicePublication('alice', user, id)
        );
      } catch (error) {
        if (error instanceof MatrixError && error.status === 503) {
          return false;
        }
        throw error;
      }
    });
    const home = new HomeEgress(
      homeDb,
      f.hp,
      f.hj,
      [f.node.node],
      'facade',
      () => {
        throw new Error('unexpected home dispatch');
      },
      function recordWake(peer, streams) {
        wakes.push({ peer, streams });
      },
      () => true,
      (_pairing, owner, ids, destination) =>
        prepareHomeDeviceReset(f.home, f.ht, owner, ids, destination),
    );
    const limits = { maxItems: 100, maxBytes: 1000000 };
    const stream = {
      source: 'home',
      incarnation: f.bundle.id,
      stream: 'egress:' + destination,
    };
    const pump = async function pump(envelope: typeof original) {
      const beforeWakes = wakes.length;
      await assertRejects(
        () => home.dispatch(envelope),
        Error,
        'awaits its destination owner',
      );
      assertEquals(wakes.slice(beforeWakes), [{
        peer: f.node.node,
        streams: [stream],
      }]);
      await assertRejects(
        () => home.dispatch(envelope),
        Error,
        'awaits its destination owner',
      );
      assertEquals(wakes.length, beforeWakes + 1);
      const head = await f.ej.heads('home', 'in', stream);
      const page = await f.hj.page(
        f.node.node,
        'out',
        stream,
        head.received.sequence,
        limits,
      );
      await f.ej.receive('home', page.records);
      while (await owner.apply(f.ej, stream)) {
        /* drain the egress prefix */
      }
      const before = await f.hj.acknowledged(f.node.node, stream);
      const ack = await f.ej.acknowledgement(
        'home',
        stream,
        before.applied,
        limits,
      );
      await f.hj.ack(
        f.node.node,
        stream,
        ack.received,
        ack.applied,
        ack.results,
      );
    };
    const applyBootstrap = async function applyBootstrap() {
      for (const fact of await f.hs.bootstrap('alice', f.bundle.id)) {
        await f.ej.receive('home', [fact]);
        await f.es.apply(f.ej, fact);
      }
    };
    await applyBootstrap();
    const view = await f.et.tx((tx) =>
      tx.e2ee.snapshot('alice', user, config().e2ee)
    );
    assert(Number(view.stream_id) > Number(legacy.content.stream_id));
    assertEquals(
      await f.et.tx((tx) =>
        tx.e2ee.coversDevicePublication(
          'alice',
          user,
          Number(legacy.content.stream_id),
        )
      ),
      false,
    );
    await pump(original);
    assertEquals(sent, []);
    assertEquals(await frozenBatch(homeDb, destination, true), {
      txnId: original.txnId,
      body: original.body,
      rows: original.rows,
      sources: original.sources,
    });
    await assertRejects(() => home.dispatch(original), UnattemptedBatch);
    assertEquals(await frozenBatch(homeDb, destination, true), null);
    const pending = await pendingEdus(homeDb, destination, 10);
    const reset = pending.find((edu) =>
      edu.source.startsWith('device-cut-reset:')
    );
    assert(
      reset,
      'the retired serial publication must be requeued, not selected unchanged',
    );
    assertEquals(
      pending.length,
      2,
      'one reset covers the serial bytes for this destination',
    );
    assertEquals(
      await homeDb.query(
        'SELECT 1 FROM device_publications WHERE destination=? AND sent=1',
        [destination],
      ),
      [],
    );
    await assertRejects(() => home.dispatch(original), UnattemptedBatch);
    assertEquals(await pendingEdus(homeDb, destination, 10), pending);
    assertEquals(reset.content, {
      user_id: user,
      device_id: '',
      deleted: true,
      stream_id: reset.content.stream_id,
      prev_id: [],
    });
    assertEquals(await pendingEdus(homeDb, 'other.test', 10), [legacy]);
    assertEquals(
      pending.find(({ source }) => source === 'other')?.content,
      other,
    );
    assertEquals(
      await f.et.tx((tx) =>
        tx.e2ee.coversDevicePublication(
          'alice',
          user,
          Number(reset.content.stream_id),
        )
      ),
      false,
    );
    for (
      const publication of await f.hs.exportPublications('alice', f.bundle.id)
    ) {
      await f.ej.receive('home', [publication]);
      await f.es.apply(f.ej, publication);
    }
    // The DAG identity alone doesn't attest historical serial material.
    assertEquals(
      await f.et.tx((tx) =>
        tx.e2ee.coversDevicePublication(
          'alice',
          user,
          Number(reset.content.stream_id),
        )
      ),
      false,
    );
    await applyBootstrap();
    assertEquals(
      await f.et.tx((tx) =>
        tx.e2ee.coversDevicePublication(
          'alice',
          user,
          Number(reset.content.stream_id),
        )
      ),
      true,
    );
    const replacement = await freeze('f2-replacement', [
      reset,
      pending.find(({ source }) => source === 'other')!,
    ]);
    await pump(replacement);
    assertEquals(await home.dispatch(replacement), { pdus: {} });
    const peer = await remote.server(), keyLimits = config().e2ee;
    const fetchSnapshot = async function fetchSnapshot() {
      return remoteDeviceSnapshot(
        await f.et.tx((tx) => tx.e2ee.snapshot('alice', user, keyLimits)),
        user,
        keyLimits,
      );
    };
    // Check the actual facade response as soon as it grants the reset. Its
    // lane can name a different checkpoint for the same public material.
    const served = await fetchSnapshot();
    assertEquals(served.devices.find(({ id }) => id === 'LAN')?.key, {
      user_id: user,
      device_id: 'LAN',
      algorithms: [],
      keys: {},
      signatures: {},
      unsigned: { device_display_name: 'covered projection lag' },
    });
    await homeDb.tx((tx) => completeBatch(tx, destination, replacement));
    const snapshot = remoteDeviceSnapshot(
      await f.ht.tx((tx) => tx.e2ee.snapshot('alice', user, keyLimits)),
      user,
      keyLimits,
    );
    assertEquals(snapshot.stream, String(reset.content.stream_id));
    await acceptDeviceDelta(
      peer,
      deviceDelta(reset.content, keyLimits),
      keyLimits,
    );
    const cut = await recoveryCut(peer, user);
    assert(cut);
    assert(await installDeviceSnapshot(peer, cut, snapshot, keyLimits));
    await projectTenant(f.home, 'logical.test');
    // Keep the sender guarantee independently of receiver recovery: covered
    // ordinary deltas should not be selected again after the replacement.
    for (const edu of await pendingEdus(homeDb, destination, 10)) {
      await acceptDeviceDelta(
        peer,
        deviceDelta(edu.content, keyLimits),
        keyLimits,
      );
    }
    const stalled = await recoveryCut(peer, user);
    if (stalled) {
      assert(
        await installDeviceSnapshot(peer, stalled, snapshot, keyLimits),
        'a queued update already represented in the reset stranded the peer on the same snapshot',
      );
    }
    assertEquals(await recoveryCut(peer, user), null);
    assertEquals(
      sent.map(({ destination, txnId, body }) => ({
        destination,
        txnId,
        body,
      })),
      [{ destination, txnId: replacement.txnId, body: replacement.body }],
    );
    assertEquals(await pendingEdus(homeDb, destination, 10), []);
    assertEquals(await pendingEdus(homeDb, 'other.test', 10), [legacy]);
    await updateDeviceName(f.ht, 'alice', 'LAN', 'outside replacement cut');
    await projectTenant(f.home, 'logical.test');
    const suffix = await pendingEdus(homeDb, destination, 10);
    assertEquals(suffix.map(({ content }) => content.device_display_name), [
      'outside replacement cut',
    ]);
    const successor = deviceDelta(suffix[0].content, keyLimits);
    await t.step(
      'reset snapshot first, then a live successor',
      async function receiveSuccessorAfterReset() {
        await acceptDeviceDelta(peer, successor, keyLimits);
        assertEquals(await recoveryCut(peer, user), null);
        assertEquals(
          ((await cachedDeviceKeys(peer, user, [], ''))?.LAN as {
            unsigned: unknown;
          })?.unsigned,
          {
            device_display_name: 'outside replacement cut',
          },
        );
      },
    );
    await t.step(
      'a delayed subscription reset settles against the current snapshot',
      async function receiveSubscriptionReset() {
        const second = await f.open('subscription-remote');
        try {
          const receiver = await second.server();
          // Generate a reset from a real subscription epoch, not an arbitrary
          // empty-predecessor payload. Hold its delivery until after recovery.
          await homeDb.tx(async (tx) => {
            await reconcileDeviceRoom(
              tx,
              '!return:logical.test',
              [user, '@late:subscription.test'],
              false,
              null,
              1,
              ['logical.test'],
            );
          });
          const [subscriptionReset] = await pendingEdus(
            homeDb,
            'subscription.test',
            10,
          );
          assert(subscriptionReset?.source.startsWith('device-reset:'));
          assertEquals(subscriptionReset.content.prev_id, []);
          assert(
            String(subscriptionReset.content.stream_id) !== snapshot.stream,
          );
          await applyBootstrap();
          assert(
            await f.et.tx((tx) =>
              tx.e2ee.coversDevicePublication(
                'alice',
                user,
                Number(subscriptionReset.content.stream_id),
              )
            ),
          );
          await acceptDeviceDelta(
            receiver,
            deviceDelta(reset.content, keyLimits),
            keyLimits,
          );
          const first = await recoveryCut(receiver, user);
          assert(first);
          const latest = await fetchSnapshot();
          assert(
            latest.stream !== String(subscriptionReset.content.stream_id),
          );
          assert(
            await installDeviceSnapshot(receiver, first, latest, keyLimits),
          );
          const heldKeys = await cachedDeviceKeys(receiver, user, [], '');
          await acceptDeviceDelta(
            receiver,
            deviceDelta(subscriptionReset.content, keyLimits),
            keyLimits,
          );
          assertEquals(await cachedDeviceKeys(receiver, user, [], ''), null);
          const retry = await recoveryCut(receiver, user);
          assert(retry);
          const repeated = await fetchSnapshot();
          assertEquals(repeated, latest);
          assert(
            await installDeviceSnapshot(receiver, retry, repeated, keyLimits),
            'late subscription reset stranded the peer on the same snapshot',
          );
          assertEquals(
            await cachedDeviceKeys(receiver, user, [], ''),
            heldKeys,
          );
          assertEquals(await recoveryCut(receiver, user), null);
        } finally {
          await second.close();
        }
      },
    );
    await t.step(
      'newer snapshot first, then a superseded successor',
      async function receiveSupersededSuccessor() {
        const second = await f.open('second-remote');
        try {
          const receiver = await second.server();
          await updateDeviceName(f.ht, 'alice', 'LAN', 'superseding rename');
          await applyBootstrap();
          assert(
            await f.et.tx((tx) =>
              tx.e2ee.coversDevicePublication(
                'alice',
                user,
                Number(successor.stream),
              )
            ),
          );
          await acceptDeviceDelta(
            receiver,
            deviceDelta(reset.content, keyLimits),
            keyLimits,
          );
          const firstCut = await recoveryCut(receiver, user);
          assert(firstCut);
          const latest = await fetchSnapshot();
          assert(
            latest.stream !== snapshot.stream &&
              latest.stream !== successor.stream,
          );
          assert(
            await installDeviceSnapshot(
              receiver,
              firstCut,
              latest,
              keyLimits,
            ),
          );
          await acceptDeviceDelta(receiver, successor, keyLimits);
          assertEquals(await cachedDeviceKeys(receiver, user, [], ''), null);
          const retryCut = await recoveryCut(receiver, user);
          assert(retryCut);
          const repeated = await fetchSnapshot();
          assertEquals(repeated, latest);
          assert(
            await installDeviceSnapshot(
              receiver,
              retryCut,
              repeated,
              keyLimits,
            ),
            'late delta stranded the peer on the same snapshot',
          );
          assertEquals(
            ((await cachedDeviceKeys(receiver, user, [], ''))?.LAN as {
              unsigned: unknown;
            })?.unsigned,
            {
              device_display_name: 'superseding rename',
            },
          );
          assertEquals(await recoveryCut(receiver, user), null);
        } finally {
          await second.close();
        }
      },
    );
  } finally {
    try {
      await remote?.close();
    } finally {
      await f.close();
    }
  }
}

Deno.test(
  'home egress requeues a never-granted serial device delta as a proved F2 reset',
  requeueSerialDelta,
);

Deno.test('a refused device cut reset is selected before a later same-subject update', async function selectDeviceCutResetFirst() {
  const f = await fixture();
  try {
    const db = await f.home.server();
    const destination = f.envelope.destination;
    const user = '@alice:logical.test';
    const kind = 'm.device_list_update';
    const legacy = { user_id: user, device_id: 'DEVICE', stream_id: 7 };
    const later = [12, 13, 14].map(function suffixUpdate(stream_id) {
      return { user_id: user, device_id: 'DEVICE', stream_id };
    });
    await db.tx((tx) => enqueueEdu(tx, 'legacy', destination, kind, legacy));
    const batch = {
      destination,
      txnId: 'refused',
      body: JSON.stringify({ edus: [{ edu_type: kind, content: legacy }] }),
      rows: [],
      sources: ['legacy'],
    };
    assert(await freezeBatch(db, destination, batch));
    await db.tx(async function queueSuffix(tx) {
      for (const content of later) {
        await enqueueEdu(
          tx,
          `later:${content.stream_id}`,
          destination,
          kind,
          content,
        );
      }
      await enqueueEdu(tx, 'message', destination, 'm.direct_to_device', {});
    });
    assert(
      await db.tx((tx) =>
        retireUngrantableBatch(tx, batch, [
          { user, streamId: 11, replaced: [legacy], coveredSources: [] },
        ])
      ),
    );
    const consulted: string[] = [];
    const first = await pendingEdus(
      db,
      destination,
      2,
      function inspectAdmission(edu) {
        consulted.push(edu.source);
        return null;
      },
    );
    assertEquals(consulted, first.map(({ source }) => source));
    assertEquals(first.map((edu) => edu.edu_type), [
      kind,
      'm.direct_to_device',
    ]);
    assertEquals(first[0].content, {
      user_id: user,
      device_id: '',
      stream_id: 11,
      deleted: true,
      prev_id: [],
    });
    const selected = {
      ...batch,
      txnId: 'reset',
      body: JSON.stringify({ edus: first }),
      sources: first.map((edu) => edu.source),
    };
    assert(await freezeBatch(db, destination, selected));
    await db.tx((tx) => completeBatch(tx, destination, selected));
    assertEquals(
      await pendingEdus(db, destination, 10),
      later.map(function pendingSuffix(content) {
        return {
          source: `later:${content.stream_id}`,
          edu_type: kind,
          content,
        };
      }),
    );
  } finally {
    await f.close();
  }
});

const settings = (dir: string) => ({
  dir,
  library: './.native/libturso_ffi.so',
  checkpointlogbytes: 65536,
  maxopenfiles: 8,
  idleseconds: 300,
});

async function fixture(seedServer = serverSchema) {
  const dir = await Deno.makeTempDir({ prefix: 'facade-egress-owner-' });
  const open = (name: string, schema = serverSchema) =>
    openStore(settings(dir + '/' + name), {
      schemas: { server: schema, tenant: tenantSchema, room: roomSchema },
    });
  let home = await open('home', seedServer);
  let edge = await open('edge', seedServer);
  let homeSeed = seedServer.version === 63;
  let edgeSeed = homeSeed;
  if (homeSeed) {
    await openHistoricalJournalForSeed(home);
    await openHistoricalJournalForSeed(edge);
  }
  const tenant = await openTenant(home, 'logical.test', { create: true });
  const node = await initializeNode(
    await edge.server(),
    'logical.test',
    'edge_a',
  );
  const hp = new Pairings(
    await home.server(),
    tenant.signer(),
    tenant.publicB64,
    'a'.repeat(64),
  );
  const fp = async () =>
    new Pairings(
      await edge.server(),
      node.signer(),
      node.publicKey,
      'b'.repeat(64),
      node,
    );
  const bundle = await hp.create({
    node: node.node,
    url: 'https://facade.test',
    facadePin: 'b'.repeat(64),
    expires: Date.now() + 60000,
    required: [...LINK_CAPABILITIES],
  });
  await (await fp()).accept(bundle);
  const grant = await hp.grant(
    bundle.id,
    await (await fp()).challenge(bundle.id, bundle.secret, 'a'.repeat(64)),
  );
  const receipt = seedServer === serverSchema
    ? await (await fp()).complete(bundle.id, grant, 'a'.repeat(64))
    : await completeHistoricalPairing(
      edge,
      () => open('enrollment'),
      node,
      'b'.repeat(64),
      'a'.repeat(64),
      bundle.id,
      grant,
    );
  if (seedServer.version < 88) {
    await confirmHistoricalPairing(home, bundle.id, grant, receipt);
  } else {
    await hp.confirm(bundle.id, receipt);
  }
  const sent: unknown[] = [];
  let failure = false;
  const owner = async (
    devicePublished: DevicePublicationCheck = () => Promise.resolve(true),
  ) =>
    new EgressOwner(await edge.server(), await fp(), (envelope) => {
      sent.push(envelope);
      if (failure) return Promise.reject(new Error('uncertain dispatch'));
      return Promise.resolve({ pdus: {} });
    }, devicePublished);
  const journal = async () =>
    new Journal(await edge.server(), LINK_CAPABILITIES);
  const envelope: EgressEnvelope = {
    destination: 'remote.test',
    txnId: 'one',
    mode: 'direct',
    body: JSON.stringify(
      { origin: 'logical.test', origin_server_ts: 1, pdus: [], edus: [] },
      null,
      1,
    ),
  };
  const append = async (
    payload: unknown,
    operationId = crypto.randomUUID(),
    incarnation = bundle.id,
    destination = 'remote.test',
  ) => {
    const hj = new Journal(await home.server(), LINK_CAPABILITIES);
    const record = await hj.append(node.node, {
      source: 'home',
      incarnation,
      stream: 'egress:' + destination,
      type: 'egress',
      version: 1,
      operationId,
      payload,
    });
    await (await journal()).receive('home', [record]);
    return record;
  };
  return {
    dir,
    get home() {
      return home;
    },
    tenant,
    edgePairings: fp,
    node,
    bundle,
    hp,
    envelope,
    sent,
    append,
    journal,
    owner,
    db: () => edge.server(),
    store: () => edge,
    fail(value: boolean) {
      failure = value;
    },
    async reopen() {
      if (edgeSeed) {
        await sealHistoricalJournalSeed(edge);
        edgeSeed = false;
      }
      await edge.close();
      edge = await open('edge');
    },
    async reopenHome() {
      if (homeSeed) {
        await sealHistoricalJournalSeed(home);
        homeSeed = false;
      }
      await home.close();
      home = await open('home');
      return new Pairings(
        await home.server(),
        tenant.signer(),
        tenant.publicB64,
        'a'.repeat(64),
      );
    },
    async close() {
      await home.close();
      await edge.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

Deno.test('PAIR503: a home device update cannot egress before the public replica covers it', async (t) => {
  for (const mode of ['direct', 'facade'] as const) {
    await t.step(mode, async () => {
      const f = await fixture();
      try {
        const user = '@alice:logical.test';
        const limits = config().e2ee;
        await f.tenant.tx((tx) => tx.users.insert('alice', 'Alice'));
        await upsertDevice(f.tenant, 'alice', 'PHONE', 'Old');
        const device = await deviceIdentity(f.tenant, 'alice', 'PHONE');
        assert(device);
        const keys = {
          user_id: user,
          device_id: 'PHONE',
          algorithms: [],
          keys: {},
          signatures: {},
        };
        await f.tenant.tx((tx) =>
          tx.e2ee.upload(
            device,
            validateUpload(
              { device_keys: keys },
              user,
              'PHONE',
              limits,
            ),
          )
        );
        const edge = f.store(), pairings = await f.edgePairings();
        const serving = await enrolledTenant(
          edge,
          pairings,
          'logical.test',
          f.node.node,
        );
        const journal = await f.journal();
        const published = new PublicReplicas(edge, serving, pairings);
        const exportView = () =>
          exportPublicReplica(
            f.home,
            f.tenant,
            'alice',
            f.node.node,
            f.bundle.id,
          );
        const initial = await exportView();
        assert(initial);
        await journal.receive('home', [initial]);
        assert(await published.apply(journal, initial));
        const snapshot = () =>
          serving.tx((tx) => tx.e2ee.snapshot('alice', user, limits));
        const name = async () => {
          const { devices } = await snapshot();
          return (devices as { device_display_name?: string }[])[0]
            ?.device_display_name;
        };
        assertEquals(await name(), 'Old');

        assert(await updateDeviceName(f.tenant, 'alice', 'PHONE', 'New'));
        const [rename] = await (await f.home.tenant('logical.test')).query(
          "SELECT stream_id FROM e2ee_changes WHERE localpart='alice' ORDER BY pos DESC LIMIT 1",
        );
        const suffix = await exportView();
        assert(suffix);
        await journal.receive('home', [suffix]);
        const owner = await f.owner((user, id) =>
          serving.tx((tx) => tx.e2ee.coversDevicePublication('alice', user, id))
        );
        const proposal = await f.append({
          ...f.envelope,
          kind: 'propose',
          mode,
          body: JSON.stringify({
            origin: 'logical.test',
            origin_server_ts: 1,
            pdus: [],
            edus: [{
              edu_type: 'm.device_list_update',
              content: {
                user_id: user,
                device_id: 'PHONE',
                device_display_name: 'New',
                keys,
                stream_id: rename.stream_id,
                prev_id: [(await snapshot()).stream_id],
              },
            }],
          }),
        });
        await owner.apply(journal, proposal).catch(() => {});
        assertEquals(
          (await journal.heads('home', 'in', proposal)).applied.sequence,
          0,
        );
        assertEquals(f.sent.length, 0);
        assertEquals(await name(), 'Old');
        assert(await published.apply(journal, suffix));
        assertEquals(await name(), 'New');
        assert(await owner.apply(journal, proposal));
        assertEquals(f.sent.length, mode === 'facade' ? 1 : 0);
      } finally {
        await f.close();
      }
    });
  }
});

Deno.test('facade local egress waits for the exact home result, then publishes through the same destination slot', async () => {
  const f = await fixture();
  try {
    const home = await f.append({ kind: 'propose', ...f.envelope });
    await (await f.owner()).apply(await f.journal(), home);
    const grant = (await (await f.journal()).result('home', 'in', home, home))!
      .result as { fence: string };
    const local = { ...f.envelope, txnId: 'local' };
    const owner = await f.owner();
    const dispatch = localDispatch(owner);
    await assertRejects(() => dispatch(local));
    assertEquals(f.sent, []);
    const completed = await f.append({
      kind: 'complete',
      ...f.envelope,
      fence: grant.fence,
      response: { pdus: {} },
    });
    await (await f.owner()).apply(await f.journal(), completed);
    assertEquals(await localDispatch(await f.owner())(local), { pdus: {} });
    assertEquals(f.sent, [{ ...local, mode: 'facade' }]);
    await f.reopen();
    assertEquals(await localDispatch(await f.owner())(local), { pdus: {} });
    assertEquals(
      f.sent.length,
      1,
      'cold receipt replay must not dispatch again',
    );
  } finally {
    await f.close();
  }
});

Deno.test('facade local egress retains uncertain bytes across restart and blocks a newer home proposal', async () => {
  const f = await fixture();
  try {
    const local = { ...f.envelope, txnId: 'local' };
    f.fail(true);
    await assertRejects(
      () => f.owner().then((owner) => localDispatch(owner)(local)),
      Error,
      'uncertain',
    );
    const home = await f.append({ kind: 'propose', ...f.envelope });
    await assertRejects(() =>
      f.owner().then(async (owner) => owner.apply(await f.journal(), home))
    );
    await f.reopen();
    await assertRejects(() =>
      f.owner().then((owner) =>
        localDispatch(owner)({ ...local, body: local.body + ' ' })
      )
    );
    assertEquals(f.sent.length, 1);
    f.fail(false);
    assertEquals(await localDispatch(await f.owner())(local), { pdus: {} });
    assertEquals(f.sent[0], f.sent[1]);
    assertEquals(await (await f.owner()).apply(await f.journal(), home), true);
  } finally {
    await f.close();
  }
});

Deno.test('facade local egress publishes an ordinary sender device EDU only after the home lease completes', async () => {
  const f = await fixture();
  let sender: ReturnType<typeof startSender> | undefined;
  try {
    const home = await f.append({ kind: 'propose', ...f.envelope });
    await (await f.owner()).apply(await f.journal(), home);
    const grant = (await (await f.journal()).result('home', 'in', home, home))!
      .result as { fence: string };
    const content = {
      user_id: '@alice:logical.test',
      device_id: 'PHONE',
      stream_id: 8,
      prev_id: [11, 6],
      keys: { device_id: 'PHONE' },
    };
    await (await f.db()).tx((tx) =>
      enqueueEdu(
        tx,
        'local-device',
        'remote.test',
        'm.device_list_update',
        content,
      )
    );
    const blocked = Promise.withResolvers<void>(),
      delivered = Promise.withResolvers<void>();
    const owner = await f.owner();
    sender = startSender({
      store: f.store(),
      signer: f.node.signer(),
      dispatch: async (envelope) => {
        try {
          return await owner.dispatchLocal(envelope);
        } catch (error) {
          blocked.resolve();
          throw error;
        }
      },
      onDelivered: () => {
        delivered.resolve();
        return Promise.resolve();
      },
    });
    await bounded(blocked.promise);
    assertEquals(f.sent, []);
    const completed = await f.append({
      kind: 'complete',
      ...f.envelope,
      fence: grant.fence,
      response: { pdus: {} },
    });
    await owner.apply(await f.journal(), completed);
    sender.wake('remote.test');
    await bounded(delivered.promise);
    assertEquals(f.sent.length, 1);
    const envelope = f.sent[0] as EgressEnvelope;
    assertEquals(JSON.parse(envelope.body).edus, [{
      edu_type: 'm.device_list_update',
      content,
    }]);
    assertEquals(
      await (await f.db()).query('SELECT * FROM federation_batches'),
      [],
    );
    assertEquals(await (await f.db()).query('SELECT * FROM edu_outbox'), []);
  } finally {
    await sender?.stop();
    await f.close();
  }
});

for (const legacy of [false, true]) {
  Deno.test(`facade egress delivers past an unavailable home device view (${legacy ? 'upgrade' : 'live'})`, async () => {
    const f = await fixture();
    let sender: ReturnType<typeof startSender> | undefined;
    let peer: Awaited<ReturnType<typeof startFakeServer>> | undefined;
    const cacerts = config().federation.cacerts;
    try {
      setConfigForTests({
        federation: { cacerts: ['tests/fixtures/tls/ca.crt'] },
      });
      resetCaCertsForTests();
      const signer = f.node.signer();
      const calls: {
        id: string;
        body: { pdus: unknown[]; edus: unknown[] };
      }[] = [];
      peer = await startFakeServer({
        ourKeyDoc: () =>
          Promise.resolve({
            server_name: signer.serverName,
            verify_keys: { [signer.keyId]: { key: f.node.publicKey } },
          }),
        handlers: (req) => {
          const id = req.path.split('/send/')[1];
          if (!id) return null;
          assert(req.verified);
          calls.push({ id, body: req.json() as typeof calls[number]['body'] });
          return Response.json({ pdus: {} });
        },
      });
      const destination = peer.name;
      const user = '@alice:logical.test';
      const blocked = {
        edu_type: 'm.device_list_update',
        content: {
          user_id: user,
          device_id: '',
          deleted: true,
          stream_id: 0,
          prev_id: [],
        },
      };
      await f.tenant.tx((tx) => tx.users.insert('alice', 'Alice'));
      const snapshot = await exportPublicReplica(
        f.home,
        f.tenant,
        'alice',
        f.node.node,
        f.bundle.id,
      );
      assert(snapshot);
      // The record exists on home but has not reached the facade at the cut.
      await (await f.db()).tx((tx) =>
        enqueueEdu(
          tx,
          'blocked',
          destination,
          blocked.edu_type,
          blocked.content,
        )
      );
      if (legacy) {
        assert(
          await freezeBatch(await f.db(), destination, {
            txnId: 'installed-version-batch',
            body: JSON.stringify({
              origin: signer.serverName,
              origin_server_ts: 1,
              pdus: [],
              edus: [blocked],
            }),
            rows: [],
            sources: ['blocked'],
          }),
        );
        await f.reopen();
      }
      const db = await f.db();
      const serving = await enrolledTenant(
        f.store(),
        await f.edgePairings(),
        signer.serverName,
        f.node.node,
      );
      const checked = Promise.withResolvers<void>();
      const firstAck = Promise.withResolvers<void>();
      const secondAck = Promise.withResolvers<void>();
      const owner = new EgressOwner(
        db,
        await f.edgePairings(),
        (envelope) => dispatchBatch(db, signer, envelope),
        async (user, id) => {
          let ready = false;
          try {
            ready = await serving.tx(async (tx) =>
              await tx.users.exists('alice') &&
              await tx.e2ee.coversDevicePublication('alice', user, id)
            );
          } finally {
            checked.resolve();
          }
          return ready;
        },
      );
      sender = startSender({
        store: f.store(),
        signer,
        ...owner.localDelivery(),
        onDelivered: () => {
          if (
            calls.some(({ body }) => body.pdus.length) &&
            calls.some(({ body }) =>
              body.edus.some((edu) =>
                (edu as { edu_type: string }).edu_type === 'm.direct_to_device'
              )
            )
          ) firstAck.resolve();
          if (
            calls.some(({ body }) =>
              body.edus.some((edu) =>
                (edu as { edu_type: string }).edu_type === blocked.edu_type
              )
            )
          ) secondAck.resolve();
          return Promise.resolve();
        },
      });
      await bounded(checked.promise);
      assertEquals(calls, []);

      const g = await genesis(f.store(), {
        signer,
        roomId: '!egress:logical.test',
      });
      const message = { body: 'after the device reset', msgtype: 'm.text' };
      const { eventId } = await sendLocal(g.room, {
        type: 'm.room.message',
        sender: g.creator,
        content: message,
      }, signer);
      await project(f.store(), g.roomId);
      const independent = {
        edu_type: 'm.direct_to_device',
        content: { message_id: 'independent' },
      };
      await db.tx(async (tx) => {
        await tx.execute(
          "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES(?,1,?,?,'pending',?)",
          [g.roomId, destination, eventId, Date.now()],
        );
        await enqueueEdu(
          tx,
          'independent',
          destination,
          independent.edu_type,
          independent.content,
        );
      });
      sender.wake(destination);
      await bounded(firstAck.promise, 5000);
      assert(calls.every(({ id }) => id !== 'installed-version-batch'));
      assertEquals(
        calls.flatMap(({ body }) =>
          body.pdus.map((p) => (p as { content: unknown }).content)
        ),
        [message],
      );
      assertEquals(calls.flatMap(({ body }) => body.edus), [independent]);
      assertEquals(
        await db.query("SELECT source FROM edu_outbox WHERE state='pending'"),
        [{ source: 'blocked' }],
      );
      assertEquals(
        await db.query('SELECT state FROM outbox WHERE event=?', [eventId]),
        [{ state: 'sent' }],
      );

      const journal = await f.journal();
      const beforeSnapshot = calls.length;
      await journal.receive('home', [snapshot]);
      assert(
        await new PublicReplicas(f.store(), serving, await f.edgePairings())
          .apply(journal, snapshot),
      );
      sender.wake(destination);
      await bounded(secondAck.promise);
      assertEquals(calls.length, beforeSnapshot + 1);
      assertEquals(calls.at(-1)!.body.edus, [blocked]);
      assertEquals(
        await db.query("SELECT source FROM edu_outbox WHERE state='pending'"),
        [],
      );
    } finally {
      await sender?.stop();
      await peer?.close();
      setConfigForTests({ federation: { cacerts } });
      resetCaCertsForTests();
      await f.close();
    }
  });
}

Deno.test('to-device tenant intent follows the shared egress lease, uncertain bytes and durable result through cold restart', async () => {
  const f = await fixture();
  let sender: ReturnType<typeof startSender> | undefined;
  try {
    const tenant = await openTenant(f.store(), 'logical.test', {
      create: true,
    });
    await tenant.tx((tx) => tx.users.insert('alice', 'Alice'));
    await upsertDevice(tenant, 'alice', 'PHONE');
    const device = await deviceIdentity(tenant, 'alice', 'PHONE');
    const messages = [{
      user: '@bob:remote.test',
      id: '*',
      content: { ciphertext: 'original' },
    }];
    await tenant.tx((tx) =>
      tx.toDevice.send(
        device,
        'logical.test',
        'm.room.encrypted',
        'client-txn',
        'logical-message',
        messages,
        config().e2ee,
        { enabled: true, maxBytes: 1048576 },
      )
    );
    const intent = await (await f.store().tenant('logical.test')).query(
      'SELECT * FROM to_device_intents',
    );
    assertEquals(intent.length, 1);
    assertEquals(intent[0].projected, 0);
    assertEquals(await (await f.db()).query('SELECT * FROM edu_outbox'), []);
    const home = await f.append({ kind: 'propose', ...f.envelope });
    await (await f.owner()).apply(await f.journal(), home);
    const grant = (await (await f.journal()).result('home', 'in', home, home))!
      .result as { fence: string };
    await projectTenant(f.store(), 'logical.test');
    const source = 'tenant:logical.test:to-device:logical-message:remote.test';
    assertEquals(
      await (await f.db()).query('SELECT source,state FROM edu_outbox'),
      [{ source, state: 'pending' }],
    );
    // No direct transport is available: every attempt goes through the owner.
    const run = async (afterOwner = false) => {
      const attempted = Promise.withResolvers<void>();
      const owner = await f.owner();
      sender = startSender({
        store: f.store(),
        signer: f.node.signer(),
        dispatch: async (envelope) => {
          try {
            const result = await owner.dispatchLocal(envelope);
            if (afterOwner) throw new Error('lost local outbox completion');
            return result;
          } finally {
            attempted.resolve();
          }
        },
        onDelivered: () => projectTenant(f.store(), 'logical.test'),
      });
      await bounded(attempted.promise);
      await sender.stop();
      sender = undefined;
    };
    await run();
    assertEquals(
      f.sent,
      [],
      'home lease must block the actual to-device batch',
    );
    const frozen = await frozenBatch(await f.db(), 'remote.test', true);
    assertEquals(frozen?.sources, [source]);
    assertEquals(JSON.parse(frozen!.body).edus, [{
      edu_type: 'm.direct_to_device',
      content: {
        sender: '@alice:logical.test',
        type: 'm.room.encrypted',
        message_id: 'logical-message',
        messages: { '@bob:remote.test': { '*': { ciphertext: 'original' } } },
      },
    }]);
    await f.reopen();
    const completed = await f.append({
      kind: 'complete',
      ...f.envelope,
      fence: grant.fence,
      response: { pdus: {} },
    });
    await (await f.owner()).apply(await f.journal(), completed);
    f.fail(true);
    await run();
    assertEquals(f.sent.length, 1);
    assertEquals(await frozenBatch(await f.db(), 'remote.test', true), frozen);
    assertEquals(
      (await (await f.store().tenant('logical.test')).query(
        'SELECT * FROM to_device_intents',
      )).length,
      1,
    );
    await f.reopen();
    f.fail(false);
    await run(true);
    assertEquals(f.sent.length, 2);
    assertEquals(
      f.sent[0],
      f.sent[1],
      'uncertain retry must retain the exact ID and bytes',
    );
    assertEquals(await frozenBatch(await f.db(), 'remote.test', true), frozen);
    assertEquals(
      (await (await f.db()).query(
        'SELECT result_json FROM facade_egress WHERE txn_id=?',
        [frozen!.txnId],
      ))[0].result_json,
      '{"pdus":{}}',
    );
    await f.reopen();
    const reopened = await openTenant(f.store(), 'logical.test');
    await reopened.tx((tx) =>
      tx.toDevice.send(
        device,
        'logical.test',
        'm.room.encrypted',
        'client-txn',
        'changed-source',
        [{ ...messages[0], content: { changed: true } }],
        config().e2ee,
        { enabled: true, maxBytes: 1048576 },
      )
    );
    await projectTenant(f.store(), 'logical.test');
    assertEquals(
      (await (await f.store().tenant('logical.test')).query(
        'SELECT * FROM to_device_intents',
      )).length,
      1,
    );
    const delivered = Promise.withResolvers<void>();
    const owner = await f.owner();
    sender = startSender({
      store: f.store(),
      signer: f.node.signer(),
      dispatch: (envelope) => owner.dispatchLocal(envelope),
      onDelivered: async () => {
        await projectTenant(f.store(), 'logical.test');
        delivered.resolve();
      },
    });
    await bounded(delivered.promise);
    await sender.stop();
    sender = undefined;
    assertEquals(
      f.sent.length,
      2,
      'saved owner result must complete local ACK without retransmission',
    );
    assertEquals(
      await (await f.store().tenant('logical.test')).query(
        'SELECT * FROM to_device_intents',
      ),
      [],
    );
    assertEquals(await (await f.db()).query('SELECT * FROM edu_outbox'), []);
    assertEquals(await frozenBatch(await f.db(), 'remote.test', true), null);
    await f.reopen();
    await projectTenant(f.store(), 'logical.test');
    assertEquals(await (await f.db()).query('SELECT * FROM edu_outbox'), []);
  } finally {
    await sender?.stop();
    await f.close();
  }
});

Deno.test('facade retries a retained home direct grant on the wire while home is offline', async () => {
  const f = await fixture();
  let sender: ReturnType<typeof startSender> | undefined;
  let peer: Awaited<ReturnType<typeof startFakeServer>> | undefined;
  const cacerts = config().federation.cacerts;
  try {
    setConfigForTests({
      federation: { cacerts: ['tests/fixtures/tls/ca.crt'] },
    });
    resetCaCertsForTests();
    const homeSigner = f.tenant.signer(), edgeSigner = f.node.signer();
    const wire: { origin: string; id: string; body: string }[] = [];
    const processed = new Map<string, unknown>();
    const retry = Promise.withResolvers<void>();
    const response = { pdus: { '$home-event': {} } };
    peer = await startFakeServer({
      ourKeyDoc: () =>
        Promise.resolve({
          server_name: homeSigner.serverName,
          verify_keys: {
            [homeSigner.keyId]: { key: f.tenant.publicB64 },
            [edgeSigner.keyId]: { key: f.node.publicKey },
          },
        }),
      handlers: (req) => {
        const id = req.path.split('/send/')[1];
        if (!id) return null;
        assert(req.verified && req.origin && req.body);
        wire.push({
          origin: req.origin,
          id,
          body: new TextDecoder().decode(req.body),
        });
        if (wire.length === 2) retry.resolve();
        const key = `${req.origin}/${id}`;
        if (!processed.has(key)) {
          processed.set(
            key,
            id === 'outstanding-home-grant' ? response : { pdus: {} },
          );
        }
        return Response.json(processed.get(key));
      },
    });
    const destination = peer.name;
    const envelope = {
      ...f.envelope,
      destination,
      txnId: 'outstanding-home-grant',
      // Whitespace is intentional: retry the stored body, not a reconstruction.
      body:
        '{ "origin": "logical.test", "origin_server_ts": 1, "pdus": [{"test":"original"}] }',
    };
    const append = (payload: unknown) =>
      f.append(payload, undefined, undefined, destination);
    const proposal = await append({ kind: 'propose', ...envelope });
    const originalJournal = await f.journal();
    assert(await (await f.owner()).apply(originalJournal, proposal));
    const grant =
      (await originalJournal.result('home', 'in', proposal, proposal))!
        .result as { fence: string; response: null };
    assertEquals(grant.response, null);
    assertEquals(
      await dispatchBatch(await f.home.server(), homeSigner, envelope),
      response,
    );
    assertEquals(wire.length, 1);
    // Home reached the peer, then disappeared before reporting the result.
    await f.reopen();
    const db = await f.db();
    // A past failed attempt is due to retry now. Recovery is the only work
    // queued for this destination, so no later ordinary send can reset it.
    await recordFailure(db, destination, 'previous attempt failed', 0, 1);
    const owner = new EgressOwner(
      db,
      await f.edgePairings(),
      (envelope) => dispatchBatch(db, edgeSigner, envelope),
      () => Promise.resolve(true),
      () => true,
    );
    sender = startSender({
      store: f.store(),
      signer: edgeSigner,
      ...owner.localDelivery(),
    });
    const replayed = async () =>
      (await db.query('SELECT result_json FROM facade_egress WHERE txn_id=?', [
        envelope.txnId,
      ]))[0].result_json;
    await bounded(retry.promise, 5000);
    await sender.stop();
    assertEquals(
      wire.length,
      2,
      'startup must retry the outstanding grant without new work',
    );
    assertEquals(wire[1], wire[0]);
    assertEquals(processed.size, 1);
    assertEquals(await replayed(), JSON.stringify(response));
    const status = await peerStatus(db, destination);
    assertEquals(status.failures, 0);
    assertEquals(status.attemptsTotal, 2);
    assertEquals(status.failuresTotal, 1);
    assertEquals(status.unreachableSinceMs, null);
    assertEquals(status.lastError, null);
    assert(status.lastSuccessMs !== null);

    // Subsequent local work can go out before home has reconnected.
    const result = await owner.dispatchLocal({
      ...envelope,
      txnId: 'later-local',
    });
    assertEquals(result, { pdus: {} });
    assertEquals(wire.map((call) => call.id), [
      envelope.txnId,
      envelope.txnId,
      'later-local',
    ]);

    const completion = await append({
      kind: 'complete',
      ...envelope,
      fence: grant.fence,
      response,
    });
    const journal = await f.journal();
    assert(await owner.apply(journal, completion));
    assertEquals(
      (await journal.result('home', 'in', completion, completion))!.result,
      {
        fence: grant.fence,
        response,
      },
    );
    assertEquals(await replayed(), JSON.stringify(response));
    assertEquals(wire.length, 3);
  } finally {
    await sender?.stop();
    await peer?.close();
    setConfigForTests({ federation: { cacerts } });
    resetCaCertsForTests();
    await f.close();
  }
});

Deno.test('egress direct grant and result survive cold replay; exact fence is required before next transaction', async () => {
  const f = await fixture();
  try {
    const proposal = await f.append({ kind: 'propose', ...f.envelope });
    assertEquals(
      await (await f.owner()).apply(await f.journal(), proposal),
      true,
    );
    const granted =
      (await (await f.journal()).result('home', 'in', proposal, proposal))!
        .result as { fence: string; response: unknown };
    assertEquals(granted.response, null);
    assertEquals(f.sent, []);
    await f.reopen();
    assertEquals(
      await (await f.owner()).apply(await f.journal(), proposal),
      false,
    );
    const completion = await f.append({
      kind: 'complete',
      ...f.envelope,
      fence: granted.fence,
      response: { pdus: {} },
    });
    assertEquals(
      await (await f.owner()).apply(await f.journal(), completion),
      true,
    );
    const saved = await (await f.journal()).result(
      'home',
      'in',
      completion,
      completion,
    );
    await f.reopen();
    assertEquals(
      await (await f.journal()).result('home', 'in', completion, completion),
      saved,
    );
    assertEquals(
      await (await f.owner()).apply(await f.journal(), completion),
      false,
    );
    const next = await f.append({
      kind: 'propose',
      ...f.envelope,
      txnId: 'two',
    });
    assertEquals(await (await f.owner()).apply(await f.journal(), next), true);
    assertEquals(
      await (await f.db()).query(
        'SELECT txn_id,result_json FROM facade_egress ORDER BY txn_id',
      ),
      [{ txn_id: 'one', result_json: '{"pdus":{}}' }, {
        txn_id: 'two',
        result_json: null,
      }],
    );
  } finally {
    await f.close();
  }
});

Deno.test('egress refuses a second unresolved ID, changed body, invalid response, foreign fence and revoked authority', async (t) => {
  for (
    const kind of ['next', 'changed', 'response', 'fence', 'revoked', 'foreign']
  ) {
    await t.step(kind, async () => {
      const f = await fixture();
      try {
        const proposal = await f.append({ kind: 'propose', ...f.envelope });
        await (await f.owner()).apply(await f.journal(), proposal);
        const grant =
          (await (await f.journal()).result('home', 'in', proposal, proposal))!
            .result as { fence: string };
        const payload = kind === 'next' || kind === 'changed'
          ? {
            kind: 'propose',
            ...f.envelope,
            txnId: kind === 'next' ? 'two' : 'one',
            body: kind === 'changed' ? f.envelope.body + ' ' : f.envelope.body,
          }
          : {
            kind: 'complete',
            ...f.envelope,
            fence: kind === 'fence' ? 'wrong' : grant.fence,
            response: kind === 'response' ? {} : { pdus: {} },
          };
        const record = await f.append(
          payload,
          crypto.randomUUID(),
          kind === 'foreign' ? 'other' : f.bundle.id,
        );
        if (kind === 'revoked') {
          await (await f.db()).execute(
            "UPDATE facade_pairings SET state='revoked'",
          );
        }
        await assertRejects(() =>
          f.owner().then(async (o) => o.apply(await f.journal(), record))
        );
        assertEquals(
          (await (await f.db()).query('SELECT result_json FROM facade_egress'))[
            0
          ].result_json,
          null,
        );
      } finally {
        await f.close();
      }
    });
  }
});

Deno.test('facade dispatch loss retries the identical owner envelope after restart, then retains one result', async function testIssuedGrantOutlivesReadiness() {
  const f = await fixture();
  try {
    const proposal = await f.append({
      kind: 'propose',
      ...f.envelope,
      mode: 'facade',
      body: JSON.stringify({
        ...JSON.parse(f.envelope.body),
        edus: [{
          edu_type: 'm.device_list_update',
          content: {
            user_id: '@alice:logical.test',
            device_id: 'PHONE',
            stream_id: 42,
          },
        }],
      }),
    });
    f.fail(true);
    await assertRejects(
      () => f.owner().then(async (o) => o.apply(await f.journal(), proposal)),
      Error,
      'uncertain',
    );
    assertEquals(
      (await (await f.journal()).heads('home', 'in', proposal)).applied
        .sequence,
      0,
    );
    await f.reopen();
    f.fail(false);
    const resumed = await f.owner(() => Promise.resolve(false));
    const journal = await f.journal();
    assertEquals(
      await resumed.apply(journal, proposal).catch((cause) => {
        throw new Error('an issued grant must outlive device readiness', {
          cause,
        });
      }),
      true,
    );
    assertEquals(f.sent[0], f.sent[1]);
    assertEquals(f.sent.length, 2);
    await f.reopen();
    assertEquals(
      await (await f.owner()).apply(await f.journal(), proposal),
      false,
    );
    assertEquals(f.sent.length, 2);
  } finally {
    await f.close();
  }
});

Deno.test('egress migration upgrades v34 without losing frozen bytes', async () => {
  const f = await fixture(historicalServerSchema(35));
  try {
    await (await f.db()).tx(async (tx) => {
      await tx.exec(
        'DROP TABLE IF EXISTS facade_peer_operations; DROP TABLE IF EXISTS facade_peer_generations; DROP TABLE IF EXISTS facade_authority_generation; DROP TABLE IF EXISTS facade_ingress_peers; DROP TABLE IF EXISTS facade_peer_roster; DROP TABLE facade_egress; DROP TABLE facade_egress_routes',
      );
      await tx.execute("UPDATE meta SET v='34' WHERE k='schema_version'");
    }, { mode: 'deferred' });
    await f.reopen();
    await f.reopenHome();
    const record = await f.append({ kind: 'propose', ...f.envelope });
    assertEquals(
      await (await f.owner()).apply(await f.journal(), record),
      true,
    );
    assertEquals(
      (await (await f.db()).query('SELECT body FROM facade_egress'))[0].body,
      f.envelope.body,
    );
    await assertRejects(async () => {
      await (await f.db()).execute(
        'INSERT INTO facade_egress(destination,txn_id,body,mode,pairing,fence) VALUES(?,?,?,?,?,?)',
        ['remote.test', 'two', '{}', 'direct', f.bundle.id, 'other'],
      );
    });
  } finally {
    await f.close();
  }
});

Deno.test('facade completed dispatch is not repeated after journal completion interruption', async () => {
  const f = await fixture();
  try {
    const record = await f.append({
      kind: 'propose',
      ...f.envelope,
      mode: 'facade',
    });
    const db = await f.db();
    const broken: Database = {
      ...db,
      tx: (fn, options) =>
        db.tx((conn) =>
          fn(
            new Proxy(conn, {
              get(target, property) {
                if (property === 'execute') {
                  return (
                    sql: string,
                    args: Parameters<typeof conn.execute>[1],
                  ) => {
                    if (
                      sql.startsWith(
                        'UPDATE facade_record_payloads SET result_json',
                      )
                    ) throw new Error('interrupted journal completion');
                    return conn.execute(sql, args);
                  };
                }
                const value = Reflect.get(target, property);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            }),
          ), options),
    };
    await assertRejects(
      () =>
        f.owner().then((owner) =>
          owner.apply(new Journal(broken, LINK_CAPABILITIES), record)
        ),
      Error,
      'interrupted journal',
    );
    assertEquals(f.sent.length, 1);
    assertEquals(
      (await (await f.journal()).heads('home', 'in', record)).applied.sequence,
      0,
    );
    await f.reopen();
    assertEquals(
      await (await f.owner()).apply(await f.journal(), record),
      true,
    );
    assertEquals(f.sent.length, 1);
    const result =
      (await (await f.journal()).result('home', 'in', record, record))!
        .result as { response: unknown };
    assertEquals(result.response, { pdus: {} });
  } finally {
    await f.close();
  }
});

Deno.test('distributed frozen batch survives local selection retirement and cold reopen', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'facade-egress-' });
  let store = await openStore(settings(dir), {
    schemas: { server: serverSchema },
  });
  try {
    let db = await store.server();
    await db.tx((tx) => enqueueEdu(tx, 'one', 'remote.test', 'm.test', {}));
    const batch = {
      txnId: 'uncertain',
      body: '{"exact":true}',
      rows: [],
      sources: ['one'],
    };
    assertEquals(await freezeBatch(db, 'remote.test', batch), true);
    await db.execute("UPDATE edu_outbox SET state='sent'");
    await store.close();
    store = await openStore(settings(dir), {
      schemas: { server: serverSchema },
    });
    db = await store.server();
    assertEquals(await frozenBatch(db, 'remote.test', true), batch);
    assertEquals(await frozenBatch(db, 'remote.test'), null);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test(
  'home egress moves an idle retired route to an ordinary or restored replacement',
  async function idleRetiredRoute(t) {
    for (const restore of [false, true]) {
      await t.step(
        restore ? 'empty restored custody cut' : 'ordinary replacement',
        async function firstNewSend() {
          const f = await fixture();
          try {
            const db = await f.home.server();
            const { destination } = f.envelope;
            await db.execute(
              'INSERT INTO facade_egress_routes VALUES(?,?,?)',
              [destination, f.node.node, f.bundle.id],
            );
            await f.hp.revoke(f.bundle.id);
            const edge = await openStore(settings(f.dir + '/replacement'), {
              schemas: {
                server: serverSchema,
                tenant: tenantSchema,
                room: roomSchema,
              },
            });
            try {
              const edgeDb = await edge.server();
              const node = await initializeNode(
                edgeDb,
                'logical.test',
                f.node.node,
              );
              const pairs = new Pairings(
                edgeDb,
                node.signer(),
                node.publicKey,
                'b'.repeat(64),
                node,
              );
              const replacement = await f.hp.create({
                node: f.node.node,
                url: 'https://replacement.test',
                facadePin: 'b'.repeat(64),
                expires: Date.now() + 60000,
                required: [...LINK_CAPABILITIES],
              });
              await pairs.accept(replacement);
              const grant = await f.hp.grant(
                replacement.id,
                await pairs.challenge(
                  replacement.id,
                  replacement.secret,
                  'a'.repeat(64),
                ),
              );
              await f.hp.confirm(
                replacement.id,
                await pairs.complete(replacement.id, grant, 'a'.repeat(64)),
              );
              if (restore) {
                await db.execute(
                  'INSERT INTO facade_restore_bindings VALUES(?,?,?,?)',
                  [replacement.id, 'archive', f.bundle.id, 'fingerprint'],
                );
                await db.execute(
                  "INSERT INTO facade_egress_custody_cuts(pairing,retired,destinations,archive_obligations,published) VALUES(?,?,?,'[]',1)",
                  [replacement.id, f.bundle.id, JSON.stringify([destination])],
                );
              }
              const journal = new Journal(db, LINK_CAPABILITIES);
              const incoming = new Journal(edgeDb, LINK_CAPABILITIES);
              const owner = new EgressOwner(
                edgeDb,
                pairs,
                function unexpectedFacadeSend() {
                  throw new Error('the selected mode is direct');
                },
                () => Promise.resolve(true),
              );
              const sent: unknown[] = [];
              const home = new HomeEgress(
                db,
                f.hp,
                journal,
                [node.node],
                'direct',
                function direct(candidate) {
                  sent.push(candidate);
                  return Promise.resolve({ pdus: {} });
                },
                () => {},
              );
              const stream = {
                source: 'home',
                incarnation: replacement.id,
                stream: 'egress:' + destination,
              };
              assert(
                await freezeBatch(db, destination, {
                  ...f.envelope,
                  rows: [],
                  sources: [],
                }),
              );
              if (restore) {
                await assertRejects(
                  () => home.dispatch(f.envelope),
                  Error,
                  'awaits',
                );
                assertEquals(
                  await db.query(
                    'SELECT pairing FROM facade_egress_routes WHERE destination=?',
                    [destination],
                  ),
                  [{ pairing: f.bundle.id }],
                );
                assertEquals(
                  (await journal.page(node.node, 'out', stream, 0, {
                    maxItems: 10,
                    maxBytes: 100000,
                  })).records,
                  [],
                );
                await db.execute(
                  "UPDATE facade_egress_custody_cuts SET destinations='[]' WHERE pairing=?",
                  [replacement.id],
                );
              }
              await assertRejects(
                () => home.dispatch(f.envelope),
                Error,
                'awaits',
              );
              assertEquals(
                await db.query(
                  'SELECT pairing FROM facade_egress_routes WHERE destination=?',
                  [destination],
                ),
                [{ pairing: replacement.id }],
              );
              assertEquals(sent, []);
              for (const after of [0, 1]) {
                const page = await journal.page(
                  node.node,
                  'out',
                  stream,
                  after,
                  { maxItems: 10, maxBytes: 100000 },
                );
                assertEquals(page.records.length, 1);
                await incoming.receive('home', page.records);
                assert(await owner.apply(incoming, stream));
                const cursor =
                  (await journal.acknowledged(node.node, stream)).applied;
                const ack = await incoming.acknowledgement(
                  'home',
                  stream,
                  cursor,
                  { maxItems: 10, maxBytes: 100000 },
                );
                await journal.ack(
                  node.node,
                  stream,
                  ack.received,
                  ack.applied,
                  ack.results,
                );
                if (after === 0) {
                  await assertRejects(
                    () => home.dispatch(f.envelope),
                    Error,
                    'awaits',
                  );
                }
              }
              assertEquals(await home.dispatch(f.envelope), { pdus: {} });
              assertEquals(sent, [f.envelope]);
            } finally {
              await edge.close();
            }
          } finally {
            await f.close();
          }
        },
      );
    }
  },
);

Deno.test('home egress persists completion before ACK, resumes original mode, and never promotes a replacement owner', async function testHomeDispatchCustody() {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let settled: Promise<void> | undefined;
  let peer: Awaited<ReturnType<typeof startFakeServer>> | undefined;
  const cacerts = config().federation.cacerts;
  try {
    let db = await f.home.server();
    let pairings = f.hp;
    let journal = new Journal(db, LINK_CAPABILITIES);
    let calls = 0;
    const wire: { origin: string; body: string }[] = [];
    const signer = f.tenant.signer();
    setConfigForTests({
      federation: { cacerts: ['tests/fixtures/tls/ca.crt'] },
    });
    resetCaCertsForTests();
    peer = await startFakeServer({
      ourKeyDoc: () =>
        Promise.resolve({
          server_name: signer.serverName,
          verify_keys: { [signer.keyId]: { key: f.tenant.publicB64 } },
        }),
      handlers: (req) => {
        if (!req.path.endsWith('/send/late')) return null;
        assert(req.verified && req.origin && req.body);
        wire.push({
          origin: req.origin,
          body: new TextDecoder().decode(req.body),
        });
        entered.resolve();
        return release.promise.then(() =>
          Response.json({ pdus: { '$late': {} } })
        );
      },
    });
    const home = (
      mode: 'direct' | 'facade' = 'direct',
      nodes = [f.node.node],
    ) =>
      new HomeEgress(db, pairings, journal, nodes, mode, (candidate) => {
        calls++;
        if (candidate.txnId === 'late') {
          return dispatchBatch(db, signer, candidate);
        }
        return Promise.resolve({ pdus: {} });
      }, () => {});
    const pump = async () => {
      for (const stream of await journal.streams(f.node.node, 'out')) {
        const edge = await f.journal();
        const head = await edge.heads('home', 'in', stream);
        const page = await journal.page(
          f.node.node,
          'out',
          stream,
          head.received.sequence,
          { maxItems: 100, maxBytes: 1000000 },
        );
        if (page.records.length) await edge.receive('home', page.records);
        while (
          await (await f.owner()).apply(edge, stream)
        ) { /* drain this stream */ }
        const after = await journal.acknowledged(f.node.node, stream);
        const ack = await edge.acknowledgement('home', stream, after.applied, {
          maxItems: 100,
          maxBytes: 1000000,
        });
        await journal.ack(
          f.node.node,
          stream,
          ack.received,
          ack.applied,
          ack.results,
        );
      }
    };
    await assertRejects(() => home().dispatch(f.envelope), Error, 'awaits');
    assertEquals(calls, 0);
    await pump();
    await assertRejects(() => home().dispatch(f.envelope), Error, 'awaits');
    assertEquals(calls, 1);
    // Reconstructed coordinator with changed config must use the immutable
    // proposal's dispatcher and its already retained completion, not redial.
    await assertRejects(
      () => home('facade').dispatch(f.envelope),
      Error,
      'awaits',
    );
    assertEquals(calls, 1);
    await f.reopen();
    await pump();
    assertEquals(await home('facade').dispatch(f.envelope), { pdus: {} });
    assertEquals(calls, 1);
    await assertRejects(
      () =>
        home('direct', ['replacement']).dispatch({
          ...f.envelope,
          txnId: 'two',
        }),
      Error,
      'awaits',
    );
    await assertRejects(
      () => home('direct', []).dispatch({ ...f.envelope, txnId: 'two' }),
      Error,
      'awaits',
    );
    assertEquals(
      await db.query('SELECT peer,pairing FROM facade_egress_routes'),
      [{ peer: f.node.node, pairing: f.bundle.id }],
    );
    assertEquals(
      (await journal.streams(f.node.node, 'out'))[0].received.sequence,
      2,
    );
    const late = { ...f.envelope, txnId: 'late', destination: peer.name };
    await assertRejects(() => home().dispatch(late), Error, 'awaits');
    await pump();
    const pending = home().dispatch(late);
    settled = pending.then(() => {}, () => {});
    await bounded(
      Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error('direct dispatch did not enter the wire boundary');
        }),
      ]),
      5000,
    );
    const unknown = { ...f.envelope, txnId: 'unknown-grant' };
    await watchdog(
      assertRejects(() => home('facade').dispatch(unknown), Error, 'awaits'),
      'unissued dispatch while another response is held',
    );
    await (await f.edgePairings()).retire(
      await f.hp.revoke(f.bundle.id),
      'a'.repeat(64),
    );
    release.resolve();
    await watchdog(settled, 'late direct dispatch settlement');
    pairings = await f.reopenHome();
    db = await f.home.server();
    journal = new Journal(db, LINK_CAPABILITIES);
    const verdict = await home('facade').dispatch(late).catch((cause) => {
      throw new Error(
        'the exact late direct verdict must settle after retirement',
        { cause },
      );
    });
    assertEquals(verdict, { pdus: { '$late': {} } });
    assertEquals(wire, [{ origin: signer.serverName, body: late.body }]);
    assertEquals(calls, 2);
    await assertRejects(
      () => home('facade').dispatch({ ...late, body: f.envelope.body + ' ' }),
      Error,
      'changed home egress candidate',
    );
    await assertRejects(
      () => home('facade').dispatch({ ...late, txnId: 'unissued' }),
      Error,
      'awaits',
    );
    await assertRejects(() => home().dispatch(unknown), Error, 'awaits');
    assertEquals(calls, 2);
  } finally {
    release.resolve();
    try {
      if (settled) await watchdog(settled, 'late direct dispatch drain');
    } finally {
      try {
        await peer?.close();
      } finally {
        setConfigForTests({ federation: { cacerts } });
        resetCaCertsForTests();
        await f.close();
      }
    }
  }
});

Deno.test('home egress puts a mixed batch PDU on the wire before the blocked device view exists', async () => {
  const f = await fixture();
  let sender: ReturnType<typeof startSender> | undefined;
  let peer: Awaited<ReturnType<typeof startFakeServer>> | undefined;
  const cacerts = config().federation.cacerts;
  try {
    setConfigForTests({
      federation: { cacerts: ['tests/fixtures/tls/ca.crt'] },
    });
    resetCaCertsForTests();
    const signer = f.node.signer();
    const calls: { id: string; body: { pdus: unknown[]; edus: unknown[] } }[] =
      [];
    peer = await startFakeServer({
      ourKeyDoc: () =>
        Promise.resolve({
          server_name: signer.serverName,
          verify_keys: { [signer.keyId]: { key: f.node.publicKey } },
        }),
      handlers: (req) => {
        const id = req.path.split('/send/')[1];
        if (!id) return null;
        assert(req.verified);
        calls.push({ id, body: req.json() as typeof calls[number]['body'] });
        return Response.json({ pdus: {} });
      },
    });
    const destination = peer.name;
    const user = '@alice:logical.test';
    const device = {
      edu_type: 'm.device_list_update',
      content: {
        user_id: user,
        device_id: '',
        deleted: true,
        stream_id: 0,
        prev_id: [],
      },
    };
    await f.tenant.tx((tx) => tx.users.insert('alice', 'Alice'));
    const snapshot = await exportPublicReplica(
      f.home,
      f.tenant,
      'alice',
      f.node.node,
      f.bundle.id,
    );
    assert(snapshot);
    const g = await genesis(f.home, {
      signer: f.tenant.signer(),
      roomId: '!home-egress:logical.test',
    });
    const message = {
      body: 'does not need the device view',
      msgtype: 'm.text',
    };
    const { eventId } = await sendLocal(g.room, {
      type: 'm.room.message',
      sender: g.creator,
      content: message,
    }, f.tenant.signer());
    await project(f.home, g.roomId);
    const db = await f.home.server();
    await db.tx(async (tx) => {
      await tx.execute(
        "INSERT INTO outbox(room,pos,destination,event,state,added_ms) VALUES(?,1,?,?,'pending',?)",
        [g.roomId, destination, eventId, Date.now()],
      );
      await enqueueEdu(
        tx,
        'blocked',
        destination,
        device.edu_type,
        device.content,
      );
    });
    const journal = new Journal(db, LINK_SUPPORTED);
    const stream = {
      source: 'home',
      incarnation: f.bundle.id,
      stream: 'egress:' + destination,
    };
    const limits = { maxItems: 100, maxBytes: 1000000 };
    const edge = new Journal(await f.db(), LINK_SUPPORTED);
    const serving = await enrolledTenant(
      f.store(),
      await f.edgePairings(),
      signer.serverName,
      f.node.node,
    );
    const edgeDb = await f.db();
    const owner = new EgressOwner(
      edgeDb,
      await f.edgePairings(),
      (envelope) => dispatchBatch(edgeDb, signer, envelope),
      (user, id) =>
        serving.tx(async (tx) =>
          await tx.users.exists('alice') &&
          await tx.e2ee.coversDevicePublication('alice', user, id)
        ),
    );
    const home = new HomeEgress(
      db,
      f.hp,
      journal,
      [f.node.node],
      'facade',
      () => {
        throw new Error('unexpected home dispatch');
      },
      () => {},
      () => true,
    );
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    let initial: string | undefined;
    sender = startSender({
      store: f.home,
      signer: f.tenant.signer(),
      selectEdus: (destination) => home.selectEdus(destination),
      dispatch: async (envelope) => {
        const attempt = () => home.dispatch(envelope);
        try {
          return await attempt();
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !error.message.includes('awaits its destination owner')
          ) throw error;
        }
        if (!initial) {
          initial = envelope.txnId;
          const body = JSON.parse(envelope.body);
          assertEquals(body.pdus.length, 1);
          assertEquals(body.edus, [device]);
        }
        const head = await edge.heads('home', 'in', stream);
        const page = await journal.page(
          f.node.node,
          'out',
          stream,
          head.received.sequence,
          limits,
        );
        await edge.receive('home', page.records);
        while (await owner.apply(edge, stream)) { /* drain */ }
        const after = await journal.acknowledged(f.node.node, stream);
        const ack = await edge.acknowledgement(
          'home',
          stream,
          after.applied,
          limits,
        );
        await journal.ack(
          f.node.node,
          stream,
          ack.received,
          ack.applied,
          ack.results,
        );
        return await attempt();
      },
      onDelivered: () => {
        if (calls.length === 1) first.resolve();
        if (calls.length === 2) second.resolve();
        return Promise.resolve();
      },
    });
    await bounded(first.promise, 5000);
    assertEquals(calls.length, 1);
    assert(calls[0].id !== initial);
    assertEquals(
      calls[0].body.pdus.map((p) => (p as { content: unknown }).content),
      [message],
    );
    assertEquals(calls[0].body.edus ?? [], []);
    assertEquals(
      await db.query("SELECT source FROM edu_outbox WHERE state='pending'"),
      [{ source: 'blocked' }],
    );
    await edge.receive('home', [snapshot]);
    assert(
      await new PublicReplicas(f.store(), serving, await f.edgePairings())
        .apply(edge, snapshot),
    );
    sender.wake(destination);
    await bounded(second.promise);
    assertEquals(calls[1].body.pdus, []);
    assertEquals(calls[1].body.edus, [device]);
    assertEquals((await peerStatus(db, destination)).failuresTotal, 0);
  } finally {
    await sender?.stop();
    await peer?.close();
    setConfigForTests({ federation: { cacerts } });
    resetCaCertsForTests();
    await f.close();
  }
});

Deno.test('cold home egress: v1 refusal is unchanged until opt-in, and a lost ACK cannot turn a never-granted ID into a grant', async function coldRefusalWithResetPressure() {
  const f = await fixture(historicalServerSchema(63));
  try {
    let db = await f.home.server();
    const user = '@alice:logical.test';
    const content = { user_id: user, device_id: 'DEVICE', stream_id: 42 };
    const message = { message_id: 'still-pending' };
    const envelope = {
      ...f.envelope,
      body: JSON.stringify({
        ...JSON.parse(f.envelope.body),
        edus: [
          { edu_type: 'm.device_list_update', content },
          { edu_type: 'm.direct_to_device', content: message },
        ],
      }),
    };
    const stream = {
      source: 'home',
      incarnation: f.bundle.id,
      stream: 'egress:' + envelope.destination,
    };
    const limits = { maxItems: 100, maxBytes: 1000000 };
    let direct = 0;
    let hp = f.hp;
    let journal = new Journal(db, LINK_CAPABILITIES);
    let attempts = 0;
    const home = (supportsRefusal = false) =>
      new HomeEgress(
        db,
        hp,
        journal,
        [f.node.node],
        'direct',
        () => {
          direct++;
          return Promise.resolve({ pdus: {} });
        },
        () => {},
        () => supportsRefusal,
        function prepareUnderPressure() {
          attempts++;
          return Promise.reject(new StoragePressureError());
        },
      );
    await db.tx((tx) =>
      enqueueEdu(
        tx,
        'held',
        envelope.destination,
        'm.device_list_update',
        content,
      )
    );
    await db.tx((tx) =>
      enqueueEdu(
        tx,
        'message',
        envelope.destination,
        'm.direct_to_device',
        message,
      )
    );
    const batch = { ...envelope, rows: [], sources: ['held', 'message'] };
    await freezeHistoricalEduBatch(db, envelope.destination, batch);
    // Seed the historical v1 proposal on v63. The current sender assumes
    // its custody tables have already been migrated before it can run.
    const proposal = await journal.append(f.node.node, {
      ...stream,
      type: 'egress',
      version: 1,
      operationId: 'egress:propose:' +
        JSON.stringify([envelope.destination, envelope.txnId]),
      payload: { kind: 'propose', ...envelope, mode: 'direct' },
    });
    const v1 = await journal.page(f.node.node, 'out', stream, 0, limits);
    assertEquals(v1.records, [proposal]);
    await (await f.journal()).receive('home', [proposal]);
    // Both sides upgrade from server schema v63; the v1 proposal and frozen
    // bytes were already durable and the facade has not granted them.
    await f.reopen();
    hp = await f.reopenHome();
    db = await f.home.server();
    journal = new Journal(db, LINK_SUPPORTED);
    let edge = new Journal(await f.db(), LINK_SUPPORTED);
    const unready = () => Promise.resolve(false);
    await assertRejects(
      async () => await (await f.owner(unready)).apply(edge, stream),
      Error,
      'awaits its public device snapshot',
    );
    await assertRejects(() => home().dispatch(envelope), Error, 'awaits');
    assertEquals(
      (await journal.page(f.node.node, 'out', stream, 0, limits)).records,
      [proposal],
    );
    assertEquals((await edge.heads('home', 'in', stream)).applied.sequence, 0);
    assertEquals(
      (await frozenBatch(db, envelope.destination, true))?.body,
      envelope.body,
    );
    assertEquals(
      await (await f.db()).query('SELECT * FROM facade_egress_never_granted'),
      [],
    );

    await assertRejects(() => home(true).dispatch(envelope), Error, 'awaits');
    const page = await journal.page(f.node.node, 'out', stream, 0, limits);
    assertEquals(page.records.length, 2);
    assertEquals(page.records[0], proposal);
    await edge.receive('home', page.records);
    assert(await (await f.owner(unready)).apply(edge, stream));
    assert(await (await f.owner(unready)).apply(edge, stream));

    // Lose the response and restart both stores. Even now that the snapshot
    // could be served, the original ID can never be granted.
    await f.reopen();
    hp = await f.reopenHome();
    db = await f.home.server();
    edge = new Journal(await f.db(), LINK_SUPPORTED);
    journal = new Journal(db, LINK_SUPPORTED);
    await edge.receive('home', page.records);
    assertEquals(await (await f.owner()).apply(edge, stream), false);
    await assertRejects(() => home().dispatch(envelope), Error, 'awaits');
    const ack = await edge.acknowledgement('home', stream, {
      sequence: 0,
      hash: '',
    }, limits);
    assertEquals(ack.results[0].result, {
      kind: 'never-granted',
      subjects: [user],
    });
    await journal.ack(
      f.node.node,
      stream,
      ack.received,
      ack.applied,
      ack.results,
    );
    await assertRejects(
      () => home().dispatch({ ...envelope, body: envelope.body + ' ' }),
      Error,
      'changed home egress candidate',
    );
    assertEquals(
      (await frozenBatch(db, envelope.destination, true))?.body,
      envelope.body,
    );
    await assertRejects(() => home().dispatch(envelope), UnattemptedBatch);
    assertEquals(await frozenBatch(db, envelope.destination, true), null);
    assertEquals(attempts, 1);
    assertEquals(
      await db.query(
        "SELECT source FROM edu_outbox WHERE state='pending' ORDER BY enqueue_pos",
      ),
      [{ source: 'held' }, { source: 'message' }],
    );
    const deferrals = 'SELECT * FROM facade_egress_device_deferrals';
    const deferred = await db.query(deferrals);
    assertEquals(deferred.length, 1);
    await assertRejects(() => home().dispatch(envelope), UnattemptedBatch);
    assertEquals(await db.query(deferrals), deferred);
    await assertRejects(
      async () => await (await f.owner()).dispatchLocal(envelope),
      Error,
      'belongs to a never-granted',
    );
    assertEquals(await (await f.db()).query('SELECT * FROM facade_egress'), []);
    assertEquals(direct, 0);
    assertEquals(f.sent, []);
  } finally {
    await f.close();
  }
});
