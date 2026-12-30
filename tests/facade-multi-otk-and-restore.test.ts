import { assert, assertEquals, assertRejects } from '@std/assert';
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import {
  advanceAuthorityGeneration,
  assertNoSnapshotRollback,
  readAuthorityGeneration,
  reconcileRestoredHome,
} from '#engine/facade/restore-fence.ts';
import { LinkError } from '#engine/facade/protocol.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { b64encodeStd } from '#engine/signing-primitives.js';
import type { Database } from '#engine/store/db.ts';
import { openStore } from '#engine/store/index.ts';
import { reserveDeviceWireLane } from '#engine/tenant/device-stream.ts';
import {
  type FallbackFact,
  importFallbackFact,
} from '#engine/tenant/fallback-publications.ts';
import {
  allocatePeerOneTimeKey,
  globalOneTimeKeyCounts,
  listPeerKeyScopes,
  type PeerOneTimeKeyGrant,
  registerPeerKeyScope,
} from '#engine/tenant/roaming-key-shares.ts';
import { activateTenantAuthority } from '#engine/tenant/session-authority.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import type { DeviceIdentity } from '#engine/tenant/devices.ts';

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
