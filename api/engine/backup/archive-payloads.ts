import { join } from '@std/path';
import type { ArchiveFile } from '#engine/facade/restore-log.ts';
import {
  archiveBlobName,
  stageArchiveBlob,
  withVerifiedArchiveFile,
} from '#engine/store/restore-archive.ts';
import { decodeManifest, type Manifest } from './manifest.ts';

export const ARCHIVE_MANIFEST = 'manifest.json';

export async function verifyInheritedArchiveFiles(
  unpack: string,
  server: string,
  inventory: readonly (ArchiveFile & { archive: string })[],
) {
  const groups = new Map<string, Map<string, ArchiveFile>>();
  for (const file of inventory) {
    let files = groups.get(file.archive);
    if (!files) groups.set(file.archive, files = new Map());
    files.set(file.path, file);
  }
  const verified = new Map<
    string,
    { manifest: Manifest; files: ReadonlyMap<string, ArchiveFile> }
  >();
  for (const [archive, files] of groups) {
    const descriptor = files.get(ARCHIVE_MANIFEST);
    if (descriptor?.sha256 !== archive) {
      throw new Error('inherited archive manifest digest differs');
    }
    const manifest = await withVerifiedArchiveFile(
      join(unpack, 'archive', archiveBlobName(archive)),
      descriptor,
      async function readOriginalManifest(file) {
        return decodeManifest(JSON.parse(await file.readFile('utf8')));
      },
    );
    if (manifest.serverName !== server || !files.has('store/server/data.db')) {
      throw new Error('inherited archive identity differs');
    }
    const original = new Map(
      manifest.payloads.map((file) => [file.path, file]),
    );
    for (const [path, file] of files) {
      if (path === ARCHIVE_MANIFEST) continue;
      const payload = original.get(path);
      if (payload?.sha256 !== file.sha256 || payload.size !== file.size) {
        throw new Error(
          'inherited archive payload differs from original manifest',
        );
      }
    }
    verified.set(archive, { manifest, files });
  }
  return verified;
}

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
