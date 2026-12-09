import { basename, dirname, join } from '@std/path';
import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { copyPrivateFile, openRegularFile, syncPath } from './files.ts';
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
