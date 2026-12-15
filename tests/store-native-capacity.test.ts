import {
  Capacity,
  type CapacityProbe,
  mayWaitForStorage,
} from '#engine/store/capacity.ts';
import { Db } from '#engine/store/db.ts';
import { StoreError, Turso } from '#engine/store/ffi.ts';
import { withStorageHold } from '#engine/store/holds.ts';
import {
  checkpointFloorBytes,
  checkpointReservationBytes,
  growReservationBytes,
  reserveNativeWithFallback,
  writeFrames,
} from '#engine/store/native-reservation.ts';
import {
  StorageBusyError,
  StoragePressureError,
} from '#engine/store/pressure.ts';
import { assert, assertEquals, assertRejects } from '@std/assert';
import { dirname } from '@std/path';

const MiB = 1024 * 1024;

async function fixture(
  test: (db: Db, ffi: Turso, capacity: Capacity) => Promise<void>,
  probe?: CapacityProbe,
) {
  const root = await Deno.realPath(await Deno.makeTempDir());
  const ffi = new Turso('./.native/libturso_ffi.so');
  const capacity = new Capacity([root], 64 * MiB, probe);
  let db: Db | undefined;
  try {
    await Deno.mkdir(`${root}/source`);
    db = await Db.open(ffi, `${root}/source/data.db`, MiB, undefined, capacity);
    await db.exec('CREATE TABLE records(n INTEGER PRIMARY KEY)');
    await test(db, ffi, capacity);
  } finally {
    await db?.close();
    ffi.close();
    await Deno.remove(root, { recursive: true });
  }
}

const space = {
  device: 'native-test',
  totalBytes: 128 * MiB,
  freeBytes: 128 * MiB,
  freeInodes: 1024,
  blockSize: 4096,
};

Deno.test('guarded storage can wait only for active checkpoint contention', function storageWaitPolicy() {
  const released = Promise.resolve();
  const ordinary = new StorageBusyError(released);
  const checkpoint = new StorageBusyError(released, true);
  assertEquals(ordinary.checkpoint, false);
  assertEquals(mayWaitForStorage(false, ordinary), true);
  assertEquals(mayWaitForStorage(false, checkpoint), true);
  assertEquals(mayWaitForStorage(true, ordinary), false);
  assertEquals(mayWaitForStorage(true, checkpoint), true);
  assertEquals(mayWaitForStorage(false, new StoragePressureError()), false);
  assertEquals(mayWaitForStorage(true, new Error()), false);
});

Deno.test('native reservation growth doubles work without counting undo', function growOnlyWork() {
  const grant = {
    ...space,
    bytes: 16384,
    undoBytes: 8192,
    creates: 2,
    track() {},
    release() {},
  };
  assertEquals(growReservationBytes(12288, grant), 16384);
  assertEquals(growReservationBytes(20480, grant), 20480);
  assertEquals(growReservationBytes(4096, { ...grant, bytes: 8192 }), 4096);
});

Deno.test('checkpoint floor counts the database and one copy of the logical log', function checkpointFloorCountsBaseFootprint() {
  const overhead = writeFrames('PRAGMA wal_checkpoint(TRUNCATE)');
  assertEquals(checkpointFloorBytes(0, 0), overhead);
  assertEquals(checkpointFloorBytes(8 * MiB, 2 * MiB), overhead + 10 * MiB);
});

Deno.test('checkpoint reservation counts MVCC conversion and existing WAL replay', function checkpointSeedCountsBothSidecars() {
  const overhead = writeFrames('PRAGMA wal_checkpoint(TRUNCATE)');
  assertEquals(checkpointReservationBytes(0, 0, 0), overhead);
  assertEquals(
    checkpointReservationBytes(8 * MiB, 2 * MiB, MiB),
    overhead + 18 * MiB,
  );
});

Deno.test('native reservation fallback tries the exact minimum once under pressure', async function fallbackReservesTheMinimum() {
  const root = await Deno.makeTempDir();
  try {
    const capacity = new Capacity([root], 3 * 4096, () => space);
    const reserve = capacity.reserveNative.bind(capacity);
    const tryReserve = capacity.tryReserveNativeOnce.bind(capacity);
    const requested: unknown[] = [];
    capacity.tryReserveNativeOnce = function observeSpeculation(...args) {
      requested.push(args);
      return tryReserve(...args);
    };
    capacity.reserveNative = function observeReservation(...args) {
      requested.push(args);
      return reserve(...args);
    };
    const path = `${root}/data.db`;
    const signal = new AbortController().signal;
    const grant = await reserveNativeWithFallback(
      capacity,
      path,
      0,
      16384,
      8192,
      false,
      signal,
    );
    grant.release();
    assertEquals(grant.bytes, 8192);
    assertEquals(requested, [
      [path, 0, 16384, false, signal],
      [path, 0, 8192, false, signal],
    ]);
    requested.length = 0;
    const minimum = await reserveNativeWithFallback(
      capacity,
      path,
      0,
      4096,
      8192,
      false,
    );
    minimum.release();
    assertEquals(minimum.bytes, 8192);
    await assertRejects(
      () => reserveNativeWithFallback(capacity, path, 0, 16384, 16384, false),
      StoragePressureError,
    );
    assertEquals(requested, [
      [path, 0, 8192, false, undefined],
      [path, 0, 16384, false, undefined],
    ]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (const kind of ['direct fallback', 'managed transaction'] as const) {
  Deno.test(`native reservation contention: ${kind} completes before the concurrent reservation is released`, async function minimumFitsWhileHeld() {
    const block = space.blockSize;
    let available = space;
    await fixture(async (db, ffi, capacity) => {
      // Two file creations cost 10 blocks; work and undo cost 6 at the
      // minimum or 8 when doubled. Leave 17 blocks after the concurrent grant.
      available = { ...space, freeBytes: 25 * block };
      const concurrent = await capacity.reserve(`${dirname(db.path)}/upload`, {
        bytes: 8 * block,
        inodes: 0,
        metadataBlocks: 0,
      });
      const waitForRelease = capacity['waitForRelease'];
      let completion: Promise<void> | undefined;
      try {
        await assertRejects(
          () => capacity.tryReserveNative(db.path, 2, 4 * block),
          StorageBusyError,
        );
        const minimum = await capacity.tryReserveNative(db.path, 2, 3 * block);
        minimum.release();

        // Race actual completion against entry to the FIFO's release wait.
        // Neither outcome needs a timer or the concurrent grant to be released.
        const queued = Promise.withResolvers<string>();
        capacity['waitForRelease'] = function observeWait(...args) {
          queued.resolve('waiting for the concurrent reservation');
          return waitForRelease.apply(capacity, args);
        };
        completion = run();
        assertEquals(
          await Promise.race([
            completion.then(() => 'completed'),
            queued.promise,
          ]),
          'completed',
        );
      } finally {
        capacity['waitForRelease'] = waitForRelease;
        concurrent.release();
        await completion?.catch(() => undefined);
      }
      assertEquals((await capacity.status()).filesystems[0].reservedBytes, 0);

      async function run() {
        if (kind === 'direct fallback') {
          const grant = await reserveNativeWithFallback(
            capacity,
            db.path,
            2,
            4 * block,
            3 * block,
          );
          grant.release();
          assertEquals(grant.bytes - grant.undoBytes, 3 * block);
          return;
        }
        const execute = ffi.execute.bind(ffi);
        let writes = 0;
        ffi.execute = function refuseFirstWrite(...args) {
          return ++writes === 1
            ? Promise.reject(
              new StoreError(13, 'database is full', 'DatabaseFull', 3 * block),
            )
            : execute(...args);
        };
        await db.tx((conn) =>
          conn.execute('INSERT INTO records VALUES (?)', [7])
        );
        assertEquals(writes, 2);
        assertEquals(await db.query('SELECT n FROM records'), [{ n: 7 }]);
      }
    }, () => available);
  });
}

Deno.test('guarded transaction commits when only the shortfall minimum fits', async function transactionUsesExactMinimum() {
  let available = space;
  await fixture(async (db, ffi, capacity) => {
    const block = space.blockSize;
    available = { ...space, freeBytes: 17 * block };
    const execute = ffi.execute.bind(ffi);
    const reserve = capacity.reserveNative.bind(capacity);
    const tryReserve = capacity.tryReserveNativeOnce.bind(capacity);
    const order: string[] = [];
    let writes = 0;
    ffi.execute = function refuseFirstWrite(...args) {
      order.push('write');
      return ++writes === 1
        ? Promise.reject(
          new StoreError(13, 'database is full', 'DatabaseFull', 3 * block),
        )
        : execute(...args);
    };
    capacity.tryReserveNativeOnce = function observeSpeculation(...args) {
      order.push(`try ${args[2]}`);
      return tryReserve(...args);
    };
    capacity.reserveNative = function observeRetry(...args) {
      order.push(`reserve ${args[2]}`);
      return reserve(...args);
    };
    await db.tx((conn) => conn.execute('INSERT INTO records VALUES (?)', [7]));
    assertEquals(order, [
      'write',
      `try ${4 * block}`,
      `reserve ${3 * block}`,
      'write',
    ]);
    assertEquals(await db.query('SELECT n FROM records'), [{ n: 7 }]);
    assertEquals((await capacity.status()).filesystems[0].reservedBytes, 0);
  }, () => available);
});

Deno.test('guarded snapshot export checkpoints when the enlarged estimate exceeds headroom', async function snapshotUsesCheckpointFloor() {
  let available = space;
  await fixture(async (db, ffi, capacity) => {
    const count = 4096;
    await db.execute(
      `WITH RECURSIVE numbers(n) AS (
        SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < ?
      ) INSERT INTO records SELECT n FROM numbers`,
      [count],
    );

    // The integer rows produce a larger MVCC log than the checkpoint's
    // actual page writes. Leave room for the latter and undo, but not 4x log.
    available = { ...space, freeBytes: 320 * 1024 };
    const tryReserve = capacity.tryReserveNativeOnce.bind(capacity);
    const refused: number[] = [];
    capacity.tryReserveNativeOnce = async function observeRefusal(...args) {
      try {
        return await tryReserve(...args);
      } catch (error) {
        if (error instanceof StoragePressureError) refused.push(args[2]);
        throw error;
      }
    };

    const target = `${dirname(db.path)}/snapshot`;
    await Deno.mkdir(target);
    const output = `${target}/data.db`;
    const snapshot = await db.readSnapshot();
    try {
      await snapshot.export(output);
    } finally {
      await snapshot.release();
    }
    assert(
      2 * refused[0] > available.freeBytes,
      `expected a checkpoint estimate that did not fit: ${refused}`,
    );
    const copy = await Db.open(ffi, output, MiB);
    try {
      assertEquals(
        await copy.query('SELECT n FROM records ORDER BY n'),
        Array.from({ length: count }, (_, i) => ({ n: i + 1 })),
      );
    } finally {
      await copy.close();
    }
    assertEquals((await capacity.status()).filesystems[0].reservedBytes, 0);
  }, () => available);
});

for (const outerHold of [false, true]) {
  const context = outerHold ? ' under an outer storage hold' : '';
  Deno.test(`snapshot export refuses a stalled reservation${context}`, async function exportDuringReservation() {
    let available = space;
    await fixture(async (db, _ffi, capacity) => {
      const target = `${dirname(db.path)}/snapshot`;
      await Deno.mkdir(target);
      const output = `${target}/data.db`;
      const snapshot = await db.readSnapshot();
      try {
        available = { ...space, freeBytes: MiB };
        const upload = await capacity.reserve(`${dirname(db.path)}/upload`, {
          bytes: MiB - space.blockSize,
          inodes: 1,
          metadataBlocks: 0,
        });
        const waitForRelease = capacity['waitForRelease'];
        const waiting = Promise.withResolvers<string>();
        capacity['waitForRelease'] = function observeWait(...args) {
          waiting.resolve('waiting for the stalled reservation');
          return waitForRelease.apply(capacity, args);
        };
        const exporting = outerHold
          ? withStorageHold(() => snapshot.export(output))
          : snapshot.export(output);
        try {
          assertEquals(
            await Promise.race([
              assertRejects(() => exporting, StorageBusyError).then(() =>
                'refused'
              ),
              waiting.promise,
            ]),
            'refused',
          );
          await assertRejects(() => Deno.stat(output), Deno.errors.NotFound);
        } finally {
          capacity['waitForRelease'] = waitForRelease;
          upload.release();
          await exporting.catch(() => undefined);
        }
      } finally {
        await snapshot.release();
      }
      assertEquals((await capacity.status()).filesystems[0].reservedBytes, 0);
    }, () => available);
  });
}

for (
  const [contendedRetry, behavior] of [
    [false, 'waits for another database checkpoint'],
    [true, 'refuses a stalled reservation after a checkpoint'],
  ] as const
) {
  Deno.test(`snapshot export ${behavior}`, async function exportDuringCheckpoint() {
    let available = space;
    await fixture(async (db, ffi, capacity) => {
      const values = [1, 4, 7];
      await db.execute('INSERT INTO records VALUES (?), (?), (?)', values);
      const otherDir = `${dirname(dirname(db.path))}/other`;
      await Deno.mkdir(otherDir);
      const other = await Db.open(
        ffi,
        `${otherDir}/data.db`,
        MiB,
        undefined,
        capacity,
      );
      try {
        const target = `${dirname(db.path)}/snapshot`;
        await Deno.mkdir(target);
        const output = `${target}/data.db`;
        const snapshot = await db.readSnapshot();
        try {
          const checkpoint = await capacity.tryCheckpoint(other.path);
          assert(checkpoint);
          const waitForRelease = capacity['waitForRelease'];
          const waiting = Promise.withResolvers<'waiting for checkpoint'>();
          const retry = Promise.withResolvers<void>();
          const waitingAgain = Promise.withResolvers<'waiting again'>();
          let waits = 0;
          capacity['waitForRelease'] = async function observeWait(...args) {
            if (++waits === 1) {
              waiting.resolve('waiting for checkpoint');
              await retry.promise;
            } else {
              waitingAgain.resolve('waiting again');
            }
            return waitForRelease.apply(capacity, args);
          };
          const exporting = snapshot.export(output);
          const result = exporting.then(
            () => 'published' as const,
            (error: unknown) => error,
          );
          let upload;
          try {
            assertEquals(
              await Promise.race([result, waiting.promise]),
              'waiting for checkpoint',
            );
            assertEquals(capacity['fifo'].size, 0);
            await assertRejects(() => Deno.stat(output), Deno.errors.NotFound);
            checkpoint.finish('completed');
            if (contendedRetry) {
              // An independent upload takes capacity before the export retries.
              available = { ...space, freeBytes: MiB };
              upload = await capacity.reserve(`${otherDir}/upload`, {
                bytes: MiB - space.blockSize,
                inodes: 1,
                metadataBlocks: 0,
              });
            }
            retry.resolve();
            if (contendedRetry) {
              const outcome = await Promise.race([
                result,
                waitingAgain.promise,
              ]);
              assert(outcome instanceof StorageBusyError);
              assertEquals(outcome.checkpoint, false);
              await assertRejects(
                () => Deno.stat(output),
                Deno.errors.NotFound,
              );
            } else {
              await exporting;
            }
          } finally {
            capacity['waitForRelease'] = waitForRelease;
            checkpoint.finish('completed');
            retry.resolve();
            upload?.release();
            await result;
          }
        } finally {
          await snapshot.release();
        }
        if (!contendedRetry) {
          const copy = await Db.open(ffi, output, MiB);
          try {
            assertEquals(
              await copy.query('SELECT n FROM records ORDER BY n'),
              values.map((n) => ({ n })),
            );
          } finally {
            await copy.close();
          }
        }
        assertEquals((await capacity.status()).filesystems[0].reservedBytes, 0);
      } finally {
        await other.close();
      }
    }, () => available);
  });
}

Deno.test('reservation regression: a large snapshot checkpoints in one staging attempt', async function largeSnapshotCheckpointsInOnePass() {
  await fixture(async (db, ffi, capacity) => {
    await db.exec('ALTER TABLE records ADD COLUMN payload TEXT');
    const prefix = 'payload '.repeat(600);
    const count = 1024;
    for (let start = 0; start < count; start += 128) {
      const numbers = Array.from({ length: 128 }, (_, i) => start + i);
      await db.execute(
        `INSERT INTO records VALUES ${numbers.map(() => '(?, ?)').join(',')}`,
        numbers.flatMap((n) => [n, `${prefix}${n}`]),
      );
    }
    assert((await Deno.stat(`${db.path}-log`)).size > 4 * MiB);

    const open = ffi.open.bind(ffi);
    const checkpoint = ffi.checkpoint.bind(ffi);
    const logSizes: number[] = [];
    const shortfalls: number[] = [];
    let stagingPath: string | undefined;
    let attempts = 0;
    ffi.open = function observeStagingOpen(path, ...args) {
      if (path.includes('/.logical-')) {
        stagingPath = path;
        assert(
          ++attempts <= 2,
          `third staging attempt after checkpoint shortfalls: ${shortfalls}`,
        );
      }
      return open(path, ...args);
    };
    ffi.checkpoint = async function observeStagingCheckpoint(...args) {
      if (stagingPath) {
        logSizes.push((await Deno.stat(`${stagingPath}-log`)).size);
      }
      try {
        return await checkpoint(...args);
      } catch (error) {
        if (error instanceof StoreError && error.requiredWriteBytes) {
          shortfalls.push(error.requiredWriteBytes);
        }
        throw error;
      }
    };

    const target = `${dirname(db.path)}/snapshot`;
    await Deno.mkdir(target);
    const output = `${target}/data.db`;
    const snapshot = await db.readSnapshot();
    try {
      await snapshot.export(output);
    } finally {
      await snapshot.release();
      ffi.open = open;
      ffi.checkpoint = checkpoint;
    }
    assertEquals(attempts, 1);
    assertEquals(shortfalls, []);
    assert(logSizes.length > 1);
    assert(logSizes.slice(0, -1).every((bytes) => bytes >= MiB));
    assert(Math.max(...logSizes) <= 2 * MiB, `checkpoint logs: ${logSizes}`);
    const copy = await Db.open(ffi, output, MiB);
    try {
      const rows = await copy.query(
        'SELECT n, payload FROM records ORDER BY n',
      );
      assertEquals(rows.length, count);
      rows.forEach(({ n, payload }, i) => {
        assertEquals(n, i);
        assert(payload === `${prefix}${i}`, `restored payload for row ${i}`);
      });
      assertEquals((await capacity.status()).filesystems[0].reservedBytes, 0);
    } finally {
      await copy.close();
    }
  });
});

for (const kind of ['export', 'transaction'] as const) {
  Deno.test(`reservation regression: ${kind} grows successive shortfalls geometrically`, async function shortfallsGrowGeometrically() {
    await fixture(async (db, ffi) => {
      const payload = 'x'.repeat(65536);
      if (kind === 'export') {
        await db.exec('ALTER TABLE records ADD COLUMN payload TEXT');
        await db.execute('INSERT INTO records VALUES (7, ?)', [payload]);
      }
      const setLimit = ffi.setLimit.bind(ffi);
      const execute = ffi.execute.bind(ffi);
      const limits = new Map<number, number>();
      const work: number[] = [];
      ffi.setLimit = function observeWork(handle, grant, undo) {
        limits.set(handle, grant.bytes - undo);
        return setLimit(handle, grant, undo);
      };
      ffi.execute = function injectShortfall(handle, sql, values) {
        if (/^INSERT INTO "?records"?/i.test(sql)) {
          const current = limits.get(handle)!;
          assert(current > 0);
          work.push(current);
          if (current < work[0] * 100) {
            return Promise.reject(
              new StoreError(
                13,
                'database is full',
                'DatabaseFull',
                current + 4096,
              ),
            );
          }
        }
        return execute(handle, sql, values);
      };
      if (kind === 'export') {
        const snapshot = await db.readSnapshot();
        const target = `${dirname(db.path)}/snapshot`;
        await Deno.mkdir(target);
        const output = `${target}/data.db`;
        try {
          await snapshot.export(output);
        } finally {
          await snapshot.release();
        }
        const copy = await Db.open(ffi, output, MiB);
        try {
          assertEquals(await copy.query('SELECT n, payload FROM records'), [{
            n: 7,
            payload,
          }]);
        } finally {
          await copy.close();
        }
      } else {
        await db.tx((conn) =>
          conn.execute('INSERT INTO records VALUES (?)', [7])
        );
        assertEquals(await db.query('SELECT n FROM records'), [{ n: 7 }]);
      }
      assert(
        work.at(-1)! >= work[0] * 100,
        `${kind} must reach the work target`,
      );
      assert(work.length <= 8, `${kind} took ${work.length} write attempts`);
      for (let i = 1; i < work.length; i++) assert(work[i] >= 2 * work[i - 1]);
    });
  });
}

Deno.test('a live transaction rolls back before resampling storage after scratch settles', async function settledScratchDefersTheLiveWrite() {
  let observe: CapacityProbe = () => space;
  await fixture(async (db, ffi, capacity) => {
    const scratch = `${dirname(dirname(db.path))}/.scratch`;
    await Deno.mkdir(scratch);
    const { notify } = await capacity.registerScratchRoot(scratch, 1n);
    const order: string[] = [];
    const rollback = ffi.rollback.bind(ffi);
    ffi.rollback = async function observeRollback(handle) {
      await rollback(handle);
      order.push('rollback');
    };
    observe = function invalidateFirstWrite(path) {
      if (path === db.path) {
        order.push('sample');
        if (order.length === 1) {
          assert(notify({ kind: 'cleanup' }));
          assert(notify({ kind: 'settle', scratch: 0n, root: 0n, inodes: 0n }));
          return { ...space, freeBytes: 0 };
        }
      }
      return space;
    };
    await db.tx((conn) => conn.execute('INSERT INTO records VALUES (1)'));
    assertEquals(order, ['sample', 'rollback', 'sample']);
    assertEquals(await db.query('SELECT n FROM records'), [{ n: 1 }]);
  }, (path) => observe(path));
});

Deno.test('guarded snapshot export waits for native scratch settlement without holding the lane', async function exportWaitsOnlyForScratch() {
  let observe: CapacityProbe = () => space;
  await fixture(async (db, ffi, capacity) => {
    const root = dirname(dirname(db.path));
    const scratch = `${root}/.scratch`;
    const independent = `${root}/independent`;
    const output = `${root}/snapshot/data.db`;
    await Deno.mkdir(scratch);
    await Deno.mkdir(dirname(output));
    const { notify } = await capacity.registerScratchRoot(scratch, 1n);
    await db.exec('INSERT INTO records VALUES (7)');
    const snapshot = await db.readSnapshot();
    const later = await db.readSnapshot();
    const entered = Promise.withResolvers<void>();
    const sampled = Promise.withResolvers<typeof space>();
    const order: string[] = [];
    const state: { phase: 'initial' | 'pending' | 'settled' | 'full' } = {
      phase: 'initial',
    };
    observe = function exportProbe(path) {
      if (path === independent) return { ...space, device: 'independent' };
      if (path.includes('/.logical-')) {
        if (state.phase === 'full') return { ...space, freeBytes: 0 };
        if (state.phase === 'initial') {
          state.phase = 'pending';
          assert(notify({ kind: 'cleanup' }));
          entered.resolve();
          return sampled.promise;
        }
        order.push(state.phase);
      }
      return space;
    };
    const exported = snapshot.export(output);
    const observed = exported.then(function published() {
      order.push('published');
    }, function rejected(error) {
      order.push('rejected');
      return error;
    });
    try {
      await Promise.race([entered.promise, exported]);
      sampled.resolve(space);
      const other = await capacity.reserve(independent, {
        bytes: 4096,
        metadataBlocks: 0,
        inodes: 1,
      });
      try {
        assertEquals(order, []);
        state.phase = 'settled';
        assert(notify({ kind: 'settle', scratch: 0n, root: 0n, inodes: 0n }));
        await exported;
      } finally {
        other.release();
      }
      assertEquals(order.at(-1), 'published');
      const copy = await Db.open(ffi, output, MiB);
      try {
        assertEquals(await copy.query('SELECT n FROM records'), [{ n: 7 }]);
      } finally {
        await copy.close();
      }
      state.phase = 'full';
      const refused = `${root}/refused.db`;
      await assertRejects(() => later.export(refused), StoragePressureError);
      await assertRejects(() => Deno.stat(refused), Deno.errors.NotFound);
    } finally {
      sampled.resolve(space);
      if (!order.includes('published')) {
        notify({ kind: 'settle', scratch: 0n, root: 0n, inodes: 0n });
      }
      await observed;
      await later.release();
      await snapshot.release();
    }
  }, (path) => observe(path));
});

Deno.test('managed SQL: actual reads require no write admission', async () => {
  await fixture(async (db, _, capacity) => {
    const deny = new StoragePressureError();
    capacity.tryReserveNative = () => Promise.reject(deny);
    assertEquals(
      await db.query(
        "/* DELETE FROM records; */ SELECT 'UPDATE; INSERT' AS value; -- REPLACE",
      ),
      [{ value: 'UPDATE; INSERT' }],
    );
    assertEquals(
      await db.query(
        `WITH "update"(n) AS (SELECT 7), next AS (SELECT n FROM "update") SELECT n FROM next`,
      ),
      [{ n: 7 }],
    );
    assertEquals((await db.query('PRAGMA table_info("records")'))[0].name, 'n');
    assertEquals(
      (await db.query('PRAGMA integrity_check'))[0].integrity_check,
      'ok',
    );
    for (
      const sql of [
        'INSERT INTO records VALUES (1) RETURNING n',
        'WITH x(n) AS (SELECT 2) INSERT INTO records SELECT n FROM x RETURNING n',
        'PRAGMA mvcc_checkpoint_threshold(1)',
        'PRAGMA user_version=1',
        'SELECT 1; DELETE FROM records',
      ]
    ) {
      await assertRejects(() => db.query(sql), StoragePressureError);
    }
    assertEquals(await db.query('SELECT COUNT(*) AS n FROM records'), [{
      n: 0,
    }]);
  });
});

Deno.test('managed SQL: native full uses the existing attempt limit', async () => {
  await fixture(async (db, ffi, capacity) => {
    const full = new StoreError(13, 'database is full', 'DatabaseFull');
    let attempts = 0;
    let reclaims = 0;
    ffi.execute = () => Promise.reject(full);
    capacity.reclaimAfterFull = () => Promise.resolve(++reclaims <= 25);
    await assertRejects(
      () =>
        db.tx(async (conn) => {
          attempts++;
          await conn.execute('INSERT INTO records VALUES (1)');
        }),
      StoragePressureError,
    );
    assertEquals(attempts, 20);
    assertEquals(reclaims, 19);
    assertEquals((await capacity.status()).filesystems[0].reservedBytes, 0);
  });
});

for (const phase of ['admission', 'query', 'execute', 'exec'] as const) {
  Deno.test(`managed SQL: rejected body drains pending ${phase} before rollback`, async () => {
    await fixture(async (db, ffi, capacity) => {
      const unblock = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const rollback = ffi.rollback.bind(ffi);
      let rolledBack = false;
      ffi.rollback = (handle) => {
        rolledBack = true;
        return rollback(handle);
      };
      const pause = async () => {
        entered.resolve();
        await unblock.promise;
      };
      const tryReserve = capacity.tryReserveNative.bind(capacity);
      const query = ffi.query.bind(ffi);
      const execute = ffi.execute.bind(ffi);
      const exec = ffi.exec.bind(ffi);
      if (phase === 'admission') {
        capacity.tryReserveNative = async (...args) => {
          await pause();
          return await tryReserve(...args);
        };
      } else if (phase === 'query') {
        ffi.query = async (...args) => {
          await pause();
          return await query(...args);
        };
      } else if (phase === 'execute') {
        ffi.execute = async (...args) => {
          await pause();
          return await execute(...args);
        };
      } else {
        ffi.exec = async (...args) => {
          await pause();
          return await exec(...args);
        };
      }
      let issued: Promise<unknown> | undefined;
      const body = db.tx(async (conn) => {
        const sql = 'INSERT INTO records VALUES (1)';
        issued = (phase === 'query'
          ? conn.query('SELECT n FROM records')
          : phase === 'exec'
          ? conn.exec(sql)
          : conn.execute(sql)).catch(() =>
            undefined
          );
        await entered.promise;
        throw new Error('body failed');
      });
      const rejected = assertRejects(() => body, Error, 'body failed');
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([entered.promise, rejected]);
        await new Promise<void>((resolve) => timer = setTimeout(resolve, 0));
        assert(!rolledBack, `${phase} still owns the connection`);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        unblock.resolve();
        await rejected;
        await issued;
      }
      assert(rolledBack);
      assertEquals(await db.query('SELECT n FROM records'), []);
      assertEquals((await capacity.status()).filesystems[0].reservedBytes, 0);
    });
  });
}

Deno.test('managed native open: clean existing file does not book bootstrap space', async () => {
  await fixture(async (db, ffi) => {
    await db.execute('INSERT INTO records VALUES (7)');
    await db.close();
    const root = db.path.slice(0, -'/data.db'.length);
    const noRoom = new Capacity([root], 0);
    const opened = await Db.open(ffi, db.path, MiB, undefined, noRoom);
    try {
      assertEquals(await opened.query('SELECT n FROM records'), [{ n: 7 }]);
    } finally {
      await opened.close();
    }
    await Deno.remove(`${db.path}-wal`);
    // An initialized database can replay its logical log without an empty WAL.
    // The same zero budget still forbids an allocating operation.
    const withoutWal = await Db.open(ffi, db.path, MiB, undefined, noRoom);
    try {
      assertEquals(await withoutWal.query('SELECT n FROM records'), [{ n: 7 }]);
      await assertRejects(
        () => withoutWal.execute('INSERT INTO records VALUES (8)'),
        StoragePressureError,
      );
    } finally {
      await withoutWal.close();
    }
    await assertRejects(
      () => Deno.stat(`${db.path}-wal`),
      Deno.errors.NotFound,
    );
    const recovered = await Db.open(
      ffi,
      db.path,
      MiB,
      undefined,
      new Capacity([root], 64 * MiB),
    );
    try {
      assertEquals(await recovered.query('SELECT n FROM records'), [{ n: 7 }]);
    } finally {
      await recovered.close();
    }
  });
});
