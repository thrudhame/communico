import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from '@std/assert';
import {
  Encrypter,
  generateX25519Identity,
  identityToRecipient,
} from '@age/age-encryption';
import {
  activeBackupJob,
  addDestinationFromFields,
  assertNoRecoveryIdentity,
  checklistFromAnchor,
  containsRecoveryIdentity,
  createBackupsClient,
  createBackupsView,
  decryptKitChallenge,
  destinationSpace,
  formatBackupBytes,
  formatBudgetGiB,
  formatComparisonDuration,
  formatCutAge,
  formatLocalBackupTime,
  formatRecoveryChecklist,
  formatRecoveryKit,
  formatSignedBytes,
  formatSignedNumber,
  formatStaleAfterHours,
  insecureBackupOriginMessage,
  kitMatchesChecklist,
  notificationChannel,
  notificationInputFromFields,
  parseRecoveryKit,
  schedulePreset,
  scheduleWallTime,
  sortedTimelinePoints,
  takeSelectedFile,
  trustedBackupOrigin,
  updateDestinationFromFields,
} from '#root/web/src/client/backups.ts';
import { describeRequestError } from '#root/web/src/client/admin-console.ts';
import { createAdminApi } from '#root/web/src/client/api.ts';
import type {
  BackupCatalogPoint,
  BackupDestination,
  BackupKitChallenge,
  BackupKitChecklist,
  BackupStatus,
} from '#root/web/src/protocol/types.ts';

type Recorded = {
  method: string;
  path: string;
  body: unknown;
  init: RequestInit;
};

function mockApi() {
  const calls: Recorded[] = [];
  const replies: ((call: Recorded) => Response | Promise<Response>)[] = [];
  const api = createAdminApi(async function mock(path, init) {
    const call: Recorded = {
      method: init.method!,
      path,
      body: init.body && JSON.parse(String(init.body)),
      init,
    };
    calls.push(call);
    init.signal?.throwIfAborted();
    const reply = replies.shift();
    return reply ? await reply(call) : Response.json({});
  }, () => 0);
  function reply(value: unknown, init?: ResponseInit) {
    replies.push(() => Response.json(value, init));
  }
  function replyWith(
    handler: (call: Recorded) => Response | Promise<Response>,
  ) {
    replies.push(handler);
  }
  function last() {
    const { method, path, body } = calls.at(-1)!;
    return [method, path, body];
  }
  return { api, calls, replies, reply, replyWith, last };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function fingerprint(recipient: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(recipient),
  );
  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');
}

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function challengeFor(
  recipient: string,
  response = '0123456789abcdef',
): Promise<BackupKitChallenge> {
  const encrypter = new Encrypter();
  encrypter.addRecipient(recipient);
  const ciphertext = await encrypter.encrypt(
    new TextEncoder().encode(response),
  );
  const checklist: BackupKitChecklist = {
    format: 1,
    installationId: 'admin.example',
    role: 'home',
    recipient,
    recipientFingerprint: await fingerprint(recipient),
    writerKeyId: 'writer-key',
    writerPublicKeyB64: 'd3JpdGVyLXB1YmxpYy1rZXk=',
    createdAt: '2026-12-29T00:00:00.000Z',
  };
  return {
    challengeId: 'challenge-id',
    encryptedChallenge: {
      nonce: 'challenge-id',
      ciphertextB64: base64(ciphertext),
      recipient,
    },
    checklist,
  };
}

function baseFields(overrides: Record<string, string> = {}) {
  return {
    id: 'offsite',
    name: 'Offsite repository',
    destinationEnabled: 'on',
    kind: 'local',
    root: '/mnt/backups/communico',
    expectedDev: '',
    mountLabel: '',
    schedulePreset: '15m',
    scheduleEnabled: 'on',
    scheduleTimeZone: 'UTC',
    recent: '10',
    hourly: '2',
    daily: '7',
    weekly: '4',
    monthly: '6',
    retentionTimeZone: 'UTC',
    budgetGiB: '2.5',
    ...overrides,
  };
}

const point: BackupCatalogPoint = {
  pointId: 'point-1',
  destinationId: 'offsite',
  sequence: 1,
  cutAt: '2026-12-29T00:00:00.000Z',
  publishedAt: '2026-12-29T00:00:02.000Z',
  epoch: 1,
  kind: 'manual',
  label: 'before-upgrade',
  maintenanceLinkId: 'upgrade-1',
  counts: { rooms: 4, accounts: 8, media: 15 },
  configCategories: ['server'],
  uniqueBytes: 512,
  sharedBytes: 256,
  totalBytes: 768,
  pinned: false,
  storageCheckedAt: '2026-12-29T00:00:02.000Z',
  restoreTestedAt: null,
};

const destination: BackupDestination = {
  id: 'offsite',
  name: 'Offsite repository',
  enabled: true,
  paused: false,
  createdAt: '2026-12-28T00:00:00.000Z',
  target: {
    kind: 'local',
    root: '/mnt/backups/communico',
    expectedDev: null,
    sameMachineWarning: true,
  },
  schedule: {
    rule: { kind: 'interval', intervalMinutes: 15 },
    timeZone: 'UTC',
    enabled: true,
  },
  retention: {
    recent: 10,
    hourly: 2,
    daily: 7,
    weekly: 4,
    monthly: 6,
    timeZone: 'UTC',
    budgetBytes: 1024,
  },
  runtime: {
    nextDueAt: '2026-12-29T00:15:00.000Z',
    consecutiveFailures: 0,
    backoffUntil: null,
    lastAttemptAt: '2026-12-29T00:00:00.000Z',
    lastProtectedCutAt: point.cutAt,
    lastProtectedPointId: point.pointId,
    lastScrubAt: point.publishedAt,
    lastScrubOk: true,
    lastDrillAt: null,
    lastDrillOk: null,
    lastError: null,
    lastErrorRetryable: null,
    lastRemedy: null,
    lastReceipt: null,
    sequence: 1,
    manualRequested: false,
    space: {
      uniqueBytes: 512,
      sharedBytes: 256,
      totalBytes: 768,
      reclaimableBytes: 0,
      budgetBytes: 1024,
    },
  },
  lastProtectedCutAge: '1 minute ago',
  warning: 'Only on this machine',
};

const status: BackupStatus = {
  format: 1,
  includeManagedHttpsKeys: false,
  anchor: null,
  destinations: [destination],
  catalog: [point],
  notifications: {
    channels: [{ id: 'matrix', kind: 'matrix', roomId: '!ops:admin.example' }],
    heartbeat: { url: 'https://health.example/heartbeat' },
    staleAfterMs: 86_400_000,
  },
  jobs: [],
  recentNotificationDeliveries: [],
};

Deno.test('browser recovery kit reopens the download, decrypts locally, and sends no identity', async () => {
  const { api, calls, reply, replyWith, last } = mockApi();
  const downloads: { name: string; text: string }[] = [];
  const published: string[] = [];
  replyWith(async (call) => {
    const body = call.body as { recipient: string };
    return Response.json(await challengeFor(body.recipient));
  });
  reply({ result: null });
  let latest = '';
  const view = createBackupsView(
    api,
    (state) => {
      latest = JSON.stringify(state);
      published.push(latest);
    },
    (error) => error instanceof Error ? error.message : String(error),
    {
      origin: 'https://admin.example',
      download: (name, text) => {
        downloads.push({ name, text });
      },
    },
  );

  await view.beginKit();
  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, 'POST');
  assertEquals(calls[0].path, '/api/v1/backups/kit/challenge');
  assertEquals(Object.keys(calls[0].body as object), ['recipient']);
  assertEquals(downloads.length, 1);
  assertEquals(downloads[0].name, 'communico-recovery-kit.txt');
  const kit = await parseRecoveryKit(downloads[0].text);
  assert(kit.identity.startsWith('AGE-SECRET-KEY-1'));
  const { identity: _identity, ...checklist } = kit;
  assert(kitMatchesChecklist(kit, checklist));
  assertEquals(
    kitMatchesChecklist(kit, { ...checklist, writerKeyId: 'another-writer' }),
    false,
  );
  assert(!JSON.stringify(calls).includes(kit.identity));
  assert(!published.some((state) => state.includes(kit.identity)));
  assertStringIncludes(formatRecoveryKit(kit), kit.identity);
  const printable = formatRecoveryChecklist(kit);
  assert(!printable.includes(kit.identity));
  assertStringIncludes(printable, 'SERVER recovery key');
  assertStringIncludes(printable, 'CHAT HISTORY recovery key');

  await view.confirmKit(
    new File([downloads[0].text], 'communico-recovery-kit.txt', {
      type: 'text/plain',
    }),
  );
  assertEquals(last(), ['POST', '/api/v1/backups/kit/confirm', {
    challengeId: 'challenge-id',
    response: '0123456789abcdef',
  }]);
  assertEquals(calls.length, 2);
  assert(!JSON.stringify(calls).includes(kit.identity));
  assert(!latest.includes(kit.identity));
  assertEquals(view.state.kit, undefined);
  view.clear();
});

Deno.test('challenge decryption rejects another kit and malformed recovery metadata', async () => {
  const identity = await generateX25519Identity();
  const recipient = await identityToRecipient(identity);
  const challenge = await challengeFor(recipient);
  assertEquals(
    await decryptKitChallenge(challenge.encryptedChallenge, identity),
    '0123456789abcdef',
  );
  const otherIdentity = await generateX25519Identity();
  await assertRejects(
    () => decryptKitChallenge(challenge.encryptedChallenge, otherIdentity),
    TypeError,
    'does not match',
  );
  const kit = await parseRecoveryKit(formatRecoveryKit({
    ...challenge.checklist,
    identity,
  }));
  assertEquals(kit.recipient, recipient);
  await assertRejects(
    () =>
      parseRecoveryKit(JSON.stringify({ ...kit, recipientFingerprint: 'bad' })),
    TypeError,
    'fingerprint',
  );
  await assertRejects(
    () => parseRecoveryKit(JSON.stringify({ ...kit, unknown: true })),
    TypeError,
    'unknown fields',
  );
  const anchor: NonNullable<BackupStatus['anchor']> = {
    ...challenge.checklist,
    epoch: 2,
    challengeVerifiedAt: challenge.checklist.createdAt,
    status: 'active',
    retiredEpochs: [],
  };
  assertEquals(checklistFromAnchor(anchor), challenge.checklist);
});

Deno.test('plain LAN HTTP blocks key generation before any request or download', async () => {
  assertEquals(trustedBackupOrigin('https://admin.example'), true);
  assertEquals(trustedBackupOrigin('http://localhost:8009'), true);
  assertEquals(trustedBackupOrigin('http://127.0.0.1:8009'), true);
  assertEquals(trustedBackupOrigin('http://[::1]:8009'), true);
  assertEquals(trustedBackupOrigin('http://192.168.1.20:8009'), false);
  assertEquals(trustedBackupOrigin('not a URL'), false);
  const { api, calls } = mockApi();
  let downloads = 0;
  const view = createBackupsView(api, () => {}, String, {
    origin: 'http://192.168.1.20:8009',
    download: () => {
      downloads++;
    },
  });
  await view.beginKit();
  assertEquals(calls.length, 0);
  assertEquals(downloads, 0);
  assertEquals(view.state.kit?.step, 'blocked');
  assertEquals(view.state.kit?.rotate, false);
  assertEquals(view.state.kit?.error, insecureBackupOriginMessage);
  view.clear();
});

Deno.test('backup request redaction allows only the explicit drill to carry kit text', async () => {
  const identity = 'AGE-SECRET-KEY-1PRIVATEFIXTURE';
  assertEquals(
    containsRecoveryIdentity({ nested: [{ value: identity }] }),
    true,
  );
  assertEquals(containsRecoveryIdentity({ recipient: 'age1public' }), false);
  assertThrows(() => assertNoRecoveryIdentity({ identity }), TypeError);
  const { api, calls } = mockApi();
  const client = createBackupsClient(api);
  assertThrows(() => client.challenge(identity), TypeError);
  assertThrows(() => client.rotate(identity), TypeError);
  assertThrows(() => client.confirmKit('challenge', identity), TypeError);
  assertThrows(
    () => client.updateNotifications({ heartbeat: { url: identity } }),
    TypeError,
  );
  assertEquals(calls.length, 0);
  await client.drill('offsite', 'point/1', identity);
  assertEquals(lastCall(calls), [
    'POST',
    '/api/v1/backups/destinations/offsite/drill',
    {
      pointId: 'point/1',
      kit: identity,
    },
  ]);
});

function lastCall(calls: Recorded[]) {
  const call = calls.at(-1)!;
  return [call.method, call.path, call.body];
}

Deno.test('destination client uses the exact backup API routes and bodies', async () => {
  const { api, calls } = mockApi();
  const client = createBackupsClient(api);
  const add = addDestinationFromFields(baseFields());
  const wireAdd = JSON.parse(JSON.stringify(add));
  await client.status();
  await client.setIncludeManagedHttpsKeys(true);
  await client.checklist();
  await client.addDestination(add);
  await client.updateDestination('off/site', {
    name: 'Renamed',
    enabled: false,
  });
  await client.testReadOnly('offsite');
  await client.testWriter('offsite');
  await client.run('offsite', {
    kind: 'maintenance',
    label: 'before-upgrade',
    maintenanceLinkId: 'upgrade-1',
  });
  await client.pause('offsite');
  await client.resume('offsite');
  await client.cancel('offsite');
  await client.scrub('offsite', 'point/1');
  await client.compare('offsite', 'point/1', 'point/2');
  await client.setPinned('offsite', 'point/1', true);
  await client.setPinned('offsite', 'point/1', false);
  await client.erase('offsite', 'offsite');
  await client.points('offsite');
  await client.updateNotifications({
    channels: [{ id: 'admin', kind: 'admin' }],
    heartbeat: null,
    staleAfterMs: 60_000,
  });
  await client.testNotification('offsite');
  await client.removeDestination('offsite');
  assertEquals(calls.map((call) => [call.method, call.path, call.body]), [
    ['GET', '/api/v1/backups/status', undefined],
    ['PUT', '/api/v1/backups/options', { includeManagedHttpsKeys: true }],
    ['GET', '/api/v1/backups/kit/checklist', undefined],
    ['POST', '/api/v1/backups/destinations', wireAdd],
    ['PATCH', '/api/v1/backups/destinations/off%2Fsite', {
      name: 'Renamed',
      enabled: false,
    }],
    ['POST', '/api/v1/backups/destinations/offsite/test-readonly', {}],
    ['POST', '/api/v1/backups/destinations/offsite/test-writer', {}],
    ['POST', '/api/v1/backups/destinations/offsite/run', {
      kind: 'maintenance',
      label: 'before-upgrade',
      maintenanceLinkId: 'upgrade-1',
    }],
    ['POST', '/api/v1/backups/destinations/offsite/pause', {}],
    ['POST', '/api/v1/backups/destinations/offsite/resume', {}],
    ['POST', '/api/v1/backups/destinations/offsite/cancel', {}],
    ['POST', '/api/v1/backups/destinations/offsite/scrub', {
      pointId: 'point/1',
    }],
    ['POST', '/api/v1/backups/destinations/offsite/compare', {
      olderId: 'point/1',
      newerId: 'point/2',
    }],
    ['POST', '/api/v1/backups/destinations/offsite/points/point%2F1/pin', {}],
    ['POST', '/api/v1/backups/destinations/offsite/points/point%2F1/unpin', {}],
    ['POST', '/api/v1/backups/destinations/offsite/erase', {
      confirmId: 'offsite',
    }],
    ['GET', '/api/v1/backups/destinations/offsite/points', undefined],
    ['PUT', '/api/v1/backups/notifications', {
      channels: [{ id: 'admin', kind: 'admin' }],
      heartbeat: null,
      staleAfterMs: 60_000,
    }],
    ['POST', '/api/v1/backups/notifications/test', {
      destinationId: 'offsite',
    }],
    ['DELETE', '/api/v1/backups/destinations/offsite', {}],
  ]);
});

Deno.test('managed HTTPS Web UI option toggles on and off and refreshes status', async () => {
  const { api, calls, reply } = mockApi();
  const retentionPreview = {
    retiring: [],
    keepingCount: 1,
    budgetExceeded: false,
    shortfallBytes: 0,
  };
  const points = { points: [point], retentionPreview };
  reply(status);
  reply(points);
  reply({ includeManagedHttpsKeys: true });
  reply({ ...status, includeManagedHttpsKeys: true });
  reply(points);
  reply({ includeManagedHttpsKeys: false });
  reply(status);
  reply(points);

  const view = createBackupsView(api, () => {}, String, {
    origin: 'https://admin.example',
    download: () => {},
  });
  await view.start();
  assertEquals(view.state.status?.includeManagedHttpsKeys, false);
  await view.setIncludeManagedHttpsKeys(true);
  assertEquals(view.state.status?.includeManagedHttpsKeys, true);
  assertStringIncludes(view.state.notice!, 'included');
  await view.setIncludeManagedHttpsKeys(false);
  assertEquals(view.state.status?.includeManagedHttpsKeys, false);
  assertStringIncludes(view.state.notice!, 'excluded');

  assertEquals(
    calls.filter((call) => call.path === '/api/v1/backups/options').map((
      call,
    ) => [call.method, call.body]),
    [
      ['PUT', { includeManagedHttpsKeys: true }],
      ['PUT', { includeManagedHttpsKeys: false }],
    ],
  );
  view.clear();
});

Deno.test('destination forms preserve schedule-only edits and build every target kind', () => {
  const add = addDestinationFromFields(baseFields());
  assertEquals(add.target, {
    kind: 'local',
    root: '/mnt/backups/communico',
    expectedDev: null,
    mountLabel: undefined,
    sameMachineWarning: false,
  });
  assertEquals(add.retention.budgetBytes, 2.5 * 1024 ** 3);
  assertEquals(add.schedule.rule, { kind: 'interval', intervalMinutes: 15 });
  const scheduleOnly = updateDestinationFromFields(
    baseFields({ name: 'Renamed' }),
  );
  assertEquals('target' in scheduleOnly, false);
  assertEquals(scheduleOnly.name, 'Renamed');
  const withTarget = updateDestinationFromFields(baseFields({
    includeTarget: 'on',
    expectedDev: '42',
    sameMachineWarning: 'on',
  }));
  assertEquals(withTarget.target, {
    kind: 'local',
    root: '/mnt/backups/communico',
    expectedDev: 42,
    mountLabel: undefined,
    sameMachineWarning: true,
  });
  for (const kind of ['smb', 'nfs'] as const) {
    assertEquals(
      addDestinationFromFields(baseFields({ kind })).target.kind,
      kind,
    );
  }
  const s3 = addDestinationFromFields(baseFields({
    kind: 's3',
    endpoint: 'https://s3.example.test',
    bucket: 'backups',
    region: 'test-1',
    accessKeyId: 'access',
    secretAccessKey: 'secret',
    pathStyle: 'on',
  }));
  assertEquals(s3.target, {
    kind: 's3',
    config: {
      endpoint: 'https://s3.example.test',
      bucket: 'backups',
      region: 'test-1',
      prefix: undefined,
      accessKeyId: 'access',
      secretAccessKey: 'secret',
      sessionToken: undefined,
      pathStyle: true,
    },
  });
  const sftp = addDestinationFromFields(baseFields({
    kind: 'sftp',
    host: 'backup.example.test',
    port: '2222',
    username: 'backup',
    hostKeySha256: 'SHA256:fingerprint',
    rootPath: '/srv/communico-backup',
    connectTimeoutMs: '1000',
    operationTimeoutMs: '2000',
  }));
  assertEquals(sftp.target.kind, 'sftp');
  if (sftp.target.kind === 'sftp') {
    assertEquals(sftp.target.config.port, 2222);
    assertEquals(sftp.target.config.connectTimeoutMs, 1000);
    assertEquals(sftp.target.config.operationTimeoutMs, 2000);
  }
  const webdav = addDestinationFromFields(baseFields({
    kind: 'webdav',
    baseUrl: 'https://dav.example.test/backups',
    username: 'backup',
    password: 'secret',
  }));
  assertEquals(webdav.target, {
    kind: 'webdav',
    config: {
      baseUrl: 'https://dav.example.test/backups',
      username: 'backup',
      password: 'secret',
      bearerToken: undefined,
    },
  });
  const weekly = addDestinationFromFields(baseFields({
    schedulePreset: 'weekly',
    wallTime: '03:30',
    weekday: '2',
  }));
  assertEquals(weekly.schedule.rule, {
    kind: 'weekly',
    weekday: 2,
    hour: 3,
    minute: 30,
  });
  const custom = addDestinationFromFields(baseFields({
    schedulePreset: 'custom',
    intervalMinutes: '45',
  }));
  assertEquals(custom.schedule.rule, { kind: 'interval', intervalMinutes: 45 });
  assertThrows(
    () => addDestinationFromFields(baseFields({ recent: '-1' })),
    RangeError,
  );
});

Deno.test('notification forms build all channels, heartbeat and stale timeout', () => {
  const input = notificationInputFromFields({
    adminChannel: 'on',
    matrixChannel: 'on',
    matrixRoomId: '!ops:admin.example',
    webhookChannel: 'on',
    webhookUrl: 'https://notify.example/hook',
    webhookToken: 'webhook-secret',
    ntfyChannel: 'on',
    ntfyUrl: 'https://ntfy.example',
    ntfyTopic: 'communico',
    ntfyToken: '',
    heartbeatEnabled: 'on',
    heartbeatUrl: 'https://health.example/heartbeat',
    heartbeatToken: 'heartbeat-secret',
    staleAfterHours: '1.5',
  });
  assertEquals(input, {
    channels: [
      { id: 'admin', kind: 'admin' },
      { id: 'matrix', kind: 'matrix', roomId: '!ops:admin.example' },
      {
        id: 'webhook',
        kind: 'webhook',
        url: 'https://notify.example/hook',
        bearerToken: 'webhook-secret',
      },
      {
        id: 'ntfy',
        kind: 'ntfy',
        url: 'https://ntfy.example',
        topic: 'communico',
        bearerToken: undefined,
      },
    ],
    heartbeat: {
      url: 'https://health.example/heartbeat',
      bearerToken: 'heartbeat-secret',
    },
    staleAfterMs: 5_400_000,
  });
  assertThrows(
    () => notificationInputFromFields({ staleAfterHours: '0' }),
    RangeError,
  );
});

Deno.test('backup presentations use cut time, actual bytes and honest budget remaining', () => {
  assertEquals(formatCutAge(null, 0), 'No protected cut');
  assertEquals(formatCutAge('1970-01-01T00:00:00.000Z', 1000), '1 second ago');
  assertEquals(
    formatCutAge('1970-01-01T00:00:00.000Z', 90_000),
    '1 minute ago',
  );
  assertEquals(
    formatCutAge('1970-01-01T00:00:00.000Z', 3_600_000),
    '1 hour ago',
  );
  assertEquals(
    formatCutAge('1970-01-01T00:00:00.000Z', 172_800_000),
    '2 days ago',
  );
  assertEquals(
    formatLocalBackupTime('1970-01-01T00:00:00.000Z', 'en-GB', 'UTC'),
    '1 Jan 1970, 00:00:00',
  );
  assertEquals(formatLocalBackupTime(null), 'Never');
  assertEquals(destinationSpace(destination), {
    used: '768 B',
    remaining: '256 B remaining',
    overBudget: false,
  });
  assertEquals(
    destinationSpace({
      ...destination,
      runtime: {
        ...destination.runtime,
        space: { ...destination.runtime.space, totalBytes: 1536 },
      },
    }).remaining,
    '512 B over budget',
  );
  assertEquals(formatBackupBytes(1536), '1.5 KiB');
  assertEquals(formatSignedNumber(-2), '-2');
  assertEquals(formatSignedNumber(2), '+2');
  assertEquals(formatSignedBytes(-1536), '-1.5 KiB');
  assertEquals(formatComparisonDuration(-90_000), '1m 30s');
  assertEquals(
    formatBudgetGiB(destination.retention),
    String(1024 / 1024 ** 3),
  );
  assertEquals(
    formatBudgetGiB({ ...destination.retention, budgetBytes: null }),
    '',
  );
  assertEquals(formatStaleAfterHours(status), '24');
  assertEquals(
    notificationChannel(status, 'matrix')?.roomId,
    '!ops:admin.example',
  );
  assertEquals(schedulePreset(destination.schedule), '15m');
  assertEquals(scheduleWallTime(destination.schedule), '03:00');
  const weekly: BackupDestination['schedule'] = {
    rule: { kind: 'weekly', weekday: 0, hour: 3, minute: 30 },
    timeZone: 'UTC',
    enabled: true,
  };
  assertEquals(schedulePreset(weekly), 'weekly');
  assertEquals(scheduleWallTime(weekly), '03:30');
  const newer = {
    ...point,
    pointId: 'point-2',
    sequence: 2,
    cutAt: '2026-12-29T01:00:00.000Z',
  };
  assertEquals(
    sortedTimelinePoints([point, newer]).map((entry) => entry.pointId),
    [
      'point-2',
      'point-1',
    ],
  );
  const sending = {
    destinationId: 'offsite',
    runId: 'run-1',
    trigger: 'manual' as const,
    phase: 'sending' as const,
    cutAt: point.cutAt,
    startedAt: point.cutAt,
    updatedAt: point.cutAt,
    finishedAt: null,
    bytesSent: 512,
    uploadedObjects: 2,
    reusedObjects: 1,
    retries: 0,
    lastError: null,
  };
  assertEquals(
    activeBackupJob({ ...status, jobs: [sending] }, 'offsite')?.bytesSent,
    512,
  );
  assertEquals(
    activeBackupJob({
      ...status,
      jobs: [{ ...sending, phase: 'published' as const }],
    }, 'offsite'),
    undefined,
  );
});

Deno.test('backup validation keeps local messages while fetch failures stay connection errors', async () => {
  const origin = 'https://admin.example';
  const explain = (error: unknown) => describeRequestError(error, origin);
  const { api, calls, replyWith } = mockApi();
  const view = createBackupsView(api, () => {}, explain, {
    origin,
    download: () => {},
  });

  view.openEditor();
  await view.saveDestination(baseFields({ name: '' }));
  assertEquals(view.state.error, 'name is required.');
  assertEquals(calls.length, 0);

  replyWith(async (call) => {
    const body = call.body as { recipient: string };
    return Response.json(await challengeFor(body.recipient));
  });
  await view.beginKit();
  await view.confirmKit(new File(['{}'], 'communico-recovery-kit.txt'));
  assertEquals(
    view.state.kit?.error,
    'The recovery kit has missing or unknown fields.',
  );
  assertEquals(calls.length, 1);
  assertEquals(
    describeRequestError(new TypeError('Failed to fetch'), origin),
    'Could not reach the admin listener.',
  );
  assertEquals(
    describeRequestError(
      new TypeError('NetworkError when attempting to fetch resource.'),
      origin,
    ),
    'Could not reach the admin listener.',
  );
  view.clear();
});

Deno.test('backup credentials preserve whitespace verbatim and omit only empty secrets', () => {
  const secret = ' secret ';
  const s3 = addDestinationFromFields(baseFields({
    kind: 's3',
    endpoint: 'https://s3.example.test',
    bucket: 'backups',
    region: 'test-1',
    accessKeyId: 'access',
    secretAccessKey: secret,
    sessionToken: secret,
  }));
  assertEquals(
    s3.target.kind === 's3' && s3.target.config.secretAccessKey,
    secret,
  );
  assertEquals(
    s3.target.kind === 's3' && s3.target.config.sessionToken,
    secret,
  );

  const webdav = addDestinationFromFields(baseFields({
    kind: 'webdav',
    baseUrl: 'https://dav.example.test/backups',
    password: secret,
    bearerToken: secret,
  }));
  assertEquals(
    webdav.target.kind === 'webdav' && webdav.target.config.password,
    secret,
  );
  assertEquals(
    webdav.target.kind === 'webdav' && webdav.target.config.bearerToken,
    secret,
  );

  const sftp = addDestinationFromFields(baseFields({
    kind: 'sftp',
    host: 'backup.example.test',
    username: 'backup',
    password: secret,
    passphrase: secret,
    privateKey: secret,
    hostKeySha256: 'SHA256:fingerprint',
    rootPath: '/srv/communico-backup',
  }));
  assertEquals(
    sftp.target.kind === 'sftp' && sftp.target.config.password,
    secret,
  );
  assertEquals(
    sftp.target.kind === 'sftp' && sftp.target.config.passphrase,
    secret,
  );
  assertEquals(
    sftp.target.kind === 'sftp' && sftp.target.config.privateKey,
    secret,
  );

  const notifications = notificationInputFromFields({
    webhookChannel: 'on',
    webhookUrl: 'https://notify.example/hook',
    webhookToken: secret,
    ntfyChannel: 'on',
    ntfyUrl: 'https://ntfy.example',
    ntfyToken: secret,
    heartbeatEnabled: 'on',
    heartbeatUrl: 'https://health.example/heartbeat',
    heartbeatToken: secret,
    staleAfterHours: '1',
  });
  assertEquals(notifications.channels, [
    {
      id: 'webhook',
      kind: 'webhook',
      url: 'https://notify.example/hook',
      bearerToken: secret,
    },
    {
      id: 'ntfy',
      kind: 'ntfy',
      url: 'https://ntfy.example',
      topic: undefined,
      bearerToken: secret,
    },
  ]);
  assertEquals(notifications.heartbeat?.bearerToken, secret);
  assertThrows(
    () =>
      addDestinationFromFields(baseFields({
        kind: 's3',
        endpoint: 'https://s3.example.test',
        bucket: 'backups',
        region: 'test-1',
        accessKeyId: 'access',
        secretAccessKey: '',
      })),
    RangeError,
    'secretAccessKey is required.',
  );
});

Deno.test('clear discards an in-flight refresh from the previous view lifetime', async () => {
  const { api, calls, replyWith } = mockApi();
  const pending = deferred<Response>();
  replyWith(() => pending.promise);
  const published: unknown[] = [];
  const view = createBackupsView(
    api,
    (state) => published.push(state),
    String,
    { origin: 'https://admin.example', download: () => {} },
  );

  const starting = view.start();
  assertEquals(calls.length, 1);
  view.clear();
  const publicationsAfterClear = published.length;
  pending.resolve(Response.json(status));
  await starting;

  assertEquals(view.state.status, undefined);
  assertEquals(view.state.points, []);
  assertEquals(calls.length, 1);
  assertEquals(published.length, publicationsAfterClear);
});

Deno.test('comparison ignores a response after the timeline destination changes', async () => {
  const { api, reply, replyWith } = mockApi();
  const other = { ...destination, id: 'secondary', name: 'Secondary' };
  const newer = {
    ...point,
    pointId: 'point-2',
    sequence: 2,
    cutAt: '2026-12-29T01:00:00.000Z',
  };
  const retentionPreview = {
    retiring: [],
    keepingCount: 2,
    budgetExceeded: false,
    shortfallBytes: 0,
  };
  reply({ ...status, destinations: [destination, other] });
  reply({ points: [point, newer], retentionPreview });
  const view = createBackupsView(api, () => {}, String, {
    origin: 'https://admin.example',
    download: () => {},
  });
  await view.start();
  view.stop();
  view.toggleCompare(point.pointId);
  view.toggleCompare(newer.pointId);

  const pending = deferred<Response>();
  replyWith(() => pending.promise);
  const comparing = view.compareSelected();
  reply({ points: [], retentionPreview });
  await view.selectTimeline(other.id);
  pending.resolve(Response.json({
    comparison: {
      cutAtDeltaMs: 3_600_000,
      roomsDelta: 1,
      accountsDelta: 2,
      mediaDelta: 3,
      addedConfigCategories: [],
      removedConfigCategories: [],
      uniqueBytesDelta: 4,
      sharedBytesDelta: 5,
      totalBytesDelta: 9,
    },
  }));
  await comparing;

  assertEquals(view.state.timelineId, other.id);
  assertEquals(view.state.compareIds, []);
  assertEquals(view.state.comparison, undefined);
  view.clear();
});

Deno.test('kit challenge failure leaves an actionable error and permits close and retry', async () => {
  const { api, reply, replyWith } = mockApi();
  const view = createBackupsView(
    api,
    () => {},
    (error) => describeRequestError(error, 'https://admin.example'),
    { origin: 'https://admin.example', download: () => {} },
  );
  reply({
    code: 'challenge_unavailable',
    message: 'Recovery kit challenge failed.',
  }, { status: 503 });

  await view.beginKit();
  assertEquals(view.state.kit?.step, 'error');
  assertEquals(view.state.kit?.error, 'Recovery kit challenge failed.');
  view.closeKit();
  assertEquals(view.state.kit, undefined);

  replyWith(async (call) => {
    const body = call.body as { recipient: string };
    return Response.json(await challengeFor(body.recipient));
  });
  await view.beginKit();
  assertEquals(view.state.kit?.step, 'reopen');
  view.clear();
});

Deno.test('selected file inputs clear their value so the same path can be retried', () => {
  const file = new File(['kit'], 'communico-recovery-kit.txt');
  const input = {
    files: { item: () => file },
    value: '',
  };

  input.value = '/same/recovery-kit.txt';
  assertEquals(takeSelectedFile(input), file);
  assertEquals(input.value, '');
  input.value = '/same/recovery-kit.txt';
  assertEquals(takeSelectedFile(input), file);
  assertEquals(input.value, '');
});

async function productionScripts(directory: URL): Promise<string[]> {
  const sources: string[] = [];
  for await (const entry of Deno.readDir(directory)) {
    const target = new URL(entry.name, directory);
    if (entry.isDirectory) {
      sources.push(
        ...await productionScripts(new URL(entry.name + '/', directory)),
      );
    } else if (entry.isFile && entry.name.endsWith('.js')) {
      sources.push(await Deno.readTextFile(target));
    }
  }
  return sources;
}

Deno.test('Vite production bundle includes Backups without browser secret persistence', async () => {
  const dist = new URL('../web/dist/', import.meta.url);
  const manifest = JSON.parse(
    await Deno.readTextFile(new URL('manifest.json', dist)),
  ) as Record<string, unknown>;
  assert(Object.keys(manifest).length > 0);
  const scripts = (await productionScripts(dist)).join('\n');
  assertStringIncludes(scripts, 'communico-recovery-kit.txt');
  assertStringIncludes(scripts, 'Not protected');
  assertStringIncludes(
    scripts,
    'Include managed HTTPS certificates and ACME keys',
  );
  assertStringIncludes(scripts, 'serving TLS');
  assert(!scripts.includes('AGE-SECRET-KEY-1PRIVATEFIXTURE'));
  assert(!/localStorage|sessionStorage|document\.cookie/.test(scripts));
});
