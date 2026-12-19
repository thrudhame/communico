import { assert, assertEquals, assertThrows } from '@std/assert';
import { CONFIG_LEAVES, configLeafMeta } from '#engine/config-meta.ts';
import { overlayRevision, planConfigReload } from '#engine/config-reload.ts';
import { ConfigError, loadConfig, setConfigForTests } from '#engine/config.ts';
import { caCertsPem } from '#engine/federation/resolve.ts';
import { parse } from '@std/toml';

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
  assertEquals(entries['facade.allowstaleauth'].apply, 'restart');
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

Deno.test('federation CA reads follow the active configuration snapshot', () => {
  const dir = Deno.makeTempDirSync({ prefix: 'config-ca-' });
  try {
    const first = `${dir}/first.pem`;
    const second = `${dir}/second.pem`;
    Deno.writeTextFileSync(first, 'first');
    Deno.writeTextFileSync(second, 'second');
    setConfigForTests({ federation: { cacerts: [first] } });
    assertEquals(caCertsPem(), ['first']);
    setConfigForTests({ federation: { cacerts: [second] } });
    assertEquals(caCertsPem(), ['second']);
    Deno.writeTextFileSync(first, 'first renewed');
    setConfigForTests({ federation: { cacerts: [first] } });
    assertEquals(caCertsPem(), ['first renewed']);
  } finally {
    setConfigForTests({});
    Deno.removeSync(dir, { recursive: true });
  }
});
