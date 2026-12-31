import { Buffer } from 'node:buffer';
import { dirname, join } from '@std/path';
import {
  AuthenticatedObjectIndex,
  generateIndexKey,
  type ObjectIndexEntry,
} from '#engine/backup/automated/index-store.ts';
import type {
  BackupRole,
  RecoveryChecklist,
} from '#engine/backup/automated/kit.ts';
import {
  type HeartbeatConfig,
  type NotificationChannel,
} from '#engine/backup/automated/notifications.ts';
import {
  assertDisjointBackupRoot,
  type BackupDestinationAdapter,
  LocalBackupAdapter,
} from '#engine/backup/automated/repository.ts';
import type { RetentionPolicy } from '#engine/backup/automated/retention-policy.ts';
import { validateRetentionPolicy } from '#engine/backup/automated/retention-policy.ts';
import {
  type DestinationSchedule,
  nextScheduledRun,
  validateSchedule,
} from '#engine/backup/automated/schedule.ts';
import {
  type S3AdapterConfig,
  S3BackupAdapter,
} from '#engine/backup/automated/s3-adapter.ts';
import {
  type SftpAdapterConfig,
  SftpBackupAdapter,
} from '#engine/backup/automated/sftp-adapter.ts';
import {
  type WebDavAdapterConfig,
  WebDavBackupAdapter,
} from '#engine/backup/automated/webdav-adapter.ts';

export type RetiredRecoveryEpoch = {
  epoch: number;
  recipient: string;
  recipientFingerprint: string;
  writerKeyId: string;
  writerPublicKeyB64: string;
  retiredAt: string;
};

export type RecoveryKitAnchor = {
  installationId: string;
  role: BackupRole;
  recipient: string;
  recipientFingerprint: string;
  writerKeyId: string;
  writerPublicKeyB64: string;
  writerPrivateKeyPkcs8B64: string;
  epoch: number;
  createdAt: string;
  challengeVerifiedAt: string | null;
  status:
    | 'unconfigured'
    | 'pending_challenge'
    | 'active'
    | 'not_protected_after_restore';
  retiredEpochs: readonly RetiredRecoveryEpoch[];
};

export type S3DestinationConfig = Omit<S3AdapterConfig, 'fetch'>;
export type WebDavDestinationConfig = Omit<WebDavAdapterConfig, 'fetch'>;

export type DestinationTarget =
  | {
    kind: 'local' | 'smb' | 'nfs';
    root: string;
    expectedDev: number | null;
    mountLabel?: string;
    sameMachineWarning: boolean;
  }
  | { kind: 's3'; config: S3DestinationConfig }
  | { kind: 'webdav'; config: WebDavDestinationConfig }
  | { kind: 'sftp'; config: SftpAdapterConfig };

export type BackupPublicationReceipt = {
  pointId: string;
  sequence: number;
  cutAt: string;
  publishedAt: string;
  manifestObjectId: string;
  inventoryRootId: string;
  bytesSent: number;
  uploadedObjects: number;
  reusedObjects: number;
};

export type DestinationRuntimeState = {
  nextDueAt: string | null;
  consecutiveFailures: number;
  backoffUntil: string | null;
  lastAttemptAt: string | null;
  lastProtectedCutAt: string | null;
  lastProtectedPointId: string | null;
  lastScrubAt: string | null;
  lastScrubOk: boolean | null;
  lastDrillAt: string | null;
  lastDrillOk: boolean | null;
  lastError: string | null;
  lastErrorRetryable: boolean | null;
  lastRemedy: string | null;
  lastReceipt: BackupPublicationReceipt | null;
  sequence: number;
  manualRequested: boolean;
  space: {
    uniqueBytes: number;
    sharedBytes: number;
    totalBytes: number;
    reclaimableBytes: number;
    budgetBytes: number | null;
  };
};

export type DestinationRecord = {
  id: string;
  name: string;
  enabled: boolean;
  paused: boolean;
  createdAt: string;
  target: DestinationTarget;
  schedule: DestinationSchedule;
  retention: RetentionPolicy;
  runtime: DestinationRuntimeState;
};

export type CatalogPoint = {
  pointId: string;
  destinationId: string;
  sequence: number;
  cutAt: string;
  publishedAt: string;
  epoch: number;
  kind: 'automatic' | 'manual' | 'maintenance';
  label?: string;
  maintenanceLinkId?: string;
  counts: { rooms: number; accounts: number; media: number };
  configCategories: string[];
  uniqueBytes: number;
  sharedBytes: number;
  totalBytes: number;
  pinned: boolean;
  storageCheckedAt: string | null;
  restoreTestedAt: string | null;
};

export type AutomatedBackupState = {
  format: 1;
  includeManagedHttpsKeys: boolean;
  indexKeyB64: string;
  anchor: RecoveryKitAnchor | null;
  destinations: DestinationRecord[];
  catalog: CatalogPoint[];
  notifications: {
    channels: NotificationChannel[];
    heartbeat: HeartbeatConfig | null;
    staleAfterMs: number;
  };
};

export type RedactedRecoveryKitAnchor = Omit<
  RecoveryKitAnchor,
  'writerPrivateKeyPkcs8B64'
>;

export type RedactedDestinationTarget =
  | Extract<DestinationTarget, { kind: 'local' | 'smb' | 'nfs' }>
  | {
    kind: 's3';
    config: Omit<
      S3DestinationConfig,
      'secretAccessKey' | 'sessionToken'
    >;
  }
  | {
    kind: 'webdav';
    config: Omit<WebDavDestinationConfig, 'password' | 'bearerToken'>;
  }
  | {
    kind: 'sftp';
    config: Omit<
      SftpAdapterConfig,
      'password' | 'privateKey' | 'passphrase'
    >;
  };

export type RedactedDestinationRecord = Omit<DestinationRecord, 'target'> & {
  target: RedactedDestinationTarget;
  lastProtectedCutAge: string | null;
  warning: 'Only on this machine' | null;
};

export type RedactedAutomatedBackupState =
  & Omit<
    AutomatedBackupState,
    'indexKeyB64' | 'anchor' | 'destinations' | 'notifications'
  >
  & {
    anchor: RedactedRecoveryKitAnchor | null;
    destinations: RedactedDestinationRecord[];
    notifications: {
      channels: NotificationChannel[];
      heartbeat: Omit<HeartbeatConfig, 'bearerToken'> | null;
      staleAfterMs: number;
    };
  };

const defaultStaleAfterMs = 24 * 60 * 60 * 1000;
const destinationIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ageIdentityPattern = /AGE-SECRET-KEY-[A-Za-z0-9]+/;

function clone<T>(value: T): T {
  return structuredClone(value);
}

function validIso(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

export function validateDestinationId(id: string): void {
  if (!destinationIdPattern.test(id)) {
    throw new Error('invalid automated backup destination identifier');
  }
}

export function assertPublicRecoveryRecipient(recipient: string): void {
  if (
    typeof recipient !== 'string' || !recipient.startsWith('age1') ||
    ageIdentityPattern.test(recipient) || recipient.includes('SECRET')
  ) {
    throw new Error(
      'a public age recipient is required, not a private identity',
    );
  }
}

function assertNoRecoveryIdentity(value: unknown): void {
  if (typeof value === 'string') {
    if (ageIdentityPattern.test(value)) {
      throw new Error('recovery kit private identities must not be persisted');
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) assertNoRecoveryIdentity(entry);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'identity') {
        throw new Error(
          'recovery kit private identities must not be persisted',
        );
      }
      assertNoRecoveryIdentity(entry);
    }
  }
}

function decodeIndexKey(encoded: string): Uint8Array {
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== 32 || bytes.toString('base64') !== encoded) {
    throw new Error('automated backup state has an invalid index key');
  }
  const result = new Uint8Array(32);
  result.set(bytes);
  return result;
}

function validateAnchor(anchor: RecoveryKitAnchor): void {
  assertPublicRecoveryRecipient(anchor.recipient);
  if (
    !validIso(anchor.createdAt) ||
    (anchor.challengeVerifiedAt !== null &&
      !validIso(anchor.challengeVerifiedAt)) ||
    !Number.isSafeInteger(anchor.epoch) || anchor.epoch < 1 ||
    typeof anchor.writerPrivateKeyPkcs8B64 !== 'string' ||
    anchor.writerPrivateKeyPkcs8B64.length === 0
  ) {
    throw new Error('automated backup state has an invalid recovery anchor');
  }
  for (const retired of anchor.retiredEpochs) {
    assertPublicRecoveryRecipient(retired.recipient);
    if (!validIso(retired.retiredAt) || retired.epoch >= anchor.epoch) {
      throw new Error('automated backup state has an invalid retired epoch');
    }
  }
}

function validateTarget(target: DestinationTarget): void {
  if ('root' in target) {
    if (typeof target.root !== 'string' || target.root.length === 0) {
      throw new Error('backup destination root is required');
    }
    return;
  }
  if ('fetch' in target.config) {
    throw new Error('runtime fetch functions must not be persisted');
  }
}

export function validateAutomatedBackupState(
  state: AutomatedBackupState,
): void {
  if (state.format !== 1) {
    throw new Error('unsupported automated backup state format');
  }
  if (typeof state.includeManagedHttpsKeys !== 'boolean') {
    throw new Error(
      'automated backup state includeManagedHttpsKeys must be a boolean',
    );
  }
  assertNoRecoveryIdentity(state);
  decodeIndexKey(state.indexKeyB64);
  if (state.anchor !== null) validateAnchor(state.anchor);
  const destinationIds = new Set<string>();
  for (const destination of state.destinations) {
    validateDestinationId(destination.id);
    if (destinationIds.has(destination.id)) {
      throw new Error('duplicate automated backup destination identifier');
    }
    destinationIds.add(destination.id);
    validateTarget(destination.target);
    validateSchedule(destination.schedule);
    validateRetentionPolicy(destination.retention);
  }
  for (const point of state.catalog) {
    if (!destinationIds.has(point.destinationId)) {
      // A removed destination deliberately leaves its local recovery catalog.
      continue;
    }
    if (!validIso(point.cutAt) || !validIso(point.publishedAt)) {
      throw new Error('automated backup catalog has an invalid timestamp');
    }
  }
  if (
    !Number.isFinite(state.notifications.staleAfterMs) ||
    state.notifications.staleAfterMs <= 0
  ) {
    throw new Error('staleAfterMs must be positive');
  }
}

export function emptyDestinationRuntime(
  nowMs: number,
): DestinationRuntimeState {
  return {
    nextDueAt: new Date(nowMs).toISOString(),
    consecutiveFailures: 0,
    backoffUntil: null,
    lastAttemptAt: null,
    lastProtectedCutAt: null,
    lastProtectedPointId: null,
    lastScrubAt: null,
    lastScrubOk: null,
    lastDrillAt: null,
    lastDrillOk: null,
    lastError: null,
    lastErrorRetryable: null,
    lastRemedy: null,
    lastReceipt: null,
    sequence: 0,
    manualRequested: false,
    space: {
      uniqueBytes: 0,
      sharedBytes: 0,
      totalBytes: 0,
      reclaimableBytes: 0,
      budgetBytes: null,
    },
  };
}

export function initialAutomatedBackupState(): AutomatedBackupState {
  return {
    format: 1,
    includeManagedHttpsKeys: false,
    indexKeyB64: Buffer.from(generateIndexKey()).toString('base64'),
    anchor: null,
    destinations: [],
    catalog: [],
    notifications: {
      channels: [],
      heartbeat: null,
      staleAfterMs: defaultStaleAfterMs,
    },
  };
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await Deno.open(path, { read: true });
  try {
    await directory.sync();
  } finally {
    directory.close();
  }
}

async function ensurePrivateDirectory(path: string): Promise<void> {
  await Deno.mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await Deno.lstat(path);
  if (stat.isSymlink || !stat.isDirectory) {
    throw new Error('automated backup state path must be a real directory');
  }
  await Deno.chmod(path, 0o700);
}

async function atomicWritePrivate(
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  const parent = dirname(path);
  await ensurePrivateDirectory(parent);
  const temporary = join(parent, '.' + crypto.randomUUID() + '.tmp');
  let file: Deno.FsFile | undefined;
  try {
    file = await Deno.open(temporary, {
      createNew: true,
      write: true,
      mode: 0o600,
    });
    let offset = 0;
    while (offset < bytes.length) {
      const written = await file.write(bytes.subarray(offset));
      if (written <= 0) throw new Error('short automated backup state write');
      offset += written;
    }
    await file.sync();
    file.close();
    file = undefined;
    await Deno.rename(temporary, path);
    await Deno.chmod(path, 0o600);
    await syncDirectory(parent);
  } catch (error) {
    file?.close();
    await Deno.remove(temporary).catch(() => {});
    throw error;
  }
}

function redactChannel(channel: NotificationChannel): NotificationChannel {
  if (!('bearerToken' in channel)) return clone(channel);
  const { bearerToken: _bearerToken, ...safe } = channel;
  return safe;
}

function redactTarget(target: DestinationTarget): RedactedDestinationTarget {
  if ('root' in target) return clone(target);
  if (target.kind === 's3') {
    const {
      secretAccessKey: _secretAccessKey,
      sessionToken: _sessionToken,
      ...config
    } = target.config;
    return { kind: 's3', config };
  }
  if (target.kind === 'webdav') {
    const {
      password: _password,
      bearerToken: _bearerToken,
      ...config
    } = target.config;
    return { kind: 'webdav', config };
  }
  const {
    password: _password,
    privateKey: _privateKey,
    passphrase: _passphrase,
    ...config
  } = target.config;
  return { kind: 'sftp', config };
}

function humanCutAge(cutAt: string | null, nowMs: number): string | null {
  if (cutAt === null) return null;
  const seconds = Math.max(0, Math.floor((nowMs - Date.parse(cutAt)) / 1000));
  if (seconds < 60) return `${seconds} second${seconds === 1 ? '' : 's'} ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

export function redactDestination(
  record: DestinationRecord,
  nowMs = Date.now(),
): RedactedDestinationRecord {
  return {
    ...clone(record),
    target: redactTarget(record.target),
    lastProtectedCutAge: humanCutAge(record.runtime.lastProtectedCutAt, nowMs),
    warning: 'root' in record.target && record.target.sameMachineWarning
      ? 'Only on this machine'
      : null,
  };
}

export function redactState(
  state: AutomatedBackupState,
  nowMs = Date.now(),
): RedactedAutomatedBackupState {
  const {
    writerPrivateKeyPkcs8B64: _writerPrivateKeyPkcs8B64,
    ...anchor
  } = state.anchor ?? { writerPrivateKeyPkcs8B64: undefined };
  const heartbeat = state.notifications.heartbeat === null ? null : (() => {
    const { bearerToken: _bearerToken, ...safe } = state.notifications
      .heartbeat!;
    return safe;
  })();
  return {
    format: 1,
    includeManagedHttpsKeys: state.includeManagedHttpsKeys,
    anchor: state.anchor === null
      ? null
      : clone(anchor) as RedactedRecoveryKitAnchor,
    destinations: state.destinations.map((destination) =>
      redactDestination(destination, nowMs)
    ),
    catalog: clone(state.catalog),
    notifications: {
      channels: state.notifications.channels.map(redactChannel),
      heartbeat,
      staleAfterMs: state.notifications.staleAfterMs,
    },
  };
}

export function compareCatalogPoints(
  older: CatalogPoint,
  newer: CatalogPoint,
): {
  cutAtDeltaMs: number;
  roomsDelta: number;
  accountsDelta: number;
  mediaDelta: number;
  addedConfigCategories: string[];
  removedConfigCategories: string[];
  uniqueBytesDelta: number;
  sharedBytesDelta: number;
  totalBytesDelta: number;
} {
  const olderCategories = new Set(older.configCategories);
  const newerCategories = new Set(newer.configCategories);
  return {
    cutAtDeltaMs: Date.parse(newer.cutAt) - Date.parse(older.cutAt),
    roomsDelta: newer.counts.rooms - older.counts.rooms,
    accountsDelta: newer.counts.accounts - older.counts.accounts,
    mediaDelta: newer.counts.media - older.counts.media,
    addedConfigCategories: [...newerCategories].filter((category) =>
      !olderCategories.has(category)
    ).sort(),
    removedConfigCategories: [...olderCategories].filter((category) =>
      !newerCategories.has(category)
    ).sort(),
    uniqueBytesDelta: newer.uniqueBytes - older.uniqueBytes,
    sharedBytesDelta: newer.sharedBytes - older.sharedBytes,
    totalBytesDelta: newer.totalBytes - older.totalBytes,
  };
}

export function createDestinationAdapter(
  destination: DestinationRecord | DestinationTarget,
  protectedRoots: readonly string[],
): BackupDestinationAdapter {
  const target = 'target' in destination ? destination.target : destination;
  const id = 'target' in destination ? destination.id : undefined;
  if ('root' in target) {
    const checkedRoot = assertDisjointBackupRoot(target.root, protectedRoots);
    return new LocalBackupAdapter(checkedRoot, target.expectedDev);
  }
  if (target.kind === 's3') {
    return new S3BackupAdapter({
      ...target.config,
      id: target.config.id ?? id,
    });
  }
  if (target.kind === 'webdav') {
    return new WebDavBackupAdapter({
      ...target.config,
      id: target.config.id ?? id,
    });
  }
  return new SftpBackupAdapter({
    ...target.config,
    id: target.config.id ?? id,
  });
}

export class BackupStateStore {
  readonly stateDir: string;
  readonly indexesDir: string;
  private current: AutomatedBackupState | undefined;
  private initialization: Promise<AutomatedBackupState> | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    this.indexesDir = join(stateDir, 'indexes');
  }

  static async open(stateDir: string): Promise<BackupStateStore> {
    const store = new BackupStateStore(stateDir);
    await store.init();
    return store;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  init(): Promise<AutomatedBackupState> {
    this.initialization ??= this.initialize();
    return this.initialization;
  }

  private async initialize(): Promise<AutomatedBackupState> {
    await ensurePrivateDirectory(this.stateDir);
    await ensurePrivateDirectory(this.indexesDir);
    const path = join(this.stateDir, 'state.json');
    try {
      const stat = await Deno.lstat(path);
      if (stat.isSymlink || !stat.isFile) {
        throw new Error('automated backup state.json must be a regular file');
      }
      const parsed = JSON.parse(await Deno.readTextFile(path)) as unknown;
      assertNoRecoveryIdentity(parsed);
      const state = parsed as AutomatedBackupState;
      if (state.includeManagedHttpsKeys === undefined) {
        state.includeManagedHttpsKeys = false;
      }
      validateAutomatedBackupState(state);
      await Deno.chmod(path, 0o600);
      this.current = state;
      return clone(state);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    const state = initialAutomatedBackupState();
    await atomicWritePrivate(
      path,
      new TextEncoder().encode(JSON.stringify(state, null, 2) + '\n'),
    );
    this.current = state;
    return clone(state);
  }

  get state(): AutomatedBackupState {
    if (this.current === undefined) {
      throw new Error('backup state store is not initialized');
    }
    return clone(this.current);
  }

  get indexKey(): Uint8Array {
    return decodeIndexKey(this.state.indexKeyB64);
  }

  async update<T>(
    mutator: (state: AutomatedBackupState) => T | Promise<T>,
    options?: { invalidateIndexFor?: string },
  ): Promise<T> {
    return await this.enqueue(async () => {
      await this.init();
      const next = clone(this.current!);
      const result = await mutator(next);
      validateAutomatedBackupState(next);
      // Only invalidate a reuse index after accepting the new configuration.
      // Keep both writes in this queue slot so another edit cannot intervene.
      if (options?.invalidateIndexFor !== undefined) {
        await this.removeIndexFile(options.invalidateIndexFor);
      }
      await atomicWritePrivate(
        join(this.stateDir, 'state.json'),
        new TextEncoder().encode(JSON.stringify(next, null, 2) + '\n'),
      );
      this.current = next;
      return result;
    });
  }

  private indexPath(destinationId: string): string {
    validateDestinationId(destinationId);
    return join(this.indexesDir, destinationId + '.json');
  }

  async readIndex(destinationId: string): Promise<ObjectIndexEntry[]> {
    await this.init();
    try {
      const path = this.indexPath(destinationId);
      const stat = await Deno.lstat(path);
      if (stat.isSymlink || !stat.isFile) {
        throw new Error('backup object index must be a regular file');
      }
      const value = JSON.parse(await Deno.readTextFile(path)) as unknown;
      if (!Array.isArray(value)) {
        throw new Error('backup object index must contain an array');
      }
      return value as ObjectIndexEntry[];
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return [];
      throw error;
    }
  }

  async loadIndex(destinationId: string): Promise<AuthenticatedObjectIndex> {
    const index = new AuthenticatedObjectIndex(this.indexKey);
    index.importEntries(await this.readIndex(destinationId));
    return index;
  }

  async writeIndex(
    destinationId: string,
    index: AuthenticatedObjectIndex | readonly ObjectIndexEntry[],
  ): Promise<void> {
    await this.init();
    const entries = index instanceof AuthenticatedObjectIndex
      ? index.exportEntries()
      : index;
    await this.enqueue(async () => {
      await atomicWritePrivate(
        this.indexPath(destinationId),
        new TextEncoder().encode(JSON.stringify(entries, null, 2) + '\n'),
      );
    });
  }

  private async removeIndexFile(destinationId: string): Promise<void> {
    try {
      await Deno.remove(this.indexPath(destinationId));
      await syncDirectory(this.indexesDir);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }

  async deleteIndex(destinationId: string): Promise<void> {
    await this.init();
    await this.enqueue(() => this.removeIndexFile(destinationId));
  }

  nextDueMs(destination: DestinationRecord, afterMs: number): number | null {
    return nextScheduledRun(destination.schedule, afterMs);
  }
}

export function recoveryChecklistFromAnchor(
  anchor: RecoveryKitAnchor,
): RecoveryChecklist {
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
