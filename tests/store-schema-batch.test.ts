import { assertEquals, assertRejects } from '@std/assert';
import { serverSchema } from '#engine/server/schema.ts';
import { META_SCHEMA } from '#engine/store/create.ts';
import { Db } from '#engine/store/db.ts';
import { StoreError, Turso } from '#engine/store/ffi.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';

const cases = [
  {
    kind: 'server',
    provider: serverSchema,
    collision: 'facade_peer_generations',
    counter: 'reliable-edus',
  },
  {
    kind: 'tenant',
    provider: tenantSchema,
    collision: 'roaming_key_peer_scopes',
    counter: 'account_changes',
  },
];

const catalog = 'SELECT * FROM sqlite_master ORDER BY type, name';

for (const { kind, provider, collision, counter } of cases) {
  Deno.test(`store schema: ${kind} rolls back a late collision and retries`, async () => {
    const dir = await Deno.makeTempDir();
    const ffi = new Turso('./.native/libturso_ffi.so');
    try {
      const db = await Db.open(ffi, dir + '/data.db', 65536);
      try {
        await db.exec(META_SCHEMA);
        await db.execute("INSERT INTO meta VALUES('marker', 'keep')");
        await db.exec(`CREATE TABLE ${collision}(placeholder TEXT)`);
        const before = await db.query(catalog);

        await assertRejects(() => provider.apply(db), StoreError, collision);
        // Both providers create their seed tables inside the failed batch.
        assertEquals(await db.query(catalog), before);
        assertEquals(await db.query('SELECT * FROM meta'), [
          { k: 'marker', v: 'keep' },
        ]);

        await db.exec(`DROP TABLE ${collision}`);
        await provider.apply(db);
        assertEquals(await db.query(`SELECT pairing FROM ${collision}`), []);
        assertEquals(
          await db.query('SELECT value FROM counters WHERE name=?', [counter]),
          [{ value: 0 }],
        );
        if (kind === 'server') {
          assertEquals(
            await db.query('SELECT * FROM facade_authority_generation'),
            [{ singleton: 1, generation: 0, reconcile_pending: 0 }],
          );
          assertEquals(
            await db.query('SELECT id, complete FROM directory_rank_state'),
            [{ id: 1, complete: 1 }],
          );
        }
      } finally {
        await db.close();
      }
    } finally {
      ffi.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}
