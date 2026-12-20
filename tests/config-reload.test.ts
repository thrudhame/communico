import { assert, assertEquals, assertThrows } from '@std/assert';
import { CONFIG_LEAVES, configLeafMeta } from '#engine/config-meta.ts';
import { overlayRevision, planConfigReload } from '#engine/config-reload.ts';
import { ConfigError, loadConfig, setConfigForTests } from '#engine/config.ts';
import {
  caCertsPem,
  invalidateCaCertsOnReload,
  resetCaCertsForTests,
} from '#engine/federation/resolve.ts';
import { parse } from '@std/toml';
import { overlayChanges, overlayComments } from '#engine/config-write.ts';
import { AdminHttpError } from '#engine/admin/errors.ts';
import { openConfigServer } from '#tests/helpers/config-server.ts';
import { pause } from '#tests/helpers/server-process.ts';

const defaultsPath = 'defaults/communico.toml';

Deno.test('every schema leaf has honest metadata and integer bounds', () => {
  const entries = Object.fromEntries(CONFIG_LEAVES.map(function metadata(leaf) {
    return [leaf.key, configLeafMeta(leaf, 0)];
  }));
  assertEquals(Object.keys(entries).length, 162);
  for (const [key, meta] of Object.entries(entries)) {
    assert(key.startsWith(`${meta.section}.`) && meta.description.length > 0);
    if (meta.type === 'int') assert(meta.min! <= meta.max!);
  }
  assertEquals(entries['server.name'].apply, 'restart');
  assertEquals(entries['facade.allowstaleauth'].apply, 'live');
  assertEquals(entries['media.thumbnailworkers'].apply, 'live');
  assertEquals(entries['media.maxvariants'].apply, 'live');
  assertEquals(entries['store.checkpointlogbytes'].apply, 'live');
  assertEquals(entries['store.maxopenfiles'].apply, 'live');
  assertEquals(entries['store.idleseconds'].apply, 'live');
  assertEquals(entries['facade.pollseconds'].apply, 'live');
  assertEquals(entries['facade.reconnectmaxseconds'].apply, 'live');
  assertEquals(entries['facade.outbound'].apply, 'live');
  assertEquals(entries['facade.storagebudgetbytes'].apply, 'live');
  assertEquals(entries['facade.replicatecredentials'].apply, 'live');
  assertEquals(entries['facade.authmaxstalehours'].apply, 'live');
  assertEquals(entries['facade.batchmaxbytes'].apply, 'live');
  assertEquals(entries['facade.batchmaxitems'].apply, 'live');
  assertEquals(entries['media.cleanupseconds'].apply, 'live');
  assertEquals(entries['facade.mailboxmaxagedays'].apply, 'unused');
  assertEquals(entries['facade.replicaterooms'].apply, 'unused');
  assertEquals(entries['facade.replicaterooms'].allowed, ['local']);
  assertEquals(entries['admin.http.port'].max, 65535);
  assertEquals(entries['media.cleanupseconds'].max, 2147483);
  assertEquals(
    Object.keys(entries).filter((key) => entries[key].secret),
    ['turn.secret', 'turn.password'],
  );
});

Deno.test('overlay revisions compare TOML values independently of formatting', () => {
  const original = parse('[admin]\nusers=["@a:test"]\n[server]\nport=8009');
  const reordered = parse(
    'server.port = 8_009\n# comment\nadmin.users = ["@a:test"]',
  );
  assertEquals(overlayRevision(original), overlayRevision(reordered));
  assert(
    overlayRevision(original) !== overlayRevision(parse('server.port=8009')),
  );
});

Deno.test('reload planning preserves startup values, switches live values and reports removals', () => {
  const running = loadConfig({
    defaultsPath,
    configPath: null,
    env: {
      COMMUNICO_ADMIN_USERS: '@a:test,@b:test',
      COMMUNICO_SERVER_PORT: '8000',
    },
  });
  const candidate = loadConfig({
    defaultsPath,
    configPath: null,
    env: {
      COMMUNICO_ADMIN_USERS: '@a:test',
      COMMUNICO_FACADE_MAILBOXMAXAGEDAYS: '4',
    },
  });
  const change = planConfigReload(running, candidate);
  assertEquals(change.next.server.port, 8000);
  assertEquals(change.sources['server.port'], 'env');
  assertEquals(change.next.admin.users, ['@a:test']);
  assertEquals(change.next.facade.mailboxmaxagedays, 4);
  assertEquals(change.pendingRestart, ['server.port']);
  assertEquals(change.changedLive, ['admin.users']);
  assertEquals(change.changedUnused, ['facade.mailboxmaxagedays']);
  assertEquals(change.removedAdminUsers, ['@b:test']);
  assertEquals(planConfigReload(running, running).pendingRestart, []);
});

Deno.test('reload planning preserves restart-leaf source when value matches default', () => {
  const running = loadConfig({
    defaultsPath,
    configPath: null,
    env: {
      COMMUNICO_SERVER_ROLE: 'facade',
      COMMUNICO_SERVER_NAME: 'matrix.example.org',
      COMMUNICO_FACADE_ACME: 'production',
    },
  });
  const candidate = loadConfig({
    defaultsPath,
    configPath: null,
    env: {
      COMMUNICO_SERVER_ROLE: 'facade',
      COMMUNICO_SERVER_NAME: 'matrix.example.org',
      COMMUNICO_FACADE_ACME: 'off',
      COMMUNICO_FEDERATION_CERT: running.config.federation.cert,
    },
  });
  const planned = planConfigReload(running, candidate);
  assertEquals(planned.sources['federation.cert'], 'defaults');
  assertEquals(planned.pendingRestart, ['facade.acme']);
});

Deno.test('reload planning refuses a live value incompatible with the boot identity', () => {
  const running = loadConfig({
    defaultsPath,
    configPath: null,
    env: {
      COMMUNICO_SERVER_NAME: 'not a server',
    },
  });
  const candidate = loadConfig({
    defaultsPath,
    configPath: null,
    env: {
      COMMUNICO_SERVER_NAME: 'communico.test',
      COMMUNICO_FEDERATION_SERVESERVERWELLKNOWN: 'true',
    },
  });
  assertThrows(
    function plan() {
      planConfigReload(running, candidate);
    },
    ConfigError,
    'federation discovery',
  );
});

Deno.test('federation CA reads refresh on live configuration reload', () => {
  const dir = Deno.makeTempDirSync({ prefix: 'config-ca-' });
  try {
    const first = `${dir}/first.pem`;
    const second = `${dir}/second.pem`;
    Deno.writeTextFileSync(first, 'first');
    Deno.writeTextFileSync(second, 'second');
    resetCaCertsForTests();
    setConfigForTests({ federation: { cacerts: [first] } });
    assertEquals(caCertsPem(), ['first']);
    // Failed reloads keep the active memoized CA bundle.
    Deno.writeTextFileSync(first, 'first renewed');
    invalidateCaCertsOnReload({ ok: false });
    assertEquals(caCertsPem(), ['first']);
    // Successful live reloads refresh both in-place rotations and path changes.
    invalidateCaCertsOnReload({ ok: true });
    assertEquals(caCertsPem(), ['first renewed']);
    setConfigForTests({ federation: { cacerts: [second] } });
    invalidateCaCertsOnReload({ ok: true });
    assertEquals(caCertsPem(), ['second']);
  } finally {
    setConfigForTests({});
    resetCaCertsForTests();
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test('overlay changes remove overrides, preserve siblings, and refuse env leaves', () => {
  const before = {
    admin: { http: { port: 8009, origins: ['https://example.test'] } },
  };
  assertEquals(overlayChanges(before, { 'admin.http.port': null }, {}), {
    admin: { http: { origins: ['https://example.test'] } },
  });
  assertEquals(before.admin.http.port, 8009);
  assertEquals(
    overlayChanges({ admin: { http: { port: 8009 } } }, {
      'admin.http.port': null,
    }, {}),
    {},
  );
  const error = assertThrows(
    () =>
      overlayChanges(before, { 'admin.http.port': 1 }, {
        COMMUNICO_ADMIN_HTTP_PORT: '8009',
      }),
    AdminHttpError,
  );
  assertEquals(error.code, 'env_overridden');
  assertEquals(error.details?.env, 'COMMUNICO_ADMIN_HTTP_PORT');
  assertThrows(
    () => overlayChanges(before, { 'admin.http.port': 'one' }, {}),
    AdminHttpError,
  );
  assertThrows(
    () => overlayChanges(before, { 'admin.http': {} }, {}),
    AdminHttpError,
  );
});

Deno.test('TOML comments survive rewriting without copying hashes in secret strings', () => {
  const text = [
    '# original',
    'password = "first \\"#private" # after basic',
    "secret = '''private # inside",
    "# also inside ''' # after literal",
    'uris = ["x#url", # in array',
    '"y"]',
  ].join('\n');
  assertEquals(overlayComments(text), [
    '# original',
    '# after basic',
    '# after literal',
    '# in array',
  ]);
});

async function discovery(server: Awaited<ReturnType<typeof openConfigServer>>) {
  const response = await fetch(`${server.matrix}/.well-known/matrix/client`);
  assertEquals(response.status, 200);
  const body = await response.json();
  return [body['m.homeserver'].base_url, response.headers.get('Cache-Control')];
}

async function waitForDiscovery(
  server: Awaited<ReturnType<typeof openConfigServer>>,
  expected: string,
) {
  const deadline = Date.now() + 10000;
  for (;;) {
    const [url] = await discovery(server);
    if (url === expected) return;
    assert(Date.now() < deadline, `Expected ${expected}; got ${url}`);
    await pause(25);
  }
}

Deno.test('main watches atomic overlay saves, rejects invalid edits and keeps env precedence', async () => {
  await using server = await openConfigServer({
    env: { COMMUNICO_WELLKNOWN_CLIENTMAXAGE: '44' },
  });
  assertEquals(await discovery(server), [
    'https://before.example',
    'max-age=44',
  ]);
  const changed = server.original
    .replace('port = 0', 'port = 18008')
    .replace('before.example', 'watch.example')
    .replace('clientmaxage = 12', 'clientmaxage = 3');
  await server.replace(changed);
  // No manual reload before observing the Matrix endpoint.
  await waitForDiscovery(server, 'https://watch.example');
  assertEquals(await discovery(server), [
    'https://watch.example',
    'max-age=44',
  ]);
  const pending = await server.reloadUnix();
  assertEquals(pending.restartRequired, true);
  assertEquals(pending.pendingRestart, ['server.port']);
  await server.replace(`${changed}\nclientextra = "not JSON"\n`);
  await server.waitFor(/config reload: config: wellknown.clientextra/);
  assertEquals(await discovery(server), [
    'https://watch.example',
    'max-age=44',
  ]);
  const invalid = await server.reloadUnix();
  assertEquals(invalid.ok, false);
  assertEquals(invalid.revision, pending.revision);
  assertEquals(invalid.lastReloadError.ok, false);
  assertEquals(invalid.pendingRestart, ['server.port']);
  await server.replace(
    server.original.replace('before.example', 'repaired.example'),
  );
  await waitForDiscovery(server, 'https://repaired.example');
  const repaired = await server.reloadUnix();
  assertEquals(repaired.restartRequired, false);
  assertEquals(repaired.lastReloadError, null);
});

Deno.test('main handles real SIGHUP and rereads the overlay without a watch event', async () => {
  await using server = await openConfigServer({ symlink: true });
  assertEquals(await discovery(server), [
    'https://before.example',
    'max-age=12',
  ]);
  // The rename is in a different directory from the configured overlay name.
  await server.replace(
    server.original.replace('before.example', 'signal.example'),
  );
  server.child.kill('SIGHUP');
  await waitForDiscovery(server, 'https://signal.example');
});
