import {
  assert,
  assertEquals,
  assertFalse,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from '@std/assert';
import { join } from '@std/path';
import { controlledDeadline } from '#tests/support/timers.ts';
import {
  answerKitChallenge,
  generateRecoveryKit,
  generateWriterKeyPair,
  type RecoveryKit,
  signCommitRecord,
} from '#engine/backup/automated/kit.ts';
import {
  LocalBackupAdapter,
  runExclusiveRepository,
} from '#engine/backup/automated/repository.ts';
import {
  captureManagedHttps,
  isCanonicalManagedHttpsFileName,
  mergeManagedHttpsCaptures,
} from '#engine/backup/automated/managed-https.ts';
import type { RetentionPolicy } from '#engine/backup/automated/retention-policy.ts';
import type { DestinationSchedule } from '#engine/backup/automated/schedule.ts';
import {
  AutomatedBackupRuntime,
  type CaptureCutResult,
  type CaptureSource,
  type NotificationSinks,
} from '#engine/backup/automated/runtime.ts';
import {
  assertPublicRecoveryRecipient,
  type AutomatedBackupState,
  BackupStateStore,
  compareCatalogPoints,
  createDestinationAdapter,
  redactState,
} from '#engine/backup/automated/state.ts';

const encoder = new TextEncoder();
const schedule: DestinationSchedule = {
  rule: { kind: 'interval', intervalMinutes: 15 },
  timeZone: 'UTC',
  enabled: true,
};

function retention(overrides: Partial<RetentionPolicy> = {}): RetentionPolicy {
  return {
    recent: 10,
    hourly: 0,
    daily: 0,
    weekly: 0,
    monthly: 0,
    timeZone: 'UTC',
    ...overrides,
  };
}

function localTarget(root: string) {
  return {
    kind: 'local' as const,
    root,
    expectedDev: null,
    sameMachineWarning: false,
  };
}

function captureResult(
  destinationId: string,
  cutAt: string,
  value = 'shared-room-history',
): CaptureCutResult {
  return {
    cutAt,
    items: [{
      path: `rooms/${destinationId}/events`,
      scope: `room-${destinationId}`,
      plaintext: encoder.encode(value),
    }],
    counts: { rooms: 1, accounts: 2, media: 3 },
    configCategories: ['server', 'rooms'],
  };
}

async function withTempRoot(
  fn: (root: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: 'backup-runtime-' });
  try {
    await fn(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

async function makeHarness(
  root: string,
  capture?: CaptureSource,
  notificationSinks?: NotificationSinks,
) {
  const clock = { value: Date.parse('2026-12-29T00:00:00.000Z') };
  const store = await BackupStateStore.open(join(root, 'state'));
  const runtime = await AutomatedBackupRuntime.open({
    store,
    protectedRoots: [join(root, 'protected')],
    now: () => clock.value,
    capture: capture ??
      (({ destinationId, cutAt }) =>
        Promise.resolve(captureResult(destinationId, cutAt))),
    notificationSinks,
  });
  const setup = await runtime.beginKitSetup({
    installationId: 'installation-test',
    role: 'home',
  });
  assert(setup.kit);
  const kit: RecoveryKit = setup.kit;
  const response = await answerKitChallenge(setup.challenge, kit.identity);
  await runtime.confirmKitChallenge(setup.challengeId, response);
  return { runtime, store, kit, clock };
}

async function addLocal(
  runtime: AutomatedBackupRuntime,
  root: string,
  id: string,
  policy = retention(),
) {
  return await runtime.addDestination({
    id,
    name: id,
    target: localTarget(join(root, id)),
    schedule,
    retention: policy,
  });
}

Deno.test('backup runtime: initial kit setup cannot replace an active anchor', async () => {
  await withTempRoot(async (root) => {
    const { runtime, store } = await makeHarness(root);
    const activeAnchor = store.state.anchor;
    await assertRejects(
      () =>
        runtime.beginKitSetup({
          installationId: 'replacement-installation',
          role: 'home',
        }),
      Error,
      'rotateRecoveryKit',
    );
    assertEquals(store.state.anchor, activeAnchor);
  });
});

Deno.test('backup runtime state: private atomic persistence, redaction and disjoint roots', async () => {
  await withTempRoot(async (root) => {
    const { runtime, store, kit } = await makeHarness(root);
    const stateMode = (await Deno.stat(store.stateDir)).mode! & 0o777;
    const fileMode =
      (await Deno.stat(join(store.stateDir, 'state.json'))).mode! & 0o777;
    const indexesMode = (await Deno.stat(store.indexesDir)).mode! & 0o777;
    assertEquals(stateMode, 0o700);
    assertEquals(fileMode, 0o600);
    assertEquals(indexesMode, 0o700);

    await addLocal(runtime, root, 'local');
    await runtime.addDestination({
      id: 's3',
      name: 'S3',
      target: {
        kind: 's3',
        config: {
          endpoint: 'https://s3.example.test',
          bucket: 'backups',
          region: 'test-1',
          accessKeyId: 'access-id',
          secretAccessKey: 's3-secret',
          sessionToken: 's3-session',
        },
      },
      schedule,
      retention: retention(),
    });
    await runtime.addDestination({
      id: 'webdav',
      name: 'WebDAV',
      target: {
        kind: 'webdav',
        config: {
          baseUrl: 'https://dav.example.test/backups',
          username: 'backup',
          password: 'dav-password',
          bearerToken: undefined,
        },
      },
      schedule,
      retention: retention(),
    });
    await runtime.addDestination({
      id: 'sftp',
      name: 'SFTP',
      target: {
        kind: 'sftp',
        config: {
          host: 'sftp.example.test',
          username: 'backup',
          privateKey: 'sftp-private-key',
          passphrase: 'sftp-passphrase',
          password: 'sftp-password',
          hostKeySha256: 'a'.repeat(64),
          rootPath: '/backups',
        },
      },
      schedule,
      retention: retention(),
    });
    await runtime.updateNotifications({
      channels: [{
        id: 'hook',
        kind: 'webhook',
        url: 'https://hook.example.test/backup',
        bearerToken: 'notification-secret',
      }],
      heartbeat: {
        url: 'https://heartbeat.example.test/ping',
        bearerToken: 'heartbeat-secret',
      },
    });

    const privateState = store.state;
    const privateSerialized = JSON.stringify(privateState);
    assertFalse(privateSerialized.includes(kit.identity));
    assertFalse(privateSerialized.includes('AGE-SECRET-KEY-'));
    const status = redactState(
      privateState,
      Date.parse('2026-12-29T01:00:00Z'),
    );
    const serialized = JSON.stringify(status);
    for (
      const secret of [
        kit.identity,
        privateState.indexKeyB64,
        privateState.anchor!.writerPrivateKeyPkcs8B64,
        's3-secret',
        's3-session',
        'dav-password',
        'sftp-private-key',
        'sftp-passphrase',
        'sftp-password',
        'notification-secret',
        'heartbeat-secret',
      ]
    ) {
      assertFalse(
        serialized.includes(secret),
        `redacted status leaked ${secret}`,
      );
    }
    assertFalse('indexKeyB64' in status);
    assertFalse('writerPrivateKeyPkcs8B64' in status.anchor!);
    assertEquals(status.destinations[0].warning, 'Only on this machine');

    await assertRejects(
      () =>
        runtime.addDestination({
          id: 'overlap',
          name: 'overlap',
          target: localTarget(store.stateDir),
          schedule,
          retention: retention(),
        }),
      Error,
      'overlaps protected root',
    );
    const originalLocalRoot = runtime.store.state.destinations[0].target;
    await assertRejects(
      () =>
        runtime.updateDestination('local', {
          target: localTarget(store.stateDir),
        }),
      Error,
      'overlaps protected root',
    );
    assertEquals(runtime.store.state.destinations[0].target, originalLocalRoot);
    assertThrows(
      () => assertPublicRecoveryRecipient(kit.identity),
      Error,
      'public age recipient',
    );
    const checkedAdapter = createDestinationAdapter(
      localTarget(join(root, 'canonical')),
      [store.stateDir],
    );
    assert(checkedAdapter instanceof LocalBackupAdapter);
    assertEquals(checkedAdapter.root, join(root, 'canonical'));

    const reopened = await BackupStateStore.open(store.stateDir);
    assertEquals(reopened.state.indexKeyB64, store.state.indexKeyB64);
    assertEquals(reopened.state.destinations.length, 4);
  });
});

Deno.test('backup runtime state: older state defaults managed HTTPS capture off and validates the option', async () => {
  await withTempRoot(async (root) => {
    const stateDir = join(root, 'state');
    const initial = await BackupStateStore.open(stateDir);
    const path = join(stateDir, 'state.json');
    const older = JSON.parse(await Deno.readTextFile(path)) as Record<
      string,
      unknown
    >;
    delete older.includeManagedHttpsKeys;
    await Deno.writeTextFile(path, JSON.stringify(older));
    await Deno.chmod(path, 0o600);

    const reopened = await BackupStateStore.open(stateDir);
    assertFalse(reopened.state.includeManagedHttpsKeys);
    assertEquals(initial.state.includeManagedHttpsKeys, false);

    for (const invalid of [null, 'true', 1]) {
      await Deno.writeTextFile(
        path,
        JSON.stringify({ ...older, includeManagedHttpsKeys: invalid }),
      );
      await assertRejects(
        () => BackupStateStore.open(stateDir),
        Error,
        'includeManagedHttpsKeys must be a boolean',
      );
    }
  });
});

Deno.test('backup runtime: managed HTTPS option persists and reaches each capture', async () => {
  await withTempRoot(async (root) => {
    const observed: boolean[] = [];
    const capture: CaptureSource = (options) => {
      observed.push(options.includeManagedHttpsKeys);
      return Promise.resolve(captureResult(
        options.destinationId,
        options.cutAt,
      ));
    };
    const { runtime, store } = await makeHarness(root, capture);
    assertFalse(runtime.getStatus().includeManagedHttpsKeys);
    await addLocal(runtime, root, 'options');
    assertEquals(
      (await runtime.runDestinationNow('options')).phase,
      'published',
    );

    await runtime.updateBackupOptions({ includeManagedHttpsKeys: true });
    assertEquals(store.state.includeManagedHttpsKeys, true);
    assertEquals(runtime.getStatus().includeManagedHttpsKeys, true);
    assertEquals(
      (await runtime.runDestinationNow('options')).phase,
      'published',
    );
    assertEquals(observed, [false, true]);

    const reopened = await BackupStateStore.open(store.stateDir);
    assertEquals(reopened.state.includeManagedHttpsKeys, true);
    await runtime.updateBackupOptions({ includeManagedHttpsKeys: false });
    const persisted = JSON.parse(
      await Deno.readTextFile(join(store.stateDir, 'state.json')),
    ) as { includeManagedHttpsKeys: boolean };
    assertFalse(persisted.includeManagedHttpsKeys);
    assertFalse(
      (await BackupStateStore.open(store.stateDir)).state
        .includeManagedHttpsKeys,
    );
  });
});

Deno.test('backup capture: managed HTTPS staging is opt-in, canonical and lazy', async () => {
  await withTempRoot(async (root) => {
    const storeDir = join(root, 'store');
    const managedDir = join(storeDir, 'managed-tls');
    const signal = new AbortController().signal;
    assertEquals(
      await captureManagedHttps({
        storeDir,
        includeManagedHttpsKeys: true,
        signal,
      }),
      { items: [], configCategories: [] },
    );

    await Deno.mkdir(managedDir, { recursive: true, mode: 0o700 });
    await Deno.chmod(managedDir, 0o700);
    const keyName = 'key-' + 'a'.repeat(64);
    const chainName = 'chain-' + 'b'.repeat(64);
    const accountName = 'acme-production.pk8';
    const keyBytes = encoder.encode('serving private key');
    await Deno.writeFile(join(managedDir, keyName), keyBytes, { mode: 0o600 });
    await Deno.writeTextFile(join(managedDir, chainName), 'certificate chain', {
      mode: 0o600,
    });
    await Deno.writeTextFile(
      join(managedDir, accountName),
      'ACME account key',
      {
        mode: 0o600,
      },
    );
    await Deno.writeTextFile(
      join(managedDir, 'acme-staging.pk8'),
      'staging account key',
      { mode: 0o600 },
    );
    await Deno.writeTextFile(
      join(managedDir, 'private-key.pem'),
      'never capture this',
    );
    await Deno.writeTextFile(join(root, 'outside'), 'symlink target');
    await Deno.symlink(
      join(root, 'outside'),
      join(managedDir, 'key-' + 'c'.repeat(64)),
    );
    await Deno.mkdir(join(managedDir, 'chain-' + 'f'.repeat(64)));

    assertEquals(
      await captureManagedHttps({
        storeDir,
        includeManagedHttpsKeys: false,
        signal,
      }),
      { items: [], configCategories: [] },
    );
    const captured = await captureManagedHttps({
      storeDir,
      includeManagedHttpsKeys: true,
      signal,
    });
    assertEquals(captured.configCategories, ['managed-https']);
    assertEquals(
      captured.items.map((item) => [item.path, item.scope]),
      [
        ['managed-https/' + accountName, 'managed-https:' + accountName],
        ['managed-https/acme-staging.pk8', 'managed-https:acme-staging.pk8'],
        ['managed-https/' + chainName, 'managed-https:' + chainName],
        ['managed-https/' + keyName, 'managed-https:' + keyName],
      ],
    );
    const key = captured.items.find((item) =>
      item.path === 'managed-https/' + keyName
    )!;
    assertEquals(await key.readPlaintext!(), keyBytes);
    assert(isCanonicalManagedHttpsFileName(keyName));
    assertFalse(isCanonicalManagedHttpsFileName('private-key.pem'));
    assertFalse(isCanonicalManagedHttpsFileName('key-' + 'A'.repeat(64)));

    // Staging before and after a concurrent rotation preserves both the retired
    // key and the newly activated key across the snapshot boundary.
    const stageDir = join(root, 'stage-managed');
    const beforeRotation = await captureManagedHttps({
      storeDir,
      includeManagedHttpsKeys: true,
      signal,
      stageDir,
    });
    const nextKeyName = 'key-' + 'f'.repeat(64);
    const nextKeyBytes = encoder.encode('rotated-serving-key');
    await Deno.writeFile(join(managedDir, nextKeyName), nextKeyBytes, {
      mode: 0o600,
    });
    await Deno.remove(join(managedDir, keyName));
    const afterRotation = await captureManagedHttps({
      storeDir,
      includeManagedHttpsKeys: true,
      signal,
      stageDir,
    });
    const merged = mergeManagedHttpsCaptures(beforeRotation, afterRotation);
    assertEquals(
      await merged.items.find((item) =>
        item.path === 'managed-https/' + keyName
      )!
        .readPlaintext!(),
      keyBytes,
    );
    assertEquals(
      await merged.items.find((item) =>
        item.path === 'managed-https/' + nextKeyName
      )!.readPlaintext!(),
      nextKeyBytes,
    );

    await Deno.chmod(managedDir, 0o755);
    assertEquals(
      await captureManagedHttps({
        storeDir,
        includeManagedHttpsKeys: false,
        signal,
      }),
      { items: [], configCategories: [] },
    );
    await assertRejects(
      () =>
        captureManagedHttps({
          storeDir,
          includeManagedHttpsKeys: true,
          signal,
        }),
      Error,
      'mode 0700',
    );
  });
});

Deno.test('backup runtime: checked publication, persisted incremental reuse, scrub and drill', async () => {
  await withTempRoot(async (root) => {
    const { runtime, store, kit, clock } = await makeHarness(
      root,
      ({ destinationId, cutAt }) =>
        Promise.resolve(captureResult(
          destinationId,
          new Date(Date.parse(cutAt) - 1000).toISOString(),
        )),
    );
    await addLocal(runtime, root, 'offsite');
    const first = await runtime.runDestinationNow('offsite');
    assertEquals(first.phase, 'published');
    assertEquals(first.uploadedObjects, 3); // payload, manifest and inventory
    assertEquals(first.reusedObjects, 0);
    assert(first.bytesSent > 0);
    assertNotEquals(first.cutAt, first.finishedAt);
    const firstPointId = runtime.store.state.destinations[0].runtime
      .lastProtectedPointId!;
    assertEquals(runtime.store.state.catalog[0].cutAt, first.cutAt);

    const scrub = await runtime.scrubDestination('offsite', firstPointId);
    assert(scrub.ok, JSON.stringify(scrub.failures));
    const drill = await runtime.drillDestination('offsite', firstPointId, kit);
    assert(drill.ok, JSON.stringify(drill.failures));
    assertEquals(runtime.store.state.catalog[0].restoreTestedAt !== null, true);

    clock.value += 15 * 60 * 1000;
    const second = await runtime.runDestinationNow('offsite');
    assertEquals(second.phase, 'published');
    assertEquals(second.reusedObjects, 1);
    assertEquals(second.uploadedObjects, 2); // fresh manifest and inventory only
    assert(second.bytesSent < first.bytesSent);
    const indexEntries = JSON.parse(
      await Deno.readTextFile(join(store.indexesDir, 'offsite.json')),
    ) as unknown[];
    assertEquals(indexEntries.length, 1);
    assertEquals(
      (await Deno.stat(join(store.indexesDir, 'offsite.json'))).mode! & 0o777,
      0o600,
    );

    const restartedStore = await BackupStateStore.open(store.stateDir);
    const restarted = await AutomatedBackupRuntime.open({
      store: restartedStore,
      now: () => clock.value,
      capture: ({ destinationId, cutAt }) =>
        Promise.resolve(captureResult(destinationId, cutAt)),
    });
    const third = await restarted.runDestinationNow('offsite');
    assertEquals(third.phase, 'published');
    assertEquals(third.reusedObjects, 1);
    const comparison = restarted.comparePoints(
      'offsite',
      firstPointId,
      restarted.store.state.destinations[0].runtime.lastProtectedPointId!,
    );
    assertEquals(comparison.roomsDelta, 0);
    assertEquals(comparison.accountsDelta, 0);
    assertEquals(comparison.addedConfigCategories, []);
    assertFalse(JSON.stringify(comparison).includes('shared-room-history'));
  });
});

Deno.test('backup runtime: fair queues isolate stalls and failures without dropping manual runs', async () => {
  await withTempRoot(async (root) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let stall = true;
    let flaky = true;
    const capture: CaptureSource = async ({ destinationId, cutAt }) => {
      if (destinationId === 'bad') {
        throw new Error('HTTP 401 authentication failed');
      }
      if (destinationId === 'flaky' && flaky) {
        flaky = false;
        throw new Error('destination timed out');
      }
      if (destinationId === 'slow' && stall) {
        stall = false;
        entered.resolve();
        await release.promise;
      }
      return captureResult(destinationId, cutAt);
    };
    const { runtime } = await makeHarness(root, capture);
    await addLocal(runtime, root, 'slow');
    await addLocal(runtime, root, 'fast');
    await addLocal(runtime, root, 'bad');
    await addLocal(runtime, root, 'flaky');

    const slowFirst = runtime.runDestinationNow('slow');
    await entered.promise;
    const fast = await runtime.runDestinationNow('fast');
    assertEquals(fast.phase, 'published');
    const slowSecond = runtime.runDestinationNow('slow');
    release.resolve();
    assertEquals((await slowFirst).phase, 'published');
    assertEquals((await slowSecond).phase, 'published');
    assertEquals(
      runtime.store.state.catalog.filter((point) =>
        point.destinationId === 'slow'
      ).length,
      2,
    );

    const bad = await runtime.runDestinationNow('bad');
    assertEquals(bad.phase, 'failed');
    const badDestination = runtime.store.state.destinations.find((
      destination,
    ) => destination.id === 'bad')!;
    assertEquals(badDestination.paused, true);
    assertEquals(badDestination.runtime.lastErrorRetryable, false);
    assertStringIncludes(badDestination.runtime.lastRemedy!, 'credentials');
    assertEquals((await runtime.runDestinationNow('fast')).phase, 'published');

    const failedFlaky = await runtime.runDestinationNow('flaky');
    assertEquals(failedFlaky.phase, 'failed');
    const flakyDestination = runtime.store.state.destinations.find((
      destination,
    ) => destination.id === 'flaky')!;
    assertEquals(flakyDestination.paused, false);
    assert(flakyDestination.runtime.backoffUntil !== null);
    const retried = await runtime.runDestinationNow('flaky');
    assertEquals(retried.phase, 'published');
    assertEquals(retried.retries, 1);
  });
});

Deno.test('backup runtime: mounted share warnings follow the operator setting in status', async () => {
  await withTempRoot(async (root) => {
    const { runtime } = await makeHarness(root);
    for (const kind of ['smb', 'nfs'] as const) {
      const target = { ...localTarget(join(root, kind)), kind };
      await runtime.addDestination({
        id: kind,
        name: kind,
        target: { ...target, sameMachineWarning: true },
        schedule,
        retention: retention(),
      });
      const warning = () =>
        runtime.getStatus().destinations.find((d) => d.id === kind)!.warning;
      assertEquals(warning(), 'Only on this machine');
      await runtime.updateDestination(kind, { target });
      assertEquals(warning(), null);
    }
  });
});

function s3ProbeInput() {
  return {
    id: 'probe',
    name: 'Probe',
    schedule,
    retention: retention(),
    verifyWriter: true as const,
    target: {
      kind: 's3' as const,
      config: {
        endpoint: 'https://s3.example.test',
        bucket: 'probe',
        region: 'us-east-1',
        accessKeyId: 'test-id',
        secretAccessKey: 'private-key',
      },
    },
  };
}

Deno.test('backup runtime: S3 writer timeout never saves a late successful PUT', async () => {
  await withTempRoot(async (root) => {
    const { runtime, store } = await makeHarness(root);
    const original = globalThis.fetch;
    const deadline = controlledDeadline(15000);
    const methods: string[] = [];
    try {
      globalThis.fetch = (_input, init) => {
        methods.push(init!.method!);
        deadline.fire();
        return Promise.resolve(new Response('private provider data'));
      };
      const error = await assertRejects(
        () => runtime.addDestination(s3ProbeInput()),
        Error,
        'timed out',
      );
      assertFalse(error.message.includes('private'));
      assertEquals(methods, ['PUT']);
      assertEquals(store.state.destinations, []);
    } finally {
      deadline.restore();
      globalThis.fetch = original;
    }
  });
});

Deno.test('backup runtime: S3 writer rejects unsupported conditional PUT without retry or activation', async () => {
  await withTempRoot(async (root) => {
    const { runtime, store } = await makeHarness(root);
    const original = globalThis.fetch;
    try {
      for (const unsupportedAt of [1, 2]) {
        const methods: string[] = [];
        const conditions: (string | null)[] = [];
        globalThis.fetch = (_input, init) => {
          methods.push(init!.method!);
          if (init?.method === 'PUT') {
            conditions.push(new Headers(init.headers).get('if-none-match'));
          }
          const status = methods.length === unsupportedAt ? 501 : 200;
          return Promise.resolve(
            new Response('private provider data', { status }),
          );
        };
        const error = await assertRejects(
          () => runtime.addDestination(s3ProbeInput()),
          Error,
          'conditional PUT',
        );
        assertFalse(error.message.includes('private'));
        assertEquals(conditions, unsupportedAt === 1 ? ['*'] : ['*', '*']);
        assertEquals(
          methods,
          unsupportedAt === 1 ? ['PUT'] : ['PUT', 'PUT', 'DELETE'],
        );
        assertEquals(store.state.destinations, []);
      }
    } finally {
      globalThis.fetch = original;
    }
  });
});

Deno.test('backup runtime: S3 writer rejection distinguishes denied reads from wrong bytes', async () => {
  await withTempRoot(async (root) => {
    const { runtime } = await makeHarness(root);
    const original = globalThis.fetch;
    try {
      for (const denied of [true, false]) {
        const methods: string[] = [];
        globalThis.fetch = (_input, init) => {
          const method = init!.method!;
          methods.push(method);
          const status = method === 'PUT' && methods.length === 2
            ? 412
            : method === 'GET' && denied
            ? 403
            : 200;
          return Promise.resolve(
            new Response('private provider data', { status }),
          );
        };
        const error = await assertRejects(
          () => runtime.addDestination(s3ProbeInput()),
          Error,
          denied ? 'read permission' : 'conditional write',
        );
        assertFalse(error.message.includes('private'));
        assertEquals(error.message.includes('conditional write'), !denied);
        assertEquals(methods, ['PUT', 'PUT', 'GET', 'DELETE']);
        assertEquals(runtime.getStatus().destinations, []);
      }
    } finally {
      globalThis.fetch = original;
    }
  });
});

Deno.test('backup runtime: verified creation and activation stay invisible to scheduling during the writer check', async () => {
  await withTempRoot(async (root) => {
    const { runtime, store, clock } = await makeHarness(root);
    const target = localTarget(join(root, 'verified'));
    const input = {
      id: 'verified',
      name: 'Verified',
      target,
      schedule,
      retention: retention(),
      verifyWriter: true as const,
    };
    const original = LocalBackupAdapter.prototype.testWriter;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let attempts = 0;
    LocalBackupAdapter.prototype.testWriter = async function () {
      assertEquals(this.root, target.root);
      attempts++;
      entered.resolve();
      await release.promise;
      return await original.call(this);
    };
    try {
      const pending = runtime.addDestination(input);
      await entered.promise;
      await runtime.tick(clock.value);
      assertEquals(store.state.destinations, []);
      assertEquals(store.state.catalog, []);
      release.resolve();
      await pending;
      await runtime.tick(clock.value);
      await runtime.waitForIdle(input.id);
      assertEquals(store.state.catalog.map((point) => point.kind), [
        'automatic',
      ]);
      const index = await store.readIndex(input.id);
      assert(index.length > 0);
      await runtime.updateDestination(input.id, { enabled: false });
      const before = store.state;
      LocalBackupAdapter.prototype.testWriter = () =>
        Promise.resolve({
          mode: 'writer',
          ok: false,
          checks: {},
          detail: 'private provider detail',
        });
      for (
        const patch of [{ enabled: true }, {
          target: localTarget(join(root, 'other')),
        }]
      ) {
        const error = await assertRejects(
          () =>
            runtime.updateDestination(input.id, {
              ...patch,
              verifyWriter: true,
            }),
          Error,
          'writer check failed',
        );
        assertFalse(error.message.includes('private provider detail'));
        assertEquals(store.state, before);
        assertEquals(await store.readIndex(input.id), index);
      }
      LocalBackupAdapter.prototype.testWriter = original;
      const enabled = await runtime.updateDestination(input.id, {
        enabled: true,
        verifyWriter: true,
      });
      assert(enabled.enabled);
      const replacement = localTarget(join(root, 'other'));
      await runtime.updateDestination(input.id, {
        target: replacement,
        verifyWriter: true,
      });
      await runtime.tick(clock.value);
      await runtime.waitForIdle(input.id);
      assertEquals(store.state.catalog.map((point) => point.kind), [
        'automatic',
      ]);
      assertEquals(
        (await new LocalBackupAdapter(replacement.root).listCommits()).length,
        1,
      );
      assertEquals(attempts, 1);
    } finally {
      release.resolve();
      LocalBackupAdapter.prototype.testWriter = original;
    }
  });
});

Deno.test('backup runtime: writer checks require a stable active kit and destination configuration', async () => {
  await withTempRoot(async (root) => {
    const { runtime, store } = await makeHarness(root);
    const input = {
      id: 'first',
      name: 'First',
      target: localTarget(join(root, 'first')),
      schedule,
      retention: retention(),
      verifyWriter: true as const,
    };
    const original = LocalBackupAdapter.prototype.testWriter;
    let calls = 0;
    LocalBackupAdapter.prototype.testWriter = async function () {
      calls++;
      await store.update((state) => {
        if (calls === 1) state.anchor!.epoch++;
        else state.destinations[0].name = 'Concurrent update';
      });
      return await original.call(this);
    };
    try {
      await assertRejects(
        () => runtime.addDestination(input),
        Error,
        'changed during verification',
      );
      assertEquals(store.state.destinations, []);
      await runtime.addDestination({
        ...input,
        enabled: false,
        verifyWriter: undefined,
      });
      await assertRejects(
        () =>
          runtime.updateDestination(input.id, {
            enabled: true,
            verifyWriter: true,
          }),
        Error,
        'changed during verification',
      );
      assertEquals(store.state.destinations[0].name, 'Concurrent update');
      assertFalse(store.state.destinations[0].enabled);
      await store.update((state) => {
        state.anchor = null;
      });
      await assertRejects(
        () => runtime.addDestination({ ...input, id: 'second' }),
        Error,
        'kit is not active',
      );
      await assertRejects(
        () =>
          runtime.updateDestination(input.id, {
            enabled: true,
            verifyWriter: true,
          }),
        Error,
        'kit is not active',
      );
      assertEquals(calls, 2);
    } finally {
      LocalBackupAdapter.prototype.testWriter = original;
    }
  });
});

Deno.test('backup runtime: tick coalesces missed automatic slots', async () => {
  await withTempRoot(async (root) => {
    const { runtime, clock } = await makeHarness(root);
    await addLocal(runtime, root, 'scheduled');
    clock.value += 46 * 60 * 1000;
    await runtime.tick(clock.value);
    await runtime.waitForIdle('scheduled');
    const destination = runtime.store.state.destinations[0];
    assertEquals(runtime.store.state.catalog.length, 1);
    assertEquals(runtime.store.state.catalog[0].kind, 'automatic');
    assert(Date.parse(destination.runtime.nextDueAt!) > clock.value);
  });
});

Deno.test('backup runtime: cancellation preserves uploaded objects without publishing a commit', async () => {
  await withTempRoot(async (root) => {
    const { runtime } = await makeHarness(root);
    await addLocal(runtime, root, 'cancel');
    const repository = new LocalBackupAdapter(join(root, 'cancel'));
    const uploadStarted = Promise.withResolvers<void>();
    const releaseUpload = Promise.withResolvers<void>();
    const original = LocalBackupAdapter.prototype.putObject;
    let blocked = false;
    LocalBackupAdapter.prototype.putObject = async function (id, bytes) {
      if (
        this.root === repository.root && id.startsWith('object-') && !blocked
      ) {
        blocked = true;
        uploadStarted.resolve();
        await releaseUpload.promise;
      }
      return await original.call(this, id, bytes);
    };
    try {
      const running = runtime.runDestinationNow('cancel');
      await uploadStarted.promise;
      const cancelling = runtime.cancelRun('cancel');
      releaseUpload.resolve();
      const status = await running;
      await cancelling;
      assertEquals(status.phase, 'interrupted');
      assertEquals(await repository.listCommits(), []);
      assertEquals((await repository.listObjects()).length, 1);
      assertEquals(runtime.store.state.catalog.length, 0);
    } finally {
      LocalBackupAdapter.prototype.putObject = original;
      releaseUpload.resolve();
    }
  });
});

Deno.test('backup runtime: lazy capture items are read serially and always cleaned up', async (t) => {
  await t.step('successful publication', async () => {
    await withTempRoot(async (root) => {
      let activeReads = 0;
      let maximumActiveReads = 0;
      let reads = 0;
      let cleanups = 0;
      const item = (path: string, value: string) => ({
        path,
        scope: 'store',
        readPlaintext: async () => {
          reads++;
          activeReads++;
          maximumActiveReads = Math.max(maximumActiveReads, activeReads);
          try {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            return encoder.encode(value);
          } finally {
            activeReads--;
          }
        },
      });
      const capture: CaptureSource = ({ cutAt }) =>
        Promise.resolve({
          cutAt,
          items: [item('store/one', 'one'), item('store/two', 'two')],
          counts: { rooms: 1, accounts: 1, media: 0 },
          configCategories: ['store'],
          cleanup: () => {
            cleanups++;
            return Promise.resolve();
          },
        });
      const { runtime } = await makeHarness(root, capture);
      await addLocal(runtime, root, 'lazy-success');
      const status = await runtime.runDestinationNow('lazy-success');
      assertEquals(status.phase, 'published');
      assertEquals(reads, 2);
      assertEquals(maximumActiveReads, 1);
      assertEquals(cleanups, 1);
    });
  });

  await t.step('lazy read failure', async () => {
    await withTempRoot(async (root) => {
      let reads = 0;
      let cleanups = 0;
      const capture: CaptureSource = ({ cutAt }) =>
        Promise.resolve({
          cutAt,
          items: [
            {
              path: 'store/one',
              scope: 'store',
              readPlaintext: () => {
                reads++;
                return Promise.resolve(encoder.encode('one'));
              },
            },
            {
              path: 'store/two',
              scope: 'store',
              readPlaintext: () => {
                reads++;
                return Promise.reject(new Error('injected lazy read failure'));
              },
            },
          ],
          counts: { rooms: 1, accounts: 1, media: 0 },
          configCategories: ['store'],
          cleanup: () => {
            cleanups++;
            return Promise.resolve();
          },
        });
      const { runtime } = await makeHarness(root, capture);
      await addLocal(runtime, root, 'lazy-failure');
      const status = await runtime.runDestinationNow('lazy-failure');
      assertEquals(status.phase, 'failed');
      assertEquals(reads, 2);
      assertEquals(cleanups, 1);
      assertStringIncludes(status.lastError!, 'injected lazy read failure');
    });
  });

  await t.step('aborted lazy read', async () => {
    await withTempRoot(async (root) => {
      const readStarted = Promise.withResolvers<void>();
      const releaseRead = Promise.withResolvers<void>();
      let cleanups = 0;
      const capture: CaptureSource = ({ cutAt, signal }) =>
        Promise.resolve({
          cutAt,
          items: [{
            path: 'store/one',
            scope: 'store',
            readPlaintext: async () => {
              readStarted.resolve();
              await releaseRead.promise;
              signal.throwIfAborted();
              return encoder.encode('one');
            },
          }],
          counts: { rooms: 1, accounts: 1, media: 0 },
          configCategories: ['store'],
          cleanup: () => {
            cleanups++;
            return Promise.resolve();
          },
        });
      const { runtime } = await makeHarness(root, capture);
      await addLocal(runtime, root, 'lazy-abort');
      const running = runtime.runDestinationNow('lazy-abort');
      try {
        const observed = await Promise.race([
          readStarted.promise.then(() => 'read' as const),
          running.then((status) => status.phase),
        ]);
        assertEquals(observed, 'read');
        const cancelling = runtime.cancelRun('lazy-abort');
        releaseRead.resolve();
        const status = await running;
        await cancelling;
        assertEquals(status.phase, 'interrupted');
        assertEquals(cleanups, 1);
      } finally {
        releaseRead.resolve();
        await runtime.stop();
      }
    });
  });
});

Deno.test('backup runtime: cleanup failure retains published point bookkeeping', async () => {
  await withTempRoot(async (root) => {
    let cleanups = 0;
    const capture: CaptureSource = ({ destinationId, cutAt }) =>
      Promise.resolve({
        ...captureResult(destinationId, cutAt),
        cleanup: () => {
          cleanups++;
          return Promise.reject(new Error('injected cleanup failure'));
        },
      });
    const { runtime, store } = await makeHarness(root, capture);
    await addLocal(runtime, root, 'cleanup-success');

    const status = await runtime.runDestinationNow('cleanup-success');
    assertEquals(status.phase, 'published');
    assertEquals(cleanups, 1);
    assertEquals(store.state.catalog.length, 1);
    assert(store.state.catalog[0].storageCheckedAt !== null);
    const destination = store.state.destinations[0];
    assertEquals(destination.runtime.lastScrubOk, true);
    assert(destination.runtime.lastReceipt !== null);
    assertStringIncludes(destination.runtime.lastRemedy!, 'cleanup');
    const indexEntries = JSON.parse(
      await Deno.readTextFile(join(store.indexesDir, 'cleanup-success.json')),
    ) as unknown[];
    assertEquals(indexEntries.length, 1);
    const scrub = await runtime.scrubDestination('cleanup-success');
    assert(scrub.ok);
  });
});

Deno.test('backup runtime: cleanup failure cannot mask publication failure', async () => {
  await withTempRoot(async (root) => {
    let cleanups = 0;
    const capture: CaptureSource = ({ cutAt }) =>
      Promise.resolve({
        cutAt,
        items: [{
          path: 'store/publication-failure',
          scope: 'store',
          readPlaintext: () =>
            Promise.reject(new Error('injected publication failure')),
        }],
        counts: { rooms: 1, accounts: 1, media: 0 },
        configCategories: ['store'],
        cleanup: () => {
          cleanups++;
          return Promise.reject(new Error('injected cleanup failure'));
        },
      });
    const { runtime, store } = await makeHarness(root, capture);
    await addLocal(runtime, root, 'cleanup-failure');

    const status = await runtime.runDestinationNow('cleanup-failure');
    assertEquals(status.phase, 'failed');
    assertEquals(cleanups, 1);
    assertStringIncludes(status.lastError!, 'injected publication failure');
    assertFalse(status.lastError!.includes('injected cleanup failure'));
    assertStringIncludes(
      store.state.destinations[0].runtime.lastError!,
      'injected publication failure',
    );
    assertStringIncludes(
      store.state.destinations[0].runtime.lastRemedy!,
      'injected cleanup failure',
    );
    assertEquals(store.state.catalog, []);
  });
});

Deno.test('backup runtime: cancelAll closes run admission', async () => {
  await withTempRoot(async (root) => {
    const { runtime } = await makeHarness(root);
    await addLocal(runtime, root, 'shutdown');
    await runtime.cancelAll();

    await assertRejects(
      () => runtime.runDestinationNow('shutdown'),
      Error,
      'Backup runtime is shutting down',
    );
    const internals = runtime as unknown as {
      dispatch(destinationId: string): Promise<void>;
    };
    await assertRejects(
      () => internals.dispatch('shutdown'),
      Error,
      'Backup runtime is shutting down',
    );
  });
});

Deno.test('backup runtime: caller abort interrupts an active manual run', async () => {
  await withTempRoot(async (root) => {
    const entered = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const capture: CaptureSource = async ({ destinationId, cutAt, signal }) => {
      signal.addEventListener('abort', () => aborted.resolve(), { once: true });
      entered.resolve();
      await release.promise;
      signal.throwIfAborted();
      return captureResult(destinationId, cutAt);
    };
    const { runtime } = await makeHarness(root, capture);
    await addLocal(runtime, root, 'caller-abort');
    const controller = new AbortController();
    const options = { kind: 'manual' as const, signal: controller.signal };
    const running = runtime.runDestinationNow('caller-abort', options);
    await entered.promise;
    controller.abort(new Error('client disconnected'));
    release.resolve();

    const status = await running;
    assertEquals(status.phase, 'interrupted');
    await aborted.promise;
    assertEquals(runtime.store.state.catalog, []);
  });
});

Deno.test('backup runtime: remove cancels active work and interrupts queued requests', async () => {
  await withTempRoot(async (root) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let block = true;
    const capture: CaptureSource = async ({ destinationId, cutAt, signal }) => {
      if (block) {
        block = false;
        entered.resolve();
        await release.promise;
        signal.throwIfAborted();
      }
      return captureResult(destinationId, cutAt);
    };
    const { runtime } = await makeHarness(root, capture);
    await addLocal(runtime, root, 'remove-active');
    const first = runtime.runDestinationNow('remove-active');
    await entered.promise;
    const second = runtime.runDestinationNow('remove-active');
    const removing = runtime.removeDestination('remove-active');
    release.resolve();
    await removing;
    assertEquals((await first).phase, 'interrupted');
    assertEquals((await second).phase, 'interrupted');
    assertEquals(runtime.store.state.catalog.length, 0);
  });
});

Deno.test('backup runtime: measured retention, signed pins and unreachable sweep', async () => {
  await withTempRoot(async (root) => {
    let revision = 0;
    const capture: CaptureSource = ({ destinationId, cutAt }) =>
      Promise.resolve(
        captureResult(destinationId, cutAt, `revision-${revision++}`),
      );
    const { runtime } = await makeHarness(root, capture);
    await addLocal(runtime, root, 'retention', retention({ recent: 1 }));
    await runtime.runDestinationNow('retention');
    const firstId = runtime.store.state.destinations[0].runtime
      .lastProtectedPointId!;
    await runtime.setPointPinned('retention', firstId, true);
    await runtime.runDestinationNow('retention');
    const secondId = runtime.store.state.destinations[0].runtime
      .lastProtectedPointId!;
    const secondReceipt = runtime.store.state.destinations[0].runtime
      .lastReceipt!;
    await runtime.runDestinationNow('retention');

    const points = runtime.store.state.catalog;
    assertEquals(points.map((point) => point.pointId).includes(firstId), true);
    assertEquals(
      points.map((point) => point.pointId).includes(secondId),
      false,
    );
    assertEquals(
      points.find((point) => point.pointId === firstId)?.pinned,
      true,
    );
    assert(points.every((point) => point.totalBytes > 0));
    const adapter = new LocalBackupAdapter(join(root, 'retention'));
    assertFalse(await adapter.hasObject(secondReceipt.manifestObjectId));
    assertFalse(await adapter.hasObject(secondReceipt.inventoryRootId));
    const retirements = await adapter.listRetirements();
    assert(
      retirements.some(({ record }) =>
        record.payload.action === 'pin' && record.payload.pointId === firstId
      ),
    );
    assert(
      retirements.some(({ record }) =>
        record.payload.action === 'retire' &&
        record.payload.pointId === secondId
      ),
    );
    const preview = await runtime.previewRetention('retention');
    assertEquals(preview.retiring, []);

    await runtime.updateDestination('retention', {
      retention: retention({ recent: 10, budgetBytes: 1 }),
    });
    const budget = await runtime.previewRetention('retention');
    assertEquals(budget.budgetExceeded, true);
    assert(budget.shortfallBytes > 0);
  });
});

Deno.test('backup runtime: sweep rejects a trusted signature with an unknown writer key ID', async () => {
  await withTempRoot(async (root) => {
    const { runtime, store } = await makeHarness(root);
    await addLocal(runtime, root, 'writer-binding');
    await runtime.runDestinationNow('writer-binding');
    const pointId = runtime.store.state.catalog[0].pointId;
    const adapter = new LocalBackupAdapter(join(root, 'writer-binding'));
    const commit = await adapter.readCommit(pointId);
    const anchor = store.state.anchor!;
    const mismatched = await signCommitRecord({
      ...commit.payload,
      writerKeyId: 'unknown-writer-key',
    }, anchor.writerPrivateKeyPkcs8B64);
    await Deno.writeTextFile(
      join(root, 'writer-binding', 'commits', pointId + '.json'),
      JSON.stringify(mismatched),
    );
    await adapter.putObject('orphan-writer-binding', encoder.encode('keep me'));

    const continued = await runtime.runDestinationNow('writer-binding');
    assertEquals(continued.phase, 'published');
    assertStringIncludes(
      runtime.store.state.destinations[0].runtime.lastRemedy ?? '',
      'sweep was skipped',
    );
    assert(await adapter.hasObject('orphan-writer-binding'));
  });
});

Deno.test('backup runtime: a passing scrub cannot revalidate another damaged point', async () => {
  await withTempRoot(async (root) => {
    const { runtime, clock } = await makeHarness(root);
    await addLocal(runtime, root, 'checked');
    for (let i = 0; i < 2; i++) {
      await runtime.tick(clock.value);
      await runtime.waitForIdle('checked');
      clock.value += 15 * 60 * 1000;
    }
    const { catalog, destinations } = runtime.getStatus();
    assertEquals(catalog.length, 2);
    assert(
      catalog.every((point) =>
        point.kind === 'automatic' && point.storageCheckedAt
      ),
    );
    const latest = destinations[0].runtime.lastReceipt!;
    const older = catalog.find((point) => point.pointId !== latest.pointId)!;
    const manifest = join(root, 'checked', 'objects', latest.manifestObjectId);
    const original = await Deno.readFile(manifest);
    await Deno.writeFile(manifest, encoder.encode('damaged'));
    assertFalse((await runtime.scrubDestination('checked', latest.pointId)).ok);
    const checkedAt = (id: string) =>
      runtime.getStatus().catalog.find((point) => point.pointId === id)!
        .storageCheckedAt;
    assertEquals(checkedAt(older.pointId), older.storageCheckedAt);
    assert((await runtime.scrubDestination('checked', older.pointId)).ok);
    assertEquals(checkedAt(older.pointId), new Date(clock.value).toISOString());
    assertEquals(checkedAt(latest.pointId), null);
    assertEquals(
      runtime.getStatus().destinations[0].runtime.lastProtectedPointId,
      latest.pointId,
    );
    await Deno.writeFile(manifest, original);
    assert((await runtime.scrubDestination('checked', latest.pointId)).ok);
    assertEquals(
      checkedAt(latest.pointId),
      new Date(clock.value).toISOString(),
    );
  });
});

Deno.test('backup runtime: an old scrub cannot publish status on a replacement target', async () => {
  await withTempRoot(async (root) => {
    const { runtime } = await makeHarness(root);
    await addLocal(runtime, root, 'checked');
    await runtime.runDestinationNow('checked');
    const original = LocalBackupAdapter.prototype.readCommit;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    LocalBackupAdapter.prototype.readCommit = async function (id) {
      entered.resolve();
      await release.promise;
      return await original.call(this, id);
    };
    try {
      const scrub = runtime.scrubDestination('checked');
      await entered.promise;
      await runtime.updateDestination('checked', {
        target: localTarget(join(root, 'new')),
      });
      release.resolve();
      await scrub;
      const status = runtime.getStatus();
      assertEquals(status.catalog, []);
      assertEquals(status.destinations[0].runtime.lastScrubAt, null);
      assertEquals(status.destinations[0].runtime.lastScrubOk, null);
    } finally {
      release.resolve();
      LocalBackupAdapter.prototype.readCommit = original;
    }
  });
});

Deno.test('backup runtime: damage reporting and remove versus confirmed erase', async () => {
  await withTempRoot(async (root) => {
    const events: unknown[] = [];
    const { runtime } = await makeHarness(root, undefined, {
      admin: (event) => {
        events.push(event);
      },
    });
    await runtime.updateNotifications({
      channels: [{ id: 'admin', kind: 'admin' }],
    });
    await addLocal(runtime, root, 'repository');
    await runtime.runDestinationNow('repository');
    const receipt = runtime.store.state.destinations[0].runtime.lastReceipt!;
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const corrupted = (await adapter.getObject(receipt.manifestObjectId))
      .slice();
    corrupted[corrupted.length - 1] ^= 1;
    await Deno.writeFile(
      join(root, 'repository', 'objects', receipt.manifestObjectId),
      corrupted,
    );
    const scrub = await runtime.scrubDestination('repository', receipt.pointId);
    assertFalse(scrub.ok);
    assertEquals(
      runtime.store.state.destinations[0].runtime.lastScrubOk,
      false,
    );
    await runtime.flushNotifications();
    assert(events.length > 0);

    await runtime.removeDestination('repository');
    assertEquals((await adapter.listCommits()).length, 1);
    assertEquals(runtime.store.state.catalog.length, 1);
    assertEquals(runtime.store.state.destinations.length, 0);

    await addLocal(runtime, root, 'disposable');
    await runtime.runDestinationNow('disposable');
    const disposableAdapter = new LocalBackupAdapter(join(root, 'disposable'));
    await assertRejects(
      () => runtime.eraseDestinationRepository('disposable', 'wrong-id'),
      Error,
      'confirmation',
    );
    await runtime.eraseDestinationRepository('disposable', 'disposable');
    assertEquals((await adapter.listCommits()).length, 1);
    assertEquals(await disposableAdapter.listCommits(), []);
    assertEquals(await disposableAdapter.listObjects(), []);
    assertEquals(await disposableAdapter.listRetirements(), []);
    assertEquals(
      runtime.store.state.catalog.map((point) => point.destinationId),
      ['repository'],
    );
  });
});

Deno.test('backup runtime: reattachment verifies every retained point and restores sequence', async () => {
  await withTempRoot(async (root) => {
    const { runtime } = await makeHarness(root);
    await addLocal(runtime, root, 'reattach');
    await runtime.runDestinationNow('reattach');
    await runtime.runDestinationNow('reattach');
    const retained = runtime.store.state.catalog;
    assertEquals(retained.map((point) => point.sequence), [1, 2]);
    await runtime.removeDestination('reattach');

    await assertRejects(
      () =>
        runtime.addDestination({
          id: 'reattach',
          name: 'different repository',
          target: localTarget(join(root, 'different-repository')),
          schedule,
          retention: retention(),
        }),
      Error,
      'retained catalog point',
    );
    assertEquals(runtime.store.state.destinations, []);
    assertEquals(runtime.store.state.catalog, retained);

    const reattached = await addLocal(runtime, root, 'reattach');
    assertEquals(reattached.runtime.sequence, 2);
    const continued = await runtime.runDestinationNow('reattach');
    assertEquals(continued.phase, 'published');
    assertEquals(runtime.store.state.catalog.map((point) => point.sequence), [
      1,
      2,
      3,
    ]);
    assertEquals(
      runtime.store.state.destinations[0].runtime.lastReceipt?.sequence,
      3,
    );
    assertEquals(
      (await new LocalBackupAdapter(join(root, 'reattach')).listCommits())
        .length,
      3,
    );
  });
});

Deno.test('backup runtime: kit rotation retains old verification and uses the new epoch', async () => {
  await withTempRoot(async (root) => {
    const { runtime, kit: oldKit } = await makeHarness(root);
    await addLocal(runtime, root, 'rotation', retention({ recent: 1 }));
    await runtime.runDestinationNow('rotation');
    const oldPointId = runtime.store.state.destinations[0].runtime
      .lastProtectedPointId!;
    const oldReceipt = runtime.store.state.destinations[0].runtime.lastReceipt!;
    const rotated = await runtime.rotateRecoveryKit({
      installationId: 'installation-test',
      role: 'home',
    });
    assert(rotated.kit);
    assertEquals(runtime.store.state.anchor!.epoch, 2);
    assertEquals(runtime.store.state.anchor!.retiredEpochs.length, 1);
    const answer = await answerKitChallenge(
      rotated.challenge,
      rotated.kit.identity,
    );
    await runtime.confirmKitChallenge(rotated.challengeId, answer);
    assert((await runtime.scrubDestination('rotation', oldPointId)).ok);
    assert((await runtime.drillDestination('rotation', oldPointId, oldKit)).ok);

    const published = await runtime.runDestinationNow('rotation');
    assertEquals(published.phase, 'published');
    const newPointId = runtime.store.state.destinations[0].runtime
      .lastProtectedPointId!;
    assertNotEquals(newPointId, oldPointId);
    assert(
      (await runtime.drillDestination('rotation', newPointId, rotated.kit)).ok,
    );

    await runtime.runDestinationNow('rotation');
    const adapter = new LocalBackupAdapter(join(root, 'rotation'));
    assert(
      (await adapter.listRetirements()).some(({ record }) =>
        record.payload.action === 'retire' &&
        record.payload.pointId === oldPointId
      ),
      'the retired-epoch point was not retired',
    );
    assertEquals(runtime.store.state.destinations[0].runtime.lastRemedy, null);
    assertFalse(await adapter.hasObject(oldReceipt.manifestObjectId));
    assertFalse(await adapter.hasObject(oldReceipt.inventoryRootId));
    assertFalse(JSON.stringify(runtime.store.state).includes(oldKit.identity));
    assertFalse(
      JSON.stringify(runtime.store.state).includes(rotated.kit.identity),
    );

    await runtime.markNotProtectedAfterRestore();
    assertEquals(
      runtime.store.state.anchor!.status,
      'not_protected_after_restore',
    );
  });
});

Deno.test('backup runtime: notifications, heartbeat and catalog comparison stay operational', async () => {
  await withTempRoot(async (root) => {
    const calls: string[] = [];
    const fetcher: typeof fetch = (input) => {
      calls.push(String(input));
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    const { runtime } = await makeHarness(root, undefined, { fetch: fetcher });
    await addLocal(runtime, root, 'notify');
    await runtime.updateNotifications({
      channels: [{
        id: 'webhook',
        kind: 'webhook',
        url: 'https://notifications.example.test/hook',
        bearerToken: 'hook-secret',
      }],
      heartbeat: {
        url: 'https://notifications.example.test/heartbeat',
        bearerToken: 'heartbeat-secret',
      },
    });
    const status = await runtime.runDestinationNow('notify', {
      kind: 'maintenance',
      label: 'before-upgrade',
      maintenanceLinkId: 'maintenance-1',
    });
    assertEquals(status.phase, 'published');
    const testResults = await runtime.sendTestNotification('notify');
    assertEquals(testResults[0].ok, true);
    await runtime.flushNotifications();
    assert(calls.includes('https://notifications.example.test/heartbeat'));
    assert(calls.includes('https://notifications.example.test/hook'));
    assertFalse(JSON.stringify(runtime.getStatus()).includes('hook-secret'));
    assertFalse(
      JSON.stringify(runtime.getStatus()).includes('heartbeat-secret'),
    );
    const point = runtime.store.state.catalog[0];
    const comparison = compareCatalogPoints(point, point);
    assertEquals(comparison.cutAtDeltaMs, 0);
    assertEquals(comparison.totalBytesDelta, 0);
  });
});

Deno.test('backup runtime: client-supplied recipient avoids server-side private keys and stop drains cleanly', async () => {
  await withTempRoot(async (root) => {
    const placeholderWriter = await generateWriterKeyPair();
    const clientKit = await generateRecoveryKit({
      installationId: 'inst-client',
      role: 'home',
      writerKeyId: placeholderWriter.keyId,
      writerPublicKeyB64: placeholderWriter.publicKeyB64,
    });
    const store = await BackupStateStore.open(join(root, 'state'));
    const runtime = new AutomatedBackupRuntime({
      store,
      capture: () =>
        Promise.resolve({
          cutAt: '2026-12-28T12:00:00.000Z',
          items: [{
            path: 'server/state.db',
            scope: 'server',
            plaintext: new Uint8Array([1, 2, 3]),
          }],
          counts: { rooms: 1, accounts: 1, media: 0 },
          configCategories: ['server'],
        }),
    });
    const setup = await runtime.beginKitSetup({
      installationId: 'inst-client',
      role: 'home',
      recipient: clientKit.recipient,
    });
    assertEquals(setup.kit, null);
    assertEquals(setup.checklist.recipient, clientKit.recipient);
    const token = await answerKitChallenge(setup.challenge, clientKit.identity);
    await runtime.confirmKitChallenge(setup.challengeId, token);
    assertEquals(runtime.getStatus().anchor?.status, 'active');
    runtime.start(60_000);
    await runtime.stop();
  });
});

Deno.test('backup runtime: target replacement excludes queued runs from the old adapter', async () => {
  await withTempRoot(async (root) => {
    const firstEntered = Promise.withResolvers<void>();
    const firstAborted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let first = true;
    const capture: CaptureSource = async ({ destinationId, cutAt, signal }) => {
      if (first) {
        first = false;
        signal.addEventListener('abort', () => firstAborted.resolve(), {
          once: true,
        });
        firstEntered.resolve();
        await releaseFirst.promise;
        signal.throwIfAborted();
      }
      return captureResult(destinationId, cutAt);
    };
    const { runtime } = await makeHarness(root, capture);
    await addLocal(runtime, root, 'moving');
    const replacementRoot = join(root, 'replacement');
    const uploadRoots: string[] = [];
    const originalPut = LocalBackupAdapter.prototype.putObject;
    let recordUploads = false;
    LocalBackupAdapter.prototype.putObject = async function (id, bytes) {
      if (recordUploads) uploadRoots.push(this.root);
      return await originalPut.call(this, id, bytes);
    };
    try {
      const firstRun = runtime.runDestinationNow('moving');
      await firstEntered.promise;
      const updating = runtime.updateDestination('moving', {
        target: localTarget(replacementRoot),
      });
      const secondRun = runtime.runDestinationNow('moving');
      await firstAborted.promise;
      recordUploads = true;
      releaseFirst.resolve();
      const [firstStatus, secondStatus] = await Promise.all([
        firstRun,
        secondRun,
      ]);
      await updating;
      assertEquals(firstStatus.phase, 'interrupted');
      assertEquals(secondStatus.phase, 'published');
      assert(uploadRoots.length > 0);
      assert(
        uploadRoots.every((uploadRoot) => uploadRoot === replacementRoot),
        `a queued run used the old adapter: ${uploadRoots.join(', ')}`,
      );
    } finally {
      releaseFirst.resolve();
      LocalBackupAdapter.prototype.putObject = originalPut;
    }
  });
});

function interceptIndexRemoval(
  store: BackupStateStore,
  id: string,
  before: () => Promise<void>,
) {
  const path = join(store.indexesDir, `${id}.json`);
  const original = Deno.remove;
  Deno.remove = async (file, options) => {
    if (file === path) await before();
    await original(file, options);
  };
  return () => {
    Deno.remove = original;
  };
}

Deno.test('backup runtime: invalid replacement keeps the previous index and catalog', async () => {
  await withTempRoot(async (root) => {
    const { runtime, store } = await makeHarness(root);
    await addLocal(runtime, root, 'invalid');
    await runtime.runDestinationNow('invalid');
    const before = store.state;
    const index = await store.readIndex('invalid');
    assert(index.length > 0);
    await assertRejects(
      () =>
        runtime.updateDestination('invalid', {
          target: localTarget(join(root, 'replacement')),
          schedule: {
            ...schedule,
            rule: { kind: 'interval', intervalMinutes: 0 },
          },
          verifyWriter: true,
        }),
      RangeError,
      'intervalMinutes',
    );
    assertEquals(store.state, before);
    assertEquals(await store.readIndex('invalid'), index);
  });
});

Deno.test('backup runtime: replacement serializes a pause during index removal', async () => {
  await withTempRoot(async (root) => {
    const { runtime, store } = await makeHarness(root);
    await addLocal(runtime, root, 'race');
    await runtime.runDestinationNow('race');
    assert((await store.readIndex('race')).length > 0);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const restore = interceptIndexRemoval(store, 'race', () => {
      entered.resolve();
      return release.promise;
    });
    try {
      const target = localTarget(join(root, 'replacement'));
      const updating = runtime.updateDestination('race', {
        target,
        verifyWriter: true,
      });
      await entered.promise;
      const pausing = runtime.pauseDestination('race');
      release.resolve();
      await Promise.all([updating, pausing]);
      const persisted = (await BackupStateStore.open(store.stateDir)).state;
      assertEquals(persisted.destinations[0].paused, true);
      const saved = persisted.destinations[0].target;
      assert(saved.kind === 'local');
      assertEquals(saved.root, target.root);
      assertEquals(persisted.catalog, []);
      assertEquals(await store.readIndex('race'), []);
    } finally {
      release.resolve();
      restore();
    }
  });
});

Deno.test('backup runtime: failed index deletion leaves the old target and no resumable run', async () => {
  await withTempRoot(async (root) => {
    const entered = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let block = false;
    const capture: CaptureSource = async ({ destinationId, cutAt, signal }) => {
      if (block) {
        block = false;
        signal.addEventListener('abort', () => aborted.resolve(), {
          once: true,
        });
        entered.resolve();
        await release.promise;
        signal.throwIfAborted();
      }
      return captureResult(destinationId, cutAt);
    };
    const { runtime, store } = await makeHarness(root, capture);
    await addLocal(runtime, root, 'index-failure');
    await runtime.runDestinationNow('index-failure');
    const originalTarget = runtime.store.state.destinations[0].target;
    const originalCatalog = runtime.store.state.catalog;
    const indexPath = join(store.indexesDir, 'index-failure.json');
    const originalIndex = await Deno.readTextFile(indexPath);
    const restore = interceptIndexRemoval(
      store,
      'index-failure',
      () => Promise.reject(new Error('injected index deletion failure')),
    );
    try {
      block = true;
      const activeRun = runtime.runDestinationNow('index-failure');
      await entered.promise;
      const queuedRun = runtime.runDestinationNow('index-failure');
      const updating = runtime.updateDestination('index-failure', {
        target: localTarget(join(root, 'replacement-after-failure')),
      });
      await aborted.promise;
      release.resolve();
      await assertRejects(
        () => updating,
        Error,
        'injected index deletion failure',
      );
      assertEquals((await activeRun).phase, 'interrupted');
      assertEquals((await queuedRun).phase, 'interrupted');
      assertEquals(runtime.store.state.destinations[0].target, originalTarget);
      assertEquals(runtime.store.state.catalog, originalCatalog);
      assertEquals(await Deno.readTextFile(indexPath), originalIndex);
      await runtime.waitForIdle('index-failure');
      assertEquals(runtime.store.state.catalog, originalCatalog);
    } finally {
      release.resolve();
      restore();
    }
  });
});

Deno.test('backup runtime: waitForIdle waits for target replacement without dispatch spinning', async () => {
  await withTempRoot(async (root) => {
    const { runtime, store } = await makeHarness(root);
    await addLocal(runtime, root, 'idle-target');
    const deleteEntered = Promise.withResolvers<void>();
    const releaseDelete = Promise.withResolvers<void>();
    const restore = interceptIndexRemoval(store, 'idle-target', () => {
      deleteEntered.resolve();
      return releaseDelete.promise;
    });
    const internals = runtime as unknown as {
      dispatch(destinationId: string): Promise<void>;
    };
    const originalDispatch = internals.dispatch;
    let dispatchCalls = 0;
    internals.dispatch = (destinationId) => {
      dispatchCalls++;
      return originalDispatch.call(runtime, destinationId);
    };
    try {
      const updating = runtime.updateDestination('idle-target', {
        target: localTarget(join(root, 'idle-replacement')),
      });
      await deleteEntered.promise;
      const running = runtime.runDestinationNow('idle-target');
      // The run is queued, but even its manualRequested state update must
      // wait behind the replacement. Idle must not resolve or spin dispatch.
      let idleResolved = false;
      const idle = runtime.waitForIdle('idle-target').then(() => {
        idleResolved = true;
      });
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
      assertFalse(idleResolved);
      assertEquals(dispatchCalls, 0);

      releaseDelete.resolve();
      await updating;
      assertEquals((await running).phase, 'published');
      await idle;
      assert(dispatchCalls > 0);
      assertEquals(runtime.store.state.catalog.length, 1);
      const target = runtime.store.state.destinations[0].target;
      assert(target.kind === 'local');
      assertEquals(target.root, join(root, 'idle-replacement'));
    } finally {
      releaseDelete.resolve();
      restore();
      internals.dispatch = originalDispatch;
    }
  });
});

Deno.test('backup runtime: failed tick persistence does not leak queued requests', async () => {
  await withTempRoot(async (root) => {
    const { runtime, store, clock } = await makeHarness(root);
    await addLocal(runtime, root, 'scheduled');
    const originalUpdate = store.update.bind(store);
    let rejectTick = true;
    store.update = async <T>(
      mutator: (state: AutomatedBackupState) => T | Promise<T>,
    ): Promise<T> => {
      if (rejectTick) {
        rejectTick = false;
        await mutator(store.state);
        throw new Error('injected tick persistence failure');
      }
      return await originalUpdate(mutator);
    };
    try {
      await assertRejects(
        () => runtime.tick(clock.value),
        Error,
        'injected tick persistence failure',
      );
    } finally {
      store.update = originalUpdate;
    }

    await runtime.waitForIdle('scheduled');
    assertEquals(runtime.store.state.catalog, []);
  });
});

Deno.test('backup runtime: persistence failures still settle manual run waiters', async () => {
  await withTempRoot(async (root) => {
    const persistenceFailed = Promise.withResolvers<void>();
    let failPersistence = false;
    const capture: CaptureSource = () => {
      failPersistence = true;
      return Promise.reject(new Error('destination timed out'));
    };
    const { runtime, store } = await makeHarness(root, capture);
    await addLocal(runtime, root, 'settling');
    const originalUpdate = store.update.bind(store);
    store.update = async <T>(
      mutator: (state: AutomatedBackupState) => T | Promise<T>,
    ): Promise<T> => {
      if (failPersistence) {
        failPersistence = false;
        await mutator(store.state);
        persistenceFailed.resolve();
        throw new Error('injected run persistence failure');
      }
      return await originalUpdate(mutator);
    };
    try {
      let settled = false;
      let rejection: unknown;
      const running = runtime.runDestinationNow('settling');
      const observed = running.then(() => {
        settled = true;
      }, (error) => {
        settled = true;
        rejection = error;
      });
      await persistenceFailed.promise;
      await runtime.waitForIdle('settling').catch(() => {});
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assert(settled, 'runDestinationNow left its deferred unsettled');
      await observed;
      assert(rejection instanceof Error);
      assertStringIncludes(
        rejection.message,
        'injected run persistence failure',
      );
    } finally {
      store.update = originalUpdate;
    }
  });
});

Deno.test('backup runtime: retryable automatic failure retries at backoff on a daily schedule', async () => {
  await withTempRoot(async (root) => {
    let fail = true;
    const capture: CaptureSource = ({ destinationId, cutAt }) => {
      if (fail) {
        fail = false;
        return Promise.reject(new Error('destination timed out'));
      }
      return Promise.resolve(captureResult(destinationId, cutAt));
    };
    const { runtime, clock } = await makeHarness(root, capture);
    await runtime.addDestination({
      id: 'daily',
      name: 'daily',
      target: localTarget(join(root, 'daily')),
      schedule: {
        rule: { kind: 'daily', hour: 0, minute: 0 },
        timeZone: 'UTC',
        enabled: true,
      },
      retention: retention(),
    });

    await runtime.tick(clock.value);
    await runtime.waitForIdle('daily');
    const failed = runtime.store.state.destinations[0].runtime;
    assert(failed.backoffUntil !== null);
    assertEquals(failed.nextDueAt, failed.backoffUntil);

    clock.value = Date.parse(failed.backoffUntil);
    await runtime.tick(clock.value);
    await runtime.waitForIdle('daily');
    assertEquals(runtime.store.state.catalog.length, 1);
    assertEquals(runtime.store.state.catalog[0].kind, 'automatic');
    assertEquals(runtime.getJobStatus('daily')?.phase, 'published');
  });
});

Deno.test('backup runtime: concurrent pin protects a point from retention', async () => {
  await withTempRoot(async (root) => {
    let revision = 0;
    const capture: CaptureSource = ({ destinationId, cutAt }) =>
      Promise.resolve(
        captureResult(destinationId, cutAt, `revision-${revision++}`),
      );
    const { runtime } = await makeHarness(root, capture);
    await addLocal(runtime, root, 'retention-race', retention({ recent: 1 }));
    await runtime.runDestinationNow('retention-race');
    const firstId = runtime.store.state.destinations[0].runtime
      .lastProtectedPointId!;
    const adapter = new LocalBackupAdapter(join(root, 'retention-race'));
    const retentionPlanned = Promise.withResolvers<void>();
    const releaseRetention = Promise.withResolvers<void>();
    const originalList = LocalBackupAdapter.prototype.listRetirements;
    let pause = true;
    LocalBackupAdapter.prototype.listRetirements = async function () {
      const records = await originalList.call(this);
      if (pause && this.root === adapter.root) {
        pause = false;
        retentionPlanned.resolve();
        await releaseRetention.promise;
      }
      return records;
    };
    try {
      const running = runtime.runDestinationNow('retention-race');
      await retentionPlanned.promise;
      const pinning = runtime.setPointPinned('retention-race', firstId, true);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      releaseRetention.resolve();
      assertEquals((await running).phase, 'published');
      await pinning;

      const first = runtime.store.state.catalog.find((point) =>
        point.pointId === firstId
      );
      assertEquals(first?.pinned, true);
      assertFalse(
        (await adapter.listRetirements()).some(({ record }) =>
          record.payload.action === 'retire' &&
          record.payload.pointId === firstId
        ),
      );
    } finally {
      releaseRetention.resolve();
      LocalBackupAdapter.prototype.listRetirements = originalList;
    }
  });
});

Deno.test('backup runtime: detached repository work cannot re-enter a released lock', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const startDetached = Promise.withResolvers<void>();
    let detached = Promise.resolve();
    let inside = 0;
    let maximumInside = 0;
    await runExclusiveRepository(adapter, () => {
      detached = (async () => {
        await startDetached.promise;
        await runExclusiveRepository(adapter, async () => {
          inside++;
          maximumInside = Math.max(maximumInside, inside);
          await Promise.resolve();
          inside--;
        });
      })();
      return Promise.resolve();
    });
    await runExclusiveRepository(adapter, async () => {
      inside++;
      maximumInside = Math.max(maximumInside, inside);
      startDetached.resolve();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      inside--;
    });
    await detached;
    assertEquals(maximumInside, 1);
  });
});
