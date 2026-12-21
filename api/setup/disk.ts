import { dirname, resolve } from '@std/path';
import { statfsSync } from 'node:fs';

const GIB = 1024 ** 3;
export const MEDIA_CACHE_TIERS_GIB = [1, 2, 5, 10, 25, 50] as const;

export function suggestMediaCacheBytes(freeBytes: number) {
  const targetGiB = freeBytes * 0.2 / GIB;
  const suggestedGiB =
    MEDIA_CACHE_TIERS_GIB.findLast((tier) => tier <= targetGiB) ??
      MEDIA_CACHE_TIERS_GIB[0];
  return { suggestedBytes: suggestedGiB * GIB, suggestedGiB, freeBytes };
}

export function inspectFreeDiskBytes(dir: string): number {
  let path = resolve(dir);
  for (;;) {
    try {
      if (Deno.statSync(path).isDirectory) {
        const { bavail, bsize } = statfsSync(path);
        return Number(bavail) * Number(bsize);
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    path = dirname(path);
  }
}
