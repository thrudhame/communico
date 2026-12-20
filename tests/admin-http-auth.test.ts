import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertThrows,
} from '@std/assert';
import { eventClient } from '#tests/helpers/admin-events.ts';
import { bounded } from '#tests/helpers/server-process.ts';
import { AdminEventBus } from '#engine/admin/events.ts';
import { AdminHttpError } from '#engine/admin/errors.ts';
import {
  LoginRateLimiter,
  rateLimitAddressKey,
} from '#engine/admin/login-rate.ts';
import {
  AdminRemovalRevoker,
  authenticateAdminSession,
  createAdminSession,
  normalizeAdminLoginUser,
  pruneExpiredAdminSessions,
} from '#engine/admin/sessions.ts';
import { config, setConfigForTests } from '#engine/config.ts';
import { hashToken } from '#engine/tenant/auth.ts';
import {
  buildSessionCookie,
  extractBearer,
  extractSessionToken,
} from '#root/api/admin-http/auth.ts';
import { adminHttpError } from '#root/api/admin-http/errors.ts';
import { AdminError } from '#root/api/admin/protocol.ts';
import { createAdminHttpHandler } from '#root/api/admin-http/index.ts';
import { enforceOrigin, isAllowedOrigin } from '#root/api/admin-http/origin.ts';
import { startHttp } from '#tests/http-app.ts';

const ORIGIN = 'https://admin.example';
const ADMIN = { username: 'alice', password: 'alice-secret' };

Deno.test('admin auth parses local and full usernames without accepting remote MXIDs', () => {
  const server = '[::1]:8008';
  const expected = { userId: `@alice:${server}`, localpart: 'alice' };
  assertEquals(normalizeAdminLoginUser('Alice', server), expected);
  assertEquals(normalizeAdminLoginUser(`@alice:${server}`, server), expected);
  for (
    const username of [
      '',
      '@alice',
      '@:example',
      '@alice:example',
      'alice:8008',
    ]
  ) {
    assertEquals(normalizeAdminLoginUser(username, server), null);
  }
});

Deno.test('explicit authorization wins over cookies and only HTTPS cookies are Secure', () => {
  const headers = { Cookie: 'other=ignored; communico_admin_session=cookie' };
  const request = new Request(ORIGIN, { headers });
  assertEquals(extractSessionToken(request), 'cookie');
  for (const authorization of ['Basic token', 'Bearer first second', '']) {
    const invalid = new Request(ORIGIN, {
      headers: { ...headers, authorization },
    });
    assertEquals(extractBearer(invalid), null);
    assertEquals(extractSessionToken(invalid), null);
  }
  assertEquals(
    extractSessionToken(
      new Request(ORIGIN, {
        headers: { ...headers, Authorization: 'bEaReR explicit' },
      }),
    ),
    'explicit',
  );
  assertEquals(
    buildSessionCookie(request, 'cookie', 60),
    'communico_admin_session=cookie; HttpOnly; SameSite=Strict; Path=/; Max-Age=60; Secure',
  );
  assertEquals(
    buildSessionCookie(new Request('http://localhost'), '', 0),
    'communico_admin_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0',
  );
});

Deno.test('admin Origin checks require exact browser matches, including all upgrades', () => {
  const origin = 'https://additional.example';
  const cfg = {
    ...config(),
    admin: {
      ...config().admin,
      http: { ...config().admin.http, origins: [origin] },
    },
  };
  const base = new Request(ORIGIN);
  for (const accepted of [ORIGIN, origin]) {
    assert(isAllowedOrigin(base, accepted, cfg));
  }
  for (
    const rejected of [null, 'null', '*', `${ORIGIN}/`, `${ORIGIN}.example`]
  ) {
    assertEquals(isAllowedOrigin(base, rejected, cfg), false);
  }
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    enforceOrigin(new Request(ORIGIN, { method }), false, cfg);
  }
  const cli = new Request(ORIGIN, { method: 'POST' });
  enforceOrigin(cli, true, cfg);
  assertThrows(
    () => enforceOrigin(cli, false, cfg),
    AdminHttpError,
    'Origin not allowed',
  );
  const ws = new Request(ORIGIN, { headers: { Upgrade: 'WebSocket' } });
  assertThrows(
    () => enforceOrigin(ws, true, cfg),
    AdminHttpError,
    'Origin not allowed',
  );
});

Deno.test('rate limiter reserves concurrent attempts and isolates remote addresses', async () => {
  const rate = new LoginRateLimiter();
  const reply = Promise.withResolvers<void>();
  const pending = Array.from(
    { length: 10 },
    () =>
      rate.attempt('one', 0, async () => {
        await reply.promise;
        throw new AdminHttpError(
          401,
          'invalid_credentials',
          'Invalid credentials',
        );
      }),
  );
  try {
    const limited = await assertRejects(
      () => rate.attempt('one', 100, () => Promise.resolve('must not run')),
      AdminHttpError,
    );
    assertEquals(limited.details, { retryAfterSeconds: 300 });
    assertEquals(
      await rate.attempt('two', 100, () => Promise.resolve('ok')),
      'ok',
    );
  } finally {
    reply.resolve();
    await Promise.allSettled(pending);
  }
  await assertRejects(
    () => rate.attempt('one', 299_999, () => Promise.resolve('must not run')),
    AdminHttpError,
  );
  assertEquals(
    await rate.attempt('one', 300_000, () => Promise.resolve('ok')),
    'ok',
  );
});

Deno.test('admin HTTP discovery, body limits, sign-in, session ownership and expiry', async () => {
  const http = await startHttp();
  const events = new AdminEventBus();
  const serverName = http.app.tenant.serverName;
  const alice = `@alice:${serverName}`;
  const bob = `@bob:${serverName}`;
  let now = 1000;
  const handler = createAdminHttpHandler(http.app, {
    events,
    version: 'test-version',
    now: () => now,
  });
  function call(path: string, init: RequestInit = {}) {
    return handler(new Request(`${ORIGIN}/api/v1/${path}`, init));
  }
  function login(
    body: Record<string, unknown>,
    headers: HeadersInit = { Origin: ORIGIN },
  ) {
    return call('session', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }
  try {
    setConfigForTests({ admin: { users: [] } });
    const discovery = await call('discovery', { headers: { Origin: ORIGIN } });
    assertEquals(discovery.headers.get('Cache-Control'), 'no-store');
    assertEquals(discovery.headers.get('X-Frame-Options'), 'DENY');
    assertEquals(await discovery.json(), {
      product: 'communico',
      version: 'test-version',
      apiVersion: 1,
      features: [
        'sessions',
        'events',
        'status',
        'rooms',
        'reports',
        'federation',
        'facade',
        'config',
        'warnings',
        'users',
        'storage',
        'logs',
      ],
      serverName,
      role: 'home',
      originAllowed: true,
      signIn: 'disabled',
    });
    const disabled = await login(ADMIN);
    assertEquals(disabled.status, 403);
    assertEquals((await disabled.json()).code, 'admin_disabled');

    const matrix = await http.registerTestUser('alice', ADMIN.password);
    await http.registerTestUser('bob', 'bob-secret');
    await http.registerTestUser('ordinary', 'ordinary-secret');
    await http.registerTestUser('inactive', 'inactive-secret');
    await http.app.tenant.tx((tx) => tx.users.markDeactivated('inactive'));
    const settings = {
      users: [alice, bob, `@inactive:${serverName}`],
      http: { sessionseconds: 60, origins: ['https://additional.example'] },
    };
    setConfigForTests({ admin: settings });

    for (
      const rejected of [
        { username: 'ordinary', password: 'ordinary-secret' },
        { username: 'inactive', password: 'inactive-secret' },
        { username: 'alice', password: 'wrong' },
        { username: 'missing', password: 'wrong' },
      ]
    ) {
      const response = await login(rejected);
      assertEquals(response.status, 401);
      assertEquals(await response.json(), {
        code: 'invalid_credentials',
        message: 'Invalid credentials',
      });
    }
    const rejectedOrigins: HeadersInit[] = [
      {},
      { Origin: 'null' },
      { Origin: 'https://foreign.example' },
    ];
    for (const headers of rejectedOrigins) {
      const denied = await login(ADMIN, headers);
      assertEquals(denied.status, 403);
      assertEquals((await denied.json()).code, 'origin_not_allowed');
    }
    const malformed = await call('session', {
      method: 'POST',
      headers: { Origin: ORIGIN },
      body: '{"username":',
    });
    assertEquals(malformed.status, 400);
    assertEquals((await malformed.json()).code, 'invalid_json');
    const unknown = await login({ ...ADMIN, admin: true });
    assertEquals(unknown.status, 400);
    assertEquals((await unknown.json()).code, 'invalid_body');
    setConfigForTests({ admin: settings, server: { maxrequestbytes: 10 } });
    const oversized = await login(ADMIN);
    assertEquals(oversized.status, 413);
    assertEquals((await oversized.json()).code, 'payload_too_large');
    const oversizedHeader = await login({}, {
      Origin: ORIGIN,
      'Content-Length': '11',
    });
    assertEquals(oversizedHeader.status, 413);
    await oversizedHeader.body?.cancel();
    setConfigForTests({ admin: settings });

    const browser = await login({ ...ADMIN, deviceName: 'Browser' }, {
      Origin: 'https://additional.example',
      'User-Agent': 'test-browser',
    });
    assertEquals(browser.status, 201);
    const cookie = browser.headers.get('Set-Cookie')!;
    assertMatch(
      cookie,
      /^communico_admin_session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=60; Secure$/,
    );
    const browserSession = await browser.json();
    assert(!Object.hasOwn(browserSession, 'token'));
    assertEquals(browserSession.user.userId, alice);
    assertEquals(browserSession.session.deviceName, 'Browser');
    assertEquals(browserSession.session.userAgent, 'test-browser');
    assertEquals(browserSession.session.expiresAtMs, 61_000);
    const browserHeaders = { Cookie: cookie.split(';')[0] };
    const raw = browserHeaders.Cookie.split('=')[1];
    assertEquals(
      await http.app.server.query(
        'SELECT token_hash FROM admin_sessions WHERE id=?',
        [browserSession.session.id],
      ),
      [{ token_hash: await hashToken(raw) }],
    );
    now++;
    const current = await call('session', { headers: browserHeaders });
    assertEquals(current.status, 200);
    const currentBody = await current.json();
    assertEquals(currentBody.authenticated, true);
    assertEquals(currentBody.session.lastUsedAtMs, now);
    for (
      const Authorization of ['Basic wrong', `Bearer ${matrix.access_token}`]
    ) {
      const response = await call('session', {
        headers: { ...browserHeaders, Authorization },
      });
      assertEquals((await response.json()).authenticated, false);
    }
    const bearer = await login({ ...ADMIN, username: alice, use: 'bearer' }, {
      Authorization: 'Bearer bootstrap',
    });
    assertEquals(bearer.status, 201);
    assertEquals(bearer.headers.get('Set-Cookie'), null);
    const adminLogin = await bearer.json();
    assertMatch(adminLogin.token, /^[A-Za-z0-9_-]{43}$/);
    const cli = { Authorization: `Bearer ${adminLogin.token}` };
    const listed = await call('sessions', { headers: cli });
    assertEquals(
      (await listed.json()).sessions.map((item: { id: string }) => item.id),
      [
        adminLogin.session.id,
        browserSession.session.id,
      ],
    );
    const bobLogin = await login({
      username: bob,
      password: 'bob-secret',
      use: 'bearer',
    });
    const other = await bobLogin.json();
    const foreign = await call(`sessions/${other.session.id}`, {
      method: 'DELETE',
      headers: cli,
    });
    assertEquals(foreign.status, 404);
    await foreign.body?.cancel();
    const malformedPath = await call('sessions/%FF', {
      method: 'DELETE',
      headers: cli,
    });
    assertEquals(malformedPath.status, 400);
    assertEquals((await malformedPath.json()).code, 'invalid_path');
    const noOriginLogout = await call('session', {
      method: 'DELETE',
      headers: browserHeaders,
    });
    assertEquals(noOriginLogout.status, 403);
    await noOriginLogout.body?.cancel();
    const signedOut = await call('session', {
      method: 'DELETE',
      headers: { ...browserHeaders, Origin: ORIGIN },
    });
    assertEquals(signedOut.status, 204);
    assertMatch(signedOut.headers.get('Set-Cookie')!, /Max-Age=0/);
    assertEquals(
      (await (await call('session', { headers: browserHeaders })).json())
        .authenticated,
      false,
    );
    now += 60_000;
    const expired = await call('sessions', { headers: cli });
    assertEquals(expired.status, 401);
    await expired.body?.cancel();
    assertEquals(await pruneExpiredAdminSessions(http.app.server, now), 2);
    for (let attempt = 0; attempt < 6; attempt++) {
      const rejected = await login({ ...ADMIN, password: 'wrong' });
      assertEquals(rejected.status, 401);
      await rejected.body?.cancel();
    }
    const limited = await login(ADMIN);
    assertEquals(limited.status, 429);
    assertMatch(limited.headers.get('Retry-After')!, /^\d+$/);
    assertEquals((await limited.json()).code, 'rate_limited');
  } finally {
    await events.close();
    setConfigForTests({});
    await http.close();
  }
});

Deno.test('admin HTTP denies sessions at a pending removal cutoff after re-add', async () => {
  const http = await startHttp();
  const events = new AdminEventBus();
  const userId = `@alice:${http.app.tenant.serverName}`;
  const user = { userId, localpart: 'alice' };
  const retryStarted = Promise.withResolvers<void>();
  const allowDelete = Promise.withResolvers<void>();
  let attempts = 0;
  const revocations = new AdminRemovalRevoker({
    async execute(sql, values) {
      if (++attempts === 1) throw new Error('test: temporary deletion failure');
      retryStarted.resolve();
      await allowDelete.promise;
      return await http.app.server.execute(sql, values);
    },
  }, events);
  let announcedCutoff: number | undefined;
  events.subscribe(function rememberCutoff(event) {
    if (event.type === 'revokeUser' && event.userId === userId) {
      announcedCutoff = revocations.pendingRemovedAtMs(userId);
    }
  });
  const handler = createAdminHttpHandler(http.app, {
    events,
    version: 'test-version',
    now: () => 101,
    revocations,
  });
  async function authenticated(token: string) {
    const response = await handler(
      new Request(`${ORIGIN}/api/v1/session`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    assertEquals(response.status, 200);
    return (await response.json()).authenticated;
  }
  try {
    await http.registerTestUser(user.localpart, ADMIN.password);
    setConfigForTests({ admin: { users: [userId] } });
    const old = await createAdminSession(http.app.server, user, {
      deviceName: '',
      userAgent: '',
      nowMs: 100,
    }, config());
    // Pause a no-touch authentication with an old DB snapshot (as used by
    // WebSocket revalidation) until after the pending marker has cleared.
    const captured = Promise.withResolvers<void>();
    const returnSnapshot = Promise.withResolvers<void>();
    const staleRead = authenticateAdminSession(
      {
        ...http.app.server,
        async query(sql, values) {
          const rows = await http.app.server.query(sql, values);
          if (sql.includes('token_hash=')) {
            captured.resolve();
            await returnSnapshot.promise;
          }
          return rows;
        },
      },
      http.app.tenant,
      old.token,
      101,
      config,
      { touch: false, revocations },
    );
    try {
      await bounded(captured.promise);
      setConfigForTests({ admin: { users: [] } });
      revocations.schedule(userId, 100);
      assertEquals(announcedCutoff, 100);
      setConfigForTests({ admin: { users: [userId] } });
      await bounded(retryStarted.promise);
      const login = await handler(
        new Request(`${ORIGIN}/api/v1/session`, {
          method: 'POST',
          headers: { Origin: ORIGIN },
          body: JSON.stringify({ ...ADMIN, use: 'bearer' }),
        }),
      );
      assertEquals(login.status, 201);
      const { token: freshToken } = await login.json();
      assertEquals(await authenticated(old.token), false);
      assertEquals(await authenticated(freshToken), true);
      assertEquals(
        await http.app.server.query(
          'SELECT id FROM admin_sessions WHERE id=?',
          [
            old.session.id,
          ],
        ),
        [{ id: old.session.id }],
      );

      allowDelete.resolve();
      await revocations.drain();
      assertEquals(attempts, 2);
      assertEquals(revocations.pendingRemovedAtMs(userId), undefined);
      assertEquals(await authenticated(old.token), false);
      assertEquals(await authenticated(freshToken), true);
    } finally {
      returnSnapshot.resolve();
      assertEquals(await staleRead, null);
    }
  } finally {
    allowDelete.resolve();
    await revocations.drain();
    await events.close();
    setConfigForTests({});
    await http.close();
  }
});

Deno.test('admin removal drain waits for an admitted insert and sweeps the newest cutoff', async () => {
  const userId = '@alice:example.test';
  const issued = Promise.withResolvers<void>();
  const firstDelete = Promise.withResolvers<void>();
  const firstSettled = Promise.withResolvers<void>();
  const cutoffs: unknown[] = [];
  const revocations = new AdminRemovalRevoker({
    async execute(_sql, values) {
      cutoffs.push(values?.[1]);
      if (cutoffs.length === 1) {
        firstDelete.resolve();
        await firstSettled.promise;
      }
      return 1;
    },
  }, new AdminEventBus());
  const issuance = revocations.trackIssuance(userId, issued.promise);
  try {
    revocations.schedule(userId, 100);
    await Promise.resolve();
    assertEquals(cutoffs, []);
    issued.resolve();
    await bounded(firstDelete.promise);
    revocations.schedule(userId, 200);
    const drained = revocations.drain();
    assertEquals(revocations.pendingRemovedAtMs(userId), 200);
    firstSettled.resolve();
    await drained;
    assertEquals(cutoffs, [100, 200]);
    assertEquals(revocations.pendingRemovedAtMs(userId), undefined);
  } finally {
    issued.resolve();
    firstSettled.resolve();
    await issuance;
    await revocations.drain();
  }
});

Deno.test('admin events delivers hello, coalesces changes and closes revoked or demoted clients', async () => {
  const http = await startHttp();
  const events = new AdminEventBus();
  const alice = `@alice:${http.app.tenant.serverName}`;
  const handler = createAdminHttpHandler(http.app, {
    events,
    version: 'test-version',
  });
  const server = Deno.serve(
    { hostname: '127.0.0.1', port: 0, onListen() {} },
    handler,
  );
  const base = `http://127.0.0.1:${server.addr.port}`;
  const clients: ReturnType<typeof eventClient>[] = [];
  async function signIn(): Promise<{ id: string; cookie: string }> {
    const response = await fetch(base + '/api/v1/session', {
      method: 'POST',
      headers: { Origin: base },
      body: JSON.stringify(ADMIN),
    });
    assertEquals(response.status, 201);
    return {
      id: (await response.json()).session.id,
      cookie: response.headers.get('Set-Cookie')!.split(';')[0],
    };
  }
  async function connect(cookie: string) {
    const client = eventClient(base, { Origin: base, Cookie: cookie });
    clients.push(client);
    assertEquals(await client.frame(), {
      type: 'hello',
      bootId: events.bootId,
      heartbeatMs: 25_000,
    });
    return client;
  }
  try {
    setConfigForTests({ admin: { users: [alice] } });
    await http.registerTestUser('alice', ADMIN.password);
    const active = await signIn();
    const second = await signIn();
    const headers = { Origin: base, Cookie: active.cookie };
    const normal = await fetch(base + '/api/v1/events', { headers });
    assertEquals(normal.status, 426);
    assertEquals((await normal.json()).code, 'upgrade_required');
    const denied = await handler(
      new Request(base + '/api/v1/events', {
        headers: { Upgrade: 'websocket', Cookie: active.cookie },
      }),
    );
    assertEquals(denied.status, 403);
    await denied.body?.cancel();
    const client = await connect(active.cookie);
    const target = await connect(second.cookie);
    events.emit('rooms');
    events.emit('rooms');
    events.emit('reports');
    const changed = { type: 'changed', topics: ['rooms', 'reports'] };
    assertEquals(await client.frame(), changed);
    assertEquals(await target.frame(), changed);

    const revoked = await fetch(`${base}/api/v1/sessions/${second.id}`, {
      method: 'DELETE',
      headers,
    });
    assertEquals(revoked.status, 204);
    assertEquals(await target.closed, 4401);
    const another = await signIn();
    const logout = await connect(another.cookie);
    const response = await fetch(base + '/api/v1/session', {
      method: 'DELETE',
      headers: { Origin: base, Cookie: another.cookie },
    });
    assertEquals(response.status, 204);
    assertEquals(await logout.closed, 4401);

    setConfigForTests({ admin: { users: [] } });
    events.emit('config');
    assertEquals(await client.closed, 4401);
    assertEquals(
      await http.app.server.query('SELECT id FROM admin_sessions'),
      [],
    );
    setConfigForTests({ admin: { users: [alice] } });
    const hookSession = await signIn();
    const hookClient = await connect(hookSession.cookie);
    setConfigForTests({ admin: { users: [] } });
    events.revokeUser(alice);
    assertEquals(await hookClient.closed, 4401);
    const demoted = await fetch(base + '/api/v1/session', {
      headers: { Cookie: hookSession.cookie },
    });
    assertEquals((await demoted.json()).authenticated, false);
  } finally {
    try {
      await events.close();
    } finally {
      await Promise.all(clients.map((client) => client.stop()));
      await server.shutdown();
      setConfigForTests({});
      await http.close();
    }
  }
});

Deno.test('admin session cookie sets Secure for HTTPS reverse-proxy Origin and omits it for plain HTTP', () => {
  const proxied = new Request('http://127.0.0.1:8009/api/v1/session', {
    method: 'POST',
    headers: { Origin: 'https://admin.example' },
  });
  assert(buildSessionCookie(proxied, 'tok', 60).includes('; Secure'));
  const lan = new Request('http://192.168.1.10:8009/api/v1/session', {
    method: 'POST',
    headers: { Origin: 'http://192.168.1.10:8009' },
  });
  assert(!buildSessionCookie(lan, 'tok', 60).includes('; Secure'));
});

Deno.test('adminHttpError masks 5xx operator error messages while preserving 4xx feedback', async () => {
  const request = new Request('http://127.0.0.1:8009/api/v1/status');
  const fiveHundred = adminHttpError(
    request,
    new AdminError('LINK_BROKEN', 'internal secret authority detail', 502),
  );
  assertEquals(fiveHundred.status, 502);
  assertEquals(await fiveHundred.json(), {
    code: 'LINK_BROKEN',
    message: 'Internal server error',
  });
  const fourHundred = adminHttpError(
    request,
    new AdminError('BAD_REQUEST', 'missing pattern', 400),
  );
  assertEquals(fourHundred.status, 400);
  assertEquals(await fourHundred.json(), {
    code: 'BAD_REQUEST',
    message: 'missing pattern',
  });
});

Deno.test('login rate limiter groups IPv6 by /64 and evicts low-pressure buckets instead of global lockout', async () => {
  assertEquals(
    rateLimitAddressKey('2001:db8:abcd:12::1'),
    '2001:0db8:abcd:0012::/64',
  );
  assertEquals(
    rateLimitAddressKey('2001:db8:abcd:12:ffff::99'),
    '2001:0db8:abcd:0012::/64',
  );
  assertEquals(rateLimitAddressKey('::ffff:192.0.2.5'), '192.0.2.5');
  assertEquals(rateLimitAddressKey('127.0.0.1'), '127.0.0.1');

  const limiter = new LoginRateLimiter();
  const reject = () =>
    Promise.reject(
      new AdminHttpError(401, 'invalid_credentials', 'Invalid credentials'),
    );
  for (let i = 0; i < 10; i++) {
    await assertRejects(
      () => limiter.attempt(`2001:db8:1:2::${i + 1}`, 1000, reject),
      AdminHttpError,
    );
  }
  const blocked = await assertRejects(
    () =>
      limiter.attempt('2001:db8:1:2::999', 1000, () => Promise.resolve('ok')),
    AdminHttpError,
  );
  assertEquals(blocked.status, 429);

  // Saturate 1,024 distinct IPv4 addresses with 1 failure each; a brand-new address still succeeds.
  const saturated = new LoginRateLimiter();
  for (let i = 0; i < 1024; i++) {
    await assertRejects(
      () =>
        saturated.attempt(
          `10.0.${Math.floor(i / 256)}.${i % 256}`,
          2000,
          reject,
        ),
      AdminHttpError,
    );
  }
  assertEquals(
    await saturated.attempt('192.0.2.42', 2000, () => Promise.resolve('ok')),
    'ok',
  );
});
