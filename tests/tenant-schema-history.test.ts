import { assertEquals } from '@std/assert';
import { openStore } from '#engine/store/index.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import { historicalTenantSchema } from '#tests/fixtures/tenant-schema-history.ts';

Deno.test('tenant schema v66 -> v67 adds login tokens to upgraded and fresh tenants', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'tenant-schema-history-' });
  const settings = {
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  let store = await openStore(settings, {
    schemas: { tenant: historicalTenantSchema(66) },
  });
  try {
    const legacy = await store.tenant('upgrade.test', { create: true });
    await legacy.execute("INSERT INTO users(localpart) VALUES('alice')");
    const before = await legacy.query('SELECT * FROM users');
    assertEquals(
      (await legacy.query("SELECT v FROM meta WHERE k='schema_version'"))[0].v,
      '66',
    );
    await store.close();

    store = await openStore(settings, { schemas: { tenant: tenantSchema } });
    const upgraded = await store.tenant('upgrade.test');
    assertEquals(await upgraded.query('SELECT * FROM users'), before);
    assertEquals(await upgraded.query('SELECT * FROM login_tokens'), []);
    const fresh = await store.tenant('fresh.test', { create: true });
    for (const db of [upgraded, fresh]) {
      assertEquals(
        (await db.query("SELECT v FROM meta WHERE k='schema_version'"))[0].v,
        '67',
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
    }
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
