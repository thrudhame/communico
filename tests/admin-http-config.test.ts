import { assert, assertEquals, assertMatch } from '@std/assert';
import { parse } from '@std/toml';
import { mediaCacheWarning } from '#engine/admin/warnings.ts';
import type { Config } from '#engine/config.ts';
import type { configView } from '#root/api/admin-http/routes-config.ts';
import { eventClient } from '#tests/helpers/admin-events.ts';
import {
  configTestName,
  openConfigServer,
} from '#tests/helpers/config-server.ts';
import { bounded } from '#tests/helpers/server-process.ts';

type View = ReturnType<typeof configView>;
type Server = Awaited<ReturnType<typeof openConfigServer>>;
const alice = `@alice:${configTestName}`;
const bob = `@bob:${configTestName}`;

async function signIn(server: Server, username: string, register = true) {
  const password = `${username}-test-password`;
  if (register) {
    const path = `${server.matrix}/_matrix/client/v3/register`;
    const input = { username, password, inhibit_login: true };
    const challenge = await fetch(path, {
      method: 'POST',
      body: JSON.stringify(input),
    });
    assertEquals(challenge.status, 401);
    const { session } = await challenge.json();
    const registered = await fetch(path, {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        auth: { type: 'm.login.dummy', session },
      }),
    });
    assertEquals(registered.status, 200, await registered.text());
  }
  const response = await fetch(`${server.admin}/api/v1/session`, {
    method: 'POST',
    headers: { Origin: server.admin! },
    body: JSON.stringify({ username, password, use: 'bearer' }),
  });
  assertEquals(response.status, 201);
  const { token } = await response.json();
  assert(typeof token === 'string');
  return {
    base: server.admin!,
    headers: { Authorization: `Bearer ${token}` },
    request(path: string, init: RequestInit = {}) {
      return fetch(`${server.admin}/api/v1/${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${token}` },
      });
    },
  };
}

type Admin = Awaited<ReturnType<typeof signIn>>;

async function getConfig(admin: Admin): Promise<View> {
  const response = await admin.request('config');
  assertEquals(response.status, 200);
  return await response.json();
}

function setting(view: View, key: View['settings'][number]['key']) {
  const leaf = view.settings.find((entry) => entry.key === key);
  assert(leaf, key);
  return leaf;
}

function patch(
  admin: Admin,
  expectedRevision: string,
  changes: Record<string, unknown>,
) {
  return admin.request('config', {
    method: 'PATCH',
    body: JSON.stringify({ expectedRevision, changes }),
  });
}

async function save(admin: Admin, changes: Record<string, unknown>) {
  const revision = (await getConfig(admin)).revision;
  const response = await patch(admin, revision, changes);
  const text = await response.text();
  assertEquals(response.status, 200, text);
  return JSON.parse(text) as View;
}

async function expectError(response: Response, status: number, code: string) {
  const body = await response.json();
  assertEquals(response.status, status, JSON.stringify(body));
  assertEquals(body.code, code);
  return body;
}

Deno.test('admin HTTP settings mask secrets, validate writes, and publish the staged TOML once', async () => {
  const defaults = await Deno.readTextFile('defaults/communico.toml');
  await using server = await openConfigServer({
    admin: true,
    env: { COMMUNICO_WELLKNOWN_CLIENTMAXAGE: '44' },
  });
  const unauthorized = await fetch(`${server.admin}/api/v1/config`);
  await expectError(unauthorized, 401, 'unauthenticated');
  const admin = await signIn(server, 'alice');
  const before = await getConfig(admin);
  assertMatch(before.revision, /^[a-f0-9]{64}$/);
  assertEquals(before.settings.length, 162);
  assertEquals(setting(before, 'admin.http.port').apply, 'restart');
  assertEquals(setting(before, 'facade.mailboxmaxagedays').apply, 'unused');
  assertEquals(setting(before, 'wellknown.clientmaxage').source, 'env');
  assertEquals(setting(before, 'wellknown.clientmaxage').value, 44);
  const denied = await patch(admin, before.revision, {
    'wellknown.clientmaxage': 1,
  });
  const deniedBody = await expectError(denied, 409, 'env_overridden');
  assertEquals(deniedBody.details.env, 'COMMUNICO_WELLKNOWN_CLIENTMAXAGE');
  for (const users of [[], [bob], null]) {
    await expectError(
      await patch(admin, before.revision, { 'admin.users': users }),
      400,
      'admin_self_lockout',
    );
  }
  await expectError(
    await patch(admin, before.revision, { 'hierarchy.pagesize': -1 }),
    400,
    'invalid_config',
  );
  await expectError(
    await patch(admin, before.revision, { 'turn.secret': ['never-echo'] }),
    400,
    'invalid_config',
  );
  assertEquals(await Deno.readTextFile(server.path), server.original);

  const withUnused = await save(admin, { 'facade.mailboxmaxagedays': 3 });
  assertEquals(setting(withUnused, 'facade.mailboxmaxagedays').value, 3);
  assertEquals(withUnused.restartRequired, false);
  const view = await save(admin, {
    'turn.secret': 'new-shared-secret#bytes',
    'turn.password': 'static-password',
    'wellknown.client': 'https://patched.example',
    'server.port': 18018,
  });
  assert(view.revision !== before.revision);
  assertEquals(view.pendingRestart, ['server.port']);
  assertEquals(view.restartRequired, true);
  assertEquals(setting(view, 'server.port').value, 0);
  assertEquals(setting(view, 'server.port').savedValue, 18018);
  for (const key of ['turn.secret', 'turn.password'] as const) {
    const { value, savedValue, isSet, secret } = setting(view, key);
    assertEquals({ value, savedValue, isSet, secret }, {
      value: null,
      savedValue: null,
      isSet: true,
      secret: true,
    });
  }
  assert(!JSON.stringify(view).includes('new-shared-secret'));
  assert(!JSON.stringify(view).includes('static-password'));
  const disk = parse(await Deno.readTextFile(server.path));
  assertEquals(disk.turn, {
    secret: 'new-shared-secret#bytes',
    password: 'static-password',
  });
  assertEquals((await Deno.stat(server.path)).mode! & 0o777, 0o640);
  assertEquals(await Deno.readTextFile('defaults/communico.toml'), defaults);
  const known = await fetch(`${server.matrix}/.well-known/matrix/client`);
  assertEquals(
    (await known.json())['m.homeserver'].base_url,
    'https://patched.example',
  );
  await expectError(
    await patch(admin, before.revision, { 'turn.secret': null }),
    409,
    'config_conflict',
  );

  const sameRevision = (await getConfig(admin)).revision;
  const responses = await Promise.all([
    patch(admin, sameRevision, { 'wellknown.client': 'https://first.example' }),
    patch(admin, sameRevision, {
      'wellknown.client': 'https://second.example',
    }),
  ]);
  assertEquals(responses.map((response) => response.status).sort(), [200, 409]);
  await Promise.all(responses.map((response) => response.body?.cancel()));
  const reset = await save(admin, {
    'turn.secret': null,
    'server.port': 0,
    'wellknown.client': null,
  });
  assertEquals(setting(reset, 'turn.secret').isSet, false);
  assertEquals(setting(reset, 'wellknown.client').value, '');
  assertEquals(reset.restartRequired, false);
  const reloaded = await admin.request('config/reload', { method: 'POST' });
  assertEquals(reloaded.status, 200);
  assertEquals((await reloaded.json()).revision, reset.revision);
});

Deno.test('real Admin HTTP closes 4401 on PATCH and external admin.users demotion', async () => {
  await using server = await openConfigServer({ admin: true });
  const aliceAdmin = await signIn(server, 'alice');
  const bobAdmin = await signIn(server, 'bob');
  const aliceEvents = eventClient(aliceAdmin.base, {
    Origin: aliceAdmin.base,
    ...aliceAdmin.headers,
  });
  const bobEvents = eventClient(bobAdmin.base, {
    Origin: bobAdmin.base,
    ...bobAdmin.headers,
  });
  let rejoined: ReturnType<typeof eventClient> | undefined;
  try {
    assertEquals((await aliceEvents.frame() as { type: string }).type, 'hello');
    assertEquals((await bobEvents.frame() as { type: string }).type, 'hello');
    await save(aliceAdmin, { 'admin.users': [alice] });
    assertEquals(await bounded(bobEvents.closed), 4401);
    assertEquals(await aliceEvents.frame(), {
      type: 'changed',
      topics: ['config', 'warnings'],
    });
    // Re-add Bob without Bob presenting the old cookie while removed; the
    // server must already have deleted Bob's persisted session rows on reload.
    await save(aliceAdmin, { 'admin.users': [alice, bob] });
    assertEquals(await aliceEvents.frame(), {
      type: 'changed',
      topics: ['config', 'warnings'],
    });
    const afterReadd = await bobAdmin.request('session');
    assertEquals((await afterReadd.json()).authenticated, false);
    const session = await signIn(server, 'bob', false);
    rejoined = eventClient(session.base, {
      Origin: session.base,
      ...session.headers,
    });
    assertEquals((await rejoined.frame() as { type: string }).type, 'hello');
    await server.replace(server.original.replace(`, '${bob}'`, ''));
    assertEquals(await bounded(rejoined.closed), 4401);
    assertEquals(await aliceEvents.frame(), {
      type: 'changed',
      topics: ['config', 'warnings'],
    });
    assertEquals(setting(await getConfig(aliceAdmin), 'admin.users').value, [
      alice,
    ]);
  } finally {
    await Promise.all([aliceEvents.stop(), bobEvents.stop(), rejoined?.stop()]);
  }
});

async function warnings(admin: Admin) {
  const response = await admin.request('warnings');
  assertEquals(response.status, 200);
  return (await response.json()).warnings as {
    id: string;
    fingerprint: string;
  }[];
}

Deno.test('media warning matches the byte cap policy and fingerprints both scopes', () => {
  const scope = { maxbytes: 0, maxagedays: 1, unopenedday: 1 };
  const cfg: Config['media']['cache'] = {
    maxbytes: 0,
    remote: scope,
    thumbnail: scope,
  };
  assertEquals(mediaCacheWarning(cfg)?.fingerprint, '0:0:0');
  assertEquals(mediaCacheWarning({ ...cfg, maxbytes: 1 }), null);
  const capped = { ...scope, maxbytes: 1 };
  assertEquals(
    mediaCacheWarning({ ...cfg, remote: capped })?.fingerprint,
    '0:1:0',
  );
  assertEquals(
    mediaCacheWarning({ ...cfg, remote: capped, thumbnail: capped }),
    null,
  );
});

Deno.test('warning dismissals are per-admin and do not survive a cap cycle', async () => {
  await using server = await openConfigServer({ admin: true });
  const aliceAdmin = await signIn(server, 'alice');
  const bobAdmin = await signIn(server, 'bob');
  const first = await warnings(aliceAdmin);
  assertEquals(first.length, 1);
  assertEquals(first[0].id, 'media_cache_unlimited');
  const path = `warnings/${first[0].id}/dismiss`;
  const dismissed = await aliceAdmin.request(path, { method: 'POST' });
  assertEquals(dismissed.status, 204);
  assertEquals(await warnings(aliceAdmin), []);
  assertEquals(await warnings(bobAdmin), first);
  await save(aliceAdmin, { 'media.cache.maxbytes': 1024 });
  // No warning reads while capped: config reload owns the occurrence transition.
  await save(aliceAdmin, { 'media.cache.maxbytes': null });
  assertEquals(await warnings(aliceAdmin), first);
  const dismissedAgain = await aliceAdmin.request(path, { method: 'POST' });
  assertEquals(dismissedAgain.status, 204);
  assertEquals(await warnings(aliceAdmin), []);
  await expectError(
    await bobAdmin.request('warnings/unknown/dismiss', { method: 'POST' }),
    404,
    'not_found',
  );
});
