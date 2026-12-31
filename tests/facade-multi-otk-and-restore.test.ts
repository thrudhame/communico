import { assert, assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { createHash } from 'node:crypto';
import { createBackup } from '#engine/backup/bundle.ts';
import { restoreBackup } from '#engine/backup/restore.ts';
import { canonicalJson } from '#engine/canonical.ts';
import { config, loadedConfig, setConfigForTests } from '#engine/config.ts';
import { openJournalClient } from '#engine/facade/client.ts';
import { initializeNode } from '#engine/facade/identity.ts';
import { Journal } from '#engine/facade/journal.ts';
import { enrollLink, linkHandler } from '#engine/facade/link.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import {
  LINK_CAPABILITIES,
  LINK_SUPPORTED,
  LinkError,
} from '#engine/facade/protocol.ts';
import {
  advanceAuthorityGeneration,
  assertHomeRestoreReconciled,
  assertNoSnapshotRollback,
  homeRestoreReconcilePending,
  observeRestoredPeerHello,
  readAuthorityGeneration,
  readConfirmedPeerGeneration,
  reconcileRestoredHome,
  reconcileRestoredHomeServer,
  recordConfirmedPeerGeneration,
} from '#engine/facade/restore-fence.ts';
import {
  command as restoreCommand,
  parseRestoreArgs,
} from '#root/tools/restore.ts';
import { startLinkTransport } from '#engine/facade/transport.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { b64encodeStd } from '#engine/signing-primitives.js';
import type { Database } from '#engine/store/db.ts';
import { openStore } from '#engine/store/index.ts';
import { reserveDeviceWireLane } from '#engine/tenant/device-stream.ts';
import {
  keyStatus,
  syncKeyStatus,
  uploadKeys,
  validateUpload,
} from '#engine/tenant/e2ee.ts';
import {
  type FallbackFact,
  importFallbackFact,
} from '#engine/tenant/fallback-publications.ts';
import {
  allocatePeerOneTimeKey,
  applyKeyFact,
  beginKeyScope,
  globalOneTimeKeyCounts,
  listPeerKeyScopes,
  type PeerOneTimeKeyGrant,
  prepareRebalance,
  registerPeerKeyScope,
} from '#engine/tenant/roaming-key-shares.ts';
import { activateTenantAuthority } from '#engine/tenant/session-authority.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import { openTenant } from '#engine/tenant/index.ts';
import type { DeviceIdentity } from '#engine/tenant/devices.ts';
import { facadeTls } from './support/facade-tls.ts';

const SERVER = 'multi-otk.test';
const LOCALPART = 'alice';
const DEVICE_ID = 'PHONE';
const ALGORITHM = 'signed_curve25519';
const NODES = ['edge_a', 'edge_b', 'edge_c'] as const;
const INCARNATIONS = ['a-inc', 'b-inc', 'c-inc'] as const;

async function fixture(keyCount = 0) {
  const root = await Deno.makeTempDir({ prefix: 'facade-multi-otk-' });
  const store = await openStore({
    dir: root + '/store',
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  }, { schemas: { server: serverSchema, tenant: tenantSchema } });
  const serverDb = await store.server();
  const tenantDb = await store.tenant(SERVER, { create: true });
  const device: DeviceIdentity = {
    localpart: LOCALPART,
    deviceId: DEVICE_ID,
    generation: 1,
  };
  await tenantDb.execute('INSERT INTO users(localpart) VALUES(?)', [LOCALPART]);
  await tenantDb.execute(
    'INSERT INTO devices(localpart,device_id,generation) VALUES(?,?,?)',
    [LOCALPART, DEVICE_ID, device.generation],
  );
  await tenantDb.tx((conn) =>
    activateTenantAuthority(
      conn,
      {
        node: 'home',
        incarnation: 'home-inc',
        homeIncarnation: 'home-inc',
        edgeNode: NODES[0],
        edgeIncarnation: INCARNATIONS[0],
      },
      undefined,
      undefined,
      NODES.map((node, index) => ({
        node,
        incarnation: INCARNATIONS[index],
      })),
    )
  );
  const [mapping] = await tenantDb.query(
    'SELECT incarnation FROM authority_devices WHERE localpart=? AND device_id=?',
    [LOCALPART, DEVICE_ID],
  );
  assert(mapping);
  const deviceIncarnation = String(mapping.incarnation);
  await tenantDb.tx(async (conn) => {
    for (let index = 0; index < NODES.length; index++) {
      assert(
        await registerPeerKeyScope(conn, {
          localpart: LOCALPART,
          pairing: `pairing-${NODES[index]}`,
          revision: 1,
          home: 'home-inc',
          edgeNode: NODES[index],
          edgeIncarnation: INCARNATIONS[index],
          ready: true,
        }),
      );
    }
    for (let index = 0; index < keyCount; index++) {
      const id = `key-${String(index).padStart(3, '0')}`;
      const json = canonicalJson({ key: `material-${index}` });
      await conn.execute('INSERT INTO one_time_keys VALUES(?,?,?,?,?,?,?)', [
        LOCALPART,
        DEVICE_ID,
        device.generation,
        ALGORITHM,
        id,
        index + 1,
        json,
      ]);
      await conn.execute(
        'INSERT INTO roaming_key_ids VALUES(?,?,?,?,?,?,?,?,?)',
        [
          LOCALPART,
          DEVICE_ID,
          deviceIncarnation,
          ALGORITHM,
          id,
          `hash-${index}`,
          'home',
          'live',
          null,
        ],
      );
    }
  });
  return {
    root,
    store,
    serverDb,
    tenantDb,
    device,
    deviceIncarnation,
    close: async () => {
      await store.close();
      await Deno.remove(root, { recursive: true });
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function allocate(
  db: Database,
  device: DeviceIdentity,
  node: string,
): Promise<PeerOneTimeKeyGrant | null> {
  return db.tx((conn) => allocatePeerOneTimeKey(conn, device, node, ALGORITHM));
}

function globalCounts(db: Database, device: DeviceIdentity) {
  return db.tx((conn) => globalOneTimeKeyCounts(conn, device));
}

async function addReadyLegacyScope(f: Fixture) {
  await f.tenantDb.execute(
    'INSERT INTO roaming_key_scopes(localpart,pairing,revision,home,edge,ready,burned) VALUES(?,?,?,?,?,1,0)',
    [LOCALPART, 'legacy-pairing', 1, 'home-inc', INCARNATIONS[0]],
  );
}

function uploadInput(ids: readonly string[], maxOneTimeKeys: number) {
  return validateUpload(
    {
      one_time_keys: Object.fromEntries(ids.map((id) => [
        `${ALGORITHM}:${id}`,
        { key: `material-${id}`, signatures: {} },
      ])),
    },
    `@${LOCALPART}:${SERVER}`,
    DEVICE_ID,
    { ...config().e2ee, maxonetimekeys: maxOneTimeKeys },
  );
}

function upload(f: Fixture, ids: readonly string[], maxOneTimeKeys: number) {
  return f.tenantDb.tx((conn) =>
    uploadKeys(conn, f.device, uploadInput(ids, maxOneTimeKeys))
  );
}

async function allocateRounds(f: Fixture, rounds: number) {
  const grants: PeerOneTimeKeyGrant[] = [];
  for (let round = 0; round < rounds; round++) {
    const allocated = await Promise.all(
      NODES.map((node) => allocate(f.tenantDb, f.device, node)),
    );
    for (const grant of allocated) {
      assert(grant);
      grants.push(grant);
    }
  }
  return grants;
}

Deno.test('multi-facade OTKs: three peers receive concurrent disjoint exclusive grants', async () => {
  const f = await fixture(6);
  try {
    const grants = await allocateRounds(f, 2);
    assertEquals(grants.length, 6);
    assertEquals(new Set(grants.map((grant) => grant.id)).size, 6);
    assertEquals(new Set(grants.map((grant) => grant.allocation)).size, 6);
    for (const grant of grants) {
      assert(NODES.includes(grant.owner as typeof NODES[number]));
      const [row] = await f.tenantDb.query(
        'SELECT owner,state FROM roaming_key_ids WHERE localpart=? AND incarnation=? AND algorithm=? AND key_id=?',
        [LOCALPART, f.deviceIncarnation, ALGORITHM, grant.id],
      );
      assertEquals(row, { owner: grant.owner, state: 'live' });
    }
    assertEquals(
      await f.tenantDb.query('SELECT key_id FROM one_time_keys'),
      [],
      'granted material is no longer claimable by Home',
    );
    assertEquals(
      (await f.tenantDb.query('SELECT key_id FROM key_consumptions')).length,
      6,
    );
    for (const node of NODES) {
      assertEquals(await allocate(f.tenantDb, f.device, node), null);
    }
    const scopes = await f.tenantDb.tx((conn) =>
      listPeerKeyScopes(conn, LOCALPART)
    );
    assertEquals(scopes.length, 3);
    assert(scopes.every((scope) => scope.ready && !scope.burned));
  } finally {
    await f.close();
  }
});

Deno.test('multi-facade OTKs: global counts stay truthful around the libolm retention ceiling', async () => {
  const f = await fixture(110);
  try {
    assertEquals(await globalCounts(f.tenantDb, f.device), {
      [ALGORITHM]: 110,
    });
    await allocateRounds(f, 5);
    const [{ n: localHome }] = await f.tenantDb.query(
      "SELECT COUNT(*) AS n FROM roaming_key_ids WHERE owner='home' AND state='live'",
    );
    assertEquals(Number(localHome), 95);
    assertEquals(await globalCounts(f.tenantDb, f.device), {
      [ALGORITHM]: 110,
    });
    await f.tenantDb.execute(
      `UPDATE roaming_key_ids SET state='spent' WHERE owner='edge_a' AND key_id IN (
        SELECT key_id FROM roaming_key_ids WHERE owner='edge_a' ORDER BY key_id LIMIT 4
      )`,
    );
    assertEquals(await globalCounts(f.tenantDb, f.device), {
      [ALGORITHM]: 106,
    });
    await f.tenantDb.execute(
      "UPDATE roaming_key_peer_scopes SET burned=1 WHERE edge_node='edge_b'",
    );
    assertEquals(await globalCounts(f.tenantDb, f.device), {
      [ALGORITHM]: 101,
    });
    await f.tenantDb.execute(
      `UPDATE roaming_key_ids SET state='spent' WHERE owner='home' AND key_id IN (
        SELECT key_id FROM roaming_key_ids WHERE owner='home' ORDER BY key_id LIMIT 1
      )`,
    );
    assertEquals(await globalCounts(f.tenantDb, f.device), {
      [ALGORITHM]: 100,
    });
  } finally {
    await f.close();
  }
});

Deno.test('multi-facade OTKs: replacing an edge incarnation burns its old scope and live grants', async () => {
  const f = await fixture(3);
  const replacement = 'a-inc-next';
  try {
    const granted = await allocate(f.tenantDb, f.device, 'edge_a');
    assert(granted);
    assertEquals(await globalCounts(f.tenantDb, f.device), {
      [ALGORITHM]: 3,
    });

    await f.tenantDb.execute(
      'UPDATE tenant_authority_peers SET incarnation=? WHERE node=?',
      [replacement, 'edge_a'],
    );
    assertEquals(
      await globalCounts(f.tenantDb, f.device),
      { [ALGORITHM]: 2 },
      'a superseded peer incarnation no longer contributes claimable keys',
    );
    for (
      const incarnation of [undefined, INCARNATIONS[0], replacement] as const
    ) {
      await assertRejects(
        () =>
          f.tenantDb.tx((conn) =>
            allocatePeerOneTimeKey(
              conn,
              f.device,
              'edge_a',
              ALGORITHM,
              incarnation,
            )
          ),
        MatrixError,
        'roaming key owner unavailable',
      );
    }

    assert(
      await f.tenantDb.tx((conn) =>
        registerPeerKeyScope(conn, {
          localpart: LOCALPART,
          pairing: 'pairing-edge_a-next',
          revision: 1,
          home: 'home-inc',
          edgeNode: 'edge_a',
          edgeIncarnation: replacement,
          ready: true,
        })
      ),
    );
    const scopes = (await f.tenantDb.tx((conn) =>
      listPeerKeyScopes(conn, LOCALPART)
    )).filter((scope) => scope.edgeNode === 'edge_a');
    assertEquals(
      scopes.map((scope) => ({
        edgeIncarnation: scope.edgeIncarnation,
        ready: scope.ready,
        burned: scope.burned,
      })),
      [
        { edgeIncarnation: INCARNATIONS[0], ready: true, burned: true },
        { edgeIncarnation: replacement, ready: true, burned: false },
      ],
    );
    assertEquals(
      await f.tenantDb.query(
        'SELECT state FROM roaming_key_ids WHERE key_id=?',
        [granted.id],
      ),
      [{ state: 'burned' }],
    );
    const fresh = await f.tenantDb.tx((conn) =>
      allocatePeerOneTimeKey(
        conn,
        f.device,
        'edge_a',
        ALGORITHM,
        replacement,
      )
    );
    assert(fresh);
    assert(fresh.id !== granted.id);
    assertEquals(await globalCounts(f.tenantDb, f.device), {
      [ALGORITHM]: 2,
    });
  } finally {
    await f.close();
  }
});

Deno.test('multi-facade OTKs: upload, key status and sync enforce the global Home plus peer pool', async () => {
  const f = await fixture();
  try {
    await addReadyLegacyScope(f);
    assertEquals(await upload(f, ['one', 'two', 'three', 'four'], 4), {
      [ALGORITHM]: 4,
    });
    assert(await allocate(f.tenantDb, f.device, 'edge_a'));
    assert(await allocate(f.tenantDb, f.device, 'edge_b'));
    const [{ n: localHome }] = await f.tenantDb.query(
      'SELECT COUNT(*) AS n FROM one_time_keys',
    );
    assertEquals(Number(localHome), 2, 'two keys now live only at peers');
    assertEquals(await globalCounts(f.tenantDb, f.device), {
      [ALGORITHM]: 4,
    });
    assertEquals(
      (await f.tenantDb.tx((conn) => keyStatus(conn, f.device))).counts,
      { [ALGORITHM]: 4 },
    );
    for (const owned of [true, false]) {
      assertEquals(
        (await f.tenantDb.tx((conn) => syncKeyStatus(conn, f.device, owned)))
          .counts,
        { [ALGORITHM]: 4 },
      );
    }
    assertEquals(
      await upload(f, [], 4),
      { [ALGORITHM]: 4 },
      'an empty upload reports peer-held keys too',
    );
    const overflow = await assertRejects(
      () => upload(f, ['overflow'], 4),
      MatrixError,
      'too many E2EE entries',
    );
    assertEquals(overflow.status, 413);
    assertEquals(
      await f.tenantDb.query(
        'SELECT key_id FROM one_time_keys WHERE key_id=?',
        ['overflow'],
      ),
      [],
      'the over-limit upload rolls back',
    );
    assertEquals(await upload(f, [], 4), { [ALGORITHM]: 4 });
  } finally {
    await f.close();
  }
});

Deno.test('multi-facade OTKs: global counts include only a ready unburned legacy edge pool', async () => {
  const f = await fixture();
  try {
    await addReadyLegacyScope(f);
    await f.tenantDb.execute(
      'INSERT INTO roaming_key_ids VALUES(?,?,?,?,?,?,?,?,?)',
      [
        LOCALPART,
        DEVICE_ID,
        f.deviceIncarnation,
        ALGORITHM,
        'legacy-edge-key',
        'legacy-edge-hash',
        'edge',
        'live',
        null,
      ],
    );
    assertEquals(await globalCounts(f.tenantDb, f.device), {
      [ALGORITHM]: 1,
    });
    await f.tenantDb.execute(
      'UPDATE roaming_key_scopes SET burned=1 WHERE localpart=?',
      [LOCALPART],
    );
    assertEquals(await globalCounts(f.tenantDb, f.device), {
      [ALGORITHM]: 0,
    });
  } finally {
    await f.close();
  }
});

Deno.test('multi-facade fallback use: every enrolled peer is accepted and strangers are rejected', async () => {
  const f = await fixture();
  try {
    const publicKey = b64encodeStd(crypto.getRandomValues(new Uint8Array(32)));
    const spare = { id: 'plain-spare', key: publicKey };
    await f.tenantDb.execute(
      'INSERT INTO fallback_keys VALUES(?,?,?,?,?,?,?)',
      [
        LOCALPART,
        DEVICE_ID,
        f.device.generation,
        'curve25519',
        spare.id,
        JSON.stringify(publicKey),
        0,
      ],
    );
    await f.tenantDb.execute(
      'INSERT INTO fallback_publications(localpart,device_id,device_incarnation,home_incarnation,revision,spare_json,confirmed,algorithm) VALUES(?,?,?,?,?,?,?,?)',
      [
        LOCALPART,
        DEVICE_ID,
        f.deviceIncarnation,
        'home-inc',
        1,
        canonicalJson(spare),
        1,
        'curve25519',
      ],
    );
    const fact: FallbackFact = {
      kind: 'used',
      algorithm: 'curve25519',
      deviceId: DEVICE_ID,
      deviceIncarnation: f.deviceIncarnation,
      homeIncarnation: 'home-inc',
      revision: 1,
      id: spare.id,
      hash: createHash('sha256').update(canonicalJson(spare)).digest('hex'),
    };
    for (const node of NODES) {
      await f.tenantDb.execute('UPDATE fallback_keys SET used=0');
      assertEquals(
        await f.tenantDb.tx((conn) =>
          importFallbackFact(conn, LOCALPART, node, fact, true)
        ),
        true,
      );
      assertEquals(
        await f.tenantDb.query('SELECT used FROM fallback_keys'),
        [{ used: 1 }],
      );
    }
    await f.tenantDb.execute('UPDATE fallback_keys SET used=0');
    await assertRejects(
      () =>
        f.tenantDb.tx((conn) =>
          importFallbackFact(conn, LOCALPART, 'stranger', fact, true)
        ),
      MatrixError,
      'invalid fallback fact',
    );
    assertEquals(await f.tenantDb.query('SELECT used FROM fallback_keys'), [{
      used: 0,
    }]);
  } finally {
    await f.close();
  }
});

Deno.test('restored Home: reconciliation fences revisions, lanes and every previous peer OTK', async () => {
  const f = await fixture(9);
  try {
    const oldGrants = await allocateRounds(f, 2);
    const oldIds = new Set(oldGrants.map((grant) => grant.id));
    await f.serverDb.execute('UPDATE facade_control SET revision=2');
    const ranges = [
      { source: 'edge_a', incarnation: 'a-inc', firstId: 101, lastId: 199 },
      { source: 'edge_b', incarnation: 'b-inc', firstId: 1001, lastId: 1099 },
      { source: 'edge_c', incarnation: 'c-inc', firstId: 2001, lastId: 2099 },
    ];
    const reconciled = await reconcileRestoredHome({
      serverDb: f.serverDb,
      tenantDb: f.tenantDb,
      observedPeers: [
        { revision: 7, authorityGeneration: 3, wireRanges: [ranges[0]] },
        { revision: 9, authorityGeneration: 5, wireRanges: [ranges[1]] },
        { revision: 8, authorityGeneration: 4, wireRanges: [ranges[2]] },
      ],
    });
    assertEquals(reconciled, {
      revision: 10,
      generation: 6,
      burnedScopes: 3,
      burnedKeys: 6,
    });
    assertEquals(
      await f.serverDb.query('SELECT revision FROM facade_control'),
      [{ revision: 10 }],
    );
    assertEquals(await readAuthorityGeneration(f.serverDb), 6);
    for (const range of ranges) {
      assertEquals(
        await f.tenantDb.query(
          'SELECT source,incarnation,first_id,last_id FROM device_wire_ranges WHERE source=? AND incarnation=?',
          [range.source, range.incarnation],
        ),
        [{
          source: range.source,
          incarnation: range.incarnation,
          first_id: range.firstId,
          last_id: range.lastId,
        }],
      );
    }
    const nextLane = await f.tenantDb.tx((conn) =>
      reserveDeviceWireLane(conn, 'edge_new', 'new-inc')
    );
    assert(nextLane.offset > 2099);
    assert(nextLane.last !== undefined);
    assertEquals(
      await f.tenantDb.query(
        `SELECT 1 FROM device_wire_ranges
         WHERE first_id<=? AND last_id>=? AND NOT(source='edge_new' AND incarnation='new-inc')`,
        [nextLane.last, nextLane.offset],
      ),
      [],
    );
    const scopes = await f.tenantDb.tx((conn) =>
      listPeerKeyScopes(conn, LOCALPART)
    );
    assert(scopes.every((scope) => scope.burned));
    assertEquals(
      await f.tenantDb.query(
        'SELECT owner,state,COUNT(*) AS n FROM roaming_key_ids GROUP BY owner,state ORDER BY owner,state',
      ),
      [
        { owner: 'edge_a', state: 'burned', n: 2 },
        { owner: 'edge_b', state: 'burned', n: 2 },
        { owner: 'edge_c', state: 'burned', n: 2 },
        { owner: 'home', state: 'live', n: 3 },
      ],
    );
    await assertRejects(
      () => allocate(f.tenantDb, f.device, 'edge_a'),
      MatrixError,
      'roaming key owner unavailable',
    );
    await f.tenantDb.execute(
      'INSERT INTO tenant_authority_peers(node,incarnation) VALUES(?,?)',
      ['edge_new', 'new-inc'],
    );
    await f.tenantDb.tx((conn) =>
      registerPeerKeyScope(conn, {
        localpart: LOCALPART,
        pairing: 'pairing-edge-new',
        revision: 1,
        home: 'home-inc',
        edgeNode: 'edge_new',
        edgeIncarnation: 'new-inc',
        ready: true,
      })
    );
    const fresh = await allocate(f.tenantDb, f.device, 'edge_new');
    assert(fresh);
    assert(!oldIds.has(fresh.id));
    assertEquals(fresh.owner, 'edge_new');
  } finally {
    await f.close();
  }
});

Deno.test('facade restore fence: a lagging snapshot is rejected and valid progress advances', async () => {
  const f = await fixture();
  try {
    assertEquals(
      await f.serverDb.tx((conn) => advanceAuthorityGeneration(conn, 4)),
      4,
    );
    const error = await assertRejects(
      () => f.serverDb.tx((conn) => assertNoSnapshotRollback(conn, 5)),
      LinkError,
      'facade snapshot rollback detected',
    );
    assertEquals(error.code, 'LINK_DIVERGED');
    assertEquals(await readAuthorityGeneration(f.serverDb), 4);
    assertEquals(
      await f.serverDb.tx((conn) => assertNoSnapshotRollback(conn, 4)),
      5,
    );
    assertEquals(await readAuthorityGeneration(f.serverDb), 5);
    assertEquals(
      await f.serverDb.tx((conn) => assertNoSnapshotRollback(conn, 2)),
      6,
    );
  } finally {
    await f.close();
  }
});

Deno.test('live link hello advances authority and rejects rolled-back facade snapshots', async () => {
  const tls = await facadeTls();
  const open = (side: string) =>
    openStore({
      dir: join(tls.dir, side),
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 8,
      idleseconds: 300,
    }, { schemas: { server: serverSchema, tenant: tenantSchema } });
  const home = await open('home');
  const facade = await open('facade');
  let transport: Awaited<ReturnType<typeof startLinkTransport>> | undefined;
  try {
    const tenant = await openTenant(home, SERVER, { create: true });
    const facadeDb = await facade.server();
    const node = await initializeNode(facadeDb, SERVER, 'edge_a');
    const hp = new Pairings(
      await home.server(),
      tenant.signer(),
      tenant.publicB64,
      tls.homePin,
    );
    const fp = new Pairings(
      facadeDb,
      node.signer(),
      node.publicKey,
      tls.facadePin,
      node,
    );
    let enforceRollbackFence = true;
    let reportedWireRanges:
      | {
        source: string;
        incarnation: string;
        firstId: number;
        lastId: number;
      }[]
      | undefined = [];
    const handle = linkHandler({
      server: SERVER,
      node: node.node,
      incarnation: node.incarnation,
      pairings: () => Promise.resolve(fp),
      journal: new Journal(facadeDb, LINK_SUPPORTED),
      limits: { maxItems: 100, maxBytes: 10000 },
      authorityGeneration: () => readAuthorityGeneration(facadeDb),
      checkAuthorityGeneration: (observed) =>
        enforceRollbackFence
          ? facadeDb.tx((conn) => assertNoSnapshotRollback(conn, observed))
          : readAuthorityGeneration(facadeDb),
      wireRanges: () => Promise.resolve(reportedWireRanges),
    });
    transport = await startLinkTransport({
      hostname: '127.0.0.1',
      port: 0,
      tls: tls.facade,
      authorize: (pin) => fp.allowsHome(pin),
      handle,
    });
    const bundle = await hp.create({
      node: 'edge_a',
      url: transport.url,
      facadePin: tls.facadePin,
      expires: Date.now() + 60000,
      required: [...LINK_CAPABILITIES],
    });
    await fp.accept(bundle);
    await enrollLink(hp, bundle.id, tls.home, bundle.secret);
    const homeDb = await home.server();
    const generationStore = {
      read: () => readConfirmedPeerGeneration(homeDb, bundle.id),
      record: (generation: number) =>
        homeDb.tx(async (conn) => {
          await recordConfirmedPeerGeneration(conn, bundle.id, generation);
        }),
    };
    const client = await openJournalClient(
      hp,
      bundle.id,
      tls.home,
      LINK_SUPPORTED,
      generationStore,
    );

    const firstHello = await client.hello(undefined, 0);
    assertEquals(firstHello.authorityGeneration, 1);
    assertEquals(firstHello.wireRanges, []);
    assertEquals(await readAuthorityGeneration(facadeDb), 1);
    assertEquals(await readConfirmedPeerGeneration(homeDb, bundle.id), 1);
    reportedWireRanges = [{
      source: 'edge_a',
      incarnation: node.incarnation,
      firstId: 7001,
      lastId: 7999,
    }];
    const secondHello = await client.hello();
    assertEquals(secondHello.authorityGeneration, 2);
    assertEquals(secondHello.wireRanges, reportedWireRanges);
    assertEquals(await readAuthorityGeneration(facadeDb), 2);
    assertEquals(await readConfirmedPeerGeneration(homeDb, bundle.id), 2);

    await facadeDb.execute(
      'UPDATE facade_authority_generation SET generation=1 WHERE singleton=1',
    );
    // Simulate a Home restart: a fresh client with empty in-memory state loads
    // generation 2 from facade_peer_generations and rejects the rollback.
    const restartedClient = await openJournalClient(
      hp,
      bundle.id,
      tls.home,
      LINK_SUPPORTED,
      generationStore,
    );
    const rollback = await assertRejects(
      () => restartedClient.hello(),
      LinkError,
      'journal exchange refused',
    );
    assertEquals(rollback.code, 'LINK_DIVERGED');
    assertEquals(rollback.status, 409);
    assertEquals(await readAuthorityGeneration(facadeDb), 1);

    // A facade that answers successfully with an older generation is rejected
    // by the Home client too, even when its own fence is not enforced.
    enforceRollbackFence = false;
    await facadeDb.execute(
      'UPDATE facade_authority_generation SET generation=0 WHERE singleton=1',
    );
    const regression = await assertRejects(
      () => restartedClient.hello(),
      LinkError,
      'facade snapshot rollback detected',
    );
    assertEquals(regression.code, 'LINK_DIVERGED');
    assertEquals(regression.status, 409);
  } finally {
    await transport?.close();
    await home.close();
    await facade.close();
    await tls.close();
  }
});

Deno.test('restoreBackup reconciles observed peers and advances restored authority watermarks', async () => {
  const root = await Deno.makeTempDir({ prefix: 'facade-restore-watermarks-' });
  const settings = loadedConfig();
  const sourceConfig = {
    ...structuredClone(settings.config),
    server: { ...settings.config.server, name: SERVER },
    store: {
      ...settings.config.store,
      dir: join(root, 'source'),
      library: './.native/libturso_ffi.so',
    },
    media: { ...settings.config.media, root: join(root, 'source-media') },
    backup: { encrypt: false, passphrasefile: '' },
    federation: {
      ...settings.config.federation,
      enabled: false,
      cert: 'tests/fixtures/tls/localhost.crt',
      key: 'tests/fixtures/tls/localhost.key',
      cacerts: ['tests/fixtures/tls/ca.crt'],
    },
  };
  const sourceSettings = {
    ...settings,
    config: sourceConfig,
    configPath: null,
  };
  const targetSettings = {
    ...sourceSettings,
    config: {
      ...sourceConfig,
      store: { ...sourceConfig.store, dir: join(root, 'target') },
      media: { ...sourceConfig.media, root: join(root, 'target-media') },
    },
  };
  const source = await openStore(sourceConfig.store, {
    schemas: { server: serverSchema, tenant: tenantSchema },
  });
  let restored: Awaited<ReturnType<typeof openStore>> | undefined;
  try {
    await openTenant(source, SERVER, { create: true });
    const sourceServer = await source.server();
    await sourceServer.execute('UPDATE facade_control SET revision=4');
    await sourceServer.execute(
      'UPDATE facade_authority_generation SET generation=3',
    );
    setConfigForTests(sourceConfig);
    const bundle = join(root, 'bundle');
    await createBackup(source, bundle, sourceSettings);
    const result = await restoreBackup(
      bundle,
      {
        observedPeers: [{
          revision: 8,
          authorityGeneration: 7,
          wireRanges: [{
            source: 'edge_survivor',
            incarnation: 'survivor-inc',
            firstId: 101,
            lastId: 199,
          }],
        }],
      },
      targetSettings,
    );
    assertEquals(result.path, targetSettings.config.store.dir);

    restored = await openStore(targetSettings.config.store, {
      schemas: { server: serverSchema, tenant: tenantSchema },
    });
    const restoredServer = await restored.server();
    assertEquals(
      await restoredServer.query('SELECT revision FROM facade_control'),
      [{ revision: 9 }],
    );
    assertEquals(await readAuthorityGeneration(restoredServer), 8);
    const restoredTenant = await restored.tenant(SERVER);
    assertEquals(
      await restoredTenant.query(
        'SELECT first_id,last_id FROM device_wire_ranges WHERE source=? AND incarnation=?',
        ['edge_survivor', 'survivor-inc'],
      ),
      [{ first_id: 101, last_id: 199 }],
    );
  } finally {
    await restored?.close();
    await source.close();
    setConfigForTests({});
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('multi-facade OTKs: production bootstrap registers ready peer scopes and rebalance grants to its node', async () => {
  const f = await fixture(3);
  try {
    await f.tenantDb.tx(async (conn) => {
      await conn.execute('DELETE FROM roaming_key_peer_scopes');
      await conn.execute('DELETE FROM roaming_key_scopes');
      await conn.execute('DELETE FROM roaming_key_intents');
      await conn.execute('DELETE FROM roaming_key_ids');
    });
    const scope = {
      localpart: LOCALPART,
      pairing: 'pair-edge-a',
      revision: 1,
      home: 'home-inc',
      edge: INCARNATIONS[0],
    };
    assertEquals(
      await f.tenantDb.tx((conn) => beginKeyScope(conn, scope)),
      true,
    );
    const initialScopes = await f.tenantDb.tx((conn) =>
      listPeerKeyScopes(conn, LOCALPART)
    );
    assertEquals(initialScopes.length, 1);
    assertEquals(initialScopes[0].edgeNode, NODES[0]);
    assertEquals(initialScopes[0].edgeIncarnation, INCARNATIONS[0]);
    assertEquals(initialScopes[0].ready, false);

    await f.tenantDb.tx((conn) =>
      applyKeyFact(conn, scope, false, { kind: 'bootstrap' })
    );
    const readyScopes = await f.tenantDb.tx((conn) =>
      listPeerKeyScopes(conn, LOCALPART)
    );
    assertEquals(readyScopes[0].ready, true);

    await f.tenantDb.tx((conn) => prepareRebalance(conn, scope));
    const intents = (await f.tenantDb.query(
      'SELECT payload FROM roaming_key_intents ORDER BY pos',
    )).map((row) => JSON.parse(String(row.payload)));
    const probe = intents.find((fact) => fact.kind === 'probe');
    assert(probe, 'expected rebalance probe');

    const [dev] = await f.tenantDb.query(
      'SELECT incarnation FROM authority_devices WHERE localpart=? AND device_id=?',
      [LOCALPART, DEVICE_ID],
    );
    await f.tenantDb.tx((conn) =>
      applyKeyFact(conn, scope, false, {
        kind: 'report',
        deviceId: DEVICE_ID,
        incarnation: String(dev.incarnation),
        probe: probe.probe,
        slots: 1,
      })
    );
    assertEquals(
      await f.tenantDb.query(
        'SELECT key_id,owner FROM roaming_key_ids ORDER BY key_id',
      ),
      [
        { key_id: 'key-000', owner: NODES[0] },
        { key_id: 'key-001', owner: 'home' },
        { key_id: 'key-002', owner: 'home' },
      ],
    );
    const allFacts = (await f.tenantDb.query(
      'SELECT payload FROM roaming_key_intents ORDER BY pos',
    )).map((row) => JSON.parse(String(row.payload)));
    const grant = allFacts.find((fact) => fact.kind === 'grant');
    assertEquals(grant.id, 'key-000');
    assertEquals('owner' in grant, false);
    assertEquals(grant.probe, probe.probe);
    assertEquals(
      (await f.tenantDb.tx((conn) => keyStatus(conn, f.device))).counts,
      { [ALGORITHM]: 3 },
    );
  } finally {
    await f.close();
  }
});

Deno.test('multi-facade OTK allocator honors the exact preferred key without substituting another', async () => {
  const f = await fixture(3);
  try {
    const grant = await f.tenantDb.tx((conn) =>
      allocatePeerOneTimeKey(
        conn,
        f.device,
        NODES[0],
        ALGORITHM,
        INCARNATIONS[0],
        'key-002',
      )
    );
    assertEquals(grant?.id, 'key-002');
    assertEquals(grant?.owner, NODES[0]);
    const missing = await f.tenantDb.tx((conn) =>
      allocatePeerOneTimeKey(
        conn,
        f.device,
        NODES[0],
        ALGORITHM,
        INCARNATIONS[0],
        'key-002',
      )
    );
    assertEquals(missing, null);
  } finally {
    await f.close();
  }
});

Deno.test('restored Home: active peers fence restore until every surviving peer checks in after restore', async () => {
  const f = await fixture(1);
  try {
    await f.serverDb.tx(async (conn) => {
      for (const id of ['pair-a', 'pair-b']) {
        await conn.execute(
          `INSERT INTO facade_pairings(id,side,node,state,context_json,revision)
           VALUES(?,'home',?,'paired','{}',1)`,
          [id, id],
        );
      }
      // Pre-backup confirmed generation for pair-b must not satisfy post-restore reconciliation,
      // and supplying observations for only pair-a must keep reconcile_pending=1 until pair-b checks in.
      await recordConfirmedPeerGeneration(conn, 'pair-b', 4);
      await reconcileRestoredHomeServer(conn, [{
        pairing: 'pair-a',
        revision: 10,
        authorityGeneration: 6,
        wireRanges: [],
      }]);
    });

    assertEquals(await homeRestoreReconcilePending(f.serverDb), true);
    const fenced = await assertRejects(
      () => assertHomeRestoreReconciled(f.serverDb),
      LinkError,
      'restored home awaiting surviving peer reconciliation',
    );
    assertEquals(fenced.status, 503);
    assertEquals(
      await f.serverDb.query('SELECT revision FROM facade_control'),
      [{ revision: 11 }],
    );
    assertEquals(await readAuthorityGeneration(f.serverDb), 7);
    assertEquals(await readConfirmedPeerGeneration(f.serverDb, 'pair-a'), 6);

    // Pre-backup rollback lower bound for pair-b is still enforced!
    await assertRejects(
      () => observeRestoredPeerHello(f.serverDb, 'pair-b', 10, 3),
      LinkError,
      'facade snapshot rollback detected',
    );

    // A hello without wireRanges (e.g. older facade) must keep reconcile_pending=1!
    await observeRestoredPeerHello(f.serverDb, 'pair-b', 11, 7, f.tenantDb);
    assertEquals(await homeRestoreReconcilePending(f.serverDb), true);

    // Once pair-b checks in with >= 4 and its post-backup wire range, the range
    // is reserved in tenantDb before reconcile_pending clears.
    await observeRestoredPeerHello(f.serverDb, 'pair-b', 12, 8, f.tenantDb, [{
      source: 'pair-b',
      incarnation: 'pair-b-inc',
      firstId: 5001,
      lastId: 5999,
    }]);
    assertEquals(await homeRestoreReconcilePending(f.serverDb), false);
    await assertHomeRestoreReconciled(f.serverDb);
    assertEquals(
      await f.tenantDb.query(
        'SELECT first_id,last_id FROM device_wire_ranges WHERE source=? AND incarnation=?',
        ['pair-b', 'pair-b-inc'],
      ),
      [{ first_id: 5001, last_id: 5999 }],
    );
    const nextLane = await f.tenantDb.tx((conn) =>
      reserveDeviceWireLane(conn, 'edge_post_restore', 'post-inc')
    );
    assert(
      nextLane.offset > 5999 || (nextLane.last ?? 0) < 5001,
      'post-restore lane must not overlap surviving hello wire range',
    );
    assertEquals(
      await f.serverDb.query('SELECT revision FROM facade_control'),
      [{ revision: 13 }],
    );
    assertEquals(await readAuthorityGeneration(f.serverDb), 9);
  } finally {
    await f.close();
  }
});

Deno.test('restore CLI parses optional --observed-peers and rejects malformed usage', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'restore-cli-peers-' });
  try {
    const file = join(dir, 'peers.json');
    await Deno.writeTextFile(
      file,
      JSON.stringify([{
        pairing: 'pair-a',
        revision: 7,
        authorityGeneration: 5,
        wireRanges: [{
          source: 'edge_a',
          incarnation: 'a-inc',
          firstId: 10,
          lastId: 20,
        }],
      }]),
    );
    const parsed = await parseRestoreArgs([
      '/tmp/bundle.tar',
      '--replace',
      '--observed-peers',
      file,
    ]);
    assertEquals(parsed.replace, true);
    assertEquals(parsed.observedPeers.length, 1);
    assertEquals(parsed.observedPeers[0].pairing, 'pair-a');
    assertEquals(parsed.observedPeers[0].revision, 7);

    let captured: unknown;
    await restoreCommand(
      ['/tmp/bundle.tar', '--observed-peers', file],
      ((_bundle, opts) => {
        captured = opts;
        return Promise.resolve({
          path: '/tmp/out',
          media: '/tmp/media',
          configPath: '/tmp/c.toml',
          reportPath: '/tmp/r.json',
          report: {} as never,
          replaced: { store: null, media: null, archive: null },
        });
      }) as typeof restoreBackup,
    );
    assertEquals(
      (captured as { observedPeers: unknown[] }).observedPeers.length,
      1,
    );

    await assertRejects(() => parseRestoreArgs(['--observed-peers']));
    await assertRejects(() => parseRestoreArgs(['bundle.tar', '--bogus']));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
