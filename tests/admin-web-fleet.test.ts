import { assert, assertEquals } from '@std/assert';
import { createAdminApi } from '#root/web/src/client/api.ts';
import { createFacadeClient } from '#root/web/src/client/facade.ts';
import {
  createFleet,
  fleetDate,
  fleetView,
  initialFleet,
} from '#root/web/src/client/fleet.ts';
import {
  createOperations,
  initialOperations,
} from '#root/web/src/client/operations.ts';
import type { FacadePairing, TlsStatus } from '#root/web/src/protocol/types.ts';

const home = Date.UTC(2027, 0, 1, 14, 31);
const browser = home + 90_000;
const first: FacadePairing = {
  id: 'first',
  state: 'paired',
  node: 'edge_1',
  incarnation: 'store-1',
  revision: 1,
  asOf: home,
  freshForMs: 35_000,
  link: { state: 'connected', lastContact: home - 4_000, stale: false },
  disk: {
    availableBytes: 84e9,
    totalBytes: 120e9,
    observed: home - 25_000,
  },
  version: '0.2.1',
  pending: { outbound: 2, inbound: 0 },
  roamingDuplicateTransactions: 0,
  peers: [{ node: 'edge_2', connected: true, rosterRevision: 7 }],
  observed: home - 4_000,
};
const second: FacadePairing = {
  id: 'second',
  node: 'edge_2',
  incarnation: 'store-2',
  revision: 2,
  asOf: home,
  state: 'paired',
  freshForMs: 35_000,
  link: { state: 'lost', lastContact: home - 720_000, stale: true },
  pending: { outbound: null, inbound: 1 },
  disk: null,
  version: null,
};
const retired: FacadePairing = {
  id: 'old',
  node: 'edge_2',
  state: 'revoked',
  retiredAt: home - 86_400_000,
  revision: 3,
  asOf: home,
};
const pending: FacadePairing = {
  id: 'pending',
  node: 'edge_3',
  state: 'pending',
  restartRequired: true,
  revision: 4,
  asOf: home,
};
const tls: TlsStatus = {
  role: 'home',
  mode: 'production',
  state: 'ready',
  name: 'haven.example',
  lan: 'waiting',
  node: first.node,
  pairing: { id: first.id, state: 'paired' },
  link: { ready: false, lastExchange: home - 10_000 },
  listener: { ready: false, issue: null },
  active: { generation: 1, spkiSha256: 'test' },
  pending: null,
  rotation: 'none',
  leaf: {
    issue: 1,
    issuer: 'local',
    serial: '123',
    notBefore: home - 10_000,
    expires: home + 50_000,
    fallbackRenewal: home + 30_000,
  },
  delivery: 'acknowledged',
  nextRenewal: home + 30_000,
  nextAttempt: null,
  caRetryAt: null,
  uncertainOrderRetries: 0,
  lastSuccess: home - 10_000,
  lastError: null,
  help: null,
};

function snapshot(rows: FacadePairing[], security = tls, age = 0) {
  return fleetView(
    { value: rows, received: browser, current: true },
    { value: security, received: browser, current: true },
    browser + age,
  );
}

Deno.test('fleet counts contacts, separates enrollment and history and dates each observation against Home', () => {
  const grant: FacadePairing = {
    ...pending,
    state: 'granting',
    node: 'edge_4',
    id: 'grant',
    restartRequired: false,
  };
  const fleet = snapshot([retired, first, pending, second, grant]);
  assertEquals(fleet.summary, '1 of 2 connected to Home');
  assertEquals(fleet.pending.map((entry) => entry.title), [
    'Pending enrollment',
    'Granting access',
  ]);
  assert(fleet.pending[0].guidance.includes('Restart Home'));
  assert(!fleet.pending[1].guidance.includes('Home code'));
  assertEquals(fleet.history, [retired]);
  const [up, lost] = fleet.nodes;
  assertEquals(up.contact?.age, '4 sec ago');
  assertEquals(up.disk?.stamp.age, '25 sec ago');
  assertEquals(up.disk?.free, '84 GB');
  assertEquals(up.disk?.total, '120 GB');
  assertEquals(up.note, 'Catching up');
  assertEquals(up.outbound, '2 awaiting acknowledgement');
  assertEquals(up.inbound, 'None pending');
  assertEquals(up.peers, ['edge_2: connected (r7)']);
  assertEquals(lost.peers, ['edge_1: Not reported']);
  assertEquals(lost.label, 'Lost contact');
  assertEquals(lost.contact?.age, '12 min ago');
  assertEquals(lost.outbound, 'Not reported');
  assertEquals(lost.inbound, '1 awaiting application');
  assertEquals(lost.catchingUp, false);
  assert(snapshot([]).empty);
  assert(!snapshot([pending]).empty);
  assertEquals(snapshot([retired]).summary, 'No paired Facades');
  assert(!initialFleet.empty);
});

Deno.test('fleet expires disk and contact independently and never treats a first observation as loss', () => {
  const diskOnly = snapshot([first], tls, 10_000);
  assertEquals(diskOnly.nodes[0].link, 'connected');
  assert(diskOnly.nodes[0].disk?.stale);
  const aged = snapshot([first, second], tls, 31_000);
  assertEquals(aged.summary, '0 of 2 connected to Home');
  assertEquals(aged.nodes[0].note, 'Reading expired');
  assertEquals(aged.nodes[0].peers, ['edge_2: was connected (r7)']);
  assertEquals(aged.nodes[1].link, 'lost');
  const waiting = snapshot([{
    ...second,
    link: { state: 'unknown', lastContact: null, stale: false },
  }]);
  assertEquals(waiting.nodes[0].note, 'Waiting for first contact');
  const older = snapshot([{ ...second, link: first.link }], {
    ...tls,
    mode: 'off',
    state: 'off',
  });
  assertEquals(older.summary, '1 of 1 connected to Home');
  assertEquals(older.nodes[0].disk, null);
  assertEquals(older.rotationTarget, undefined);
  assertEquals(older.tlsLabel, 'Off');
});

Deno.test('fleet separates shared schedule, single and multi delivery, replacement and LAN state', () => {
  const single = snapshot([first, second]);
  assertEquals(single.nodes[0].delivery?.delivery, 'Delivered');
  assert(single.nodes[0].delivery?.exchange?.includes('10 sec ago'));
  assert(!single.nodes[0].delivery?.expires.includes('Expired'));
  assertEquals(single.nodes[1].delivery, undefined);
  assert(single.rotationTarget);
  const multi: TlsStatus = {
    ...tls,
    schedule: {
      state: 'retry',
      nextRenewal: home + 2 * 86_400_000,
      lastError: 'rateLimited',
      nextAttempt: home + 30_000,
      caRetryAt: home + 40_000,
      lastSuccess: home,
      uncertainOrderRetries: 0,
    },
    nodes: [
      { node: second.node, pairing: { id: retired.id, state: 'revoked' } },
      { node: first.node, pairing: tls.pairing!, inventory: tls },
      {
        node: second.node,
        pairing: { id: second.id, state: 'paired' },
        inventory: {
          ...tls,
          delivery: 'pending',
          leaf: { ...tls.leaf!, expires: home - 1 },
        },
        lastExchange: home - 240_000,
        error: 'link',
      },
    ],
  };
  const fleet = snapshot([retired, first, second], multi);
  assert(fleet.rotationTarget);
  assertEquals(fleet.tls?.renewal, fleetDate(multi.schedule!.nextRenewal!));
  assertEquals(fleet.tls?.retry, multi.schedule?.caRetryAt);
  assertEquals(fleet.tls?.error, 'rateLimited');
  assertEquals(fleet.tls?.lan, 'waiting');
  assertEquals(fleet.nodes[1].delivery?.delivery, 'Delivery pending');
  assertEquals(fleet.nodes[1].delivery?.error, 'link');
  assert(fleet.nodes[1].delivery?.expires.startsWith('Expired:'));
  assert(fleet.nodes[1].delivery?.exchange?.includes('4 min ago'));
  const replacement = snapshot([{ ...first, id: 'replacement' }, second], {
    ...multi,
    schedule: null,
  });
  assertEquals(replacement.nodes[0].delivery, undefined);
  assertEquals(replacement.rotationTarget, undefined);
  assertEquals(replacement.tls?.renewal, 'Unavailable');
  assertEquals(
    snapshot([{ ...first, node: 'new' }]).nodes[0].delivery,
    undefined,
  );
});

Deno.test('fleet retains timestamped samples across route failures and offline, but clears on logout', async () => {
  let now = browser;
  let fail = '';
  const api = createAdminApi((path) => {
    if (fail && path.endsWith(fail)) {
      return Promise.resolve(
        Response.json({ code: 'unavailable' }, { status: 503 }),
      );
    }
    return Promise.resolve(Response.json(
      path.endsWith('tls/status') ? { tls } : { facade: [first, second] },
    ));
  });
  let state = initialFleet;
  const fleet = createFleet(
    createFacadeClient(api),
    (view) => state = view,
    () => 'Unavailable',
    () => now,
  );
  try {
    fail = 'facade/status';
    await fleet.start();
    assert(!state.empty && !state.current);
    assertEquals(state.summary, 'Facade status unavailable');
    fail = '';
    await fleet.refresh();
    assert(state.current && state.rotationTarget);
    fail = 'tls/status';
    await fleet.refresh();
    assertEquals(state.summary, '1 of 2 connected to Home');
    assert(state.tlsError && state.tlsDate);
    assertEquals(state.notice, undefined);
    assertEquals(state.rotationTarget, undefined);
    now += 300_000;
    fail = 'facade/status';
    await fleet.refresh();
    assert(state.summary.startsWith('1 of 2 connected at '));
    assert(state.notice?.includes('5 min ago'));
    assert(state.nodes.every((node) => node.label === 'Unknown'));
    assert(state.nodes[1].note?.startsWith('Lost contact at '));
    assertEquals(state.nodes[0].contact?.age, '5 min ago');
    assertEquals(state.rotationTarget, undefined);
    fleet.connection('Offline');
    assert(state.notice?.startsWith('Offline.'));
    fleet.stop();
    await fleet.start();
    assertEquals(state.nodes.length, 2);
    fleet.connection();
    fail = '';
    await fleet.refresh();
    assertEquals(state.nodes[0].link, 'connected');
    fleet.stop(true);
    fail = 'facade/status';
    await fleet.start();
    assertEquals(state.nodes, []);
  } finally {
    fleet.stop(true);
  }
});

Deno.test('fleet coalesces invalidations, keeps status independent of TLS and drops superseded replies', async () => {
  const delayed = Promise.withResolvers<Response>();
  const security = Promise.withResolvers<Response>();
  const late = Promise.withResolvers<Response>();
  const published = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const api = createAdminApi((path, init) => {
    if (path.endsWith('tls/status')) {
      return signals.length === 1
        ? security.promise
        : Promise.resolve(Response.json({ tls }));
    }
    signals.push(init.signal!);
    if (signals.length === 1) return delayed.promise;
    if (signals.length === 3) return late.promise;
    return Promise.resolve(Response.json({ facade: [first] }));
  });
  const views: string[] = [];
  const fleet = createFleet(createFacadeClient(api), (state) => {
    views.push(state.summary);
    if (state.current) published.resolve();
  }, String);
  try {
    const initial = fleet.start();
    void fleet.refresh();
    void fleet.refresh();
    assertEquals(signals.length, 1);
    delayed.resolve(Response.json({ facade: [] }));
    await published.promise;
    assertEquals(signals.length, 2);
    assertEquals(views.at(-1), '1 of 1 connected to Home');
    assert(!views.includes('No paired Facades'));
    security.resolve(Response.json({ tls }));
    await initial;
    const leaving = fleet.refresh();
    fleet.stop();
    assert(signals[2].aborted);
    await fleet.refresh();
    assertEquals(signals.length, 3);
    await fleet.start();
    const revision = views.length;
    late.resolve(Response.json({ facade: [] }));
    await leaving;
    assertEquals(views.length, revision);
  } finally {
    fleet.stop(true);
  }
});

Deno.test('fleet heartbeats join pending status and TLS reads without losing real invalidations', async () => {
  const status = Promise.withResolvers<Response>();
  const security = Promise.withResolvers<Response>();
  const requests = { status: 0, tls: 0 };
  const api = createAdminApi((path) => {
    if (path.endsWith('tls/status')) {
      if (++requests.tls === 1) return security.promise;
      return Promise.resolve(Response.json({ tls: { ...tls, mode: 'off' } }));
    }
    if (++requests.status === 1) return status.promise;
    return Promise.resolve(Response.json({ facade: [second] }));
  });
  let state = initialOperations;
  const operations = createOperations(
    api,
    (next) => state = next,
    String,
    () => undefined,
  );
  try {
    operations.start('overview');
    const beats = [operations.heartbeat(), operations.heartbeat()];
    status.resolve(Response.json({ facade: [first] }));
    security.resolve(Response.json({ tls }));
    await Promise.all(beats);
    assertEquals(requests, { status: 1, tls: 1 });
    assertEquals(state.fleet.summary, '1 of 1 connected to Home');
    assert(state.fleet.tlsCurrent);
    assertEquals(state.fleet.tlsLabel, 'Active');

    const poll = operations.heartbeat();
    assertEquals(requests, { status: 2, tls: 2 });
    operations.refresh(['facade']);
    await Promise.all([poll, operations.heartbeat()]);
    assertEquals(requests, { status: 3, tls: 3 });
    assertEquals(state.fleet.summary, '0 of 1 connected to Home');
    assertEquals(state.fleet.tlsLabel, 'Off');
  } finally {
    operations.stop(true);
  }
});

Deno.test('a confirmation stays on the original grant through refresh and cannot follow a replacement', async () => {
  let rows = [first, pending, retired];
  const posts: unknown[] = [];
  const api = createAdminApi((path, init) => {
    if (init.method === 'POST') {
      posts.push(init.body ? JSON.parse(String(init.body)) : path);
      return Promise.resolve(Response.json({ ok: true }));
    }
    return Promise.resolve(Response.json(
      path.endsWith('tls/status') ? { tls } : { facade: rows },
    ));
  });
  let state = initialOperations;
  const ready = Promise.withResolvers<void>();
  const operations = createOperations(
    api,
    (next) => {
      state = next;
      if (state.fleet.rotationTarget) ready.resolve();
    },
    String,
    () => undefined,
  );
  try {
    operations.start('facade');
    await ready.promise;
    operations.facade.revokePairing(retired);
    assertEquals(state.mutation.dialog, undefined);
    operations.facade.revokePairing(first);
    const original = state.mutation.dialog;
    rows = [{ ...first, id: 'new' }, pending, retired];
    await operations.heartbeat();
    assertEquals(state.mutation.dialog, original);
    await operations.mutation.submit({});
    assert(state.mutation.error?.includes('Pairing changed'));
    operations.mutation.close();
    rows = [first, pending];
    await operations.heartbeat();
    operations.facade.rotateTls();
    rows = [{ ...first, id: 'another' }, pending];
    // The replacement has not yet produced an Admin invalidation.
    await operations.mutation.submit({});
    assert(state.mutation.error?.includes('Shared TLS changed'));
    operations.mutation.close();
    assertEquals(posts, []);
    operations.facade.revokePairing(pending);
    assert(state.mutation.dialog?.message?.includes('pairing pending'));
    await operations.mutation.submit({});
    assertEquals(posts, [{ pairing: pending.id }]);
    rows = [first];
    // The revoke already started a refresh with the previous grant.
    await operations.heartbeat();
    assertEquals(state.fleet.nodes[0].row.id, 'another');
    assertEquals(state.fleet.rotationTarget, undefined);
    await operations.heartbeat();
    assertEquals(state.fleet.nodes[0].row.id, first.id);
    assert(state.fleet.rotationTarget);
    operations.facade.rotateTls();
    await operations.mutation.submit({});
    assertEquals(posts, [{ pairing: pending.id }, '/api/v1/facade/tls/rotate']);
  } finally {
    operations.stop(true);
  }
});
