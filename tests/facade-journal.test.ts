import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import {
  appendRecord,
  fenceRestoredFallbackReceipts,
  Journal,
  readOutgoingRecords,
  receivedFence,
  retainedSignedRecord,
  wasAppended,
} from '#engine/facade/journal.ts';
import { canonicalJson } from '#engine/canonical.ts';
import {
  EMPTY_CUT,
  LinkError,
  type LinkRecord,
  negotiate,
  recordHash,
  recordOf,
} from '#engine/facade/protocol.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import { commitLinkApplication } from '#engine/tenant/link-applications.ts';
import type { Conn } from '#engine/store/db.ts';
import { inspectSnapshot } from '#engine/store/inspect.ts';
import { openStore, type Store } from '#engine/store/index.ts';
import { Turso } from '#engine/store/ffi.ts';
import { historicalServerSchema } from './fixtures/server-schema-history.ts';

const capabilities = [{ type: 'control', version: 1 }];
const stream = { source: 'home', incarnation: 'home-1', stream: 'control' };
const cut = (record: LinkRecord) => ({
  sequence: record.sequence,
  hash: record.hash,
});
const limits = { maxBytes: 10000, maxItems: 100 };
const cfg = (dir: string) => ({
  dir,
  library: './.native/libturso_ffi.so',
  checkpointlogbytes: 65536,
  maxopenfiles: 8,
  idleseconds: 300,
});
async function fixture(fn: (store: Store, journal: Journal) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: 'facade-journal-' });
  const store = await openStore(cfg(dir), {
    schemas: { server: serverSchema, tenant: tenantSchema },
  });
  try {
    await fn(store, new Journal(await store.server(), capabilities));
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
}
function input(operationId: string, payload: unknown = { roster: [] }) {
  return { ...stream, type: 'control', version: 1, operationId, payload };
}
function rewrite(record: LinkRecord, patch: Partial<LinkRecord>) {
  const { hash: _hash, ...body } = { ...record, ...patch };
  return { ...body, hash: recordHash(body) };
}

Deno.test('bulk outgoing lookup reuses only exact signed records from the selected cut', async () => {
  await fixture(async (store, journal) => {
    const body = { roster: [] };
    const entry = input('first', { body, signature: 'signed' });
    const first = await journal.append('edge', entry);
    const other = await journal.append('edge', {
      ...input('other-stream'),
      stream: 'other',
    });
    await journal.append('edge', input('unrequested'));
    await journal.append('another-peer', input('different-peer'));
    await journal.append('edge', {
      ...input('different-source'),
      source: 'previous-home',
    });
    await journal.append('edge', {
      ...input('different-incarnation'),
      incarnation: 'previous-store',
    });
    await journal.receive('edge', [rewrite(first, { operationId: 'inbound' })]);
    const server = await store.server();
    const retained = await server.tx((conn) =>
      readOutgoingRecords(
        conn,
        'edge',
        stream.source,
        stream.incarnation,
        ['control', 'other'],
        [
          'first',
          'other-stream',
          'different-peer',
          'different-source',
          'different-incarnation',
          'inbound',
        ],
      )
    );
    assertEquals(
      retained,
      new Map([['first', first], ['other-stream', other]]),
    );
    const held = retainedSignedRecord(retained, entry, canonicalJson(body));
    assertEquals(held, first);
    assert(held && !wasAppended(held));
    assertThrows(
      () =>
        retainedSignedRecord(retained, entry, canonicalJson({ changed: 1 })),
      LinkError,
      'operation identity reused with changed content',
    );
  });
});

Deno.test('acknowledgedAll preserves request order and exact stream identity', async function testAcknowledgedAll() {
  await fixture(async (_store, journal) => {
    const first = await journal.append('edge', input('first'));
    const second = await journal.append('edge', input('second'));
    await journal.ack('edge', stream, cut(second), cut(first), [{
      ...cut(first),
      result: null,
    }]);
    const other = { ...stream, incarnation: 'another-store' };
    assertEquals(await journal.acknowledgedAll('edge', [other, stream]), [
      { ...other, received: EMPTY_CUT, applied: EMPTY_CUT },
      { ...stream, received: cut(second), applied: cut(first) },
    ]);
    assertEquals(await journal.acknowledgedAll('other', [stream]), [
      { ...stream, received: EMPTY_CUT, applied: EMPTY_CUT },
    ]);
    assertEquals(await journal.acknowledgedAll('edge', []), []);
  });
});

Deno.test('journal applies and publishes only the next exact record at its owning server', async function testApplyServerRecord() {
  await fixture(async function checkExactApplication(store, journal) {
    const server = await store.server();
    const tenant = await store.tenant('logical.test', { create: true });
    const first = await journal.append('edge', input('one'));
    const second = await journal.append('edge', input('two'));
    await journal.receive('home', [first, second]);
    const news: number[] = [];
    function effect() {
      return Promise.resolve({
        result: { accepted: true },
        publish: function publishResult() {
          news.push(first.sequence);
        },
      });
    }
    async function checkSettledCut(conn: Conn, current: LinkRecord) {
      assertEquals(current.hash, first.hash);
      const [head] = await conn.query(
        "SELECT applied,applied_hash FROM facade_streams WHERE peer='home' AND direction='in' AND stream='control'",
      );
      assertEquals(Number(head.applied), first.sequence);
      assertEquals(head.applied_hash, first.hash);
      assertEquals(news, []);
    }
    await assertRejects(
      () => journal.applyServerRecord(tenant, 'home', first, effect),
      LinkError,
      'owner differs',
    );
    await assertRejects(
      () => journal.applyServerRecord(server, 'home', second, effect),
      LinkError,
      'server application raced',
    );
    await assertRejects(
      () =>
        journal.applyServerRecord(
          server,
          'home',
          first,
          effect,
          'server',
          async function rejectProjection(conn, current) {
            await checkSettledCut(conn, current);
            throw new Error('settled projection failed');
          },
        ),
      Error,
      'settled projection failed',
    );
    assertEquals(
      (await journal.heads('home', 'in', stream)).applied,
      EMPTY_CUT,
    );
    assertEquals(news, []);
    assertEquals(await journal.result('home', 'in', stream, first), null);
    assertEquals(
      await journal.applyServerRecord(
        server,
        'home',
        first,
        effect,
        'server',
        checkSettledCut,
      ),
      true,
    );
    assertEquals(
      await journal.applyServerRecord(server, 'home', first, effect),
      false,
    );
    assertEquals(
      (await journal.heads('home', 'in', stream)).applied,
      cut(first),
    );
    assertEquals(news, [first.sequence]);
  });
});

Deno.test('journal point reads seek the full record or operation identity', async () => {
  await fixture(async (store, journal) => {
    const large = { message: 'x'.repeat(20_000) };
    const db = await store.server();
    const records = await db.tx(async (conn) => {
      const records: LinkRecord[] = [];
      for (let i = 0; i < 128; i++) {
        records.push(
          await appendRecord(conn, 'edge', input('wide-' + i, large)),
        );
      }
      return records;
    });
    await journal.receive('home', records);
    await journal.complete('home', stream, cut(records[0]), { retained: true });
    const plans: string[][] = [];
    const query = Turso.prototype.query;
    Turso.prototype.query = async function (...args) {
      if (
        args[1].includes('FROM facade_records') &&
        args[1].includes('record_json')
      ) {
        plans.push(
          (await query.call(
            this,
            args[0],
            'EXPLAIN QUERY PLAN ' + args[1],
            args[2],
          ))
            .map((row) => String(row.detail)),
        );
      }
      return await query.apply(this, args);
    };
    try {
      assertEquals(
        await journal.result('home', 'in', stream, cut(records[0])),
        {
          result: { retained: true },
        },
      );
      assertEquals(await journal.next('home', stream), records[1]);
      assertEquals(
        await journal.append('edge', input('wide-127', large)),
        records[127],
      );
    } finally {
      Turso.prototype.query = query;
    }
    assertEquals(plans.length, 3);
    for (
      const [i, terms] of [
        ['peer', 'direction', 'source', 'incarnation', 'stream', 'sequence'],
        ['peer', 'direction', 'source', 'incarnation', 'stream', 'sequence'],
        ['peer', 'direction', 'source', 'incarnation', 'operation_id'],
      ].entries()
    ) {
      assert(
        plans[i].some((line) =>
          line.startsWith('SEARCH ') &&
          terms.every((term) => line.includes(`${term}=?`))
        ),
        plans[i].join('\n'),
      );
    }
  });
});

Deno.test('journal v69 upgrade and backup preserve payload bytes and results', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'facade-journal-upgrade-' });
  const config = cfg(`${dir}/store`);
  const schemas = { server: serverSchema };
  const archive = `${dir}/archive`;
  const expected = [
    { id: 11, record_json: '{ "text": "é" }\n', result_json: null },
    {
      id: 17,
      record_json: JSON.stringify('x'.repeat(24_000)),
      result_json: ' { "yes": true } ',
    },
  ];
  try {
    const legacy = await openStore(config, {
      schemas: { server: historicalServerSchema(69) },
    });
    try {
      const db = await legacy.server();
      for (const row of expected) {
        await db.execute(
          `INSERT INTO facade_records(rowid,peer,direction,source,incarnation,stream,sequence,operation_id,hash,record_json,bytes,result_json)
           VALUES(?,'peer','in','home','era','control',?,?,?, ?,?,?)`,
          [
            row.id,
            row.id,
            `op-${row.id}`,
            `hash-${row.id}`,
            row.record_json,
            new TextEncoder().encode(row.record_json).length,
            row.result_json,
          ],
        );
      }
    } finally {
      await legacy.close();
    }
    const store = await openStore(config, { schemas });
    try {
      const sql =
        'SELECT id,record_json,result_json FROM facade_records JOIN facade_record_payloads USING(id) ORDER BY id';
      const db = await store.server();
      assertEquals(await db.query(sql), expected);
      assertEquals(
        await db.query('SELECT sequence FROM facade_records ORDER BY id'),
        [{ sequence: 11 }, { sequence: 17 }],
      );
      const cut = await store.snapshot(archive);
      await inspectSnapshot(
        config,
        archive,
        cut.files,
        dir,
        schemas,
        async (snapshot) => {
          const file = snapshot.files.find((file) => file.kind === 'server');
          assert(file);
          assertEquals(
            await snapshot.read(file, (conn) => conn.query(sql)),
            expected,
          );
        },
      );
    } finally {
      await store.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('journal restore distinguishes archived fallback receipts from a new home suffix', async () => {
  await fixture(async (store, journal) => {
    const fallback = { ...stream, stream: 'device-fallback:@alice:home.test' };
    const archived = await journal.append('edge', {
      ...input('old'),
      ...fallback,
    });
    const fresh = await journal.append('edge', {
      ...input('new'),
      ...fallback,
    });
    await journal.receive('home', [archived]);
    assertEquals(
      await journal.isArchivedFallbackReceipt('home', archived),
      false,
    );
    await (await store.server()).tx(fenceRestoredFallbackReceipts);
    assertEquals(
      await journal.isArchivedFallbackReceipt('home', archived),
      true,
    );
    assertEquals(
      (await journal.heads('home', 'in', fallback)).applied,
      EMPTY_CUT,
    );
    await journal.receive('home', [archived, fresh]);
    assertEquals(
      await journal.isArchivedFallbackReceipt('home', archived),
      true,
    );
    assertEquals(await journal.isArchivedFallbackReceipt('home', fresh), false);
    assertEquals(
      (await journal.heads('home', 'in', fallback)).received,
      cut(fresh),
    );
  });
});

Deno.test('journal repeated terminal ACK validates retained truth without rewriting it', async () => {
  await fixture(async (_store, journal) => {
    const records = [];
    for (let i = 0; i < 32; i++) {
      records.push(await journal.append('edge', input('ack-' + i)));
    }
    const last = cut(records.at(-1)!);
    const results = records.map((record) => ({
      ...cut(record),
      result: { accepted: true },
    }));
    await journal.ack('edge', stream, last, last, results);
    const execute = Turso.prototype.execute;
    const writes: Record<string, number> = {};
    Turso.prototype.execute = async function (...args) {
      const changed = await execute.apply(this, args);
      const table = /^(?:INSERT INTO|UPDATE) (\w+)/.exec(args[1])?.[1];
      if (table) writes[table] = (writes[table] ?? 0) + changed;
      return changed;
    };
    const start = performance.now();
    try {
      assertEquals(await journal.ack('edge', stream, last, last, results), {
        received: last,
        applied: last,
      });
    } finally {
      Turso.prototype.execute = execute;
    }
    console.log(
      JSON.stringify({
        owner: 'terminal ACK replay',
        records: records.length,
        writes,
        elapsed_ms: performance.now() - start,
      }),
    );
    await assertRejects(
      () =>
        journal.ack('edge', stream, last, last, [{
          ...results[0],
          result: { accepted: false },
        }]),
      LinkError,
      'changed remote terminal result',
    );
    assertEquals(await journal.acknowledged('edge', stream), {
      received: last,
      applied: last,
    });
    const next = await journal.append('edge', input('ack-next'));
    await journal.ack('edge', stream, cut(next), cut(next), [{
      ...cut(next),
      result: null,
    }]);
    assertEquals(await journal.result('edge', 'out', stream, cut(next)), {
      result: null,
    });
    assertEquals(writes.facade_records ?? 0, 0);
    assertEquals(writes.facade_export_acks, 0);
  });
});

Deno.test('journal prefix application remains finite, atomic and individually acknowledged', async () => {
  await fixture(async (_store, journal) => {
    const records = [
      await journal.append('edge', input('first')),
      await journal.append('edge', input('second')),
    ];
    await journal.receive('home', records);
    const pending = await journal.pending('home', stream);
    assertEquals(pending, records);
    const later = await journal.append('edge', input('later'));
    await journal.receive('home', [later]);
    await assertRejects(
      () =>
        journal.apply('home', stream, (_conn, record) => {
          if (record.sequence === records[1].sequence) {
            throw new Error('prefix rollback');
          }
          return Promise.resolve({ sequence: record.sequence });
        }, cut(records[1])),
      Error,
      'prefix rollback',
    );
    assertEquals(
      (await journal.heads('home', 'in', stream)).applied,
      EMPTY_CUT,
    );
    for (const record of records) {
      assertEquals(
        await journal.result('home', 'in', stream, cut(record)),
        null,
      );
    }
    await journal.apply(
      'home',
      stream,
      (_conn, record) => Promise.resolve({ sequence: record.sequence }),
      cut(pending.at(-1)!),
    );
    assertEquals(
      (await journal.heads('home', 'in', stream)).applied,
      cut(records[1]),
    );
    assertEquals(await journal.pending('home', stream), [later]);
    const ack = await journal.acknowledgement(
      'home',
      stream,
      EMPTY_CUT,
      limits,
    );
    assertEquals(ack.results.length, 2);
    await journal.ack('edge', stream, ack.received, ack.applied, ack.results);
    assertEquals(
      (await journal.acknowledged('edge', stream)).applied,
      cut(records[1]),
    );
  });
});

Deno.test('link negotiation refuses skew and identity before record mutation', () => {
  const hello = {
    protocol: { major: 1, minor: 9 },
    server: 'logical.test',
    required: capabilities,
  };
  assertEquals(negotiate(hello, 'logical.test', capabilities).protocol, {
    major: 1,
    minor: 0,
  });
  assertEquals(
    assertThrows(() =>
      negotiate(
        { ...hello, protocol: { major: 2, minor: 0 } },
        'logical.test',
        capabilities,
      ), LinkError).code,
    'LINK_VERSION_MISMATCH',
  );
  assertEquals(
    assertThrows(() =>
      negotiate(
        { ...hello, required: [{ type: 'sql', version: 1 }] },
        'logical.test',
        capabilities,
      ), LinkError).code,
    'LINK_CAPABILITY_MISMATCH',
  );
  assertEquals(
    assertThrows(() => negotiate(hello, 'other.test', capabilities), LinkError)
      .status,
    403,
  );
});

Deno.test('journal append is durable/idempotent and refuses changed operation identity', async () => {
  await fixture(async (_store, journal) => {
    const one = await journal.append('edge', input('one'));
    assertEquals(one.sequence, 1);
    assertEquals(one.previous, '');
    assertEquals(await journal.append('edge', input('one')), one);
    await assertRejects(
      () => journal.append('edge', input('one', { roster: ['changed'] })),
      LinkError,
    );
    const two = await journal.append('edge', input('two'));
    assertEquals(two.sequence, 2);
    assertEquals(two.previous, one.hash);
    assertEquals(recordOf(two), two);
    assertThrows(
      () => recordOf({ ...two, payload: { changed: true } }),
      LinkError,
    );
    assertEquals(
      (await journal.page('edge', 'out', stream, 0, limits)).records,
      [one, two],
    );
  });
});

Deno.test('journal receipt is not application; holes and changed replay roll back the whole page', async () => {
  await fixture(async (_store, journal) => {
    const one = await journal.append('edge', input('one'));
    const two = await journal.append('edge', input('two'));
    await assertRejects(
      () => journal.receive('home', [one, rewrite(two, { sequence: 3 })]),
      LinkError,
    );
    assertEquals(
      (await journal.heads('home', 'in', stream)).received,
      EMPTY_CUT,
    );
    const received = await journal.receive('home', [one, two]);
    assertEquals(received?.received, cut(two));
    assertEquals(received?.applied, EMPTY_CUT);
    assertEquals(await journal.receive('home', [one, two]), received);
    await assertRejects(
      () =>
        journal.receive('home', [rewrite(one, { payload: { changed: true } })]),
      LinkError,
    );
    assertEquals(await journal.next('home', stream), one);
    await assertRejects(
      () => journal.complete('home', stream, cut(two), {}),
      LinkError,
    );
    assertEquals(
      (await journal.complete('home', stream, cut(one), { accepted: true }))
        .applied,
      cut(one),
    );
    assertEquals(
      (await journal.complete('home', stream, cut(one), { accepted: true }))
        .applied,
      cut(one),
    );
    await assertRejects(
      () => journal.complete('home', stream, cut(one), { accepted: false }),
      LinkError,
    );
    assertEquals(await journal.next('home', stream), two);
  });
});

Deno.test('journal tenant stage rejects another owner or hash and applies only after projection', async () => {
  await fixture(async (store, journal) => {
    const one = await journal.append('edge', input('first'));
    const two = await journal.append('edge', input('second'));
    assertEquals(await journal.nextTenantStage('home', stream), null);
    await journal.receive('home', [one, two]);
    const stage = await journal.nextTenantStage('home', stream);
    assert(stage);
    const tenant = await store.tenant('logical.test', { create: true });
    const other = await store.tenant('different.test', { create: true });
    const project = (
      application: { result: unknown; projectionRevision: number },
    ) => {
      assertEquals(application.projectionRevision, 7);
      return Promise.resolve(application.result);
    };
    const effect = () =>
      Promise.resolve({ result: { saved: true }, projectionRevision: 7 });
    const receipt = await commitLinkApplication(tenant, 'home', one, effect);
    const otherHash = await commitLinkApplication(other, 'home', {
      ...one,
      hash: 'f'.repeat(64),
    }, effect);
    await assertRejects(
      () => journal.finishTenantStage(stage, other, receipt, project),
      LinkError,
    );
    await assertRejects(
      () => journal.finishTenantStage(stage, other, otherHash, project),
      LinkError,
    );
    await assertRejects(
      () =>
        journal.finishTenantStage(
          stage,
          tenant,
          receipt,
          function interrupted() {
            return Promise.reject(new Error('projection interrupted'));
          },
        ),
      Error,
      'projection interrupted',
    );
    assertEquals(
      (await journal.heads('home', 'in', stream)).applied,
      EMPTY_CUT,
    );
    assertEquals(
      await journal.finishTenantStage(stage, tenant, receipt, project),
      true,
    );
    assertEquals((await journal.heads('home', 'in', stream)).applied, cut(one));
    const next = await journal.nextTenantStage('home', stream);
    assert(next);
    assertEquals(next.record, two);
    await assertRejects(
      () => journal.finishTenantStage(next, tenant, receipt, project),
      LinkError,
    );
  });
});

Deno.test('journal receive fences retained and pending cross-file cuts by exact stream through commit and rollback', async () => {
  await fixture(async (store, journal) => {
    const db = await store.server();
    const one = await journal.append('edge', input('one'));
    const other = { ...stream, stream: 'domain:@bob:logical.test' };
    for (const fail of [false, true]) {
      const held = Promise.withResolvers<void>();
      const before = receivedFence(db);
      const receiver = new Journal({
        ...db,
        tx: async (fn, options) => {
          await held.promise;
          if (fail) throw new Error('receive rollback');
          return await db.tx(fn, options);
        },
      }, capabilities);
      const receiving = receiver.receive('home', [one]);
      const during = receivedFence(db);
      for (const check of [before, during]) {
        assertEquals(check('home', stream), false);
        assertEquals(check('home', other), true);
        assertEquals(check('another-peer', stream), true);
        assertEquals(
          check('home', { ...stream, incarnation: 'another' }),
          true,
        );
      }
      held.resolve();
      if (fail) await assertRejects(() => receiving, Error, 'receive rollback');
      else await receiving;
      for (const check of [before, during]) {
        assertEquals(check('home', stream), false);
      }
      assertEquals(receivedFence(db)('home', stream), true);
    }
  });
});

Deno.test('server domain application and result/cut commit atomically; another stream progresses', async () => {
  await fixture(async (store, journal) => {
    const one = await journal.append('edge', input('one'));
    const otherStream = { ...stream, stream: 'room:other' };
    const other = await journal.append('edge', {
      ...input('other'),
      ...otherStream,
    });
    await journal.receive('home', [one]);
    await journal.receive('home', [other]);
    const failure = new Error('domain failed');
    await assertRejects(
      () =>
        journal.apply('home', stream, async (conn) => {
          await conn.execute('INSERT INTO counters(name,value) VALUES(?,?)', [
            'facade-applied',
            1,
          ]);
          throw failure;
        }),
      Error,
      'domain failed',
    );
    assertEquals(
      await (await store.server()).query(
        'SELECT value FROM counters WHERE name=?',
        ['facade-applied'],
      ),
      [],
    );
    assertEquals(
      (await journal.heads('home', 'in', stream)).applied,
      EMPTY_CUT,
    );
    assertEquals(
      await journal.apply(
        'home',
        otherStream,
        () => Promise.resolve({ terminal: true }),
      ),
      true,
    );
    assertEquals(
      (await journal.heads('home', 'in', otherStream)).applied,
      cut(other),
    );
    assertEquals(
      await journal.apply('home', stream, async (conn) => {
        await conn.execute('INSERT INTO counters(name,value) VALUES(?,?)', [
          'facade-applied',
          1,
        ]);
        return { terminal: true };
      }),
      true,
    );
    assertEquals(
      await journal.apply('home', stream, () => {
        throw new Error('must not reapply');
      }),
      false,
    );
    assertEquals(
      await (await store.server()).query(
        'SELECT value FROM counters WHERE name=?',
        ['facade-applied'],
      ),
      [{ value: 1 }],
    );
  });
});

Deno.test('journal ACK names exact received/applied digests and never deletes unprotected bytes', async () => {
  await fixture(async (_store, journal) => {
    const one = await journal.append('edge', input('one'));
    const two = await journal.append('edge', input('two'));
    await assertRejects(
      () => journal.ack('edge', stream, cut(one), cut(two)),
      LinkError,
    );
    await assertRejects(
      () =>
        journal.ack('edge', stream, { sequence: 2, hash: one.hash }, EMPTY_CUT),
      LinkError,
    );
    const result = { ...cut(one), result: { done: true } };
    assertEquals(
      await journal.ack('edge', stream, cut(two), cut(one), [result]),
      {
        received: cut(two),
        applied: cut(one),
      },
    );
    assertEquals(await journal.ack('edge', stream, cut(two), cut(one)), {
      received: cut(two),
      applied: cut(one),
    });
    await assertRejects(
      () => journal.ack('edge', stream, cut(one), cut(one)),
      LinkError,
    );
    await journal.ack('edge', stream, cut(two), cut(two), [{
      ...cut(two),
      result: { done: true },
    }]);
    assertEquals(
      (await journal.page('edge', 'out', stream, 0, limits)).records,
      [one, two],
    );
    await assertRejects(
      () => journal.page('edge', 'out', stream, 3, limits),
      LinkError,
    );
  });
});

Deno.test('page byte target preserves an oversized singleton and its exact tail', async () => {
  await fixture(async (_store, journal) => {
    const one = await journal.append(
      'edge',
      input('one', { large: 'x'.repeat(3000) }),
    );
    const two = await journal.append('edge', input('two'));
    const first = await journal.page('edge', 'out', stream, 0, {
      maxBytes: 100,
      maxItems: 100,
    });
    assertEquals(first.records, [one]);
    assertEquals(first.head, cut(two));
    assertEquals(
      (await journal.page('edge', 'out', stream, 1, limits)).records,
      [two],
    );
  });
});

Deno.test('unknown capabilities, duplicate operations and mixed streams do not mutate received cuts', async () => {
  await fixture(async (_store, journal) => {
    const one = await journal.append('edge', input('one'));
    const two = await journal.append('edge', input('two'));
    const unsupported = rewrite(one, { type: 'sql' });
    await assertRejects(
      () => journal.receive('home', [unsupported]),
      LinkError,
      'unsupported record type',
    );
    await assertRejects(
      () =>
        journal.receive('home', [
          one,
          rewrite(two, { operationId: one.operationId }),
        ]),
      LinkError,
    );
    await assertRejects(
      () => journal.receive('home', [one, rewrite(two, { stream: 'other' })]),
      LinkError,
    );
    assertEquals(await journal.streams('home', 'in'), []);
  });
});

Deno.test('reopen preserves received/unapplied tail, completed results and export ACKs', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'facade-reopen-' });
  let store = await openStore(cfg(dir), { schemas: { server: serverSchema } });
  try {
    let journal = new Journal(await store.server(), capabilities);
    const one = await journal.append('edge', input('one'));
    const two = await journal.append('edge', input('two'));
    await journal.receive('home', [one, two]);
    await journal.complete('home', stream, cut(one), { done: true });
    await journal.ack('edge', stream, cut(two), cut(one), [{
      ...cut(one),
      result: { done: true },
    }]);
    await store.close();
    store = await openStore(cfg(dir), { schemas: { server: serverSchema } });
    journal = new Journal(await store.server(), capabilities);
    assertEquals(await journal.heads('home', 'in', stream), {
      ...stream,
      received: cut(two),
      applied: cut(one),
    });
    assertEquals(await journal.next('home', stream), two);
    assertEquals(
      (await journal.complete('home', stream, cut(one), { done: true }))
        .applied,
      cut(one),
    );
    await assertRejects(
      () => journal.ack('edge', stream, cut(one), EMPTY_CUT),
      LinkError,
    );
    assertEquals(
      (await journal.page('edge', 'out', stream, 0, limits)).records,
      [one, two],
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('v24 migration adds journal without changing existing room/transaction truth', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'facade-migration-' });
  let store = await openStore(cfg(dir), {
    schemas: { server: historicalServerSchema(24) },
  });
  try {
    const server = await store.server();
    await server.tx(async (conn) => {
      await conn.execute(
        'INSERT INTO federation_txns(origin,txn_id,received_ms,response) VALUES(?,?,?,?)',
        ['remote.test', 'retained', 1, '{"pdus":{}}'],
      );
    }, { mode: 'deferred' });
    await store.close();
    store = await openStore(cfg(dir), { schemas: { server: serverSchema } });
    assertEquals(
      await (await store.server()).query(
        'SELECT txn_id,response FROM federation_txns',
      ),
      [{ txn_id: 'retained', response: '{"pdus":{}}' }],
    );
    const journal = new Journal(await store.server(), capabilities);
    assertEquals(
      (await journal.append('edge', input('after-migration'))).sequence,
      1,
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
