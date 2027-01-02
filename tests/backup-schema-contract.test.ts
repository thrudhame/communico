import { assertEquals, assertRejects } from '@std/assert';
import { clearRestoredAdminSessions } from '#engine/admin/sessions.ts';
import {
  auditTableClassifications,
  auditTables,
} from '#engine/backup/contracts.ts';
import { roomSchema } from '#engine/room/schema.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import type { SchemaProvider } from '#engine/store/create.ts';
import { openStore } from '#engine/store/index.ts';
import { historicalRoomSchema } from '#tests/fixtures/room-schema-history.ts';
import { historicalServerSchema } from '#tests/fixtures/server-schema-history.ts';
import { TENANT_V3 } from '#tests/fixtures/tenant-v3.ts';

function checkedMigrations(
  kind: Parameters<typeof auditTables>[1],
  schema: SchemaProvider,
  oldest: number,
): SchemaProvider {
  const migrations = Object.entries(schema.migrations ?? {}).map(
    ([version, migrate]) => {
      const from = Number(version);
      if (from < oldest || from >= schema.version) {
        throw new Error(`${kind} migration from v${from} not exercised`);
      }
      const checked: typeof migrate = async (conn) => {
        await migrate(conn);
        // A table can be renamed or removed by the next migration. Check the
        // real catalog at every version, not just at the end of the chain.
        try {
          await auditTableClassifications(conn, kind, { upgrading: true });
        } catch (cause) {
          throw new Error(
            `${kind} migration v${from} -> v${from + 1}: ${cause}`,
            {
              cause,
            },
          );
        }
      };
      return [version, checked] as const;
    },
  );
  return { ...schema, migrations: Object.fromEntries(migrations) };
}

// Run this small schema test before broad backup/application suites. A migration
// adding a durable table must explicitly declare its backup disposition.
for (const migrated of [false, true]) {
  Deno.test(`backup schema contract: ${migrated ? 'supported migrations' : 'fresh schemas'} register every durable table`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'backup-schema-contract-' });
    const config = {
      dir,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 8,
      idleseconds: 300,
    };
    let store: Awaited<ReturnType<typeof openStore>> | undefined;
    try {
      if (migrated) {
        store = await openStore(config, {
          schemas: {
            server: historicalServerSchema(3),
            tenant: { version: 3, apply: (db) => db.exec(TENANT_V3) },
            room: historicalRoomSchema(1),
          },
        });
        const legacy = [
          ['server', await store.server()],
          ['tenants', await store.tenant('schema.test', { create: true })],
          ['rooms', await store.room('!schema:test', { create: true })],
        ] as const;
        for (const [kind, db] of legacy) {
          await auditTableClassifications(db, kind, { upgrading: true });
        }
        await store.close();
      }
      store = await openStore(config, {
        schemas: {
          server: migrated
            ? checkedMigrations('server', serverSchema, 3)
            : serverSchema,
          tenant: migrated
            ? checkedMigrations('tenants', tenantSchema, 3)
            : tenantSchema,
          room: migrated
            ? checkedMigrations('rooms', roomSchema, 1)
            : roomSchema,
        },
      });
      for (
        const [kind, db] of [
          ['server', await store.server()],
          ['tenants', await store.tenant('schema.test', { create: true })],
          ['rooms', await store.room('!schema:test', { create: true })],
        ] as const
      ) {
        if (kind === 'server') {
          assertEquals(
            await db.query("SELECT v FROM meta WHERE k='schema_version'"),
            [{ v: String(serverSchema.version) }],
          );
          assertEquals(
            (await db.query(
              "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('facade_authority_generation','facade_peer_generations','facade_peer_operations','facade_peer_roster','facade_ingress_peers') ORDER BY name",
            )).map((row) => row.name),
            [
              'facade_authority_generation',
              'facade_ingress_peers',
              'facade_peer_generations',
              'facade_peer_operations',
              'facade_peer_roster',
            ],
          );
          await db.tx(async (conn) => {
            await conn.execute(
              `INSERT INTO admin_sessions
               (id,token_hash,user_id,localpart,created_at_ms,last_used_at_ms,expires_at_ms)
               VALUES ('session','digest','@admin:schema.test','admin',1,1,2)`,
            );
            assertEquals(
              (await conn.query('SELECT id FROM admin_sessions')).length,
              1,
            );
            await clearRestoredAdminSessions(conn);
            assertEquals(await conn.query('SELECT id FROM admin_sessions'), []);
          });
          // Receipt evidence survives fresh/upgrade backup cuts. Reading a
          // restored row must not reset this timestamp to the restore clock.
          const columns = await db.query('PRAGMA table_info(presence)');
          assertEquals(
            columns.some((row) => row.name === 'remote_received_ms'),
            true,
          );
          // Index-only publication migration: no new durable table disposition.
          // Register its access paths here for both fresh and upgraded backups.
          const indexes = [
            'notification_horizons_room',
            'notification_own_events_event',
            'notification_receipt_refs_room',
            'push_evaluations_event',
            'relations_target',
          ];
          assertEquals(
            (await db.query(
              `SELECT name FROM sqlite_master WHERE type='index' AND name IN (${
                indexes.map(() => '?').join(',')
              }) ORDER BY name`,
              indexes,
            )).map((row) => row.name),
            indexes,
          );
        }
        if (kind === 'tenants') {
          assertEquals(
            await db.query("SELECT v FROM meta WHERE k='schema_version'"),
            [{ v: '70' }],
          );
          assertEquals(
            (await db.query('PRAGMA table_info(tenant_authority_peers)')).map(
              (row) => row.name,
            ),
            ['node', 'incarnation'],
          );
          assertEquals(
            (await db.query('PRAGMA table_info(roaming_key_peer_scopes)')).map(
              (row) => row.name,
            ),
            [
              'localpart',
              'pairing',
              'revision',
              'home',
              'edge_node',
              'edge_incarnation',
              'ready',
              'burned',
              'probe',
            ],
          );
          assertEquals(
            (await db.query(
              "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'delayed_events_runnable_%' ORDER BY name",
            )).map((row) => row.name),
            ['delayed_events_runnable_due', 'delayed_events_runnable_user'],
          );
          const sticky = (await db.query(
            'PRAGMA table_info(delayed_events)',
          )).find((row) => row.name === 'sticky_duration_ms');
          assertEquals(sticky?.type, 'INTEGER');
          assertEquals(sticky?.notnull, 0);
        }
        if (kind === 'rooms') {
          assertEquals(await db.query('SELECT * FROM sticky_events'), []);
          assertEquals(await db.query('SELECT v FROM meta'), [{
            v: String(roomSchema.version),
          }]);
          assertEquals(
            (await db.query(
              "SELECT name FROM sqlite_master WHERE type='index' AND name='sticky_events_expires'",
            )).map((row) => row.name),
            ['sticky_events_expires'],
          );
        }
        await auditTables(db, kind);
        await db.exec('CREATE TABLE unregistered_durable_state(value TEXT)');
        await assertRejects(
          () => auditTables(db, kind),
          Error,
          'unregistered durable table',
        );
        await db.exec('DROP TABLE unregistered_durable_state');
        assertEquals(await auditTables(db, kind), undefined);
        const table = kind === 'server'
          ? 'facade_exports'
          : kind === 'tenants'
          ? 'account_auth_snapshots'
          : 'waits';
        await db.exec(`ALTER TABLE ${table} RENAME TO missing_durable_state`);
        await assertRejects(
          () => auditTables(db, kind),
          Error,
          'unregistered durable table',
        );
        await db.exec('DROP TABLE missing_durable_state');
        await assertRejects(
          () => auditTables(db, kind),
          Error,
          'missing durable table',
        );
      }
    } finally {
      await store?.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}
