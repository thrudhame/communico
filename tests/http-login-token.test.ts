import { assert, assertEquals } from '@std/assert';
import { theApp } from '#engine/app.ts';
import { serverName, setConfigForTests } from '#engine/config.ts';
import { hashToken } from '#engine/tenant/auth.ts';
import { LOGIN_TOKEN_LIFETIME_MS } from '#engine/tenant/login-tokens.ts';
import { sanitizeRestoredTenant } from '#engine/tenant/restore.ts';
import { httpSuite } from '#tests/http-app.ts';

const suite = httpSuite('HTTP Matrix v1.7 login tokens');
const GET_TOKEN = '/_matrix/client/v1/login/get_token';
type Json = Record<string, unknown>;
type TestUser = {
  user_id: string;
  access_token?: string;
  device_id?: string;
};

async function call(
  path: string,
  init: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; body: Json }> {
  const headers: Record<string, string> = {};
  if (init.token !== undefined) headers.Authorization = `Bearer ${init.token}`;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await suite.matrix(
    new Request('http://x' + path, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
  );
  return { status: response.status, body: await response.json() as Json };
}

function passwordAuth(
  user: TestUser,
  password: string,
  session?: string,
): Json {
  return {
    type: 'm.login.password',
    identifier: { type: 'm.id.user', user: user.user_id },
    password,
    ...(session === undefined ? {} : { session }),
  };
}

async function issueToken(user: TestUser, password = 'pw'): Promise<Json> {
  const challenge = await call(GET_TOKEN, {
    method: 'POST',
    token: user.access_token,
    body: {},
  });
  assertEquals(challenge.status, 401);
  assertEquals(challenge.body.flows, [{ stages: ['m.login.password'] }]);
  assertEquals(typeof challenge.body.session, 'string');
  const issued = await call(GET_TOKEN, {
    method: 'POST',
    token: user.access_token,
    body: {
      auth: passwordAuth(user, password, String(challenge.body.session)),
    },
  });
  assertEquals(issued.status, 200, JSON.stringify(issued.body));
  assertEquals(issued.body.expires_in_ms, LOGIN_TOKEN_LIFETIME_MS);
  assertEquals(typeof issued.body.login_token, 'string');
  return issued.body;
}

function loginWithToken(token: string, extra: Json = {}, version = 'v3') {
  return call(`/_matrix/client/${version}/login`, {
    method: 'POST',
    body: { type: 'm.login.token', token, ...extra },
  });
}

function whoami(token: string) {
  return call('/_matrix/client/v3/account/whoami', { token });
}

suite.test('discovery, UIAA password completion and single-use token login', async () => {
  const user = await suite.registerTestUser('login-token-main', 'pw');
  for (const version of ['v3', 'r0']) {
    const discovery = await call(`/_matrix/client/${version}/login`);
    assertEquals(discovery, {
      status: 200,
      body: {
        flows: [
          { type: 'm.login.password' },
          { type: 'm.login.token', get_login_token: true },
        ],
      },
    });
  }
  assertEquals((await call('/_matrix/client/v3/capabilities')).status, 401);
  const capabilities = await call('/_matrix/client/v3/capabilities', {
    token: user.access_token,
  });
  assertEquals(capabilities.status, 200);
  assertEquals(
    (capabilities.body.capabilities as Json)['m.get_login_token'],
    { enabled: true },
  );
  const unauthenticated = await call(GET_TOKEN, { method: 'POST', body: {} });
  assertEquals(unauthenticated.status, 401);
  assertEquals(unauthenticated.body.errcode, 'M_MISSING_TOKEN');

  const challenge = await call(GET_TOKEN, {
    method: 'POST',
    token: user.access_token,
    body: {},
  });
  assertEquals(challenge.status, 401);
  assertEquals(Object.keys(challenge.body).sort(), [
    'flows',
    'params',
    'session',
  ]);
  const wrong = await call(GET_TOKEN, {
    method: 'POST',
    token: user.access_token,
    body: {
      auth: passwordAuth(user, 'wrong', String(challenge.body.session)),
    },
  });
  assertEquals(wrong.status, 401);
  assertEquals(wrong.body.errcode, 'M_FORBIDDEN');
  const issued = await call(GET_TOKEN, {
    method: 'POST',
    token: user.access_token,
    body: {
      auth: passwordAuth(user, 'pw', String(challenge.body.session)),
    },
  });
  assertEquals(issued.status, 200);
  assertEquals(issued.body.expires_in_ms, 120000);
  const token = String(issued.body.login_token);
  assertEquals(token.length, 43);

  const db = await theApp().store.tenant(serverName());
  const rows = await db.query('SELECT * FROM login_tokens');
  assertEquals(rows.length, 1);
  assertEquals(rows[0].token_hash, await hashToken(token));
  assertEquals(rows[0].localpart, 'login-token-main');
  assertEquals(Number(rows[0].expires_ms) - Number(rows[0].created_ms), 120000);
  assertEquals(JSON.stringify(rows[0]).includes(token), false);

  const login = await loginWithToken(token, {
    device_id: 'TOKEN-PHONE',
    initial_device_display_name: 'Token phone',
  });
  assertEquals(login.status, 200, JSON.stringify(login.body));
  assertEquals(login.body.user_id, user.user_id);
  assertEquals(login.body.device_id, 'TOKEN-PHONE');
  assertEquals(login.body.home_server, serverName());
  assertEquals('refresh_token' in login.body, false);
  assertEquals('expires_in_ms' in login.body, false);
  assertEquals(await whoami(String(login.body.access_token)), {
    status: 200,
    body: { user_id: user.user_id, device_id: 'TOKEN-PHONE' },
  });
  const replay = await loginWithToken(token, { device_id: 'REPLAY' });
  assertEquals(replay, {
    status: 403,
    body: { errcode: 'M_FORBIDDEN', error: 'invalid login token' },
  });
  assertEquals((await whoami(String(login.body.access_token))).status, 200);

  const legacy = await issueToken(user);
  const legacyLogin = await loginWithToken(
    String(legacy.login_token),
    { device_id: 'TOKEN-R0' },
    'r0',
  );
  assertEquals(legacyLogin.status, 200);
  assertEquals(await whoami(String(legacyLogin.body.access_token)), {
    status: 200,
    body: { user_id: user.user_id, device_id: 'TOKEN-R0' },
  });
});

suite.test('refresh sessions, expiry and invalid token rejection', async () => {
  const user = await suite.registerTestUser('login-token-refresh', 'pw');
  const issued = await issueToken(user);
  const login = await loginWithToken(String(issued.login_token), {
    device_id: 'TOKEN-REFRESH',
    refresh_token: true,
  });
  assertEquals(login.status, 200);
  assertEquals(typeof login.body.refresh_token, 'string');
  assertEquals(login.body.expires_in_ms, 3600000);
  assertEquals(await whoami(String(login.body.access_token)), {
    status: 200,
    body: { user_id: user.user_id, device_id: 'TOKEN-REFRESH' },
  });

  const expired = await issueToken(user);
  const expiredToken = String(expired.login_token);
  const db = await theApp().store.tenant(serverName());
  await db.execute('UPDATE login_tokens SET expires_ms=? WHERE token_hash=?', [
    Date.now() - 1,
    await hashToken(expiredToken),
  ]);
  assertEquals(await loginWithToken(expiredToken), {
    status: 403,
    body: { errcode: 'M_FORBIDDEN', error: 'invalid login token' },
  });
  for (const invalid of ['not-a-login-token', '']) {
    assertEquals(await loginWithToken(invalid), {
      status: 403,
      body: { errcode: 'M_FORBIDDEN', error: 'invalid login token' },
    });
  }
  const missing = await call('/_matrix/client/v3/login', {
    method: 'POST',
    body: { type: 'm.login.token' },
  });
  assertEquals(missing.status, 400);
  assertEquals(missing.body.errcode, 'M_MISSING_PARAM');
});

suite.test('deactivation and password change revoke pending login tokens', async () => {
  const deactivated = await suite.registerTestUser(
    'login-token-deactivate',
    'pw',
  );
  const deactivatedToken = await issueToken(deactivated);
  const deactivate = await call('/_matrix/client/v3/account/deactivate', {
    method: 'POST',
    token: deactivated.access_token,
    body: { auth: passwordAuth(deactivated, 'pw') },
  });
  assertEquals(deactivate.status, 200);
  assertEquals(await loginWithToken(String(deactivatedToken.login_token)), {
    status: 403,
    body: { errcode: 'M_FORBIDDEN', error: 'invalid login token' },
  });

  const changed = await suite.registerTestUser('login-token-password', 'pw');
  const changedToken = await issueToken(changed);
  const password = await call('/_matrix/client/v3/account/password', {
    method: 'POST',
    token: changed.access_token,
    body: {
      new_password: 'new-pw',
      logout_devices: true,
      auth: passwordAuth(changed, 'pw'),
    },
  });
  assertEquals(password.status, 200);
  assertEquals(await loginWithToken(String(changedToken.login_token)), {
    status: 403,
    body: { errcode: 'M_FORBIDDEN', error: 'invalid login token' },
  });

  const retained = await issueToken(changed, 'new-pw');
  const retainDevices = await call('/_matrix/client/v3/account/password', {
    method: 'POST',
    token: changed.access_token,
    body: {
      new_password: 'newest-pw',
      logout_devices: false,
      auth: passwordAuth(changed, 'new-pw'),
    },
  });
  assertEquals(retainDevices.status, 200);
  const retainedLogin = await loginWithToken(String(retained.login_token), {
    device_id: 'RETAINED-LOGIN-TOKEN',
  });
  assertEquals(retainedLogin.status, 200);
  assertEquals((await whoami(String(retainedLogin.body.access_token))).body, {
    user_id: changed.user_id,
    device_id: 'RETAINED-LOGIN-TOKEN',
  });
});

suite.test('restore sanitation clears tokens and facade discovery stays truthful', async () => {
  const user = await suite.registerTestUser('login-token-restore', 'pw');
  const db = await theApp().store.tenant(serverName());
  await db.execute('DELETE FROM login_tokens');
  await issueToken(user);
  assertEquals((await db.query('SELECT * FROM login_tokens')).length, 1);
  const result = await db.tx((conn) => sanitizeRestoredTenant(conn));
  assertEquals(result.loginTokens, 1);
  assertEquals(await db.query('SELECT * FROM login_tokens'), []);

  setConfigForTests({ server: { role: 'facade' } });
  try {
    const discovery = await call('/_matrix/client/v3/login');
    assertEquals(discovery.status, 200);
    assert(
      !(discovery.body.flows as Json[]).some((flow) =>
        flow.type === 'm.login.token'
      ),
    );
    const capabilities = await call('/_matrix/client/v3/capabilities', {
      token: user.access_token,
    });
    assertEquals(capabilities.status, 200);
    assertEquals(
      (capabilities.body.capabilities as Json)['m.get_login_token'],
      { enabled: false },
    );
    const refused = await call(GET_TOKEN, {
      method: 'POST',
      token: user.access_token,
      body: {},
    });
    assertEquals(refused, {
      status: 503,
      body: {
        errcode: 'M_UNAVAILABLE',
        error: 'login token issuance requires home authority',
      },
    });
  } finally {
    setConfigForTests({});
  }
});
