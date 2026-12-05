import { assert, assertEquals, assertRejects } from '@std/assert';
import { Capacity, type CapacityProbe } from '#engine/store/capacity.ts';
import { StoragePressureError } from '#engine/store/pressure.ts';

const block = 4096;
const space = {
  device: 'scratch-test',
  totalBytes: 1024 * block,
  freeBytes: 128 * block,
  freeInodes: 32,
  blockSize: block,
};

async function withScratchLedger(
  test: (root: string, scratch: string) => Promise<void>,
) {
  const root = await Deno.realPath(await Deno.makeTempDir());
  const scratch = `${root}/.scratch`;
  try {
    await Deno.mkdir(scratch);
    await test(root, scratch);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test('scratch ledger spends software headroom and never charges allocated blocks twice', async () => {
  await withScratchLedger(async (root, scratch) => {
    const before =
      (await new Capacity([root]).status()).filesystems[0].usedBytes;
    const free = { ...space };
    const capacity = new Capacity(
      [root],
      before + 4 * block,
      () => free,
      () => free,
    );
    const { notify: event } = await capacity.registerScratchRoot(scratch, 1n);
    const stage = `${root}/stage`;
    const grant = await capacity.reserve(stage, {
      bytes: block,
      inodes: 1,
      metadataBlocks: 0,
    });
    try {
      assertEquals(
        event({ kind: 'admit', bytes: BigInt(4 * block), inodes: 0 }),
        false,
      );
      free.freeInodes = 1;
      assertEquals(event({ kind: 'admit', bytes: 0n, inodes: 1 }), false);
      free.freeInodes = 2;
      assert(event({ kind: 'admit', bytes: BigInt(3 * block), inodes: 1 }));
      assert(
        event({
          kind: 'settle',
          scratch: BigInt(2 * block),
          root: BigInt(block),
          inodes: 1n,
        }),
      );
      const status = await capacity.status();
      assertEquals(status.scratch, {
        currentBytes: 2 * block,
        peakBytes: 2 * block,
        observedPeakBytes: 2 * block,
      });
      assertEquals(status.filesystems[0].reservedBytes, block);
      assertEquals(status.filesystems[0].usedBytes, before + 3 * block);
    } finally {
      grant.release();
    }
    free.freeBytes = block;
    free.freeInodes = 1;
    const ordinary = await capacity.reserve(stage, {
      bytes: block,
      inodes: 1,
      metadataBlocks: 0,
    });
    ordinary.release();
    const checkpoint = await capacity.tryCheckpoint(`${root}/data.db`);
    assert(checkpoint);
    assertEquals(checkpoint.bytes, block);
    assertEquals(
      event({ kind: 'admit', bytes: BigInt(block), inodes: 0 }),
      false,
    );
    checkpoint.finish();
    assert(event({ kind: 'cleanup' }));
    assert(
      event({
        kind: 'settle',
        scratch: BigInt(-2 * block),
        root: 0n,
        inodes: -1n,
      }),
    );
    const after = await capacity.status();
    assertEquals(after.filesystems[0].usedBytes, before + block);
    assertEquals(after.scratch, {
      currentBytes: 0,
      peakBytes: 2 * block,
      observedPeakBytes: 2 * block,
    });
  });
});

Deno.test('scratch brackets invalidate a paused physical sample even before settlement', async () => {
  await withScratchLedger(async (root, scratch) => {
    let next: (() => Promise<typeof space>) | undefined;
    const free = { ...space };
    const probe: CapacityProbe = () => next ? next() : free;
    const capacity = new Capacity([root], null, probe, () => free);
    const { notify: event } = await capacity.registerScratchRoot(scratch, 1n);
    const sampling = Promise.withResolvers<void>();
    const sample = Promise.withResolvers<typeof space>();
    next = () => {
      next = undefined;
      sampling.resolve();
      return sample.promise;
    };
    const ordinary = capacity.reserve(`${root}/stage`, {
      bytes: block,
      inodes: 1,
      metadataBlocks: 0,
    });
    let granted = false;
    void ordinary.then((grant) => {
      granted = true;
      grant.release();
    }, () => {});
    await Promise.race([
      sampling.promise,
      ordinary.then(() => {
        throw new Error('reservation returned without probing');
      }),
    ]);
    assert(event({ kind: 'admit', bytes: BigInt(block), inodes: 0 }));
    free.freeBytes = 0;
    sample.resolve(space);
    // Let the queued continuation inspect the stale sample while the native
    // mutation is still open, before a settlement can invalidate it again.
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(granted, false);
    assert(
      event({ kind: 'settle', scratch: BigInt(block), root: 0n, inodes: 0n }),
    );
    await assertRejects(() => ordinary, StoragePressureError);
    assertEquals((await capacity.status()).filesystems[0].freeBytes, 0);
  });
});

Deno.test('status resamples after scratch drains and the last owner retires during a quota probe', async () => {
  await withScratchLedger(async (root, scratch) => {
    const capacity = new Capacity([root], null, () => space, () => space);
    const { notify, release } = await capacity.registerScratchRoot(scratch, 1n);
    const before = (await capacity.status()).filesystems[0].usedBytes;
    assert(notify({ kind: 'admit', bytes: BigInt(block), inodes: 1 }));
    assert(
      notify({ kind: 'settle', scratch: BigInt(block), root: 0n, inodes: 1n }),
    );
    const status = await capacity.status(() => {
      assert(notify({ kind: 'cleanup' }));
      assert(
        notify({
          kind: 'settle',
          scratch: -BigInt(block),
          root: 0n,
          inodes: -1n,
        }),
      );
      release();
      return Promise.resolve(false);
    });
    assertEquals(status.scratch.currentBytes, 0);
    assertEquals(status.filesystems[0].usedBytes, before);
    assertEquals(status.filesystems[0].protectedBytes, before);
  });
});

Deno.test('scratch registrations serialize on one runtime and retain overspent residuals until swept', async () => {
  await withScratchLedger(async (root, scratch) => {
    const second = `${root}/second`;
    await Deno.mkdir(second);
    const capacity = new Capacity([root], null, () => space, () => space);
    const { notify, release } = await capacity.registerScratchRoot(scratch, 1n);
    await assertRejects(
      () => capacity.registerScratchRoot(second, 2n),
      Error,
      'do not share the native runtime',
    );
    assert(notify({ kind: 'admit', bytes: BigInt(block), inodes: 1 }));
    assertEquals(
      notify({
        kind: 'settle',
        scratch: BigInt(2 * block),
        root: 0n,
        inodes: 1n,
      }),
      false,
    );
    release();
    assertEquals(notify({ kind: 'admit', bytes: 0n, inodes: 0 }), false);
    const retained = await capacity.status();
    assertEquals(retained.filesystems[0].reservedBytes, block);
    assertEquals(retained.scratch.currentBytes, 2 * block);
    assertEquals(retained.scratch.accountingUncertain, true);
    // Next startup under the lock has swept and established an empty root.
    const reopened = await capacity.registerScratchRoot(scratch, 2n);
    reopened.release();
    const swept = await capacity.status();
    assertEquals(swept.filesystems[0].reservedBytes, 0);
    assertEquals(swept.scratch.currentBytes, 0);
    assertEquals(swept.scratch.peakBytes, 2 * block);
    assertEquals(swept.scratch.accountingUncertain, true);
  });
});

Deno.test('uncertain scratch keeps its pending charge but does not strand grant waiters', async () => {
  await withScratchLedger(async (root, scratch) => {
    const capacity = new Capacity([root], null, () => space, () => space);
    const { notify: event } = await capacity.registerScratchRoot(scratch, 1n);
    assert(event({ kind: 'admit', bytes: BigInt(block), inodes: 1 }));
    assert(event({ kind: 'uncertain' }));
    await assertRejects(
      () =>
        capacity.reserve(`${root}/stage`, {
          bytes: block,
          inodes: 1,
          metadataBlocks: 0,
        }),
      StoragePressureError,
    );
    assert(
      event({ kind: 'settle', scratch: BigInt(block), root: 0n, inodes: 1n }),
    );
    const status = await capacity.status();
    assertEquals(status.filesystems[0].reservedBytes, block);
    assertEquals(status.scratch.accountingUncertain, true);
    assert(event({ kind: 'cleanup' }));
    assert(
      event({ kind: 'settle', scratch: BigInt(-block), root: 0n, inodes: -1n }),
    );
  });
});
