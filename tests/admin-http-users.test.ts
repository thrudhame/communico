import { assert, assertEquals } from '@std/assert';
import { AdminEventBus } from '#engine/admin/events.ts';
import { setConfigForTests } from '#engine/config.ts';
import { createAdminHttpHandler } from '#root/api/admin-http/index.ts';
import { eventClient } from '#tests/helpers/admin-events.ts';
import { bounded } from '#tests/helpers/server-process.ts';
import { startHttp } from '#tests/http-app.ts';

async function expectError(response: Response, status: number, code: string) {
  const body = await response.json();
  assertEquals(response.status, status, JSON.stringify(body));
  assertEquals(body.code, code);
}

Deno.test('admin HTTP user and device changes flow through Matrix and revoke admin sessions', async () => {
  const http = await startHttp();
  const { tenant } = http.app;
  const userId = (localpart: string) => `@${localpart}:${tenant.serverName}`;
  const userPath = (localpart: string) =>
    `users/${encodeURIComponent(userId(localpart))}`;
  const events = new AdminEventBus();
  const listener = Deno.serve({
    hostname: '127.0.0.1',
    port: 0,
    onListen() {},
  }, createAdminHttpHandler(http.app, { events, version: 'test-version' }));
  const base = `http://127.0.0.1:${listener.addr.port}`;
  const sockets: ReturnType<typeof eventClient>[] = [];

  function adminRequest(
    path: string,
    method: string = 'GET',
    body?: unknown,
    token?: string,
  ): Promise<Response> {
    return fetch(`${base}/api/v1/${path}`, {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : { Origin: base },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function signIn(username: string, password: string): Promise<string> {
    const response = await adminRequest('session', 'POST', {
      username,
      password,
      use: 'bearer',
    });
    const body = await response.json();
    assertEquals(response.status, 201, JSON.stringify(body));
    return body.token;
  }

  async function connect(token: string) {
    const socket = eventClient(base, {
      Origin: base,
      Authorization: `Bearer ${token}`,
    });
    sockets.push(socket);
    assertEquals(await socket.frame(), {
      type: 'hello',
      bootId: events.bootId,
      heartbeatMs: 25_000,
    });
    return socket;
  }

  function loginMatrix(localpart: string, password: string, device?: string) {
    return http.matrix(
      new Request(`${base}/_matrix/client/v3/login`, {
        method: 'POST',
        body: JSON.stringify({
          type: 'm.login.password',
          identifier: { type: 'm.id.user', user: localpart },
          password,
          device_id: device,
          initial_device_display_name: device ? 'Test device' : undefined,
        }),
      }),
    );
  }

  async function whoami(token: string, status: number) {
    const response = await http.matrix(
      new Request(
        `${base}/_matrix/client/v3/account/whoami`,
        { headers: { Authorization: `Bearer ${token}` } },
      ),
    );
    assertEquals(response.status, status);
    await response.body?.cancel();
  }

  const changed = { type: 'changed', topics: ['users'] };
  try {
    setConfigForTests({ admin: { users: [userId('alice'), userId('bob')] } });
    await http.registerTestUser('alice', 'alice-secret');
    const bobMatrix = await http.registerTestUser('bob', 'bob-secret');
    const alice = await signIn('alice', 'alice-secret');
    const bob = await signIn('bob', 'bob-secret');
    const anotherBob = await signIn('bob', 'bob-secret');
    const aliceSocket = await connect(alice);
    const bobSocket = await connect(bob);
    await expectError(await adminRequest('users'), 401, 'unauthenticated');

    const account = {
      username: 'Case/Test',
      password: 'first-secret',
      displayName: 'Case % Test',
    };
    const created = await adminRequest('users', 'POST', account, alice);
    assertEquals(created.status, 201);
    const basicUser = {
      userId: userId('case/test'),
      localpart: 'case/test',
      displayName: 'Case % Test',
      avatarUrl: null,
      deactivated: false,
      isAdmin: false,
      deviceCount: 0,
      sessionCount: 0,
    };
    assertEquals(await created.json(), { user: { ...basicUser, devices: [] } });
    assertEquals(await aliceSocket.frame(), changed);
    await expectError(
      await adminRequest('users', 'POST', account, alice),
      409,
      'user_exists',
    );
    await expectError(
      await adminRequest('users', 'POST', {
        ...account,
        username: '@case:foreign.test',
      }, alice),
      400,
      'invalid_body',
    );
    await expectError(
      await adminRequest('users?limit=501', 'GET', undefined, alice),
      400,
      'invalid_query',
    );
    await expectError(
      await adminRequest('users?offset=-1', 'GET', undefined, alice),
      400,
      'invalid_query',
    );
    await expectError(
      await adminRequest(
        'users?includeDeactivated=yes',
        'GET',
        undefined,
        alice,
      ),
      400,
      'invalid_query',
    );
    const page = await adminRequest(
      'users?limit=1&offset=1',
      'GET',
      undefined,
      alice,
    );
    const pageBody = await page.json();
    assertEquals([pageBody.offset, pageBody.limit, pageBody.total], [1, 1, 3]);
    assertEquals(pageBody.users[0].userId, userId('bob'));
    assertEquals(pageBody.users[0].isAdmin, true);
    const search = await adminRequest(
      'users?search=%25',
      'GET',
      undefined,
      alice,
    );
    assertEquals(await search.json(), {
      users: [basicUser],
      offset: 0,
      limit: 100,
      total: 1,
    });
    for (
      const resource of [
        '',
        '/password',
        '/deactivate',
        '/devices',
        '/devices/no-such',
      ]
    ) {
      const method = resource.endsWith('no-such')
        ? 'DELETE'
        : ['/password', '/deactivate'].includes(resource)
        ? 'POST'
        : 'GET';
      const body = resource === '/password'
        ? { password: 'unused' }
        : undefined;
      const foreign = `users/${
        encodeURIComponent('@alice:foreign.test')
      }${resource}`;
      await expectError(
        await adminRequest(foreign, method, body, alice),
        400,
        'invalid_user_id',
      );
      await expectError(
        await adminRequest(userPath('missing') + resource, method, body, alice),
        404,
        'not_found',
      );
    }
    await expectError(
      await adminRequest('users/%FF', 'GET', undefined, alice),
      400,
      'invalid_path',
    );

    const createdPath = userPath('case/test');
    const id = 'device/first';
    const firstLogin = await loginMatrix('case/test', 'first-secret', id);
    assertEquals(firstLogin.status, 200);
    const first = (await firstLogin.json()).access_token;
    const detail = await adminRequest(createdPath, 'GET', undefined, alice);
    const expectedDevice = {
      deviceId: id,
      displayName: 'Test device',
      sessionCount: 1,
    };
    assertEquals(await detail.json(), {
      user: {
        ...basicUser,
        deviceCount: 1,
        sessionCount: 1,
        devices: [expectedDevice],
      },
    });
    const devices = await adminRequest(
      `${createdPath}/devices`,
      'GET',
      undefined,
      alice,
    );
    assertEquals(await devices.json(), { devices: [expectedDevice] });
    const devicePath = `${createdPath}/devices/${encodeURIComponent(id)}`;
    const removed = await adminRequest(devicePath, 'DELETE', undefined, alice);
    assertEquals(removed.status, 204);
    assertEquals(await aliceSocket.frame(), changed);
    await whoami(first, 401);
    await expectError(
      await adminRequest(devicePath, 'DELETE', undefined, alice),
      404,
      'not_found',
    );

    const secondLogin = await loginMatrix(
      'case/test',
      'first-secret',
      'second',
    );
    assertEquals(secondLogin.status, 200);
    const second = (await secondLogin.json()).access_token;
    const passwordPath = `${createdPath}/password`;
    await expectError(
      await adminRequest(passwordPath, 'POST', {
        password: 'unused',
        logoutDevices: 'true',
      }, alice),
      400,
      'invalid_body',
    );
    const retain = await adminRequest(passwordPath, 'POST', {
      password: 'second-secret',
      logoutDevices: false,
    }, alice);
    assertEquals(retain.status, 204);
    assertEquals(await aliceSocket.frame(), changed);
    await whoami(second, 200);
    const old = await loginMatrix('case/test', 'first-secret');
    assertEquals(old.status, 403);
    await old.body?.cancel();
    const reset = await adminRequest(passwordPath, 'POST', {
      password: 'third-secret',
    }, alice);
    assertEquals(reset.status, 204);
    assertEquals(await aliceSocket.frame(), changed);
    await whoami(second, 401);
    const fresh = await loginMatrix('case/test', 'third-secret');
    assertEquals(fresh.status, 200);
    await fresh.body?.cancel();

    await expectError(
      await adminRequest(`${userPath('alice')}/deactivate`, 'POST', {}, alice),
      400,
      'cannot_deactivate_self',
    );
    const deactivated = await adminRequest(
      `${userPath('bob')}/deactivate`,
      'POST',
      { erase: true },
      alice,
    );
    assertEquals(deactivated.status, 204);
    assertEquals(await bounded(bobSocket.closed), 4401);
    assertEquals(await aliceSocket.frame(), changed);
    for (const token of [bob, anotherBob]) {
      await expectError(
        await adminRequest('users', 'GET', undefined, token),
        401,
        'unauthenticated',
      );
    }
    assertEquals(
      await http.app.server.query(
        'SELECT id FROM admin_sessions WHERE user_id=?',
        [userId('bob')],
      ),
      [],
    );
    assert(bobMatrix.access_token);
    await whoami(bobMatrix.access_token, 401);
    const inactiveLogin = await loginMatrix('bob', 'bob-secret');
    assertEquals(inactiveLogin.status, 403);
    await inactiveLogin.body?.cancel();
    await expectError(
      await adminRequest(`${userPath('bob')}/password`, 'POST', {
        password: 'unused',
      }, alice),
      409,
      'user_deactivated',
    );
    const active = await adminRequest(
      'users?search=bob',
      'GET',
      undefined,
      alice,
    );
    assertEquals((await active.json()).total, 0);
    const inclusive = await adminRequest(
      'users?search=Bob&includeDeactivated=true',
      'GET',
      undefined,
      alice,
    );
    const inactive = await inclusive.json();
    assertEquals(inactive.total, 1);
    assertEquals(inactive.users[0].deactivated, true);
    assertEquals(inactive.users[0].deviceCount, 0);
    assertEquals(inactive.users[0].sessionCount, 0);
  } finally {
    await Promise.all(sockets.map((socket) => socket.stop()));
    await listener.shutdown();
    await events.close();
    setConfigForTests({});
    await http.close();
  }
});
