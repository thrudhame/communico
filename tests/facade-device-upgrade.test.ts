import { assertEquals } from '@std/assert';
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { openStore } from '#engine/store/index.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import { registerUser } from '#engine/tenant/users.ts';
import { captureDeviceOperations } from '#engine/tenant/device-source.ts';
import {
  importDeviceOperation,
  publicDeviceValues,
} from '#engine/tenant/device-operations.ts';
import { activateTenantAuthority } from '#engine/tenant/session-authority.ts';
import { historicalTenantSchema } from '#tests/fixtures/tenant-schema-history.ts';

Deno.test('F2 complete-view checkpoints upgrade tenant37 with no fabricated snapshots and match fresh schema', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'facade-checkpoint-upgrade-' });
  const options = {
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  let store = await openStore(options, {
    schemas: { tenant: historicalTenantSchema(37) },
  });
  try {
    await openTenant(store, 'logical.test', { create: true });
    const old = await store.tenant('logical.test');
    await old.execute("INSERT INTO user_device_stream VALUES('alice',10)");
    const retained = await old.query('SELECT * FROM user_device_stream');
    await store.close();
    store = await openStore(options, { schemas: { tenant: tenantSchema } });
    const db = await store.tenant('logical.test');
    assertEquals(await db.query('SELECT * FROM device_stream_checkpoints'), []);
    assertEquals(await db.query('SELECT * FROM user_device_stream'), retained);
    const sql =
      "SELECT name,sql FROM sqlite_master WHERE name LIKE 'device_stream_%' ORDER BY name";
    await openTenant(store, 'fresh.test', { create: true });
    assertEquals(
      await db.query(sql),
      await (await store.tenant('fresh.test')).query(sql),
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('F2 wire frontier upgrades tenant36 without inventing original publication evidence', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'facade-device-wire-upgrade-' });
  const options = {
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  let store = await openStore(options, {
    schemas: { tenant: historicalTenantSchema(36) },
  });
  try {
    await openTenant(store, 'logical.test', { create: true });
    const old = await store.tenant('logical.test');
    await old.execute("INSERT INTO user_device_stream VALUES('alice',10)");
    await old.execute(
      'INSERT INTO e2ee_changes VALUES(1,\'alice\',\'OLD\',1,10,\'{"device_id":"OLD","deleted":true}\')',
    );
    const retained = await old.query('SELECT * FROM e2ee_changes');
    await store.close();
    store = await openStore(options, { schemas: { tenant: tenantSchema } });
    const db = await store.tenant('logical.test');
    for (
      const table of [
        'device_stream_publications',
        'device_stream_predecessors',
        'device_stream_frontier',
        'device_stream_baselines',
      ]
    ) {
      assertEquals(await db.query('SELECT * FROM ' + table), []);
    }
    assertEquals(await db.query('SELECT * FROM e2ee_changes'), retained);
    const sql =
      "SELECT name,sql FROM sqlite_master WHERE name LIKE 'device_stream_%' ORDER BY name";
    const upgraded = await db.query(sql);
    await openTenant(store, 'fresh.test', { create: true });
    assertEquals(await (await store.tenant('fresh.test')).query(sql), upgraded);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('F2 public device schema upgrades the prior pool owner and retains imported facts on reopen', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'facade-device-upgrade-' });
  const options = {
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  let store = await openStore(options, {
    schemas: { tenant: historicalTenantSchema(30) },
  });
  try {
    const tenant = await openTenant(store, 'logical.test', { create: true });
    await registerUser(tenant, {
      localpart: 'alice',
      password: 'pw',
      accessToken: null,
    });
    let db = await store.tenant('logical.test');
    await db.tx((conn) =>
      activateTenantAuthority(conn, {
        node: 'home',
        incarnation: 'home-store',
        homeIncarnation: 'home-store',
        edgeNode: 'edge',
        edgeIncarnation: 'edge-store',
      })
    );
    // Fixed v30 bytes. A current writer can depend on tables that the test
    // deliberately has not migrated yet, or emit a different fact format.
    const creation = {
      id: canonicalJson(['home', 'home-store', 1]),
      node: 'home',
      incarnation: 'home-store',
      seq: 1,
      localpart: 'alice',
      kind: 'device',
      deviceId: 'LAN',
    };
    const body = {
      version: 1 as const,
      operationId: canonicalJson(['home', 'home-store', 'device', 1]),
      source: 'home',
      incarnation: 'home-store',
      sequence: 1,
      localpart: 'alice',
      deviceId: 'LAN',
      deviceIncarnation: creation.id,
      value: { displayName: 'retained device', keys: null },
    };
    const operation = {
      ...body,
      payloadHash: createHash('sha256').update(canonicalJson(body)).digest(
        'hex',
      ),
    };
    const payload = canonicalJson({
      device_id: 'LAN',
      generation: 1,
      device_display_name: 'retained device',
      operation,
    });
    await db.tx(async (conn) => {
      await conn.execute(
        "INSERT INTO devices(device_id,localpart,generation,display_name) VALUES('LAN','alice',1,'retained device')",
      );
      await conn.execute('INSERT INTO authority_facts VALUES(?,?,?,?,?,?,?)', [
        creation.id,
        creation.node,
        creation.incarnation,
        creation.seq,
        creation.localpart,
        creation.kind,
        canonicalJson(creation),
      ]);
      await conn.execute(
        "INSERT INTO authority_devices VALUES('alice','LAN',?,1)",
        [creation.id],
      );
      await conn.execute(
        "INSERT INTO counters VALUES('device_generation',1),('authority:home:home-store',1),('e2ee_changes',1)",
      );
      await conn.execute("INSERT INTO user_device_stream VALUES('alice',1)");
      await conn.execute(
        "INSERT INTO e2ee_changes VALUES(1,'alice','LAN',1,1,?)",
        [
          payload,
        ],
      );
    });
    await store.close();
    store = await openStore(options, { schemas: { tenant: tenantSchema } });
    db = await store.tenant('logical.test');
    assertEquals(await db.query('SELECT payload FROM e2ee_changes'), [{
      payload,
    }]);
    const captured = await db.tx((conn) =>
      captureDeviceOperations(conn, 'alice')
    );
    assertEquals(captured, [operation]);
    await db.tx((conn) =>
      importDeviceOperation(conn, captured[0], {
        source: 'home',
        incarnation: 'home-store',
        localpart: 'alice',
      })
    );
    const schema = await db.query(
      "SELECT name,sql FROM sqlite_master WHERE name IN ('device_operations','device_operations_account') ORDER BY name",
    );
    const fresh = await openTenant(store, 'fresh.test', { create: true });
    assertEquals(
      schema,
      await (await store.tenant(fresh.serverName)).query(
        "SELECT name,sql FROM sqlite_master WHERE name IN ('device_operations','device_operations_account') ORDER BY name",
      ),
    );
    await store.close();
    store = await openStore(options, { schemas: { tenant: tenantSchema } });
    db = await store.tenant('logical.test');
    assertEquals(
      await db.tx((conn) => publicDeviceValues(conn, 'alice')),
      [operation],
    );
    assertEquals(
      await db.query('SELECT payload_json FROM device_operations'),
      [{ payload_json: canonicalJson(operation) }],
    );
    assertEquals(
      (await db.query("SELECT v FROM meta WHERE k='schema_version'"))[0].v,
      String(tenantSchema.version),
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('F2 key bootstrap upgrades tenant34 without manufacturing completeness and matches fresh schema', async () => {
  const dir = await Deno.makeTempDir({
    prefix: 'facade-key-bootstrap-upgrade-',
  });
  const options = {
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  let store = await openStore(options, {
    schemas: { tenant: historicalTenantSchema(34) },
  });
  try {
    await openTenant(store, 'logical.test', { create: true });
    await store.close();
    store = await openStore(options, { schemas: { tenant: tenantSchema } });
    const db = await store.tenant('logical.test');
    assertEquals(
      await db.query('SELECT * FROM key_bootstrap_publications'),
      [],
    );
    const sql =
      "SELECT name,sql FROM sqlite_master WHERE name='key_bootstrap_publications'";
    const upgraded = await db.query(sql);
    assertEquals(upgraded.length, 1);
    await openTenant(store, 'fresh.test', { create: true });
    assertEquals(await (await store.tenant('fresh.test')).query(sql), upgraded);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('F2 passive device creation history upgrades tenant35 without manufacturing registry authority', async () => {
  const dir = await Deno.makeTempDir({
    prefix: 'facade-device-history-upgrade-',
  });
  const options = {
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  let store = await openStore(options, {
    schemas: { tenant: historicalTenantSchema(35) },
  });
  try {
    await openTenant(store, 'logical.test', { create: true });
    await store.close();
    store = await openStore(options, { schemas: { tenant: tenantSchema } });
    const db = await store.tenant('logical.test');
    assertEquals(await db.query('SELECT * FROM device_creation_history'), []);
    assertEquals(await db.query('SELECT * FROM authority_facts'), []);
    const sql =
      "SELECT name,sql FROM sqlite_master WHERE name='device_creation_history'";
    const schema = await db.query(sql);
    assertEquals(schema.length, 1);
    await openTenant(store, 'fresh.test', { create: true });
    assertEquals(await (await store.tenant('fresh.test')).query(sql), schema);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
