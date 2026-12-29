import { join } from '@std/path';
import type { CaptureItem } from '#engine/backup/automated/runtime.ts';

export type ManagedHttpsCaptureResult = {
  items: CaptureItem[];
  configCategories: string[];
};

const emptyResult = (): ManagedHttpsCaptureResult => ({
  items: [],
  configCategories: [],
});

export function isCanonicalManagedHttpsFileName(name: string): boolean {
  return /^(key-[a-f0-9]{64}|chain-[a-f0-9]{64}|acme-(production|staging)\.pk8)$/
    .test(name);
}

function canonicalNameFromPath(path: string): string | null {
  if (!path.startsWith('managed-https/')) return null;
  const name = path.slice('managed-https/'.length);
  return isCanonicalManagedHttpsFileName(name) ? name : null;
}

export function isCanonicalManagedHttpsItem(
  path: string,
  scope: string,
): boolean {
  const name = canonicalNameFromPath(path);
  return name !== null && scope === 'managed-https:' + name;
}

export function managedHttpsRestorePath(
  path: string,
  scope: string,
  storePrefixed = false,
): string | null {
  if (!isCanonicalManagedHttpsItem(path, scope)) return null;
  const name = canonicalNameFromPath(path)!;
  return (storePrefixed ? 'store/managed-tls/' : 'managed-tls/') + name;
}

export function isCanonicalManagedHttpsPrivateKeyItem(
  path: string,
  scope: string,
): boolean {
  if (!isCanonicalManagedHttpsItem(path, scope)) return false;
  const name = canonicalNameFromPath(path)!;
  return name.startsWith('key-') || name.startsWith('acme-');
}

async function openManagedHttpsDirectory(
  storeDir: string,
): Promise<Deno.FsFile> {
  const path = join(storeDir, 'managed-tls');
  const before = await Deno.lstat(path);
  if (
    before.isSymlink || !before.isDirectory || before.uid !== Deno.uid() ||
    (before.mode! & 0o7777) !== 0o700
  ) {
    throw new Error(
      'managed TLS capture directory must be a runtime-owned non-symlink directory with mode 0700',
    );
  }
  const directory = await Deno.open(path, { read: true });
  try {
    const bound = await directory.stat();
    if (
      !bound.isDirectory || bound.dev !== before.dev ||
      bound.ino !== before.ino ||
      bound.uid !== before.uid || bound.mode !== before.mode
    ) {
      throw new Error('managed TLS capture directory changed while opening');
    }
    return directory;
  } catch (error) {
    directory.close();
    throw error;
  }
}

async function readManagedHttpsFile(
  storeDir: string,
  name: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  signal.throwIfAborted();
  using _directory = await openManagedHttpsDirectory(storeDir);
  const path = join(storeDir, 'managed-tls', name);
  const before = await Deno.lstat(path);
  if (before.isSymlink || !before.isFile) {
    throw new Error(
      'managed TLS capture item is not a regular non-symlink file',
    );
  }
  using file = await Deno.open(path, { read: true });
  const bound = await file.stat();
  if (!bound.isFile || bound.dev !== before.dev || bound.ino !== before.ino) {
    throw new Error('managed TLS capture item changed while opening');
  }
  const bytes = new Uint8Array(bound.size);
  let offset = 0;
  while (offset < bytes.length) {
    signal.throwIfAborted();
    const count = await file.read(bytes.subarray(offset));
    if (count === null) {
      throw new Error('managed TLS capture item ended before its opened size');
    }
    offset += count;
  }
  signal.throwIfAborted();
  if (await file.read(new Uint8Array(1)) !== null) {
    throw new Error('managed TLS capture item grew while being read');
  }
  return bytes;
}

async function writeStagedFile(
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  using file = await Deno.open(path, {
    createNew: true,
    write: true,
    mode: 0o600,
  });
  let offset = 0;
  while (offset < bytes.length) {
    const written = await file.write(bytes.subarray(offset));
    if (written <= 0) throw new Error('short managed TLS stage write');
    offset += written;
  }
}

async function readStagedFile(
  path: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  signal.throwIfAborted();
  return await Deno.readFile(path);
}

async function stageManagedHttpsEntry(
  storeDir: string,
  stageDir: string,
  name: string,
  signal: AbortSignal,
): Promise<string> {
  const stagedPath = join(stageDir, name);
  try {
    const existing = await Deno.lstat(stagedPath);
    if (!existing.isSymlink && existing.isFile) return stagedPath;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const bytes = await readManagedHttpsFile(storeDir, name, signal);
  await writeStagedFile(stagedPath, bytes);
  return stagedPath;
}

export function mergeManagedHttpsCaptures(
  first: ManagedHttpsCaptureResult,
  second: ManagedHttpsCaptureResult,
): ManagedHttpsCaptureResult {
  const byPath = new Map<string, CaptureItem>();
  for (const item of first.items) byPath.set(item.path, item);
  for (const item of second.items) {
    if (!byPath.has(item.path)) byPath.set(item.path, item);
  }
  const items = [...byPath.values()].sort((left, right) =>
    left.path.localeCompare(right.path)
  );
  return {
    items,
    configCategories: items.length === 0 ? [] : ['managed-https'],
  };
}

export async function captureManagedHttps(options: {
  storeDir: string;
  includeManagedHttpsKeys: boolean;
  signal: AbortSignal;
  stageDir?: string;
}): Promise<ManagedHttpsCaptureResult> {
  if (!options.includeManagedHttpsKeys) return emptyResult();
  const path = join(options.storeDir, 'managed-tls');
  let directory: Deno.FsFile;
  try {
    directory = await openManagedHttpsDirectory(options.storeDir);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return emptyResult();
    throw error;
  }
  try {
    const items: CaptureItem[] = [];
    if (options.stageDir !== undefined) {
      await Deno.mkdir(options.stageDir, { recursive: true, mode: 0o700 });
    }
    for await (const entry of Deno.readDir(path)) {
      options.signal.throwIfAborted();
      if (!isCanonicalManagedHttpsFileName(entry.name)) continue;
      let stat: Deno.FileInfo;
      try {
        stat = await Deno.lstat(join(path, entry.name));
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) continue;
        throw error;
      }
      if (stat.isSymlink || !stat.isFile) continue;
      const name = entry.name;
      if (options.stageDir !== undefined) {
        const stagedPath = await stageManagedHttpsEntry(
          options.storeDir,
          options.stageDir,
          name,
          options.signal,
        );
        items.push({
          path: 'managed-https/' + name,
          scope: 'managed-https:' + name,
          readPlaintext: () => readStagedFile(stagedPath, options.signal),
        });
      } else {
        items.push({
          path: 'managed-https/' + name,
          scope: 'managed-https:' + name,
          readPlaintext: () =>
            readManagedHttpsFile(options.storeDir, name, options.signal),
        });
      }
    }
    items.sort((left, right) => left.path.localeCompare(right.path));
    return {
      items,
      configCategories: items.length === 0 ? [] : ['managed-https'],
    };
  } finally {
    directory.close();
  }
}
