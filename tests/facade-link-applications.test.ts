import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import * as applications from '#engine/tenant/link-applications.ts';
import { type LinkRecord, recordHash } from '#engine/facade/protocol.ts';
import type { Conn } from '#engine/store/db.ts';
import { openStore } from '#engine/store/index.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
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
  const dir = await Deno.makeTempDir({ prefix: 'settled-receipt-' });
  const store = await openStore({
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  }, { schemas: { tenant: tenantSchema } });
  try {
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
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('tenant link applications: prior schema upgrade, exact immutable receipt, rollback and cold recovery', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'link-applications-' });
  const options = {
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  let store = await openStore(options, {
    schemas: { tenant: historicalTenantSchema(32) },
  });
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
  try {
    await store.tenant('logical.test', { create: true });
    await store.close();
    store = await openStore(options, { schemas: { tenant: tenantSchema } });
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
    await store.close();
    store = await openStore(options, { schemas: { tenant: tenantSchema } });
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
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('tenant projection obligations: exact zero and semantic cuts survive cold replay, legacy retains older pending recovery', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'link-projection-' });
  const options = {
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  let store = await openStore(options, {
    schemas: { tenant: historicalTenantSchema(40) },
  });
  const identity = {
    source: 'home',
    incarnation: 'enrollment',
    stream: 'auth:@alice:logical.test',
    sequence: 1,
    hash: 'exact',
  };
  try {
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
    await store.close();
    store = await openStore(options, { schemas: { tenant: tenantSchema } });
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
    await store.close();
    store = await openStore(options, { schemas: { tenant: tenantSchema } });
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
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
