import { Capacity } from '#engine/store/capacity.ts';
import { type CheckpointFilesystem, Turso } from '#engine/store/ffi.ts';
import { ownershipPath } from '#engine/store/ownership.ts';

/** Native checkpoint tests need a positive probe on their actual backing FS. */
export async function checkpointFilesystemReady(
  t: Deno.TestContext,
  result: CheckpointFilesystem,
): Promise<boolean> {
  const reason = 'unavailable' in result
    ? result.unavailable
    : 'deferred' in result
    ? result.deferred
    : undefined;
  if (reason === undefined) return true;
  await t.step({
    name: `checkpoint filesystem not qualified: ${reason}`,
    ignore: true,
    fn: function skippedCheckpointFixture() {},
  });
  return false;
}

/** Release the probe owner before a child acquires the same Store root. */
export async function probeCheckpointFilesystem(
  root: string,
): Promise<CheckpointFilesystem> {
  const ffi = new Turso('./.native/libturso_ffi.so');
  try {
    const owner = await ffi.lockStore(await ownershipPath(root), root);
    try {
      return await new Capacity([root]).prepareCheckpointFilesystem(
        root,
        ffi,
        owner,
      );
    } finally {
      await ffi.unlockStore(owner);
    }
  } finally {
    ffi.close();
  }
}
