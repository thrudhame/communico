import { assertEquals, assertRejects } from '@std/assert';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { startAccountExports } from '#engine/facade/accounts.ts';
import { type Hello, JournalClient } from '#engine/facade/client.ts';
import {
  EMPTY_CUT,
  LINK_CAPABILITIES,
  LINK_VERSION,
  LinkError,
  type LinkRecord,
  type Stream,
} from '#engine/facade/protocol.ts';
import type { LinkClient } from '#engine/facade/transport.ts';
import {
  coalesceHello,
  startHomeLinkWorker,
  startInboxWorker,
} from '#engine/facade/worker.ts';
import type { Journal } from '#engine/facade/journal.ts';
import type { Store } from '#engine/store/index.ts';
import type { Tenant } from '#engine/tenant/index.ts';

function capturePeriodicTimeouts(expectedDelayMs: number) {
  const set = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  const pending = new Map<unknown, () => void>();

  globalThis.setTimeout = Object.assign(
    function captureTimeout(
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) {
      if (delay !== expectedDelayMs) return set(callback, delay, ...args);
      function tick() {
        pending.delete(handle);
        clear(handle);
        Reflect.apply(callback, undefined, args);
      }
      const handle = set(tick, 3_600_000);
      pending.set(handle, tick);
      return handle;
    },
    { __promisify__: set.__promisify__ },
  ) as typeof setTimeout;
  globalThis.clearTimeout = function clearCapturedTimeout(handle) {
    if (handle !== undefined) pending.delete(handle);
    clear(handle);
  };

  return {
    pending,
    restore() {
      globalThis.setTimeout = set;
      globalThis.clearTimeout = clear;
      for (const handle of pending.keys()) {
        clear(handle as ReturnType<typeof setTimeout>);
      }
      pending.clear();
    },
  };
}

Deno.test('link wake: idle export ticks add no hellos or stream passes', async function testIdleTimerCounts() {
  const capture = capturePeriodicTimeouts(5000);
  const peer = {
    server: 'logical.test',
    node: 'edge',
    incarnation: 'store',
    pairing: 'pair',
    revision: 1,
  };
  const cuts = { received: EMPTY_CUT, applied: EMPTY_CUT };
  const heads = ['accounts', 'directory'].map((stream) => ({
    source: 'home',
    incarnation: peer.pairing,
    stream,
    ...cuts,
  }));
  const failures: unknown[] = [];
  const passes: string[] = [];
  let hellos = 0, emits = 0;
  let link: ReturnType<typeof startHomeLinkWorker> | undefined;
  let exporter: ReturnType<typeof startAccountExports> | undefined;
  try {
    link = startHomeLinkWorker({
      client: {
        peer,
        hello: function countHello() {
          hellos++;
          return Promise.resolve({
            revision: 1,
            scopes: [],
            outgoing: [],
            incoming: heads,
            exportAcks: [],
          });
        },
        push: function countPass(stream) {
          passes.push(stream.stream);
          return Promise.resolve({ ...cuts, results: [] });
        },
        pull: () => Promise.reject(new Error('unexpected pull')),
        ack: () => Promise.reject(new Error('unexpected ACK')),
        notices: function noNotices() {
          throw new Error('unexpected notice subscription');
        },
      },
      journal: {
        streams: (_peer: string, direction: string) =>
          Promise.resolve(direction === 'out' ? heads : []),
        acknowledged: () => Promise.resolve(cuts),
        page: () => Promise.resolve({ records: [], head: EMPTY_CUT }),
        ack: () => Promise.resolve(cuts),
      } as unknown as Journal,
      limits: { maxItems: 1, maxBytes: 1000 },
      notify: 'poll',
      pollseconds: 5,
      reconnectmaxseconds: 10,
      apply: () => Promise.resolve(false),
      failed: (error) => failures.push(error),
    });
    await nextTurn();
    assertEquals(hellos, 2);
    assertEquals(passes, ['accounts', 'directory']);
    exporter = startAccountExports({
      store: {} as Store,
      tenant: { serverName: peer.server } as Tenant,
      pollseconds: 5,
      users: () => Promise.resolve(['alice']),
      emit: function countEmptyScan() {
        emits++;
        return Promise.resolve([]);
      },
      changed: () => link!.wake(),
      failed: (error) => failures.push(error),
    });
    await nextTurn();
    assertEquals(capture.pending.size, 2);
    for (let period = 1; period <= 3; period++) {
      const ticks = [...capture.pending.values()];
      assertEquals(ticks.length, 2);
      for (const tick of ticks) {
        tick();
        await nextTurn();
      }
      assertEquals(capture.pending.size, 2);
      assertEquals(emits, 1 + period);
      assertEquals(hellos, 2 * (1 + period));
      assertEquals(passes.length, 2 * (1 + period));
    }
    assertEquals(failures, []);
  } finally {
    try {
      await exporter?.close();
      await link?.close();
      assertEquals(capture.pending.size, 0);
    } finally {
      capture.restore();
    }
  }
});

Deno.test('link wake: an advancing ACK drains the next page without restarting unrelated streams', async function testAckPageCounts() {
  const peer = {
    server: 'logical.test',
    node: 'edge',
    incarnation: 'store',
    pairing: 'pair',
    revision: 1,
  };
  const stream = {
    source: 'home',
    incarnation: peer.pairing,
    stream: 'egress',
  };
  const other = { ...stream, stream: 'other' };
  const one = { sequence: 1, hash: '1'.repeat(64) };
  const two = { sequence: 2, hash: '2'.repeat(64) };
  const records = [one, two].map((cut): LinkRecord => ({
    ...stream,
    ...cut,
    previous: cut === one ? EMPTY_CUT.hash : one.hash,
    operationId: String(cut.sequence),
    type: 'control',
    version: 1,
    payload: null,
  }));
  const cuts = { received: EMPTY_CUT, applied: EMPTY_CUT };
  let held = cuts;
  let otherPasses = 0;
  const order: string[] = [];
  const failures: unknown[] = [];
  const link = startHomeLinkWorker({
    client: {
      peer,
      hello: () =>
        Promise.resolve({
          revision: 1,
          scopes: [],
          outgoing: [],
          incoming: [],
          exportAcks: [],
        }),
      push: function ackPage(source, raw, after) {
        if (source.stream === other.stream) {
          otherPasses++;
          return Promise.resolve({ ...cuts, results: [] });
        }
        const [record] = raw as readonly LinkRecord[];
        order.push(
          `page:${record?.sequence ?? 'empty'} after:${after.sequence}`,
        );
        const next = record
          ? { sequence: record.sequence, hash: record.hash }
          : after;
        return Promise.resolve({ received: next, applied: next, results: [] });
      },
      pull: () => Promise.reject(new Error('unexpected pull')),
      ack: () => Promise.reject(new Error('unexpected ACK')),
      notices: function noNotices() {
        throw new Error('unexpected notice subscription');
      },
      activity: () => Promise.resolve(),
    },
    journal: {
      streams: (_peer: string, direction: string) =>
        Promise.resolve(
          direction === 'out'
            ? [{ ...stream, ...cuts }, { ...other, ...cuts }]
            : [],
        ),
      acknowledged: (_peer: string, source: Stream) =>
        Promise.resolve(source.stream === stream.stream ? held : cuts),
      page: (
        _peer: string,
        _direction: string,
        source: Stream,
        after: number,
      ) =>
        Promise.resolve(
          source.stream === stream.stream
            ? { records: records.slice(after, after + 1), head: two }
            : { records: [], head: EMPTY_CUT },
        ),
      ack: function persistAck(
        _peer: string,
        source: Stream,
        received: typeof one,
        applied: typeof one,
      ) {
        if (source.stream === stream.stream) {
          held = { received, applied };
          order.push(`ack:${applied.sequence}`);
        }
        return Promise.resolve({ received, applied });
      },
    } as unknown as Journal,
    limits: { maxItems: 1, maxBytes: 1000 },
    notify: 'poll',
    pollseconds: 3600,
    reconnectmaxseconds: 3600,
    apply: () => Promise.resolve(false),
    failed: (error) => failures.push(error),
    activity: {
      capture: () => Promise.resolve([]),
      apply: () => Promise.resolve(),
    },
  });
  try {
    await nextTurn();
    assertEquals(held.applied, two);
    assertEquals(otherPasses, 1);
    assertEquals(order, ['page:1 after:0', 'ack:1', 'page:2 after:1', 'ack:2']);
    assertEquals(failures, []);
  } finally {
    await link.close();
  }
});

Deno.test('coalesceHello queues a fresh generation for wakes after send', async function testHelloGenerations() {
  const firstStarted = Promise.withResolvers<void>();
  const firstReply = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  const secondReply = Promise.withResolvers<void>();
  const stream = { source: 'edge', incarnation: 'store', stream: 'control' };
  const applied = { sequence: 1, hash: 'a'.repeat(64) };
  let held = EMPTY_CUT;
  const starts: number[] = [];
  const hello = coalesceHello(async () => {
    const cut = held;
    starts.push(cut.sequence);
    if (starts.length === 1) {
      firstStarted.resolve();
      await firstReply.promise;
    } else {
      secondStarted.resolve();
      await secondReply.promise;
    }
    return {
      revision: 1,
      scopes: [],
      incoming: [],
      outgoing: [],
      exportAcks: [{ ...stream, received: cut, applied: cut }],
    } satisfies Hello;
  });

  const first = Array.from({ length: 35 }, () => hello());
  await firstStarted.promise;
  held = applied; // An ACK lands after the first hello captured its cut.
  const later = [hello(), hello()];
  await Promise.resolve();
  assertEquals(starts, [0]);
  firstReply.resolve();
  const cuts = (replies: Hello[]) =>
    replies.map((h) => h.exportAcks[0].applied);
  assertEquals(cuts(await Promise.all(first)), first.map(() => EMPTY_CUT));
  await secondStarted.promise;
  assertEquals(starts, [0, 1]);
  secondReply.resolve();
  assertEquals(cuts(await Promise.all(later)), [applied, applied]);
});

Deno.test('coalesceHello sends the queued generation after a failed request', async function testHelloFailure() {
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Hello>();
  const failure = new Error('link unavailable');
  let calls = 0;
  const hello = coalesceHello(() => {
    if (++calls === 1) {
      started.resolve();
      return reply.promise;
    }
    return Promise.resolve({
      revision: 2,
      scopes: [],
      incoming: [],
      outgoing: [],
      exportAcks: [],
    });
  });
  const before = assertRejects(hello, Error, failure.message);
  await started.promise;
  const after = hello();
  assertEquals(calls, 1);
  reply.reject(failure);
  await before;
  assertEquals((await after).revision, 2);
  assertEquals(calls, 2);
});

Deno.test('typed client refuses forged response identity, stream ownership and malformed cuts', async () => {
  const peer = {
    server: 'logical.test',
    node: 'edge',
    incarnation: 'store',
    pairing: 'pair',
    revision: 2,
  };
  const valid = {
    protocol: LINK_VERSION,
    server: peer.server,
    required: LINK_CAPABILITIES,
    source: peer.node,
    incarnation: peer.incarnation,
    pairing: peer.pairing,
    revision: peer.revision,
    scopes: [],
    incoming: [],
    outgoing: [],
    exportAcks: [],
  };
  let answer: unknown = valid;
  const client = new JournalClient(
    {
      fetch: () => Promise.resolve(Response.json(answer)),
    } as unknown as LinkClient,
    peer,
    () => Promise.resolve(),
  );
  assertEquals((await client.hello()).revision, 2);
  for (
    const patch of [
      { source: 'home' },
      { incarnation: 'other-store' },
      { pairing: 'other-pair' },
      { revision: 1 },
      { protocol: { major: 2, minor: 0 } },
      {
        outgoing: [{
          source: 'home',
          incarnation: peer.pairing,
          stream: 'room:stolen',
          received: EMPTY_CUT,
          applied: EMPTY_CUT,
        }],
      },
      {
        incoming: [{
          source: 'home',
          incarnation: peer.pairing,
          stream: 'control',
          received: { sequence: 1, hash: 'bad' },
          applied: EMPTY_CUT,
        }],
      },
    ]
  ) {
    answer = { ...valid, ...patch };
    await assertRejects(() => client.hello(), LinkError);
  }
});

Deno.test('inbox reports the original pre-apply rejection without blocking another stream', async () => {
  const rejected = new Error('refused before journal apply');
  const failed = Promise.withResolvers<unknown>();
  const applied = Promise.withResolvers<void>();
  let through = 0;
  const streams = ['directory', 'public:@other:logical.test'].map((stream) => ({
    source: 'home',
    incarnation: 'pair',
    stream,
    received: { sequence: 1, hash: 'a'.repeat(64) },
    applied: EMPTY_CUT,
  }));
  const heads = (stream: Stream) => ({
    ...stream,
    received: { sequence: 1, hash: 'a'.repeat(64) },
    applied: stream.stream === 'directory' || through === 0
      ? EMPTY_CUT
      : { sequence: through, hash: 'a'.repeat(64) },
  });
  const journal = {
    streams: () => Promise.resolve(streams.map(heads)),
    heads: (_peer, _direction, stream) => Promise.resolve(heads(stream)),
  } satisfies Pick<Journal, 'streams' | 'heads'>;
  const worker = startInboxWorker({
    journal,
    peer: 'home',
    pollseconds: 3600,
    apply: (stream) => {
      if (stream.stream === 'directory') return Promise.reject(rejected);
      if (through) return Promise.resolve(false);
      through++;
      return Promise.resolve(true);
    },
    failed: (error, stream, after) => {
      assertEquals(stream, streams[0]);
      assertEquals(after, 0);
      failed.resolve(error);
    },
    changed: () => applied.resolve(),
  });
  try {
    assertEquals(await failed.promise, rejected);
    await applied.promise;
    assertEquals(through, 1);
  } finally {
    await worker.close();
  }
});

Deno.test('inbox notifies durable application after recovering a failed head read', async () => {
  const unavailable = new Error('head read unavailable after commit');
  const failed = Promise.withResolvers<unknown>();
  const retried = Promise.withResolvers<void>();
  const stream = { source: 'home', incarnation: 'pair', stream: 'directory' };
  const cut = { sequence: 1, hash: 'a'.repeat(64) };
  let applied = EMPTY_CUT;
  let readFailed = false;
  const heads = () => ({ ...stream, received: cut, applied });
  const notifications: Stream[] = [];
  const worker = startInboxWorker({
    peer: 'home',
    pollseconds: 3600,
    journal: {
      streams: () => Promise.resolve([heads()]),
      heads: () => {
        if (applied === cut && !readFailed) {
          readFailed = true;
          return Promise.reject(unavailable);
        }
        return Promise.resolve(heads());
      },
    },
    apply: () => {
      if (applied === cut) {
        retried.resolve();
        return Promise.resolve(false);
      }
      applied = cut;
      return Promise.resolve(true);
    },
    changed: (stream) => notifications.push(stream),
    failed: (error) => failed.resolve(error),
  });
  try {
    assertEquals(await failed.promise, unavailable);
    assertEquals(notifications, []);
    worker.wake();
    await retried.promise;
  } finally {
    await worker.close();
  }
  assertEquals(notifications.length, 1);
});
