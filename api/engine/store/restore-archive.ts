import { basename, dirname, join } from '@std/path';
import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import {
  copyPrivateFile,
  openRegularFile,
  removeOwned,
  syncPath,
} from './files.ts';
import { canonicalRoot } from './ownership.ts';

export type ArchiveDigest = { size: number; sha256: string };

export function restoreArchiveRoot(store: string): string {
  return join(dirname(store), `.${basename(store)}.restore-archive`);
}

export function archiveBlobName(digest: string): string {
  if (!/^[a-f0-9]{64}$/.test(digest)) {
    throw new Error('invalid restore archive digest');
  }
  return digest;
}

/** Verify before handing the pinned descriptor to any consumer. A corrupt
 * file must not yield even a prefix of an entry's original bytes. */
export async function withVerifiedArchiveFile<T>(
  path: string,
  expected: ArchiveDigest,
  consume: (file: FileHandle) => Promise<T>,
): Promise<T> {
  await canonicalRoot(dirname(path));
  const { file, stat } = await openRegularFile(path);
  try {
    const hash = createHash('sha256');
    const chunk = new Uint8Array(65536);
    let offset = 0;
    while (offset < expected.size) {
      const { bytesRead } = await file.read(
        chunk,
        0,
        Math.min(chunk.length, expected.size - offset),
        offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
      hash.update(chunk.subarray(0, bytesRead));
    }
    if (
      stat.size !== expected.size || offset !== expected.size ||
      hash.digest('hex') !== expected.sha256
    ) {
      throw new Error('restore archive payload digest mismatch');
    }
    return await consume(file);
  } finally {
    await file.close();
  }
}

/** Only an owned private candidate or backup staging root is writable here. */
export async function stageArchiveBlob(
  source: string,
  target: string,
  expected: ArchiveDigest,
): Promise<void> {
  try {
    await copyPrivateFile(source, target);
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
  }
  await withVerifiedArchiveFile(target, expected, async () => {});
  await Deno.chmod(target, 0o400);
  await syncPath(target);
}

/** Publish one complete immutable blob without ever overwriting an existing
 * digest. Only the Store owner may install files in this private inventory. */
export async function installArchiveBlob(
  source: string,
  store: string,
  expected: ArchiveDigest,
): Promise<void> {
  const name = archiveBlobName(expected.sha256);
  const archive = await canonicalRoot(restoreArchiveRoot(store));
  await Deno.mkdir(archive, { recursive: true, mode: 0o700 });
  // The root is private and append-only; every named payload is read-only.
  // An ordinary restore can have recreated this root in sealed (0500) mode.
  await Deno.chmod(archive, 0o700);
  const path = join(archive, name);
  const scratch = await Deno.makeTempDir({ dir: archive, prefix: '.proof-' });
  try {
    const staged = join(scratch, name);
    await stageArchiveBlob(source, staged, expected);
    try {
      await Deno.link(staged, path);
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    }
    await withVerifiedArchiveFile(
      path,
      expected,
      async function verifyBlob() {},
    );
  } finally {
    await removeOwned(scratch);
  }
  await syncPath(archive);
  await syncPath(dirname(archive));
}

/** The caller owns a new scratch path. Use the verified descriptor, not a
 * second open of its name, for the bytes that actually reach inspection. */
export async function copyVerifiedArchiveDb(
  input: FileHandle,
  target: string,
): Promise<void> {
  await Deno.mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const output = await Deno.open(target, {
    createNew: true,
    write: true,
    mode: 0o600,
  });
  try {
    const chunk = new Uint8Array(65536);
    for (let offset = 0;;) {
      const { bytesRead } = await input.read(chunk, 0, chunk.length, offset);
      if (!bytesRead) break;
      for (let written = 0; written < bytesRead;) {
        const count = await output.write(chunk.subarray(written, bytesRead));
        if (!count) throw new Error('short archive proof copy');
        written += count;
      }
      offset += bytesRead;
    }
  } finally {
    output.close();
  }
}
