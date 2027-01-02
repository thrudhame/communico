import { createHash } from 'node:crypto';
import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
} from '@std/assert';
import { join } from '@std/path';
import { AdminHttpError } from '#engine/admin/errors.ts';
import {
  generateRecoveryKit,
  generateWriterKeyPair,
  type RecoveryKit,
  signRetentionRecord,
} from '#engine/backup/automated/kit.ts';
import {
  applySetupRestore,
  handleSetupRestoreRequest,
  inspectSetupRestore,
  type SetupRestoreContext,
  type SetupRestoreDependencies,
} from '#root/api/setup/restore.ts';
import {
  LocalBackupAdapter,
  sweepUnreachableObjects,
} from '#engine/backup/automated/repository.ts';
import { publishEncryptedPoint } from '#engine/backup/automated/verify.ts';
import { loadConfig } from '#engine/config.ts';
import {
  b2Authorization,
  b2Endpoint,
  b2Keys,
  b2Token,
  readPermissions,
} from './b2-fixtures.ts';
import { createAdminApi } from '#root/web/src/client/api.ts';
import {
  createSetupFlow,
  isTrustedSetupTransport,
  type SetupState,
} from '#root/web/src/client/setup.ts';
import type {
  BackupDestinationTarget,
  BackupRecoveryPreview,
  SetupRestoreInspection,
  SetupRestoreResult,
} from '#root/web/src/protocol/types.ts';

const encoder = new TextEncoder();
const cutAt = '2026-12-29T04:00:00.000Z';
const bootstrapCode = 'bootstrap-console-secret';

async function withTempRoot(fn: (root: string) => Promise<void>) {
  const root = await Deno.makeTempDir({ prefix: 'setup-restore-' });
  try {
    await fn(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

async function makeKit(role: 'home' | 'facade' = 'home') {
  const writer = await generateWriterKeyPair();
  const kit = await generateRecoveryKit({
    installationId: 'setup-restore-test',
    role,
    writerKeyId: writer.keyId,
    writerPublicKeyB64: writer.publicKeyB64,
    createdAt: cutAt,
  });
  return { writer, kit };
}

function freePort(): number {
  const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const port = listener.addr.port;
  listener.close();
  return port;
}

function localTarget(root: string): BackupDestinationTarget {
  return {
    kind: 'local',
    root,
    expectedDev: null,
    sameMachineWarning: false,
  };
}

function preview(
  overrides: Partial<BackupRecoveryPreview> = {},
): BackupRecoveryPreview {
  return {
    pointId: 'point-one',
    role: 'home',
    cutAt,
    lossWindowMs: 0,
    itemCount: 1,
    totalBytes: 4,
    counts: { rooms: 1, accounts: 1, media: 0 },
    configCategories: ['store'],
    externalDependencies: [],
    includesManagedHttpsKeys: false,
    ...overrides,
  };
}

function context(
  root: string,
  dependencies: SetupRestoreContext['dependencies'] = {},
): SetupRestoreContext {
  const env = {
    COMMUNICO_STORE_DIR: join(root, 'live-store'),
    COMMUNICO_MEDIA_ROOT: join(root, 'media'),
  };
  const loaded = loadConfig({
    defaultsPath: 'defaults/communico.toml',
    configPath: null,
    env,
  });
  return {
    setup: {
      required: true,
      targetPath: join(root, 'config/communico.toml'),
      defaultsPath: 'defaults/communico.toml',
      defaultRole: 'home',
    },
    config: loaded.config,
    env,
    setupAddress: { hostname: '127.0.0.1', port: freePort() },
    recoveryBootstrapCode: bootstrapCode,
    dependencies,
  };
}

function peer(hostname = '127.0.0.1'): Deno.ServeHandlerInfo<Deno.NetAddr> {
  return {
    remoteAddr: { transport: 'tcp', hostname, port: 12345 },
  } as Deno.ServeHandlerInfo<Deno.NetAddr>;
}

function request(
  body: unknown,
  code?: string,
  url = 'http://127.0.0.1:8000/api/v1/setup/restore/inspect',
): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(code === undefined ? {} : { 'X-Communico-Recovery-Code': code }),
    },
    body: JSON.stringify(body),
  });
}

function applyBody(
  kit: RecoveryKit,
  target: BackupDestinationTarget,
  adminPort: number,
): Record<string, unknown> {
  return {
    target,
    kit,
    replace: true,
    oldServerFenced: true,
    serverName: 'haven.example',
    publicUrl: 'https://haven.example',
    adminBind: '127.0.0.1',
    adminPort,
    mediaCacheBytes: 1024 ** 3,
    federationEnabled: false,
    allowUnencryptedCreation: false,
  };
}

Deno.test('setup restore refuses untrusted peers and missing or wrong console codes', async () => {
  await withTempRoot(async (root) => {
    const { kit } = await makeKit();
    const target = localTarget(join(root, 'repository'));
    const ctx = await context(root);
    const untrusted = await handleSetupRestoreRequest(
      request({ target, kit }, bootstrapCode),
      peer('192.0.2.20'),
      ctx,
    );
    assertEquals(untrusted.status, 403);
    assertEquals((await untrusted.json()).code, 'trusted_transport_required');

    for (const code of [undefined, 'wrong-code']) {
      const response = await handleSetupRestoreRequest(
        request({ target, kit }, code),
        peer(),
        ctx,
      );
      assertEquals(response.status, 401);
      assertEquals((await response.json()).code, 'recovery_code_invalid');
    }

    const https = await handleSetupRestoreRequest(
      request(
        { target, kit: {} },
        bootstrapCode,
        'https://backup.example/api/v1/setup/restore/inspect',
      ),
      peer('192.0.2.20'),
      ctx,
    );
    assertEquals(https.status, 400);
    assertEquals((await https.json()).code, 'invalid_recovery_kit');
  });
});

Deno.test('setup B2 discovery requires trusted transport and console code but only read permissions', async () => {
  await withTempRoot(async (root) => {
    let calls = 0;
    const ctx = context(root, {
      b2Fetch: () => {
        calls++;
        if (calls > 1) {
          return Promise.resolve(
            new Response(`${b2Token} ${b2Keys.applicationKey}`, {
              status: 403,
            }),
          );
        }
        return Promise.resolve(Response.json(b2Authorization(readPermissions)));
      },
    });
    const url = 'http://127.0.0.1:8000/api/v1/setup/restore/b2/buckets';
    const discover = (code?: string, address = '127.0.0.1') =>
      handleSetupRestoreRequest(request(b2Keys, code, url), peer(address), ctx);
    assertEquals((await discover()).status, 401);
    assertEquals((await discover('wrong-code')).status, 401);
    assertEquals((await discover(bootstrapCode, '192.0.2.20')).status, 403);
    assertEquals(calls, 0);
    const result = await discover(bootstrapCode);
    assertEquals(result.status, 200);
    assertEquals(await result.json(), {
      endpoint: b2Endpoint,
      region: 'us-west-001',
      buckets: ['home-backups'],
      namePrefix: 'home/',
    });
    const failure = await discover(bootstrapCode);
    assertEquals(failure.status, 400);
    const error = await failure.text();
    assertStringIncludes(error, 'b2_discovery_failed');
    for (const secret of [b2Token, b2Keys.applicationKey, bootstrapCode]) {
      assertFalse(error.includes(secret));
    }
    assertEquals(calls, 2);
    assertEquals(await Array.fromAsync(Deno.readDir(root)), []);
  });
});

Deno.test('setup restore redacts kit, bootstrap and destination credential errors', async () => {
  await withTempRoot(async (root) => {
    const { kit } = await makeKit();
    const target: BackupDestinationTarget = {
      kind: 'webdav',
      config: {
        baseUrl: 'https://backup.example/dav',
        username: 'destination-user',
        password: 'destination-password',
      },
    };
    const ctx = await context(root, {
      inspect: () =>
        Promise.reject(
          new Error(
            `failed ${kit.identity} ${bootstrapCode} destination-password destination-user AGE-SECRET-KEY-1ABCDEF`,
          ),
        ),
    });
    const response = await handleSetupRestoreRequest(
      request({ target, kit }, bootstrapCode),
      peer(),
      ctx,
    );
    assertEquals(response.status, 400);
    const text = await response.text();
    for (
      const secret of [
        kit.identity,
        bootstrapCode,
        'destination-password',
        'destination-user',
        'AGE-SECRET-KEY-1ABCDEF',
      ]
    ) assertFalse(text.includes(secret), secret);
    assertStringIncludes(text, '[redacted]');
  });
});

async function repositorySnapshot(
  root: string,
  prefix = '',
): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const entries = [];
  for await (const entry of Deno.readDir(root)) entries.push(entry);
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const path = join(root, entry.name);
    const name = prefix + entry.name;
    if (entry.isDirectory) {
      Object.assign(result, await repositorySnapshot(path, name + '/'));
    } else if (entry.isFile) {
      result[name] = createHash('sha256').update(await Deno.readFile(path))
        .digest('hex');
    }
  }
  return result;
}

Deno.test('setup restore inspection is read-only and returns point choices', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeKit();
    for (const [sequence, pointId] of ['point-one', 'point-two'].entries()) {
      await publishEncryptedPoint({
        adapter,
        repositoryId: 'setup-restore-test',
        role: 'home',
        pointId,
        sequence: sequence + 1,
        cutAt,
        recipient: kit.recipient,
        writerKeyId: writer.keyId,
        writerPrivateKeyPkcs8B64: writer.privateKeyPkcs8B64,
        items: [{
          path: 'store/server/data.db',
          scope: 'server',
          readPlaintext: () => Promise.resolve(encoder.encode(pointId)),
        }],
      });
    }
    const before = await repositorySnapshot(adapter.root);
    const inspected: SetupRestoreInspection = await inspectSetupRestore(
      { target: localTarget(adapter.root), kit },
      await context(root),
    );
    assertEquals(inspected.preview.pointId, 'point-two');
    assertEquals(inspected.availablePoints.sort(), ['point-one', 'point-two']);
    assertEquals(inspected.storeDir, join(root, 'live-store'));
    assertEquals(await repositorySnapshot(adapter.root), before);

    const expired = await adapter.readCommit('point-one');
    await adapter.publishRetirement(
      'retire-point-one',
      await signRetentionRecord({
        format: 1,
        repositoryId: expired.payload.repositoryId,
        writerKeyId: writer.keyId,
        action: 'retire',
        pointId: 'point-one',
        issuedAt: cutAt,
      }, writer.privateKeyPkcs8B64),
    );
    const sweep = await sweepUnreachableObjects(adapter, writer.publicKeyB64);
    assertEquals(sweep.skippedReason, undefined);
    assert(sweep.deletedObjectIds.includes(expired.payload.manifestObjectId));
    assertEquals(await adapter.listCommits(), ['point-one', 'point-two']);
    const afterSweep = await repositorySnapshot(adapter.root);
    const ctx = context(root);
    const body = { target: localTarget(adapter.root), kit };
    const response = await handleSetupRestoreRequest(
      request(body, bootstrapCode),
      peer(),
      ctx,
    );
    assertEquals(response.status, 200);
    const retained: SetupRestoreInspection = await response.json();
    assertEquals(retained.availablePoints, ['point-two']);
    assertEquals(retained.preview.pointId, 'point-two');
    assertFalse('availablePoints' in retained.preview);
    const stale = await handleSetupRestoreRequest(
      request({ ...body, pointId: 'point-one' }, bootstrapCode),
      peer(),
      ctx,
    );
    assertEquals(stale.status, 400);
    assertStringIncludes(await stale.text(), 'unknown backup recovery point');
    assertEquals(await repositorySnapshot(adapter.root), afterSweep);
  });
});

Deno.test('setup restore refuses Facade points and managed keys without opt-in before replacement', async () => {
  await withTempRoot(async (root) => {
    const { kit } = await makeKit();
    let replacements = 0;
    const replacement = () => {
      replacements++;
      return Promise.reject(new Error('replacement must not run'));
    };
    for (
      const testCase of [
        {
          preview: preview({ role: 'facade' }),
          code: 'unsupported_restore_role',
        },
        {
          preview: preview({ includesManagedHttpsKeys: true }),
          code: 'managed_https_opt_in_required',
        },
      ]
    ) {
      const ctx = await context(root, {
        inspect: () =>
          Promise.resolve({
            preview: testCase.preview,
            availablePoints: [testCase.preview.pointId],
          }),
        replacement: replacement as SetupRestoreDependencies['replacement'],
      });
      const error = await assertRejects(
        () =>
          applySetupRestore(
            applyBody(kit, localTarget(join(root, 'repository')), freePort()),
            ctx,
          ),
        AdminHttpError,
      );
      assertEquals(error.code, testCase.code);
    }
    assertEquals(replacements, 0);
  });
});

Deno.test('setup restore promotes a store-prefixed recovery and publishes the running handoff', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeKit();
    const managedName = 'key-' + 'a'.repeat(64);
    await publishEncryptedPoint({
      adapter,
      repositoryId: 'setup-restore-test',
      role: 'home',
      pointId: 'point-one',
      sequence: 1,
      cutAt,
      recipient: kit.recipient,
      writerKeyId: writer.keyId,
      writerPrivateKeyPkcs8B64: writer.privateKeyPkcs8B64,
      items: [
        ...['first;', 'second'].map((part, chunk) => ({
          path: `store/server/data.db#chunk=${chunk}`,
          scope: 'server',
          readPlaintext: () => Promise.resolve(encoder.encode(part)),
        })),
        {
          path: 'managed-https/' + managedName,
          scope: 'managed-https:' + managedName,
          readPlaintext: () => Promise.resolve(encoder.encode('managed key')),
        },
      ],
    });
    const fakeApp = {} as Awaited<
      ReturnType<SetupRestoreDependencies['openApp']>
    >;
    let opened = 0;
    let cleared = 0;
    let closed = 0;
    const ctx = context(root, {
      openApp: () => {
        opened++;
        assertEquals(
          new TextDecoder().decode(
            Deno.readFileSync(join(root, 'live-store/server/data.db')),
          ),
          'first;second',
        );
        return Promise.resolve(fakeApp);
      },
      closeApp: () => {
        closed++;
        return Promise.resolve();
      },
      clearAdminSessions: (app) => {
        assertEquals(app, fakeApp);
        cleared++;
        return Promise.resolve();
      },
    });
    const body = applyBody(kit, localTarget(adapter.root), freePort());
    body.restoreManagedHttpsKeys = true;
    const outcome = await applySetupRestore(body, ctx);
    assertEquals(outcome.app, fakeApp);
    assertEquals(outcome.result.role, 'home');
    assertEquals(outcome.result.pointId, 'point-one');
    assertEquals(outcome.result.restoredManagedHttpsKeys, true);
    assertEquals(opened, 1);
    assertEquals(cleared, 1);
    assertEquals(closed, 0);
    assertEquals(
      await Deno.readTextFile(outcome.result.reportPath).then(JSON.parse)
        .then((report) => report.pointId),
      'point-one',
    );
    const managedPath = join(root, 'live-store/managed-tls', managedName);
    assertEquals(await Deno.readTextFile(managedPath), 'managed key');
    assertEquals((await Deno.stat(managedPath)).mode! & 0o777, 0o600);
    assertEquals(
      (await Deno.stat(join(root, 'live-store/managed-tls'))).mode! & 0o777,
      0o700,
    );
    assertStringIncludes(
      await Deno.readTextFile(join(root, 'config/communico.toml')),
      'name = "haven.example"',
    );
    await assertRejects(
      () => Deno.lstat(join(root, 'automated-backups/state.json')),
      Deno.errors.NotFound,
    );
  });
});

type RecordedCall = { path: string; init: RequestInit; body: unknown };

function webMock() {
  const calls: RecordedCall[] = [];
  const replies: Response[] = [];
  const api = createAdminApi((path, init) => {
    calls.push({
      path,
      init,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const reply = replies.shift();
    if (!reply) return Promise.reject(new Error('unexpected request'));
    return Promise.resolve(reply);
  });
  return { api, calls, replies };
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

Deno.test('setup restore browser flow blocks untrusted upload and clears secrets after apply', async () => {
  assert(isTrustedSetupTransport('https://backup.example/'));
  assert(isTrustedSetupTransport('http://localhost:8000/'));
  assert(isTrustedSetupTransport('http://127.0.0.1:8000/'));
  assert(isTrustedSetupTransport('http://[::1]:8000/'));
  assertFalse(isTrustedSetupTransport('http://192.0.2.10:8000/'));

  const untrusted = webMock();
  const blocked = createSetupFlow(
    untrusted.api,
    setupDefaults,
    'http://192.0.2.10:1234/',
    () => {},
    () => Promise.resolve(),
    () => {},
  );
  blocked.edit({ role: 'restore' });
  await blocked.submit();
  assertEquals(blocked.state.step, 'restore-source');
  assertFalse(blocked.state.trustedTransport);
  await blocked.loadRecoveryKit({
    name: 'kit.json',
    text: () => Promise.resolve('{"identity":"secret"}'),
  });
  assertEquals(blocked.state.recoveryKit, undefined);
  await blocked.submit();
  assertEquals(untrusted.calls.length, 0);
  blocked.dispose();

  const mock = webMock();
  let state: SetupState | undefined;
  let destination: string | undefined;
  const ready = Promise.withResolvers<void>();
  const probing = Promise.withResolvers<string>();
  const flow = createSetupFlow(
    mock.api,
    setupDefaults,
    'http://127.0.0.1:1234/',
    (next) => state = next,
    (url) => {
      probing.resolve(url);
      return ready.promise;
    },
    (url) => destination = url,
  );
  const { kit } = await makeKit();
  flow.edit({ role: 'restore', recoveryCode: 'console-code' });
  await flow.loadRecoveryKit({
    name: 'recovery-kit.json',
    text: () => Promise.resolve(JSON.stringify(kit)),
  });
  await flow.submit();
  mock.replies.push(Response.json({
    preview: preview({ includesManagedHttpsKeys: true }),
    availablePoints: ['point-one', 'point-two'],
    storeDir: '/srv/communico/store',
  }));
  await flow.submit();
  assertEquals(flow.state.step, 'restore-preview');
  assertEquals(flow.state.recoveryKitName, 'recovery-kit.json');
  assertEquals(mock.calls[0].path, '/api/v1/setup/restore/inspect');
  assertEquals(
    mock.calls[0].init.headers,
    {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Communico-Recovery-Code': 'console-code',
    },
  );

  mock.replies.push(Response.json({
    preview: preview({ pointId: 'point-two', includesManagedHttpsKeys: true }),
    availablePoints: ['point-one', 'point-two'],
    storeDir: '/srv/communico/store',
  }));
  await flow.selectRestorePoint('point-two');
  assertEquals(flow.state.pointId, 'point-two');
  assertEquals(
    (mock.calls[1].body as { pointId: string }).pointId,
    'point-two',
  );
  flow.edit({
    serverName: 'haven.example',
    adminUsers: '@mira:haven.example',
    restoreManagedHttpsKeys: true,
    oldServerFenced: true,
  });
  const result: SetupRestoreResult = {
    role: 'home',
    serverName: 'haven.example',
    adminPort: 8015,
    pointId: 'point-two',
    restoredManagedHttpsKeys: true,
    reportPath: '/srv/communico/store/recovery-reports/report.json',
  };
  mock.replies.push(Response.json(result));
  const handingOff = flow.submit();
  assertEquals(await probing.promise, 'http://127.0.0.1:8015/');
  assertEquals(flow.state.recoveryCode, '');
  assertEquals(flow.state.recoveryKit, undefined);
  assertEquals(flow.state.recoveryKitName, '');
  assertEquals(flow.state.restoreTarget, {
    kind: 'local',
    root: '',
    expectedDev: null,
    sameMachineWarning: false,
  });
  const apply = mock.calls.at(-1)!;
  assertEquals(apply.path, '/api/v1/setup/restore/apply');
  assertEquals((apply.body as { pointId: string }).pointId, 'point-two');
  assertEquals((apply.body as { replace: boolean }).replace, true);
  assertEquals(
    (apply.body as { oldServerFenced: boolean }).oldServerFenced,
    true,
  );
  assertEquals(
    (apply.body as { restoreManagedHttpsKeys: boolean })
      .restoreManagedHttpsKeys,
    true,
  );
  assertEquals((apply.body as { adminUsers: string[] }).adminUsers, [
    '@mira:haven.example',
  ]);
  assertEquals(destination, undefined);
  ready.resolve();
  await handingOff;
  assertEquals(destination, 'http://127.0.0.1:8015/');
  assertEquals(state?.recoveryKit, undefined);
  flow.dispose();
});
