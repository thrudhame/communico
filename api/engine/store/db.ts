// api/engine/store/db.ts — one owner per canonical file, at most eight native
// connections. A Conn is a transaction-scoped capability, never a shared cursor.
import { basename, dirname, join, resolve } from '@std/path';
import {
  type BeginMode,
  type Row,
  StoreError,
  Turso,
  type Value,
} from '#engine/store/ffi.ts';
import { Gate } from '#engine/store/gate.ts';
import { Writers } from '#engine/store/writers.ts';
import { CommitOrder } from '#engine/store/commit-order.ts';
import { isReadQuery } from '#engine/store/read-sql.ts';
import {
  isStoragePressure,
  StorageBusyError,
  storageFailure,
  StoragePressureError,
} from '#engine/store/pressure.ts';
import {
  storageHeld,
  storageScope,
  withStorageHold,
} from '#engine/store/holds.ts';
import { commitAdmitted, type CommitCheck } from '#engine/store/commit.ts';
import { reportStoreFailure } from '#engine/store/diagnostics.ts';
import type { Admission } from '#engine/store/admission.ts';
import type { Capacity, NativeReservation } from '#engine/store/capacity.ts';
import { databaseFiles } from '#engine/store/layout.ts';
import { publish } from '#engine/store/files.ts';
import {
  growReservationBytes,
  NO_GROWTH,
  openNative,
  type ReservationGrowth,
  reserveNativeWithFallback,
  shortfall,
  writeFrames,
} from '#engine/store/native-reservation.ts';
import {
  exportSnapshot,
  type PreparedSnapshot,
  type ReadSnapshot,
} from '#engine/store/export.ts';

export class StoreConflictError extends StoreError {
  constructor(
    readonly path: string,
    readonly attempts: number,
    cause: StoreError,
  ) {
    super(
      cause.code,
      `write conflict after ${attempts} attempts: ${path}`,
      cause.lastError,
    );
    this.name = 'StoreConflictError';
    this.cause = cause;
  }
}

export class DbCloseError extends Error {
  constructor(readonly path: string, cause: unknown) {
    super(`failed to close database: ${path}`, { cause });
    this.name = 'DbCloseError';
  }
}

/** Whether an open/close failure contains an uncertain native close. */
export function hasDbCloseError(error: unknown): boolean {
  if (error instanceof DbCloseError) return true;
  return error instanceof AggregateError &&
    error.errors.some(hasDbCloseError);
}

export type ConflictStats = {
  conflicts: number;
  retries: number;
  exhausted: number;
  backoffMs: number;
  fallback?: ReturnType<Writers['stats']>;
};

const TRANSACTION_ATTEMPTS = 20;

class DeferNativeWrite extends Error {
  constructor(readonly requested: number, readonly minimum = requested) {
    super();
  }
}

type Attempt<T> =
  | { kind: 'committed'; value: T }
  | { kind: 'retry'; error: StoreError | StoragePressureError }
  | { kind: 'deferred'; budget: ReservationGrowth };

type SlotWaiter = {
  signal?: AbortSignal;
  detach(): void;
  resolve(connection: number): void;
  reject(error: unknown): void;
};

export class Conn {
  private active = true;
  private readonly pending = new Set<Promise<unknown>>();
  private failures?: Map<unknown, number>;
  private writeVersion = 0;
  private writeRequested = false;

  constructor(
    readonly path: string,
    private readonly ffi: Turso,
    private readonly handle: number,
    private readonly checks = new Set<CommitCheck>(),
    private readonly beginWrite: (
      sql: string,
      values: readonly Value[],
    ) => void | Promise<void> = () => {},
    private readonly writeFailed?: (error: unknown) => void,
    private readonly managedScratch = false,
  ) {}

  /** Retain a dependency for this attempt's actual native commit. */
  admit(check: CommitCheck): void {
    this.check();
    check();
    this.checks.add(check);
  }

  private check(): void {
    if (!this.active) {
      throw new Error('transaction connection has been released');
    }
  }

  query(sql: string, values: readonly Value[] = []): Promise<Row[]> {
    this.check();
    return this.track(
      isReadQuery(sql)
        ? this.ffi.query(this.handle, sql, values, this.readScratchAdmitted())
        : this.write(
          sql,
          values,
          () => this.ffi.query(this.handle, sql, values),
        ),
    );
  }

  // This allowance belongs to native read calls issued before the attempt
  // asks for its first write. No allowance survives the Conn's lifetime.
  private readScratchAdmitted(): boolean {
    return this.managedScratch && !this.writeRequested;
  }

  /** Successful affected-row writes in this attempt, not global database work.
   * Owner adapters use this to distinguish an empty mutation from retained work. */
  get writes(): number {
    this.check();
    return this.writeVersion;
  }

  execute(sql: string, values: readonly Value[] = []): Promise<number> {
    this.check();
    return this.track(
      this.write(
        sql,
        values,
        () => this.ffi.execute(this.handle, sql, values),
      ).then(
        (affected) => {
          if (affected > 0) this.writeVersion++;
          return affected;
        },
      ),
    );
  }

  exec(sql: string): Promise<void> {
    this.check();
    return this.track(
      this.write(sql, [], () => this.ffi.exec(this.handle, sql)),
    );
  }

  /** Acknowledge one expected SQL error from this attempt. Call only after
   * any partial effects have been undone. Admission and retry failures are
   * owned by the attempt, not recoverable by its body. */
  recoverStatement(
    error: unknown,
    expected: (error: StoreError) => boolean,
  ): void {
    this.check();
    if (
      !(error instanceof StoreError) || this.failures?.get(error) !== 1 ||
      error.conflict || isStoragePressure(error) ||
      error.requiredWriteBytes !== undefined || !expected(error)
    ) throw error;
    this.failures.delete(error);
  }

  private track<T>(result: Promise<T>): Promise<T> {
    this.pending.add(result);
    // An attempt must see failures even when they settle before the body
    // returns. Keep the errors, not the settled statements or their rows.
    void result.then(
      () => this.pending.delete(result),
      (reason) => {
        const failures = this.failures ??= new Map();
        failures.set(reason, (failures.get(reason) ?? 0) + 1);
        this.pending.delete(result);
      },
    );
    return result;
  }

  private write<T>(
    sql: string,
    values: readonly Value[],
    run: () => Promise<T>,
  ): Promise<T> {
    this.writeRequested = true;
    const admitted = this.beginWrite(sql, values);
    const result = admitted ? admitted.then(run) : run();
    return this.writeFailed
      ? result.catch((error) => {
        this.writeFailed!(error);
        throw error;
      })
      : result;
  }

  async drain(): Promise<{ reason: unknown } | undefined> {
    this.active = false;
    await Promise.allSettled(this.pending);
    const first = this.failures?.keys().next();
    if (first && !first.done) return { reason: first.value };
  }
}

// A logical database capability, safe to retain. Its owner acquires the
// physical file for each operation; only the storage layer owns raw Dbs.
export interface Database {
  readonly path: string;
  tx<T>(
    fn: (connection: Conn) => Promise<T>,
    options?: TxOptions,
  ): Promise<T>;
  query(sql: string, values?: readonly Value[]): Promise<Row[]>;
  execute(sql: string, values?: readonly Value[]): Promise<number>;
  exec(sql: string): Promise<void>;
}

type TxOptions = {
  mode?: BeginMode;
  admit?: CommitCheck;
  readOnly?: true;
  signal?: AbortSignal;
};

export function operations(tx: Database['tx'], path: string): Database {
  return {
    path,
    tx,
    query: (sql, values = []) =>
      tx(
        (conn) => conn.query(sql, values),
        isReadQuery(sql) ? { readOnly: true } : undefined,
      ),
    execute: (sql, values = []) => tx((conn) => conn.execute(sql, values)),
    exec: (sql) => tx((conn) => conn.exec(sql), { mode: 'deferred' }),
  };
}

export class Db {
  readonly gate: Gate;
  private readonly lifetime = crypto.randomUUID();
  private revision = 0n;
  private writers = 0;
  private readonly writeAdmission?: Writers;
  private readonly commitOrder = new CommitOrder();

  /** A process/open-file lifetime and commit revision, not a durable cursor. */
  get stableRevision(): string | undefined {
    if (this.closing || this.closed || this.writers !== 0) return undefined;
    return `${this.lifetime}:${this.revision}`;
  }
  private static readonly openFiles = new Map<string, Promise<Db>>();
  private idle: number[] = [];
  private connections = 0;
  private users = 0;
  private references = 1;
  private closing = false;
  private closed = false;
  private checkpointUnavailable = false;
  private closingTask?: Promise<void>;
  private registration?: Promise<Db>;
  private readonly waiters: SlotWaiter[] = [];
  private readonly openings = new Set<Promise<void>>();
  private usersDrained?: () => void;
  private readonly conflictCounters: ConflictStats = {
    conflicts: 0,
    retries: 0,
    exhausted: 0,
    backoffMs: 0,
  };

  private constructor(
    readonly ffi: Turso,
    readonly path: string,
    private readonly handle: number,
    private checkpointlogbytes: number,
    private readonly admission?: Admission,
    private readonly capacity?: Capacity,
    private readonly privateDatabase = false,
    private readonly scratchOwner?: number,
  ) {
    // Identify the live tenant layout after realPath, not by which logical
    // adapter opened the file. The store-root flock excludes another runtime.
    if (basename(dirname(dirname(path))) === 'tenants') {
      this.writeAdmission = new Writers();
    }
    this.gate = new Gate(
      path,
      checkpointlogbytes,
      (started) => this.checkpoint(started),
      () => this.checkpointEnabled(),
      async () =>
        !!this.capacity && (await ffi.recoveryState(handle)).logMissing,
    );
  }

  setCheckpointLogBytes(bytes: number): void {
    this.gate.setThreshold(bytes);
    this.checkpointlogbytes = bytes;
  }

  private checkpointEnabled(): boolean {
    if (!this.capacity) return true;
    // A staging database has no live checkpoint owner. Its journal
    // is part of the private tree and can survive until publication.
    if (this.privateDatabase || this.checkpointUnavailable) return false;
    const filesystem = this.capacity.checkpointFilesystemFor(this.ffi);
    return !filesystem || !('unavailable' in filesystem);
  }

  private async checkpoint(started: () => void): Promise<Row[] | undefined> {
    const owner = await this.capacity?.checkpointOwner(this.ffi);
    // A deferred probe can settle as unavailable while the gate is drained.
    if (!this.checkpointEnabled()) return;
    if (this.capacity && owner === undefined) return;
    const lease = this.capacity && await this.capacity.tryCheckpoint(
      this.path,
      (await this.ffi.recoveryState(this.handle)).walMissing,
    );
    if (this.capacity && !lease) return;
    let outcome: Parameters<NonNullable<typeof lease>['finish']>[0];
    let backendUnavailable = false;
    let connection: number | undefined;
    // An owned connection is unsafe until the reply or rollback proves
    // that it can be pooled. This also covers a rejected or malformed reply.
    let reusable = !lease;
    let checkpointFailure: { cause: unknown } | undefined;
    try {
      connection = await this.acquire();
      if (!lease) {
        const result = this.ffi.checkpoint(connection, 'TRUNCATE');
        started();
        return await result;
      }
      outcome = 'failed';
      const result = this.ffi.ownedCheckpoint(
        connection,
        owner!,
        lease.bytes,
        lease.createWal,
      );
      started();
      const settled = await result;
      lease.observe(settled.peakBytes);
      if ('refused' in settled || 'unavailable' in settled) {
        if ('unavailable' in settled) {
          backendUnavailable = this.checkpointUnavailable = true;
        }
        outcome = 'refused' in settled ? 'refused' : undefined;
        try {
          await this.ffi.rollback(connection, true);
          reusable = true;
        } catch (error) {
          reusable = false;
          outcome = 'failed';
          throw error;
        }
        return;
      }
      const { rows, error } = settled;
      if (error) {
        const failure = new StoreError(
          error.code,
          error.message,
          error.lastError,
        );
        outcome = failure.storageFull ? 'full' : 'failed';
        try {
          await this.ffi.rollback(connection, true);
          reusable = true;
        } catch (rollback) {
          reusable = false;
          throw new AggregateError(
            [failure, rollback],
            'checkpoint and rollback failed',
          );
        }
        // A settled full attempt defers automatic maintenance like refusal.
        if (failure.storageFull) return;
        throw failure;
      }
      if (!rows.some((row) => Number(row.busy ?? 0) !== 0)) {
        outcome = 'completed';
      } else outcome = undefined;
      reusable = true;
      return rows;
    } catch (error) {
      checkpointFailure = { cause: error };
      throw error;
    } finally {
      try {
        if (connection !== undefined) {
          if (reusable) this.handoffConnection(connection);
          else {
            await this.discardCheckpointConnection(
              connection,
              checkpointFailure,
            );
          }
        }
      } finally {
        lease?.finish(outcome, backendUnavailable);
      }
    }
  }

  private async discardCheckpointConnection(
    connection: number,
    checkpointFailure?: { cause: unknown },
  ): Promise<void> {
    try {
      await this.discardConnection(connection, true);
    } catch (discard) {
      if (!checkpointFailure) throw discard;
      throw new AggregateError(
        [checkpointFailure.cause, discard],
        'checkpoint and connection discard failed',
      );
    }
  }

  private async recycleTransactionConnection(
    handle: number,
    reusable: boolean,
    lease?: NativeReservation,
  ): Promise<void> {
    if (!reusable) {
      await this.discardConnection(handle);
      return;
    }
    try {
      if (lease) await this.ffi.setLimit(handle, NO_GROWTH, 0);
    } catch (reset) {
      try {
        await this.discardConnection(handle);
      } catch (discard) {
        throw new AggregateError(
          [reset, discard],
          'transaction limit reset and connection discard failed',
        );
      }
      throw reset;
    }
    this.handoffConnection(handle);
  }

  static async open(
    ffi: Turso,
    path: string,
    checkpointlogbytes: number,
    admission?: Admission,
    capacity?: Capacity,
    privateDatabase = false,
    scratchOwner?: number,
  ): Promise<Db> {
    path = resolve(path);
    if (path !== databaseFiles(dirname(path)).database) {
      throw new Error('database file must be named data.db');
    }
    try {
      path = await Deno.realPath(path);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      path = join(await Deno.realPath(dirname(path)), basename(path));
    }
    const existing = this.openFiles.get(path);
    if (existing) {
      const db = await existing;
      if (db.closingTask !== undefined) {
        await db.closingTask;
        return await this.open(
          ffi,
          path,
          checkpointlogbytes,
          admission,
          capacity,
          privateDatabase,
          scratchOwner,
        );
      }
      if (
        db.ffi !== ffi ||
        db.privateDatabase !== privateDatabase ||
        db.scratchOwner !== scratchOwner ||
        (admission !== undefined && db.admission !== admission) ||
        (capacity !== undefined && db.capacity !== capacity)
      ) {
        throw new Error('database already owned by another library');
      }
      db.references++;
      return db;
    }
    const opened: Promise<Db> = openNative(
      ffi,
      path,
      capacity,
      scratchOwner,
    ).then(
      async (handle) => {
        const db = new Db(
          ffi,
          path,
          handle,
          checkpointlogbytes,
          admission,
          capacity,
          privateDatabase,
          scratchOwner,
        );
        db.registration = opened;
        try {
          if (capacity && (await ffi.recoveryState(handle)).pending) {
            db.gate.requireCheckpoint();
          }
          const connection = await db.acquire();
          try {
            // File admission owns checkpoints. Native auto-checkpoint runs inside
            // COMMIT, before the gate can drain peers, and makes unrelated begins
            // exhaust their conflict retries while maintenance holds its lock.
            if (!capacity) {
              await ffi.query(
                connection,
                'PRAGMA mvcc_checkpoint_threshold=-1',
              );
            }
          } finally {
            db.handoffConnection(connection);
          }
          return db;
        } catch (error) {
          try {
            await db.shutdown();
          } catch (close) {
            throw new AggregateError(
              [error, close],
              'database setup and close failed',
            );
          }
          throw storageFailure(error);
        }
      },
    );
    this.openFiles.set(path, opened);
    try {
      return await opened;
    } catch (error) {
      if (
        this.openFiles.get(path) === opened && !hasDbCloseError(error)
      ) {
        this.openFiles.delete(path);
      }
      throw error;
    }
  }

  get inUse(): boolean {
    return this.users > 0;
  }

  private releaseUser(): void {
    if (--this.users === 0) this.usersDrained?.();
  }

  private nextSlotWaiter(): SlotWaiter | undefined {
    let waiter: SlotWaiter | undefined;
    while ((waiter = this.waiters.shift()) !== undefined) {
      waiter.detach();
      if (!waiter.signal?.aborted) return waiter;
      waiter.reject(waiter.signal.reason);
    }
  }

  private handoffConnection(connection: number): void {
    const waiter = this.nextSlotWaiter();
    if (waiter) waiter.resolve(connection);
    else this.idle.push(connection);
  }

  private async discardConnection(
    handle: number,
    checkpoint = false,
  ): Promise<void> {
    try {
      await this.ffi.closeConnection(handle, checkpoint);
    } finally {
      this.connections--;
      this.openVacantSlots();
    }
  }

  // A fresh connection may read sqlite_stat1 in its own native transaction.
  private connect(signal?: AbortSignal): Promise<number> {
    return this.commitOrder.shared(
      () => this.ffi.connect(this.handle, !!this.capacity),
      signal,
    );
  }

  private async openConnection(): Promise<void> {
    let connection: number;
    try {
      connection = await this.connect();
    } catch (error) {
      this.connections--;
      this.nextSlotWaiter()?.reject(error);
      return;
    }
    this.handoffConnection(connection);
  }

  private finishOpening(opening: Promise<void>): void {
    this.openings.delete(opening);
    this.openVacantSlots();
  }

  private openVacantSlots(): void {
    while (this.connections < 8 && this.openings.size < this.waiters.length) {
      this.connections++;
      const opening = this.openConnection();
      this.openings.add(opening);
      void opening.then(() => this.finishOpening(opening));
    }
  }

  private queueForConnection(signal?: AbortSignal): Promise<number> {
    const { promise, resolve, reject } = Promise.withResolvers<number>();
    const waiter: SlotWaiter = { signal, resolve, reject, detach };
    const queue = this.waiters;
    function detach(): void {
      signal?.removeEventListener('abort', abort);
    }
    function abort(): void {
      const index = queue.indexOf(waiter);
      if (index < 0) return;
      queue.splice(index, 1);
      reject(signal!.reason);
    }
    queue.push(waiter);
    signal?.addEventListener('abort', abort, { once: true });
    this.openVacantSlots();
    return promise;
  }

  private async acquire(signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    let connection: number | undefined;
    if (!this.waiters.length) {
      connection = this.idle.pop();
      if (connection !== undefined) return connection;
      if (this.connections < 8) {
        // Reserve an unused slot before connecting. This admitted caller is
        // not waiting for another owner to release a slot.
        this.connections++;
        try {
          connection = await this.connect(signal);
        } catch (error) {
          this.connections--;
          this.openVacantSlots();
          throw error;
        }
      }
    }
    connection ??= await this.queueForConnection(signal);
    // Abort can arrive after the grant but before its continuation runs.
    if (signal?.aborted) {
      this.handoffConnection(connection);
      throw signal.reason;
    }
    return connection;
  }

  conflictStats(): ConflictStats {
    return {
      ...this.conflictCounters,
      ...(this.writeAdmission && { fallback: this.writeAdmission.stats() }),
    };
  }

  // A body may run more than once. Use only its Conn and attempt-local
  // values; never perform network I/O, notify listeners, or mutate captured
  // state. Return effects as values and publish them only after tx resolves.
  // Native conflicts and temporarily held capacity retry after rollback. A
  // managed transaction waiting for a grant owns neither slot nor file gate.
  async tx<T>(
    fn: (connection: Conn) => Promise<T>,
    options: TxOptions = {},
  ): Promise<T> {
    if (this.closing || this.closed) {
      throw new Error('database is closing or closed');
    }
    this.users++;
    const held = this.capacity !== undefined && storageHeld();
    // Even a read-only immediate transaction holds native writer ownership.
    const writers = options.readOnly && options.mode !== 'immediate'
      ? undefined
      : this.writeAdmission;
    const signal = options.signal;
    let queued: ReturnType<Writers['enqueue']> | undefined;
    let serialized = false;
    let optimisticConflict = false;
    let committed: { value: T } | undefined;
    function acknowledge(value: T): void {
      committed = { value };
    }
    // Prepared authority and other external prerequisites belong to the
    // caller, outside tx. Order: capacity grant (when needed), writer turn,
    // checkpoint gate, native slot/snapshot, and existing commit admission.
    // No commit/checkpoint fence takes a writer turn. The body uses only Conn.
    const run = async (grant?: NativeReservation) => {
      const turn = await (queued ??
        (serialized ? writers?.enqueue(signal) : writers?.enter(signal)));
      queued = undefined;
      serialized = turn?.exclusive ?? false;
      let promotion: AbortController | undefined;
      try {
        signal?.throwIfAborted();
        const onConflict = turn && !turn.exclusive
          ? () => {
            // Close optimistic admission at the rollback boundary, but keep
            // this turn until native/gate cleanup finishes to prevent overlap.
            promotion = new AbortController();
            const pending = signal
              ? AbortSignal.any([signal, promotion.signal])
              : promotion.signal;
            queued = writers!.enqueue(pending);
            void queued.catch(() => {});
            optimisticConflict = true;
            this.conflictCounters.conflicts++;
            this.conflictCounters.retries++;
          }
          : undefined;
        const result = await this.attempt(
          fn,
          options,
          grant,
          !held,
          onConflict,
          acknowledge,
        );
        if (
          turn?.exclusive && result.kind === 'retry' &&
          result.error instanceof StoreError && result.error.conflict
        ) {
          this.conflictCounters.conflicts++;
          this.conflictCounters.exhausted++;
          throw new StoreConflictError(
            this.path,
            optimisticConflict ? 2 : 1,
            result.error,
          );
        }
        return result;
      } catch (error) {
        // A failed limit reset or other cleanup must not leave an unowned
        // exclusive turn. Cancel the ticket while the old turn still owns it.
        promotion?.abort(error);
        queued = undefined;
        throw error;
      } finally {
        turn?.leave();
      }
    };
    try {
      let budget: ReservationGrowth | undefined;
      for (let attempt = 1;;) {
        const result = await (this.capacity
          ? storageScope(async () => {
            const grant = budget
              ? await reserveNativeWithFallback(
                this.capacity!,
                this.path,
                2,
                budget.requested,
                budget.minimum,
                true,
                signal,
              )
              : undefined;
            try {
              return await withStorageHold(() => run(grant));
            } finally {
              // The attempt normally releases before leaving its file gate;
              // also cover failure before the attempt could enter the gate.
              grant?.release();
            }
          })
          : run());
        if (result.kind === 'committed') return result.value;
        if (queued) {
          // The first attempt has released its native grant, slot and gate.
          budget = undefined;
          continue;
        }
        if (result.kind === 'deferred') {
          budget = result.budget;
          continue;
        }
        const error = result.error;
        if (held && error instanceof StorageBusyError) throw error;
        if (
          error instanceof StoragePressureError &&
          !(error instanceof StorageBusyError)
        ) {
          if (
            attempt < TRANSACTION_ATTEMPTS &&
            await this.capacity?.reclaimAfterFull(this.path)
          ) {
            attempt++;
            continue;
          }
          throw error;
        }
        if (error instanceof StoreError) this.conflictCounters.conflicts++;
        if (attempt === TRANSACTION_ATTEMPTS) {
          if (error instanceof StorageBusyError) throw error;
          this.conflictCounters.exhausted++;
          throw new StoreConflictError(this.path, attempt, error);
        }
        if (error instanceof StoreError) this.conflictCounters.retries++;
        // Equal jitter avoids synchronized writers and caps every wait at 50ms.
        const cap = Math.min(50, 2 ** (attempt - 1));
        const started = performance.now();
        await new Promise((wake) =>
          setTimeout(wake, cap / 2 + Math.random() * cap / 2)
        );
        if (error instanceof StoreError) {
          this.conflictCounters.backoffMs += performance.now() - started;
        }
        attempt++;
      }
    } catch (error) {
      if (!committed) throw error;
      reportStoreFailure(
        'committed transaction cleanup failed for %s',
        this.path,
        error,
      );
      return committed.value;
    } finally {
      this.releaseUser();
    }
  }

  private async attempt<T>(
    fn: (connection: Conn) => Promise<T>,
    options: TxOptions,
    grant: NativeReservation | undefined,
    canDefer: boolean,
    onConflict: (() => void) | undefined,
    acknowledge: (value: T) => void,
  ): Promise<Attempt<T>> {
    await this.gate.enter(options.signal);
    let handle: number | undefined;
    let connection: Conn | undefined;
    let reusable = true;
    let committed = false;
    let writing = false;
    let lease = grant;
    let admission: Promise<void> | undefined;
    try {
      handle = await this.acquire(options.signal);
      const checks = new Set<CommitCheck>();
      let refused: DeferNativeWrite | undefined;
      connection = new Conn(
        this.path,
        this.ffi,
        handle,
        checks,
        (sql, values) => {
          if (options.readOnly) {
            return Promise.reject(
              new TypeError('read-only transaction cannot write'),
            );
          }
          if (!writing) {
            writing = true;
            this.writers++;
          }
          // A read-only attempt starts (and ends) under a zero-growth guard.
          // Only a write-capable statement can book space.
          if (this.capacity) {
            return admission ??= (async () => {
              if (!lease) {
                const bytes = writeFrames(sql, values);
                try {
                  lease = await this.capacity!.tryReserveNative(
                    this.path,
                    2,
                    bytes,
                  );
                } catch (error) {
                  if (canDefer && error instanceof StorageBusyError) {
                    throw new DeferNativeWrite(bytes);
                  }
                  throw error;
                }
              }
              await this.ffi.setLimit(handle!, lease, lease.undoBytes);
            })();
          }
        },
        (error) => {
          const bytes = shortfall(error, lease);
          if (bytes !== undefined) {
            refused = new DeferNativeWrite(
              growReservationBytes(bytes, lease!),
              bytes,
            );
          }
        },
        this.scratchOwner !== undefined && grant === undefined,
      );
      try {
        options.signal?.throwIfAborted();
        if (options.mode === 'immediate') {
          await this.commitOrder.immediate(
            () => this.ffi.begin(handle!, 'immediate'),
            options.signal,
          );
        } else {
          await this.ffi.begin(handle, options.mode ?? 'concurrent');
        }
        if (options.signal) {
          // admit checks now (after BEGIN) and again before COMMIT.
          connection.admit(() => options.signal!.throwIfAborted());
        }
        if (options.admit) connection.admit(options.admit);
        const result = await fn(connection);
        const failed = await connection.drain();
        // A body cannot turn a refused first write into a successful commit
        // by handling its statement error locally.
        await admission;
        if (refused) throw refused;
        if (failed) throw failed.reason;
        const commitNative = this.ffi.commit.bind(this.ffi, handle);
        const finish = (value: T) => {
          acknowledge(value);
          if (writing) this.revision++;
        };
        const checkedCommit = () =>
          commitAdmitted(checks, async function confirmCommit() {
            await commitNative();
            // This is the durable result, even if returning through a permit,
            // recycling the handle or running automatic maintenance fails.
            committed = true;
            finish(result);
          });
        const commit = () =>
          this.commitOrder.shared(checkedCommit, options.signal);
        if (this.admission) {
          await this.admission.run(commit);
        } else {
          await commit();
        }
        return { kind: 'committed', value: result };
      } catch (error) {
        if (committed) throw error;
        // Admission is part of the issued write promise. Drain before any
        // rollback, limit reset or release; a late setLimit must not target
        // a recycled handle. The original body failure owns this outcome.
        await connection.drain();
        try {
          await this.ffi.rollback(handle);
        } catch (rollback) {
          reusable = false;
          const failure = new AggregateError(
            [error, rollback],
            'transaction and rollback failed',
          );
          throw isStoragePressure(error)
            ? new StoragePressureError(failure)
            : failure;
        }
        if (error instanceof DeferNativeWrite) {
          return { kind: 'deferred', budget: error };
        }
        const minimum = shortfall(error, lease);
        if (minimum !== undefined) {
          return {
            kind: 'deferred',
            budget: {
              requested: growReservationBytes(minimum, lease!),
              minimum,
            },
          };
        }
        if (error instanceof StoreError && error.conflict) {
          onConflict?.();
          return { kind: 'retry', error };
        }
        if (error instanceof StorageBusyError) {
          return { kind: 'retry', error };
        }
        if (this.capacity && error instanceof StoreError && error.storageFull) {
          // Only retry a native full outcome known to have rolled back, never
          // a failure reported by maintenance after a successful COMMIT.
          return { kind: 'retry', error: new StoragePressureError(error) };
        }
        throw storageFailure(error);
      }
    } finally {
      if (writing) this.writers--;
      try {
        if (handle !== undefined) {
          await this.recycleTransactionConnection(handle, reusable, lease);
        }
      } finally {
        try {
          lease?.release();
        } finally {
          // Even failed settlement must release the transaction's gate slot.
          await this.gate.leave(committed);
        }
      }
    }
  }

  query(sql: string, values: readonly Value[] = []): Promise<Row[]> {
    return this.tx(
      (connection) => connection.query(sql, values),
      isReadQuery(sql) ? { readOnly: true } : undefined,
    );
  }

  execute(sql: string, values: readonly Value[] = []): Promise<number> {
    return this.tx((connection) => connection.execute(sql, values));
  }

  exec(sql: string): Promise<void> {
    return this.tx((connection) => connection.exec(sql), { mode: 'deferred' });
  }

  // Separate maintenance capability: owns one native read transaction without
  // consuming an ordinary transaction slot or blocking threshold writers.
  async readSnapshot(): Promise<ReadSnapshot> {
    const prepared = await this.prepareReadSnapshot();
    return await prepared.pin();
  }

  private async readDurableWatermarkDirect(): Promise<string> {
    const conn = await this.acquire();
    try {
      const rows = await this.commitOrder.shared(() =>
        this.ffi.query(
          conn,
          "SELECT CAST(v AS TEXT) AS durable FROM __turso_internal_mvcc_meta WHERE k='persistent_tx_ts_max'",
        )
      );
      const durable = rows[0]?.durable;
      if (
        rows.length !== 1 || typeof durable !== 'string' ||
        !/^[0-9]+$/.test(durable)
      ) {
        throw new Error('archive seed watermark unavailable');
      }
      return durable;
    } finally {
      this.handoffConnection(conn);
    }
  }

  async archiveBaseline<T>(
    arm: (read: () => Promise<string>) => Promise<T>,
  ): Promise<{ value: T; release: () => Promise<void> }> {
    if (this.closing || this.closed) {
      throw new Error('database is closing or closed');
    }
    this.users++;
    let releaseGate: (() => void) | undefined;
    let released = false;
    const release = () => {
      if (released) return Promise.resolve();
      released = true;
      try {
        releaseGate?.();
      } finally {
        this.releaseUser();
      }
      return Promise.resolve();
    };
    const RETRY = Symbol('archiveCheckpointRetry');
    let lastDiag = '';
    try {
      for (let attempt = 0; attempt < 50; attempt++) {
        try {
          const frozen = await this.gate.freezeForCheckpoint(async () => {
            let busy = false;
            try {
              const rows = await this.checkpoint(() => {});
              busy = !rows || rows.some((row) => Number(row.busy ?? 0) !== 0);
              if (busy) lastDiag = `rows=${JSON.stringify(rows)}`;
            } catch (error) {
              if (!(error instanceof StoreError) || !error.busy) throw error;
              busy = true;
              lastDiag = `error=${error.message}`;
            }
            if (busy) throw RETRY;
            return await arm(() => this.readDurableWatermarkDirect());
          });
          releaseGate = frozen.release;
          return { value: frozen.value, release };
        } catch (error) {
          if (error !== RETRY) throw error;
          if (attempt < 49) {
            // Gate is now unpaused so any writer holding a Capacity claim can
            // finish and release it before our next checkpoint attempt.
            await new Promise((wake) =>
              setTimeout(wake, Math.min(200, 5 * 2 ** Math.min(attempt, 6)))
            );
          }
        }
      }
      throw new Error(`archive seed checkpoint did not settle (${lastDiag})`);
    } catch (error) {
      await release();
      throw error;
    }
  }

  async retainArchiveBase(): Promise<() => Promise<void>> {
    if (this.closing || this.closed) {
      throw new Error('database is closing or closed');
    }
    this.users++;
    let releaseGate: (() => void) | undefined;
    let released = false;
    const release = () => {
      if (released) return Promise.resolve();
      released = true;
      try {
        releaseGate?.();
      } finally {
        this.releaseUser();
      }
      return Promise.resolve();
    };
    try {
      releaseGate = await this.gate.retain();
      return release;
    } catch (error) {
      await release();
      throw error;
    }
  }

  // Connect and drain existing checkpoints before the whole-store fence. Only
  // BEGIN and its first metadata read belong inside the common cut.
  async prepareReadSnapshot(): Promise<PreparedSnapshot> {
    if (this.closing || this.closed) {
      throw new Error('database is closing or closed');
    }
    this.users++;
    let releaseGate: (() => void) | undefined;
    let handle: number | undefined;
    let released = false;
    let exporting: Promise<void> | undefined;
    let releasing: Promise<void> | undefined;
    let pinned = false;
    const release = () =>
      releasing ??= (async () => {
        released = true;
        try {
          await exporting?.catch(() => undefined);
          if (handle !== undefined) {
            try {
              await this.ffi.rollback(handle);
            } finally {
              await this.ffi.closeConnection(handle);
            }
          }
        } finally {
          releaseGate?.();
          this.releaseUser();
        }
      })();
    try {
      releaseGate = await this.gate.retain();
      handle = await this.connect();
      return {
        pin: async () => {
          if (released || pinned) {
            throw new Error('snapshot is released or already pinned');
          }
          pinned = true;
          try {
            await this.ffi.begin(handle!, 'deferred');
            // BEGIN alone is lazy; this read establishes the actual MVCC cut.
            const schema = await this.ffi.query(
              handle!,
              'SELECT type,name,sql FROM sqlite_schema ORDER BY rowid',
            );
            return {
              export: (destination) => {
                if (released) {
                  return Promise.reject(
                    new Error('snapshot has been released'),
                  );
                }
                if (exporting) {
                  return Promise.reject(
                    new Error('snapshot export already started'),
                  );
                }
                if (resolve(destination) === this.path) {
                  return Promise.reject(
                    new TypeError('backup destination is the source database'),
                  );
                }
                return exporting = withStorageHold(() =>
                  exportSnapshot(
                    this.ffi,
                    handle!,
                    schema,
                    destination,
                    this.capacity,
                    dirname(dirname(this.path)),
                    this.scratchOwner,
                    this.checkpointlogbytes,
                  )
                );
              },
              release,
            };
          } catch (error) {
            await release();
            throw error;
          }
        },
        release,
      };
    } catch (error) {
      try {
        await release();
      } catch (cleanup) {
        throw new AggregateError(
          [error, cleanup],
          'snapshot pin and release failed',
        );
      }
      throw error;
    }
  }

  // Store-owned maintenance, deliberately absent from the logical Database/Conn
  // capability. The gate retains this reader against checkpoint and shutdown.
  async vacuumInto(destination: string): Promise<void> {
    if (this.closing || this.closed) {
      throw new Error('database is closing or closed');
    }
    if (resolve(destination) === this.path) {
      throw new TypeError('backup destination is the source database');
    }
    if (this.capacity) {
      // Managed backups use the logical writer, whose target runs through
      // the same observed IO as our ordinary databases.
      const reader = await this.readSnapshot();
      try {
        await reader.export(destination);
      } finally {
        await reader.release();
      }
      return;
    }
    this.users++;
    let entered = false;
    let handle: number | undefined;
    let staging: string | undefined;
    try {
      await this.gate.enter();
      entered = true;
      handle = await this.acquire();
      staging = await Deno.makeTempDir({
        dir: dirname(dirname(this.path)),
        prefix: '.backup-',
        suffix: '.new',
      });
      await this.ffi.vacuumInto(handle, staging);
      const output = join(staging, 'data.db');
      await Deno.chmod(output, 0o600);
      await publish(this.ffi, output, destination);
    } finally {
      try {
        if (handle !== undefined) {
          try {
            await this.ffi.rollback(handle);
          } finally {
            await this.discardConnection(handle);
          }
        }
      } finally {
        try {
          try {
            if (staging !== undefined) {
              await Deno.remove(staging, { recursive: true });
            }
          } finally {
            if (entered) await this.gate.leave(false);
          }
        } finally {
          this.releaseUser();
        }
      }
    }
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.closingTask) return this.closingTask;
    if (this.references > 1) {
      this.references--;
      return Promise.resolve();
    }
    this.closing = true;
    this.closingTask = this.shutdown();
    return this.closingTask;
  }

  private async shutdown(): Promise<void> {
    try {
      // Refuse the slot queue, but let admitted work that already owns other
      // capabilities finish (e.g. a snapshot entering the gate or a checkpoint).
      const error = new Error('database is closing or closed');
      for (const waiter of this.waiters.splice(0)) {
        waiter.detach();
        waiter.reject(error);
      }
      if (this.users) {
        await new Promise<void>((wake) => this.usersDrained = wake);
        this.usersDrained = undefined;
      }
      // An aborted/rejected waiter may have left a native open in flight.
      await Promise.all(this.openings);
      while (this.idle.length) {
        await this.ffi.closeConnection(this.idle[this.idle.length - 1]);
        this.idle.pop();
        this.connections--;
      }
      await this.ffi.closeFile(this.handle, !!this.capacity);
      this.capacity?.refresh(
        this.path,
        this.path + '-log',
        this.path + '-wal',
        dirname(this.path),
      );
    } catch (error) {
      throw new DbCloseError(this.path, error);
    }
    this.closed = true;
    if (
      this.registration !== undefined &&
      Db.openFiles.get(this.path) === this.registration
    ) {
      Db.openFiles.delete(this.path);
    }
  }
}
