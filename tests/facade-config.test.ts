import { assertEquals, assertThrows } from '@std/assert';
import {
  ConfigError,
  configuredTlsProfile,
  loadConfig,
} from '#engine/config.ts';

function load(env: Record<string, string> = {}) {
  return loadConfig({
    defaultsPath: 'defaults/communico.toml',
    configPath: null,
    env,
  }).config;
}

Deno.test('managed TLS uses only server.name and rejects explicit facade overrides of even the default manual paths', async () => {
  assertEquals(load().facade.acme, 'off');
  const env = {
    COMMUNICO_SERVER_ROLE: 'facade',
    COMMUNICO_FACADE_ACME: 'staging',
    COMMUNICO_SERVER_NAME: 'XN--BCHER-KVA.example.org',
    COMMUNICO_FACADE_URL: 'https://unrelated.example.org:9000',
  };
  const cfg = load(env);
  assertEquals(cfg.server.name, env.COMMUNICO_SERVER_NAME);
  assertEquals(configuredTlsProfile(cfg), {
    name: 'xn--bcher-kva.example.org',
    environment: 'staging',
  });
  for (
    const name of [
      'host.home',
      'host.test:443',
      '127.0.0.1',
      '127.1',
      '[::1]',
      '*.a.test',
      'bücher.example.org',
      'host.test.',
    ]
  ) {
    assertThrows(
      () => load({ ...env, COMMUNICO_SERVER_NAME: name }),
      ConfigError,
      'public DNS hostname',
    );
  }
  assertThrows(
    () => load({ ...env, COMMUNICO_FACADE_ACME: 'unknown' }),
    ConfigError,
    'facade.acme',
  );
  assertThrows(
    () => load({ ...env, COMMUNICO_FEDERATION_CERT: cfg.federation.cert }),
    ConfigError,
    'explicit env setting',
  );
  const configPath = await Deno.makeTempFile();
  try {
    await Deno.writeTextFile(
      configPath,
      `[federation]\nkey = ${JSON.stringify(cfg.federation.key)}\n`,
    );
    const read = (env: Record<string, string>) =>
      loadConfig({ defaultsPath: 'defaults/communico.toml', configPath, env })
        .config;
    assertThrows(() => read(env), ConfigError, 'explicit config setting');
    assertEquals(
      read({ ...env, COMMUNICO_FACADE_ACME: 'off' }).federation.key,
      cfg.federation.key,
    );
  } finally {
    await Deno.remove(configPath);
  }
});

Deno.test('facade storage budget accepts default, uncapped and aggregate bytes', () => {
  assertEquals(load().facade.storagebudgetbytes, -1);
  const withBudget = (bytes: string) =>
    load({ COMMUNICO_FACADE_STORAGEBUDGETBYTES: bytes }).facade
      .storagebudgetbytes;
  assertEquals(withBudget('0'), 0);
  assertEquals(withBudget('16777216'), 16 * 1024 * 1024);
  assertThrows(() => withBudget('-2'), ConfigError, 'storagebudgetbytes');
});

Deno.test('facade configuration preserves standalone home and exposes typed layered settings', () => {
  assertEquals(load().server.role, 'home');
  assertEquals(load().facade.nodes, []);
  const cfg = load({
    COMMUNICO_SERVER_ROLE: 'facade',
    COMMUNICO_FACADE_NODEID: 'edge_a',
    COMMUNICO_FACADE_NOTIFY: 'sse',
  });
  assertEquals(cfg.server.role, 'facade');
  assertEquals(cfg.facade.nodeid, 'edge_a');
  assertEquals(cfg.facade.notify, 'sse');
  assertEquals(cfg.facade.maxofflinedays, 0);
  assertEquals(cfg.facade.replicatecredentials, true);
  assertEquals(cfg.facade.allowstaleauth, true);
  assertEquals(cfg.facade.authmaxstalehours, 0);
  const strict = load({
    COMMUNICO_FACADE_PHASE: 'f2',
    COMMUNICO_FACADE_REPLICATECREDENTIALS: 'false',
    COMMUNICO_FACADE_ALLOWSTALEAUTH: 'false',
    COMMUNICO_FACADE_AUTHMAXSTALEHOURS: '2',
  });
  assertEquals(strict.facade.phase, 'f2');
  assertEquals(strict.facade.replicatecredentials, false);
  assertEquals(strict.facade.allowstaleauth, false);
  assertEquals(strict.facade.authmaxstalehours, 2);
});

Deno.test('managed TLS accepts one through five facades and rejects an empty or oversized fleet', () => {
  const configure = (count: number) =>
    load({
      COMMUNICO_SERVER_NAME: 'logical.test',
      COMMUNICO_FACADE_ACME: 'production',
      COMMUNICO_FACADE_NODES: Array.from(
        { length: count },
        (_, i) => `edge_${i}`,
      ).join(','),
    });
  for (const count of [1, 2, 5]) {
    assertEquals(configure(count).facade.nodes.length, count);
  }
  for (const count of [0, 6]) {
    assertThrows(() => configure(count), ConfigError, 'facade.nodes');
  }
});

Deno.test('facade configuration refuses unsupported role, protocol modes and unsafe durations', () => {
  for (
    const [key, value] of [
      ['COMMUNICO_SERVER_ROLE', 'proxy'],
      ['COMMUNICO_FACADE_PHASE', 'f3'],
      ['COMMUNICO_FACADE_NOTIFY', 'rpc'],
      ['COMMUNICO_FACADE_OUTBOUND', 'tunnel'],
      ['COMMUNICO_FACADE_POLLSECONDS', '2147484'],
      ['COMMUNICO_FACADE_MAILBOXMAXBYTES', '-1'],
      ['COMMUNICO_FACADE_AUTHMAXSTALEHOURS', '-1'],
      ['COMMUNICO_FACADE_REPLICATECREDENTIALS', '0'],
    ]
  ) {
    assertThrows(() => load({ [key]: value }), ConfigError);
  }
});
