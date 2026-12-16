import { assert, assertEquals, assertThrows } from '@std/assert';
import { ConfigError, loadConfig, setConfigForTests } from '#engine/config.ts';
import { canActivateRoaming, type Hello } from '#engine/facade/client.ts';
import { ManagedTls } from '#engine/tls/custody.ts';
import {
  lanMatrixHandler,
  observeHomeLanTls,
  startHomeLanHttps,
} from '#root/api/home-lan-https.ts';
import { latch, watchdog } from './support/ordering.ts';
import { nodeId, server, withPair } from './support/roaming-pair.ts';

function load(env: Record<string, string> = {}) {
  return loadConfig({
    defaultsPath: 'defaults/communico.toml',
    configPath: null,
    env,
  }).config;
}

const paired = {
  COMMUNICO_SERVER_NAME: 'matrix.example.test',
  COMMUNICO_FACADE_NODES: 'edge_a',
  COMMUNICO_FACADE_ACME: 'production',
  COMMUNICO_FACADE_PHASE: 'f2',
  COMMUNICO_FACADE_URL: 'https://link.example.test:9443',
};

Deno.test('activation negotiation requires devices, keys, inbox and readiness', () => {
  const hello: Hello = {
    revision: 1,
    scopes: [],
    incoming: [],
    outgoing: [],
    exportAcks: [],
    roamingDevices: true,
    roamingKeys: true,
    roamingInbox: true,
    roamingReady: true,
  };
  assertEquals(canActivateRoaming(hello), true);
  for (
    const name of [
      'roamingDevices',
      'roamingKeys',
      'roamingInbox',
      'roamingReady',
    ] as const
  ) {
    const legacy = { ...hello };
    delete legacy[name];
    assertEquals(canActivateRoaming(legacy), false, name);
  }
});

Deno.test('LAN HTTPS is off by default and supports concrete RFC1918 and ULA binds', () => {
  assertEquals(Reflect.get(load(), 'lanhttps'), { bind: '', port: 443 });
  for (const bind of ['10.1.2.3', '172.31.0.1', '192.168.90.2', 'fd00::2']) {
    assertEquals(
      Reflect.get(
        load({ ...paired, COMMUNICO_LANHTTPS_BIND: bind }),
        'lanhttps',
      ),
      { bind, port: 443 },
    );
  }
});

Deno.test('LAN handler dispatches client, media and client discovery only', async () => {
  let dispatched = '';
  const handle = lanMatrixHandler((request) => {
    dispatched = new URL(request.url).pathname;
    return new Response('matrix');
  });
  const info = {
    completed: Promise.resolve(),
    remoteAddr: {
      transport: 'tcp' as const,
      hostname: '192.168.90.3',
      port: 1337,
    },
  };
  const allowed = [
    '/_matrix/client/versions',
    '/_matrix/media/v3/download/matrix.example.test/a',
    '/.well-known/matrix/client',
    '/_matrix/client/v3/devices/desk%2Fwork%25%2E',
  ];
  for (const path of allowed) {
    assertEquals(
      await (await handle(
        new Request('https://matrix.example.test' + path),
        info,
      )).text(),
      'matrix',
    );
    assertEquals(dispatched, path);
  }
  dispatched = '';
  for (
    const path of [
      '/_matrix/client/../../v1/facade/tls/status',
      '/_matrix/client/%2e%2e/%2e%2e/v1/facade/tls/status',
      '/_matrix/federation/v1/version',
      '/.well-known/matrix/server',
      '/.well-known/acme-challenge/token',
      '/v1/facade/tls/rotate',
    ]
  ) {
    const response = await handle(
      new Request('https://matrix.example.test' + path),
      info,
    );
    assertEquals(response.status, 404);
    await response.body?.cancel();
    assertEquals(dispatched, '');
  }
});

Deno.test('LAN status distinguishes absence from a listener failure', async () => {
  const links = {
    tlsStatus: () =>
      Promise.resolve({ node: 'edge_a', error: 'link' as const }),
  };
  assertEquals(await observeHomeLanTls(links, undefined), {
    node: 'edge_a',
    error: 'link',
  });
  const listener = { ready: false, issue: null };
  const status = { listener, error: 'bind' as const, lanEnabled: true };
  assertEquals(
    await observeHomeLanTls(links, {
      status: () => status,
      close: () => Promise.resolve(),
    }),
    { node: 'edge_a', ...status },
  );
});

Deno.test('LAN status clears a transient material error after a read without a new cut', async function recoverMaterialRead() {
  await withPair(async (f) => {
    const serverDb = await f.home.server();
    const { grant } = await f.hp.connection(f.pairing);
    assert(grant);
    const custody = await ManagedTls.open({
      profile: { name: server, environment: 'production' },
      role: 'home',
      db: serverDb,
      storeDir: f.home.directory,
      pairings: f.hp,
      configuredNodes: [nodeId],
      validate: () => Promise.resolve(),
    });
    const enteredRetry = latch();
    const allowRetry = latch();
    const nextRead = latch();
    const serving = custody.serving.bind(custody);
    let reads = 0;
    custody.serving = async function transientFailure(...args) {
      reads++;
      if (reads === 1) throw new Error('fixture material read failed');
      if (reads === 2) {
        enteredRetry.release();
        await allowRetry.wait;
      } else {
        nextRead.release();
      }
      return await serving(...args);
    };
    function unexpectedEgress(): Promise<never> {
      throw new Error('LAN material reads do not dispatch egress');
    }
    const links = {
      dispatch: unexpectedEgress,
      selectEdus: unexpectedEgress,
      recovery: undefined,
      currentTls: () => Promise.resolve({ custody, pairings: f.hp, grant }),
      close: () => Promise.resolve(),
      rotateTls: undefined,
      tlsStatus: () => Promise.resolve({ node: nodeId }),
    };
    const settings = {
      server: { name: server },
      lanhttps: { bind: '192.168.90.2' },
    };
    setConfigForTests(settings);
    const lan = startHomeLanHttps(links, () => new Response());
    assert(lan);
    try {
      await watchdog(enteredRetry.wait, 'material failure reported');
      const before = await observeHomeLanTls(links, lan);
      assertEquals(before.error, 'material');
      assertEquals(before.listener, { ready: false, issue: null });
      allowRetry.release();
      await watchdog(nextRead.wait, 'successful material read processed');
      const after = await observeHomeLanTls(links, lan);
      assertEquals(after.listener, before.listener);
      assertEquals(after.error, undefined);
    } finally {
      allowRetry.release();
      await lan.close();
      setConfigForTests({});
    }
  });
});

Deno.test('LAN HTTPS refuses unsafe bind and split-DNS link configurations', () => {
  for (
    const bind of [
      '0.0.0.0',
      '::',
      '127.0.0.1',
      '172.32.0.1',
      '1.2.3.4',
      '::ffff:192.168.1.2',
      'fe80::2',
      'home.home',
    ]
  ) {
    assertThrows(
      () => load({ ...paired, COMMUNICO_LANHTTPS_BIND: bind }),
      ConfigError,
      'lanhttps.bind',
    );
  }
  const overrides: Record<string, string>[] = [
    { COMMUNICO_FACADE_URL: 'https://matrix.example.test.:9443' },
    { COMMUNICO_FACADE_URL: 'https://192.168.90.3:9443' },
    { COMMUNICO_FACADE_ACME: 'staging' },
    { COMMUNICO_FACADE_ACME: 'off' },
    { COMMUNICO_SERVER_ROLE: 'facade' },
  ];
  for (const override of overrides) {
    assertThrows(
      () =>
        load({
          ...paired,
          COMMUNICO_LANHTTPS_BIND: '192.168.90.2',
          ...override,
        }),
      ConfigError,
      'lanhttps',
    );
  }
});
