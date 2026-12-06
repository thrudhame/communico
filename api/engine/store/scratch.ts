import { join } from '@std/path';
import type { Capacity } from './capacity.ts';
import { assertNoScratchStore } from './ownership.ts';

// The Store lock is held and no native handles have been opened. Only the
// reserved scratch subtree is disposable; none of its entries is a data file.
export async function prepareStoreScratch(
  dataRoot: string,
  capacity: Capacity,
): Promise<string> {
  const scratch = join(dataRoot, '.scratch');
  await capacity.ensureDirectory(scratch, 0o700);
  if (!(await Deno.lstat(scratch)).isDirectory) {
    throw new Error('managed store scratch root is not a directory');
  }
  await assertNoScratchStore(scratch);
  for await (const entry of Deno.readDir(scratch)) {
    await capacity.remove(join(scratch, entry.name), { recursive: true });
  }
  return scratch;
}
