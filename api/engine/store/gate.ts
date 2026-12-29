// api/engine/store/gate.ts — admission belongs to the file, including readers.
// The committing transaction releases its slot before waiting for the barrier.
import { type Row, StoreError } from '#engine/store/ffi.ts';
import { dirname } from '@std/path';
import { databaseFiles } from '#engine/store/layout.ts';
import { waitForAvailability } from '#engine/store/availability.ts';
import { reportStoreFailure } from '#engine/store/diagnostics.ts';

export type GateStats = {
  active: number;
  closed: boolean;
  checkpointing: boolean;
  transactions: number;
  commits: number;
  barriers: number;
  completed: number;
  exhausted: number;
  retries: number;
  pauseMs: number;
  lastLogBytes: number;
};

function checkedThreshold(threshold: number): number {
  if (!Number.isSafeInteger(threshold) || threshold < 1) {
    throw new TypeError('checkpointlogbytes must be a positive safe integer');
  }
  return threshold;
}

export class Gate extends EventTarget {
  private _threshold: number;
  private active = 0;
  private paused = false;
  private checkpointing = false;
  private retained = 0;
  private retryCheckpoint = false;
  private waiters: (() => void)[] = [];
  private retainedWaiters: (() => void)[] = [];
  private drained?: () => void;
  private barrier?: Promise<void>;
  private readonly counters = {
    transactions: 0,
    commits: 0,
    barriers: 0,
    completed: 0,
    exhausted: 0,
    retries: 0,
    pauseMs: 0,
    lastLogBytes: 0,
  };

  constructor(
    readonly path: string,
    threshold: number,
    private readonly checkpoint: (
      started: () => void,
    ) => Promise<Row[] | undefined>,
    private readonly checkpointEnabled: () => boolean = () => true,
    private readonly optionalLogMissing: () => Promise<boolean> = () =>
      Promise.resolve(false),
  ) {
    super();
    this._threshold = checkedThreshold(threshold);
  }

  get threshold(): number {
    return this._threshold;
  }

  setThreshold(threshold: number): void {
    this._threshold = checkedThreshold(threshold);
  }

  stats(): GateStats {
    return {
      ...this.counters,
      active: this.active,
      closed: this.paused,
      checkpointing: this.checkpointing,
    };
  }

  requireCheckpoint(): void {
    this.retryCheckpoint = true;
  }

  async enter(signal?: AbortSignal): Promise<void> {
    while (this.paused) {
      await waitForAvailability(this.waiters, signal);
    }
    signal?.throwIfAborted();
    this.active++;
    this.counters.transactions++;
  }

  // A backup snapshot prevents checkpoint initiation, not transaction admission.
  // Unlike an ordinary reader it must never make a committing writer wait for
  // the complete export. Native auto-checkpoint is disabled by the Db owner.
  async retain(): Promise<() => void> {
    while (this.paused) {
      await new Promise<void>((wake) => this.waiters.push(wake));
    }
    this.retained++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.retained--;
      if (this.retained === 0) {
        for (const wake of this.retainedWaiters.splice(0)) wake();
      }
    };
  }

  // Briefly pause new transactions, drain active ones, run fn while the file is
  // quiet (for checkpoint + watermark read), and retain the checkpoint freeze
  // BEFORE unpausing so live writers resume immediately without mutating data.db.
  async freezeForCheckpoint<T>(
    fn: () => Promise<T>,
  ): Promise<{ value: T; release: () => void }> {
    while (this.paused || this.barrier || this.retained > 0) {
      if (this.barrier) {
        await this.barrier;
      } else if (this.paused) {
        await new Promise<void>((wake) => this.waiters.push(wake));
      } else if (this.retained > 0) {
        await new Promise<void>((wake) => this.retainedWaiters.push(wake));
      }
    }
    this.paused = true;
    try {
      if (this.active) {
        await new Promise<void>((wake) => this.drained = wake);
      }
      const value = await fn();
      this.retained++;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this.retained--;
        if (this.retained === 0) {
          for (const wake of this.retainedWaiters.splice(0)) wake();
        }
      };
      return { value, release };
    } finally {
      this.paused = false;
      for (const wake of this.waiters.splice(0)) wake();
    }
  }

  async leave(committed: boolean): Promise<void> {
    if (this.active < 1) throw new Error('unbalanced file gate');
    this.active--;
    if (this.active === 0) {
      this.drained?.();
      this.drained = undefined;
    }
    if (!committed) return;
    this.counters.commits++;
    // Automatic maintenance may delay acknowledgement, but cannot change it.
    try {
      await this.checkpointAfterCommit();
    } catch (error) {
      this.reportCheckpointFailure(error);
    }
  }

  private async checkpointAfterCommit(): Promise<void> {
    // Check every commit, including read-only ones: query SQL can return rows
    // while writing (RETURNING). No SQL-text guesses can bypass maintenance.
    if (this.retained || this.paused) return;
    if (this.barrier) return await this.barrier;
    if (!this.checkpointEnabled()) return;
    if (!this.retryCheckpoint && await this.logBytes() < this.threshold) return;
    // retain() or freezeForCheckpoint() can have acquired ownership while stat
    // was in flight.
    if (this.retained || this.paused) return;
    if (this.barrier) return await this.barrier;
    if (!this.checkpointEnabled()) return;
    this.paused = true;
    // Publish the shared barrier before even synchronous setup can finish it.
    this.barrier = Promise.resolve().then(() => this.maintain()).catch(
      (error) => {
        // The barrier is shared; report its failure once, not per commit.
        this.reportCheckpointFailure(error);
      },
    );
    await this.barrier;
  }

  private reportCheckpointFailure(error: unknown): void {
    reportStoreFailure('automatic checkpoint failed for %s', this.path, error);
  }

  private async logBytes(): Promise<number> {
    const path = databaseFiles(dirname(this.path)).log;
    const measure = async () =>
      (await Deno.stat(path).catch((error) => {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }))?.size;
    const size = await measure();
    if (size !== undefined) return size;
    if (await this.optionalLogMissing()) return 0;
    // A concurrent admitted writer may have created the log between stat and
    // the native check. Once materialized, absence is no longer optional.
    const recheck = await measure();
    if (recheck !== undefined) return recheck;
    throw new StoreError(
      14,
      `expected MVCC logical log missing: ${path}`,
      'Turso sidecar naming mismatch',
    );
  }

  private async maintain(): Promise<void> {
    let start: number | undefined;
    this.counters.barriers++;
    try {
      start = performance.now();
      this.dispatchEvent(new Event('barrier'));
      if (this.active) await new Promise<void>((wake) => this.drained = wake);
      for (let attempt = 0; attempt < 50; attempt++) {
        let busy = false;
        try {
          const rows = await this.checkpoint(() => {
            this.checkpointing = true;
            this.dispatchEvent(new Event('checkpoint'));
          });
          if (rows === undefined) {
            this.retryCheckpoint = true;
            return;
          }
          busy = rows.some((row) => Number(row.busy ?? 0) !== 0);
        } catch (error) {
          if (!(error instanceof StoreError) || !error.busy) throw error;
          busy = true;
        } finally {
          this.checkpointing = false;
          this.dispatchEvent(new Event('checkpointend'));
        }
        if (!busy) {
          this.retryCheckpoint = false;
          this.counters.completed++;
          this.counters.lastLogBytes = await this.logBytes();
          return;
        }
        if (attempt < 49) {
          this.counters.retries++;
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(200, 5 * 2 ** Math.min(attempt, 6)))
          );
        }
      }
      this.counters.exhausted++;
    } finally {
      this.paused = false;
      this.barrier = undefined;
      try {
        if (start !== undefined) {
          this.counters.pauseMs += performance.now() - start;
        }
        this.dispatchEvent(new Event('open'));
      } finally {
        for (const wake of this.waiters.splice(0)) wake();
      }
    }
  }
}
