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
import {
  answerKitChallenge,
  generateRecoveryKit,
  generateWriterKeyPair,
  type RecoveryKit,
} from '#engine/backup/automated/kit.ts';
import { LocalBackupAdapter } from '#engine/backup/automated/repository.ts';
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
    await addLocal(runtime, root, 'repository');
    await assertRejects(
      () => runtime.eraseDestinationRepository('repository', 'wrong-id'),
      Error,
      'confirmation',
    );
    await runtime.eraseDestinationRepository('repository', 'repository');
    assertEquals(await adapter.listCommits(), []);
    assertEquals(await adapter.listObjects(), []);
    assertEquals(await adapter.listRetirements(), []);
    assertEquals(runtime.store.state.catalog.length, 0);
  });
});

Deno.test('backup runtime: kit rotation retains old verification and uses the new epoch', async () => {
  await withTempRoot(async (root) => {
    const { runtime, kit: oldKit } = await makeHarness(root);
    await addLocal(runtime, root, 'rotation', retention({ recent: 1 }));
    await runtime.runDestinationNow('rotation');
    const oldPointId = runtime.store.state.destinations[0].runtime
      .lastProtectedPointId!;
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
