// Captured files are immutable inputs. Only store-owned private copies are
// opened, integrity checked and (when requested) migrated. No startup hooks,
// discovery, identity creation or background workers run during inspection.
import { dirname, join, resolve } from '@std/path';
import { checkBuildInfo } from './build.ts';
import { EMPTY_SCHEMA, ensureSchema, integrityCheck } from './create.ts';
import { type Conn, Db } from './db.ts';
import { copyPrivate, removeOwned } from './files.ts';
import { Turso } from './ffi.ts';
import type { SnapshotFile, StoreConfig, StoreSchemas } from './index.ts';
import { checkId, keyFor } from './layout.ts';

export type CapturedFile = SnapshotFile & { schemaVersion: number };
export type CapturedQuery = Pick<Conn, 'query'>;
export type CapturedOwner = CapturedQuery & {
  readOnly<T>(fn: (conn: Conn) => Promise<T>): Promise<T>;
};
export type CapturedStore = {
  readonly files: readonly CapturedFile[];
  read<T>(
    file: CapturedFile,
    fn: (db: CapturedQuery) => Promise<T>,
  ): Promise<T>;
};
type CapturedReadStore = CapturedStore & {
  owner(file: CapturedFile): CapturedOwner;
};
type CapturedSession = Omit<CapturedReadStore, 'files'> & {
  mount(root: string, file: SnapshotFile): Promise<CapturedFile>;
  close(): Promise<void>;
};
type CaptureConfig = Pick<StoreConfig, 'library' | 'checkpointlogbytes'>;

async function canonicalDirectory(path: string): Promise<string> {
  path = resolve(path);
  if (
    await Deno.realPath(path) !== path || !(await Deno.lstat(path)).isDirectory
  ) {
    throw new Error('captured store: symlink or invalid directory');
  }
  return path;
}

async function verifyCapturedFile(
  ffi: Turso,
  root: string,
  scratch: string,
  file: SnapshotFile,
  config: CaptureConfig,
  schemas: StoreSchemas,
): Promise<{ file: CapturedFile; db: Db }> {
  if (
    (file.kind === 'server') !== (file.id === null) ||
    !['server', 'tenants', 'rooms'].includes(file.kind) ||
    file.path !==
      (file.kind === 'server'
        ? 'server/data.db'
        : file.kind + '/' + await keyFor(file.id!) + '/data.db')
  ) throw new Error('captured store: file identity/path mismatch');
  await canonicalDirectory(join(root, dirname(file.path)));
  const target = join(scratch, file.path);
  let db: Db | undefined;
  try {
    await Deno.mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await copyPrivate(join(root, file.path), target);
    db = await Db.open(ffi, target, config.checkpointlogbytes);
    await integrityCheck(db);
    if (file.id !== null) await checkId(db, file.id);
    const rows = await db.query("SELECT v FROM meta WHERE k='schema_version'");
    const value = rows.length === 1 ? rows[0].v : undefined;
    const version = Number(value);
    if (
      typeof value !== 'string' || String(version) !== value ||
      !Number.isSafeInteger(version) || version < 0
    ) throw new Error('captured store: invalid schema version');
    const provider = schemas[
      file.kind === 'rooms'
        ? 'room'
        : file.kind === 'tenants'
        ? 'tenant'
        : 'server'
    ] ?? EMPTY_SCHEMA;
    await ensureSchema(db, provider);
    await integrityCheck(db);
    return { file: Object.freeze({ ...file, schemaVersion: version }), db };
  } catch (error) {
    try {
      await db?.close();
    } finally {
      await removeOwned(dirname(target));
    }
    throw error;
  }
}

export function openCapturedSession(
  config: CaptureConfig,
  workspace: string,
  schemas: StoreSchemas,
): Promise<CapturedSession> {
  return openCapture(config, workspace, schemas, true);
}

async function openCapture(
  config: CaptureConfig,
  workspace: string,
  schemas: StoreSchemas,
  keepMounted: boolean,
): Promise<CapturedSession> {
  workspace = await canonicalDirectory(workspace);
  const ffi = new Turso(config.library);
  let scratch: string;
  try {
    checkBuildInfo(await ffi.buildInfo());
    scratch = await Deno.makeTempDir({ dir: workspace, prefix: '.inspect-' });
  } catch (error) {
    ffi.close();
    throw error;
  }
  const active = new Set<Promise<unknown>>();
  const mounted = new Map<CapturedFile, Db | undefined>();
  const mounts = new Map<string, {
    root: string;
    file: SnapshotFile;
    task: Promise<CapturedFile>;
  }>();
  let closing: Promise<void> | undefined;

  async function mount(
    root: string,
    file: SnapshotFile,
  ): Promise<CapturedFile> {
    if (closing) throw new Error('captured store is closed');
    root = resolve(root);
    const path = file.path;
    const previous = mounts.get(path);
    if (previous) {
      if (
        previous.root !== root || previous.file.kind !== file.kind ||
        previous.file.id !== file.id
      ) {
        throw new Error('captured store: file identity/path mismatch');
      }
      return await previous.task;
    }
    file = { ...file };
    const task = (async function mountVerifiedFile() {
      const capture = await verifyCapturedFile(
        ffi,
        root,
        scratch,
        file,
        config,
        schemas,
      );
      if (!keepMounted) await capture.db.close();
      mounted.set(capture.file, keepMounted ? capture.db : undefined);
      return capture.file;
    })();
    mounts.set(path, { root, file, task });
    active.add(task);
    try {
      return await task;
    } catch (error) {
      mounts.delete(path);
      throw error;
    } finally {
      active.delete(task);
    }
  }

  async function readOnly<T>(
    file: CapturedFile,
    fn: (conn: Conn) => Promise<T>,
  ): Promise<T> {
    if (closing) throw new Error('captured store is closed');
    if (!mounted.has(file)) throw new Error('captured store: unknown file');
    const task = (async function readMountedFile() {
      const held = mounted.get(file);
      const db = held ?? await Db.open(
        ffi,
        join(scratch, file.path),
        config.checkpointlogbytes,
      );
      try {
        return await db.tx(fn, { mode: 'deferred', readOnly: true });
      } finally {
        if (!held) await db.close();
      }
    })();
    active.add(task);
    try {
      return await task;
    } finally {
      active.delete(task);
    }
  }

  function owner(file: CapturedFile): CapturedOwner {
    return {
      readOnly: (fn) => readOnly(file, fn),
      query: (sql, values) => readOnly(file, (conn) => conn.query(sql, values)),
    };
  }

  async function closeCapture() {
    await Promise.allSettled(active);
    try {
      const outcomes = await Promise.allSettled(
        Array.from(mounted.values(), (db) => db?.close()),
      );
      const failures = outcomes.filter((result) =>
        result.status === 'rejected'
      );
      if (failures.length) {
        throw new AggregateError(
          failures.map(({ reason }) => reason),
          'captured store close failed',
        );
      }
    } finally {
      mounted.clear();
      mounts.clear();
      try {
        ffi.close();
      } finally {
        await removeOwned(scratch);
      }
    }
  }

  return {
    mount,
    owner,
    read(file, fn) {
      return readOnly(
        file,
        (conn) => fn({ query: (sql, values) => conn.query(sql, values) }),
      );
    },
    close() {
      return closing ??= closeCapture();
    },
  };
}

export async function inspectSnapshot<T>(
  config: CaptureConfig,
  root: string,
  files: readonly SnapshotFile[],
  workspace: string,
  schemas: StoreSchemas,
  inspect: (snapshot: CapturedReadStore) => Promise<T>,
): Promise<T> {
  root = await canonicalDirectory(root);
  // One-shot inspections can cover the entire store. Keep only the private
  // copy mounted in scratch, and open each native DB as it is read.
  const { mount, read, owner, close } = await openCapture(
    config,
    workspace,
    schemas,
    false,
  );
  try {
    const captured: CapturedFile[] = [];
    const seen = new Set<string>();
    for (const file of files) {
      if (seen.has(file.path)) {
        throw new Error('captured store: file identity/path mismatch');
      }
      seen.add(file.path);
      captured.push(await mount(root, file));
    }
    if (captured.filter((f) => f.kind === 'server').length !== 1) {
      throw new Error('captured store: server inventory mismatch');
    }
    return await inspect({ files: Object.freeze(captured), owner, read });
  } finally {
    await close();
  }
}
