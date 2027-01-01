import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { CONFIG_LEAVES, configLeafMeta } from '#engine/config-meta.ts';
import {
  createAdminConsole,
  describeRequestError,
  retrySeconds,
  sessionPresentation,
} from '#root/web/src/client/admin-console.ts';
import { createAdminApi } from '#root/web/src/client/api.ts';
import { createAuthStore } from '#root/web/src/client/auth.ts';
import {
  createEventStream,
  decodeEventFrame,
  type OpenEventSocket,
} from '#root/web/src/client/events.ts';
import { createFacadeClient } from '#root/web/src/client/facade.ts';
import { createFederationClient } from '#root/web/src/client/federation.ts';
import { createLogTail } from '#root/web/src/client/logs.ts';
import { filterLogs } from '#root/web/src/client/log-view.ts';
import {
  createOperationRead,
  type OperationRead,
} from '#root/web/src/client/operation-view.ts';
import {
  createOperations,
  initialOperations,
  matrixDeviceIcon,
  outboxDestinations,
  peerOverrides,
  serverKeyName,
} from '#root/web/src/client/operations.ts';
import { storageFigures } from '#root/web/src/client/overview.ts';
import { createRoomsClient } from '#root/web/src/client/rooms.ts';
import {
  featuredSettings,
  formatSettingEdit,
  sectionLabel,
  settingLabel,
  zeroMeansUnlimited,
} from '#root/web/src/client/settings-presentation.ts';
import {
  createSettingsView,
  type SettingsState,
} from '#root/web/src/client/settings-view.ts';
import {
  createSettingsStore,
  filterSettings,
  formatSettingList,
  settingSections,
  validateSetting,
} from '#root/web/src/client/settings.ts';
import {
  createSetupFlow,
  firstAdminBind,
  homeReview,
  publicMatrixUrl,
  readSetupStatus,
  setupAdminUrl,
  type SetupState,
  setupStepLabel,
} from '#root/web/src/client/setup.ts';
import { createUsersClient } from '#root/web/src/client/users.ts';
import { createWarningsClient } from '#root/web/src/client/warnings.ts';
import { adminUrl } from '#root/web/src/platform/http.ts';
import { parseAdminHash, routeHref } from '#root/web/src/platform/router.ts';
import { adminSocketUrl } from '#root/web/src/platform/websocket.ts';
import {
  AdminRequestError,
  decodeError,
  retryAfter,
} from '#root/web/src/protocol/errors.ts';
import {
  formatBytes,
  formatDuration,
  formatTimestamp,
  formatUptime,
  formatUptimeLabel,
} from '#root/web/src/protocol/format.ts';
import type {
  AdminWarning,
  Discovery,
  LogEntry,
  ServerStatus,
  SessionIdentity,
  Setting,
  SettingsView,
} from '#root/web/src/protocol/types.ts';

type Recorded = {
  method: string;
  path: string;
  body: unknown;
  init: RequestInit;
};

function mockApi() {
  const calls: Recorded[] = [];
  const replies: (Response | Promise<Response>)[] = [];
  const api = createAdminApi(function mock(path, init) {
    calls.push({
      method: init.method!,
      path,
      body: init.body && JSON.parse(String(init.body)),
      init,
    });
    init.signal?.throwIfAborted();
    return Promise.resolve(
      replies.shift() ?? new Response(null, { status: 204 }),
    );
  }, () => 0);
  function reply(value: unknown, init?: ResponseInit) {
    replies.push(Response.json(value, init));
  }
  function last() {
    const { method, path, body } = calls.at(-1)!;
    return [method, path, body];
  }
  return { api, calls, replies, reply, last };
}

function apiError(code: string, status: number) {
  return Response.json({ code, message: 'Rejected' }, { status });
}

const setupDefaults = {
  setupRequired: true as const,
  defaultRole: 'home' as const,
  listenPort: 1234,
  adminPort: 8009,
  disk: {
    freeBytes: 90 * 1024 ** 3,
    suggestedGiB: 10,
    tiersGiB: [1, 2, 5, 10, 25, 50],
  },
};

Deno.test('setup chooses an Admin UI bind in the browser host address family', () => {
  assertEquals(firstAdminBind('http://[::1]:8000/'), '::1');
  assertEquals(firstAdminBind('http://[0:0:0:0:0:0:0:1]/'), '::1');
  assertEquals(firstAdminBind('http://[2001:db8::8]:8000/'), '::');
  assertEquals(firstAdminBind('http://[fd00::15]/'), '::');
  assertEquals(firstAdminBind('http://127.0.0.2/'), '127.0.0.1');
  assertEquals(firstAdminBind('http://127.example/'), '0.0.0.0');
});

Deno.test('setup handoff preserves a mapped origin only for the inherited port', () => {
  const page = 'http://192.0.2.10:8080/?setup=1#welcome';
  assertEquals(setupAdminUrl(page, 80, 80), 'http://192.0.2.10:8080/');
  assertEquals(setupAdminUrl(page, 8009, 80), 'http://192.0.2.10:8009/');
});

Deno.test('setup flow prefers the advertised Admin bind default', () => {
  const { api } = mockApi();
  const setup = createSetupFlow(
    api,
    { ...setupDefaults, adminBind: '0.0.0.0' },
    'http://127.0.0.1:1234/',
    () => {},
    () => Promise.resolve(),
    () => {},
  );
  assertEquals(setup.state.adminBind, '0.0.0.0');
  setup.edit({
    adminBind: '::1',
    adminPort: '8010',
    mediaGiB: '0',
    encrypt: false,
    federation: true,
  });
  assertEquals(homeReview(setup.state).address, '[::1]:8010');
  assertEquals(homeReview(setup.state).cache, 'Unlimited');
  assertEquals(homeReview(setup.state).rooms, 'Encryption optional');
  assertEquals(homeReview(setup.state).federation, 'On');
  setup.edit({ adminPort: '', mediaGiB: '' });
  assertEquals(homeReview(setup.state).address, 'Not set');
  assertEquals(homeReview(setup.state).cache, 'Not set');
  setup.dispose();
});

Deno.test('setup detection only selects live Admin for a confirmed false or legacy 404', async () => {
  const { api, replies, reply } = mockApi();
  const signal = new AbortController().signal;
  replies.push(apiError('unavailable', 503));
  await assertRejects(() => readSetupStatus(api, signal), AdminRequestError);
  reply({});
  await assertRejects(
    () => readSetupStatus(api, signal),
    Error,
    'Invalid setup status',
  );
  const offline = createAdminApi(() =>
    Promise.reject(new TypeError('Offline'))
  );
  await assertRejects(() => readSetupStatus(offline, signal), TypeError);
  await assertRejects(
    () =>
      readSetupStatus(
        api,
        AbortSignal.abort(new DOMException('Timed out', 'TimeoutError')),
      ),
    DOMException,
  );
  reply(setupDefaults);
  assertEquals(await readSetupStatus(api, signal), setupDefaults);
  reply({ setupRequired: false });
  assertEquals(await readSetupStatus(api, signal), { setupRequired: false });
  replies.push(apiError('not_found', 404));
  assertEquals(await readSetupStatus(api, signal), { setupRequired: false });
});

Deno.test('Home setup keeps edits and only navigates once the live Admin UI answers', async () => {
  const { api, last, reply } = mockApi();
  const ready = Promise.withResolvers<void>();
  const probing = Promise.withResolvers<string>();
  let state: SetupState | undefined;
  let destination: string | undefined;
  const setup = createSetupFlow(
    api,
    setupDefaults,
    'http://127.0.0.1:1234/',
    (value) => state = value,
    (url) => {
      probing.resolve(url);
      return ready.promise;
    },
    (url) => destination = url,
  );
  assertEquals(firstAdminBind('http://home.example/'), '0.0.0.0');
  assertEquals(firstAdminBind('http://[::1]/'), '::1');
  assertEquals(setupStepLabel(setup.state), 'Step 1 of 4');
  await setup.submit();
  setup.edit({ serverName: 'haven.example' });
  assertEquals(publicMatrixUrl(setup.state), 'https://haven.example');
  setup.edit({ urlOverride: true, customUrl: 'https://matrix.haven.example' });
  await setup.submit();
  setup.edit({ username: 'mira', password: 'x', confirmation: 'y' });
  await setup.submit();
  assertEquals(state?.step, 'account');
  assertEquals(state?.error, 'Passwords do not match.');
  setup.back();
  assertEquals(setup.state.customUrl, 'https://matrix.haven.example');
  await setup.submit();
  setup.edit({ confirmation: 'x' });
  await setup.submit();
  assertEquals(setupStepLabel(setup.state), 'Step 4 of 4');
  setup.edit({ mediaGiB: '2.5', adminPort: '8015' });
  assertEquals(homeReview(setup.state), {
    matrixId: '@mira:haven.example',
    address: '127.0.0.1:8015',
    cache: '2.5 GiB',
    rooms: 'Encrypted',
    federation: 'Off',
  });
  reply({ ok: true, role: 'home', adminPort: 8015, adminBind: '127.0.0.1' });
  const handingOff = setup.submit();
  assertEquals(await probing.promise, 'http://127.0.0.1:8015/');
  assertEquals(last(), ['POST', '/api/v1/setup/home', {
    serverName: 'haven.example',
    publicUrl: 'https://matrix.haven.example',
    username: 'mira',
    password: 'x',
    mediaCacheBytes: 2.5 * 1024 ** 3,
    adminBind: '127.0.0.1',
    adminPort: 8015,
    allowUnencryptedCreation: false,
    federationEnabled: false,
  }]);
  assertEquals(destination, undefined);
  assertEquals(setup.state.password, '');
  ready.resolve();
  await handingOff;
  assertEquals(destination, 'http://127.0.0.1:8015/');
});

Deno.test('Facade setup keeps the pairing step on rejection and clears the codes on completion', async () => {
  const { api, reply, replies, last } = mockApi();
  const setup = createSetupFlow(
    api,
    { ...setupDefaults, defaultRole: 'facade' },
    'http://edge.example/',
    () => {},
    () => Promise.resolve(),
    () => {},
  );
  assertEquals(setupStepLabel(setup.state), 'Step 1 of 3');
  await setup.submit();
  setup.edit({
    facadeDomain: 'haven.example',
    facadeUrl: 'https://edge.haven.example:8443',
    acme: 'off',
  });
  reply({
    ok: true,
    facadeCode: 'communico-facade-v1:stub',
    nodeId: 'edge_1',
    facadePin: 'fixture',
  });
  await setup.submit();
  assertEquals(last(), ['POST', '/api/v1/setup/facade/prepare', {
    serverName: 'haven.example',
    url: 'https://edge.haven.example:8443',
    acme: 'off',
    linkPort: 8443,
    nodeId: 'edge_1',
  }]);
  assertEquals(setup.state.facadeCode, 'communico-facade-v1:stub');
  setup.edit({ homeCode: ' wrong ' });
  replies.push(apiError('invalid_pairing_code', 400));
  await setup.submit();
  assertEquals(setup.state.step, 'pair');
  assertEquals(setup.state.error, 'Rejected');
  assertEquals(last(), ['POST', '/api/v1/setup/facade/complete', {
    homeCode: 'wrong',
  }]);
  setup.edit({ homeCode: 'communico-home-v1:stub' });
  reply({
    ok: true,
    role: 'facade',
    message: 'Facade is live. Setup port is closing.',
  });
  await setup.submit();
  assertEquals(setup.state.step, 'live');
  assertEquals(setup.state.facadeCode, undefined);
  assertEquals(setup.state.homeCode, '');
});

Deno.test('Home pairing sheet submits a trimmed code and retains the returned restart notice', async () => {
  const { api, reply, last } = mockApi();
  const snapshot = { operations: initialOperations };
  const loaded = Promise.withResolvers<void>();
  const operations = createOperations(
    api,
    (operations) => {
      snapshot.operations = operations;
      if (operations.fleet.current && operations.fleet.tlsCurrent) {
        loaded.resolve();
      }
    },
    String,
    () => undefined,
  );
  reply({ facade: [] });
  reply({ tls: { mode: 'off', state: 'off' } });
  operations.start('facade');
  await loaded.promise;
  operations.facade.openPairing();
  await operations.facade.generateHomeCode('wrong');
  assert(snapshot.operations.pairingSheet?.error);
  const result = {
    ok: true,
    id: 'p1',
    node: 'edge_1',
    homeCode: 'communico-home-v1:stub',
    restartRequired: true,
  };
  reply(result);
  reply({ facade: [] });
  reply({ tls: { mode: 'off', state: 'off' } });
  await operations.facade.generateHomeCode(' communico-facade-v1:stub\n');
  assertEquals(snapshot.operations.pairingSheet?.reply, result);
  assertEquals(last()[0], 'GET');
  operations.facade.closePairing();
  assertEquals(snapshot.operations.pairingSheet, undefined);
  operations.stop();
});

Deno.test('operations reads coalesce invalidations and ignore superseded results', async () => {
  let view: OperationRead<string> = {};
  let requests = 0;
  const first = Promise.withResolvers<string>();
  const second = Promise.withResolvers<string>();
  const latest = Promise.withResolvers<string>();
  let firstSignal: AbortSignal | undefined;
  const read = createOperationRead<string>((next) => view = next, String);
  read.select((signal) => {
    firstSignal = signal;
    return first.promise;
  });
  read.select(() => [second.promise, latest.promise][requests++]);
  void read.refresh();
  void read.refresh();
  assert(firstSignal?.aborted);
  first.resolve('stale');
  await first.promise;
  assertEquals(view, { data: undefined, loading: true });
  second.resolve('second');
  await second.promise;
  assertEquals(requests, 2);
  assertEquals(view, { data: 'second', loading: true });
  latest.resolve('latest');
  await latest.promise;
  assertEquals(view, { data: 'latest' });
  read.clear();
  await read.refresh();
  assertEquals(view, {});
  assertEquals(requests, 2);
});

Deno.test('operations preserve wire values and expose mutation errors inline', async () => {
  const { api, last, replies, reply } = mockApi();
  let state = initialOperations;
  const operations = createOperations(
    api,
    (next) => state = next,
    String,
    () => '@alice:test',
  );
  operations.users.createUser();
  replies.push(apiError('user_exists', 409));
  const account = { username: 'lena', password: 'original', displayName: '' };
  await operations.mutation.submit(account);
  assertEquals(
    state.mutation.error,
    'That username already exists on this server.',
  );
  assertEquals(last(), ['POST', '/api/v1/users', {
    username: 'lena',
    password: 'original',
  }]);
  assertEquals(state.mutation.dialog?.title, 'Create user');
  operations.rooms.purgeRooms();
  await operations.mutation.submit({ age: 'Infinity' });
  assertEquals(
    state.mutation.error,
    'olderThanMs must be a finite non-negative number',
  );
  reply({ result: [] });
  await operations.mutation.submit({ age: '' });
  assertEquals(last(), ['POST', '/api/v1/rooms/purge', { olderThanMs: null }]);
  assertEquals(state.mutation, {});

  assertEquals(peerOverrides({ host: ' edge.test ', port: '8448' }), {
    host: 'edge.test',
    port: 8448,
  });
  assertEquals(peerOverrides({ host: ' ', port: '' }), {
    host: undefined,
    port: undefined,
  });
  assertEquals(serverKeyName('{"server_name":"edge.test"}'), 'edge.test');
  assertEquals(serverKeyName('{'), undefined);
  assertEquals(matrixDeviceIcon('Phone'), 'phone');
  assertEquals(matrixDeviceIcon(null), 'laptop');
  const intent = { what: 'invite', user_id: '@someone:test', candidates: [] };
  const row = {
    id: 'one',
    destination: 'a.test',
    addedMs: 1,
    kind: 'intent',
    eventId: null,
    intent,
    expiresMs: null,
    inflightTxn: null,
  } as const;
  assertEquals(
    outboxDestinations({ rows: [row, { ...row, id: 'two' }], statuses: [] }),
    [
      { destination: 'a.test', queued: 2 },
    ],
  );
});

const identity: SessionIdentity = {
  user: {
    userId: '@alice:example.org',
    localpart: 'alice',
    displayName: null,
    avatarUrl: null,
  },
  session: {
    id: 'our-session',
    deviceName: 'desk',
    userAgent: 'test',
    createdAtMs: 1,
    lastUsedAtMs: 2,
    expiresAtMs: 3,
  },
};
const discovery: Discovery = {
  product: 'communico',
  role: 'home',
  apiVersion: 1,
  features: ['events', 'sessions'],
  originAllowed: false,
  signIn: 'disabled',
  serverName: 'example.org',
  version: 'test',
};
const loginFields = { username: 'alice', password: 'test-password' };

Deno.test('protocol formats bytes, durations, uptime and timestamps without platform state', () => {
  assertEquals(formatBytes(0), '0 B');
  assertEquals(formatBytes(1536), '1.5 KiB');
  assertEquals(formatBytes(24_000_000_000, 'decimal'), '24 GB');
  assertEquals(formatBytes(2 ** 40), '1 TiB');
  assertEquals(formatBytes(Infinity), 'Unavailable');
  assertEquals(formatDuration(90_062_300), '1d 1h 1m 2s');
  assertEquals(formatDuration(-13_450), '-13s');
  assertEquals(formatUptime(60.4), '1m');
  assertEquals(formatUptime(0), '0s');
  assertEquals(
    formatUptimeLabel(18 * 86_400 + 4 * 3600 + 32),
    '18 days, 4 hours',
  );
  assertEquals(formatUptimeLabel(60), '1 minute');
  assertEquals(formatDuration(NaN), 'Unavailable');
  assertEquals(formatTimestamp(NaN), 'Unavailable');
  assertEquals(formatTimestamp(0, 'en-GB', 'UTC'), '1 Jan 1970, 00:00:00');
});

Deno.test('hash routes preserve Settings deep links and the event socket keeps the listener mount', () => {
  for (
    const page of [
      'overview',
      'settings',
      'users',
      'rooms',
      'reports',
      'federation',
      'facade',
      'logs',
    ] as const
  ) {
    assertEquals(parseAdminHash(routeHref(page)), { page });
  }
  assertEquals(routeHref('settings', 'media'), '#/settings?section=media');
  assertEquals(parseAdminHash('#/settings?section=media'), {
    page: 'settings',
    section: 'media',
  });
  assertEquals(
    routeHref('settings', undefined, 'pending'),
    '#/settings?filter=pending',
  );
  assertEquals(parseAdminHash(routeHref('settings', 'media', 'pending')), {
    page: 'settings',
    section: 'media',
    filter: 'pending',
  });
  assertEquals(parseAdminHash('#/bogus?section=media'), { page: 'overview' });
  assertEquals(parseAdminHash(''), { page: 'overview' });
  assertEquals(
    adminSocketUrl('https://admin.example/panel/#/logs').href,
    'wss://admin.example/panel/api/v1/events',
  );
  assertEquals(
    adminSocketUrl('http://admin.example/#/overview').href,
    'ws://admin.example/api/v1/events',
  );
});

Deno.test('Overview counts only remote and thumbnail bytes against the store volume', () => {
  const usage = { files: 1, bytes: 16 };
  const storage = {
    store: { files: 2, bytes: 24 },
    media: {
      local: usage,
      remote: { files: 1, bytes: 8 },
      thumbnail: { files: 1, bytes: 4 },
    },
    filesystem: { totalBytes: 100, freeBytes: 68, availableBytes: 64 },
    cache: { maxbytes: 0, remote: { maxbytes: 0 }, thumbnail: { maxbytes: 0 } },
  };
  assertEquals(storageFigures(storage), {
    storeBytes: 24,
    cacheBytes: 12,
    volumeBytes: 100,
  });
  assertEquals(storageFigures({ ...storage, filesystem: null }).volumeBytes, 0);
});

Deno.test('the Console ignores absent Origin on discovery and handles real mutation errors and socket revocation', async () => {
  const { api, reply, replies, calls } = mockApi();
  let socket: Parameters<OpenEventSocket>[0] | undefined;
  const admin = createAdminConsole(
    api,
    (handlers) => {
      socket = handlers;
      return () => {};
    },
    'https://admin.example',
    () => {},
  );
  try {
    admin.setRoute({ page: 'settings', section: 'media' });
    reply({ ...discovery, signIn: 'login' });
    reply({ authenticated: false, signIn: 'login' });
    await admin.start();
    assertEquals(admin.state.auth.status, 'signed-out');
    assertEquals(admin.state.signInError, undefined);

    replies.push(apiError('origin_not_allowed', 403));
    await admin.signIn(loginFields);
    assert(admin.state.signInError?.includes('https://admin.example'));
    assert(admin.state.signInError?.includes('admin.http.origins'));
    reply({ code: 'rate_limited', message: 'Try later' }, {
      status: 429,
      headers: { 'Retry-After': '30' },
    });
    await admin.signIn(loginFields);
    assertEquals(admin.state.retryAfter > 0, true);
    const total = calls.length;
    await admin.signIn(loginFields);
    assertEquals(calls.length, total);
    assertEquals(retrySeconds(20_000, 11_100), 9);
    assertEquals(retrySeconds(20_000, 20_000), 0);
  } finally {
    admin.dispose();
  }

  const current = createAdminConsole(
    api,
    (handlers) => {
      socket = handlers;
      return () => {};
    },
    'https://admin.example',
    () => {},
  );
  try {
    current.setRoute({ page: 'users' });
    reply({ ...discovery, signIn: 'login' });
    reply({ authenticated: false, signIn: 'login' });
    await current.start();
    reply(identity);
    await current.signIn(loginFields);
    assert(socket);
    socket.message('{"type":"hello","bootId":"start","heartbeatMs":25000}');
    assertEquals(current.state.connection, 'Live');
    current.setOnline(false);
    assertEquals(current.state.connection, 'Offline');
    current.setOnline(true);
    socket.close(4401);
    assertEquals(current.state.auth.status, 'signed-out');
    assertEquals(current.state.connection, 'Offline');
    assertEquals(current.state.sessions, null);
  } finally {
    current.dispose();
  }
});

Deno.test('Admin refreshes the same fleet on Overview and Status only, via events, heartbeat and reconnect', async () => {
  let socket!: Parameters<OpenEventSocket>[0];
  let reads = 0;
  let accepted = 0;
  let loaded = Promise.withResolvers<void>();
  const api = createAdminApi((path) => {
    if (path.endsWith('/discovery')) {
      return Promise.resolve(Response.json(discovery));
    }
    if (path.endsWith('/session')) {
      return Promise.resolve(
        Response.json({ authenticated: true, ...identity }),
      );
    }
    if (path.endsWith('/facade/status')) {
      reads++;
      return Promise.resolve(Response.json({
        facade: [{
          id: `grant-${reads}`,
          node: 'edge_1',
          state: 'paired',
          asOf: Date.now(),
          revision: reads,
        }],
      }));
    }
    if (path.endsWith('/facade/tls/status')) {
      return Promise.resolve(
        Response.json({ tls: { mode: 'off', state: 'off' } }),
      );
    }
    return Promise.resolve(apiError('unavailable', 503));
  });
  const admin = createAdminConsole(
    api,
    (handlers) => {
      socket = handlers;
      return () => {};
    },
    'https://admin.example',
    (state) => {
      const fleet = state.operations.fleet;
      if (
        reads > accepted && fleet.current && fleet.tlsCurrent &&
        fleet.nodes[0]?.row.id === `grant-${reads}`
      ) loaded.resolve();
    },
  );
  async function expectReading(number: number) {
    await loaded.promise;
    assertEquals(reads, number);
    assertEquals(admin.state.operations.fleet.nodes[0].row.revision, number);
    accepted = number;
    loaded = Promise.withResolvers<void>();
  }
  const hello = '{"type":"hello","bootId":"home","heartbeatMs":25000}';
  const ping = '{"type":"ping"}';
  try {
    await admin.start();
    await expectReading(1);
    socket.message(ping);
    assertEquals(reads, 1);
    socket.message(hello);
    socket.message(ping);
    await expectReading(2);
    socket.message('{"type":"changed","topics":["config"]}');
    await expectReading(3);
    admin.setRoute({ page: 'facade' });
    await expectReading(4);
    socket.message('{"type":"changed","topics":["facade"]}');
    await expectReading(5);
    admin.operations.facade.selectFacade('replication');
    socket.message(ping);
    admin.operations.facade.selectFacade('conflicts');
    socket.message(ping);
    assertEquals(reads, 5);
    admin.operations.facade.selectFacade('status');
    await expectReading(6);
    admin.setOnline(false);
    assertEquals(admin.state.operations.fleet.offline, 'Offline');
    admin.setRoute({ page: 'overview' });
    assertEquals(reads, 6);
    assert(admin.state.operations.fleet.summary.includes('connected at'));
    admin.setOnline(true);
    socket.message(hello);
    await expectReading(7);
    admin.setRoute({ page: 'users' });
    socket.message(ping);
    assertEquals(reads, 7);
    admin.setRoute({ page: 'facade' });
    await expectReading(8);
    socket.close(4401);
    assertEquals(admin.state.operations.fleet.nodes, []);
    socket.message(ping);
    assertEquals(reads, 8);
  } finally {
    admin.dispose();
  }
});

Deno.test('Admin gates backup reads by discovery and active page and puts this browser first', async () => {
  for (const enabled of [false, true]) {
    const paths: string[] = [];
    const eventRead = Promise.withResolvers<void>();
    const inactiveRead = Promise.withResolvers<void>();
    let socket!: Parameters<OpenEventSocket>[0];
    const api = createAdminApi((path) => {
      paths.push(path);
      if (path.endsWith('/backups/status') && reads() === 2) {
        eventRead.resolve();
      }
      if (
        path.endsWith('/config') && paths.filter((p) => p === path).length === 3
      ) inactiveRead.resolve();
      if (path.endsWith('/discovery')) {
        return Promise.resolve(Response.json({
          ...discovery,
          features: enabled ? ['backups', 'sessions'] : ['sessions'],
        }));
      }
      if (path.endsWith('/session')) {
        return Promise.resolve(Response.json({
          authenticated: true,
          ...identity,
        }));
      }
      if (path.endsWith('/sessions')) {
        return Promise.resolve(Response.json({
          sessions: [{ ...identity.session, id: 'another' }, identity.session],
        }));
      }
      return Promise.resolve(apiError('unavailable', 503));
    });
    const admin = createAdminConsole(
      api,
      (handlers) => {
        socket = handlers;
        return () => {};
      },
      'https://admin.example',
      () => {},
    );
    const reads = () =>
      paths.filter((path) => path.endsWith('/backups/status')).length;
    try {
      await admin.start();
      assertEquals(reads(), enabled ? 1 : 0);
      admin.openSessions();
      await admin.loadSessions();
      assertEquals(admin.state.sessions?.rows?.map((row) => row.id), [
        'our-session',
        'another',
      ]);
      socket.message('{"type":"hello","bootId":"start","heartbeatMs":25000}');
      socket.message('{"type":"changed","topics":["backups"]}');
      if (enabled) await eventRead.promise;
      assertEquals(reads(), enabled ? 2 : 0);
      admin.setRoute({ page: 'settings' });
      socket.message('{"type":"changed","topics":["config","backups"]}');
      await inactiveRead.promise;
      assertEquals(reads(), enabled ? 2 : 0);
      admin.setRoute({ page: 'backups' });
      assertEquals(reads(), enabled ? 3 : 0);
      admin.setOnline(false);
      admin.setRoute({ page: 'overview' });
      assertEquals(reads(), enabled ? 3 : 0);
      admin.setOnline(true);
      assertEquals(reads(), enabled ? 4 : 0);
    } finally {
      admin.dispose();
    }
  }
});

Deno.test('sign-in and session presentation use server codes, names and genuine device metadata', () => {
  const invalid = new AdminRequestError(401, {
    code: 'invalid_credentials',
    message: 'Rejected',
  });
  assertEquals(
    describeRequestError(invalid, 'http://localhost'),
    'Invalid username or password.',
  );
  assertEquals(sessionPresentation(identity.session), {
    mobile: false,
    label: 'desk',
  });
  const userAgent = 'Mozilla/5.0 (iPhone) Mobile/15E148 Safari/604.1';
  assertEquals(
    sessionPresentation({ ...identity.session, deviceName: '', userAgent }),
    {
      mobile: true,
      label: 'Safari on iPhone',
    },
  );
});

Deno.test('HTTP reports structured errors and Retry-After, forwards cancellation and keeps cookies same-origin', async () => {
  const { api, calls, reply, replies, last } = mockApi();
  const controller = new AbortController();
  const status: ServerStatus = {
    server: 'example.org',
    version: 'test',
    role: 'home',
    uptimeSeconds: 1,
    adminHttp: { bind: '127.0.0.1', port: 8009 },
  };
  reply({ status });
  assertEquals(await api.status(controller.signal), { status });
  assertEquals(last(), ['GET', '/api/v1/status', undefined]);
  assertEquals(calls[0].init.signal, controller.signal);
  assertEquals(calls[0].init.credentials, 'same-origin');
  assertEquals(calls[0].init.mode, 'same-origin');
  assertEquals(calls[0].init.redirect, 'error');
  assertEquals(new Headers(calls[0].init.headers).has('Authorization'), false);

  reply({
    code: 'rate_limited',
    message: 'Retry later',
    details: { retryAfterSeconds: 10 },
  }, {
    status: 429,
    headers: { 'Retry-After': '10' },
  });
  const rateError = await assertRejects(
    () => api.request('POST /session', { body: loginFields }),
    AdminRequestError,
  );
  assertEquals(rateError.code, 'rate_limited');
  assertEquals(rateError.details, { retryAfterSeconds: 10 });
  assertEquals(rateError.retryAfterSeconds, 10);
  assertEquals(retryAfter('Thu, 01 Jan 1970 00:00:15 GMT', 10_100), 5);
  assertEquals(retryAfter('Thu, 01 Jan 1970 00:00:15 GMT', 16_000), 0);
  for (const invalid of [null, '', '-1', '0.5', '9999999999999999999']) {
    assertEquals(retryAfter(invalid, 0), null);
  }
  assertEquals(
    decodeError(
      { code: 'LINK_NEW_ERROR', message: 'Refused', details: [] },
      409,
    ),
    {
      code: 'LINK_NEW_ERROR',
      message: 'Refused',
    },
  );
  replies.push(new Response('<html>unavailable</html>', { status: 502 }));
  const proxyError = await assertRejects(
    () => api.storage(),
    AdminRequestError,
  );
  assertEquals(proxyError.code, 'http_error');
  assertEquals(proxyError.status, 502);
  controller.abort();
  await assertRejects(() => api.status(controller.signal), DOMException);
  await assertRejects(() =>
    api.request('DELETE /sessions/:id', {
      params: { id: '..' },
    }), TypeError);
  assertEquals(await api.request('DELETE /session'), undefined);
  assertEquals(
    adminUrl('/api/v1/session', 'https://example.org/console/#/overview').href,
    'https://example.org/console/api/v1/session',
  );
});

Deno.test('auth reads discovery and session, uses cookie login, refreshes 401 and handles 4401', async () => {
  const { api, reply, replies, last } = mockApi();
  const auth = createAuthStore(api);
  const states: string[] = [];
  const unsubscribe = auth.subscribe((state) => states.push(state.status));
  reply(discovery);
  reply({ authenticated: false, signIn: 'disabled' });
  assertEquals(await auth.load(), {
    status: 'signed-out',
    discovery,
    signIn: 'disabled',
    reason: null,
  });
  replies.push(apiError('invalid_credentials', 401));
  await assertRejects(() => auth.signIn(loginFields), AdminRequestError);
  assertEquals(last(), ['POST', '/api/v1/session', {
    ...loginFields,
    use: 'cookie',
  }]);
  assertEquals(states, ['signed-out']);

  reply(identity, { status: 201 });
  assertEquals(await auth.signIn(loginFields), {
    status: 'signed-in',
    discovery,
    ...identity,
  });
  reply({ sessions: [identity.session] });
  assertEquals(await auth.sessions(), { sessions: [identity.session] });
  await auth.revokeSession('other/id');
  assertEquals(last(), ['DELETE', '/api/v1/sessions/other%2Fid', undefined]);

  replies.push(apiError('unauthenticated', 401));
  await assertRejects(() => api.status(), AdminRequestError);
  assertEquals(auth.state, {
    status: 'signed-out',
    discovery,
    signIn: 'login',
    reason: 'session-ended',
  });
  replies.push(apiError('admin_disabled', 403));
  await assertRejects(() => auth.signIn(loginFields), AdminRequestError);
  const disabled = auth.state;
  assert(disabled.status === 'signed-out');
  assertEquals(disabled.signIn, 'disabled');

  reply(discovery);
  reply({ authenticated: true, ...identity });
  await auth.load();
  auth.sessionEnded();
  assertEquals(auth.state.status, 'signed-out');
  reply(identity);
  await auth.signIn(loginFields);
  await auth.revokeSession(identity.session.id);
  assertEquals(last(), ['DELETE', '/api/v1/session', undefined]);
  assertEquals(auth.state, {
    status: 'signed-out',
    discovery,
    signIn: 'login',
    reason: 'manual',
  });
  unsubscribe();
  auth.dispose();
});

Deno.test('a stale 401 from an older session cannot sign out a newer session', async () => {
  const { api, reply, replies } = mockApi();
  const auth = createAuthStore(api);
  reply(identity);
  await auth.signIn(loginFields);
  const delayed = Promise.withResolvers<Response>();
  replies.push(delayed.promise);
  const rejected = assertRejects(() => api.storage(), AdminRequestError);
  await auth.signOut();
  reply({ ...identity, session: { ...identity.session, id: 'new' } });
  await auth.signIn(loginFields);
  delayed.resolve(apiError('unauthenticated', 401));
  await rejected;
  assert(auth.state.status === 'signed-in');
  assertEquals(auth.state.session.id, 'new');
  auth.dispose();
});

function eventHarness(options: {
  onBoot?(bootId: string): void;
  onSessionEnded?(): void;
  checkSession?(): Promise<boolean>;
} = {}) {
  type Handlers = Parameters<OpenEventSocket>[0];
  const sockets: Handlers[] = [];
  const tasks = new Set<{ callback: () => void; delay: number }>();
  const boots: string[] = [];
  const changes: string[][] = [];
  const notices: string[] = [];
  const stream = createEventStream({
    open(handlers) {
      sockets.push(handlers);
      return function disconnect() {
        notices.push('close');
      };
    },
    onBoot(id) {
      boots.push(id);
      options.onBoot?.(id);
    },
    onChanged(topics) {
      changes.push([...topics]);
    },
    onReconnect() {
      notices.push('reconnect');
    },
    onSessionEnded() {
      notices.push('session-ended');
      options.onSessionEnded?.();
    },
    checkSession: options.checkSession,
    schedule(callback, delay) {
      const task = { callback, delay };
      tasks.add(task);
      return function cancel() {
        tasks.delete(task);
      };
    },
  });
  function run(delay: number) {
    const task = [...tasks].find((task) => task.delay === delay);
    assert(task, `Expected a scheduled callback at delay ${delay}`);
    tasks.delete(task);
    task.callback();
  }
  function frame(data: unknown) {
    sockets.at(-1)!.message(JSON.stringify(data));
  }
  function hello(bootId: string) {
    frame({ type: 'hello', bootId, heartbeatMs: 25_000 });
  }
  function close(code: number) {
    sockets.at(-1)!.close(code);
  }
  return {
    stream,
    sockets,
    tasks,
    boots,
    changes,
    notices,
    run,
    frame,
    hello,
    close,
  };
}

Deno.test('events require hello, coalesce topics, cap reconnects and stop permanently on 4401', async () => {
  const { api, reply } = mockApi();
  const auth = createAuthStore(api);
  reply(identity);
  await auth.signIn(loginFields);
  const {
    stream,
    sockets,
    tasks,
    boots,
    changes,
    notices,
    run,
    frame,
    hello,
    close,
  } = eventHarness({ onSessionEnded: auth.sessionEnded });
  assertEquals(decodeEventFrame('not JSON'), null);
  assertEquals(
    decodeEventFrame('{"type":"hello","heartbeatMs":0,"bootId":"boot"}'),
    null,
  );
  assertEquals(decodeEventFrame('{"type":"ping"}'), { type: 'ping' });
  stream.start();
  assertEquals(stream.state.status, 'connecting');
  frame({ type: 'changed', topics: ['config'] });
  assertEquals(changes, []);
  hello('boot-one');
  frame({ type: 'ping' });
  frame({ type: 'changed', topics: ['config', 'users', 1, 'future'] });
  frame({ type: 'changed', topics: ['users', 'rooms'] });
  run(150);
  assertEquals(changes, [['config', 'users', 'rooms']]);
  assertEquals(boots, ['boot-one']);

  close(1001);
  assertEquals(stream.state.status, 'reconnecting');
  for (const delay of [1000, 2000, 4000, 8000, 15_000]) {
    run(delay);
    close(1006);
  }
  run(15_000);
  hello('boot-one');
  assertEquals(boots, ['boot-one']);
  assertEquals(notices.at(-1), 'reconnect');
  close(1006);
  run(1000);
  hello('boot-two');
  sockets[0].close(4401);
  assertEquals(auth.state.status, 'signed-in');
  close(4401);
  assertEquals(stream.state.status, 'stopped');
  assertEquals(tasks.size, 0);
  assertEquals(notices.at(-1), 'session-ended');
  assertEquals(boots, ['boot-one', 'boot-two']);
  assertEquals(auth.state.status, 'signed-out');
  auth.dispose();
});

Deno.test('events reconnect when the hello or subsequent heartbeat stops', () => {
  const { stream, run, hello, frame, sockets, tasks } = eventHarness();
  stream.start();
  run(50_000);
  run(1000);
  assertEquals(sockets.length, 2);
  hello('boot');
  frame({ type: 'ping' });
  assertEquals(tasks.size, 1);
  run(50_000);
  assertEquals(stream.state.status, 'reconnecting');
  stream.stop();
  assertEquals(tasks.size, 0);
});

function setting(overrides: Partial<Setting> = {}): Setting {
  return {
    key: 'media.cache.maxbytes',
    type: 'int',
    apply: 'live',
    section: 'media.cache',
    description: 'Maximum cache bytes',
    env: 'COMMUNICO_MEDIA_CACHE_MAXBYTES',
    secret: false,
    value: 0,
    savedValue: 0,
    min: 0,
    source: 'defaults',
    savedSource: 'defaults',
    ...overrides,
  } as Setting;
}

function configFixture(
  settings: Setting[],
  revision = 'revision-1',
): SettingsView {
  const pendingRestart = ['server.port'].filter((key) =>
    settings.some((leaf) => leaf.key === key && leaf.value !== leaf.savedValue)
  );
  return {
    settings,
    revision,
    pendingRestart,
    restartRequired: pendingRestart.length !== 0,
    lastReloadError: null,
  };
}

Deno.test('settings filter every documented leaf using server metadata', () => {
  const leaves = CONFIG_LEAVES.map(function fixture(leaf): Setting {
    const { type, secret, ...meta } = configLeafMeta(leaf);
    const shared = {
      ...meta,
      key: leaf.key,
      env: `COMMUNICO_${leaf.key.replaceAll('.', '_').toUpperCase()}`,
      source: 'defaults',
      savedSource: 'defaults',
    } as const;
    if (secret) {
      return {
        ...shared,
        type: 'string',
        secret: true,
        value: null,
        savedValue: null,
        isSet: false,
      };
    }
    switch (type) {
      case 'int':
        return { ...shared, type, secret, value: 0, savedValue: 0 };
      case 'bool':
        return { ...shared, type, secret, value: false, savedValue: false };
      case 'list':
        return { ...shared, type, secret, value: [], savedValue: [] };
      case 'string':
        return { ...shared, type, secret, value: '', savedValue: '' };
    }
  });
  const view = configFixture(leaves);
  assertEquals(leaves.length, 162);
  const sections = settingSections(view);
  assertEquals(sections.includes('media.cache'), false);
  assertEquals(sections.includes('wellknown'), true);
  assertEquals(
    sections.flatMap((section) =>
      filterSettings(view, { section }).map((leaf) => leaf.key)
    ).sort(),
    leaves.map((leaf) => leaf.key).sort(),
  );
  assertEquals(filterSettings(view).length, 162);
  assertEquals(
    filterSettings(view, { apply: 'unused' }).map((leaf) => leaf.key),
    ['facade.replicaterooms', 'facade.mailboxmaxagedays'],
  );
  const matches = filterSettings(view, {
    section: 'media.cache',
    query: 'MAXBYTES cap',
  });
  assertEquals(matches.map((leaf) => leaf.key), ['media.cache.maxbytes']);
  assertEquals(
    filterSettings(view, { section: 'media' }).map(({ key }) => key),
    leaves.filter(({ key }) => key.startsWith('media.')).map(({ key }) => key),
  );
  const port = setting({
    key: 'server.port',
    section: 'server',
    apply: 'restart',
    value: 8008,
    savedValue: 8009,
    savedSource: 'config',
  });
  const pending = configFixture([setting(), port]);
  assertEquals(
    filterSettings(pending, { pendingRestart: true, overridesOnly: true }),
    [port],
  );
  assertEquals(
    filterSettings(pending, { overridesOnly: true, apply: 'live' }),
    [],
  );
});

Deno.test('settings presentation prioritizes the featured rows and redacts secret actions', () => {
  const root = setting({ key: 'media.root' });
  const cap = setting({
    unit: 'bytes',
    description: 'Cache cap; 0 is unlimited.',
  });
  assertEquals(featuredSettings([root, cap]), [cap, root]);
  assertEquals(settingLabel(cap), 'Cache limit');
  assertEquals(sectionLabel('turn'), 'TURN');
  assertEquals(zeroMeansUnlimited(cap), true);
  assertEquals(
    formatSettingEdit({ key: 'turn.secret', action: 'replace-secret' }),
    'Replace secret',
  );
  assertEquals(
    formatSettingEdit({
      key: 'admin.users',
      action: 'set',
      value: ['@alice:example.org'],
    }),
    'Set to ["@alice:example.org"]',
  );
});

Deno.test('numeric and list editors keep raw text separate from exactly what Save sends', async () => {
  const { api, reply, last } = mockApi();
  const settings = createSettingsStore(api);
  const cap = setting({ max: 8192 });
  const list = setting({
    key: 'push.cacerts',
    type: 'list',
    value: [],
    savedValue: [],
  });
  const view = configFixture([cap, list]);
  reply(view);
  await settings.refresh();
  settings.stageText(cap.key, '4096');
  settings.stageText(cap.key, '8193');
  settings.stageText(list.key, '/etc/a.pem\n\n/etc/b,c.pem\n');
  assertEquals(settings.diff(), [{
    key: list.key,
    action: 'set',
    value: ['/etc/a.pem', '/etc/b,c.pem'],
  }]);
  assertEquals(settings.textEdits.get(cap.key), {
    text: '8193',
    error: `${cap.key}: Enter a whole number (minimum 0, maximum 8192).`,
  });
  await assertRejects(() => settings.save(), Error, 'Correct invalid settings');
  settings.stageText(cap.key, '');
  assertEquals(
    settings.textEdits.get(cap.key)?.error,
    `${cap.key}: Enter a whole number.`,
  );
  settings.stageText(cap.key, '8192');
  reply(view);
  await settings.save();
  assertEquals(last(), ['PATCH', '/api/v1/config', {
    expectedRevision: view.revision,
    changes: { [list.key]: ['/etc/a.pem', '/etc/b,c.pem'], [cap.key]: 8192 },
  }]);
  assertEquals(settings.textEdits.size, 0);
  settings.stageText(cap.key, '42');
  settings.discard();
  assertEquals(settings.diff(), []);
  assertEquals(settings.textEdits.size, 0);
});

Deno.test('the list editor preserves commas, spaces, quoted values and line breaks', async () => {
  const { api, reply } = mockApi();
  const settings = createSettingsStore(api);
  const items = ['a,b', '  spaced  ', 'a\nb', '', '"literal quotes"'];
  const value = [...items, '/etc/new.pem'];
  const settingList = setting({
    key: 'push.cacerts',
    type: 'list',
    value: items,
    savedValue: items,
    source: 'config',
    savedSource: 'config',
  });
  reply(configFixture([settingList]));
  await settings.refresh();
  settings.stageText(settingList.key, formatSettingList(items));
  assertEquals(settings.diff(), []);
  settings.stageText(
    settingList.key,
    `${formatSettingList(items)}\n/etc/new.pem`,
  );
  assertEquals(settings.diff(), [{
    key: settingList.key,
    action: 'set',
    value,
  }]);
  settings.stageText(settingList.key, '"unterminated');
  assertEquals(
    settings.textEdits.get(settingList.key)?.error,
    `${settingList.key}: Check the quoted list item.`,
  );
  assertEquals(settings.diff(), []);
});

Deno.test('settings coalesces live invalidations during writes and reports authoritative reload problems', async () => {
  const { api, calls, replies, reply } = mockApi();
  const cap = setting();
  const initial = configFixture([cap]);
  let latest!: SettingsState;
  let observe: ((state: SettingsState) => void) | undefined;
  const workflow = createSettingsView(api, (state) => {
    latest = state;
    observe?.(state);
  }, (error) => (error as Error).message);
  function waitFor(predicate: (state: SettingsState) => boolean) {
    const { promise, resolve } = Promise.withResolvers<void>();
    observe = (state) => {
      if (predicate(state)) resolve();
    };
    return promise;
  }
  reply(initial);
  const started = waitFor((state) => state.view !== null && !state.request);
  workflow.start();
  await started;
  workflow.stage(cap.key, 4096);
  const write = Promise.withResolvers<Response>();
  replies.push(write.promise);
  const saved = workflow.save();
  workflow.refresh();
  workflow.refresh();
  assertEquals(calls.map(({ method }) => method), ['GET', 'PATCH']);
  const active = {
    ...cap,
    source: 'config',
    savedSource: 'config',
    value: 4096,
    savedValue: 4096,
  } as Setting;
  const next = configFixture([active], 'revision-2');
  reply(next);
  const refreshed = waitFor((state) => calls.length === 3 && !state.request);
  write.resolve(Response.json(next));
  await saved;
  await refreshed;
  assertEquals(latest.diff, []);
  const problems = ['media.cache.maxbytes must be an integer'];
  reply({
    code: 'invalid_config',
    message: 'Invalid configuration',
    details: { problems },
  }, { status: 400 });
  reply({ ...next, lastReloadError: { ok: false, atMs: 10, problems } });
  const reloaded = waitFor((state) =>
    !!state.view?.lastReloadError && !state.request
  );
  await workflow.reload();
  await reloaded;
  assertEquals(latest.view?.lastReloadError?.problems, problems);
  assertEquals(latest.error, undefined);
  assertEquals(calls.map(({ method, path }) => [method, path]), [
    ['GET', '/api/v1/config'],
    ['PATCH', '/api/v1/config'],
    ['GET', '/api/v1/config'],
    ['POST', '/api/v1/config/reload'],
    ['GET', '/api/v1/config'],
  ]);
  workflow.clear();
});

Deno.test('settings rejects the newly environment-locked edit and keeps the other draft', async () => {
  const { api, reply } = mockApi();
  const cap = setting();
  const other = setting({ key: 'media.maxbytes' });
  const ready = Promise.withResolvers<void>();
  const refreshed = Promise.withResolvers<void>();
  let latest!: SettingsState;
  const workflow = createSettingsView(api, (state) => {
    latest = state;
    if (state.view?.revision === 'revision-1' && !state.request) {
      ready.resolve();
    }
    if (state.view?.revision === 'revision-2' && !state.request) {
      refreshed.resolve();
    }
  }, (error) => (error as Error).message);
  reply(configFixture([cap, other]));
  workflow.start();
  await ready.promise;
  workflow.stage(cap.key, 4096);
  workflow.stage(other.key, 8192);
  const message = `${cap.key} is set by ${cap.env}`;
  reply({
    code: 'env_overridden',
    message,
    details: { key: cap.key, env: cap.env },
  }, {
    status: 409,
  });
  reply(configFixture([
    {
      ...cap,
      value: 1024,
      savedValue: 1024,
      source: 'env',
      savedSource: 'env',
    } as Setting,
    other,
  ], 'revision-2'));
  await workflow.save();
  await refreshed.promise;
  assertEquals(latest.error?.message, message);
  assertEquals(latest.error?.key, cap.key);
  assertEquals(latest.view?.settings[0].source, 'env');
  assertEquals(latest.diff, [{ key: other.key, action: 'set', value: 8192 }]);
  workflow.clear();
});

Deno.test('settings stage typed edits and expose a redacted diff before saving the expected revision', async () => {
  const { api, reply, last } = mockApi();
  const settings = createSettingsStore(api);
  const max = setting();
  const port = setting({
    key: 'server.port',
    section: 'server',
    apply: 'restart',
    value: 8008,
    savedValue: 8008,
    savedSource: 'config',
    min: 1,
    max: 65535,
  });
  const secret = setting({
    key: 'turn.secret',
    type: 'string',
    secret: true,
    value: null,
    savedValue: null,
    isSet: true,
    source: 'config',
    savedSource: 'config',
  });
  const locked = setting({
    key: 'media.cache.remote.maxbytes',
    source: 'env',
    savedSource: 'env',
  });
  const addresses = setting({
    key: 'admin.http.origins',
    type: 'list',
    value: ['https://home.example'],
    savedValue: ['https://home.example'],
    source: 'config',
    savedSource: 'config',
  });
  const role = setting({
    key: 'server.role',
    type: 'string',
    value: 'home',
    savedValue: 'home',
    allowed: ['home', 'facade'],
  });
  const enabled = setting({
    key: 'federation.enabled',
    type: 'bool',
    value: true,
    savedValue: true,
  });
  const view = configFixture([
    max,
    port,
    secret,
    locked,
    addresses,
    role,
    enabled,
  ]);
  reply(view);
  await settings.refresh();
  assertEquals((await settings.save()).status, 'unchanged');
  assertThrows(() => settings.stage(locked.key, null), TypeError);
  assertThrows(() => settings.stage(max.key, '5'), TypeError);
  assertThrows(
    () => settings.stage(max.key, Number.MAX_SAFE_INTEGER + 1),
    TypeError,
  );
  assertThrows(() => settings.stage(port.key, 65_536), RangeError);
  assertThrows(() => validateSetting(role, 'other'), RangeError);
  assertThrows(() => validateSetting(enabled, 1), TypeError);
  assertThrows(() => validateSetting(addresses, true), TypeError);
  settings.stage(addresses.key, ['https://home.example']);
  assertEquals(settings.diff(), []);
  settings.stage(max.key, 4096);
  settings.stage(port.key, null);
  settings.stage(secret.key, '');
  assertEquals(settings.diff().at(-1), {
    key: secret.key,
    action: 'clear-secret',
  });
  settings.stage(secret.key, 'new-test-secret');
  settings.stage(enabled.key, false);
  settings.unstage(enabled.key);
  const additionalOrigins = ['https://one.example'];
  settings.stage(addresses.key, additionalOrigins);
  additionalOrigins.push('https://two.example');
  assertEquals(settings.diff(), [
    { key: max.key, action: 'set', value: 4096 },
    { key: port.key, action: 'reset' },
    { key: secret.key, action: 'replace-secret' },
    { key: addresses.key, action: 'set', value: ['https://one.example'] },
  ]);
  const saved = configFixture([
    setting({ value: 4096, savedValue: 4096, savedSource: 'config' }),
  ], 'revision-2');
  reply(saved);
  assertEquals(await settings.save(), { status: 'saved', view: saved });
  assertEquals(last(), ['PATCH', '/api/v1/config', {
    expectedRevision: view.revision,
    changes: {
      [max.key]: 4096,
      [port.key]: null,
      [secret.key]: 'new-test-secret',
      [addresses.key]: ['https://one.example'],
    },
  }]);
  assertEquals(settings.diff(), []);
});

Deno.test('settings 409 retains only non-conflicting edits for review, without an automatic retry', async () => {
  const { api, calls, reply, replies, last } = mockApi();
  const settings = createSettingsStore(api);
  const limit = setting();
  const port = setting({ key: 'server.port', value: 8008, savedValue: 8008 });
  const secret = setting({
    key: 'turn.secret',
    type: 'string',
    secret: true,
    value: null,
    savedValue: null,
    isSet: true,
  });
  const original = configFixture([limit, port, secret]);
  const changed = configFixture([
    limit,
    { ...port, savedValue: 8118 } as Setting,
    secret,
  ], 'revision-2');
  reply(original);
  await settings.refresh();
  settings.stage(limit.key, 512);
  settings.stage(port.key, 8009);
  settings.stage(secret.key, 'replacement');
  replies.push(apiError('config_conflict', 409));
  reply(changed);
  assertEquals(await settings.save(), {
    status: 'conflict',
    view: changed,
    conflictingKeys: [port.key, secret.key],
  });
  assertEquals(last(), ['GET', '/api/v1/config', undefined]);
  assertEquals(calls.map((call) => call.method), ['GET', 'PATCH', 'GET']);
  assertEquals(settings.diff(), [{
    key: limit.key,
    action: 'set',
    value: 512,
  }]);
  reply(changed);
  await settings.save();
  assertEquals(last(), ['PATCH', '/api/v1/config', {
    expectedRevision: 'revision-2',
    changes: { [limit.key]: 512 },
  }]);
  reply(changed);
  await settings.reload();
  assertEquals(last(), ['POST', '/api/v1/config/reload', undefined]);
});

function notice(seq: number): LogEntry {
  return {
    seq,
    atMs: seq,
    level: 'info',
    source: 'server',
    message: 'Test notice',
  };
}

Deno.test('log level and source filters intersect without changing order or the original tail', () => {
  const first = notice(1);
  const second: LogEntry = { ...notice(2), level: 'warn', source: 'config' };
  const third: LogEntry = { ...notice(3), source: 'admin-auth' };
  const log = [first, second, third];
  assertEquals(filterLogs(log, { level: 'info', source: '' }), [first, third]);
  assertEquals(filterLogs(log, { level: 'warn', source: 'config' }), [second]);
  assertEquals(filterLogs(log, { level: 'warn', source: 'admin-auth' }), []);
  assertEquals(filterLogs(log, { level: '', source: '' }), log);
});

Deno.test('log polling tails the cursor, detects gaps and discards an old-boot response', async () => {
  const { api, replies, reply, last } = mockApi();
  const logs = createLogTail(api);
  const { stream, run, hello, close } = eventHarness({
    onBoot: logs.setBootId,
  });
  stream.start();
  hello('first');
  reply({ entries: [notice(5)], nextAfter: 5, droppedBefore: 5 });
  await logs.poll(undefined, 25);
  assertEquals(last(), ['GET', '/api/v1/logs?after=0&limit=25', undefined]);
  assertEquals(logs.state.gap, true);
  const stale = Promise.withResolvers<Response>();
  replies.push(stale.promise);
  const oldPoll = logs.poll();
  assertEquals(last(), ['GET', '/api/v1/logs?after=5', undefined]);
  close(1001);
  run(1000);
  hello('second');
  reply({ entries: [notice(1)], nextAfter: 1, droppedBefore: null });
  await logs.poll();
  assertEquals(last(), ['GET', '/api/v1/logs?after=0', undefined]);
  stale.resolve(
    Response.json({ entries: [notice(6)], nextAfter: 6, droppedBefore: 5 }),
  );
  await oldPoll;
  assertEquals(logs.state, {
    bootId: 'second',
    entries: [notice(1)],
    nextAfter: 1,
    droppedBefore: null,
    gap: false,
  });
  stream.stop();
});

Deno.test('warnings dismiss then refresh the current occurrence', async () => {
  const { api, reply, replies, calls } = mockApi();
  const warnings = createWarningsClient(api);
  const active: AdminWarning = {
    id: 'media_cache_unlimited',
    fingerprint: '0:0:0',
    message: 'Uncapped',
    settings: [],
  };
  reply({ warnings: [active] });
  assertEquals(await warnings.list(), { warnings: [active] });
  replies.push(new Response(null, { status: 204 }));
  const changed = { ...active, fingerprint: '0:0:64' };
  reply({ warnings: [changed] });
  assertEquals(await warnings.dismiss(active.id), { warnings: [changed] });
  assertEquals(calls.map(({ method, path }) => [method, path]), [
    ['GET', '/api/v1/warnings'],
    ['POST', '/api/v1/warnings/media_cache_unlimited/dismiss'],
    ['GET', '/api/v1/warnings'],
  ]);
});

Deno.test('users and devices encode exact identifiers and preserve false and zero options', async () => {
  const { api, calls } = mockApi();
  const users = createUsersClient(api);
  const id = '@pat/ops:example.org';
  await users.list({
    search: 'Pat Ops',
    includeDeactivated: false,
    offset: 0,
    limit: 50,
  });
  await users.create({
    username: 'pat',
    password: 'test-password',
    displayName: 'Pat',
  });
  await users.get(id);
  await users.resetPassword(id, {
    password: 'different-password',
    logoutDevices: false,
  });
  await users.deactivate(id, false);
  await users.devices(id);
  await users.revokeDevice(id, 'phone/1');
  assertEquals(calls.map(({ method, path, body }) => [method, path, body]), [
    [
      'GET',
      '/api/v1/users?search=Pat+Ops&includeDeactivated=false&offset=0&limit=50',
      undefined,
    ],
    ['POST', '/api/v1/users', {
      username: 'pat',
      password: 'test-password',
      displayName: 'Pat',
    }],
    ['GET', '/api/v1/users/%40pat%2Fops%3Aexample.org', undefined],
    ['POST', '/api/v1/users/%40pat%2Fops%3Aexample.org/password', {
      password: 'different-password',
      logoutDevices: false,
    }],
    ['POST', '/api/v1/users/%40pat%2Fops%3Aexample.org/deactivate', {
      erase: false,
    }],
    ['GET', '/api/v1/users/%40pat%2Fops%3Aexample.org/devices', undefined],
    [
      'DELETE',
      '/api/v1/users/%40pat%2Fops%3Aexample.org/devices/phone%2F1',
      undefined,
    ],
  ]);
});

Deno.test('federation client covers blocks, peers, pending, keys and outbox routes', async () => {
  const { api, calls } = mockApi();
  const fed = createFederationClient(api);
  const name = 'peer.example:8448';
  const peer = { name, trust: 'ca' as const, host: null, port: 8448 };
  await fed.blocks();
  await fed.saveBlock('*.blocked', 'test');
  await fed.removeBlock('p/r');
  await fed.peers();
  await fed.savePeer(peer);
  await fed.removePeer(name);
  await fed.pending();
  await fed.approve(name, { host: 'edge.example', port: 8448 });
  await fed.reject(name, true);
  await fed.keys(name);
  await fed.forgetKeys(name);
  await fed.acceptKeys(name);
  await fed.outbox(name);
  await fed.retry(name);
  await fed.prune(name);
  const encoded = 'peer.example%3A8448';
  assertEquals(
    calls.map((
      { method, path, body },
    ) => [method, path.slice('/api/v1/federation'.length), body]),
    [
      ['GET', '/blocks', undefined],
      ['POST', '/blocks', { pattern: '*.blocked', note: 'test' }],
      ['DELETE', '/blocks/p%2Fr', undefined],
      ['GET', '/peers', undefined],
      ['POST', '/peers', peer],
      ['DELETE', `/peers/${encoded}`, undefined],
      ['GET', '/pending', undefined],
      ['POST', `/pending/${encoded}/approve`, {
        host: 'edge.example',
        port: 8448,
      }],
      ['POST', `/pending/${encoded}/reject`, { block: true }],
      ['GET', `/keys?name=${encoded}`, undefined],
      ['POST', `/keys/${encoded}/forget`, undefined],
      ['POST', `/keys/${encoded}/accept`, undefined],
      ['GET', `/outbox?destination=${encoded}`, undefined],
      ['POST', `/outbox/${encoded}/retry`, undefined],
      ['POST', `/outbox/${encoded}/prune`, undefined],
    ],
  );
});

Deno.test('rooms, reports, facade and TLS use the documented query and mutation shapes', async () => {
  const { api, calls } = mockApi();
  const rooms = createRoomsClient(api);
  const facade = createFacadeClient(api);
  await rooms.list(true);
  await rooms.drop('!room/id:example.org');
  await rooms.purge(null);
  await rooms.reports({ status: 'open', kind: 'event', after: 12, limit: 100 });
  await rooms.resolveReport(12, 'Resolved');
  await facade.status();
  await facade.replication(['room:!id', 'public:@admin:example']);
  await facade.conflicts({
    kind: 'account-data',
    localpart: 'alice',
    roomId: '!room:id',
    type: 'm.tag',
  });
  await facade.revoke('pairing');
  await facade.tlsStatus();
  await facade.rotateTls();
  assertEquals(
    calls.map((
      { method, path, body },
    ) => [method, path.slice('/api/v1'.length), body]),
    [
      ['GET', '/rooms?purgeable=true', undefined],
      ['POST', '/rooms/!room%2Fid%3Aexample.org/drop', undefined],
      ['POST', '/rooms/purge', { olderThanMs: null }],
      ['GET', '/reports?status=open&kind=event&after=12&limit=100', undefined],
      ['POST', '/reports/12/resolve', { resolution: 'Resolved' }],
      ['GET', '/facade/status', undefined],
      [
        'GET',
        '/facade/replication?scopes=room%3A%21id%2Cpublic%3A%40admin%3Aexample',
        undefined,
      ],
      [
        'GET',
        '/facade/conflicts?kind=account-data&localpart=alice&roomId=%21room%3Aid&type=m.tag',
        undefined,
      ],
      ['POST', '/facade/revoke', { pairing: 'pairing' }],
      ['GET', '/facade/tls/status', undefined],
      ['POST', '/facade/tls/rotate', undefined],
    ],
  );
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    assertThrows(() => rooms.purge(bad), RangeError);
  }
});

Deno.test('auth keeps active sign-in on stale 401 and does not mask 401 after same-session refresh', async () => {
  const { api, replies, reply } = mockApi();
  const auth = createAuthStore(api);
  const active = {
    authenticated: true,
    user: {
      userId: '@admin:example.org',
      localpart: 'admin',
      displayName: 'Admin',
      avatarUrl: null,
    },
    session: {
      id: 'sess-1',
      deviceName: 'Browser',
      userAgent: 'Test',
      createdAtMs: 1,
      lastUsedAtMs: 2,
      expiresAtMs: 9999,
      isCurrent: true,
    },
    serverName: 'example.org',
    version: '0.1.0-dev',
  };
  const disc = {
    product: 'communico',
    version: '0.1.0-dev',
    apiVersion: 1,
    features: ['sessions'],
    serverName: 'example.org',
    role: 'home',
    originAllowed: false,
    signIn: 'login',
  };
  reply(disc);
  reply(active);
  await auth.load();
  assertEquals(auth.state.status, 'signed-in');

  // Start an authenticated read, refresh the SAME session, then let the read 401.
  const pendingRead = Promise.withResolvers<Response>();
  replies.push(pendingRead.promise);
  const readPromise = api.request('GET /status');
  reply(disc);
  reply(active);
  await auth.load();
  pendingRead.resolve(apiError('unauthenticated', 401));
  await assertRejects(() => readPromise);
  assertEquals(auth.state.status, 'signed-out');

  // A stale 401 arriving while signIn() is in flight must not cancel the new session.
  const pendingLogin = Promise.withResolvers<Response>();
  replies.push(pendingLogin.promise);
  const signInPromise = auth.signIn({ username: 'admin', password: 'secret' });
  auth.sessionEnded();
  pendingLogin.resolve(
    Response.json({
      user: active.user,
      session: { ...active.session, id: 'sess-2' },
    }, { status: 201 }),
  );
  await signInPromise;
  assertEquals(auth.state.status, 'signed-in');
  if (auth.state.status === 'signed-in') {
    assertEquals(auth.state.session.id, 'sess-2');
  }
});

Deno.test('event stream checks session and ends on expired handshake close 1006', async () => {
  let ended = 0;
  let checks = 0;
  const { stream, close } = eventHarness({
    checkSession: () => {
      checks++;
      return Promise.resolve(false);
    },
    onSessionEnded: () => {
      ended++;
    },
  });
  stream.start();
  close(1006);
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(checks, 1);
  assertEquals(ended, 1);
  assertEquals(stream.state.status, 'stopped');
});
