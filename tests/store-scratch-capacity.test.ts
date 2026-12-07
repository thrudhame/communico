import { assert, assertEquals, assertRejects } from '@std/assert';
import { Capacity, type CapacityProbe } from '#engine/store/capacity.ts';
import { Turso } from '#engine/store/ffi.ts';
import { StoragePressureError } from '#engine/store/pressure.ts';
import { withStorageHold } from '#engine/store/holds.ts';

const block = 4096;
const space = {
  device: 'scratch-test',
  totalBytes: 1024 * block,
  freeBytes: 128 * block,
  freeInodes: 32,
  blockSize: block,
};

Deno.test('publication retries keep probing the external destination asynchronously', async function publicationRetriesAsync() {
  await withScratchLedger(async (root) => {
    const managed = `${root}/store`;
    await Deno.mkdir(managed);
    const destination = `${root}/external`;
    const external = { ...space, device: 'external' };
    const sampling = Promise.withResolvers<void>();
    let pending: PromiseWithResolvers<typeof external> | undefined;
    let publicationProbes = 0;
    let syncProbes = 0;
    const capacity = new Capacity([managed], null, function probe(path) {
      if (path !== destination) return space;
      publicationProbes++;
      sampling.resolve();
      return pending?.promise ?? { ...external, freeBytes: 0 };
    }, function probeSync() {
      syncProbes++;
      return external;
    });
    const ordinary = await capacity.reserve(`${managed}/stage`, {
      bytes: block,
      inodes: 1,
      metadataBlocks: 0,
    });
    const observation = Promise.withResolvers<typeof external>();
    pending = observation;
    // The first observation has started before the ordinary grant is released.
    const publication = capacity.reservePublication(destination, 1, [block]);
    await Promise.race([sampling.promise, publication]);
    pending = undefined;
    ordinary.release();
    observation.resolve(external);
    await assertRejects(async function retryPublication() {
      (await publication).release();
    }, StoragePressureError);
    assertEquals(publicationProbes, 2);
    assertEquals(syncProbes, 0);
  });
});

Deno.test('reservation assimilates a promise-like async probe before admission', async function reservationAwaitsProbe() {
  await withScratchLedger(async (root) => {
    const stage = `${root}/stage`;
    const refused = Promise.resolve({ ...space, freeBytes: 0 });
    // Promise subclasses/foreign realms need not pass instanceof Promise.
    const foreign = { then: refused.then.bind(refused) } as Promise<
      typeof space
    >;
    const capacity = new Capacity([root], null, function probe(path) {
      return path === stage ? foreign : space;
    });
    await assertRejects(async function reserve() {
      (await capacity.reserve(stage, {
        bytes: block,
        inodes: 1,
        metadataBlocks: 0,
      })).release();
    }, StoragePressureError);
    assertEquals((await capacity.status()).filesystems[0].reservedBytes, 0);
  });
});

Deno.test('publication returns retryable pressure when its async sample overlaps same-device scratch', async function publicationRefusesStaleScratchSample() {
  await withScratchLedger(async (root, scratch) => {
    const destination = `${root}-external`;
    let mutate = false;
    const capacity = new Capacity([root], null, async function probe(path) {
      if (path === destination && mutate) {
        mutate = false;
        assert(notify({ kind: 'cleanup' }));
        assert(notify({ kind: 'settle', scratch: 0n, root: 0n, inodes: 0n }));
      }
      return await Promise.resolve(space);
    }, () => space);
    const { notify } = await capacity.registerScratchRoot(scratch, 1n);
    mutate = true;
    await assertRejects(async function overlappingPublication() {
      (await capacity.reservePublication(destination, 1, [block])).release();
    }, StoragePressureError);
    const fresh = await capacity.reservePublication(destination, 1, [block]);
    fresh.release();
  });
});

Deno.test('status reprobes a missing root using its original logical target', async function statusRetainsProbeTarget() {
  await withScratchLedger(async (root, scratch) => {
    const missing = `${root}/missing`;
    const other = { ...space, device: 'missing-root' };
    const capacity = new Capacity([root, missing], null, function probe(path) {
      return path === missing ? other : space;
    });
    await capacity.registerScratchRoot(scratch, 1n);
    const disk = (await capacity.status()).filesystems.find((disk) =>
      disk.device === other.device
    );
    assert(disk);
    assertEquals(disk.freeBytes, other.freeBytes);
    assertEquals(disk.freeInodes, other.freeInodes);
  });
});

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

Deno.test('scratch ledger bypasses only the explicit software cap during startup', async () => {
  await withScratchLedger(async (root, scratch) => {
    const before =
      (await new Capacity([root]).status()).filesystems[0].usedBytes;
    const free = { ...space, freeBytes: block, freeInodes: 1 };
    const capacity = new Capacity([root], before - 1, () => free, () => free);
    const { notify } = await capacity.registerScratchRoot(scratch, 1n);
    const request = { kind: 'admit' as const, bytes: BigInt(block), inodes: 1 };
    assertEquals(notify(request), false);
    await capacity.duringStartup(async () => {
      const permit = capacity.startupPermit();
      assert(permit?.active);
      assertEquals(
        notify({ ...request, bytes: BigInt(block + 1) }, true),
        false,
      );
      assertEquals(notify({ ...request, inodes: 2 }, true), false);
      assert(notify(request, true));
      assert(notify({ kind: 'settle', scratch: 0n, root: 0n, inodes: 0n }));
      await Promise.resolve();
    });
    assertEquals(capacity.startupPermit(), undefined);
    assertEquals(notify(request), false);
  });
});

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

Deno.test('advisory scratch measurement failure does not fence durable writes', async function advisoryScratchDoesNotFence() {
  await withScratchLedger(async (root, scratch) => {
    const other = `${root}/other`;
    await Deno.mkdir(other);
    const capacity = new Capacity(
      [root],
      128 * block,
      (path) => path.startsWith(other) ? { ...space, device: 'other' } : space,
    );
    const { notify } = await capacity.registerScratchRoot(scratch, 1n, false);
    assert(notify({ kind: 'admit', bytes: 0n, inodes: 1 }));
    assert(notify({ kind: 'uncertain' }));
    assertEquals((await capacity.status()).scratch.accountingUncertain, true);
    for (const path of [`${root}/stage`, `${other}/stage`]) {
      const grant = await capacity.reserve(path, {
        bytes: block,
        inodes: 1,
        metadataBlocks: 0,
      });
      grant.release();
    }
  });
});

Deno.test('physical admission accepts a sample while unrelated scratch mutates', async function scratchEpochIsDeviceLocal() {
  await withScratchLedger(async (root, scratch) => {
    const path = `${root}/other`;
    const other = { ...space, device: 'other' };
    let armed = false;
    let probes = 0;
    const capacity = new Capacity([root], null, (target) => {
      if (target !== path) return space;
      if (++probes === 1) {
        if (armed) mutate();
        return other;
      }
      // A second probe sees unrelated physical pressure that arrived later.
      return { ...other, freeBytes: 0 };
    });
    const { notify } = await capacity.registerScratchRoot(scratch, 1n);
    function mutate() {
      assert(notify({ kind: 'cleanup' }));
      assert(notify({ kind: 'settle', scratch: 0n, root: 0n, inodes: 0n }));
    }
    armed = true;
    const grant = await capacity.reserve(path, {
      bytes: block,
      inodes: 1,
      metadataBlocks: 0,
    });
    grant.release();
  });
});

Deno.test('scratch uncertainty prevents cache eviction on a refused checkpoint retry', async function checkpointPreservesCacheWithoutAccounting() {
  await withScratchLedger(async (root, scratch) => {
    const database = `${root}/data.db`;
    const blob = `${root}/blob`;
    await Deno.writeFile(blob, new Uint8Array(block));
    const capacity = new Capacity([root], null, () => space);
    const { notify } = await capacity.registerScratchRoot(scratch, 1n);
    capacity.registerCacheBlob(blob, {
      accessedMs: 0,
      unleased: () => true,
      removed: () => {},
    });
    const first = await capacity.tryCheckpoint(database);
    assert(first);
    first.finish('refused');
    assert(notify({ kind: 'uncertain' }));
    await assertRejects(
      () => capacity.tryCheckpoint(database),
      StoragePressureError,
    );
    assertEquals((await Deno.stat(blob)).size, block);
  });
});

Deno.test('status identifies an unavailable physical sample during scratch churn', async function statusReportsUnstableSpace() {
  await withScratchLedger(async (root, scratch) => {
    let armed = false;
    let samples = 0;
    let sawStableSample = false;
    const capacity = new Capacity([root], null, () => {
      if (armed) {
        // End the fixture's churn eventually so the old loop fails by its
        // returned result, not by a performance timer or a hung test.
        if (++samples < 64) mutate();
        else sawStableSample = true;
      }
      return space;
    });
    const { notify } = await capacity.registerScratchRoot(scratch, 1n);
    function mutate() {
      assert(notify({ kind: 'cleanup' }));
      assert(notify({ kind: 'settle', scratch: 0n, root: 0n, inodes: 0n }));
    }
    armed = true;
    const status = await capacity.status();
    assertEquals(status.scratch.accountingUncertain, true);
    assertEquals(status.filesystems[0].freeBytes, null);
    assertEquals(status.filesystems[0].freeInodes, null);
    assertEquals(sawStableSample, false);
  });
});

Deno.test('a guarded grant resamples after scratch settles during its physical probe', async function guardedGrantResamplesSettledScratch() {
  await withScratchLedger(async (root, scratch) => {
    const path = `${root}/stage`;
    let invalidate = false;
    const capacity = new Capacity([root], null, function probe(target) {
      if (target === path && invalidate) {
        invalidate = false;
        assert(notify({ kind: 'cleanup' }));
        assert(notify({ kind: 'settle', scratch: 0n, root: 0n, inodes: 0n }));
        return { ...space, freeBytes: 0 };
      }
      return space;
    });
    const { notify } = await capacity.registerScratchRoot(scratch, 1n);
    invalidate = true;
    await withStorageHold(async () => {
      const grant = await capacity.reserve(path, {
        bytes: block,
        inodes: 1,
        metadataBlocks: 0,
      });
      grant.release();
    });
    assertEquals(invalidate, false);
  });
});

Deno.test('checkpoint reserves explicit budget without waiting for another device scratch operation', async function checkpointDoesNotWaitForOtherDevice() {
  await withScratchLedger(async (root, scratch) => {
    const db = `${root}/data.db`;
    const engine = { ...space, device: 'database-test' };
    const budget = 64 * block;
    const capacity = new Capacity(
      [root],
      budget,
      (path) => path === db ? engine : space,
      () => space,
    );
    const { notify } = await capacity.registerScratchRoot(scratch, 1n);
    const accounted = capacity.accountedBytes();
    assert(notify({ kind: 'admit', bytes: BigInt(block), inodes: 1 }));
    try {
      const checkpoint = await capacity.tryCheckpoint(db);
      assert(checkpoint);
      try {
        assertEquals(checkpoint.bytes, budget - accounted - block);
      } finally {
        checkpoint.finish('completed');
      }
    } finally {
      assert(notify({ kind: 'settle', scratch: 0n, root: 0n, inodes: 0n }));
    }
  });
});

Deno.test('overlapping capacity status calls return independent filesystem snapshots', async function statusKeepsItsSnapshot() {
  await withScratchLedger(async (root, scratch) => {
    const capacity = new Capacity([root], null, () => space, () => space);
    const { notify } = await capacity.registerScratchRoot(scratch, 1n);
    const probingQuota = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<boolean>();
    const first = capacity.status();
    const second = capacity.status(function holdQuota() {
      probingQuota.resolve();
      return resume.promise;
    });
    await probingQuota.promise;
    const before = await first;
    const initial = structuredClone(before);
    try {
      assert(notify({ kind: 'admit', bytes: BigInt(block), inodes: 1 }));
      assert(
        notify({
          kind: 'settle',
          scratch: BigInt(block),
          root: 0n,
          inodes: 1n,
        }),
      );
    } finally {
      resume.resolve(true);
    }
    const after = await second;
    assertEquals(after.scratch.currentBytes, block);
    assertEquals(
      after.filesystems[0].usedBytes,
      initial.filesystems[0].usedBytes + block,
    );
    assertEquals(after.filesystems[0].quotaBackstop, true);
    assertEquals(before, initial);
    assert(
      before.filesystems[0].checkpoint !== after.filesystems[0].checkpoint,
    );
  });
});

Deno.test('a stale guarded sample releases the lane to an unrelated grant', async function staleSampleYieldsLane() {
  await withScratchLedger(async (root, scratch) => {
    const path = `${root}/stage`;
    const other = `${root}/independent`;
    const footprint = { bytes: block, inodes: 1, metadataBlocks: 0 };
    const order: string[] = [];
    let outside: Promise<void> | undefined;
    const capacity = new Capacity([root], null, function probe(target) {
      if (target === other) {
        order.push('unrelated');
        return { ...space, device: 'independent' };
      }
      if (target === path) {
        order.push('scratch device');
        if (!outside) {
          outside = capacity.reserve(other, footprint).then((grant) =>
            grant.release()
          );
          assert(notify({ kind: 'cleanup' }));
          assert(notify({ kind: 'settle', scratch: 0n, root: 0n, inodes: 0n }));
        }
      }
      return space;
    });
    const { notify } = await capacity.registerScratchRoot(scratch, 1n);
    await withStorageHold(async () => {
      const grant = await capacity.reserve(path, footprint);
      grant.release();
    });
    await outside;
    assertEquals(order.slice(0, 3), [
      'scratch device',
      'unrelated',
      'scratch device',
    ]);
  });
});

Deno.test('status joins a scan invalidated before its own call by the last scratch retirement', async function sharedStatusUsesScanEpoch() {
  await withScratchLedger(async (root, scratch) => {
    const other = `${root}/other`;
    await Deno.mkdir(other);
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    let blockScan = false;
    let freeBytes = space.freeBytes;
    const capacity = new Capacity(
      [root, other],
      null,
      async function probe(path) {
        if (blockScan && path === other) {
          blockScan = false;
          entered.resolve();
          await proceed.promise;
        }
        return { ...space, freeBytes };
      },
    );
    const { notify, release } = await capacity.registerScratchRoot(scratch, 1n);
    blockScan = true;
    const first = capacity.status();
    await entered.promise;
    assert(notify({ kind: 'cleanup' }));
    assert(notify({ kind: 'settle', scratch: 0n, root: 0n, inodes: 0n }));
    release();
    freeBytes += block;
    const next = capacity.status();
    proceed.resolve();
    assertEquals((await first).filesystems[0].freeBytes, freeBytes);
    assertEquals((await next).filesystems[0].freeBytes, freeBytes);
  });
});

Deno.test('status reports scratch and filesystem usage from one turn', async function statusProjectsOneSnapshot() {
  await withScratchLedger(async (root, scratch) => {
    let onSample: (() => void) | undefined;
    const capacity = new Capacity([root], null, function observe() {
      onSample?.();
      return space;
    });
    const { notify } = await capacity.registerScratchRoot(scratch, 1n);
    const before = await capacity.status();
    let live = 0;
    // Settle at each stage from an already resolved statfs through status
    // delivery. Regardless of which side sees the settlement, both views
    // must agree; none of these cases depends on a wall clock.
    for (let turns = 0; turns < 8; turns++) {
      let samples = 0;
      const done = Promise.withResolvers<void>();
      onSample = function scheduleSettlement() {
        if (++samples !== 2) return;
        let remaining = turns;
        queueMicrotask(function settleAfterTurns() {
          if (remaining-- > 0) {
            queueMicrotask(settleAfterTurns);
            return;
          }
          assert(notify({ kind: 'cleanup' }));
          assert(
            notify({
              kind: 'settle',
              scratch: BigInt(block),
              root: 0n,
              inodes: 0n,
            }),
          );
          live += block;
          done.resolve();
        });
      };
      const status = await capacity.status();
      await done.promise;
      assertEquals(
        status.filesystems[0].usedBytes,
        before.filesystems[0].usedBytes + status.scratch.currentBytes,
      );
    }
    onSample = undefined;
    assertEquals((await capacity.status()).scratch.currentBytes, live);
  });
});

Deno.test('a fitting ordinary grant completes while async scratch samples keep changing', async function fittingGrantSurvivesChurn() {
  await withScratchLedger(async (root, scratch) => {
    const path = `${root}/stage`;
    const signal = new AbortController();
    let sampling = false;
    let invalidations = 0;
    const capacity = new Capacity([root], null, function churn(target) {
      if (sampling && target === path) {
        if (++invalidations === 2) {
          // The test must fail with a causal assertion, not a hung retry.
          signal.abort(
            new Error('ordinary grant repeated its stale async sample'),
          );
          return Promise.resolve(space);
        }
        assert(notify({ kind: 'cleanup' }));
        assert(notify({ kind: 'settle', scratch: 0n, root: 0n, inodes: 0n }));
      }
      return Promise.resolve(space);
    }, () => space);
    const { notify } = await capacity.registerScratchRoot(scratch, 1n);
    sampling = true;
    const grant = await capacity.reserveNative(
      path,
      1,
      block,
      false,
      signal.signal,
    );
    grant.release();
    assertEquals(invalidations, 1);
  });
});

Deno.test('concurrent checkpoint gates share Store filesystem qualification', async function checkpointGatesShareQualification() {
  await withScratchLedger(async (root) => {
    const capacity = new Capacity([root], null, () => space);
    const ffi = new Turso('./.native/libturso_ffi.so');
    let plans = 0;
    let probes = 0;
    try {
      ffi.checkpointFilesystem = function qualify(_owner, plan) {
        if (plan) {
          probes++;
          return Promise.resolve({
            inPlace: true,
            allocationUnit: block,
            preparedNoCow: false,
          });
        }
        if (++plans === 1) return Promise.resolve({ deferred: 'startup' });
        return Promise.resolve({ plan: 'test', bytes: block });
      };
      assertEquals(await capacity.prepareCheckpointFilesystem(root, ffi, 1), {
        deferred: 'startup',
      });
      assertEquals(
        await Promise.all([
          capacity.checkpointOwner(ffi),
          capacity.checkpointOwner(ffi),
        ]),
        [1, 1],
      );
      assertEquals(probes, 1);
      assertEquals(plans, 2);
      assertEquals(capacity.checkpointFilesystemFor(ffi), {
        inPlace: true,
        allocationUnit: block,
        preparedNoCow: false,
      });
    } finally {
      ffi.close();
    }
  });
});
