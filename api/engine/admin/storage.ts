import { join } from '@std/path';
import { statfs } from 'node:fs/promises';
import type { App } from '#engine/app.ts';
import { config } from '#engine/config.ts';
import { mediaRoot } from '#engine/media.ts';
import { mediaCacheDirectory } from '#engine/media/cache.ts';
import { listCachedMedia } from '#engine/server/media.ts';

type Usage = { files: number; bytes: number };

function emptyUsage(): Usage {
  return { files: 0, bytes: 0 };
}

function addFile(usage: Usage, bytes: number): void {
  usage.files++;
  usage.bytes += bytes;
}

function missing(error: unknown): boolean {
  return error instanceof Deno.errors.NotFound ||
    (error instanceof Error && 'code' in error && error.code === 'ENOENT');
}

async function fileInfo(path: string): Promise<Deno.FileInfo | null> {
  try {
    return await Deno.lstat(path);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

// A reader walks one entry at a time. The caller runs a fixed number of
// independent scans, regardless of the number of files in the store.
async function visitFiles(
  directory: string,
  visit: (size: number, name: string) => void,
  recursive = true,
): Promise<void> {
  if (!(await fileInfo(directory))?.isDirectory) return;
  try {
    for await (const entry of Deno.readDir(directory)) {
      if (entry.isSymlink) continue;
      const path = join(directory, entry.name);
      if (recursive && entry.isDirectory) {
        await visitFiles(path, visit);
      } else if (entry.isFile) {
        const info = await fileInfo(path);
        if (info?.isFile) visit(info.size, entry.name);
      }
    }
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

async function treeUsage(directory: string): Promise<Usage> {
  const usage = emptyUsage();
  await visitFiles(directory, addFile.bind(null, usage));
  return usage;
}

async function mediaUsage(app: App, root: string) {
  const media = {
    local: emptyUsage(),
    remote: emptyUsage(),
    thumbnail: emptyUsage(),
  };
  if (!(await fileInfo(root))?.isDirectory) return media;
  for (const scope of ['local', 'remote', 'thumbnail'] as const) {
    media[scope] = await treeUsage(join(root, scope));
  }
  // Existing uploads sit at the media root. Remote and thumbnail files
  // share the flat cache directory; its index distinguishes the two scopes.
  await visitFiles(root, addFile.bind(null, media.local), false);
  const cache = mediaCacheDirectory(root);
  if ((await fileInfo(cache))?.isDirectory) {
    const rows = await listCachedMedia(app.server);
    const scopes = new Map(rows.map((row) => [row.blob, row.scope]));
    await visitFiles(cache, function countCachedFile(size, name) {
      const scope = scopes.get(name);
      if (scope) addFile(media[scope], size);
    }, false);
  }
  return media;
}

async function filesystemSpace(directory: string) {
  if (!(await fileInfo(directory))?.isDirectory) return null;
  try {
    const { blocks, bsize, bfree, bavail } = await statfs(directory, {
      bigint: true,
    });
    return {
      totalBytes: Number(blocks * bsize),
      freeBytes: Number(bfree * bsize),
      availableBytes: Number(bavail * bsize),
    };
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

async function readStorageStats(app: App) {
  const directory = app.store.directory;
  const [store, media, filesystem] = await Promise.all([
    treeUsage(directory),
    mediaUsage(app, mediaRoot()),
    filesystemSpace(directory),
  ]);
  const { maxbytes, remote, thumbnail } = config().media.cache;
  return {
    store,
    media,
    filesystem,
    cache: {
      maxbytes,
      remote: { maxbytes: remote.maxbytes },
      thumbnail: { maxbytes: thumbnail.maxbytes },
    },
  };
}

export function adminStorageStats(app: App) {
  let pending: ReturnType<typeof readStorageStats> | undefined;
  return function storageStats() {
    return pending ??= readStorageStats(app).finally(function release() {
      pending = undefined;
    });
  };
}
