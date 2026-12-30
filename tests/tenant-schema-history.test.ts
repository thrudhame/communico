import { assertEquals, assertRejects } from '@std/assert';
import { openStore } from '#engine/store/index.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import { historicalTenantSchema } from '#tests/fixtures/tenant-schema-history.ts';

Deno.test('tenant schema v68 -> v69 adds authority peers and preserves delayed events and login tokens', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'tenant-schema-history-' });
  const settings = {
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  let store = await openStore(settings, {
    schemas: { tenant: historicalTenantSchema(68) },
  });
  try {
    const legacy = await store.tenant('upgrade.test', { create: true });
    await legacy.execute("INSERT INTO users(localpart) VALUES('alice')");
    await legacy.execute(
      `INSERT INTO delayed_events
       (id,localpart,room_id,type,content,delay_ms,since_ms,due_ms,room_pos,phase,completed)
       VALUES ('legacy','alice','!room:upgrade.test','m.room.message','{}',1000,1,1001,0,'pending',0)`,
    );
    const before = await legacy.query('SELECT * FROM users');
    assertEquals(
      (await legacy.query("SELECT v FROM meta WHERE k='schema_version'"))[0].v,
      '68',
    );
    await store.close();

    store = await openStore(settings, { schemas: { tenant: tenantSchema } });
    const upgraded = await store.tenant('upgrade.test');
    assertEquals(await upgraded.query('SELECT * FROM users'), before);
    assertEquals(await upgraded.query('SELECT * FROM login_tokens'), []);
    assertEquals(
      await upgraded.query(
        'SELECT id,sticky_duration_ms FROM delayed_events',
      ),
      [{ id: 'legacy', sticky_duration_ms: null }],
    );
    const fresh = await store.tenant('fresh.test', { create: true });
    for (const db of [upgraded, fresh]) {
      assertEquals(
        (await db.query("SELECT v FROM meta WHERE k='schema_version'"))[0].v,
        '69',
      );
      assertEquals(
        (await db.query('PRAGMA table_info(login_tokens)')).map((row) =>
          row.name
        ),
        ['token_hash', 'localpart', 'expires_ms', 'created_ms'],
      );
      assertEquals(
        await db.query(
          "SELECT name FROM sqlite_master WHERE type='index' AND name='login_tokens_expires'",
        ),
        [{ name: 'login_tokens_expires' }],
      );
      const sticky = (await db.query('PRAGMA table_info(delayed_events)')).find(
        (row) => row.name === 'sticky_duration_ms',
      );
      assertEquals(sticky?.type, 'INTEGER');
      assertEquals(sticky?.notnull, 0);
      assertEquals(
        (await db.query('PRAGMA table_info(tenant_authority_peers)')).map(
          (row) => row.name,
        ),
        ['node', 'incarnation'],
      );
      await db.execute(
        "INSERT INTO tenant_authority_peers VALUES('edge-a','incarnation')",
      );
      await assertRejects(() =>
        db.execute(
          "INSERT INTO tenant_authority_peers VALUES('edge-a','incarnation')",
        )
      );
    }
    await fresh.execute(
      `INSERT INTO delayed_events
       (id,localpart,room_id,type,content,delay_ms,sticky_duration_ms,since_ms,due_ms,room_pos,phase,completed)
       VALUES ('fresh','alice','!room:fresh.test','m.room.message','{}',1000,120000,1,1001,0,'pending',0)`,
    );
    const roundTrip = [{
      id: 'fresh',
      sticky_duration_ms: 120000,
    }];
    assertEquals(
      await fresh.query('SELECT id,sticky_duration_ms FROM delayed_events'),
      roundTrip,
    );
    await store.close();
    store = await openStore(settings, { schemas: { tenant: tenantSchema } });
    const reopened = await store.tenant('fresh.test');
    assertEquals(
      await reopened.query('SELECT id,sticky_duration_ms FROM delayed_events'),
      roundTrip,
    );
    assertEquals(
      await reopened.query('SELECT * FROM tenant_authority_peers'),
      [{ node: 'edge-a', incarnation: 'incarnation' }],
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
