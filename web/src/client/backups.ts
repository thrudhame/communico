import {
  Decrypter,
  generateX25519Identity,
  identityToRecipient,
} from '@age/age-encryption';
import {
  formatBytes,
  formatDuration,
  formatTimestamp,
} from '../protocol/format.ts';
import type {
  BackupAddDestination,
  BackupCatalogPoint,
  BackupDestination,
  BackupDestinationSchedule,
  BackupDestinationTarget,
  BackupHeartbeat,
  BackupJobStatus,
  BackupKitChallenge,
  BackupKitChecklist,
  BackupNotificationChannel,
  BackupNotificationsInput,
  BackupPointComparison,
  BackupRecoveryKit,
  BackupRetentionPolicy,
  BackupRetentionPreview,
  BackupRunOptions,
  BackupStatus,
  BackupUpdateDestination,
  RedactedBackupNotificationChannel,
} from '../protocol/types.ts';
import type { AdminApi } from './api.ts';
import {
  type BackupHealth,
  backupHealth,
  backupRefreshDelay,
} from './backup-health.ts';
import {
  type B2Selection,
  b2Target,
  type DestinationKind,
  destinationKinds,
  type DiscoverB2,
  discoverB2,
} from './b2.ts';
import type { OperationValues } from './operation-view.ts';

const recoveryIdentityPattern = /AGE-SECRET-KEY-/;
export const recoveryKitFilename = 'communico-recovery-kit.txt';
const recoveryKitExtension = recoveryKitFilename.slice(
  recoveryKitFilename.lastIndexOf('.'),
);
export const recoveryKitAccept =
  `${recoveryKitExtension},.json,text/plain,application/json`;
const kitKeys = [
  'createdAt',
  'format',
  'identity',
  'installationId',
  'recipient',
  'recipientFingerprint',
  'role',
  'writerKeyId',
  'writerPublicKeyB64',
].sort();
const activeJobPhases = new Set([
  'preparing',
  'reading_changes',
  'sending',
  'checking',
]);

export const backupJobPhaseLabels = {
  preparing: 'Preparing',
  reading_changes: 'Reading changes',
  sending: 'Sending',
  checking: 'Checking',
  published: 'Published',
  interrupted: 'Interrupted',
  failed: 'Failed',
} as const;

export const insecureBackupOriginMessage =
  'Recovery keys and practice restores require HTTPS or loopback HTTP. Plain LAN HTTP is not allowed. Use HTTPS, an SSH loopback forward (ssh -L local-port:127.0.0.1:remote-port user@server), or the local Communico CLI.';

export class BackupClientValidationError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = 'BackupClientValidationError';
  }
}

async function backupValidation<T>(
  operation: () => T | Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof BackupClientValidationError) throw error;
    throw new BackupClientValidationError(
      error instanceof Error ? error.message : String(error),
    );
  }
}

export function containsRecoveryIdentity(value: unknown): boolean {
  if (typeof value === 'string') return recoveryIdentityPattern.test(value);
  if (Array.isArray(value)) return value.some(containsRecoveryIdentity);
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).some(([key, entry]) =>
      key === 'identity' || recoveryIdentityPattern.test(key) ||
      containsRecoveryIdentity(entry)
    );
  }
  return false;
}

export function assertNoRecoveryIdentity(value: unknown): void {
  if (containsRecoveryIdentity(value)) {
    throw new BackupClientValidationError(
      'A recovery kit private identity is not allowed in this request.',
    );
  }
}

export function createBackupsClient(api: AdminApi) {
  function status(signal?: AbortSignal) {
    return api.request('GET /backups/status', { signal });
  }
  function setIncludeManagedHttpsKeys(enabled: boolean, signal?: AbortSignal) {
    return api.request('PUT /backups/options', {
      body: { includeManagedHttpsKeys: enabled },
      signal,
    });
  }
  function challenge(recipient: string, signal?: AbortSignal) {
    assertNoRecoveryIdentity(recipient);
    return api.request('POST /backups/kit/challenge', {
      body: { recipient },
      signal,
    });
  }
  function rotate(recipient: string, signal?: AbortSignal) {
    assertNoRecoveryIdentity(recipient);
    return api.request('POST /backups/kit/rotate', {
      body: { recipient },
      signal,
    });
  }
  function confirmKit(
    challengeId: string,
    response: string,
    signal?: AbortSignal,
  ) {
    assertNoRecoveryIdentity({ challengeId, response });
    return api.request('POST /backups/kit/confirm', {
      body: { challengeId, response },
      signal,
    });
  }
  function checklist(signal?: AbortSignal) {
    return api.request('GET /backups/kit/checklist', { signal });
  }
  function addDestination(input: BackupAddDestination, signal?: AbortSignal) {
    assertNoRecoveryIdentity(input);
    return api.request('POST /backups/destinations', { body: input, signal });
  }
  function updateDestination(
    id: string,
    input: BackupUpdateDestination,
    signal?: AbortSignal,
  ) {
    assertNoRecoveryIdentity(input);
    return api.request('PATCH /backups/destinations/:id', {
      params: { id },
      body: input,
      signal,
    });
  }
  function removeDestination(id: string, signal?: AbortSignal) {
    return api.request('DELETE /backups/destinations/:id', {
      params: { id },
      body: {},
      signal,
    });
  }
  function testReadOnly(id: string, signal?: AbortSignal) {
    return api.request('POST /backups/destinations/:id/test-readonly', {
      params: { id },
      body: {},
      signal,
    });
  }
  function testWriter(id: string, signal?: AbortSignal) {
    return api.request('POST /backups/destinations/:id/test-writer', {
      params: { id },
      body: {},
      signal,
    });
  }
  function run(
    id: string,
    options: BackupRunOptions = {},
    signal?: AbortSignal,
  ) {
    assertNoRecoveryIdentity(options);
    return api.request('POST /backups/destinations/:id/run', {
      params: { id },
      body: options,
      signal,
    });
  }
  function pause(id: string, signal?: AbortSignal) {
    return api.request('POST /backups/destinations/:id/pause', {
      params: { id },
      body: {},
      signal,
    });
  }
  function resume(id: string, signal?: AbortSignal) {
    return api.request('POST /backups/destinations/:id/resume', {
      params: { id },
      body: {},
      signal,
    });
  }
  function cancel(id: string, signal?: AbortSignal) {
    return api.request('POST /backups/destinations/:id/cancel', {
      params: { id },
      body: {},
      signal,
    });
  }
  function scrub(id: string, pointId?: string, signal?: AbortSignal) {
    return api.request('POST /backups/destinations/:id/scrub', {
      params: { id },
      body: pointId === undefined ? {} : { pointId },
      signal,
    });
  }
  function drill(
    id: string,
    pointId: string,
    kit: string,
    signal?: AbortSignal,
  ) {
    return api.request('POST /backups/destinations/:id/drill', {
      params: { id },
      body: { pointId, kit },
      signal,
    });
  }
  function erase(id: string, confirmId: string, signal?: AbortSignal) {
    return api.request('POST /backups/destinations/:id/erase', {
      params: { id },
      body: { confirmId },
      signal,
    });
  }
  function points(id: string, signal?: AbortSignal) {
    return api.request('GET /backups/destinations/:id/points', {
      params: { id },
      signal,
    });
  }
  function compare(
    id: string,
    olderId: string,
    newerId: string,
    signal?: AbortSignal,
  ) {
    return api.request('POST /backups/destinations/:id/compare', {
      params: { id },
      body: { olderId, newerId },
      signal,
    });
  }
  function setPinned(
    id: string,
    pointId: string,
    pinned: boolean,
    signal?: AbortSignal,
  ) {
    const action = pinned ? 'pin' : 'unpin';
    return api.request(
      `POST /backups/destinations/:id/points/:pointId/${action}`,
      { params: { id, pointId }, body: {}, signal },
    );
  }
  function updateNotifications(
    input: BackupNotificationsInput,
    signal?: AbortSignal,
  ) {
    assertNoRecoveryIdentity(input);
    return api.request('PUT /backups/notifications', { body: input, signal });
  }
  function testNotification(destinationId: string, signal?: AbortSignal) {
    return api.request('POST /backups/notifications/test', {
      body: { destinationId },
      signal,
    });
  }

  return {
    status,
    setIncludeManagedHttpsKeys,
    challenge,
    rotate,
    confirmKit,
    checklist,
    addDestination,
    updateDestination,
    removeDestination,
    testReadOnly,
    testWriter,
    run,
    pause,
    resume,
    cancel,
    scrub,
    drill,
    erase,
    points,
    compare,
    setPinned,
    updateNotifications,
    testNotification,
  };
}

export function trustedBackupOrigin(origin: string): boolean {
  const url = URL.parse(origin);
  if (url === null) return false;
  return url.protocol === 'https:' ||
    (url.protocol === 'http:' &&
      ['127.0.0.1', '::1', '[::1]', 'localhost'].includes(url.hostname));
}

export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function formatLocalBackupTime(
  iso: string | null,
  locale?: string,
  timeZone?: string,
): string {
  if (iso === null) return 'Never';
  return formatTimestamp(Date.parse(iso), locale, timeZone);
}

export function formatCutAge(cutAt: string | null, nowMs = Date.now()): string {
  if (cutAt === null) return 'No protected cut';
  const parsed = Date.parse(cutAt);
  if (!Number.isFinite(parsed)) return 'Unavailable';
  const seconds = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (seconds < 60) {
    return `${seconds} second${seconds === 1 ? '' : 's'} ago`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

export function activeBackupJob(
  status: BackupStatus | undefined,
  destinationId: string,
): BackupJobStatus | undefined {
  const job = status?.jobs.find((candidate) =>
    candidate.destinationId === destinationId
  );
  return job && activeJobPhases.has(job.phase) ? job : undefined;
}

export function destinationSpace(destination: BackupDestination): {
  used: string;
  remaining: string;
  overBudget: boolean;
} {
  const space = destination.runtime.space;
  const overBudget = space.budgetBytes !== null &&
    space.totalBytes > space.budgetBytes;
  return {
    used: formatBytes(space.totalBytes),
    remaining: space.budgetBytes === null
      ? 'No budget set'
      : overBudget
      ? `${formatBytes(space.totalBytes - space.budgetBytes)} over budget`
      : `${formatBytes(space.budgetBytes - space.totalBytes)} remaining`,
    overBudget,
  };
}

export function formatBackupBytes(value: number): string {
  return formatBytes(value);
}

export function formatBudgetGiB(
  retention: BackupRetentionPolicy | undefined,
): string {
  return retention?.budgetBytes == null
    ? ''
    : String(retention.budgetBytes / 1024 ** 3);
}

export function formatStaleAfterHours(
  status: BackupStatus | undefined,
): string {
  return String((status?.notifications.staleAfterMs ?? 86_400_000) / 3_600_000);
}

export function sortedTimelinePoints(
  points: readonly BackupCatalogPoint[],
): BackupCatalogPoint[] {
  return [...points].sort((left, right) =>
    Date.parse(right.cutAt) - Date.parse(left.cutAt) ||
    right.sequence - left.sequence || right.pointId.localeCompare(left.pointId)
  );
}

export function formatSignedNumber(value: number): string {
  return `${value > 0 ? '+' : ''}${value}`;
}

export function formatSignedBytes(value: number): string {
  return `${value > 0 ? '+' : value < 0 ? '-' : ''}${
    formatBytes(Math.abs(value))
  }`;
}

export function formatComparisonDuration(value: number): string {
  return formatDuration(Math.abs(value));
}

async function recipientFingerprint(recipient: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(recipient),
  );
  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');
}

export function formatRecoveryKit(kit: BackupRecoveryKit): string {
  return JSON.stringify(kit, null, 2) + '\n';
}

export function formatRecoveryChecklist(
  checklist: BackupKitChecklist,
): string {
  return [
    'Communico server recovery checklist',
    '',
    `Installation: ${checklist.installationId}`,
    `Role: ${checklist.role}`,
    `Created: ${checklist.createdAt}`,
    `Public recipient: ${checklist.recipient}`,
    `Recipient fingerprint: ${checklist.recipientFingerprint}`,
    `Writer key ID: ${checklist.writerKeyId}`,
    `Writer public key: ${checklist.writerPublicKeyB64}`,
    '',
    `[ ] Keep the downloaded ${recoveryKitFilename} offline and private.`,
    '[ ] Keep a copy separate from every backup repository and this machine.',
    '[ ] Keep the previous kit until a new-epoch backup passes a storage check.',
    '[ ] Practice a restore before relying on this recovery kit.',
    '[ ] Confirm the recipient fingerprint above when reopening the kit.',
    '',
    'This is the SERVER recovery key for automated server backups.',
    "Each user's CHAT HISTORY recovery key is separate. This kit cannot recover",
    'end-to-end encrypted chat history without the user-owned recovery key.',
  ].join('\n') + '\n';
}

export function checklistFromAnchor(
  anchor: NonNullable<BackupStatus['anchor']>,
): BackupKitChecklist {
  return {
    format: 1,
    installationId: anchor.installationId,
    role: anchor.role,
    recipient: anchor.recipient,
    recipientFingerprint: anchor.recipientFingerprint,
    writerKeyId: anchor.writerKeyId,
    writerPublicKeyB64: anchor.writerPublicKeyB64,
    createdAt: anchor.createdAt,
  };
}

export function parseRecoveryKit(
  text: string,
): Promise<BackupRecoveryKit> {
  return backupValidation(async () => {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new TypeError('The recovery kit must be a JSON object.');
    }
    const record = value as Record<string, unknown>;
    if (Object.keys(record).sort().join('\n') !== kitKeys.join('\n')) {
      throw new TypeError('The recovery kit has missing or unknown fields.');
    }
    if (record.format !== 1) {
      throw new TypeError('The recovery kit format is not supported.');
    }
    if (record.role !== 'home' && record.role !== 'facade') {
      throw new TypeError('The recovery kit role is invalid.');
    }
    for (const key of kitKeys) {
      if (key === 'format' || key === 'role') continue;
      if (typeof record[key] !== 'string' || record[key] === '') {
        throw new TypeError(`The recovery kit requires ${key}.`);
      }
    }
    const kit = record as unknown as BackupRecoveryKit;
    if (await identityToRecipient(kit.identity) !== kit.recipient) {
      throw new TypeError(
        'The recovery kit recipient does not match its identity.',
      );
    }
    if (
      await recipientFingerprint(kit.recipient) !== kit.recipientFingerprint
    ) {
      throw new TypeError(
        'The recovery kit recipient fingerprint does not match.',
      );
    }
    return kit;
  });
}

export async function readRecoveryKitFile(
  file: { size?: number; text(): Promise<string> } | undefined,
) {
  if (!file) throw new RangeError('Choose the saved recovery kit file.');
  if (file.size !== undefined && file.size > 64 * 1024) {
    throw new RangeError('The recovery kit file is unexpectedly large.');
  }
  const text = await file.text();
  return { kit: await parseRecoveryKit(text), text };
}

export function kitMatchesChecklist(
  kit: BackupRecoveryKit,
  checklist: BackupKitChecklist,
): boolean {
  return kit.format === checklist.format &&
    kit.installationId === checklist.installationId &&
    kit.role === checklist.role && kit.recipient === checklist.recipient &&
    kit.recipientFingerprint === checklist.recipientFingerprint &&
    kit.writerKeyId === checklist.writerKeyId &&
    kit.writerPublicKeyB64 === checklist.writerPublicKeyB64 &&
    kit.createdAt === checklist.createdAt;
}

function decodeChallengeBytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  if (btoa(binary) !== encoded) {
    throw new TypeError('The encrypted challenge is not canonical base64.');
  }
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export function decryptKitChallenge(
  challenge: BackupKitChallenge['encryptedChallenge'],
  identity: string,
): Promise<string> {
  return backupValidation(async () => {
    if (await identityToRecipient(identity) !== challenge.recipient) {
      throw new TypeError('The recovery kit does not match this challenge.');
    }
    const decrypter = new Decrypter();
    decrypter.addIdentity(identity);
    return await decrypter.decrypt(
      decodeChallengeBytes(challenge.ciphertextB64),
      'text',
    );
  });
}

function required(fields: OperationValues, name: string): string {
  const value = fields[name]?.trim() ?? '';
  if (!value) throw new RangeError(`${name} is required.`);
  return value;
}

function optional(fields: OperationValues, name: string): string | undefined {
  const value = fields[name]?.trim() ?? '';
  return value || undefined;
}

function requiredCredential(fields: OperationValues, name: string): string {
  const value = fields[name] ?? '';
  if (value === '') throw new RangeError(`${name} is required.`);
  return value;
}

function optionalCredential(
  fields: OperationValues,
  name: string,
): string | undefined {
  const value = fields[name] ?? '';
  return value === '' ? undefined : value;
}

function integer(
  fields: OperationValues,
  name: string,
  minimum = 0,
): number {
  const value = Number(required(fields, name));
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(
      `${name} must be a whole number of at least ${minimum}.`,
    );
  }
  return value;
}

function optionalInteger(
  fields: OperationValues,
  name: string,
  minimum = 0,
): number | undefined {
  return optional(fields, name) === undefined
    ? undefined
    : integer(fields, name, minimum);
}

function timeZone(value: string): string {
  new Intl.DateTimeFormat('en-US', { timeZone: value });
  return value;
}

export function schedulePreset(schedule: BackupDestinationSchedule): string {
  const rule = schedule.rule;
  if (rule.kind === 'daily' || rule.kind === 'weekly') return rule.kind;
  if (rule.intervalMinutes === 15) return '15m';
  if (rule.intervalMinutes === 30) return '30m';
  if (rule.intervalMinutes === 60) return '1h';
  if (rule.intervalMinutes === 360) return '6h';
  return 'custom';
}

export function scheduleWallTime(schedule: BackupDestinationSchedule): string {
  const rule = schedule.rule;
  return rule.kind === 'interval'
    ? '03:00'
    : `${String(rule.hour).padStart(2, '0')}:${
      String(rule.minute).padStart(2, '0')
    }`;
}

function scheduleFromFields(
  fields: OperationValues,
): BackupDestinationSchedule {
  const preset = required(fields, 'schedulePreset');
  let rule: BackupDestinationSchedule['rule'];
  if (preset === 'daily' || preset === 'weekly') {
    const match = /^(\d{2}):(\d{2})$/.exec(required(fields, 'wallTime'));
    if (!match) throw new RangeError('wallTime must use 24-hour HH:MM format.');
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour > 23 || minute > 59) {
      throw new RangeError('wallTime must be a valid 24-hour time.');
    }
    rule = preset === 'daily' ? { kind: 'daily', hour, minute } : {
      kind: 'weekly',
      weekday: integer(fields, 'weekday') as 0 | 1 | 2 | 3 | 4 | 5 | 6,
      hour,
      minute,
    };
  } else {
    const intervals: Record<string, number> = {
      '15m': 15,
      '30m': 30,
      '1h': 60,
      '6h': 360,
    };
    const intervalMinutes = preset === 'custom'
      ? integer(fields, 'intervalMinutes', 1)
      : intervals[preset];
    if (intervalMinutes === undefined) {
      throw new RangeError('Choose a supported schedule preset.');
    }
    rule = { kind: 'interval', intervalMinutes };
  }
  return {
    rule,
    timeZone: timeZone(required(fields, 'scheduleTimeZone')),
    enabled: fields.scheduleEnabled === 'on',
  };
}

function retentionFromFields(fields: OperationValues): BackupRetentionPolicy {
  const budgetText = optional(fields, 'budgetGiB');
  let budgetBytes: number | null = null;
  if (budgetText !== undefined) {
    const budgetGiB = Number(budgetText);
    if (!Number.isFinite(budgetGiB) || budgetGiB < 0) {
      throw new RangeError('budgetGiB must be a non-negative number.');
    }
    budgetBytes = Math.round(budgetGiB * 1024 ** 3);
    if (!Number.isSafeInteger(budgetBytes)) {
      throw new RangeError('The storage budget is too large.');
    }
  }
  return {
    recent: integer(fields, 'recent'),
    hourly: integer(fields, 'hourly'),
    daily: integer(fields, 'daily'),
    weekly: integer(fields, 'weekly'),
    monthly: integer(fields, 'monthly'),
    timeZone: timeZone(required(fields, 'retentionTimeZone')),
    budgetBytes,
  };
}

function targetFromFields(
  fields: OperationValues,
  selection?: B2Selection,
): BackupDestinationTarget {
  const kind = required(fields, 'kind');
  if (kind === 'b2') return b2Target(fields, selection);
  if (kind === 'local' || kind === 'smb' || kind === 'nfs') {
    return {
      kind,
      root: required(fields, 'root'),
      expectedDev: optionalInteger(fields, 'expectedDev') ?? null,
      mountLabel: optional(fields, 'mountLabel'),
      sameMachineWarning: fields.sameMachineWarning === 'on',
    };
  }
  if (kind === 's3') {
    return {
      kind,
      config: {
        endpoint: required(fields, 'endpoint'),
        bucket: required(fields, 'bucket'),
        region: required(fields, 'region'),
        prefix: optional(fields, 'prefix'),
        accessKeyId: required(fields, 'accessKeyId'),
        secretAccessKey: requiredCredential(fields, 'secretAccessKey'),
        sessionToken: optionalCredential(fields, 'sessionToken'),
        pathStyle: fields.pathStyle === 'on',
      },
    };
  }
  if (kind === 'webdav') {
    return {
      kind,
      config: {
        baseUrl: required(fields, 'baseUrl'),
        username: optional(fields, 'username'),
        password: optionalCredential(fields, 'password'),
        bearerToken: optionalCredential(fields, 'bearerToken'),
      },
    };
  }
  if (kind === 'sftp') {
    return {
      kind,
      config: {
        host: required(fields, 'host'),
        port: optionalInteger(fields, 'port', 1),
        username: required(fields, 'username'),
        password: optionalCredential(fields, 'password'),
        privateKey: optionalCredential(fields, 'privateKey'),
        passphrase: optionalCredential(fields, 'passphrase'),
        hostKeySha256: required(fields, 'hostKeySha256'),
        rootPath: required(fields, 'rootPath'),
        connectTimeoutMs: optionalInteger(fields, 'connectTimeoutMs', 1),
        operationTimeoutMs: optionalInteger(fields, 'operationTimeoutMs', 1),
      },
    };
  }
  throw new RangeError('Choose a supported destination kind.');
}

export function defaultDestinationName(kind: DestinationKind) {
  return `${
    destinationKinds.find((option) => option.value === kind)!.label
  } backups`;
}

function destinationDefaults(fields: OperationValues) {
  return {
    name: required(fields, 'name'),
    enabled: fields.destinationEnabled === 'on',
    schedule: scheduleFromFields(fields),
    retention: retentionFromFields(fields),
  };
}

export function addDestinationFromFields(
  fields: OperationValues,
  selection?: B2Selection,
): BackupAddDestination {
  const defaults = destinationDefaults(fields);
  const id = optional(fields, 'id');
  return {
    ...(id && { id }),
    ...defaults,
    ...(defaults.enabled && defaults.schedule.enabled &&
      { verifyWriter: true }),
    target: targetFromFields(fields, selection),
  };
}

export function updateDestinationFromFields(
  fields: OperationValues,
  existing?: BackupDestination,
  selection?: B2Selection,
): BackupUpdateDestination {
  const defaults = destinationDefaults(fields);
  const replace = fields.includeTarget === 'on';
  const activate = defaults.enabled && defaults.schedule.enabled &&
    !(existing?.enabled && existing.schedule.enabled);
  return {
    ...defaults,
    ...((replace || activate) && { verifyWriter: true }),
    ...(replace && { target: targetFromFields(fields, selection) }),
  };
}

export function notificationInputFromFields(
  fields: OperationValues,
): BackupNotificationsInput {
  const channels: BackupNotificationChannel[] = [];
  if (fields.adminChannel === 'on') {
    channels.push({ id: 'admin', kind: 'admin' });
  }
  if (fields.matrixChannel === 'on') {
    channels.push({
      id: 'matrix',
      kind: 'matrix',
      roomId: required(fields, 'matrixRoomId'),
    });
  }
  if (fields.webhookChannel === 'on') {
    channels.push({
      id: 'webhook',
      kind: 'webhook',
      url: required(fields, 'webhookUrl'),
      bearerToken: optionalCredential(fields, 'webhookToken'),
    });
  }
  if (fields.ntfyChannel === 'on') {
    channels.push({
      id: 'ntfy',
      kind: 'ntfy',
      url: required(fields, 'ntfyUrl'),
      topic: optional(fields, 'ntfyTopic'),
      bearerToken: optionalCredential(fields, 'ntfyToken'),
    });
  }
  const heartbeat: BackupHeartbeat | null = fields.heartbeatEnabled === 'on'
    ? {
      url: required(fields, 'heartbeatUrl'),
      bearerToken: optionalCredential(fields, 'heartbeatToken'),
    }
    : null;
  const staleAfterHours = Number(required(fields, 'staleAfterHours'));
  if (!Number.isFinite(staleAfterHours) || staleAfterHours <= 0) {
    throw new RangeError('staleAfterHours must be a positive number.');
  }
  const staleAfterMs = Math.round(staleAfterHours * 60 * 60 * 1000);
  if (!Number.isSafeInteger(staleAfterMs) || staleAfterMs < 1) {
    throw new RangeError('The stale-protection interval is invalid.');
  }
  return { channels, heartbeat, staleAfterMs };
}

export function notificationChannel<
  K extends RedactedBackupNotificationChannel['kind'],
>(
  status: BackupStatus | undefined,
  kind: K,
): Extract<RedactedBackupNotificationChannel, { kind: K }> | undefined {
  return status?.notifications.channels.find(
    (
      channel,
    ): channel is Extract<RedactedBackupNotificationChannel, { kind: K }> =>
      channel.kind === kind,
  );
}

type BrowserAnchor = {
  href: string;
  download: string;
  click(): void;
  remove(): void;
};
type BrowserDocument = {
  createElement(name: 'a'): BrowserAnchor;
  body: { append(anchor: BrowserAnchor): void };
};
type BrowserPrintWindow = {
  opener: unknown;
  document: { write(text: string): void; close(): void };
  print(): void;
};
const browser = globalThis as unknown as {
  document?: BrowserDocument;
  open?: (url: string, target: string) => BrowserPrintWindow | null;
};

export function takeSelectedFile(input: {
  readonly files: { item(index: number): File | null } | null;
  value: string;
}): File | undefined {
  const file = input.files?.item(0) ?? undefined;
  input.value = '';
  return file;
}

function browserDownload(name: string, text: string): void {
  const document = browser.document;
  if (!document) {
    throw new BackupClientValidationError('Browser downloads are unavailable.');
  }
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export type BackupKitView = {
  step:
    | 'generating'
    | 'download'
    | 'reopen'
    | 'confirming'
    | 'blocked'
    | 'error';
  rotate: boolean;
  challenge?: BackupKitChallenge;
  error?: string;
};
export type BackupDialog =
  | { kind: 'remove' | 'erase'; destinationId: string }
  | { kind: 'drill'; destinationId: string; pointId: string };
export type BackupsState = {
  status?: BackupStatus;
  health?: BackupHealth | null;
  statusError?: string;
  loading?: boolean;
  error?: string;
  busy: readonly string[];
  notice?: string;
  kit?: BackupKitView;
  editor?: { destinationId: string | null };
  dialog?: BackupDialog;
  drillError?: string;
  timelineId?: string;
  points: BackupCatalogPoint[];
  retentionPreview?: BackupRetentionPreview;
  timelineLoading?: boolean;
  timelineError?: string;
  compareIds: readonly string[];
  comparison?: BackupPointComparison;
};

export const initialBackupsState: BackupsState = {
  busy: [],
  points: [],
  compareIds: [],
};

type PendingKit = { challenge: BackupKitChallenge; kitText?: string };
type BackupsViewOptions = {
  origin: string;
  schedule?: (refresh: () => Promise<void>, delay: number) => () => void;
  download?: (name: string, text: string) => void | Promise<void>;
  print?: (text: string) => void;
};

export function createBackupsView(
  api: AdminApi,
  publish: (state: BackupsState) => void,
  explain: (error: unknown) => string,
  options: BackupsViewOptions,
) {
  const client = createBackupsClient(api);
  const findB2Buckets: DiscoverB2 = (credentials, signal) =>
    discoverB2(
      api,
      { mode: 'backup', trusted: trustedBackupOrigin(options.origin) },
      credentials,
      AbortSignal.any([signal, lifetime.signal]),
    );
  const download = options.download ?? browserDownload;
  let state: BackupsState = initialBackupsState;
  let page: 'backups' | 'overview' | undefined;
  let reads: AbortController | undefined;
  let cancelRefresh: (() => void) | undefined;
  let refreshing = false;
  let invalidated = false;
  let lifetime = new AbortController();
  let pointsScope: AbortController | undefined;
  let pendingKit: PendingKit | undefined;
  let comparisonScope: AbortController | undefined;

  function update(patch: Partial<BackupsState>) {
    state = { ...state, ...patch };
    if (!lifetime.signal.aborted) publish(state);
  }

  function setBusy(key: string, busy: boolean) {
    update({
      busy: busy
        ? [...new Set([...state.busy, key])]
        : state.busy.filter((candidate) => candidate !== key),
    });
  }

  function switchTimeline(
    timelineId: string | undefined,
    patch: Partial<BackupsState> = {},
  ) {
    comparisonScope?.abort();
    pointsScope?.abort();
    update({
      ...patch,
      timelineId,
      points: [],
      retentionPreview: undefined,
      timelineLoading: !!timelineId,
      timelineError: undefined,
      compareIds: [],
      comparison: undefined,
    });
    return timelineId ? loadPoints(timelineId) : Promise.resolve();
  }

  async function loadPoints(destinationId: string, background = false) {
    pointsScope?.abort();
    const scope = new AbortController();
    pointsScope = scope;
    if (!background && !state.timelineLoading) {
      update({ timelineLoading: true });
    }
    try {
      const response = await client.points(destinationId, scope.signal);
      if (scope.signal.aborted || state.timelineId !== destinationId) return;
      update({
        points: response.points,
        retentionPreview: response.retentionPreview,
        timelineLoading: false,
        timelineError: undefined,
      });
    } catch (error) {
      if (!scope.signal.aborted) {
        update({ timelineLoading: false, timelineError: explain(error) });
      }
    }
  }

  function scheduleRefresh() {
    const delay = backupRefreshDelay(state.health ? state.status : undefined);
    if (delay === undefined) return;
    const poll = () => readStatus(true);
    if (options.schedule) cancelRefresh = options.schedule(poll, delay);
    else {
      const timer = setTimeout(poll, delay);
      cancelRefresh = () => clearTimeout(timer);
    }
  }

  function refresh() {
    return readStatus(false);
  }

  async function readStatus(background: boolean): Promise<void> {
    if (!reads) return;
    const signal = reads.signal;
    if (refreshing) {
      invalidated = true;
      return;
    }
    refreshing = true;
    cancelRefresh?.();
    cancelRefresh = undefined;
    if (!background) {
      update({ loading: state.status === undefined, error: undefined });
    }
    try {
      const status = await client.status(signal);
      if (signal.aborted) return;
      const health = backupHealth(status);
      if (page === 'overview') {
        update({ status, health, loading: false, statusError: undefined });
        return;
      }
      const timelineId = status.destinations.some((destination) =>
          destination.id === state.timelineId
        )
        ? state.timelineId
        : status.destinations[0]?.id;
      const patch = { status, health, loading: false, statusError: undefined };
      if (timelineId !== state.timelineId) {
        await switchTimeline(timelineId, patch);
        return;
      }
      const reload = !background || state.timelineError !== undefined ||
        JSON.stringify(state.status?.catalog) !==
          JSON.stringify(status.catalog);
      update(patch);
      if (timelineId && reload) {
        await loadPoints(timelineId, background);
      }
    } catch (error) {
      if (!signal.aborted) {
        update({ loading: false, health: null, statusError: explain(error) });
      }
    } finally {
      if (!signal.aborted) {
        refreshing = false;
        if (invalidated) {
          invalidated = false;
          void refresh();
        } else scheduleRefresh();
      }
    }
  }

  async function perform<T>(
    key: string,
    operation: (signal: AbortSignal) => Promise<T>,
    notice?: (result: T) => string | undefined,
    signal = lifetime.signal,
  ): Promise<T | undefined> {
    const viewSignal = lifetime.signal;
    if (state.busy.includes(key) || signal.aborted) return undefined;
    setBusy(key, true);
    update({ error: undefined, notice: undefined });
    try {
      const result = await operation(signal);
      if (signal.aborted) return undefined;
      update({ notice: notice?.(result) });
      await refresh();
      if (signal.aborted) return undefined;
      return result;
    } catch (error) {
      if (!signal.aborted) update({ error: explain(error) });
      return undefined;
    } finally {
      if (!viewSignal.aborted) setBusy(key, false);
    }
  }

  function start(next: 'overview' | 'backups' = 'backups') {
    stop();
    page = next;
    reads = new AbortController();
    update({ health: undefined, statusError: undefined });
    return refresh();
  }

  function stop() {
    page = undefined;
    cancelRefresh?.();
    cancelRefresh = undefined;
    reads?.abort();
    reads = undefined;
    pointsScope?.abort();
    comparisonScope?.abort();
    refreshing = false;
    invalidated = false;
  }

  function offline() {
    stop();
    update({ health: null, loading: false, statusError: 'Offline' });
  }

  function clear() {
    stop();
    lifetime.abort();
    lifetime = new AbortController();
    pendingKit = undefined;
    state = initialBackupsState;
    publish(state);
  }

  function openEditor(destinationId: string | null = null) {
    update({ editor: { destinationId }, error: undefined, notice: undefined });
  }

  function closeEditor() {
    if (!state.busy.includes('destination-save')) update({ editor: undefined });
  }

  function saveDestination(fields: OperationValues, selection?: B2Selection) {
    const viewSignal = lifetime.signal;
    const destinationId = state.editor?.destinationId;
    if (destinationId === undefined) return Promise.resolve(undefined);
    const existing = state.status?.destinations.find((destination) =>
      destination.id === destinationId
    );
    return perform(
      'destination-save',
      async (signal) => {
        if (fields.kind === 'b2' && !trustedBackupOrigin(options.origin)) {
          throw new RangeError(
            'B2 credentials require HTTPS or loopback HTTP.',
          );
        }
        if (destinationId === null) {
          return await client.addDestination(
            addDestinationFromFields(fields, selection),
            signal,
          );
        }
        if (!existing) {
          throw new RangeError('This destination no longer exists.');
        }
        return await client.updateDestination(
          destinationId,
          updateDestinationFromFields(fields, existing, selection),
          signal,
        );
      },
      () =>
        destinationId === null ? 'Destination added.' : 'Destination saved.',
    )
      .then((result) => {
        if (viewSignal.aborted) return undefined;
        if (result) update({ editor: undefined });
        return result;
      });
  }

  function runDestination(destination: BackupDestination) {
    return perform(`run:${destination.id}`, async (signal) => {
      return await client.run(destination.id, {}, signal);
    }, (result) => `Backup ${result.job.phase}.`);
  }

  function retryDestination(destination: BackupDestination) {
    return perform(`run:${destination.id}`, async (signal) => {
      if (destination.paused) {
        await client.resume(destination.id, signal);
      }
      return await client.run(destination.id, {}, signal);
    }, (result) => `Backup ${result.job.phase}.`);
  }

  function togglePause(destination: BackupDestination) {
    return perform(
      `pause:${destination.id}`,
      async (signal) => {
        return destination.paused
          ? await client.resume(destination.id, signal)
          : await client.pause(destination.id, signal);
      },
      () => destination.paused ? 'Destination resumed.' : 'Destination paused.',
    );
  }

  function cancelDestination(destinationId: string) {
    return perform(
      `cancel:${destinationId}`,
      async (signal) => {
        return await client.cancel(destinationId, signal);
      },
      (result) =>
        result.cancelled ? 'Backup run cancelled.' : 'No active run to cancel.',
    );
  }

  function testDestination(
    destinationId: string,
    mode: 'read_only' | 'writer',
  ) {
    return perform(
      `test:${destinationId}:${mode}`,
      async (signal) => {
        return mode === 'read_only'
          ? await client.testReadOnly(destinationId, signal)
          : await client.testWriter(destinationId, signal);
      },
      ({ report }) =>
        report.ok
          ? `${report.mode === 'writer' ? 'Writer' : 'Read-only'} test passed.`
          : `Destination test failed: ${
            report.detail ?? 'check the capability report'
          }`,
    );
  }

  function scrubDestination(destinationId: string) {
    return perform(
      `scrub:${destinationId}`,
      async (signal) => {
        return await client.scrub(destinationId, undefined, signal);
      },
      ({ scrub }) =>
        scrub.ok
          ? `Storage checked ${scrub.checkedObjects} objects (${
            formatBytes(scrub.checkedBytes)
          }).`
          : `Storage check failed: ${
            scrub.failures[0]?.reason ?? 'unknown failure'
          }`,
    );
  }

  function selectTimeline(destinationId: string) {
    if (destinationId === state.timelineId) return Promise.resolve();
    return switchTimeline(destinationId);
  }

  function toggleCompare(pointId: string) {
    comparisonScope?.abort();
    const compareIds = state.compareIds.includes(pointId)
      ? state.compareIds.filter((candidate) => candidate !== pointId)
      : [...state.compareIds.slice(-1), pointId];
    update({ compareIds, comparison: undefined });
  }

  function compareSelected() {
    const ids = state.compareIds;
    const destinationId = state.timelineId;
    if (ids.length !== 2 || !destinationId) return Promise.resolve(undefined);
    const selected = state.points.filter((point) => ids.includes(point.pointId))
      .sort((left, right) =>
        Date.parse(left.cutAt) - Date.parse(right.cutAt) ||
        left.sequence - right.sequence
      );
    if (selected.length !== 2) return Promise.resolve(undefined);
    const olderPointId = selected[0].pointId;
    const newerPointId = selected[1].pointId;
    const key = `compare:${destinationId}`;
    if (state.busy.includes(key)) return Promise.resolve(undefined);
    comparisonScope = new AbortController();
    return perform(
      key,
      async (signal) => {
        const response = await client.compare(
          destinationId,
          olderPointId,
          newerPointId,
          signal,
        );
        if (signal.aborted) return undefined;
        update({ comparison: response.comparison });
        return response.comparison;
      },
      undefined,
      comparisonScope.signal,
    );
  }

  function setPointPinned(point: BackupCatalogPoint) {
    return perform(`pin:${point.pointId}`, async (signal) => {
      return await client.setPinned(
        point.destinationId,
        point.pointId,
        !point.pinned,
        signal,
      );
    }, () => point.pinned ? 'Point unpinned.' : 'Point pinned.');
  }

  function openDialog(dialog: BackupDialog) {
    update({
      dialog,
      drillError: undefined,
      error: undefined,
      notice: undefined,
    });
  }

  function closeDialog() {
    if (![...state.busy].some((key) => key.startsWith('dialog:'))) {
      update({ dialog: undefined, drillError: undefined });
    }
  }

  function removeDestination(destinationId: string) {
    const viewSignal = lifetime.signal;
    return perform('dialog:remove', async (signal) => {
      return await client.removeDestination(destinationId, signal);
    }, () => 'Connection removed. Repository backups were kept.').then(
      (result) => {
        if (viewSignal.aborted) return undefined;
        if (result !== undefined || state.error === undefined) {
          update({ dialog: undefined });
        }
        return result;
      },
    );
  }

  function eraseDestination(destinationId: string, confirmId: string) {
    const viewSignal = lifetime.signal;
    return perform(
      'dialog:erase',
      async (signal) => {
        if (confirmId !== destinationId) {
          throw new RangeError(
            `Type ${destinationId} exactly to erase this repository.`,
          );
        }
        return await client.erase(destinationId, confirmId, signal);
      },
      () => 'Repository erased. The destination connection remains configured.',
    )
      .then((result) => {
        if (viewSignal.aborted) return undefined;
        if (result !== undefined || state.error === undefined) {
          update({ dialog: undefined });
        }
        return result;
      });
  }

  function drillDestination(
    destinationId: string,
    pointId: string,
    file: File | undefined,
  ) {
    const viewSignal = lifetime.signal;
    return perform(
      'dialog:drill',
      async (signal) => {
        update({ drillError: undefined });
        if (!trustedBackupOrigin(options.origin)) {
          throw new RangeError(insecureBackupOriginMessage);
        }
        const { text: kitText } = await readRecoveryKitFile(file);
        const result = await client.drill(
          destinationId,
          pointId,
          kitText,
          signal,
        );
        if (!signal.aborted && !result.drill.ok) {
          update({
            drillError: `Practice restore failed: ${
              result.drill.failures[0]?.reason ?? 'unknown failure'
            }`,
          });
        }
        return result;
      },
      ({ drill }) =>
        drill.ok
          ? `Practice restore verified ${drill.verifiedObjects} objects (${
            formatBytes(drill.verifiedPlaintextBytes)
          }).`
          : undefined,
    )
      .then((result) => {
        if (viewSignal.aborted) return undefined;
        if (result?.drill.ok) update({ dialog: undefined });
        return result;
      });
  }

  function setIncludeManagedHttpsKeys(enabled: boolean) {
    return perform(
      'backup-options',
      async (signal) => {
        return await client.setIncludeManagedHttpsKeys(enabled, signal);
      },
      () =>
        enabled
          ? 'Managed HTTPS certificates and ACME keys will be included in new backups.'
          : 'Managed HTTPS certificates and ACME keys will be excluded from new backups.',
    );
  }

  function saveNotifications(fields: OperationValues) {
    return perform('notifications-save', async (signal) => {
      return await client.updateNotifications(
        notificationInputFromFields(fields),
        signal,
      );
    }, () => 'Notification settings saved.');
  }

  function sendTestNotification(destinationId: string) {
    return perform('notifications-test', async (signal) => {
      return await client.testNotification(destinationId, signal);
    }, ({ deliveries }) => {
      const succeeded = deliveries.filter((delivery) => delivery.ok).length;
      return `Test notification: ${succeeded}/${deliveries.length} deliveries succeeded.`;
    });
  }

  async function downloadPendingKit(): Promise<void> {
    const signal = lifetime.signal;
    const pending = pendingKit;
    if (!pending?.kitText) return;
    try {
      await download(recoveryKitFilename, pending.kitText);
      if (signal.aborted) return;
      pendingKit = { challenge: pending.challenge };
      update({
        kit: {
          step: 'reopen',
          rotate: state.kit?.rotate ?? false,
          challenge: pending.challenge,
        },
      });
    } catch (error) {
      if (signal.aborted) return;
      update({
        kit: {
          step: 'download',
          rotate: state.kit?.rotate ?? false,
          challenge: pending.challenge,
          error: explain(error),
        },
      });
    }
  }

  function beginKit() {
    const viewSignal = lifetime.signal;
    if (!trustedBackupOrigin(options.origin)) {
      update({
        kit: {
          step: 'blocked',
          rotate: !!state.status?.anchor,
          error: insecureBackupOriginMessage,
        },
      });
      return Promise.resolve(undefined);
    }
    const rotate = !!state.status?.anchor;
    update({ kit: { step: 'generating', rotate }, error: undefined });
    return perform('kit', async (signal) => {
      const identity = await backupValidation(() => generateX25519Identity());
      const recipient = await backupValidation(() =>
        identityToRecipient(identity)
      );
      const challenge = rotate
        ? await client.rotate(recipient, signal)
        : await client.challenge(recipient, signal);
      signal.throwIfAborted();
      if (challenge.encryptedChallenge.recipient !== recipient) {
        throw new BackupClientValidationError(
          'The server returned a challenge for another recipient.',
        );
      }
      const kit: BackupRecoveryKit = { ...challenge.checklist, identity };
      if (!kitMatchesChecklist(kit, challenge.checklist)) {
        throw new BackupClientValidationError(
          'The server returned inconsistent recovery metadata.',
        );
      }
      pendingKit = { challenge, kitText: formatRecoveryKit(kit) };
      update({ kit: { step: 'download', rotate, challenge } });
      await downloadPendingKit();
      signal.throwIfAborted();
      return challenge;
    }).then((result) => {
      if (viewSignal.aborted) return undefined;
      if (
        result === undefined && state.error && state.kit?.step === 'generating'
      ) {
        update({
          kit: { step: 'error', rotate, error: state.error },
        });
      }
      return result;
    });
  }

  function closeKit() {
    if (!state.busy.includes('kit') && !state.busy.includes('kit-confirm')) {
      pendingKit = undefined;
      update({ kit: undefined });
    }
  }

  function confirmKit(file: File | undefined) {
    const viewSignal = lifetime.signal;
    const pending = pendingKit;
    if (!pending) return Promise.resolve(undefined);
    update({
      kit: {
        step: 'confirming',
        rotate: state.kit?.rotate ?? false,
        challenge: pending.challenge,
      },
    });
    return perform(
      'kit-confirm',
      async (signal) => {
        const { kit } = await readRecoveryKitFile(file);
        if (!kitMatchesChecklist(kit, pending.challenge.checklist)) {
          throw new BackupClientValidationError(
            'This file is not the recovery kit for the pending challenge.',
          );
        }
        const response = await decryptKitChallenge(
          pending.challenge.encryptedChallenge,
          kit.identity,
        );
        assertNoRecoveryIdentity(response);
        return await client.confirmKit(
          pending.challenge.challengeId,
          response,
          signal,
        );
      },
      () => 'Recovery kit confirmed. Automated backups are ready to configure.',
    )
      .then((result) => {
        if (viewSignal.aborted) return undefined;
        if (result) {
          pendingKit = undefined;
          update({ kit: undefined });
        } else if (state.error) {
          update({
            kit: {
              step: 'reopen',
              rotate: state.kit?.rotate ?? false,
              challenge: pending.challenge,
              error: state.error,
            },
          });
        }
        return result;
      });
  }

  function printChecklist() {
    const checklist = state.kit?.challenge?.checklist ??
      (state.status?.anchor
        ? checklistFromAnchor(state.status.anchor)
        : undefined);
    if (!checklist) return;
    const text = formatRecoveryChecklist(checklist);
    if (options.print) {
      options.print(text);
      return;
    }
    const printWindow = browser.open?.('', '_blank');
    if (!printWindow) {
      throw new TypeError('Allow pop-ups to print the checklist.');
    }
    printWindow.opener = null;
    printWindow.document.write(
      `<pre style="white-space:pre-wrap;font:14px monospace">${
        text.replace(/&/g, '&amp;').replace(/</g, '&lt;')
      }</pre>`,
    );
    printWindow.document.close();
    printWindow.print();
  }

  return {
    get state() {
      return state;
    },
    start,
    stop,
    offline,
    clear,
    refresh,
    openEditor,
    closeEditor,
    findB2Buckets,
    saveDestination,
    runDestination,
    retryDestination,
    togglePause,
    cancelDestination,
    testDestination,
    scrubDestination,
    selectTimeline,
    toggleCompare,
    compareSelected,
    setPointPinned,
    openDialog,
    closeDialog,
    removeDestination,
    eraseDestination,
    drillDestination,
    setIncludeManagedHttpsKeys,
    saveNotifications,
    sendTestNotification,
    beginKit,
    closeKit,
    downloadPendingKit,
    confirmKit,
    printChecklist,
  };
}
