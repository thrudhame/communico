import { join } from '@std/path';
import type { ArchiveFile } from '#engine/facade/restore-log.ts';
import {
  archiveBlobName,
  stageArchiveBlob,
} from '#engine/store/restore-archive.ts';
import type { Manifest } from './manifest.ts';

export function verifiedArchivePayloads(
  manifest: Manifest,
  files: readonly ArchiveFile[],
): void {
  const expected = new Map(
    files.map((file) => [`archive/${archiveBlobName(file.sha256)}`, file.size]),
  );
  const actual = manifest.archive ?? [];
  const sizes = new Map(
    manifest.payloads.map((file) => [file.path, file.size]),
  );
  if (
    expected.size !== actual.length ||
    actual.some((path) =>
      !expected.has(path) || sizes.get(path) !== expected.get(path)
    )
  ) {
    throw new Error('restore archive file inventory does not match manifest');
  }
}

export async function unpackArchivePayloads(
  manifest: Manifest,
  unpack: string,
  target: string,
): Promise<void> {
  const archive = new Set(manifest.archive ?? []);
  for (const file of manifest.payloads) {
    if (archive.has(file.path)) {
      await stageArchiveBlob(
        join(unpack, file.path),
        join(target, archiveBlobName(file.sha256)),
        file,
      );
    }
  }
}
