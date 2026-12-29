import { assert, assertEquals, assertThrows } from '@std/assert';
import { join } from '@std/path';
import { AdminHttpError } from '#engine/admin/errors.ts';
import { ConfigError, loadConfig } from '#engine/config.ts';
import { certificatePin } from '#engine/facade/identity.ts';
import { ensureLinkCertificate } from '#root/api/setup/cert.ts';
import { writeInitialConfig } from '#root/api/setup/config-init.ts';
import {
  inspectFreeDiskBytes,
  MEDIA_CACHE_TIERS_GIB,
  suggestMediaCacheBytes,
} from '#root/api/setup/disk.ts';
import {
  decodeFacadePairingCode,
  decodeHomeEnrollmentCode,
  encodeFacadePairingCode,
  encodeHomeEnrollmentCode,
} from '#root/api/setup/pairing-code.ts';
import {
  formatBrowserUrl,
  initialAdminBindDefault,
  initialAdminPortDefault,
  needsInitialSetup,
  setupListenTarget,
} from '#root/api/setup/state.ts';

Deno.test('first run validates defaults before honoring setup bypasses', async () => {
  const cwd = await Deno.makeTempDir({ prefix: 'setup-core-' });
  try {
    await Deno.mkdir(join(cwd, 'defaults'));
    const defaults = join(cwd, 'defaults/communico.toml');
    await Deno.writeTextFile(defaults, '[server]\nport="broken"');
    assertThrows(
      () => needsInitialSetup(cwd, { COMMUNICO_SETUP: 'false' }),
      ConfigError,
    );
    await Deno.copyFile('defaults/communico.toml', defaults);
    const bypasses: Record<string, string>[] = [
      { COMMUNICO_SETUP: 'false' },
      { COMMUNICO_SERVER_NAME: '' },
      { COMMUNICO_SERVER_ROLE: 'home' },
    ];
    for (const env of bypasses) {
      assertEquals(needsInitialSetup(cwd, env), false);
    }
    const setup = needsInitialSetup(cwd, {
      COMMUNICO_CONFIG: 'local.toml',
      COMMUNICO_SETUP_ROLE: 'facade',
    });
    assert(setup);
    assertEquals(setup.defaultRole, 'facade');
    assertEquals(setup.targetPath, join(cwd, 'local.toml'));
    await Deno.writeTextFile(setup.targetPath, '');
    assertEquals(
      needsInitialSetup(cwd, { COMMUNICO_CONFIG: 'local.toml' }),
      false,
    );
    assert(needsInitialSetup(cwd, {}));
  } finally {
    await Deno.remove(cwd, { recursive: true });
  }
});

Deno.test('setup listener defaults and explicit overrides', () => {
  assertEquals(setupListenTarget({}), {
    hostname: '0.0.0.0',
    preferredPort: 80,
    fallbackPort: 8000,
  });
  assertEquals(
    setupListenTarget({
      COMMUNICO_SETUP_BIND: '::1',
      COMMUNICO_SETUP_PORT: '8080',
    }),
    {
      hostname: '::1',
      preferredPort: 8080,
      fallbackPort: null,
    },
  );
});

Deno.test('browser URLs format wildcard, loopback and IPv6 binds', () => {
  for (
    const [bind, port, expected] of [
      ['0.0.0.0', 80, 'http://<server-ip>'],
      ['::', 8000, 'http://<server-ip>:8000'],
      ['127.0.0.1', 8000, 'http://127.0.0.1:8000'],
      ['2001:db8::1', 80, 'http://[2001:db8::1]'],
      ['[::1]', 8009, 'http://[::1]:8009'],
    ] as const
  ) {
    assertEquals(formatBrowserUrl(bind, port), expected);
  }
});

Deno.test('setup Admin defaults inherit unless the environment pins them', () => {
  const base = loadConfig({
    defaultsPath: 'defaults/communico.toml',
    configPath: null,
    env: {},
  });
  assertEquals(initialAdminPortDefault(base.config, base.sources, 8000), 8000);
  assertEquals(
    initialAdminBindDefault(base.config, base.sources, {}),
    undefined,
  );
  assertEquals(
    initialAdminBindDefault(base.config, base.sources, {
      COMMUNICO_SETUP_DEFAULT_ADMIN_BIND: ' 0.0.0.0 ',
    }),
    '0.0.0.0',
  );
  assertEquals(
    initialAdminBindDefault(base.config, base.sources, {
      COMMUNICO_SETUP_DEFAULT_ADMIN_BIND: ' ',
    }),
    undefined,
  );

  const pinned = loadConfig({
    defaultsPath: 'defaults/communico.toml',
    configPath: null,
    env: {
      COMMUNICO_ADMIN_HTTP_BIND: '::1',
      COMMUNICO_ADMIN_HTTP_PORT: '8015',
      COMMUNICO_SETUP_DEFAULT_ADMIN_BIND: '0.0.0.0',
    },
  });
  assertEquals(
    initialAdminPortDefault(pinned.config, pinned.sources, 8000),
    8015,
  );
  assertEquals(
    initialAdminBindDefault(pinned.config, pinned.sources, {
      COMMUNICO_SETUP_DEFAULT_ADMIN_BIND: '0.0.0.0',
    }),
    '::1',
  );
});

Deno.test('media cache suggestion floors to the full disk ladder', () => {
  const gib = 1024 ** 3;
  assertEquals(suggestMediaCacheBytes(0).suggestedGiB, 1);
  for (const tier of MEDIA_CACHE_TIERS_GIB) {
    const freeBytes = tier * gib * 5;
    assertEquals(suggestMediaCacheBytes(freeBytes), {
      freeBytes,
      suggestedBytes: tier * gib,
      suggestedGiB: tier,
    });
  }
  assertEquals(suggestMediaCacheBytes(84 * gib).suggestedGiB, 10);
  assertEquals(suggestMediaCacheBytes(200 * gib).suggestedGiB, 25);
  assert(inspectFreeDiskBytes(join(Deno.cwd(), 'missing-parent/dir')) > 0);
});

Deno.test('setup pairing code round trips and rejects malformed, mismatched or extra certificates', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'setup-codes-' });
  try {
    const tls = await ensureLinkCertificate(
      join(dir, 'facade'),
      'edge.example',
    );
    const home = await ensureLinkCertificate(
      join(dir, 'home'),
      'haven.example',
    );
    const facade = {
      node: 'edge_1',
      url: 'https://edge.example:8443',
      facadePin: tls.pin,
      facadeCertPem: tls.cert,
      acme: 'off' as const,
    };
    const code = encodeFacadePairingCode(facade);
    const bundle = {
      server: 'hāv.en',
      home: { keyId: 'fixture' },
      homePin: home.pin,
    };
    const homeCode = encodeHomeEnrollmentCode({
      bundle,
      homeCertPem: home.cert,
    });
    assertEquals(decodeFacadePairingCode(` ${code}\n`), facade);
    assertEquals(decodeHomeEnrollmentCode(homeCode), {
      bundle,
      homeCertPem: home.cert,
    });
    for (
      const badCode of [
        `${code}=`,
        `${code}:x`,
        homeCode,
        'communico-facade-v1:IA',
        encodeFacadePairingCode({ ...facade, url: 'http://edge.example' }),
        encodeFacadePairingCode({
          ...facade,
          url: 'https://edge.example/other',
        }),
        encodeFacadePairingCode({ ...facade, facadePin: 'xxx' }),
        encodeFacadePairingCode({ ...facade, facadeCertPem: home.cert }),
        encodeFacadePairingCode({
          ...facade,
          facadeCertPem: tls.cert + home.cert,
        }),
        encodeFacadePairingCode({ ...facade, node: '' }),
      ]
    ) {
      const error = assertThrows(
        () => decodeFacadePairingCode(badCode),
        AdminHttpError,
      );
      assertEquals(error.code, 'invalid_pairing_code');
    }
    assertThrows(() => decodeHomeEnrollmentCode(code), AdminHttpError);
    const mismatch = encodeHomeEnrollmentCode({
      bundle,
      homeCertPem: tls.cert,
    });
    assertEquals(
      assertThrows(() => decodeHomeEnrollmentCode(mismatch), AdminHttpError)
        .code,
      'invalid_pairing_code',
    );
    assertThrows(
      () => decodeHomeEnrollmentCode('communico-home-v1:W10'),
      AdminHttpError,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('setup link TLS keeps an existing key and uses its certificate pin', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'setup-cert-' });
  try {
    const tls = await ensureLinkCertificate(join(dir, 'tls'), 'edge.example');
    const before = await Deno.readTextFile(tls.keyPath);
    assertEquals(
      tls.pin,
      certificatePin(await Deno.readTextFile(tls.certPath)),
    );
    assertEquals((await Deno.stat(tls.keyPath)).mode! & 0o777, 0o600);
    assertEquals((await Deno.stat(tls.certPath)).mode! & 0o777, 0o600);
    assertEquals(
      await ensureLinkCertificate(join(dir, 'tls'), 'edge.example'),
      tls,
    );
    assertEquals(await Deno.readTextFile(tls.keyPath), before);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('initial config validates the merged result and atomically preserves an existing overlay', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'setup-config-' });
  try {
    const defaultsPath = 'defaults/communico.toml';
    const configPath = join(dir, 'config/communico.toml');
    assertThrows(
      () =>
        writeInitialConfig(configPath, defaultsPath, {
          server: { port: 99999 },
        }, {}),
      AdminHttpError,
    );
    assertThrows(() => Deno.statSync(configPath), Deno.errors.NotFound);
    writeInitialConfig(configPath, defaultsPath, {
      server: { name: 'haven.example' },
    }, {});
    const error = assertThrows(
      () =>
        writeInitialConfig(configPath, defaultsPath, {
          server: { name: 'different.example' },
        }, {}),
      AdminHttpError,
    );
    assertEquals(error.code, 'config_conflict');
    assertEquals(
      loadConfig({ defaultsPath, configPath, env: {} }).config.server.name,
      'haven.example',
    );
    assertEquals((await Deno.stat(configPath)).mode! & 0o777, 0o640);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
