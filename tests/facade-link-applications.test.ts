import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from '@std/assert';
import { dirname, join } from '@std/path';
import * as applications from '#engine/tenant/link-applications.ts';
import { type LinkRecord, recordHash } from '#engine/facade/protocol.ts';
import type { Conn } from '#engine/store/db.ts';
import { openStore, type Store } from '#engine/store/index.ts';
import type { SchemaProvider } from '#engine/store/create.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import { openTenant } from '#engine/tenant/index.ts';
import {
  captureLinkApplication,
  commitLinkApplication,
  type LinkApplicationIdentity,
  matchLinkApplication,
  readLinkApplication,
} from '#engine/tenant/link-applications.ts';
import {
  pendingTenantProjection,
  recordTenantProjection,
} from '#engine/tenant/hooks.ts';
import { historicalTenantSchema } from '#tests/fixtures/tenant-schema-history.ts';

function seedApplication(
  conn: Pick<Conn, 'execute'>,
  peer: string,
  record: LinkApplicationIdentity,
  result: unknown,
  projectionRevision: number | null,
) {
  return conn.execute(
    'INSERT INTO facade_link_applications VALUES(?,?,?,?,?,?,?,?)',
    [
      peer,
      record.source,
      record.incarnation,
      record.stream,
      record.sequence,
      record.hash,
      JSON.stringify(result),
      projectionRevision,
    ],
  );
}

async function withReceiptStore(
  prefix: string,
  schema: SchemaProvider,
  use: (
    store: Store,
    reopen: (schema: SchemaProvider) => Promise<Store>,
  ) => Promise<void>,
  open = openStore,
): Promise<void> {
  await using cleanup = new AsyncDisposableStack();
  const dir = await Deno.makeTempDir({ prefix });
  cleanup.defer(() => Deno.remove(dir, { recursive: true }));
  const options = {
    // The store's ownership lock is a sibling of its root.
    dir: join(dir, 'store'),
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  let store: Store | undefined;
  async function closeCurrent(): Promise<void> {
    const current = store;
    store = undefined;
    await current?.close();
  }
  async function reopen(schema: SchemaProvider): Promise<Store> {
    await closeCurrent();
    store = await open(options, { schemas: { tenant: schema } });
    return store;
  }
  cleanup.defer(closeCurrent);
  await use(await reopen(schema), reopen);
}

for (const phase of ['open', 'close'] as const) {
  Deno.test(`tenant receipt fixture removes its directory when ${phase} rejects`, async function checkFixtureCleanup() {
    const failure = new Error(`receipt fixture ${phase} failed`);
    let dir: string | undefined;
    const events: string[] = [];
    await using safeguard = new AsyncDisposableStack();
    safeguard.defer(async function removeLeakedDirectory() {
      if (!dir) return;
      try {
        await Deno.remove(dir, { recursive: true });
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    });
    const error = await assertRejects(() =>
      withReceiptStore(
        'receipt-cleanup-',
        tenantSchema,
        function observeUse() {
          events.push('use');
          return Promise.resolve();
        },
        async function openWithFailure(options, config) {
          const root = dirname(options.dir);
          dir = root;
          events.push('open');
          if (phase === 'open') throw failure;
          const store = await openStore(options, config);
          const close = store.close.bind(store);
          store.close = async function closeWithFailure() {
            await close();
            events.push('close');
            await Deno.stat(root);
            throw failure;
          };
          return store;
        },
      )
    );
    assertStrictEquals(error, failure);
    assertEquals(
      events,
      phase === 'open' ? ['open'] : ['open', 'use', 'close'],
    );
    const path = dir;
    assert(path);
    await assertRejects(() => Deno.stat(path), Deno.errors.NotFound);
  });
}

Deno.test('a bound tenant replica stores its exact effect and projection debt together', async function testBoundTenantReplica() {
  await withReceiptStore('bound-replica-', tenantSchema, async (store) => {
    const name = 'logical.test';
    const tenant = await openTenant(store, name, { create: true });
    const db = await store.tenant(name);
    const record = {
      source: 'home',
      incarnation: 'first',
      stream: 'domain',
      sequence: 1,
      hash: 'original',
    };
    await tenant.commitReplicaApplication(
      'home',
      record,
      async function insertFirstUser(tx) {
        await tx.users.insert('alice', 'Alice');
        return { operationId: 'first' };
      },
    );
    const receipt = await readLinkApplication(db, 'home', record);
    assert(receipt);
    const application = matchLinkApplication(db, 'home', record, receipt);
    assert(application.projectionRevision > 0);
    assertEquals(application.result, {
      result: { operationId: 'first' },
      changed: false,
    });
    await tenant.tx((tx) => tx.users.insert('bob', 'Bob'));
    assertEquals(await tenant.tx((tx) => tx.users.exists('alice')), true);
    const replay = await readLinkApplication(db, 'home', record);
    assert(replay);
    assertEquals(matchLinkApplication(db, 'home', record, replay), application);
  });
});

Deno.test('tenant receipt capability requires exact committed owner evidence', async () => {
  const api = applications as Record<string, unknown>;
  assert(
    typeof api.commitLinkApplication === 'function',
    'missing tenant settlement entry point',
  );
  assert(
    typeof api.readLinkApplication === 'function',
    'missing exact tenant receipt lookup',
  );
  assert(
    typeof api.matchLinkApplication === 'function',
    'missing tenant receipt matcher',
  );
  const commit = api
    .commitLinkApplication as typeof applications.commitLinkApplication;
  const read = api
    .readLinkApplication as typeof applications.readLinkApplication;
  const match = api
    .matchLinkApplication as typeof applications.matchLinkApplication;
  await withReceiptStore('settled-receipt-', tenantSchema, async (store) => {
    const db = await store.tenant('logical.test', { create: true });
    const elsewhere = await store.tenant('elsewhere.test', { create: true });
    const record = {
      source: 'home',
      incarnation: 'enrollment',
      stream: 'test',
      sequence: 1,
      hash: 'exact',
    };
    const result = { applied: true };
    const order: string[] = [];
    await assertRejects(
      () =>
        commit(db, 'home', record, async (conn) => {
          order.push('apply');
          await recordTenantProjection(conn);
          return { result };
        }, {
          admit: (conn) => {
            order.push('admit');
            let captured = false;
            conn.admit(() => {
              if (!captured) {
                captured = true;
                return;
              }
              order.push('commit check');
              throw new Error('owner refused native commit');
            });
            return Promise.resolve();
          },
        }),
      Error,
      'owner refused native commit',
    );
    assertEquals(order, ['admit', 'apply', 'commit check']);
    assertEquals(await read(db, 'home', record), null);
    assertEquals(await pendingTenantProjection(db), 0);

    const receipt = await commit(
      db,
      'home',
      record,
      () => Promise.resolve({ result }),
    );
    const exact = await read(db, 'home', record);
    assert(exact);
    for (const evidence of [receipt, exact]) {
      assertEquals(match(db, 'home', record, evidence), {
        result,
        projectionRevision: 0,
      });
      assertThrows(() =>
        match(db, 'home', { ...record, hash: 'changed' }, evidence)
      );
      assertThrows(() => match(db, 'other', record, evidence));
      assertThrows(() => match(elsewhere, 'home', record, evidence));
    }
    assertThrows(() =>
      match(
        db,
        'home',
        record,
        { result, projectionRevision: 0 } as unknown as typeof receipt,
      )
    );
    const observed = match(db, 'home', record, receipt);
    observed.result.applied = false;
    assertEquals(match(db, 'home', record, receipt).result.applied, true);

    const local = { ...record, stream: 'local-capture' };
    const capture = () =>
      db.tx((conn) =>
        captureLinkApplication(
          conn,
          local,
          () => Promise.resolve({ result, retain: false }),
        )
      );
    assertEquals(await capture(), { result, projectionRevision: 0 });
    assertEquals(await read(db, 'local', local), null);
  });
});

Deno.test('tenant link applications: prior schema upgrade, exact immutable receipt, rollback and cold recovery', async () => {
  const body = {
    source: 'home',
    incarnation: 'enrollment',
    stream: 'devices:@alice:logical.test',
    sequence: 1,
    type: 'device-operation',
    version: 1,
    operationId: 'device:one',
    previous: '',
    payload: { public: 'fact' },
  };
  const record: LinkRecord = { ...body, hash: recordHash(body) };
  const result = { operationId: 'one' };
  const old = historicalTenantSchema(32);
  await withReceiptStore('link-applications-', old, async (store, reopen) => {
    await store.tenant('logical.test', { create: true });
    store = await reopen(tenantSchema);
    let db = await store.tenant('logical.test');
    const fresh = await store.tenant('fresh.test', { create: true });
    const sql =
      "SELECT sql FROM sqlite_master WHERE name='facade_link_applications'";
    assertEquals(await db.query(sql), await fresh.query(sql));
    await assertRejects(
      () =>
        db.tx(async (conn) => {
          await seedApplication(conn, 'home', record, result, null);
          throw new Error('owner rollback');
        }),
      Error,
      'owner rollback',
    );
    assertEquals(
      await readLinkApplication(db, 'home', record),
      null,
    );
    const written = await commitLinkApplication(
      db,
      'home',
      record,
      async (conn) => {
        // Exercise the retain path's same-attempt prior row validation.
        await seedApplication(conn, 'home', record, result, 0);
        return { result };
      },
    );
    assertEquals(matchLinkApplication(db, 'home', record, written), {
      result,
      projectionRevision: 0,
    });
    await commitLinkApplication(db, 'home', record, () => {
      throw new Error('must not rerun owner');
    });
    for (
      const other of [
        { ...record, incarnation: 'other' },
        { ...record, source: 'edge' },
        { ...record, stream: 'other' },
        { ...record, sequence: 2 },
      ]
    ) {
      assertEquals(
        await readLinkApplication(db, 'home', other),
        null,
      );
    }
    assertEquals(
      await readLinkApplication(db, 'other', record),
      null,
    );
    await assertRejects(
      () => readLinkApplication(db, 'home', { ...record, hash: 'changed' }),
      Error,
      'changed tenant application record',
    );
    const collision = { ...record, sequence: 2 };
    await assertRejects(
      () =>
        commitLinkApplication(db, 'home', collision, async (conn) => {
          await seedApplication(conn, 'home', collision, result, 0);
          return { result: { operationId: 'changed' } };
        }),
      Error,
      'changed tenant application result',
    );
    store = await reopen(tenantSchema);
    db = await store.tenant('logical.test');
    const recovered = await readLinkApplication(db, 'home', record);
    assert(recovered);
    assertEquals(matchLinkApplication(db, 'home', record, recovered), {
      result,
      projectionRevision: 0,
    });
    assertEquals(
      (await db.query('SELECT * FROM facade_link_applications')).length,
      1,
    );
  });
});

Deno.test('tenant projection obligations: exact zero and semantic cuts survive cold replay, legacy retains older pending recovery', async () => {
  const identity = {
    source: 'home',
    incarnation: 'enrollment',
    stream: 'auth:@alice:logical.test',
    sequence: 1,
    hash: 'exact',
  };
  const upgrade = historicalTenantSchema(40);
  await withReceiptStore('link-projection-', upgrade, async (store, reopen) => {
    let db = await store.tenant('logical.test', { create: true });
    const old = await db.tx(recordTenantProjection);
    await db.execute(
      'INSERT INTO facade_link_applications VALUES(?,?,?,?,?,?,?)',
      [
        'home',
        identity.source,
        identity.incarnation,
        identity.stream,
        identity.sequence,
        identity.hash,
        '{"legacy":true}',
      ],
    );
    store = await reopen(tenantSchema);
    db = await store.tenant('logical.test');
    const fresh = { ...identity, sequence: 2, hash: 'fresh' };
    const semantic = { ...identity, sequence: 3, hash: 'semantic' };
    assertEquals(
      matchLinkApplication(
        db,
        'home',
        fresh,
        await commitLinkApplication(
          db,
          'home',
          fresh,
          () => Promise.resolve({ result: { fresh: true } }),
        ),
      ),
      { result: { fresh: true }, projectionRevision: 0 },
    );
    const changed = matchLinkApplication(
      db,
      'home',
      semantic,
      await commitLinkApplication(db, 'home', semantic, async (conn) => {
        await recordTenantProjection(conn);
        return { result: { semantic: true } };
      }),
    );
    assertEquals(changed.projectionRevision > old, true);
    const later = await db.tx(recordTenantProjection);
    const local = {
      ...identity,
      stream: 'to-device-capture:legacy',
      sequence: 0,
      hash: 'capture',
    };
    assertEquals(
      (await db.tx((conn) =>
        captureLinkApplication(
          conn,
          local,
          () => Promise.resolve({ result: {} }),
        )
      )).projectionRevision,
      old,
      'legacy capture retains the upgrade cut, not later work',
    );
    store = await reopen(tenantSchema);
    db = await store.tenant('logical.test');
    for (
      const [record, expected] of [[fresh, 0], [
        semantic,
        changed.projectionRevision,
      ]] as const
    ) {
      const recovered = await commitLinkApplication(db, 'home', record, () => {
        throw new Error('must not rerun owner');
      });
      assertEquals(
        matchLinkApplication(db, 'home', record, recovered).projectionRevision,
        expected,
      );
    }
    const legacy = await readLinkApplication(db, 'home', identity);
    assert(legacy);
    assertEquals(
      matchLinkApplication(db, 'home', identity, legacy).projectionRevision,
      later,
    );
    assertEquals(await pendingTenantProjection(db), later);
    const collision = { ...fresh, sequence: 4 };
    await assertRejects(
      () =>
        commitLinkApplication(db, 'home', collision, async (conn) => {
          await seedApplication(conn, 'home', collision, { fresh: true }, null);
          return { result: { fresh: true }, projectionRevision: 0 };
        }),
      Error,
      'changed tenant application result',
    );
  });
});
