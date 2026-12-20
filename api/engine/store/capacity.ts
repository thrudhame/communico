import { lstat, realpath, stat, statfs } from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  storageHeld,
  storageHold,
  withStorageHold,
} from '#engine/store/holds.ts';
import { type BigIntStats, lstatSync, statfsSync } from 'node:fs';
import { dirname, join, relative, resolve, SEPARATOR } from '@std/path';
import { abortable } from '#engine/net/abort.ts';
import type { CheckpointFilesystem, ScratchEvent, Turso } from './ffi.ts';
import type { StartupPermit } from './scratch-call-scope.ts';
import {
  type Allocation,
  CapacityLedger,
  contains,
} from './capacity-ledger.ts';
import {
  StorageBusyError,
  storageFailure,
  StoragePressureError,
} from './pressure.ts';

type Space = {
  device: string | number;
  totalBytes: number;
  freeBytes: number;
  freeInodes: number | null;
  blockSize: number;
};

export type CapacityProbe = (path: string) => Space | Promise<Space>;
type QuotaProbe = (path: string) => Promise<boolean>;

type Claim = {
  device: string;
  bytes: number;
  inodes: number;
  paths: Set<string>;
};
type ScratchRoot = {
  path: string;
  runtime: bigint;
  bounded: boolean;
  retired: boolean;
  allocation: Allocation;
  bytes: number;
  inodes: number;
  pending?: { bytes: number; inodes: number };
  active?: PromiseWithResolvers<void>;
  uncertain: boolean;
};
type NativeFrame = { offset: number; length: number };
type ClaimMode = 'ordinary' | 'live' | 'startup-probe' | 'checkpoint-probe';
type Footprint = {
  bytes: number;
  inodes: number;
  metadataBlocks: number;
  files?: readonly number[];
  frames?: readonly NativeFrame[];
  undo?: boolean;
  native?: boolean;
};
type CacheBlob = {
  accessedMs: number;
  unleased(): boolean;
  removed(): void;
};
type RegisteredBlob = CacheBlob & { inode: bigint; device: string };
type Reclaimable = {
  path: string;
  device: string;
  bytes: number;
  blob: RegisteredBlob;
};
export type Reservation = {
  track(...paths: string[]): void;
  release(): void;
};
export type NativeReservation = Reservation & {
  blockSize: number;
  bytes: number;
  undoBytes: number;
  creates: number;
};

async function physicalSpace(path: string, device: string): Promise<Space> {
  return spaceFromStat(await statfs(path, { bigint: true }), device);
}

function spaceFromStat(
  fs: {
    blocks: bigint;
    bsize: bigint;
    bavail: bigint;
    files: bigint;
    ffree: bigint;
  },
  device: string,
): Space {
  return {
    device,
    totalBytes: Number(fs.blocks * fs.bsize),
    freeBytes: Number(fs.bavail * fs.bsize),
    freeInodes: fs.files === 0n ? null : Number(fs.ffree),
    blockSize: Number(fs.bsize),
  };
}

type CheckpointFailure = 'full' | 'refused' | 'failed';
type CheckpointStore = {
  root: string;
  owner: number;
  backend?: CheckpointFilesystem;
  pressure?: 'refused' | 'full';
  qualifying?: Promise<CheckpointFilesystem>;
};
type CheckpointClaim = {
  bytes: number;
  createWal: boolean;
  observe(peakBytes: number): void;
  finish(
    outcome?: CheckpointFailure | 'completed',
    unavailable?: boolean,
  ): void;
};

type FilesystemCapacity = {
  device: string;
  totalBytes: number;
  freeBytes: number | null;
  freeInodes: number | null;
  budgetBytes: number | null;
  usedBytes: number;
  reservedBytes: number;
  protectedBytes: number;
  reclaimableBytes: number;
  quotaBackstop: boolean;
  filesystemFull: boolean;
  checkpoint: {
    active: boolean;
    overshootBytes: number;
    peakOvershootBytes: number;
    retainedWalBytes: number;
    refused: boolean;
    unavailable: boolean;
  };
};

const STALE_ALLOCATION_SAMPLE = Symbol('stale allocation sample');
const STALE_SCRATCH_SAMPLE = Symbol('stale scratch sample');

/** Unlike a durable claim, this syscall can settle without any caller hold. */
class ScratchBusyError extends StorageBusyError {}

export function mayWaitForStorage(
  guarded: boolean,
  error: unknown,
): error is StorageBusyError {
  return error instanceof StorageBusyError && (!guarded || error.checkpoint);
}

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function nonnegative(...values: number[]): boolean {
  return values.every((n) => Number.isSafeInteger(n) && n >= 0);
}

/** The facade's capacity inventory is keyed by filesystem, not by root. */
export class Capacity {
  private readonly startup = new AsyncLocalStorage<{ active: boolean }>();
  private lane: Promise<unknown> = Promise.resolve();
  private readonly fifo = new Set<() => void>();
  private readonly releaseWaiters = new Set<() => void>();
  private readonly claims = new Set<Claim>();
  private readonly claimsByDevice = new Map<string, Claim>();
  private reserved = 0;
  private ledger = new CapacityLedger();
  private readonly locations = new Map<
    string,
    Awaited<ReturnType<typeof ancestor>>
  >();
  private rootPaths: readonly string[] = [];
  private initialized?: Promise<void>;
  private scanning?: Promise<
    Awaited<ReturnType<Capacity['inventory']>> & { scratchEpoch: number }
  >;
  private changes?: Set<string>;
  private settlementFailure?: { cause: unknown };
  private readonly cache = new Map<string, RegisteredBlob>();
  private released = Promise.withResolvers<void>();
  private allocationEpoch = 0;
  private checkpointActive?: {
    device?: string;
    bytes: number;
    inodes: number;
    peakOvershootBytes: number;
    paths: string[];
  };
  private readonly checkpointPeaks = new Map<string, number>();
  private readonly checkpointFailures = new Map<string, {
    device: string;
    outcome?: CheckpointFailure;
    unavailable?: boolean;
  }>();
  private readonly scratchOwners = new Map<string, ScratchRoot>();
  private scratchEpoch = 0;
  private readonly scratchDeviceEpochs = new Map<string, number>();
  private scratchPeakBytes = 0;
  private scratchPeakUncertain = false;
  private readonly checkpointStores = new Map<Turso, CheckpointStore>();

  constructor(
    private readonly roots: readonly string[],
    private budget?: number | null,
    private readonly probe?: CapacityProbe,
    private readonly probeSpaceSync?: (path: string) => Space,
  ) {}

  setBudget(budget?: number | null): void {
    this.budget = budget;
    this.notifyRelease();
  }

  /** Bounded, awaited recovery may exceed an explicit software budget. Physical
   * grants, native bounds, and accounting stay in force. Revoke the permit even
   * from detached descendants when the startup call returns. */
  async duringStartup<T>(recover: () => Promise<T>): Promise<T> {
    if (typeof this.budget !== 'number') return await recover();
    const permit = { active: true };
    try {
      return await this.startup.run(permit, recover);
    } finally {
      permit.active = false;
    }
  }

  readonly startupPermit = (): StartupPermit | undefined => {
    const permit = this.startup.getStore();
    return permit?.active ? permit : undefined;
  };

  initialize(): Promise<void> {
    return this.initialized ??= (async () => {
      const roots = await Promise.all(this.roots.map(ancestor));
      this.rootPaths = roots.map((at) => at.target);
      for (const root of roots) this.locations.set(root.target, root);
      this.ledger = (await this.inventory()).ledger;
    })();
  }

  accountedBytes(): number {
    return this.ledger.total + this.scratchUsed();
  }

  private managed(path: string): boolean {
    return this.rootPaths.some((root) => contains(root, path));
  }

  private path(path: string): string {
    path = resolve(path);
    for (let i = 0; i < this.roots.length; i++) {
      const root = resolve(this.roots[i]);
      if (contains(root, path)) {
        return resolve(this.rootPaths[i], relative(root, path));
      }
    }
    return path;
  }

  /** Settle the bounded set of files/parents the operation could mutate.
   * Settlement is synchronous so another grant sees either the reservation
   * or the allocated bytes, never a gap between the two. */
  refresh(...paths: string[]): void {
    this.refreshPaths(new Set(paths));
  }

  private refreshPaths(paths: Iterable<string>): void {
    for (const input of paths) {
      const path = this.path(input);
      if (!this.managed(path) || this.scratchOwnerAt(path)) continue;
      this.changes?.add(path);
      try {
        this.ledger.set(path, observeAllocation(this.ledger, path));
      } catch (error) {
        this.settlementFailure = { cause: error };
      }
    }
  }

  private requireSettledAllocation(device?: string): void {
    if (this.settlementFailure) {
      throw new StoragePressureError(this.settlementFailure.cause);
    }
    if (device !== undefined && this.scratchUncertain(device)) {
      throw new StoragePressureError(new Error('scratch allocation uncertain'));
    }
  }

  async remove(path: string, options?: Deno.RemoveOptions): Promise<void> {
    await this.initialize();
    path = this.path(path);
    const affected = options?.recursive
      ? [...this.ledger.paths.keys()].filter((key) => contains(path, key))
      : [path];
    affected.push(dirname(path));
    try {
      await Deno.remove(path, options);
      this.retireCheckpointFailures(path, options?.recursive ?? false);
    } finally {
      this.refreshPaths(affected);
    }
  }

  private retireCheckpointFailures(path: string, recursive: boolean): void {
    if (!recursive) {
      this.checkpointFailures.delete(path);
      return;
    }
    for (const database of this.checkpointFailures.keys()) {
      if (contains(path, database)) this.checkpointFailures.delete(database);
    }
  }

  /** Account for an owned rename without reading its descendants again. */
  moved(source: string, destination: string): void {
    source = this.path(source);
    destination = this.path(destination);
    const entries = this.ledger.paths.get(source)?.directory
      ? [...this.ledger.paths].filter(([key]) => contains(source, key))
      : [...this.ledger.paths].filter(([key]) => key === source);
    for (const [key] of entries) {
      const to = resolve(destination, relative(source, key));
      this.changes?.add(key);
      this.changes?.add(to);
      if (this.managed(to)) this.ledger.move(key, to);
      else this.ledger.set(key);
    }
    this.refresh(source, destination, dirname(source), dirname(destination));
  }

  private async reconcile() {
    await this.initialize();
    return await (this.scanning ??= (async () => {
      const scratchEpoch = this.scratchEpoch;
      // Neither this walk nor a paused observer holds the admission lane.
      // Grants register mutation paths at admission and again at settlement;
      // retain those entries from the live ledger rather than installing a
      // stale scan (or charging a partly written file as well as its grant).
      const changed = this.changes = new Set<string>();
      const scan = this.ledger.beginScan();
      for (const claim of this.claims) {
        for (const path of claim.paths) changed.add(path);
      }
      for (const path of this.checkpointActive?.paths ?? []) changed.add(path);
      for (const path of this.scratchOwners.keys()) changed.add(path);
      const priorFailure = this.settlementFailure;
      try {
        const fresh = await this.inventory();
        scan.merge(fresh.ledger, changed);
        for (const key of fresh.ledger.paths.keys()) {
          const owned = this.scratchOwnerAt(key);
          if (owned && owned.path !== key) fresh.ledger.set(key);
        }
        this.observeCheckpointStatus(fresh);
        this.ledger = fresh.ledger;
        this.observeUsage(fresh.filesystems);
        if (this.settlementFailure === priorFailure) {
          this.settlementFailure = undefined;
        }
        return { ...fresh, scratchEpoch };
      } finally {
        scan.close();
        this.changes = undefined;
        this.scanning = undefined;
      }
    })());
  }

  private notifyRelease(scratch = false): void {
    if (!scratch) ++this.allocationEpoch;
    this.released.resolve();
    this.released = Promise.withResolvers<void>();
    for (const wake of this.releaseWaiters) wake();
    this.releaseWaiters.clear();
  }

  private observeUsage(filesystems: FilesystemCapacity[]): void {
    const reclaimable = new Map<string, number>();
    for (const entry of this.reclaimable()) {
      reclaimable.set(
        entry.device,
        (reclaimable.get(entry.device) ?? 0) + entry.bytes,
      );
    }
    for (const disk of filesystems) {
      disk.usedBytes = this.used(disk.device);
      disk.reclaimableBytes = reclaimable.get(disk.device) ?? 0;
      disk.protectedBytes = disk.usedBytes - disk.reclaimableBytes;
    }
  }

  private async waitForRelease(released: Promise<void>, signal?: AbortSignal) {
    if (!signal) return await released;
    signal.throwIfAborted();
    if (released !== this.released.promise) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.releaseWaiters.add(resolve);
    try {
      await abortable(signal, () => promise);
    } finally {
      this.releaseWaiters.delete(resolve);
    }
  }

  /** Register an empty, exclusively owned directory before exposing its IO. */
  async registerScratchRoot(input: string, runtime: bigint, bounded = true) {
    await this.initialize();
    const path = this.path(input);
    if (!this.managed(path)) {
      throw new Error('scratch root is outside capacity');
    }
    const location = await ancestor(path);
    const space = await this.space(location);
    const entry = lstatSync(path, { bigint: true });
    if (
      location.path !== path || !entry.isDirectory() ||
      String(entry.dev) !== location.device ||
      !Deno.readDirSync(path)[Symbol.iterator]().next().done
    ) throw new Error('scratch registration requires an empty owned directory');
    for (const owner of this.scratchOwners.values()) {
      if (owner.retired && owner.path === path) continue;
      if (contains(owner.path, path) || contains(path, owner.path)) {
        throw new Error('scratch root already owned');
      }
      if (!owner.retired && owner.runtime !== runtime) {
        throw new Error('scratch owners do not share the native runtime');
      }
    }
    const root: ScratchRoot = {
      path,
      runtime,
      bounded,
      retired: false,
      allocation: allocation(entry, String(space.device)),
      bytes: 0,
      inodes: 0,
      uncertain: false,
    };
    if (!bounded) this.markScratchBestEffort();
    this.scratchOwners.set(path, root);
    this.advanceScratchEpoch(root);
    this.changes?.add(path);
    this.ledger.set(path, { ...root.allocation });
    for (const known of this.ledger.paths.keys()) {
      if (known !== path && contains(path, known)) {
        this.changes?.add(known);
        this.ledger.set(known);
      }
    }
    return {
      notify: (event: ScratchEvent, softwareBudgetExempt = false) =>
        this.scratchEvent(root, event, softwareBudgetExempt),
      release: () => this.releaseScratchRoot(root),
    };
  }

  markScratchBestEffort(): void {
    this.scratchPeakUncertain = true;
  }

  private scratchUncertain(device: string): boolean {
    return [...this.scratchOwners.values()].some((root) =>
      root.bounded && root.uncertain &&
      (typeof this.budget === 'number' || root.allocation.device === device)
    );
  }

  // Called only once the Store lock has closed, after the final native sample.
  // Known cleanup residuals stay charged; a subsequent lock owner can sweep
  // and replace this retired registration after proving the directory empty.
  private releaseScratchRoot(root: ScratchRoot): void {
    if (root.retired) return;
    root.retired = true;
    if (root.active) this.uncertainScratch(root);
    if (!root.bytes && !root.inodes && !root.pending && !root.uncertain) {
      this.scratchOwners.delete(root.path);
    }
    this.finishScratchBracket(root);
  }

  private scratchOwnerAt(path: string): ScratchRoot | undefined {
    for (const owner of this.scratchOwners.values()) {
      if (contains(owner.path, path)) return owner;
    }
  }

  private scratchUsed(device?: string): number {
    let bytes = 0;
    for (const root of this.scratchOwners.values()) {
      if (device === undefined || root.allocation.device === device) {
        bytes += root.bytes;
      }
    }
    return bytes;
  }

  private used(device: string): number {
    return this.ledger.used(device) + this.scratchUsed(device);
  }

  private scratchReserved(device?: string) {
    let bytes = 0;
    let inodes = 0;
    for (const root of this.scratchOwners.values()) {
      if (
        root.pending &&
        (device === undefined || root.allocation.device === device)
      ) {
        bytes += root.pending.bytes;
        inodes += root.pending.inodes;
      }
    }
    return { bytes, inodes };
  }

  private budgetRemaining(
    space: Space,
    device: string,
    softwareBudgetExempt: boolean,
  ): number {
    if (softwareBudgetExempt || this.budget === null) return Infinity;
    if (typeof this.budget === 'number') {
      return this.budget - this.accountedBytes();
    }
    return Math.floor(space.totalBytes * 0.99) - this.used(device);
  }

  private scratchAdmission(
    root: ScratchRoot,
    bytes: number,
    inodes: number,
    softwareBudgetExempt: boolean,
  ) {
    if (root.active || root.uncertain || !nonnegative(bytes, inodes)) {
      return false;
    }
    if (!root.bounded) return true;
    if (bytes === 0 && inodes === 0) return true;
    const { path, allocation } = root;
    if (this.settlementFailure || this.scratchUncertain(allocation.device)) {
      return false;
    }
    const entry = lstatSync(path, { bigint: true });
    if (
      !entry.isDirectory() || entry.ino !== allocation.inode ||
      String(entry.dev) !== allocation.physicalDevice
    ) return false;
    const device = allocation.device;
    const checkpoint = this.checkpointActive;
    if (checkpoint && checkpoint.device === undefined) return false;
    const local = this.claimsByDevice.get(device);
    const sameDevice = checkpoint?.device === device ? checkpoint : undefined;
    const scratch = this.scratchReserved(device);
    const space = this.probeSpaceSync?.(path) ?? spaceFromStat(
      statfsSync(path, { bigint: true }),
      allocation.physicalDevice,
    );
    if (
      String(space.device) !==
        (this.probeSpaceSync ? device : allocation.physicalDevice)
    ) {
      return false;
    }
    const explicit = typeof this.budget === 'number';
    const reserved = explicit
      ? this.reserved + this.scratchReserved().bytes + (checkpoint?.bytes ?? 0)
      : (local?.bytes ?? 0) + scratch.bytes + (sameDevice?.bytes ?? 0);
    return bytes <=
        this.budgetRemaining(space, device, softwareBudgetExempt) - reserved &&
      bytes <= space.freeBytes - (local?.bytes ?? 0) - scratch.bytes -
          (sameDevice?.bytes ?? 0) &&
      inodes <= (space.freeInodes ?? Infinity) - (local?.inodes ?? 0) -
          scratch.inodes - (sameDevice?.inodes ?? 0);
  }

  private scratchEvent(
    root: ScratchRoot,
    event: ScratchEvent,
    softwareBudgetExempt: boolean,
  ): boolean {
    if (root.retired) return false;
    let settled = true;
    switch (event.kind) {
      case 'admit': {
        const bytes = Number(event.bytes);
        if (
          !this.scratchAdmission(
            root,
            bytes,
            event.inodes,
            softwareBudgetExempt,
          )
        ) {
          return false;
        }
        if (root.bounded) root.pending = { bytes, inodes: event.inodes };
        root.active = Promise.withResolvers<void>();
        this.advanceScratchEpoch(root);
        return true;
      }
      case 'cleanup':
        root.active ??= Promise.withResolvers<void>();
        this.advanceScratchEpoch(root);
        return true;
      case 'uncertain':
        this.uncertainScratch(root);
        break;
      case 'settle': {
        settled = this.settleScratch(root, event);
        if (!settled) this.uncertainScratch(root);
        if (!root.uncertain) root.pending = undefined;
        break;
      }
    }
    this.finishScratchBracket(root);
    return settled;
  }

  private uncertainScratch(root: ScratchRoot): void {
    root.uncertain = true;
    this.markScratchBestEffort();
  }

  private settleScratch(
    root: ScratchRoot,
    event: Extract<ScratchEvent, { kind: 'settle' }>,
  ): boolean {
    const scratch = Number(event.scratch);
    const parent = Number(event.root);
    const creations = Number(event.inodes);
    const bytes = root.bytes + scratch;
    const ordinary = root.allocation.bytes + parent;
    const inodes = root.inodes + creations;
    if (!nonnegative(bytes, ordinary, inodes)) return false;
    root.bytes = bytes;
    root.inodes = inodes;
    root.allocation.bytes = ordinary;
    this.changes?.add(root.path);
    this.ledger.set(root.path, { ...root.allocation });
    this.scratchPeakBytes = Math.max(this.scratchPeakBytes, this.scratchUsed());
    const pending = root.pending;
    return !pending || root.uncertain ||
      (Math.max(0, scratch) + Math.max(0, parent) <= pending.bytes &&
        creations <= pending.inodes);
  }

  private advanceScratchEpoch(root: ScratchRoot): void {
    this.scratchDeviceEpochs.set(root.allocation.device, ++this.scratchEpoch);
  }

  private finishScratchBracket(root: ScratchRoot): void {
    this.advanceScratchEpoch(root);
    root.active?.resolve();
    root.active = undefined;
    this.notifyRelease(true);
  }

  private activeScratch(device: string): Promise<void> | undefined {
    for (const root of this.scratchOwners.values()) {
      if (root.allocation.device === device && root.active) {
        return root.active.promise;
      }
    }
  }

  private stableScratchSample(epoch: number, device: string): boolean {
    return !this.activeScratch(device) &&
      (this.scratchDeviceEpochs.get(device) ?? 0) <= epoch;
  }

  /** The cache owner registers committed, replaceable blobs, never staging. */
  registerCacheBlob(path: string, blob: CacheBlob): () => void {
    const file = lstatSync(path, { bigint: true });
    const registered = Object.assign(blob, {
      inode: file.ino,
      device: String(file.dev),
    });
    this.cache.set(path, registered);
    return () => {
      if (this.cache.get(path) === registered) this.cache.delete(path);
    };
  }

  private oldest(blobs: Reclaimable[]): Reclaimable[] {
    return blobs.sort((a, b) =>
      a.blob.accessedMs - b.blob.accessedMs ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    );
  }

  private reclaimable(): Reclaimable[] {
    return this.oldest([...this.cache].flatMap(([path, blob]) => {
      const entry = this.ledger.paths.get(path);
      return entry && entry.inode === blob.inode &&
          entry.physicalDevice === blob.device && !entry.directory &&
          !entry.symlink && blob.unleased() &&
          // Removing another name can leave this alias with a stale nlink.
          (entry.links === 1n || this.singleCacheLink(path, blob))
        ? [{
          path,
          blob,
          device: entry.device,
          bytes: entry.bytes,
        }]
        : [];
    }));
  }

  private singleCacheLink(path: string, blob: RegisteredBlob): boolean {
    try {
      const file = lstatSync(path, { bigint: true });
      return file.isFile() && file.nlink === 1n && file.ino === blob.inode &&
        String(file.dev) === blob.device;
    } catch (error) {
      if (
        missing(error) || (error instanceof Error && 'code' in error &&
          (error.code === 'EACCES' || error.code === 'EPERM'))
      ) return false;
      throw storageFailure(error);
    }
  }

  private evict(entry: Reclaimable): boolean {
    // No await between checking the serving lease/identity and unlinking.
    // This path cannot take the cache lane or write its DB: the reservation
    // may itself be for a cache index transaction, with the disk full.
    const { path, blob } = entry;
    if (this.cache.get(path) !== blob || !blob.unleased()) return false;
    try {
      if (!this.singleCacheLink(path, blob)) return false;
      Deno.removeSync(path);
    } catch (error) {
      if (
        missing(error) || error instanceof Deno.errors.NotFound ||
        error instanceof Deno.errors.PermissionDenied ||
        (error instanceof Error && 'code' in error && error.code === 'EROFS') ||
        storageFailure(error) instanceof StoragePressureError
      ) return false;
      throw storageFailure(error);
    }
    this.cache.delete(path);
    this.refresh(path, dirname(path));
    blob.removed();
    return true;
  }

  private async space(
    at: Awaited<ReturnType<typeof ancestor>>,
  ): Promise<Space> {
    return await (this.probe?.(at.target) ?? physicalSpace(at.path, at.device));
  }

  /** Claim the entire footprint, including metadata blocks, before writing. */
  reserve(
    path: string,
    footprint: { bytes: number; inodes: number; metadataBlocks: number },
  ): Promise<Reservation> {
    return this.claim(path, footprint);
  }

  /** The estimate determines this attempt's ceiling, not a transaction limit. */
  reserveNative(
    path: string,
    creates: number,
    bytes: number | readonly NativeFrame[],
    undo = true,
    signal?: AbortSignal,
  ): Promise<NativeReservation> {
    return this.claim(
      path,
      nativeFootprint(creates, bytes, undo),
      false,
      signal,
    );
  }

  /** Speculative grants can resample settled scratch without joining the FIFO. */
  tryReserveNativeOnce(
    path: string,
    creates: number,
    bytes: number,
    undo = true,
    signal?: AbortSignal,
  ): Promise<NativeReservation> {
    return this.tryClaim(
      path,
      nativeFootprint(creates, bytes, undo),
      false,
      storageHold(),
      signal,
    );
  }

  /** A live transaction may try once, but may only queue after rollback. */
  tryReserveNative(
    path: string,
    creates: number,
    bytes: number,
  ): Promise<NativeReservation> {
    return this.claimOnce(
      path,
      nativeFootprint(creates, bytes, true),
      false,
      storageHold(),
      undefined,
      'live',
    );
  }

  get checkpointFilesystem(): CheckpointFilesystem | undefined {
    if (this.checkpointStores.size === 1) {
      return this.checkpointStores.values().next().value?.backend;
    }
    return undefined;
  }

  checkpointFilesystemFor(ffi: Turso): CheckpointFilesystem | undefined {
    return this.checkpointStores.get(ffi)?.backend;
  }

  releaseCheckpointFilesystem(ffi: Turso): void {
    this.checkpointStores.delete(ffi);
  }

  async prepareCheckpointFilesystem(
    root: string,
    ffi: Turso,
    owner: number,
  ): Promise<CheckpointFilesystem> {
    const store = { root, owner };
    this.checkpointStores.set(ffi, store);
    return await this.qualifyCheckpointFilesystem(store, ffi, 'startup-probe');
  }

  private qualifyCheckpointFilesystem(
    store: CheckpointStore,
    ffi: Turso,
    mode: 'startup-probe' | 'checkpoint-probe',
  ): Promise<CheckpointFilesystem> {
    return store.qualifying ??= this.probeCheckpointFilesystem(store, ffi, mode)
      .finally(function releaseQualification() {
        store.qualifying = undefined;
      });
  }

  private async probeCheckpointFilesystem(
    store: CheckpointStore,
    ffi: Turso,
    mode: 'startup-probe' | 'checkpoint-probe',
  ): Promise<CheckpointFilesystem> {
    const plan = await ffi.checkpointFilesystem(store.owner);
    if (!('plan' in plan)) {
      return this.setCheckpointProbeResult(
        store,
        plan,
        'deferred' in plan ? 'full' : undefined,
      );
    }
    let lease: Reservation;
    try {
      // The unnamed inode is invisible to inventory until close. A real claim
      // covers the data allocation and the normal single native inode charge.
      // Optional qualification must not use startup's software-budget bypass.
      lease = await this.claimOnce(
        store.root,
        nativeFootprint(1, plan.bytes, false),
        false,
        storageHold(),
        undefined,
        mode,
      );
    } catch (error) {
      if (!(error instanceof StoragePressureError)) throw error;
      return this.setCheckpointProbeResult(
        store,
        { deferred: error.message },
        error instanceof StorageBusyError ? store.pressure : 'refused',
      );
    }
    try {
      const result = await ffi.checkpointFilesystem(store.owner, plan.plan);
      if ('plan' in result) {
        throw new Error('native checkpoint probe did not run');
      }
      return this.setCheckpointProbeResult(
        store,
        result,
        'deferred' in result ? 'full' : undefined,
      );
    } finally {
      lease.release();
    }
  }

  private setCheckpointProbeResult(
    store: CheckpointStore,
    result: CheckpointFilesystem,
    pressure: 'refused' | 'full' | undefined,
  ): CheckpointFilesystem {
    store.pressure = pressure;
    return store.backend = result;
  }

  async checkpointOwner(ffi: Turso): Promise<number | undefined> {
    const store = this.checkpointStores.get(ffi);
    if (!store) return;
    if (store.backend && 'deferred' in store.backend) {
      await this.qualifyCheckpointFilesystem(store, ffi, 'checkpoint-probe');
    }
    if (store.backend && 'deferred' in store.backend) return;
    return store.owner;
  }

  private async claim(
    path: string,
    footprint: Footprint,
    publication = false,
    signal?: AbortSignal,
  ): Promise<NativeReservation> {
    const guarded = storageHeld();
    const hold = storageHold();
    const attempt = () =>
      this.tryClaim(path, footprint, publication, hold, signal);
    let release: Promise<void>;
    try {
      return await attempt();
    } catch (error) {
      signal?.throwIfAborted();
      if (!mayWaitForStorage(guarded, error)) throw error;
      release = error.released;
    }
    // A guarded claim may wait for the checkpoint, but an ordinary FIFO
    // predecessor can still need caller-held resources after it finishes.
    const ready = guarded ? undefined : Promise.withResolvers<void>();
    if (ready) {
      this.fifo.add(ready.resolve);
      if (this.fifo.size === 1) ready.resolve();
    }
    try {
      if (ready) await abortable(signal, () => ready.promise);
      for (;;) {
        await this.waitForRelease(release, signal);
        try {
          return await attempt();
        } catch (error) {
          if (!mayWaitForStorage(guarded, error)) throw error;
          release = error.released;
        }
      }
    } finally {
      if (ready) {
        const head = this.fifo.values().next().value === ready.resolve;
        this.fifo.delete(ready.resolve);
        if (head) this.fifo.values().next().value?.();
      }
    }
  }

  private async tryClaim(
    path: string,
    footprint: Footprint,
    publication: boolean,
    hold: () => () => void,
    signal?: AbortSignal,
  ): Promise<NativeReservation> {
    let syncScratchRetry = false;
    for (;;) {
      try {
        return await this.claimOnce(
          path,
          footprint,
          publication,
          hold,
          signal,
          'ordinary',
          syncScratchRetry,
        );
      } catch (error) {
        const scratch = error === STALE_SCRATCH_SAMPLE ||
          error instanceof ScratchBusyError;
        if (publication && scratch) {
          // An async destination probe cannot validate through same-device
          // scratch churn. Let the operator retry instead of spinning or
          // falling back to a blocking read on an external mount.
          throw new StoragePressureError(
            error,
            'Publication headroom changed during sampling',
          );
        }
        if (error instanceof ScratchBusyError) {
          // The bracket does not depend on callers releasing transactions
          // or grants. Even guarded claims can await it outside the lane.
          await abortable(signal, () => error.released);
        } else if (!scratch && error !== STALE_ALLOCATION_SAMPLE) throw error;
        // Take a new turn behind other claims with a fresh physical sample.
        // Only managed scratch contention needs a synchronous read to avoid
        // overlapping native callbacks again. Publication probes can hit
        // an operator's external mount and must never block the JS thread.
        syncScratchRetry = scratch && (!this.probe || !!this.probeSpaceSync);
      }
    }
  }

  private claimOnce(
    path: string,
    footprint: Footprint,
    publication: boolean,
    hold: () => () => void,
    signal?: AbortSignal,
    mode: ClaimMode = 'ordinary',
    syncScratchRetry = false,
  ): Promise<NativeReservation> {
    const startup = this.startup.getStore();
    const result = this.lane.then(async () => {
      signal?.throwIfAborted();
      await this.initialize();
      this.requireSettledAllocation();
      const busy = (checkpoint = false) =>
        new StorageBusyError(this.released.promise, checkpoint);
      if (this.checkpointActive) throw busy(true);
      if (
        [
          footprint.bytes,
          footprint.inodes,
          footprint.metadataBlocks,
          ...(footprint.files ?? []),
          ...(footprint.frames ?? []).flatMap((
            { offset, length },
          ) => [offset, length]),
        ]
          .some((n) => !Number.isSafeInteger(n) || n < 0)
      ) {
        throw new RangeError('invalid storage footprint');
      }
      path = this.path(path);
      const managed = this.managed(path);
      if (!publication && !managed) {
        throw new Error('reservation outside capacity roots');
      }
      const at = this.ledger.location(path);
      const root = this.rootPaths.find((root) => contains(root, path));
      const location = at
        ? { path: at.path, device: at.allocation.device }
        : (root && this.locations.get(root)) || await ancestor(path);
      function sampleEpoch(capacity: Capacity) {
        return {
          scratchEpoch: capacity.scratchEpoch,
          epoch: capacity.allocationEpoch,
        };
      }
      const readSync = () =>
        this.probeSpaceSync?.(path) ?? spaceFromStat(
          statfsSync(location.path, { bigint: true }),
          location.device,
        );
      const readAsync = () =>
        this.probe?.(path) ?? physicalSpace(location.path, location.device);
      const validate = (
        sampled: ReturnType<typeof sampleEpoch>,
        space: Space,
      ): void => {
        signal?.throwIfAborted();
        if (this.checkpointActive) throw busy(true);
        if (mode === 'checkpoint-probe' && this.claims.size !== 0) throw busy();
        const device = String(space.device);
        this.requireSettledAllocation(device);
        const scratch = this.activeScratch(device);
        if (scratch) throw new ScratchBusyError(scratch);
        const scratchChanged = !this.stableScratchSample(
          sampled.scratchEpoch,
          device,
        );
        if (sampled.epoch !== this.allocationEpoch || scratchChanged) {
          if (mode !== 'ordinary') throw busy();
          throw scratchChanged ? STALE_SCRATCH_SAMPLE : STALE_ALLOCATION_SAMPLE;
        }
      };
      const explicit = typeof this.budget === 'number';
      // Releases may change both free space and unsettled claims during a
      // probe. Compare its epoch in the same turn that decides admission.
      let observed = sampleEpoch(this);
      let space = syncScratchRetry ? readSync() : await readAsync();
      validate(observed, space);
      const { blockSize } = space;
      const device = String(space.device);
      const metadata = footprint.metadataBlocks * blockSize;
      const work = [footprint.bytes, ...(footprint.files ?? [])].reduce(
        (sum, size) => sum + Math.ceil(size / blockSize) * blockSize,
        0,
      ) + (footprint.frames ?? []).reduce(
        (sum, { offset, length }) =>
          sum +
          Math.ceil((offset % blockSize + length) / blockSize) * blockSize,
        0,
      );
      const undoBytes = footprint.undo ? work : 0;
      const data = work + undoBytes;
      const needs = data + metadata;
      const budgetRemaining = () =>
        this.budgetRemaining(
          space,
          device,
          startup?.active === true && !publication &&
            (mode === 'ordinary' || mode === 'live'),
        );
      let budgetLeft = budgetRemaining();
      let inodesLeft = space.freeInodes ?? Infinity;
      let inodes = footprint.inodes - inodesLeft;
      let physical = needs - space.freeBytes;
      let software = needs - budgetLeft;
      if (this.checkpointActive) throw busy(true);
      let local = this.claimsByDevice.get(device);
      if (physical > 0 || software > 0 || inodes > 0) {
        if (mode === 'startup-probe') throw new StoragePressureError();
        const eligible = this.reclaimable().filter((entry) =>
          mode !== 'checkpoint-probe' || entry.device === device
        );
        const here = eligible.filter((entry) => entry.device === device);
        const blocks = (entries: Reclaimable[]) =>
          entries.reduce((sum, entry) => sum + entry.bytes, 0);
        // An impossible request must not empty the cache as a side effect.
        const reclaimBytes = blocks(here);
        if (
          physical > reclaimBytes + (local?.bytes ?? 0) ||
          inodes > here.length + (local?.inodes ?? 0) ||
          software > blocks(explicit ? eligible : here)
        ) {
          throw new StoragePressureError();
        }
        if (physical > reclaimBytes || inodes > here.length) throw busy();
        for (const entry of eligible) {
          if (
            !((entry.device === device && (physical > 0 || inodes > 0)) ||
              ((explicit || entry.device === device) && software > 0))
          ) continue;
          if (!this.evict(entry)) continue;
          if (entry.device === device) {
            physical -= entry.bytes;
            inodes--;
          }
          if (explicit || entry.device === device) software -= entry.bytes;
          if (physical <= 0 && software <= 0 && inodes <= 0) break;
        }
        observed = sampleEpoch(this);
        space = syncScratchRetry ? readSync() : await readAsync();
        validate(observed, space);
        if (String(space.device) !== device) throw new StoragePressureError();
        local = this.claimsByDevice.get(device);
        budgetLeft = budgetRemaining();
        inodesLeft = space.freeInodes ?? Infinity;
        if (this.checkpointActive) throw busy(true);
        if (
          needs > Math.min(space.freeBytes, budgetLeft) ||
          footprint.inodes > inodesLeft
        ) {
          if (
            needs <=
              Math.min(space.freeBytes + (local?.bytes ?? 0), budgetLeft) &&
            footprint.inodes <= inodesLeft + (local?.inodes ?? 0)
          ) throw busy();
          throw new StoragePressureError();
        }
      }
      const available = Math.min(
        space.freeBytes - (local?.bytes ?? 0),
        budgetLeft -
          (explicit
            ? this.reserved + this.scratchReserved().bytes
            : local?.bytes ?? 0),
      );
      if (this.checkpointActive) throw busy(true);
      if (
        needs > available ||
        footprint.inodes > inodesLeft - (local?.inodes ?? 0)
      ) {
        throw busy();
      }
      const paths = new Set([path, dirname(path)]);
      if (footprint.native) {
        paths.add(path + '-log');
        paths.add(path + '-wal');
      }
      const claim: Claim = {
        device,
        bytes: needs,
        inodes: footprint.inodes,
        paths,
      };
      const unhold = hold();
      this.claims.add(claim);
      this.reserved += needs;
      const totals = this.claimsByDevice.get(device) ??
        { device, bytes: 0, inodes: 0, paths: new Set<string>() };
      totals.bytes += needs;
      totals.inodes += footprint.inodes;
      this.claimsByDevice.set(device, totals);
      const track = (...inputs: string[]) => {
        for (const input of inputs) {
          const key = this.path(input);
          paths.add(key);
          paths.add(dirname(key));
          this.changes?.add(key);
          this.changes?.add(dirname(key));
        }
      };
      for (const key of paths) this.changes?.add(key);
      return {
        track,
        release: () => {
          if (this.claims.delete(claim)) {
            try {
              this.refreshPaths(paths);
            } finally {
              this.reserved -= needs;
              totals.bytes -= needs;
              totals.inodes -= footprint.inodes;
              if (!totals.bytes && !totals.inodes) {
                this.claimsByDevice.delete(device);
              }
              unhold();
              this.notifyRelease();
            }
          }
        },
        blockSize,
        bytes: data,
        undoBytes,
        creates: footprint.inodes,
      };
    });
    this.lane = result.catch(() => {});
    return result;
  }

  // Only publication can target an operator-managed location. Its temporary
  // duplicate still competes with every other grant until publish or cleanup.
  reservePublication(
    path: string,
    inodes: number,
    files: readonly number[],
  ): Promise<Reservation> {
    return this.claim(path, {
      bytes: 0,
      inodes,
      metadataBlocks: 8 + inodes * 5,
      files,
    }, true);
  }

  reserveStaging(
    path: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<Reservation> {
    // One private inode; leave room for both directory entries (create and
    // publication rename) and their directory index updates.
    return this.claim(
      path,
      {
        bytes: maxBytes,
        inodes: 1,
        metadataBlocks: 8,
      },
      false,
      signal,
    );
  }

  async withMetadata<T>(
    path: string,
    inodes: number,
    write: (lease: Reservation) => Promise<T>,
  ): Promise<T> {
    // Reserve the inode and worst-case directory entry/index updates. Rename
    // also needs destination metadata even when it moves no file payload.
    const lease = await this.reserve(path, {
      bytes: 0,
      inodes,
      metadataBlocks: 8,
    });
    try {
      return await withStorageHold(() => write(lease));
    } catch (error) {
      throw storageFailure(error);
    } finally {
      lease.release();
    }
  }

  async ensureDirectory(path: string, mode?: number): Promise<void> {
    const target = resolve(path);
    const at = await ancestor(target);
    if (at.original === target) return;
    const parts = relative(at.original, target).split(SEPARATOR);
    // Claim all missing components before recursive mkdir can create any.
    const lease = await this.reserve(target, {
      bytes: 0,
      inodes: parts.length,
      metadataBlocks: parts.length * 5,
    });
    for (let path = target; path !== at.original; path = dirname(path)) {
      lease.track(path);
    }
    try {
      await Deno.mkdir(target, { recursive: true, mode });
    } catch (error) {
      throw storageFailure(error);
    } finally {
      lease.release();
    }
  }

  /** Native work discovers its footprint only as it writes. Reclaim only
   * after rollback and release of its reservation, never inside Turso IO. */
  reclaimAfterFull(path: string): Promise<boolean> {
    const startup = this.startup.getStore();
    const result = this.lane.then(async () => {
      await this.initialize();
      if (this.checkpointActive || this.cache.size === 0) return false;
      const device = this.ledger.location(this.path(path))?.allocation.device;
      return this.reclaimable().some((entry) =>
        (entry.device === device ||
          (!startup?.active && typeof this.budget === 'number')) &&
        this.evict(entry)
      );
    });
    this.lane = result.catch(() => {});
    return result;
  }

  private reclaimAfterCheckpointPressure(
    database: string,
    device: string,
  ): boolean {
    const outcome = this.checkpointFailures.get(database)?.outcome;
    if (outcome !== 'full' && outcome !== 'refused') return false;
    return this.reclaimable().some((entry) =>
      entry.device === device && this.evict(entry)
    );
  }

  /** Never wait here: the file gate already has ordinary transactions paused. */
  async tryCheckpoint(
    path: string,
    walMissing = false,
  ): Promise<CheckpointClaim | undefined> {
    // Never wait for a claim while its writer may be waiting on this file gate.
    if (this.checkpointActive || this.claims.size !== 0) return;
    const wal = path + '-wal';
    const paths = [path, path + '-log', wal, dirname(path)];
    const active: NonNullable<Capacity['checkpointActive']> = {
      peakOvershootBytes: 0,
      bytes: 0,
      inodes: 0,
      paths,
    };
    this.checkpointActive = active;
    for (const file of paths) this.changes?.add(file);
    const claim = this.lane.then(
      async (): Promise<CheckpointClaim | undefined> => {
        await this.initialize();
        this.requireSettledAllocation();
        const database = this.path(path);
        const location = await ancestor(path);
        let space: Space;
        let reclaimed = false;
        for (;;) {
          const epoch = this.scratchEpoch;
          space = await this.space(location);
          const device = String(space.device);
          this.requireSettledAllocation(device);
          // This lane already holds the database gate. Defer instead of
          // waiting for a scratch operation or chasing unstable samples.
          if (!this.stableScratchSample(epoch, device)) return;
          if (
            reclaimed ||
            !this.reclaimAfterCheckpointPressure(database, device)
          ) break;
          reclaimed = true;
          this.notifyRelease();
        }
        const device = active.device = String(space.device);
        this.refreshPaths(paths);
        this.requireSettledAllocation(device);
        const budget = this.budget === null
          ? Infinity
          : this.budget ?? Math.floor(space.totalBytes * 0.99);
        const dbBytes = paths.slice(0, 3).reduce(
          (total, file) =>
            total + (this.ledger.paths.get(this.path(file))?.bytes ?? 0),
          0,
        );
        const explicit = typeof this.budget === 'number';
        const used = explicit ? this.accountedBytes() : this.used(device);
        const pending = explicit ? this.scratchReserved().bytes : 0;
        if ((space.freeInodes ?? Infinity) === 0) {
          this.checkpointFailures.set(database, { device, outcome: 'refused' });
          return;
        }
        active.bytes = Math.floor(
          Math.max(0, Math.min(space.freeBytes, budget - used - pending)),
        );
        const walMetadata = nativeFootprint(1, 0, false).metadataBlocks *
          space.blockSize;
        const createWal = walMissing && active.bytes >= walMetadata;
        active.inodes = Number(createWal);
        return {
          // Keep the full claim through settlement, but the same bytes cannot
          // cover both creating the WAL and writing its ranges.
          bytes: active.bytes - (createWal ? walMetadata : 0),
          createWal,
          observe: (peak) => {
            active.peakOvershootBytes = Math.max(
              active.peakOvershootBytes,
              used - dbBytes + peak - budget,
            );
          },
          finish: (outcome, unavailable) => {
            if (this.checkpointActive !== active) return;
            if (outcome === 'completed') {
              this.checkpointFailures.delete(database);
            } else if (outcome || unavailable) {
              this.checkpointFailures.set(database, {
                device,
                outcome,
                unavailable,
              });
            }
            try {
              this.refreshPaths(paths);
              this.checkpointPeaks.set(device, active.peakOvershootBytes);
            } finally {
              this.checkpointActive = undefined;
              this.notifyRelease();
              void this.reconcile().catch(() => {});
            }
          },
        };
      },
    );
    this.lane = claim.catch(() => {});
    let result: Awaited<typeof claim> = undefined;
    try {
      return result = await claim;
    } finally {
      if (!result) {
        this.checkpointActive = undefined;
        this.notifyRelease();
      }
    }
  }

  private observeCheckpointStatus(
    { filesystems, ledger }: {
      filesystems: FilesystemCapacity[];
      ledger: CapacityLedger;
    },
  ): void {
    // The merged inventory excludes allocations already discarded. The active
    // attempt can still have transient backing not charged to the settled
    // ledger; sample only the paths that attempt owns, without installing them.
    const active = this.checkpointActive;
    const observations = new Map<string, Allocation | undefined>();
    for (const input of active?.paths ?? []) {
      const path = this.path(input);
      if (this.managed(path)) {
        observations.set(path, observeAllocation(ledger, path));
      }
    }
    const byDevice = new Map(filesystems.map((disk) => [disk.device, disk]));
    for (const disk of filesystems) {
      disk.checkpoint.retainedWalBytes = 0;
      disk.checkpoint.refused = false;
      disk.checkpoint.unavailable = false;
      const attempt = active?.device === disk.device ? active : undefined;
      disk.reservedBytes = (this.claimsByDevice.get(disk.device)?.bytes ?? 0) +
        (attempt?.bytes ?? 0) + this.scratchReserved(disk.device).bytes;
      disk.checkpoint.active = attempt !== undefined;
      const device = typeof this.budget === 'number' ? undefined : disk.device;
      const overshoot = attempt
        ? Math.max(
          0,
          ledger.observedUsed(observations, device) -
            (disk.budgetBytes ?? Infinity),
        )
        : 0;
      if (attempt) {
        attempt.peakOvershootBytes = Math.max(
          attempt.peakOvershootBytes,
          overshoot,
        );
      }
      disk.checkpoint.overshootBytes = overshoot;
      disk.checkpoint.peakOvershootBytes = Math.max(
        attempt?.peakOvershootBytes ?? this.checkpointPeaks.get(disk.device) ??
          0,
        overshoot,
      );
    }
    for (const { root, backend, pressure } of this.checkpointStores.values()) {
      const device = ledger.location(this.path(root))?.allocation.device;
      const disk = device && byDevice.get(device);
      if (disk) {
        if (pressure === 'full') disk.filesystemFull = true;
        if (pressure === 'refused') {
          disk.checkpoint.refused = true;
        }
        if (backend && 'unavailable' in backend) {
          disk.checkpoint.unavailable = true;
        }
      }
    }
    for (
      const [database, { device, outcome, unavailable }] of this
        .checkpointFailures
    ) {
      const disk = byDevice.get(device);
      if (!disk) continue;
      if (outcome === 'full') disk.filesystemFull = true;
      if (outcome === 'refused') disk.checkpoint.refused = true;
      if (unavailable) disk.checkpoint.unavailable = true;
      // Already counted once in protectedBytes by the ordinary inventory.
      disk.checkpoint.retainedWalBytes += allocated(database + '-wal');
    }
  }

  private async inventory(quotaPaths?: Map<FilesystemCapacity, string>) {
    const ledger = new CapacityLedger();
    const filesystems = new Map<string, FilesystemCapacity>();
    const targets = new Map<FilesystemCapacity, string>();
    const seen = new Set<string>();
    const filesystem = (
      space: Space,
      at: Awaited<ReturnType<typeof ancestor>>,
    ) => {
      const device = String(space.device);
      const known = filesystems.get(device);
      if (known) return known;
      const disk: FilesystemCapacity = {
        device,
        totalBytes: space.totalBytes,
        freeBytes: space.freeBytes,
        freeInodes: space.freeInodes,
        budgetBytes: this.budget === null
          ? null
          : this.budget ?? Math.floor(space.totalBytes * 0.99),
        usedBytes: 0,
        reservedBytes: 0,
        protectedBytes: 0,
        reclaimableBytes: 0,
        quotaBackstop: false,
        filesystemFull: space.freeBytes === 0 || space.freeInodes === 0,
        checkpoint: {
          active: false,
          overshootBytes: 0,
          peakOvershootBytes: 0,
          retainedWalBytes: 0,
          refused: false,
          unavailable: false,
        },
      };
      filesystems.set(device, disk);
      targets.set(disk, at.target);
      quotaPaths?.set(disk, at.path);
      return disk;
    };
    const visit = async (
      path: string,
      parent: FilesystemCapacity,
      parentDevice: string,
    ) => {
      try {
        const owner = this.scratchOwnerAt(path);
        if (owner && owner.path !== path) return;
        const entry = await lstat(path, { bigint: true });
        const device = String(entry.dev);
        const identity = `${device}:${entry.ino}`;
        // Never follow entries that link out of a managed root. The inode's
        // allocation belongs to the parent even when its target is elsewhere.
        const at = { path, device, original: path, target: path };
        const disk = entry.isSymbolicLink() || device === parentDevice
          ? parent
          : filesystem(await this.space(at), at);
        if (owner) {
          ledger.set(path, { ...owner.allocation });
          return;
        }
        ledger.set(path, allocation(entry, disk.device));
        if (seen.has(identity)) return;
        seen.add(identity);
        if (entry.isDirectory()) {
          for await (const child of Deno.readDir(path)) {
            await visit(
              join(path, child.name),
              disk,
              device,
            );
          }
        }
      } catch (error) {
        if (!missing(error) && !(error instanceof Deno.errors.NotFound)) {
          throw error;
        }
      }
    };
    for (const root of this.roots) {
      const at = await ancestor(root);
      const disk = filesystem(await this.space(at), at);
      // A missing root may allocate on its ancestor's filesystem, but does
      // not include the ancestor's existing data in the facade inventory.
      if (at.original === resolve(root)) await visit(at.path, disk, at.device);
    }
    return { filesystems: [...filesystems.values()], ledger, targets };
  }

  async status(probeQuota?: QuotaProbe) {
    const fresh = await this.reconcile();
    // The inventory scan is shared, but status enrichment is request local.
    const filesystems = fresh.filesystems.map(function copyFilesystem(disk) {
      return { ...disk, checkpoint: { ...disk.checkpoint } };
    });
    const targets = fresh.filesystems.map((disk) => fresh.targets.get(disk)!);
    if (probeQuota) {
      await Promise.all(filesystems.map(async (disk) => {
        const path = [...this.ledger.paths].find(([, entry]) =>
          entry.device === disk.device
        )?.[0] ?? this.rootPaths[0];
        disk.quotaBackstop = await probeQuota(path);
      }));
    }
    const sampled = this.scratchOwners.size > 0 ||
        this.scratchEpoch !== fresh.scratchEpoch
      ? await this.sampleStatusSpace(targets)
      : undefined;
    const uncertainSpace = this.projectStatusSpace(filesystems, sampled);
    // Final capacity fields and scratch totals share one synchronous turn.
    this.observeUsage(filesystems);
    this.observeCheckpointStatus({ filesystems, ledger: this.ledger });
    return {
      filesystems,
      overBudgetBytes: typeof this.budget === 'number'
        ? Math.max(
          0,
          filesystems.reduce((sum, disk) => sum + disk.usedBytes, 0) -
            this.budget,
        )
        : filesystems.reduce(
          (sum, disk) =>
            sum + Math.max(0, disk.usedBytes - (disk.budgetBytes ?? Infinity)),
          0,
        ),
      scratch: {
        currentBytes: this.scratchUsed(),
        peakBytes: this.scratchPeakBytes,
        observedPeakBytes: this.scratchPeakBytes,
        ...(this.scratchPeakUncertain || uncertainSpace
          ? { accountingUncertain: true }
          : {}),
      },
    };
  }

  private async sampleStatusSpace(targets: string[]) {
    const epoch = this.scratchEpoch;
    const spaces = await Promise.all(
      targets.map(async (target) => await this.space(await ancestor(target))),
    );
    return { epoch, spaces };
  }

  private projectStatusSpace(
    filesystems: FilesystemCapacity[],
    sampled?: Awaited<ReturnType<Capacity['sampleStatusSpace']>>,
  ): boolean {
    let uncertain = false;
    for (const [i, disk] of filesystems.entries()) {
      if (sampled) {
        const space = sampled.spaces[i];
        const stable = String(space.device) === disk.device &&
          this.stableScratchSample(sampled.epoch, disk.device);
        uncertain ||= !stable;
        disk.freeBytes = stable ? space.freeBytes : null;
        disk.freeInodes = stable ? space.freeInodes : null;
      }
      disk.filesystemFull = disk.freeBytes === 0 || disk.freeInodes === 0;
    }
    return uncertain;
  }
}

function observeAllocation(
  ledger: CapacityLedger,
  path: string,
): Allocation | undefined {
  try {
    const entry = lstatSync(path, { bigint: true });
    const location = ledger.location(dirname(path));
    const physicalDevice = String(entry.dev);
    const existing = ledger.paths.get(path);
    const device = existing?.physicalDevice === physicalDevice
      ? existing.device
      : location?.allocation.physicalDevice === physicalDevice
      ? location.allocation.device
      : physicalDevice;
    return allocation(entry, device);
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
}

function allocation(entry: BigIntStats, device: string): Allocation {
  return {
    device,
    physicalDevice: String(entry.dev),
    inode: entry.ino,
    bytes: Number(entry.blocks * 512n),
    links: entry.nlink,
    directory: entry.isDirectory(),
    symlink: entry.isSymbolicLink(),
  };
}

function nativeFootprint(
  creates: number,
  bytes: number | readonly NativeFrame[],
  undo: boolean,
): Footprint {
  return {
    bytes: typeof bytes === 'number' ? bytes : 0,
    frames: typeof bytes === 'number' ? undefined : bytes,
    inodes: creates,
    metadataBlocks: creates * 5,
    undo,
    native: true,
  };
}

async function ancestor(target: string) {
  target = resolve(target);
  for (let original = target;;) {
    try {
      const path = await realpath(original);
      return {
        original,
        path,
        target: resolve(path, relative(original, target)),
        device: String((await stat(path, { bigint: true })).dev),
      };
    } catch (error) {
      const parent = dirname(original);
      if (!missing(error) || original === parent) throw error;
      original = parent;
    }
  }
}

function allocated(path: string): number {
  try {
    return Number(lstatSync(path, { bigint: true }).blocks * 512n);
  } catch (error) {
    if (missing(error)) return 0;
    throw error;
  }
}
