// api/engine/store/ffi.ts — the sole native boundary. Replies are owned JSON;
// every call (including free) runs off the JavaScript thread.
import type { BuildInfo } from '#engine/store/build.ts';
import { ScratchCallScope, type StartupPermit } from './scratch-call-scope.ts';

export type Value = null | string | number | Uint8Array;
export type Row = Record<string, Value>;
export type BeginMode = 'deferred' | 'immediate' | 'concurrent';
export type CheckpointMode = 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE';

export class StoreError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly lastError: string,
    readonly requiredWriteBytes?: number,
    readonly openNeedsAllocation = false,
    readonly osErrno?: number,
  ) {
    super(message);
    this.name = 'StoreError';
  }

  get busy(): boolean {
    return (this.code & 255) === 5;
  }

  get conflict(): boolean {
    // At the qualified pin the Rust SDK exposes WriteWriteConflict through
    // its generic Error variant. Match that exact reply, never arbitrary SQL
    // errors containing words such as "busy" or "conflict".
    return this.busy || (this.code === 1 &&
      this.message === 'Write-write conflict' &&
      this.lastError === 'Error("Write-write conflict")');
  }

  get storageFull(): boolean {
    return (this.code & 255) === 13 ||
      (this.code === 10 &&
        /^IoError\((StorageFull|QuotaExceeded), /.test(this.lastError));
  }
}

type OwnedCheckpoint =
  & { peakBytes: number }
  & (
    | { rows: Row[]; error?: never }
    | {
      rows?: never;
      error: { code: number; message: string; lastError: string };
    }
    | { refused: true }
    | { unavailable: string }
  );

export type CheckpointFilesystem =
  | { allocationUnit: number; inPlace: boolean; preparedNoCow: boolean }
  | { unavailable: string }
  | { deferred: string };

type CheckpointFilesystemPlan = { bytes: number; plan: string };

export type ScratchEvent =
  | { kind: 'admit'; bytes: bigint; inodes: number }
  | { kind: 'settle'; scratch: bigint; root: bigint; inodes: bigint }
  | { kind: 'uncertain' }
  | { kind: 'cleanup' };
type ScratchNotify = (
  event: ScratchEvent,
  softwareBudgetExempt?: boolean,
) => boolean;
type OpenCeiling = { blockSize: number; bytes: number; creates?: number };

const scratchCallback = {
  parameters: ['u32', 'u64', 'u32', 'i64', 'i64', 'i64'],
  result: 'bool',
} as const;

function notifyScratch(notify: ScratchNotify) {
  return (
    phase: number,
    bytes: bigint,
    inodes: number,
    scratch: bigint,
    root: bigint,
    delta: bigint,
  ) => {
    try {
      switch (phase) {
        case 0:
          return notify({ kind: 'admit', bytes, inodes });
        case 1:
          return notify({ kind: 'settle', scratch, root, inodes: delta });
        case 2:
          return notify({ kind: 'uncertain' });
        case 3:
          return notify({ kind: 'cleanup' });
        default:
          return false;
      }
    } catch {
      // Never unwind across the ABI. Native turns denial into typed pressure,
      // and follows a failed settlement with an uncertainty notification.
      return false;
    }
  };
}

const definitions = {
  ffi_archive: {
    parameters: ['buffer'],
    result: 'pointer',
    nonblocking: true,
    optional: true,
  },
  ffi_open: { parameters: ['buffer'], result: 'pointer', nonblocking: true },
  ffi_open_store: {
    parameters: ['buffer', 'u64', 'u64', 'u32', 'u32', 'bool'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_store_scratch: {
    parameters: ['u32', 'function', 'bool'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_store_scratch_geometry: {
    parameters: ['u32'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_store_scratch_runtime: { parameters: [], result: 'u64' },
  ffi_open_existing: {
    parameters: ['buffer'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_recovery_state: {
    parameters: ['u32'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_quota_enforced: {
    parameters: ['buffer'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_checkpoint_filesystem_probe: {
    parameters: ['u32', 'buffer'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_open_bounded: {
    parameters: ['buffer', 'u64', 'u64', 'u32'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_connect: { parameters: ['u32'], result: 'pointer', nonblocking: true },
  ffi_connect_bounded: {
    parameters: ['u32'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_set_limit: {
    parameters: ['u32', 'u64', 'u64', 'u64', 'u32'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_exec: {
    parameters: ['u32', 'buffer'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_vacuum_into: {
    parameters: ['u32', 'buffer'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_rename_noreplace: {
    parameters: ['buffer', 'buffer'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_lock_store: {
    parameters: ['buffer', 'buffer'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_execute: {
    parameters: ['u32', 'buffer', 'buffer'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_query: {
    parameters: ['u32', 'buffer', 'buffer'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_begin: {
    parameters: ['u32', 'u32'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_commit: { parameters: ['u32'], result: 'pointer', nonblocking: true },
  ffi_rollback: {
    parameters: ['u32', 'bool'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_checkpoint: {
    parameters: ['u32', 'u32'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_bounded_checkpoint: {
    parameters: ['u32', 'u32', 'u64', 'bool'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_close: {
    parameters: ['u32', 'u32', 'bool'],
    result: 'pointer',
    nonblocking: true,
  },
  ffi_free: { parameters: ['pointer'], result: 'void', nonblocking: true },
  ffi_build_info: {
    parameters: [],
    result: 'pointer',
    nonblocking: true,
  },
} as const;

const encoder = new TextEncoder();
function bytes(value: string): Uint8Array {
  if (value.includes('\0')) throw new TypeError('NUL in native string');
  return encoder.encode(value + '\0');
}

function parameters(values: readonly Value[]): Uint8Array {
  for (const value of values) {
    if (
      typeof value === 'number' && (!Number.isFinite(value) ||
        (Number.isInteger(value) && !Number.isSafeInteger(value)))
    ) {
      throw new TypeError(
        'SQL numbers must be finite and integers must be safe',
      );
    }
  }
  return bytes(
    JSON.stringify(
      values.map((value) => value instanceof Uint8Array ? [...value] : value),
    ),
  );
}

export class Turso {
  // A failed unlock must not make the native function pointer collectible,
  // even if the Store constructor threw and no Store object was published.
  private static readonly scratchLibraries = new Set<Turso>();
  private readonly scratch = new Map<number, {
    callback: Deno.UnsafeCallback<typeof scratchCallback>;
    pending: boolean;
  }>();
  private readonly library: Deno.DynamicLibrary<typeof definitions>;
  private readonly scratchCalls = new ScratchCallScope();
  private files = 0;
  private calls = 0;
  private closed = false;

  constructor(
    path: string,
    private readonly startupPermit?: () => StartupPermit | undefined,
  ) {
    this.library = Deno.dlopen(path, definitions);
  }

  hasArchive(): boolean {
    return typeof this.library.symbols.ffi_archive === 'function';
  }

  archive<T>(request: Record<string, unknown>): Promise<T> {
    const sym = this.library.symbols.ffi_archive;
    if (!sym) throw new Error('native library does not export ffi_archive');
    return this.value<T>(() => sym(bytes(JSON.stringify(request))));
  }

  private async value<T>(
    call: () => Promise<Deno.PointerValue>,
    readScratch = false,
  ): Promise<T> {
    if (this.closed) throw new Error('native library is closed');
    this.calls++;
    try {
      const pointer = await (this.startupPermit
        ? this.scratchCalls.dispatch(
          this.startupPermit() ?? (readScratch ? 'read' : undefined),
          call,
        )
        : call());
      if (pointer === null) {
        throw new Error('native call returned no reply');
      }
      try {
        const reply = JSON.parse(
          new Deno.UnsafePointerView(pointer).getCString(),
        );
        if (reply.code !== 0) {
          throw new StoreError(
            reply.code,
            reply.message,
            reply.last_error,
            reply.required_write_bytes ?? undefined,
            reply.open_needs_allocation ?? false,
            reply.os_errno ?? undefined,
          );
        }
        return reply.value as T;
      } finally {
        await this.library.symbols.ffi_free(pointer);
      }
    } finally {
      this.calls--;
    }
  }

  async open(
    path: string,
    ceiling?: OpenCeiling,
    scratchOwner?: number,
  ): Promise<number> {
    if (scratchOwner !== undefined) {
      if (!ceiling) throw new Error('Store bootstrap requires a grant');
      return await this.openStoreFile(scratchOwner, path, ceiling);
    }
    const handle = await this.value<number>(() =>
      ceiling
        ? this.library.symbols.ffi_open_bounded(
          bytes(path),
          BigInt(ceiling.blockSize),
          BigInt(ceiling.bytes),
          ceiling.creates ?? 0,
        )
        : this.library.symbols.ffi_open(bytes(path))
    );
    this.files++;
    return handle;
  }

  connect(file: number, bounded = false): Promise<number> {
    return this.value(() =>
      bounded
        ? this.library.symbols.ffi_connect_bounded(file)
        : this.library.symbols.ffi_connect(file)
    );
  }

  async openExisting(path: string, scratchOwner?: number): Promise<number> {
    if (scratchOwner !== undefined) {
      return await this.openStoreFile(scratchOwner, path);
    }
    const handle = await this.value<number>(() =>
      this.library.symbols.ffi_open_existing(bytes(path))
    );
    this.files++;
    return handle;
  }

  async openStoreFile(
    owner: number,
    path: string,
    ceiling?: OpenCeiling,
  ): Promise<number> {
    const handle = await this.value<number>(() =>
      this.library.symbols.ffi_open_store(
        bytes(path),
        BigInt(ceiling?.blockSize ?? 1),
        BigInt(ceiling?.bytes ?? 0),
        ceiling?.creates ?? 0,
        owner,
        ceiling === undefined,
      )
    );
    this.files++;
    return handle;
  }

  recoveryState(
    file: number,
  ): Promise<{ pending: boolean; walMissing: boolean; logMissing: boolean }> {
    return this.value(() => this.library.symbols.ffi_recovery_state(file));
  }

  setLimit(
    connection: number,
    { blockSize, bytes, creates = 0 }: {
      blockSize: number;
      bytes: number;
      creates?: number;
    },
    undoBytes: number,
  ): Promise<void> {
    return this.value(() =>
      this.library.symbols.ffi_set_limit(
        connection,
        BigInt(blockSize),
        BigInt(bytes),
        BigInt(undoBytes),
        creates,
      )
    );
  }

  exec(connection: number, sql: string): Promise<void> {
    return this.value(() =>
      this.library.symbols.ffi_exec(connection, bytes(sql))
    );
  }

  vacuumInto(
    connection: number,
    staging: string,
  ): Promise<void> {
    return this.value(() =>
      this.library.symbols.ffi_vacuum_into(
        connection,
        bytes(staging),
      )
    );
  }

  renameNoReplace(source: string, destination: string): Promise<boolean> {
    return this.value(() =>
      this.library.symbols.ffi_rename_noreplace(
        bytes(source),
        bytes(destination),
      )
    );
  }

  async lockStore(path: string, root: string): Promise<number> {
    const handle = await this.value<number>(() =>
      this.library.symbols.ffi_lock_store(bytes(path), bytes(root))
    );
    this.files++;
    return handle;
  }

  scratchGeometry(handle: number): Promise<string | null> {
    return this.value(() =>
      this.library.symbols.ffi_store_scratch_geometry(handle)
    );
  }

  scratchRuntime(): bigint {
    return this.library.symbols.ffi_store_scratch_runtime();
  }

  async attachScratch(
    handle: number,
    notify: ScratchNotify,
    bounded = true,
  ): Promise<void> {
    if (this.scratch.has(handle)) {
      throw new Error('Store already has a scratch callback');
    }
    const callback = Deno.UnsafeCallback.threadSafe(
      scratchCallback,
      notifyScratch((event) =>
        notify(event, this.scratchCalls.softwareBudgetExempt)
      ),
    );
    const entry = { callback, pending: true };
    this.scratch.set(handle, entry);
    Turso.scratchLibraries.add(this);
    try {
      await this.value(() =>
        this.library.symbols.ffi_store_scratch(
          handle,
          callback.pointer,
          bounded,
        )
      );
      entry.pending = false;
    } catch (error) {
      this.releaseScratch(handle);
      throw error;
    }
  }

  private releaseScratch(handle: number): void {
    this.scratch.get(handle)?.callback.close();
    this.scratch.delete(handle);
    if (!this.scratch.size) Turso.scratchLibraries.delete(this);
  }

  async unlockStore(handle: number): Promise<void> {
    if (this.scratch.get(handle)?.pending) {
      throw new Error('Store scratch registration is in progress');
    }
    await this.value(() => this.library.symbols.ffi_close(handle, 2, false));
    this.releaseScratch(handle);
    this.files--;
  }

  execute(
    connection: number,
    sql: string,
    values: readonly Value[] = [],
  ): Promise<number> {
    return this.value(() =>
      this.library.symbols.ffi_execute(
        connection,
        bytes(sql),
        parameters(values),
      )
    );
  }

  async query(
    connection: number,
    sql: string,
    values: readonly Value[] = [],
    readScratch = false,
  ): Promise<Row[]> {
    const rows = await this.value<
      Record<string, null | string | number | number[]>[]
    >(
      () =>
        this.library.symbols.ffi_query(
          connection,
          bytes(sql),
          parameters(values),
        ),
      readScratch,
    );
    return rows.map((row) =>
      Object.fromEntries(
        Object.entries(row).map((
          [key, value],
        ) => {
          if (
            typeof value === 'number' && (!Number.isFinite(value) ||
              (Number.isInteger(value) && !Number.isSafeInteger(value)))
          ) {
            throw new TypeError(
              'SQL results must be finite and integers must be safe',
            );
          }
          return [key, Array.isArray(value) ? new Uint8Array(value) : value];
        }),
      )
    );
  }

  begin(connection: number, mode: BeginMode): Promise<void> {
    return this.value(() =>
      this.library.symbols.ffi_begin(
        connection,
        { deferred: 0, immediate: 1, concurrent: 2 }[mode],
      )
    );
  }

  commit(connection: number): Promise<void> {
    return this.value(() => this.library.symbols.ffi_commit(connection));
  }

  rollback(connection: number, ownedCheckpoint = false): Promise<void> {
    return this.value(() =>
      this.library.symbols.ffi_rollback(connection, ownedCheckpoint)
    );
  }

  checkpoint(connection: number, mode: CheckpointMode): Promise<Row[]> {
    return this.value(() =>
      this.library.symbols.ffi_checkpoint(
        connection,
        { PASSIVE: 0, FULL: 1, RESTART: 2, TRUNCATE: 3 }[mode],
      )
    );
  }

  ownedCheckpoint(
    connection: number,
    owner: number,
    ceiling: number,
    createWal: boolean,
  ): Promise<OwnedCheckpoint> {
    return this.value(() =>
      this.library.symbols.ffi_bounded_checkpoint(
        connection,
        owner,
        BigInt(ceiling),
        createWal,
      )
    );
  }

  closeConnection(connection: number, ownedCheckpoint = false): Promise<void> {
    return this.value(() =>
      this.library.symbols.ffi_close(connection, 1, ownedCheckpoint)
    );
  }

  async closeFile(file: number, bounded = false): Promise<void> {
    await this.value(() =>
      this.library.symbols.ffi_close(file, bounded ? 3 : 0, false)
    );
    this.files--;
  }

  close(): void {
    if (this.closed) return;
    if (this.files || this.calls) throw new Error('native library is in use');
    this.closed = true;
    this.library.close();
  }

  buildInfo(): Promise<BuildInfo> {
    return this.value(() => this.library.symbols.ffi_build_info());
  }

  quotaEnforced(path: string): Promise<boolean> {
    return this.value(() =>
      this.library.symbols.ffi_quota_enforced(bytes(path))
    );
  }

  checkpointFilesystem(
    owner: number,
    plan = '',
  ): Promise<CheckpointFilesystem | CheckpointFilesystemPlan> {
    return this.value(() =>
      this.library.symbols.ffi_checkpoint_filesystem_probe(
        owner,
        bytes(plan),
      )
    );
  }
}
