// api/engine/store/index.ts — the store's public face. Startup order is the
// crash-safety contract: sweep interrupted publications, then open the
// server file, then let the later stages roll forward before serving. Each
// database kind takes a schema provider (R14); the server file always
// carries the store's watermark tables under the provider's own tables.
import { dirname, join } from '@std/path';
import { resolveNativeLibrary } from '#engine/runtime-paths.ts';
import { publish, removeOwned } from '#engine/store/files.ts';
import {
  assertNoPromotion,
  canonicalRoot,
  ownershipPath,
} from '#engine/store/ownership.ts';
import { type BuildInfo, checkBuildInfo } from '#engine/store/build.ts';
import { Admission } from '#engine/store/admission.ts';
import type { ReadSnapshot } from '#engine/store/export.ts';
import {
  applySchema,
  checkSchema,
  createDatabase,
  EMPTY_SCHEMA,
  ensureSchema,
  type SchemaProvider,
  sweep,
} from '#engine/store/create.ts';
import {
  type ConflictStats,
  type Database,
  Db,
  operations,
} from '#engine/store/db.ts';
import type { FileKind } from '#engine/store/layout.ts';
import { type GateStats } from '#engine/store/gate.ts';
import { type CheckpointFilesystem, Turso } from '#engine/store/ffi.ts';
import { databaseFiles, serverDirectory } from '#engine/store/layout.ts';
import {
  type Lease,
  Pool,
  type PoolOptions,
  type SnapshotSource,
} from '#engine/store/pool.ts';
import { prepareStoreScratch } from '#engine/store/scratch.ts';
import {
  ensureWatermarks,
  startupHooks,
  type StartupStore,
} from '#engine/store/watermark.ts';

export type StoreConfig = {
  dir: string;
  library: string;
  checkpointlogbytes: number;
  maxopenfiles: number;
  idleseconds: number;
};

export type StoreSchemas = {
  room?: SchemaProvider;
  tenant?: SchemaProvider;
  server?: SchemaProvider;
};

export type StoreStats = {
  openFiles: number;
  poolErrors: readonly Error[];
  server: GateStats & { conflicts: ConflictStats };
};

export type SnapshotFile = {
  kind: 'server' | FileKind;
  id: string | null;
  path: string;
};

export class Store implements StartupStore {
  private stopped = false;
  private accepting = true;
  private draining?: Promise<void>;
  private readonly accepted = new Set<Promise<unknown>>();
  private readonly drainers = new Set<() => Promise<void>>();
  private closing?: Promise<void>;
  private readonly maintenance = new Set<Promise<unknown>>();
  private readonly serverOperations: Database;
  private tenantDirectoryRevision = 0n;
  private tenantCreations = 0;
  constructor(
    private readonly ffi: Turso,
    private readonly serverDb: Db,
    private readonly pool: Pool,
    private readonly ownership: number,
    private readonly admission: Admission,
    readonly capacity?: import('./capacity.ts').Capacity,
    private readonly releaseScratch?: () => void,
  ) {
    this.serverOperations = operations(
      (fn, options) => this.run(() => this.serverDb.tx(fn, options)),
      this.serverDb.path,
    );
  }

  server(): Promise<Database> {
    return Promise.resolve(this.serverOperations);
  }

  reconfigure(next: Partial<PoolOptions>): void {
    if (this.stopped) return;
    this.pool.reconfigure(next);
    if (next.checkpointlogbytes !== undefined) {
      this.serverDb.setCheckpointLogBytes(next.checkpointlogbytes);
    }
  }

  capacityStatus() {
    return this.run(async () =>
      await this.capacity?.status((path) => this.ffi.quotaEnforced(path))
    );
  }

  serverRevision(): string | undefined {
    return this.serverDb.stableRevision;
  }

  revisionProbe(kind: FileKind, ids: readonly string[]) {
    return this.pool.revisionProbe(kind, ids);
  }

  tenantDirectoryCut(): bigint | undefined {
    return this.tenantCreations === 0
      ? this.tenantDirectoryRevision
      : undefined;
  }

  // Logical multi-file writes outlive their HTTP request and retain storage
  // access through their final receipt/enrollment, including during shutdown.
  accept<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.accepting) {
      return Promise.reject(new Error('store acceptance closed'));
    }
    const task = Promise.resolve().then(fn);
    this.accepted.add(task);
    return task.finally(() => this.accepted.delete(task));
  }

  onDrain(fn: () => Promise<void>): void {
    this.drainers.add(fn);
  }

  drain(): Promise<void> {
    this.accepting = false;
    return this.draining ??= (async () => {
      await Promise.allSettled(this.accepted);
      const results = await Promise.allSettled(
        [...this.drainers].map((fn) => fn()),
      );
      const errors = results.flatMap((r) =>
        r.status === 'rejected' ? [r.reason] : []
      );
      if (errors.length) {
        throw new AggregateError(errors, 'store completion drain failed');
      }
    })();
  }

  get directory(): string {
    return dirname(dirname(this.serverDb.path));
  }

  // Bundle bytes are prepared by the engine; only storage owns native durable
  // no-replace publication. Shutdown drains this maintenance operation too.
  publishSnapshot(source: string, destination: string): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('store is closed'));
    return this.maintain(publish(this.ffi, source, destination, this.capacity));
  }

  // Accepted work owns a lifetime independently of the short commit/publication
  // fence. Shutdown must drain it without blocking its final commit.
  private maintain<T>(task: Promise<T>): Promise<T> {
    this.maintenance.add(task);
    return task.finally(() => this.maintenance.delete(task));
  }

  private run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.stopped) return Promise.reject(new Error('store is closed'));
    return this.maintain(Promise.resolve().then(fn));
  }

  // Draining owners retain access to their existing files, but cannot admit a
  // new file lifetime. Previously admitted initialization still owns publication.
  private create<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.accepting) return Promise.reject(new Error('store is closed'));
    return this.run(fn);
  }

  async room(
    id: string,
    options: { create?: boolean } = {},
  ): Promise<Database> {
    return await this.database('rooms', id, options);
  }

  async tenant(
    id: string,
    options: { create?: boolean } = {},
  ): Promise<Database> {
    if (!options.create) return await this.database('tenants', id, options);
    this.tenantCreations++;
    try {
      return await this.database('tenants', id, options);
    } finally {
      this.tenantDirectoryRevision++;
      this.tenantCreations--;
    }
  }

  // Explicit multi-transaction operation (e.g. a checkpoint-observed bulk
  // writer). The caller must release in finally; shutdown drains leases.
  async leaseRoom(
    id: string,
    options: { create?: boolean } = {},
  ): Promise<Lease> {
    const acquire = () => this.pool.acquire('rooms', id, options);
    const lease =
      await (options.create ? this.create(acquire) : this.run(acquire));
    return {
      ...lease,
      db: operations(
        (fn, txOptions) => this.run(() => lease.db.tx(fn, txOptions)),
        lease.db.path,
      ),
    };
  }

  private async database(
    kind: FileKind,
    id: string,
    options: { create?: boolean },
  ): Promise<Database> {
    // Preserve open/create validation without retaining the opening lease.
    const acquire = async () => {
      const initial = await this.pool.acquire(kind, id, options);
      const path = initial.db.path;
      const incarnation = initial.incarnation;
      await initial.release();
      return operations((fn, txOptions) =>
        this.run(async () => {
          const lease = await this.pool.acquire(kind, id, { incarnation });
          try {
            return await lease.db.tx(fn, txOptions);
          } finally {
            await lease.release();
          }
        }), path);
    };
    return await (options.create ? this.create(acquire) : this.run(acquire));
  }

  // The room ids recorded on disk (the server stage's startup discovery).
  rooms(): Promise<string[]> {
    return this.run(() => this.pool.list('rooms'));
  }

  tenants(): Promise<string[]> {
    return this.run(() => this.pool.list('tenants'));
  }

  /** The engine owns deletion intent/projection; storage owns file retirement. */
  retireRoom(
    id: string,
    generation: string | null = null,
  ): Promise<string | null> {
    return this.run(() => this.pool.retire('rooms', id, generation));
  }

  roomRetired(id: string): Promise<boolean> {
    return this.run(() => this.pool.isRetired('rooms', id));
  }

  removeRoom(id: string): Promise<void> {
    if (this.stopped) throw new Error('store is closed');
    // Lease/backup retention waits must not remain admitted: the next common
    // cut needs to drain admission before its readers can finish and release.
    return this.maintain(
      this.pool.remove('rooms', id, (fn) => this.admission.run(fn)),
    );
  }

  initializeRoom<T>(
    id: string,
    fn: (db: Database) => Promise<T>,
    admit?: import('./commit.ts').CommitCheck,
  ): Promise<T> {
    return this.create(() => this.pool.initialize('rooms', id, fn, admit));
  }

  // One crash-consistent cut for every file, including inactive rooms/tenants.
  // The caller owns a private, unpublished bundle and later audits/fsyncs it.
  snapshot(
    destination: string,
  ): Promise<{ files: SnapshotFile[]; pauseMs: number; native: BuildInfo }> {
    if (this.stopped) return Promise.reject(new Error('store is closed'));
    return this.maintain(this.captureSnapshot(destination));
  }

  private async captureSnapshot(
    destination: string,
  ): Promise<{ files: SnapshotFile[]; pauseMs: number; native: BuildInfo }> {
    const staging = join(this.directory, `.backup-${crypto.randomUUID()}.new`);
    const makeStage = () => Deno.mkdir(staging, { mode: 0o700 });
    if (this.capacity) await this.capacity.withMetadata(staging, 1, makeStage);
    else await makeStage();
    const sources = new Map<string, SnapshotSource>();
    const readers: {
      file: SnapshotFile;
      reader: ReadSnapshot;
      release(): Promise<void>;
    }[] = [];
    let server: Awaited<ReturnType<Db['prepareReadSnapshot']>> | undefined;
    let pauseMs = 0;
    const releaseSources = async () => {
      // Settle every owner even if one release fails; never leak a later native
      // reader or lifecycle hold after an earlier export/pin/cleanup error.
      const released = await Promise.allSettled([
        ...[...sources.values()].map((source) => source.release()),
        ...(server ? [server.release()] : []),
      ]);
      const errors = released.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : []
      );
      if (errors.length) {
        throw new AggregateError(errors, 'snapshot release failed');
      }
    };
    try {
      server = await this.serverDb.prepareReadSnapshot();
      for (;;) {
        if (this.stopped) throw new Error('store is closed');
        // Replay/open/migrate and connect before pausing commits/publications. The
        // physical holds prevent unlink/recreation while this set is prepared.
        for (const { kind, key } of await this.pool.snapshotInventory()) {
          const identity = kind + '/' + key;
          if (sources.has(identity)) continue;
          const source = await this.pool.retainSnapshot(kind, key);
          if (source) sources.set(identity, source);
        }
        const result = await this.admission.exclusive(async () => {
          if (this.stopped) throw new Error('store is closed');
          const inventory = await this.pool.snapshotInventory();
          if (
            inventory.length !== sources.size ||
            inventory.some(({ kind, key }) => !sources.has(kind + '/' + key))
          ) {
            return false;
          }
          readers.push({
            file: { kind: 'server', id: null, path: 'server/data.db' },
            reader: await server!.pin(),
            release: () => server!.release(),
          });
          for (const { kind, key } of inventory) {
            const source = sources.get(kind + '/' + key)!;
            readers.push({
              file: {
                kind,
                id: source.id,
                path: kind + '/' + key + '/data.db',
              },
              reader: await source.prepared.pin(),
              release: () => source.release(),
            });
          }
          return true;
        });
        pauseMs += result.pauseMs;
        if (result.value) break;
      }
      for (const { file, reader, release } of readers) {
        try {
          const path = join(staging, file.path);
          if (this.capacity) {
            await this.capacity.ensureDirectory(dirname(path), 0o700);
          } else {await Deno.mkdir(dirname(path), {
              recursive: true,
              mode: 0o700,
            });}
          await reader.export(path);
        } catch (error) {
          try {
            await release();
          } catch (cleanup) {
            throw new AggregateError(
              [error, cleanup],
              'snapshot export and release failed',
              { cause: error },
            );
          }
          throw error;
        }
        // Each completed file releases its reader immediately, so catch-up
        // maintenance need not wait for the remaining database/media exports.
        await release();
      }
      // Complete fallible source cleanup and metadata before publication. A
      // release failure must not turn an already-published cut into a rejection.
      await releaseSources();
      const native = await this.ffi.buildInfo();
      await publish(this.ffi, staging, destination, this.capacity);
      return {
        files: readers.map(({ file }) => file),
        pauseMs,
        native,
      };
    } catch (error) {
      const cleanup = await Promise.allSettled([releaseSources()]);
      cleanup.push(
        ...await Promise.allSettled([removeOwned(staging, this.capacity)]),
      );
      const errors = cleanup.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : []
      );
      if (errors.length) {
        throw new AggregateError(
          [error, ...errors],
          'snapshot and cleanup failed',
          { cause: error },
        );
      }
      throw error;
    }
  }

  // Experimental archive fence: inventory and immutable positions only.
  async archiveCut<T>(
    prepare: (paths: readonly string[]) => Promise<T>,
    expected?: readonly string[],
  ): Promise<{ value: T; pauseMs: number }> {
    return await this.admission.exclusive(async () => {
      if (this.stopped) throw new Error('store is closed');
      const paths = [
        'server/data.db',
        ...(await this.pool.snapshotInventory())
          .map(({ kind, key }) => kind + '/' + key + '/data.db'),
      ];
      if (
        expected && (paths.length !== expected.length ||
          paths.some((path, index) => path !== expected[index]))
      ) {
        throw new Error('archive inventory changed during preparation');
      }
      return await prepare(paths);
    });
  }

  async archiveInventory(): Promise<string[]> {
    return [
      'server/data.db',
      ...(await this.pool.snapshotInventory())
        .map(({ kind, key }) => kind + '/' + key + '/data.db'),
    ];
  }

  archiveBaseline<T>(
    path: string,
    arm: (read: () => Promise<string>, id: string | null) => Promise<T>,
  ): Promise<{ value: T; release: () => Promise<void> }> {
    if (path === 'server/data.db') {
      return this.serverDb.archiveBaseline((read) => arm(read, null));
    }
    const match = /^(rooms|tenants)\/([a-f0-9]{32})\/data\.db$/.exec(path);
    if (!match) throw new Error('invalid archive inventory path');
    return this.pool.archiveBaseline(match[1] as FileKind, match[2], arm);
  }

  retainArchiveBase(path: string): Promise<() => Promise<void>> {
    if (path === 'server/data.db') {
      return this.serverDb.retainArchiveBase();
    }
    const match = /^(rooms|tenants)\/([a-f0-9]{32})\/data\.db$/.exec(path);
    if (!match) throw new Error('invalid archive inventory path');
    return this.pool.retainArchiveBase(match[1] as FileKind, match[2]);
  }

  stats(): StoreStats {
    return {
      openFiles: this.pool.size,
      poolErrors: this.pool.errors.slice(),
      server: {
        ...this.serverDb.gate.stats(),
        conflicts: this.serverDb.conflictStats(),
      },
    };
  }

  async close(): Promise<void> {
    await (this.closing ??= (async () => {
      let failure: unknown;
      try {
        await this.drain();
      } catch (error) {
        failure = error;
      }
      this.stopped = true;
      await Promise.allSettled(this.maintenance);
      // Accepted operations can still need their native commit/publication.
      // Never close that admission while draining the owners that use it.
      await this.pool.close();
      await this.serverDb.close();
      await this.ffi.unlockStore(this.ownership);
      this.releaseScratch?.();
      this.capacity?.releaseCheckpointFilesystem(this.ffi);
      this.ffi.close();
      if (failure !== undefined) throw failure;
    })());
  }
}

// A deferred probe is pressure, not a permanent capability miss. Scratch
// geometry does not depend on whether checkpoint overwrites are in place.
export function decideUnavailableCheckpointFilesystem(
  checkpoint: CheckpointFilesystem,
  scratch: string | null,
  policy: 'advisory' | 'refuse' = 'advisory',
): { boundedScratch: boolean } {
  const misses: string[] = [];
  if ('unavailable' in checkpoint) {
    misses.push(`checkpoint filesystem: ${checkpoint.unavailable}`);
  } else if ('inPlace' in checkpoint && !checkpoint.inPlace) {
    misses.push('checkpoint filesystem: overwrite was not in place');
  }
  if (scratch !== null) misses.push(`scratch filesystem: ${scratch}`);
  if (misses.length) {
    const message = `Managed Store ${misses.join('; ')}`;
    if (policy === 'refuse') throw new Error(message);
    console.warn(message);
  }
  return { boundedScratch: scratch === null };
}

export async function openStore(
  config: StoreConfig,
  options: {
    schemas?: StoreSchemas;
    capacityOwner?: import('./capacity.ts').Capacity;
    beforeStartup?(store: Store): Promise<unknown>;
  } = {},
): Promise<Store> {
  config = { ...config, dir: await canonicalRoot(config.dir) };
  const library = await resolveNativeLibrary(config.library, config.dir);
  const ffi = new Turso(library, options.capacityOwner?.startupPermit);
  let serverDb: Db | undefined;
  let pool: Pool | undefined;
  let ownership: number | undefined;
  let releaseScratch: (() => void) | undefined;
  let scratchOwner: number | undefined;
  const admission = new Admission();
  try {
    checkBuildInfo(await ffi.buildInfo());
    await Deno.mkdir(dirname(config.dir), { recursive: true, mode: 0o700 });
    ownership = await ffi.lockStore(
      await ownershipPath(config.dir),
      config.dir,
    );
    await assertNoPromotion(config.dir);
    // Abandoned, unpublished trees can be removed without a write grant.
    // Reclaim them under the ownership lock before reserving scratch metadata.
    await sweep(config.dir, options.capacityOwner);
    await sweep(join(config.dir, 'rooms'), options.capacityOwner);
    await sweep(join(config.dir, 'tenants'), options.capacityOwner);
    if (options.capacityOwner) {
      await options.capacityOwner.ensureDirectory(config.dir, 0o700);
      const checkpoint = await options.capacityOwner
        .prepareCheckpointFilesystem(
          config.dir,
          ffi,
          ownership,
        );
      const scratch = await prepareStoreScratch(
        config.dir,
        options.capacityOwner,
      );
      const { boundedScratch } = decideUnavailableCheckpointFilesystem(
        checkpoint,
        await ffi.scratchGeometry(ownership),
      );
      if (Deno.build.os === 'linux') {
        const registration = await options.capacityOwner.registerScratchRoot(
          scratch,
          ffi.scratchRuntime(),
          boundedScratch,
        );
        releaseScratch = registration.release;
        await ffi.attachScratch(ownership, registration.notify, boundedScratch);
        scratchOwner = ownership;
      } else options.capacityOwner.markScratchBestEffort();
    } else await Deno.mkdir(config.dir, { recursive: true, mode: 0o700 });
    const serverProvider: SchemaProvider = {
      version: (options.schemas?.server ?? EMPTY_SCHEMA).version,
      migrations: options.schemas?.server?.migrations,
      apply: async (db) => {
        await ensureWatermarks(db);
        await (options.schemas?.server ?? EMPTY_SCHEMA).apply(db);
      },
    };
    const serverPath = databaseFiles(serverDirectory(config.dir)).database;
    let present = false;
    try {
      present = (await Deno.stat(serverPath)).isFile;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    if (!present) {
      await createDatabase(ffi, config.dir, 'server', {
        checkpointlogbytes: config.checkpointlogbytes,
        capacity: options.capacityOwner,
        scratchOwner,
        schema: (db) => applySchema(db, serverProvider),
        verify: (db) => checkSchema(db, serverProvider),
      });
    }
    serverDb = await Db.open(
      ffi,
      serverPath,
      config.checkpointlogbytes,
      admission,
      options.capacityOwner,
      false,
      scratchOwner,
    );
    await ensureSchema(serverDb, serverProvider);
    pool = new Pool(
      ffi,
      config.dir,
      {
        checkpointlogbytes: config.checkpointlogbytes,
        maxopenfiles: config.maxopenfiles,
        idleseconds: config.idleseconds,
      },
      {
        rooms: options.schemas?.room,
        tenants: options.schemas?.tenant,
      },
      admission,
      options.capacityOwner,
      scratchOwner,
    );
    const store = new Store(
      ffi,
      serverDb,
      pool,
      ownership,
      admission,
      options.capacityOwner,
      releaseScratch,
    );
    // The composition root binds runtime authority before a recovery hook may
    // project data or schedule owner-specific intents. Failure unwinds the pool.
    await options.beforeStartup?.(store);
    for (const hook of startupHooks()) await hook(store);
    return store;
  } catch (error) {
    try {
      await pool?.close();
      await serverDb?.close();
      if (ownership !== undefined) await ffi.unlockStore(ownership);
      releaseScratch?.();
      options.capacityOwner?.releaseCheckpointFilesystem(ffi);
      ffi.close();
    } catch {
      // Unwinding must not mask the startup error thrown below.
    }
    throw error;
  }
}
