import { dirname, join } from '@std/path';
import {
  createKitChallenge,
  type EncryptedChallenge,
  generateRecoveryKit,
  generateWriterKeyPair,
  recipientFingerprint,
  type RecoveryChecklist,
  type RecoveryKit,
  signRetentionRecord,
  verifyCommitRecord,
  verifyKitChallenge,
} from '#engine/backup/automated/kit.ts';
import {
  type BackupAlertEvent,
  type BackupIncidentKind,
  BackupIncidentTracker,
  type BackupSeverity,
  dispatchBackupNotification,
  type HeartbeatConfig,
  type NotificationChannel,
  type NotificationDeliveryResult,
  pingBackupHeartbeat,
  sendTestBackupNotification,
} from '#engine/backup/automated/notifications.ts';
import {
  type BackupDestinationAdapter,
  BackupMountDeviceError,
  type CapabilityReport,
  type HoldRecord,
  LocalBackupAdapter,
  type ObjectReceipt,
  runExclusiveRepository,
  sweepUnreachableObjects,
} from '#engine/backup/automated/repository.ts';
import {
  planRetention,
  type PolicyPoint,
  previewRetentionExpiry,
  type RetentionPlan,
} from '#engine/backup/automated/retention-policy.ts';
import { s3WriterFailure } from '#engine/backup/automated/s3-adapter.ts';
import {
  type BackoffPolicy,
  coalesceMissedSlots,
  isRetryableBackupError,
  nextRetryDelayMs,
} from '#engine/backup/automated/schedule.ts';
import {
  assertPublicRecoveryRecipient,
  type AutomatedBackupState,
  BackupStateStore,
  type CatalogPoint,
  compareCatalogPoints,
  createDestinationAdapter,
  type DestinationRecord,
  type DestinationTarget,
  emptyDestinationRuntime,
  recoveryChecklistFromAnchor,
  redactState,
  validateDestinationId,
} from '#engine/backup/automated/state.ts';
import type { RetentionPolicy } from '#engine/backup/automated/retention-policy.ts';
import type { DestinationSchedule } from '#engine/backup/automated/schedule.ts';
import {
  drillBackupPoint,
  type DrillResult,
  publishEncryptedPoint,
  type PublishItem,
  scrubBackupPoint,
  type ScrubResult,
} from '#engine/backup/automated/verify.ts';

export type CaptureItem = PublishItem;

export type CaptureCutResult = {
  cutAt: string;
  items: CaptureItem[];
  counts: { rooms: number; accounts: number; media: number };
  configCategories: string[];
  onPublished?: () => Promise<void>;
  cleanup?: () => Promise<void>;
};

export type CaptureSource = (options: {
  signal: AbortSignal;
  destinationId: string;
  cutAt: string;
  includeManagedHttpsKeys: boolean;
  recipient?: string;
}) => Promise<CaptureCutResult>;

export type BackupJobStatus = {
  destinationId: string;
  runId: string;
  trigger: 'automatic' | 'manual' | 'maintenance';
  phase:
    | 'preparing'
    | 'reading_changes'
    | 'sending'
    | 'checking'
    | 'published'
    | 'interrupted'
    | 'failed';
  cutAt: string | null;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  bytesSent: number;
  uploadedObjects: number;
  reusedObjects: number;
  retries: number;
  lastError: string | null;
};

export type KitSetupInput = {
  installationId: string;
  role: 'home' | 'facade';
  /** Client-generated public age1... recipient so the server never sees a private identity. */
  recipient?: string;
};

export type KitSetupResult = {
  challengeId: string;
  challenge: EncryptedChallenge;
  checklist: RecoveryChecklist;
  /** Returned once so the caller can export it. Never retained by the runtime. */
  kit: RecoveryKit | null;
};

export type AddDestinationInput = {
  id?: string;
  name: string;
  target: DestinationTarget;
  schedule: DestinationSchedule;
  retention: RetentionPolicy;
  enabled?: boolean;
  verifyWriter?: true;
};

export type UpdateDestinationInput =
  & Partial<
    Pick<
      DestinationRecord,
      'name' | 'enabled' | 'target' | 'schedule' | 'retention'
    >
  >
  & { verifyWriter?: true };

export class WriterVerificationError extends Error {}

function destinationConfiguration(destination: DestinationRecord): string {
  const { id, createdAt, name, target, enabled, paused, schedule, retention } =
    destination;
  return JSON.stringify({
    id,
    createdAt,
    name,
    target,
    enabled,
    paused,
    schedule,
    retention,
  });
}

export const BACKUP_RUNTIME_SHUTTING_DOWN = 'Backup runtime is shutting down';
export const BACKUP_RUN_REQUEST_CANCELLED = 'Backup run request was cancelled';

export type RunDestinationOptions = {
  kind?: 'manual' | 'maintenance';
  label?: string;
  maintenanceLinkId?: string;
  signal?: AbortSignal;
};

export type NotificationSinks = {
  admin?: (event: BackupAlertEvent) => Promise<void> | void;
  matrix?: (
    roomId: string,
    text: string,
    event: BackupAlertEvent,
  ) => Promise<void> | void;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

export type AutomatedBackupRuntimeOptions = {
  store: BackupStateStore;
  capture: CaptureSource;
  protectedRoots?: readonly string[];
  now?: () => number;
  notificationSinks?: NotificationSinks;
  backoff?: BackoffPolicy;
  onDestinationRemoved?: (destinationId: string) => void;
};

type PendingChallenge = {
  expectedToken: string;
  epoch: number;
  recipient: string;
};

type RunRequest = Omit<RunDestinationOptions, 'kind'> & {
  kind: 'automatic' | 'manual' | 'maintenance';
  requestedAt: string;
  deferred?: {
    resolve: (status: BackupJobStatus) => void;
    reject: (error: unknown) => void;
  };
};

type ActiveRun = {
  runId: string;
  controller: AbortController;
  promise: Promise<void>;
};

type SpaceMeasurement = {
  inventories: Map<string, Map<string, number>>;
  metrics: Map<
    string,
    { uniqueBytes: number; sharedBytes: number; totalBytes: number }
  >;
  uniqueBytes: number;
  sharedBytes: number;
  totalBytes: number;
};

type ErrorAssessment = {
  kind: Parameters<typeof isRetryableBackupError>[0];
  retryable: boolean;
  remedy: string;
};

const defaultBackoff: BackoffPolicy = {
  baseMs: 30_000,
  maxMs: 60 * 60 * 1000,
  maxAttempts: 8,
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error
    ? reason
    : new Error('Backup run interrupted.');
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError(signal);
}

function throwIfRunRequestAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error(BACKUP_RUN_REQUEST_CANCELLED);
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof DOMException &&
    error.name === 'AbortError');
}

async function captureCleanupFailure(
  cleanup: (() => Promise<void>) | undefined,
): Promise<{ error: unknown } | null> {
  try {
    await cleanup?.();
    return null;
  } catch (error) {
    return { error };
  }
}

function pointChronological(left: CatalogPoint, right: CatalogPoint): number {
  const cutDifference = Date.parse(left.cutAt) - Date.parse(right.cutAt);
  if (cutDifference !== 0) return cutDifference;
  if (left.sequence !== right.sequence) return left.sequence - right.sequence;
  return left.pointId.localeCompare(right.pointId);
}

function validCapture(capture: CaptureCutResult): void {
  if (!Number.isFinite(Date.parse(capture.cutAt))) {
    throw new Error('capture source returned an invalid cut timestamp');
  }
  const paths = new Set<string>();
  for (const item of capture.items) {
    if (
      item.path.length === 0 || item.scope.length === 0 || paths.has(item.path)
    ) {
      throw new Error('capture source returned invalid or duplicate items');
    }
    paths.add(item.path);
  }
  for (const count of Object.values(capture.counts)) {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error('capture source returned invalid counts');
    }
  }
}

function eraseRoot(adapter: LocalBackupAdapter): string {
  return adapter.root;
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await Deno.open(path, { read: true });
  try {
    await directory.sync();
  } finally {
    directory.close();
  }
}

export class AutomatedBackupRuntime {
  readonly store: BackupStateStore;
  private readonly capture: CaptureSource;
  private readonly protectedRoots: readonly string[];
  private readonly now: () => number;
  private readonly notificationSinks: NotificationSinks;
  private readonly backoff: BackoffPolicy;
  private readonly onDestinationRemoved?: (destinationId: string) => void;
  private readonly incidents = new BackupIncidentTracker();
  private readonly challenges = new Map<string, PendingChallenge>();
  private readonly queues = new Map<string, RunRequest[]>();
  private readonly active = new Map<string, ActiveRun>();
  private readonly targetUpdates = new Map<string, Promise<void>>();
  private readonly pendingPins = new Map<string, Map<string, symbol>>();
  private readonly latestJobs = new Map<string, BackupJobStatus>();
  private readonly jobs = new Map<string, BackupJobStatus>();
  private readonly notifications = new Set<Promise<void>>();
  private readonly notificationResults: NotificationDeliveryResult[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private acceptingRuns = true;
  private roundRobinCursor = 0;
  private tickQueue: Promise<void> = Promise.resolve();

  constructor(options: AutomatedBackupRuntimeOptions) {
    this.store = options.store;
    this.capture = options.capture;
    this.protectedRoots = [
      ...new Set([
        ...(options.protectedRoots ?? []),
        options.store.stateDir,
      ]),
    ];
    this.now = options.now ?? Date.now;
    this.notificationSinks = options.notificationSinks ?? {};
    this.backoff = options.backoff ?? defaultBackoff;
    this.onDestinationRemoved = options.onDestinationRemoved;
  }

  static async open(
    options: AutomatedBackupRuntimeOptions,
  ): Promise<AutomatedBackupRuntime> {
    await options.store.init();
    return new AutomatedBackupRuntime(options);
  }

  get hasMatrixNotificationSink(): boolean {
    return this.notificationSinks.matrix !== undefined;
  }

  private iso(nowMs = this.now()): string {
    return new Date(nowMs).toISOString();
  }

  private adapter(destination: DestinationRecord): BackupDestinationAdapter {
    return createDestinationAdapter(destination, this.protectedRoots);
  }

  beginShutdown(): void {
    this.acceptingRuns = false;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private requireAcceptingRuns(): void {
    if (!this.acceptingRuns) throw new Error(BACKUP_RUNTIME_SHUTTING_DOWN);
  }

  private requireDestination(
    state: AutomatedBackupState,
    destinationId: string,
  ): DestinationRecord {
    const destination = state.destinations.find((candidate) =>
      candidate.id === destinationId
    );
    if (!destination) throw new Error('unknown backup destination');
    return destination;
  }

  private requireActiveAnchor(state: AutomatedBackupState) {
    const anchor = state.anchor;
    if (anchor === null || anchor.status !== 'active') {
      throw new Error(
        'backup recovery kit is not active; complete kit setup or rotation first',
      );
    }
    assertPublicRecoveryRecipient(anchor.recipient);
    return anchor;
  }

  async beginKitSetup(input: KitSetupInput): Promise<KitSetupResult> {
    await this.store.init();
    return await this.startKitSetup(input, false);
  }

  async rotateRecoveryKit(input: KitSetupInput): Promise<KitSetupResult> {
    await this.store.init();
    return await this.startKitSetup(input, true);
  }

  private async startKitSetup(
    input: KitSetupInput,
    rotate: boolean,
  ): Promise<KitSetupResult> {
    let transientKit: RecoveryKit | null = null;
    const prepared = await this.store.update(async (state) => {
      const existing = state.anchor;
      if (!rotate && existing?.status === 'active') {
        throw new Error(
          'backup recovery kit is already active; use rotateRecoveryKit() to rotate it',
        );
      }
      if (!rotate && existing?.status === 'pending_challenge') {
        assertPublicRecoveryRecipient(existing.recipient);
        return existing;
      }
      const writer = await generateWriterKeyPair();
      const createdAt = this.iso();
      let recipient: string;
      let fingerprint: string;
      if (input.recipient !== undefined) {
        assertPublicRecoveryRecipient(input.recipient);
        recipient = input.recipient;
        fingerprint = await recipientFingerprint(recipient);
      } else {
        const kit = await generateRecoveryKit({
          installationId: input.installationId,
          role: input.role,
          writerKeyId: writer.keyId,
          writerPublicKeyB64: writer.publicKeyB64,
          createdAt,
        });
        assertPublicRecoveryRecipient(kit.recipient);
        recipient = kit.recipient;
        fingerprint = kit.recipientFingerprint;
        transientKit = kit;
      }
      const retiredEpochs = rotate && existing !== null
        ? [...existing.retiredEpochs, {
          epoch: existing.epoch,
          recipient: existing.recipient,
          recipientFingerprint: existing.recipientFingerprint,
          writerKeyId: existing.writerKeyId,
          writerPublicKeyB64: existing.writerPublicKeyB64,
          retiredAt: createdAt,
        }]
        : existing?.retiredEpochs ?? [];
      state.anchor = {
        installationId: input.installationId,
        role: input.role,
        recipient,
        recipientFingerprint: fingerprint,
        writerKeyId: writer.keyId,
        writerPublicKeyB64: writer.publicKeyB64,
        writerPrivateKeyPkcs8B64: writer.privateKeyPkcs8B64,
        epoch: rotate && existing !== null ? existing.epoch + 1 : 1,
        createdAt,
        challengeVerifiedAt: null,
        status: 'pending_challenge',
        retiredEpochs,
      };
      return state.anchor;
    });
    const { expectedToken, challenge } = await createKitChallenge(
      prepared.recipient,
    );
    this.challenges.set(challenge.nonce, {
      expectedToken,
      epoch: prepared.epoch,
      recipient: prepared.recipient,
    });
    return {
      challengeId: challenge.nonce,
      challenge,
      checklist: recoveryChecklistFromAnchor(prepared),
      kit: transientKit,
    };
  }

  async confirmKitChallenge(
    challengeId: string,
    response: string,
  ): Promise<void> {
    const pending = this.challenges.get(challengeId);
    if (!pending) throw new Error('unknown or expired recovery kit challenge');
    const rotated = await this.store.update((state) => {
      const anchor = state.anchor;
      if (
        anchor === null || anchor.status !== 'pending_challenge' ||
        anchor.epoch !== pending.epoch ||
        anchor.recipient !== pending.recipient ||
        !verifyKitChallenge(pending.expectedToken, response)
      ) {
        throw new Error('recovery kit challenge response does not match');
      }
      anchor.status = 'active';
      anchor.challengeVerifiedAt = this.iso();
      return anchor.retiredEpochs.length > 0;
    });
    this.challenges.delete(challengeId);
    if (rotated) {
      for (const destination of this.store.state.destinations) {
        this.emitIncident(destination.id, 'key_rotated', 'warning', {
          fingerprint: `epoch-${this.store.state.anchor?.epoch}`,
          summary:
            'A new recovery kit epoch is pending a verified backup point.',
          remedy:
            'Keep the previous recovery kit until the new epoch passes a storage check.',
        });
      }
    }
  }

  async markNotProtectedAfterRestore(): Promise<void> {
    await this.store.update((state) => {
      if (state.anchor !== null) {
        state.anchor.status = 'not_protected_after_restore';
        state.anchor.challengeVerifiedAt = null;
      }
    });
    this.challenges.clear();
  }

  private async canonicalizeDestination(
    record: DestinationRecord,
  ): Promise<void> {
    // Constructing the adapter performs canonical protected-root and config checks.
    const adapter = this.adapter(record);
    if (adapter instanceof LocalBackupAdapter && 'root' in record.target) {
      record.target.root = adapter.root;
      if (record.target.kind === 'local') {
        let destinationStat: Deno.FileInfo;
        try {
          destinationStat = await Deno.stat(adapter.root);
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
          destinationStat = await Deno.stat(dirname(adapter.root));
        }
        const stateStat = await Deno.stat(this.store.stateDir);
        record.target.sameMachineWarning =
          destinationStat.dev === stateStat.dev;
      }
    }
  }

  // A probe must not hold the state queue, publish an untested destination,
  // or interrupt work on the previous target. Recheck its inputs on commit.
  private async verifyWriter(
    snapshot: AutomatedBackupState,
    candidate: DestinationRecord,
    previous?: DestinationRecord,
  ): Promise<(state: AutomatedBackupState) => void> {
    const anchor = this.requireActiveAnchor(snapshot);
    const configuration = previous && destinationConfiguration(previous);
    const failed =
      'Backup writer check failed. Check the storage location and list, read, write and delete permissions.';
    let report: CapabilityReport;
    try {
      await this.canonicalizeDestination(candidate);
      report = await this.adapter(candidate).testWriter();
    } catch {
      throw new WriterVerificationError(failed);
    }
    if (!report.ok) {
      throw new WriterVerificationError(
        candidate.target.kind === 's3'
          ? s3WriterFailure(report.checks)
          : failed,
      );
    }
    return (state) => {
      const current = this.requireActiveAnchor(state);
      if (
        anchor.epoch !== current.epoch ||
        anchor.writerKeyId !== current.writerKeyId ||
        anchor.recipientFingerprint !== current.recipientFingerprint ||
        (previous && configuration !== destinationConfiguration(
              this.requireDestination(state, candidate.id),
            ))
      ) {
        throw new WriterVerificationError(
          'Recovery kit or destination changed during verification. Refresh and try again.',
        );
      }
    };
  }

  private async maxVerifiedRetainedSequence(
    state: AutomatedBackupState,
    destinationId: string,
    adapter: BackupDestinationAdapter,
  ): Promise<number | null> {
    const retained = state.catalog.filter((point) =>
      point.destinationId === destinationId
    );
    if (retained.length === 0) return null;
    let maximumSequence = 0;
    for (const point of retained) {
      try {
        const commit = await adapter.readCommit(point.pointId);
        if (
          !await verifyCommitRecord(
            commit,
            this.writerPublicForPoint(state, point),
          )
        ) {
          throw new Error('writer signature verification failed');
        }
        if (
          commit.payload.repositoryId !== destinationId ||
          commit.payload.sequence !== point.sequence ||
          commit.payload.cutAt !== point.cutAt
        ) {
          throw new Error('commit metadata does not match the catalog point');
        }
        maximumSequence = Math.max(maximumSequence, point.sequence);
      } catch (error) {
        throw new Error(
          `cannot reattach backup destination ${destinationId}: retained catalog point ${point.pointId} is missing, unreadable, or failed repository ownership verification: ${
            errorMessage(error)
          }`,
        );
      }
    }
    return maximumSequence;
  }

  async addDestination(input: AddDestinationInput): Promise<DestinationRecord> {
    await this.store.init();
    const id = input.id ?? crypto.randomUUID();
    validateDestinationId(id);
    const record: DestinationRecord = {
      id,
      name: input.name,
      enabled: input.enabled ?? true,
      paused: false,
      createdAt: this.iso(),
      target: structuredClone(input.target),
      schedule: structuredClone(input.schedule),
      retention: structuredClone(input.retention),
      runtime: emptyDestinationRuntime(this.now()),
    };
    record.runtime.space.budgetBytes = record.retention.budgetBytes ?? null;
    const initial = this.store.state;
    if (initial.destinations.some((destination) => destination.id === id)) {
      throw new Error('backup destination already exists');
    }
    const recheck = input.verifyWriter
      ? await this.verifyWriter(initial, record)
      : undefined;
    if (!recheck) await this.canonicalizeDestination(record);
    const adapter = this.adapter(record);
    // Run remote/storage reattachment verification outside BackupStateStore.update()
    // so a slow or stalled destination never blocks state updates for sibling destinations.
    const anchorSignature = (state: AutomatedBackupState): string =>
      state.anchor === null ? 'none' : JSON.stringify({
        epoch: state.anchor.epoch,
        status: state.anchor.status,
        writerKeyId: state.anchor.writerKeyId,
        writerPublicKeyB64: state.anchor.writerPublicKeyB64,
        retired: state.anchor.retiredEpochs.map((epoch) => ({
          epoch: epoch.epoch,
          writerKeyId: epoch.writerKeyId,
          writerPublicKeyB64: epoch.writerPublicKeyB64,
        })),
      });
    const retainedSignature = (state: AutomatedBackupState): string[] =>
      state.catalog
        .filter((point) => point.destinationId === id)
        .map((point) => `${point.pointId}:${point.sequence}:${point.cutAt}`)
        .sort();
    for (let attempt = 0; attempt < 3; attempt++) {
      const snapshot = this.store.state;
      if (snapshot.destinations.some((destination) => destination.id === id)) {
        throw new Error('backup destination already exists');
      }
      const anchorBefore = anchorSignature(snapshot);
      const retainedBefore = retainedSignature(snapshot);
      const retainedSequence = await this.maxVerifiedRetainedSequence(
        snapshot,
        id,
        adapter,
      );
      const committed = await this.store.update((state) => {
        recheck?.(state);
        if (state.destinations.some((destination) => destination.id === id)) {
          throw new Error('backup destination already exists');
        }
        const anchorNow = anchorSignature(state);
        const retainedNow = retainedSignature(state);
        const changed = anchorNow !== anchorBefore ||
          retainedNow.length !== retainedBefore.length ||
          retainedNow.some((entry, index) => entry !== retainedBefore[index]);
        if (changed) return false;
        if (retainedSequence !== null) {
          record.runtime.sequence = Math.max(
            record.runtime.sequence,
            retainedSequence,
          );
        }
        state.destinations.push(record);
        return true;
      });
      if (committed) return structuredClone(record);
    }
    throw new Error(
      `cannot reattach backup destination ${id}: recovery anchor or retained catalog changed repeatedly during verification`,
    );
  }

  async updateDestination(
    destinationId: string,
    input: UpdateDestinationInput,
  ): Promise<DestinationRecord> {
    const targetChanged = input.target !== undefined;
    let replacement: DestinationRecord | undefined;
    let recheck: ((state: AutomatedBackupState) => void) | undefined;
    if (input.verifyWriter) {
      const snapshot = this.store.state;
      const previous = this.requireDestination(snapshot, destinationId);
      const candidate = structuredClone(previous);
      if (input.target !== undefined) {
        candidate.target = structuredClone(input.target);
        replacement = candidate;
      }
      recheck = await this.verifyWriter(snapshot, candidate, previous);
      recheck(this.store.state);
    }
    const targetUpdate = targetChanged
      ? Promise.withResolvers<void>()
      : undefined;
    if (targetChanged) {
      if (this.targetUpdates.has(destinationId)) {
        throw new Error(
          'backup destination target update is already in progress',
        );
      }
      this.targetUpdates.set(destinationId, targetUpdate!.promise);
      this.interruptQueued(
        destinationId,
        'Backup run cancelled by a destination configuration change.',
      );
    }
    try {
      if (!replacement && input.target !== undefined) {
        replacement = structuredClone(
          this.requireDestination(this.store.state, destinationId),
        );
        replacement.target = structuredClone(input.target);
        await this.canonicalizeDestination(replacement);
      }
      if (replacement) {
        await this.cancelAndWait(destinationId, false);
      }
      const updated = await this.store.update((state) => {
        recheck?.(state);
        const destination = this.requireDestination(state, destinationId);
        if (input.name !== undefined) destination.name = input.name;
        if (input.enabled !== undefined) destination.enabled = input.enabled;
        if (input.schedule !== undefined) {
          destination.schedule = structuredClone(input.schedule);
        }
        if (input.retention !== undefined) {
          destination.retention = structuredClone(input.retention);
          destination.runtime.space.budgetBytes = input.retention.budgetBytes ??
            null;
        }
        if (replacement !== undefined) {
          destination.target = replacement.target;
          destination.runtime = emptyDestinationRuntime(this.now());
          destination.runtime.space.budgetBytes =
            destination.retention.budgetBytes ?? null;
          state.catalog = state.catalog.filter((point) =>
            point.destinationId !== destinationId
          );
        }
        return structuredClone(destination);
      }, { invalidateIndexFor: replacement?.id });
      if (replacement) this.onDestinationRemoved?.(destinationId);
      return updated;
    } finally {
      if (targetChanged) {
        this.targetUpdates.delete(destinationId);
        targetUpdate!.resolve();
        await this.dispatch(destinationId);
      }
    }
  }

  async pauseDestination(destinationId: string): Promise<void> {
    await this.store.update((state) => {
      this.requireDestination(state, destinationId).paused = true;
    });
  }

  async resumeDestination(destinationId: string): Promise<void> {
    await this.store.update((state) => {
      const destination = this.requireDestination(state, destinationId);
      destination.paused = false;
      destination.runtime.backoffUntil = null;
      destination.runtime.lastError = null;
      destination.runtime.lastErrorRetryable = null;
      destination.runtime.lastRemedy = null;
      destination.runtime.nextDueAt = this.iso();
    });
    await this.dispatch(destinationId);
  }

  async testDestinationReadOnly(
    destinationId: string,
  ): Promise<CapabilityReport> {
    const destination = this.requireDestination(
      this.store.state,
      destinationId,
    );
    const report = await this.adapter(destination).testReadOnly();
    return this.safeCapabilityReport(report, destination);
  }

  async testDestinationWriter(
    destinationId: string,
  ): Promise<CapabilityReport> {
    const destination = this.requireDestination(
      this.store.state,
      destinationId,
    );
    const report = await this.adapter(destination).testWriter();
    return this.safeCapabilityReport(report, destination);
  }

  private safeCapabilityReport(
    report: CapabilityReport,
    destination: DestinationRecord,
  ): CapabilityReport {
    return {
      ...report,
      ...(report.detail === undefined
        ? {}
        : { detail: this.safeError(report.detail, destination) }),
    };
  }

  async removeDestination(destinationId: string): Promise<void> {
    await this.cancelAndWait(destinationId);
    await this.store.update((state) => {
      this.requireDestination(state, destinationId);
      state.destinations = state.destinations.filter((destination) =>
        destination.id !== destinationId
      );
      // Keep the local recovery catalog and every repository object/commit.
    });
    await this.store.deleteIndex(destinationId);
    this.onDestinationRemoved?.(destinationId);
    this.interruptQueued(destinationId, 'Backup destination was removed.');
  }

  async eraseDestinationRepository(
    destinationId: string,
    confirmId: string,
  ): Promise<void> {
    if (confirmId !== destinationId) {
      throw new Error(
        'repository erase confirmation does not match destination',
      );
    }
    await this.cancelAndWait(destinationId);
    const destination = this.requireDestination(
      this.store.state,
      destinationId,
    );
    const adapter = this.adapter(destination);
    const eraseCapable = adapter as BackupDestinationAdapter & {
      eraseRepository?: () => Promise<void>;
    };
    if (
      !(adapter instanceof LocalBackupAdapter) &&
      eraseCapable.eraseRepository === undefined
    ) {
      throw new Error(
        'this destination adapter cannot atomically erase every repository record',
      );
    }
    await runExclusiveRepository(adapter, async () => {
      if (eraseCapable.eraseRepository !== undefined) {
        await eraseCapable.eraseRepository();
        return;
      }
      const root = eraseRoot(adapter as LocalBackupAdapter);
      for (
        const directory of [
          'objects',
          'commits',
          'retirements',
          'holds',
          'probes',
          'staging',
        ]
      ) {
        const path = join(root, directory);
        let entries: Deno.DirEntry[];
        try {
          const stat = await Deno.lstat(path);
          if (stat.isSymlink || !stat.isDirectory) {
            throw new Error('backup repository layout is unsafe for erase');
          }
          entries = [];
          for await (const entry of Deno.readDir(path)) entries.push(entry);
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) continue;
          throw error;
        }
        for (const entry of entries) {
          if (!entry.isFile || entry.isSymlink) {
            throw new Error(
              'backup repository contains an unexpected erase entry',
            );
          }
          await Deno.remove(join(path, entry.name));
        }
        await syncDirectory(path);
      }
    });
    await this.store.deleteIndex(destinationId);
    this.onDestinationRemoved?.(destinationId);
    await this.store.update((state) => {
      const current = this.requireDestination(state, destinationId);
      state.catalog = state.catalog.filter((point) =>
        point.destinationId !== destinationId
      );
      const sequence = current.runtime.sequence;
      current.runtime = emptyDestinationRuntime(this.now());
      current.runtime.sequence = sequence;
      current.runtime.space.budgetBytes = current.retention.budgetBytes ?? null;
    });
  }

  tick(nowMs = this.now()): Promise<void> {
    const result = this.tickQueue.then(() => this.tickInner(nowMs));
    this.tickQueue = result.catch(() => {});
    return result;
  }

  private async tickInner(nowMs: number): Promise<void> {
    if (!this.acceptingRuns) return;
    await this.store.init();
    const state = this.store.state;
    const destinations = [...state.destinations];
    if (destinations.length === 0) return;
    const start = this.roundRobinCursor % destinations.length;
    this.roundRobinCursor = (start + 1) % destinations.length;
    const ordered = [
      ...destinations.slice(start),
      ...destinations.slice(0, start),
    ];
    const automatic: string[] = [];
    const enqueues = new Map<string, RunRequest[]>();
    const stale: DestinationRecord[] = [];

    await this.store.update((current) => {
      for (const candidate of ordered) {
        const destination = this.requireDestination(current, candidate.id);
        const queued = this.queues.get(destination.id) ?? [];
        const pending: RunRequest[] = [];
        if (
          destination.runtime.manualRequested &&
          !queued.some((request) => request.kind !== 'automatic')
        ) {
          pending.push({
            kind: 'manual',
            requestedAt: this.iso(nowMs),
          });
        }
        if (
          destination.enabled && !destination.paused &&
          destination.runtime.lastProtectedCutAt !== null &&
          nowMs - Date.parse(destination.runtime.lastProtectedCutAt) >
            current.notifications.staleAfterMs
        ) {
          stale.push(structuredClone(destination));
        }
        if (
          !destination.enabled || destination.paused ||
          this.active.has(destination.id) ||
          (destination.runtime.backoffUntil !== null &&
            Date.parse(destination.runtime.backoffUntil) > nowMs)
        ) {
          if (pending.length > 0) enqueues.set(destination.id, pending);
          continue;
        }
        const dueMs = destination.runtime.nextDueAt === null
          ? nowMs
          : Date.parse(destination.runtime.nextDueAt);
        const slots = coalesceMissedSlots(
          destination.schedule,
          dueMs,
          nowMs,
          false,
        );
        destination.runtime.nextDueAt = slots.nextDueMs === null
          ? null
          : new Date(slots.nextDueMs).toISOString();
        if (slots.runNow) {
          automatic.push(destination.id);
          pending.push({ kind: 'automatic', requestedAt: this.iso(nowMs) });
        }
        if (pending.length > 0) enqueues.set(destination.id, pending);
      }
    });
    for (const [destinationId, requests] of enqueues) {
      const queued = this.queues.get(destinationId) ?? [];
      queued.push(...requests);
      this.queues.set(destinationId, queued);
    }

    for (const destination of stale) {
      this.emitIncident(destination.id, 'stale_protection', 'critical', {
        fingerprint: destination.runtime.lastProtectedCutAt ?? 'missing',
        summary:
          'The newest protected backup cut is older than the configured limit.',
        remedy:
          'Restore a successful scheduled backup or investigate the destination error.',
      });
    }
    for (
      const destinationId of new Set([...automatic, ...this.queues.keys()])
    ) {
      if (this.acceptingRuns) await this.dispatch(destinationId);
    }
  }

  async runDestinationNow(
    destinationId: string,
    options: RunDestinationOptions = {},
  ): Promise<BackupJobStatus> {
    this.requireAcceptingRuns();
    throwIfRunRequestAborted(options.signal);
    this.requireDestination(this.store.state, destinationId);
    const deferred = Promise.withResolvers<BackupJobStatus>();
    const request: RunRequest = {
      kind: options.kind ?? 'manual',
      ...(options.label === undefined ? {} : { label: options.label }),
      ...(options.maintenanceLinkId === undefined
        ? {}
        : { maintenanceLinkId: options.maintenanceLinkId }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      requestedAt: this.iso(),
      deferred,
    };
    const queue = this.queues.get(destinationId) ?? [];
    queue.push(request);
    this.queues.set(destinationId, queue);
    try {
      await this.store.update((state) => {
        this.requireAcceptingRuns();
        throwIfRunRequestAborted(options.signal);
        this.requireDestination(state, destinationId).runtime.manualRequested =
          true;
      });
    } catch (error) {
      const remaining = (this.queues.get(destinationId) ?? []).filter(
        (candidate) => candidate !== request,
      );
      if (remaining.length === 0) this.queues.delete(destinationId);
      else this.queues.set(destinationId, remaining);
      throw error;
    }
    await this.dispatch(destinationId);
    return await deferred.promise;
  }

  private async dispatch(destinationId: string): Promise<void> {
    this.requireAcceptingRuns();
    if (this.targetUpdates.has(destinationId)) return;
    if (this.active.has(destinationId)) return;
    const queue = this.queues.get(destinationId);
    let request = queue?.shift();
    while (request?.signal?.aborted) {
      request.deferred?.reject(new Error(BACKUP_RUN_REQUEST_CANCELLED));
      request = queue?.shift();
    }
    if (!request) {
      this.queues.delete(destinationId);
      await this.store.update((state) => {
        const destination = state.destinations.find((candidate) =>
          candidate.id === destinationId
        );
        if (destination) destination.runtime.manualRequested = false;
      });
      return;
    }
    const runId = crypto.randomUUID();
    const controller = new AbortController();
    const requestSignal = request.signal;
    const onRequestAbort = () =>
      controller.abort(new Error(BACKUP_RUN_REQUEST_CANCELLED));
    requestSignal?.addEventListener('abort', onRequestAbort, { once: true });
    const active: ActiveRun = {
      runId,
      controller,
      promise: Promise.resolve(),
    };
    active.promise = this.execute(destinationId, request, active).finally(
      async () => {
        requestSignal?.removeEventListener('abort', onRequestAbort);
        this.active.delete(destinationId);
        try {
          await this.store.update((state) => {
            const destination = state.destinations.find((candidate) =>
              candidate.id === destinationId
            );
            if (destination) {
              destination.runtime.manualRequested =
                (this.queues.get(destinationId) ?? [])
                  .some((candidate) => candidate.kind !== 'automatic');
            }
          });
        } finally {
          if (this.acceptingRuns) await this.dispatch(destinationId);
        }
      },
    ).then(() => {
      const job = this.jobs.get(runId);
      if (job) request.deferred?.resolve(structuredClone(job));
      else {
        request.deferred?.reject(
          new Error('backup run finished without a job'),
        );
      }
    }, (error) => {
      request.deferred?.reject(error);
    });
    this.active.set(destinationId, active);
  }

  private updateJob(job: BackupJobStatus): void {
    job.updatedAt = this.iso();
    this.latestJobs.set(job.destinationId, job);
    this.jobs.set(job.runId, job);
  }

  private async execute(
    destinationId: string,
    request: RunRequest,
    active: ActiveRun,
  ): Promise<void> {
    const startedAt = this.iso();
    const initialDestination = this.store.state.destinations.find((candidate) =>
      candidate.id === destinationId
    );
    const job: BackupJobStatus = {
      destinationId,
      runId: active.runId,
      trigger: request.kind,
      phase: 'preparing',
      cutAt: null,
      startedAt,
      updatedAt: startedAt,
      finishedAt: null,
      bytesSent: 0,
      uploadedObjects: 0,
      reusedObjects: 0,
      retries: initialDestination?.runtime.consecutiveFailures ?? 0,
      lastError: null,
    };
    this.updateJob(job);
    let destination = initialDestination;
    let cleanupRemedy: string | null = null;
    try {
      if (!destination) throw new Error('unknown backup destination');
      const initialState = this.store.state;
      const anchor = this.requireActiveAnchor(initialState);
      const adapter = this.adapter(destination);
      const index = await this.store.loadIndex(destinationId);
      await this.store.update((state) => {
        const current = this.requireDestination(state, destinationId);
        current.runtime.lastAttemptAt = startedAt;
        current.runtime.lastError = null;
        current.runtime.lastRemedy = null;
      });

      job.phase = 'reading_changes';
      this.updateJob(job);
      const capture = await this.capture({
        signal: active.controller.signal,
        destinationId,
        cutAt: startedAt,
        includeManagedHttpsKeys: initialState.includeManagedHttpsKeys,
        recipient: anchor.recipient,
      });
      let sequence!: number;
      let pointId!: string;
      let published!: Awaited<ReturnType<typeof publishEncryptedPoint>>;
      let bytesSent = 0;
      let uploadedObjects = 0;
      let publicationFailure: { error: unknown } | null = null;
      try {
        throwIfAborted(active.controller.signal);
        validCapture(capture);
        job.cutAt = capture.cutAt;
        this.updateJob(job);

        sequence = await this.store.update((state) => {
          const current = this.requireDestination(state, destinationId);
          current.runtime.sequence++;
          return current.runtime.sequence;
        });
        pointId = `point-${sequence}-${crypto.randomUUID()}`;
        job.phase = 'sending';
        this.updateJob(job);
        const metered = this.meteredAdapter(
          adapter,
          active.controller.signal,
          (bytes) => {
            bytesSent += bytes;
            uploadedObjects++;
            job.bytesSent = bytesSent;
            job.uploadedObjects = uploadedObjects;
            this.updateJob(job);
          },
        );
        published = await publishEncryptedPoint({
          adapter: metered,
          repositoryId: destinationId,
          role: anchor.role,
          pointId,
          sequence,
          cutAt: capture.cutAt,
          recipient: anchor.recipient,
          writerKeyId: anchor.writerKeyId,
          writerPrivateKeyPkcs8B64: anchor.writerPrivateKeyPkcs8B64,
          items: capture.items,
          index,
        });
      } catch (error) {
        publicationFailure = { error };
      }
      if (publicationFailure === null && capture.onPublished !== undefined) {
        const postPublishFailure = await captureCleanupFailure(
          capture.onPublished,
        );
        if (postPublishFailure !== null) {
          cleanupRemedy =
            `Backup post-publish state update failed after publication: ${
              this.safeError(postPublishFailure.error, destination)
            }`;
        }
      }
      const cleanupFailure = await captureCleanupFailure(capture.cleanup);
      if (cleanupFailure !== null) {
        const message = `Backup capture cleanup failed after publication: ${
          this.safeError(cleanupFailure.error, destination)
        }`;
        cleanupRemedy = cleanupRemedy ? `${cleanupRemedy} ${message}` : message;
      }
      if (publicationFailure !== null) throw publicationFailure.error;
      job.reusedObjects = published.reusedObjects;
      this.updateJob(job);
      // Once publishCommit has succeeded on the destination, complete local
      // index/catalog/verification bookkeeping even if the caller disconnected.
      await this.store.writeIndex(destinationId, index);

      job.phase = 'checking';
      this.updateJob(job);
      const publishedAt = this.iso();
      const point: CatalogPoint = {
        pointId,
        destinationId,
        sequence,
        cutAt: capture.cutAt,
        publishedAt,
        epoch: anchor.epoch,
        kind: request.kind,
        ...(request.label === undefined ? {} : { label: request.label }),
        ...(request.maintenanceLinkId === undefined
          ? {}
          : { maintenanceLinkId: request.maintenanceLinkId }),
        counts: structuredClone(capture.counts),
        configCategories: [...new Set(capture.configCategories)].sort(),
        uniqueBytes: 0,
        sharedBytes: 0,
        totalBytes: 0,
        pinned: false,
        storageCheckedAt: null,
        restoreTestedAt: null,
      };
      await this.store.update((state) => {
        this.requireDestination(state, destinationId);
        state.catalog.push(point);
      });
      const scrub = await scrubBackupPoint(
        adapter,
        pointId,
        anchor.writerPublicKeyB64,
      );
      await this.recordScrub(destination, point, scrub, 'publication');
      if (!scrub.ok) {
        this.emitDamageIncident(destinationId, pointId, scrub.failures.length);
        throw new Error('published backup point failed storage verification');
      }
      this.resolveIncident(
        destinationId,
        'damage_detected',
        'The latest backup point passed its storage check.',
      );
      this.resolveIncident(
        destinationId,
        'stale_protection',
        'A new backup cut is protected.',
      );

      destination = this.requireDestination(this.store.state, destinationId);
      const measurement = await this.measureSpace(destination, adapter);
      await this.store.update((state) => {
        this.applyMeasurement(state, destinationId, measurement, 0);
      });
      const retention = await this.executeRetention(
        destination,
        adapter,
        measurement,
      );
      const receipt = {
        pointId,
        sequence,
        cutAt: capture.cutAt,
        publishedAt,
        manifestObjectId: published.commit.payload.manifestObjectId,
        inventoryRootId: published.commit.payload.inventoryRootId,
        bytesSent,
        uploadedObjects,
        reusedObjects: published.reusedObjects,
      };
      await this.store.update((state) => {
        const current = this.requireDestination(state, destinationId);
        current.runtime.consecutiveFailures = 0;
        current.runtime.backoffUntil = null;
        current.runtime.lastError = null;
        current.runtime.lastErrorRetryable = null;
        current.runtime.lastRemedy = [
          cleanupRemedy,
          retention.sweepSkipped
            ? 'Unreachable-object sweep was skipped safely; inspect repository signatures.'
            : null,
        ].filter((remedy) => remedy !== null).join(' ') || null;
        current.runtime.lastReceipt = receipt;
      });
      this.resolveIncident(
        destinationId,
        'backup_failed',
        'A new backup point was published and storage-checked.',
      );
      if (retention.plan.budgetExceeded) {
        this.emitIncident(destinationId, 'budget_shortfall', 'warning', {
          fingerprint: String(retention.plan.shortfallBytes),
          summary:
            'Protected backup points exceed the configured storage budget.',
          remedy:
            'Increase the destination budget or add storage; protected points were not retired.',
        });
      } else {
        this.resolveIncident(
          destinationId,
          'budget_shortfall',
          'Backup storage is within the configured budget.',
        );
      }
      job.phase = 'published';
      job.finishedAt = this.iso();
      this.updateJob(job);
      this.pingHeartbeat('success');
    } catch (error) {
      const interrupted = isAbort(error, active.controller.signal);
      const currentDestination = this.store.state.destinations.find((
        candidate,
      ) => candidate.id === destinationId);
      const safe = interrupted
        ? 'Backup run interrupted before completion.'
        : this.safeError(error, currentDestination);
      job.phase = interrupted ? 'interrupted' : 'failed';
      job.lastError = safe;
      job.finishedAt = this.iso();
      this.updateJob(job);
      if (!interrupted) {
        const assessment = this.assessError(error);
        const failures =
          (currentDestination?.runtime.consecutiveFailures ?? 0) + 1;
        const delay = assessment.retryable
          ? nextRetryDelayMs(failures, this.backoff)
          : null;
        const backoffUntilMs = delay === null ? null : this.now() + delay;
        await this.store.update((state) => {
          const current = state.destinations.find((candidate) =>
            candidate.id === destinationId
          );
          if (!current) return;
          current.runtime.consecutiveFailures = failures;
          current.runtime.lastError = safe;
          current.runtime.lastErrorRetryable = assessment.retryable;
          current.runtime.lastRemedy = [assessment.remedy, cleanupRemedy]
            .filter((remedy) => remedy !== null).join(' ');
          current.runtime.backoffUntil = backoffUntilMs === null
            ? null
            : new Date(backoffUntilMs).toISOString();
          if (request.kind === 'automatic' && backoffUntilMs !== null) {
            const nextDueMs = current.runtime.nextDueAt === null
              ? null
              : Date.parse(current.runtime.nextDueAt);
            if (nextDueMs === null || nextDueMs > backoffUntilMs) {
              current.runtime.nextDueAt = new Date(backoffUntilMs)
                .toISOString();
            }
          }
          if (!assessment.retryable || delay === null) current.paused = true;
        });
        this.emitIncident(destinationId, 'backup_failed', 'critical', {
          fingerprint: `${assessment.kind}:${safe}`,
          summary: 'Backup execution failed: ' + safe,
          remedy: assessment.remedy,
        });
        this.pingHeartbeat('fail');
      }
    }
  }

  private meteredAdapter(
    adapter: BackupDestinationAdapter,
    signal: AbortSignal,
    uploaded: (bytes: number) => void,
  ): BackupDestinationAdapter {
    const check = () => throwIfAborted(signal);
    return {
      id: adapter.id,
      runExclusive: <T>(fn: () => Promise<T>): Promise<T> => {
        check();
        return adapter.runExclusive ? adapter.runExclusive(fn) : fn();
      },
      putObject: async (
        id: string,
        bytes: Uint8Array,
      ): Promise<ObjectReceipt> => {
        check();
        const receipt = await adapter.putObject(id, bytes);
        uploaded(bytes.byteLength);
        return receipt;
      },
      getObject: async (id: string) => {
        check();
        return await adapter.getObject(id);
      },
      hasObject: async (id: string) => {
        check();
        return await adapter.hasObject(id);
      },
      listObjects: async () => {
        check();
        return await adapter.listObjects();
      },
      deleteObject: async (id: string) => {
        check();
        await adapter.deleteObject(id);
      },
      publishCommit: async (pointId, record) => {
        // This gate prevents an interrupted upload from becoming a visible cut.
        check();
        await adapter.publishCommit(pointId, record);
      },
      readCommit: async (pointId) => {
        check();
        return await adapter.readCommit(pointId);
      },
      listCommits: async () => {
        check();
        return await adapter.listCommits();
      },
      publishRetirement: async (recordId, record) => {
        check();
        await adapter.publishRetirement(recordId, record);
      },
      listRetirements: async () => {
        check();
        return await adapter.listRetirements();
      },
      acquireHold: async (hold) => {
        check();
        await adapter.acquireHold(hold);
      },
      releaseHold: async (holdId) => {
        check();
        await adapter.releaseHold(holdId);
      },
      listHolds: async () => {
        check();
        return await adapter.listHolds();
      },
      testReadOnly: () => adapter.testReadOnly(),
      testWriter: () => adapter.testWriter(),
    };
  }

  async cancelRun(destinationId: string): Promise<boolean> {
    const active = this.active.get(destinationId);
    if (!active) return false;
    active.controller.abort(
      new Error('Backup run cancelled by administrator.'),
    );
    await active.promise;
    return true;
  }

  private async cancelAndWait(
    destinationId: string,
    interruptQueued = true,
    message = 'Backup run cancelled by a destination configuration change.',
  ): Promise<void> {
    if (interruptQueued) this.interruptQueued(destinationId, message);
    while (this.active.has(destinationId)) {
      const active = this.active.get(destinationId)!;
      active.controller.abort(
        new Error('Backup run cancelled by administrator.'),
      );
      await active.promise;
    }
  }

  async waitForIdle(destinationId: string): Promise<void> {
    while (
      this.active.has(destinationId) || this.queues.has(destinationId) ||
      this.targetUpdates.has(destinationId)
    ) {
      const targetUpdate = this.targetUpdates.get(destinationId);
      if (targetUpdate !== undefined) {
        await targetUpdate;
        continue;
      }
      if (this.acceptingRuns) await this.dispatch(destinationId);
      await this.active.get(destinationId)?.promise;
    }
  }

  getJobStatus(destinationOrRunId: string): BackupJobStatus | null {
    const job = this.jobs.get(destinationOrRunId) ??
      this.latestJobs.get(destinationOrRunId);
    return job ? structuredClone(job) : null;
  }

  getStatus(nowMs = this.now()) {
    return {
      ...redactState(this.store.state, nowMs),
      jobs: [...this.latestJobs.values()].map((job) => structuredClone(job)),
      recentNotificationDeliveries: this.notificationResults.map((entry) =>
        structuredClone(entry)
      ),
    };
  }

  start(intervalMs = 30_000): void {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new Error('scheduler interval must be positive');
    }
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
  }

  cancelAll(): Promise<void> {
    this.beginShutdown();
    const activeIds = new Set([
      ...this.active.keys(),
      ...this.queues.keys(),
    ]);
    return Promise.all(
      [...activeIds].map((id) =>
        this.cancelAndWait(id, true, BACKUP_RUNTIME_SHUTTING_DOWN)
      ),
    ).then(() => undefined);
  }

  async stop(): Promise<void> {
    const cancelling = this.cancelAll();
    await this.tickQueue;
    await cancelling;
    // A tick that was already admitted may have dispatched after the first pass.
    await this.cancelAll();
    await this.flushNotifications();
  }

  private async recordScrub(
    destination: DestinationRecord,
    point: CatalogPoint,
    result: ScrubResult,
    source: 'publication' | 'recheck',
  ): Promise<boolean> {
    const checkedAt = this.iso();
    return await this.store.update((state) => {
      const current = state.destinations.find((d) => d.id === destination.id);
      const catalogPoint = state.catalog.find((candidate) =>
        candidate.destinationId === destination.id &&
        candidate.pointId === point.pointId
      );
      // An explicit scrub can outlive the repository it read. Replacement
      // clears that target's catalog; never apply its result to the new one.
      if (
        !current || !catalogPoint ||
        JSON.stringify(current.target) !== JSON.stringify(destination.target)
      ) {
        return false;
      }
      current.runtime.lastScrubAt = checkedAt;
      current.runtime.lastScrubOk = result.ok;
      catalogPoint.storageCheckedAt = result.ok ? checkedAt : null;
      if (source === 'publication' && result.ok) {
        current.runtime.lastProtectedCutAt = point.cutAt;
        current.runtime.lastProtectedPointId = point.pointId;
      }
      return true;
    });
  }

  async scrubDestination(
    destinationId: string,
    pointId?: string,
  ): Promise<ScrubResult> {
    const state = this.store.state;
    const destination = this.requireDestination(state, destinationId);
    const point = this.selectPoint(state, destinationId, pointId);
    const writerPublicKeyB64 = this.writerPublicForPoint(state, point);
    const adapter = this.adapter(destination);
    const result = await scrubBackupPoint(
      adapter,
      point.pointId,
      writerPublicKeyB64,
    );
    if (!await this.recordScrub(destination, point, result, 'recheck')) {
      return result;
    }
    if (result.ok) {
      this.resolveIncident(
        destinationId,
        'damage_detected',
        'The backup point passed its storage check.',
      );
    } else {
      this.emitDamageIncident(
        destinationId,
        point.pointId,
        result.failures.length,
      );
    }
    return result;
  }

  async drillDestination(
    destinationId: string,
    pointId: string,
    kit: RecoveryKit,
  ): Promise<DrillResult> {
    assertPublicRecoveryRecipient(kit.recipient);
    const state = this.store.state;
    const destination = this.requireDestination(state, destinationId);
    this.selectPoint(state, destinationId, pointId);
    const adapter = this.adapter(destination);
    let result: DrillResult;
    try {
      result = await drillBackupPoint(adapter, pointId, kit);
    } catch (error) {
      throw new Error(this.safeError(error, destination, [kit.identity]));
    }
    const drilledAt = this.iso();
    await this.store.update((current) => {
      const runtime = this.requireDestination(current, destinationId).runtime;
      runtime.lastDrillAt = drilledAt;
      runtime.lastDrillOk = result.ok;
      const catalogPoint = current.catalog.find((candidate) =>
        candidate.pointId === pointId
      );
      if (catalogPoint && result.ok) {
        catalogPoint.restoreTestedAt = drilledAt;
        catalogPoint.storageCheckedAt = drilledAt;
      }
    });
    return result;
  }

  private selectPoint(
    state: AutomatedBackupState,
    destinationId: string,
    pointId?: string,
  ): CatalogPoint {
    const points = state.catalog.filter((point) =>
      point.destinationId === destinationId
    );
    const point = pointId === undefined
      ? [...points].sort(pointChronological).at(-1)
      : points.find((candidate) => candidate.pointId === pointId);
    if (!point) throw new Error('unknown backup catalog point');
    return point;
  }

  private markPendingPin(destinationId: string, pointId: string): symbol {
    const token = Symbol(pointId);
    const points = this.pendingPins.get(destinationId) ??
      new Map<string, symbol>();
    points.set(pointId, token);
    this.pendingPins.set(destinationId, points);
    return token;
  }

  private clearPendingPin(
    destinationId: string,
    pointId: string,
    token: symbol,
  ): void {
    const points = this.pendingPins.get(destinationId);
    if (points?.get(pointId) !== token) return;
    points.delete(pointId);
    if (points.size === 0) this.pendingPins.delete(destinationId);
  }

  private hasPendingPin(destinationId: string, pointId: string): boolean {
    return this.pendingPins.get(destinationId)?.has(pointId) ?? false;
  }

  async setPointPinned(
    destinationId: string,
    pointId: string,
    pinned: boolean,
  ): Promise<void> {
    const state = this.store.state;
    const destination = this.requireDestination(state, destinationId);
    this.selectPoint(state, destinationId, pointId);
    this.requireActiveAnchor(state);
    const adapter = this.adapter(destination);
    const pendingPin = pinned
      ? this.markPendingPin(destinationId, pointId)
      : null;
    try {
      await runExclusiveRepository(adapter, async () => {
        const currentState = this.store.state;
        this.requireDestination(currentState, destinationId);
        this.selectPoint(currentState, destinationId, pointId);
        const anchor = this.requireActiveAnchor(currentState);
        const record = await signRetentionRecord({
          format: 1,
          repositoryId: destinationId,
          writerKeyId: anchor.writerKeyId,
          action: pinned ? 'pin' : 'unpin',
          pointId,
          issuedAt: this.iso(),
        }, anchor.writerPrivateKeyPkcs8B64);
        await adapter.publishRetirement(
          `${pinned ? 'pin' : 'unpin'}-${pointId}-${crypto.randomUUID()}`,
          record,
        );
        await this.store.update((current) => {
          const point = this.selectPoint(current, destinationId, pointId);
          point.pinned = pinned;
        });
      });
    } finally {
      if (pendingPin !== null) {
        this.clearPendingPin(destinationId, pointId, pendingPin);
      }
    }
  }

  async previewRetention(destinationId: string) {
    const state = this.store.state;
    const destination = this.requireDestination(state, destinationId);
    const adapter = this.adapter(destination);
    const measurement = await this.measureSpace(destination, adapter);
    const holds = await adapter.listHolds();
    const points = this.policyPoints(
      this.store.state,
      destinationId,
      holds,
      measurement,
    );
    return previewRetentionExpiry(
      points,
      destination.retention,
      measurement.totalBytes,
    );
  }

  comparePoints(destinationId: string, olderId: string, newerId: string) {
    const older = this.selectPoint(this.store.state, destinationId, olderId);
    const newer = this.selectPoint(this.store.state, destinationId, newerId);
    return compareCatalogPoints(older, newer);
  }

  private writerPublicForPoint(
    state: AutomatedBackupState,
    point: CatalogPoint,
  ): string {
    const anchor = this.requireActiveAnchor(state);
    if (point.epoch === anchor.epoch) return anchor.writerPublicKeyB64;
    const retired = anchor.retiredEpochs.find((epoch) =>
      epoch.epoch === point.epoch
    );
    if (!retired) throw new Error('backup point writer epoch is unavailable');
    return retired.writerPublicKeyB64;
  }

  private async measureSpace(
    destination: DestinationRecord,
    adapter: BackupDestinationAdapter,
  ): Promise<SpaceMeasurement> {
    const state = this.store.state;
    const points = state.catalog.filter((point) =>
      point.destinationId === destination.id
    );
    const inventories = new Map<string, Map<string, number>>();
    for (const point of points) {
      const commit = await adapter.readCommit(point.pointId);
      if (
        !await verifyCommitRecord(
          commit,
          this.writerPublicForPoint(state, point),
        )
      ) {
        throw new Error('catalog commit signature verification failed');
      }
      const inventoryBytes = await adapter.getObject(
        commit.payload.inventoryRootId,
      );
      const digest = new Uint8Array(
        await crypto.subtle.digest('SHA-256', inventoryBytes as BufferSource),
      );
      const actualDigest = Array.from(
        digest,
        (byte) => byte.toString(16).padStart(2, '0'),
      ).join('');
      if (actualDigest !== commit.payload.inventoryRootSha256) {
        throw new Error('catalog inventory digest mismatch');
      }
      const parsed = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(inventoryBytes),
      ) as unknown;
      if (!Array.isArray(parsed)) {
        throw new Error('catalog inventory is invalid');
      }
      const inventory = new Map<string, number>();
      for (const candidate of parsed) {
        if (
          candidate === null || typeof candidate !== 'object' ||
          typeof candidate.id !== 'string' ||
          !Number.isSafeInteger(candidate.size) || candidate.size < 0
        ) {
          throw new Error('catalog inventory entry is invalid');
        }
        inventory.set(candidate.id, candidate.size);
      }
      inventories.set(point.pointId, inventory);
    }
    return this.measureInventories(points, inventories);
  }

  private measureInventories(
    points: readonly CatalogPoint[],
    inventories: Map<string, Map<string, number>>,
  ): SpaceMeasurement {
    const users = new Map<string, { size: number; pointIds: Set<string> }>();
    for (const point of points) {
      for (const [id, size] of inventories.get(point.pointId) ?? []) {
        const current = users.get(id) ?? { size, pointIds: new Set<string>() };
        if (current.size !== size) {
          throw new Error('shared object size mismatch');
        }
        current.pointIds.add(point.pointId);
        users.set(id, current);
      }
    }
    const metrics = new Map<
      string,
      { uniqueBytes: number; sharedBytes: number; totalBytes: number }
    >();
    for (const point of points) {
      let uniqueBytes = 0;
      let totalBytes = 0;
      for (const [id, size] of inventories.get(point.pointId) ?? []) {
        totalBytes += size;
        if (users.get(id)?.pointIds.size === 1) uniqueBytes += size;
      }
      metrics.set(point.pointId, {
        uniqueBytes,
        sharedBytes: totalBytes - uniqueBytes,
        totalBytes,
      });
    }
    let uniqueBytes = 0;
    let sharedBytes = 0;
    for (const object of users.values()) {
      if (object.pointIds.size === 1) uniqueBytes += object.size;
      else sharedBytes += object.size;
    }
    return {
      inventories,
      metrics,
      uniqueBytes,
      sharedBytes,
      totalBytes: uniqueBytes + sharedBytes,
    };
  }

  private applyMeasurement(
    state: AutomatedBackupState,
    destinationId: string,
    measurement: SpaceMeasurement,
    reclaimableBytes: number,
  ): void {
    for (const point of state.catalog) {
      if (point.destinationId !== destinationId) continue;
      const metric = measurement.metrics.get(point.pointId);
      if (!metric) continue;
      point.uniqueBytes = metric.uniqueBytes;
      point.sharedBytes = metric.sharedBytes;
      point.totalBytes = metric.totalBytes;
    }
    const destination = this.requireDestination(state, destinationId);
    destination.runtime.space = {
      uniqueBytes: measurement.uniqueBytes,
      sharedBytes: measurement.sharedBytes,
      totalBytes: measurement.totalBytes,
      reclaimableBytes,
      budgetBytes: destination.retention.budgetBytes ?? null,
    };
  }

  private policyPoints(
    state: AutomatedBackupState,
    destinationId: string,
    holds: readonly HoldRecord[],
    measurement: SpaceMeasurement,
  ): PolicyPoint[] {
    const heldIds = new Set(holds.flatMap((hold) => hold.pointIds));
    const points = state.catalog.filter((point) =>
      point.destinationId === destinationId
    );
    const anchor = this.requireActiveAnchor(state);
    const currentEpochVerified = points.some((point) =>
      point.epoch === anchor.epoch &&
      (point.storageCheckedAt !== null || point.restoreTestedAt !== null)
    );
    const rotationProtected = new Set<string>();
    if (!currentEpochVerified) {
      for (const retired of anchor.retiredEpochs) {
        const prior = points.filter((point) => point.epoch === retired.epoch)
          .sort(pointChronological).at(-1);
        if (prior) rotationProtected.add(prior.pointId);
      }
    }
    return points.map((point) => ({
      id: point.pointId,
      sequence: point.sequence,
      cutMs: Date.parse(point.cutAt),
      pinned: point.pinned,
      held: heldIds.has(point.pointId) || rotationProtected.has(point.pointId),
      level: point.restoreTestedAt !== null
        ? 'restore_tested'
        : point.storageCheckedAt !== null
        ? 'storage_checked'
        : 'uploaded',
      uniqueBytes: measurement.metrics.get(point.pointId)?.uniqueBytes ?? 0,
      totalBytes: measurement.metrics.get(point.pointId)?.totalBytes ?? 0,
    }));
  }

  private async executeRetention(
    destination: DestinationRecord,
    adapter: BackupDestinationAdapter,
    measurement: SpaceMeasurement,
  ): Promise<{ plan: RetentionPlan; sweepSkipped: boolean }> {
    const state = this.store.state;
    const anchor = this.requireActiveAnchor(state);
    const holds = await adapter.listHolds();
    const points = this.policyPoints(state, destination.id, holds, measurement);
    const plan = planRetention(
      points,
      destination.retention,
      measurement.totalBytes,
    );
    const reclaimableBytes = plan.retireIds.reduce(
      (total, id) => total + (measurement.metrics.get(id)?.uniqueBytes ?? 0),
      0,
    );
    await this.store.update((current) => {
      this.applyMeasurement(
        current,
        destination.id,
        measurement,
        reclaimableBytes,
      );
    });
    const retired = new Set<string>();
    await runExclusiveRepository(adapter, async () => {
      const existing = await adapter.listRetirements();
      for (const pointId of plan.retireIds) {
        const currentPoint = this.store.state.catalog.find((point) =>
          point.destinationId === destination.id && point.pointId === pointId
        );
        if (!currentPoint) continue;
        if (
          currentPoint.pinned || this.hasPendingPin(destination.id, pointId)
        ) {
          continue;
        }
        if (
          existing.some(({ record }) =>
            record.payload.action === 'retire' &&
            record.payload.pointId === pointId
          )
        ) {
          retired.add(pointId);
          continue;
        }
        const record = await signRetentionRecord({
          format: 1,
          repositoryId: destination.id,
          writerKeyId: anchor.writerKeyId,
          action: 'retire',
          pointId,
          issuedAt: this.iso(),
        }, anchor.writerPrivateKeyPkcs8B64);
        await adapter.publishRetirement(`retire-${pointId}`, record);
        retired.add(pointId);
      }
      await this.store.update((current) => {
        current.catalog = current.catalog.filter((point) =>
          point.destinationId !== destination.id || !retired.has(point.pointId)
        );
      });
    });
    const remainingPoints = this.store.state.catalog.filter((point) =>
      point.destinationId === destination.id
    );
    const remainingMeasurement = this.measureInventories(
      remainingPoints,
      measurement.inventories,
    );
    await this.store.update((current) => {
      this.applyMeasurement(current, destination.id, remainingMeasurement, 0);
    });
    const sweep = await sweepUnreachableObjects(
      adapter,
      [
        {
          keyId: anchor.writerKeyId,
          publicKeyB64: anchor.writerPublicKeyB64,
        },
        ...anchor.retiredEpochs.map((epoch) => ({
          keyId: epoch.writerKeyId,
          publicKeyB64: epoch.writerPublicKeyB64,
        })),
      ],
    );
    return { plan, sweepSkipped: sweep.skippedReason !== undefined };
  }

  async updateBackupOptions(input: {
    includeManagedHttpsKeys: boolean;
  }): Promise<void> {
    if (typeof input.includeManagedHttpsKeys !== 'boolean') {
      throw new Error('includeManagedHttpsKeys must be a boolean');
    }
    await this.store.update((state) => {
      state.includeManagedHttpsKeys = input.includeManagedHttpsKeys;
    });
  }

  async updateNotifications(input: {
    channels?: NotificationChannel[];
    heartbeat?: HeartbeatConfig | null;
    staleAfterMs?: number;
  }): Promise<void> {
    await this.store.update((state) => {
      if (input.channels !== undefined) {
        const ids = new Set<string>();
        for (const channel of input.channels) {
          if (ids.has(channel.id)) {
            throw new Error('duplicate notification channel id');
          }
          ids.add(channel.id);
        }
        state.notifications.channels = structuredClone(input.channels);
      }
      if (input.heartbeat !== undefined) {
        state.notifications.heartbeat = structuredClone(input.heartbeat);
      }
      if (input.staleAfterMs !== undefined) {
        if (!Number.isFinite(input.staleAfterMs) || input.staleAfterMs <= 0) {
          throw new Error('staleAfterMs must be positive');
        }
        state.notifications.staleAfterMs = input.staleAfterMs;
      }
    });
  }

  async sendTestNotification(
    destinationId: string,
  ): Promise<NotificationDeliveryResult[]> {
    this.requireDestination(this.store.state, destinationId);
    return await sendTestBackupNotification(
      destinationId,
      this.store.state.notifications.channels,
      this.notificationOptions(),
    );
  }

  private notificationOptions() {
    return {
      ...this.notificationSinks,
      now: () => new Date(this.now()),
    };
  }

  private emitIncident(
    destinationId: string,
    kind: BackupIncidentKind,
    severity: BackupSeverity,
    input: { fingerprint: string; summary: string; remedy: string },
  ): void {
    const occurredAt = this.iso();
    const recorded = this.incidents.record({
      id: `${kind}:${destinationId}:${crypto.randomUUID()}`,
      destinationId,
      kind,
      severity,
      fingerprint: input.fingerprint,
      summary: input.summary,
      remedy: input.remedy,
      occurredAt,
    });
    if (recorded.emit) this.dispatchNotification(recorded.event);
  }

  private resolveIncident(
    destinationId: string,
    kind: BackupIncidentKind,
    summary: string,
  ): void {
    const event = this.incidents.resolve(
      destinationId,
      kind,
      this.iso(),
      summary,
    );
    if (event) this.dispatchNotification(event);
  }

  private emitDamageIncident(
    destinationId: string,
    pointId: string,
    failures: number,
  ): void {
    this.emitIncident(destinationId, 'damage_detected', 'critical', {
      fingerprint: `${pointId}:${failures}`,
      summary:
        `Backup storage check found ${failures} damaged or missing object(s).`,
      remedy:
        'Keep another protected destination available and replace the damaged repository copy.',
    });
  }

  private recordNotificationResults(
    results: readonly NotificationDeliveryResult[],
  ): void {
    for (const entry of results) this.notificationResults.push(entry);
    if (this.notificationResults.length > 25) {
      this.notificationResults.splice(0, this.notificationResults.length - 25);
    }
  }

  private dispatchNotification(event: BackupAlertEvent): void {
    const channels = this.store.state.notifications.channels;
    if (channels.length === 0) return;
    const promise = dispatchBackupNotification(
      event,
      channels,
      this.notificationOptions(),
    ).then((results) => {
      this.recordNotificationResults(results);
    }, () => undefined);
    this.notifications.add(promise);
    promise.finally(() => this.notifications.delete(promise));
  }

  private pingHeartbeat(state: 'start' | 'success' | 'fail'): void {
    const heartbeat = this.store.state.notifications.heartbeat;
    if (!heartbeat) return;
    const promise = pingBackupHeartbeat(
      heartbeat,
      state,
      this.notificationOptions(),
    ).then(() => undefined, () => undefined);
    this.notifications.add(promise);
    promise.finally(() => this.notifications.delete(promise));
  }

  async flushNotifications(): Promise<void> {
    await Promise.all([...this.notifications]);
  }

  private interruptQueued(destinationId: string, message: string): void {
    for (const request of this.queues.get(destinationId) ?? []) {
      const interruptedAt = this.iso();
      request.deferred?.resolve({
        destinationId,
        runId: crypto.randomUUID(),
        trigger: request.kind,
        phase: 'interrupted',
        cutAt: null,
        startedAt: request.requestedAt,
        updatedAt: interruptedAt,
        finishedAt: interruptedAt,
        bytesSent: 0,
        uploadedObjects: 0,
        reusedObjects: 0,
        retries: 0,
        lastError: message,
      });
    }
    this.queues.delete(destinationId);
  }

  private secrets(destination?: DestinationRecord): string[] {
    const state = this.store.state;
    const secrets = [
      state.indexKeyB64,
      state.anchor?.writerPrivateKeyPkcs8B64 ?? '',
      ...state.notifications.channels.flatMap((channel) =>
        'bearerToken' in channel ? [channel.bearerToken ?? ''] : []
      ),
      state.notifications.heartbeat?.bearerToken ?? '',
    ];
    for (const candidate of destination ? [destination] : state.destinations) {
      if (candidate.target.kind === 's3') {
        secrets.push(
          candidate.target.config.secretAccessKey,
          candidate.target.config.sessionToken ?? '',
        );
      } else if (candidate.target.kind === 'webdav') {
        secrets.push(
          candidate.target.config.password ?? '',
          candidate.target.config.bearerToken ?? '',
        );
      } else if (candidate.target.kind === 'sftp') {
        secrets.push(
          candidate.target.config.password ?? '',
          candidate.target.config.privateKey ?? '',
          candidate.target.config.passphrase ?? '',
        );
      }
    }
    return secrets.filter((secret) => secret.length > 0);
  }

  private safeError(
    error: unknown,
    destination?: DestinationRecord,
    additionalSecrets: readonly string[] = [],
  ): string {
    let message = errorMessage(error);
    message = message.replace(/AGE-SECRET-KEY-[A-Za-z0-9]+/g, '[redacted]');
    const secrets = [...this.secrets(destination), ...additionalSecrets]
      .filter((secret) => secret.length > 0)
      .sort((left, right) => right.length - left.length);
    for (const secret of secrets) {
      message = message.split(secret).join('[redacted]');
    }
    return message;
  }

  private assessError(error: unknown): ErrorAssessment {
    const message = errorMessage(error);
    let kind: ErrorAssessment['kind'] = 'network';
    if (error instanceof BackupMountDeviceError) kind = 'config_invalid';
    else if (/host key|hostkey|fingerprint|trust/i.test(message)) {
      kind = 'trust_changed';
    } else if (
      /401|403|unauthori[sz]ed|authentication|credential|permission denied/i
        .test(message)
    ) kind = 'auth_invalid';
    else if (
      /overlap|invalid .*config|invalid .*url|private identity|recipient/i.test(
        message,
      )
    ) kind = 'config_invalid';
    else if (/quota|enospc|no space/i.test(message)) kind = 'quota_exceeded';
    else if (/429|rate.limit/i.test(message)) kind = 'rate_limit';
    else if (/timeout|timed out/i.test(message)) kind = 'timeout';
    else if (/busy|temporarily locked/i.test(message)) kind = 'storage_busy';
    const retryable = isRetryableBackupError(kind);
    const remedies: Record<ErrorAssessment['kind'], string> = {
      network:
        'Check destination connectivity; automatic retry uses exponential backoff.',
      timeout:
        'Check destination responsiveness; automatic retry uses exponential backoff.',
      rate_limit:
        'Wait for the destination rate limit to clear; retry is scheduled.',
      storage_busy:
        'Wait for destination storage to become available; retry is scheduled.',
      auth_invalid:
        'Update destination credentials, then resume the destination.',
      trust_changed:
        'Verify the server host key and update the pinned fingerprint before resuming.',
      config_invalid:
        'Correct the destination path, mount, or configuration before resuming.',
      quota_exceeded:
        'Free destination storage or increase its budget, then resume manually.',
    };
    return { kind, retryable, remedy: remedies[kind] };
  }
}
