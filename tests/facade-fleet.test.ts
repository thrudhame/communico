import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { setImmediate as nextTurn } from 'node:timers/promises';
import metadata from '#root/deno.json' with { type: 'json' };
import { type Hello, JournalClient } from '#engine/facade/client.ts';
import {
  facadeObservation,
  homeFleetStatus,
  registerFacadeWorker,
} from '#engine/facade/fleet.ts';
import { sharedTlsObservation } from '#engine/facade/home.ts';
import type { Journal } from '#engine/facade/journal.ts';
import { replicationProgress } from '#engine/facade/progress.ts';
import {
  LINK_CAPABILITIES,
  LINK_VERSION,
  LinkError,
  type SignedPeerRoster,
} from '#engine/facade/protocol.ts';
import { facadeTelemetry, telemetryOf } from '#engine/facade/telemetry.ts';
import type { LinkClient } from '#engine/facade/transport.ts';
import { startHomeLinkWorker } from '#engine/facade/worker.ts';
import type { Database } from '#engine/store/db.ts';
import { tlsOperations } from '#root/api/admin/facade-tls.ts';
import { withPair } from '#tests/support/roaming-pair.ts';

const version = metadata.version;
const space = { availableBytes: 20, totalBytes: 50 };
const disk = { ...space, ageMs: 10 };
const peer = {
  server: 'logical.test',
  node: 'edge_a',
  pairing: 'pair',
  incarnation: 'store',
  revision: 2,
};
const target = { node: 'edge_b', pairing: 'other', incarnation: 'otherStore' };
const roster: SignedPeerRoster = {
  version: 1,
  revision: 5,
  server: peer.server,
  homeKeyId: 'ed25519:home',
  signatures: {},
  peers: [peer, target].map((binding) => ({
    ...binding,
    url: `https://${binding.node}.test`,
    pin: 'a'.repeat(64),
    signingKeyId: 'ed25519:edge',
    signingPublicKey: 'public',
  })),
};
const hello: Hello = {
  revision: peer.revision,
  incoming: [],
  outgoing: [],
  scopes: [],
  exportAcks: [],
};
const report = {
  node: target.node,
  connected: true,
  rosterRevision: roster.revision,
};

Deno.test('fleet telemetry coalesces statfs, dates cached samples and retries failures', async () => {
  let now = 100, calls = 0;
  const read = facadeTelemetry('/private', () => 50, (path) => {
    assertEquals(path, '/private');
    return ++calls === 2
      ? Promise.reject(new Error('failed at /private'))
      : Promise.resolve(space);
  }, () => now);
  const fresh = { version, disk: { ...space, ageMs: 0 } };
  assertEquals(await Promise.all([read(), read()]), [fresh, fresh]);
  now += 10;
  assertEquals(await read(), { version, disk });
  assertEquals(calls, 1);
  now += 40;
  assertEquals(await read(), { version });
  assertEquals(await read(), { version });
  assertEquals(calls, 2);
  now += 50;
  assertEquals(await read(), fresh);
  assertEquals(calls, 3);
});

Deno.test('optional hello telemetry accepts independent bounded readings only', () => {
  for (const raw of [null, undefined, [], 'unknown', 123]) {
    assertEquals(telemetryOf(raw), {});
  }
  for (const bad of ['', 1, '\n', '/private', 'a'.repeat(65)]) {
    assertEquals(telemetryOf({ version: bad, disk }), { disk });
  }
  for (const field of ['totalBytes', 'availableBytes', 'ageMs']) {
    for (const bad of [null, '40', -1, 1.5, Infinity, NaN, 2 ** 53]) {
      assertEquals(telemetryOf({ version, disk: { ...disk, [field]: bad } }), {
        version,
      });
    }
  }
  assertEquals(telemetryOf({ version, disk: { ...disk, totalBytes: 1 } }), {
    version,
  });
  assertEquals(telemetryOf({ version, disk: { ...disk, path: '/private' } }), {
    version,
    disk,
  });
});

Deno.test('rejected and reordered hellos cannot publish; reports follow both current identities', async () => {
  const db = {} as Database;
  const binding = registerFacadeWorker(db, peer, undefined, () => 100);
  const view = (current = roster) =>
    facadeObservation(db, peer, current, 110, 50);
  const valid = {
    ...hello,
    protocol: LINK_VERSION,
    server: peer.server,
    required: LINK_CAPABILITIES,
    source: peer.node,
    incarnation: peer.incarnation,
    pairing: peer.pairing,
    authorityGeneration: 4,
    peers: [
      report,
      { ...report, node: 'stranger' },
      { ...report, node: peer.node },
    ],
    telemetry: { version, disk },
  };
  let answer: unknown = valid;
  let publications = 0;
  const admitted = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<void>();
  let wait = false, rejectRecord = false;
  const client = new JournalClient(
    {
      fetch: () => Promise.resolve(Response.json(answer)),
    } as unknown as LinkClient,
    peer,
    () => Promise.resolve(),
    undefined,
    undefined,
    {
      read: () => Promise.resolve(4),
      roster: () => Promise.resolve(roster),
      peers: () => publications++,
      record: () => {
        if (rejectRecord) {
          return Promise.reject(new Error('generation refused'));
        }
        if (!wait) return Promise.resolve();
        admitted.resolve();
        return delayed.promise;
      },
    },
  );
  for (
    const patch of [
      { revision: 1 },
      { pairing: 'retired' },
      { incarnation: 'old' },
      { authorityGeneration: 3 },
      { outgoing: [{}] },
      { scopes: [null] },
      { peers: [{ ...report, unexpected: true }] },
    ]
  ) {
    answer = { ...valid, ...patch };
    await assertRejects(() => client.hello(), LinkError);
  }
  answer = valid;
  rejectRecord = true;
  await assertRejects(() => client.hello(), Error, 'generation refused');
  rejectRecord = false;
  const aborted = await client.hello(AbortSignal.abort());
  assertEquals(aborted.observation, null);
  assertEquals(publications, 0);
  wait = true;
  const old = client.hello();
  await admitted.promise;
  wait = false;
  binding.observe(true, await client.hello());
  delayed.resolve();
  const obsolete = await old;
  assertEquals(obsolete.observation, null);
  binding.observe(true, obsolete);
  assertEquals(publications, 1);
  assertEquals(view().peers, [report]);
  assertEquals(view().observed, 100);
  assertEquals(view().disk, { ...space, observed: 90 });
  const stale = facadeObservation(db, peer, roster, 200, 50);
  assert(stale.link.stale);
  assertEquals(stale.peers, [report]);
  assertEquals(stale.observed, 100);
  assertEquals(stale.disk?.observed, 90);
  assertEquals(facadeObservation(db, target, roster, 110, 50).peers, undefined);
  assertEquals(view({ ...roster, revision: 6 }).peers, undefined);
  for (const changed of [{ incarnation: 'new' }, { pairing: 'new' }]) {
    assertEquals(
      view({
        ...roster,
        peers: [roster.peers[0], { ...roster.peers[1], ...changed }],
      }).peers,
      [],
    );
  }
  answer = { ...valid, peers: [{ ...report, rosterRevision: 4 }] };
  binding.observe(true, await client.hello());
  assertEquals(view().peers, []);
  answer = { ...valid, peers: [report, { ...report, connected: false }] };
  binding.observe(true, await client.hello());
  assertEquals(view().peers, []);
  answer = { ...valid, telemetry: { version, disk: 'bad' } };
  binding.observe(true, await client.hello());
  assertEquals(view().disk, null);
  assertEquals(view().version, version);
  answer = { ...valid, telemetry: undefined, peers: undefined };
  binding.observe(true, await client.hello());
  assertEquals(view().link.state, 'connected');
  assertEquals(view().version, null);
  assertEquals(view().peers, undefined);
  binding.close();
});

Deno.test('worker contact is dated on every hello; failure, notices, expiry and shutdown invalidate health', async () => {
  const db = {} as Database;
  const disconnected = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Hello>();
  let now = 100, events = 0, fail = true, closing = false;
  let failStream = false;
  const health: boolean[] = [];
  const fleet = registerFacadeWorker(db, peer, () => events++, () => now);
  const view = () => facadeObservation(db, peer, roster, now, 50);
  const worker = startHomeLinkWorker({
    fleet,
    client: {
      peer,
      hello: () => {
        if (closing) return late.promise;
        if (fail) return Promise.reject(new Error('offline'));
        return Promise.resolve({ ...hello, observation: { version, disk } });
      },
      async *notices() {
        yield { heads: [], streams: [] };
        await disconnected.promise;
      },
      pull: () => Promise.reject(new Error('unexpected pull')),
      push: () => Promise.reject(new Error('unexpected push')),
      ack: () => Promise.reject(new Error('unexpected ack')),
    },
    journal: {
      streams(_node: string, direction: string) {
        if (!failStream || direction !== 'out') return Promise.resolve([]);
        fail = true;
        return Promise.resolve([{
          source: 'home',
          incarnation: peer.pairing,
          stream: 'forward',
        }]);
      },
    } as unknown as Journal,
    notify: 'websocket',
    pollseconds: 60,
    reconnectmaxseconds: 60,
    limits: { maxItems: 5, maxBytes: 1024 },
    apply: () => Promise.resolve(false),
    failed: () => {},
    observeHealth: (ready) => health.push(ready),
  });
  try {
    await nextTurn();
    assertEquals(view().link, {
      state: 'unknown',
      lastContact: null,
      stale: false,
    });
    fail = false;
    worker.wake();
    await nextTurn();
    assert(worker.linkReady());
    assertEquals(view().link.lastContact, 100);
    const changed = events;
    now += 40;
    worker.wake();
    await nextTurn();
    assertEquals(view().link.lastContact, 140);
    assertEquals(events, changed);
    now += 49;
    assertEquals(view().link.state, 'connected');
    now++;
    assertEquals(view().link, {
      state: 'unknown',
      lastContact: 140,
      stale: true,
    });
    disconnected.resolve();
    await nextTurn();
    assert(!worker.linkReady());
    assertEquals(view().link.state, 'lost');
    worker.wake();
    await nextTurn();
    assertEquals(view().link.state, 'connected');
    // The main hello succeeds but the per-stream exchange fails.
    now++;
    failStream = true;
    worker.wake();
    await nextTurn();
    assertEquals(view().link.state, 'lost');
    assertEquals(view().link.lastContact, 191);
    assertEquals(view().version, version);
    assertEquals(health, [true, false, true, false]);
    closing = true;
    worker.wake();
    await nextTurn();
  } finally {
    disconnected.resolve();
    const closed = worker.close();
    late.resolve(hello);
    await closed;
  }
  assertEquals(view().link.lastContact, null);
  assertEquals(view().version, null);
});

Deno.test('worker replacement isolates stores, incarnations and late close callbacks', () => {
  const db = {} as Database;
  const first = registerFacadeWorker(db, peer);
  first.observe(true, hello);
  const read = (server: Database, binding = peer) =>
    facadeObservation(server, binding, roster, Date.now(), 5000).link;
  assertEquals(read({} as Database).lastContact, null);
  assertEquals(read(db, { ...peer, incarnation: 'new' }).lastContact, null);
  const replacement = registerFacadeWorker(db, peer);
  first.observe(true, hello);
  assertEquals(read(db).lastContact, null);
  replacement.observe(true, hello);
  first.close();
  assertEquals(read(db).state, 'connected');
  replacement.close();
  replacement.observe(true, hello);
  assertEquals(read(db).lastContact, null);
});

Deno.test('fleet backlog counts current journal records only and distinguishes missing, invalid and complete cuts', async () => {
  await withPair(async ({ home, tenant, hj, fj, client }) => {
    const db = await home.server();
    const { pairing, incarnation, node } = client.peer;
    async function pending() {
      const [row] = await homeFleetStatus(db, tenant.serverName);
      assert('pending' in row);
      return row.pending;
    }
    const record = {
      type: 'control',
      version: 1,
      stream: 'forward',
      source: 'home',
      incarnation: pairing,
      operationId: 'one',
      payload: {},
    };
    await hj.append('other', record);
    await hj.append(node, { ...record, incarnation: 'retired' });
    await hj.append(node, { ...record, source: 'other' });
    const reverse = { ...record, stream: 'reverse', source: node, incarnation };
    for (const stale of [{ incarnation: 'retired' }, { source: 'other' }]) {
      const old = await fj.append('home', { ...reverse, ...stale });
      await hj.receive(node, [old]);
    }
    assertEquals(await pending(), { outbound: null, inbound: null });
    const one = await hj.append(node, record);
    const two = await hj.append(node, { ...record, operationId: 'two' });
    const other = await hj.append(node, {
      ...record,
      stream: 'unacknowledged',
      operationId: 'three',
    });
    await hj.ack(node, one, two, one, [{ ...one, result: true }]);
    assertEquals(await pending(), { outbound: 2, inbound: null });
    const incoming = await fj.append('home', reverse);
    const next = await fj.append('home', { ...reverse, operationId: 'two' });
    await hj.receive(node, [incoming, next]);
    await hj.complete(node, incoming, incoming, true);
    assertEquals(await pending(), { outbound: 2, inbound: 1 });
    const detail = await replicationProgress(home, tenant.serverName, 'home', [
      'forward',
    ]);
    const stream = detail.streams.find((entry) =>
      entry.peer === node && entry.source === 'home' &&
      entry.incarnation === pairing
    );
    assertEquals(stream?.published?.sequence, 2);
    assertEquals(stream?.received.sequence, 2);
    assertEquals(stream?.applied.sequence, 1);
    assertEquals(stream?.ready, true);
    await hj.complete(node, next, next, true);
    await hj.ack(node, two, two, two, [{ ...two, result: true }]);
    await hj.ack(node, other, other, other, [{ ...other, result: true }]);
    assertEquals(await pending(), { outbound: 0, inbound: 0 });
    await db.execute(
      "UPDATE facade_export_acks SET stream='missing' WHERE peer=? AND stream=?",
      [node, one.stream],
    );
    assertEquals(await pending(), { outbound: null, inbound: 0 });
    await db.execute(
      "UPDATE facade_export_acks SET stream=?,applied=received+1 WHERE peer=? AND stream='missing'",
      [one.stream, node],
    );
    assertEquals(await pending(), { outbound: null, inbound: 0 });
    await db.execute(
      "UPDATE facade_streams SET applied_hash='different' WHERE direction='in' AND incarnation=?",
      [incarnation],
    );
    assertEquals(await pending(), { outbound: null, inbound: null });
  });
});

Deno.test('shared TLS uses the exact issuing grant and keeps renewal distinct from node delivery', async () => {
  const nodes = [
    { node: 'one', pairing: { id: '1', state: 'revoked' } },
    {
      node: 'two',
      pairing: { id: '2', state: 'paired' },
      error: 'link' as const,
    },
    { node: 'three', pairing: { id: '3', state: 'paired' }, lastExchange: 10 },
  ];
  assertEquals(sharedTlsObservation(nodes), nodes[1]);
  assertEquals(sharedTlsObservation(nodes.slice(0, 1)), undefined);
  assertThrows(
    () => sharedTlsObservation(nodes, { node: 'three', pairingId: '2' }),
    LinkError,
  );
  const selected = sharedTlsObservation(nodes, {
    node: 'three',
    pairingId: '3',
  });
  const schedule = {
    state: 'retry' as const,
    lastError: 'rateLimited' as const,
    nextRenewal: 400,
    nextAttempt: 500,
    caRetryAt: 500,
    lastSuccess: null,
    uncertainOrderRetries: 1,
  };
  const operations = tlsOperations(
    'home',
    { name: peer.server, environment: 'staging' },
    () => Promise.resolve({ ...selected, nodes, schedule }),
  );
  const status = await operations['/v1/facade/tls/status']({}) as Record<
    string,
    unknown
  >;
  assertEquals(status.node, 'three');
  assertEquals(status.state, 'rateLimited');
  assertEquals(status.lastSuccess, null);
  assertEquals(status.nextAttempt, 500);
  assertEquals(status.nodes, nodes);
  assertEquals(status.schedule, schedule);
});
