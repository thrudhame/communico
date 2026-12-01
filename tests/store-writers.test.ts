import { assert, assertEquals, assertRejects } from '@std/assert';
import { Db, operations, StoreConflictError } from '#engine/store/db.ts';
import { StoreError, Turso } from '#engine/store/ffi.ts';
import { Writers } from '#engine/store/writers.ts';
import { Capacity } from '#engine/store/capacity.ts';
import { StorageBusyError } from '#engine/store/pressure.ts';
import { enrollment, latch, watchdog } from '#tests/support/ordering.ts';

Deno.test('writer admission drains optimistic writers, then serves FIFO despite arrivals and cancellations', async () => {
  const writers = new Writers();
  const a = await writers.enter();
  const b = await writers.enter();
  assert(!a.exclusive && !b.exclusive);
  const order: number[] = [];
  const join = async (n: number, turn: ReturnType<Writers['enter']>) => {
    const ticket = await turn;
    assert(ticket.exclusive);
    order.push(n);
    ticket.leave();
  };
  const retry = join(0, writers.enqueue());
  a.leave();
  const stop = new AbortController();
  const cancelled = join(-1, writers.enter(stop.signal));
  const rejected = assertRejects(() => cancelled, DOMException);
  const arrived = join(1, writers.enter());
  stop.abort();
  await rejected;
  assertEquals(order, []);
  b.leave();
  const later = Promise.all(
    Array.from({ length: 32 }, (_, i) => join(i + 2, writers.enter())),
  );
  await Promise.all([retry, arrived, later]);
  assertEquals(order, Array.from({ length: 34 }, (_, i) => i));
  const next = await writers.enter();
  assert(!next.exclusive);
  next.leave();
});

Deno.test('native tenant writer retry shares a physical owner with background and RETURNING writers', async () => {
  const root = await Deno.makeTempDir();
  const dir = `${root}/tenants/example`;
  await Deno.mkdir(dir, { recursive: true });
  const ffi = new Turso('./.native/libturso_ffi.so');
  const db = await Db.open(ffi, `${dir}/data.db`, 2 ** 20);
  const reopened = await Db.open(ffi, `${dir}/./data.db`, 2 ** 20);
  const view = operations((fn, options) => db.tx(fn, options), db.path);
  const add = 'UPDATE clock SET n=n+1 RETURNING n';
  const pinned = Promise.withResolvers<void>();
  const change = Promise.withResolvers<void>();
  const retry = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const tasks: Promise<unknown>[] = [];
  try {
    assertEquals(db, reopened);
    await reopened.close();
    await db.exec(
      'CREATE TABLE clock (n INTEGER); INSERT INTO clock VALUES(0)',
    );
    let bodyRuns = 0;
    const update = view.tx(async (conn) => {
      await conn.query('SELECT n FROM clock');
      if (++bodyRuns === 1) {
        pinned.resolve();
        await change.promise;
      } else {
        retry.resolve();
        await release.promise;
      }
      return await conn.query(add);
    });
    tasks.push(update);
    // Race the barrier with terminal failure so a regression reports the error
    // instead of hanging this test if it no longer retries.
    await Promise.race([pinned.promise, update]);
    assertEquals(await reopened.query(add), [{ n: 1 }]);
    change.resolve();
    await Promise.race([retry.promise, update]);
    const read = view.query('SELECT n FROM clock');
    tasks.push(read);
    assertEquals(await watchdog(read, 'read-only SELECT bypasses writers'), [{
      n: 1,
    }]);
    const refusedWrite = assertRejects(
      () =>
        view.tx(async (conn) => {
          await conn.query(add).catch(() => {});
          return true;
        }, { readOnly: true }),
      TypeError,
      'read-only transaction',
    );
    tasks.push(refusedWrite);
    await watchdog(refusedWrite, 'read-only transaction rejects a write');
    const abort = new AbortController();
    const cancelled = assertRejects(
      () => view.tx((conn) => conn.query(add), { signal: abort.signal }),
      DOMException,
      'aborted',
    );
    tasks.push(cancelled);
    abort.abort();
    await watchdog(cancelled, 'aborted queued writer leaves before release');
    const rolledBack = assertRejects(
      () =>
        view.tx(async (conn) => {
          await conn.query(add);
          throw new Error('discard this transaction');
        }),
      Error,
      'discard this transaction',
    );
    const background = reopened.query(add);
    const direct = view.execute('UPDATE clock SET n=n+1');
    tasks.push(rolledBack, background, direct);
    assertEquals(
      db.gate.stats().active,
      1,
      'queued writers own no native slot',
    );
    const closed = db.close();
    release.resolve();
    assertEquals(await update, [{ n: 2 }]);
    await rolledBack;
    assertEquals(await background, [{ n: 3 }]);
    assertEquals(await direct, 1);
    await closed;
    assertEquals(bodyRuns, 2);
    assertEquals(db.conflictStats().conflicts, 1);
    const after = await Db.open(ffi, `${dir}/data.db`, 2 ** 20);
    try {
      assertEquals(await after.query('SELECT n FROM clock'), [{ n: 4 }]);
    } finally {
      await after.close();
    }
  } finally {
    change.resolve();
    release.resolve();
    await Promise.allSettled(tasks);
    await db.close();
    ffi.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('tenant conflict under exclusivity is terminal and leaves the next writer usable', async () => {
  const root = await Deno.makeTempDir();
  const dir = `${root}/tenants/example`;
  await Deno.mkdir(dir, { recursive: true });
  const ffi = new Turso('./.native/libturso_ffi.so');
  const db = await Db.open(ffi, `${dir}/data.db`, 2 ** 20);
  const execute = ffi.execute.bind(ffi);
  try {
    await db.exec('CREATE TABLE log (n INTEGER)');
    let attempts = 0;
    const conflict = new StoreError(5, 'database is busy', 'Busy');
    ffi.execute = (...args) =>
      ++attempts <= 2 ? Promise.reject(conflict) : execute(...args);
    const failure = await assertRejects(
      () => db.execute('INSERT INTO log VALUES (1)'),
      StoreConflictError,
    );
    assertEquals(failure.attempts, 2);
    assertEquals(attempts, 2);
    assertEquals(await db.execute('INSERT INTO log VALUES (2)'), 1);
    assertEquals(await db.query('SELECT n FROM log'), [{ n: 2 }]);
  } finally {
    await db.close();
    ffi.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('fallback releases file admission before waiting for storage capacity', async () => {
  const root = await Deno.makeTempDir();
  const dir = `${root}/tenants/example`;
  await Deno.mkdir(dir, { recursive: true });
  const ffi = new Turso('./.native/libturso_ffi.so');
  const capacity = new Capacity([root], 64 * 2 ** 20);
  const db = await Db.open(ffi, `${dir}/data.db`, 2 ** 20, undefined, capacity);
  const execute = ffi.execute.bind(ffi);
  const nonblocking = capacity.tryReserveNative.bind(capacity);
  const reserve = capacity.reserveNative.bind(capacity);
  const waiting = Promise.withResolvers<void>();
  const grant = Promise.withResolvers<void>();
  let update: Promise<number> | undefined;
  let competing: Promise<number> | undefined;
  try {
    await db.exec('CREATE TABLE log (n INTEGER)');
    let attempts = 0;
    ffi.execute = (...args) =>
      ++attempts === 1
        ? Promise.reject(new StoreError(5, 'database is busy', 'Busy'))
        : execute(...args);
    let claims = 0;
    capacity.tryReserveNative = (...args) =>
      ++claims === 2
        ? Promise.reject(new StorageBusyError(grant.promise))
        : nonblocking(...args);
    capacity.reserveNative = async (...args) => {
      waiting.resolve();
      await grant.promise;
      return await reserve(...args);
    };
    update = db.execute('INSERT INTO log VALUES (1)');
    await Promise.race([waiting.promise, update]);
    assertEquals(db.gate.stats().active, 0);
    competing = db.execute('INSERT INTO log VALUES (2)');
    assertEquals(
      await watchdog(competing, 'writer runs before capacity grant'),
      1,
    );
    assertEquals(await db.query('SELECT n FROM log'), [{ n: 2 }]);
    grant.resolve();
    assertEquals(await update, 1);
    assertEquals(await db.query('SELECT n FROM log ORDER BY n'), [{ n: 1 }, {
      n: 2,
    }]);
  } finally {
    grant.resolve();
    await Promise.allSettled([update, competing]);
    await db.close();
    ffi.close();
    await Deno.remove(root, { recursive: true });
  }
});

async function reviewFixture(
  managed: boolean,
  run: (db: Db, ffi: Turso, capacity: Capacity) => Promise<void>,
) {
  const root = await Deno.makeTempDir();
  const dir = `${root}/tenants/example`;
  await Deno.mkdir(dir, { recursive: true });
  const ffi = new Turso('./.native/libturso_ffi.so');
  const capacity = new Capacity([root], 64 * 2 ** 20);
  const db = await Db.open(
    ffi,
    `${dir}/data.db`,
    2 ** 20,
    undefined,
    managed ? capacity : undefined,
  );
  try {
    await db.exec('CREATE TABLE log (n INTEGER)');
    await run(db, ffi, capacity);
  } finally {
    await db.close();
    ffi.close();
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test('tenant retry aborts while all native slots are occupied', async () => {
  await reviewFixture(false, async (db, ffi) => {
    const release = latch();
    const tasks: Promise<unknown>[] = [];
    function read() {
      const ready = latch();
      const task = db.tx(async (conn) => {
        await conn.query('SELECT n FROM log');
        ready.release();
        await release.wait;
      }, { readOnly: true });
      tasks.push(task);
      return Promise.race([ready.wait, task]);
    }
    const execute = ffi.execute.bind(ffi);
    ffi.execute = () => {
      ffi.execute = execute;
      return Promise.reject(new StoreError(5, 'database is busy', 'Busy'));
    };
    const leave = db.gate.leave.bind(db.gate);
    db.gate.leave = async (committed) => {
      await leave(committed);
      if (!committed) {
        db.gate.leave = leave;
        // The optimistic attempt just freed the eighth slot; grab it with a
        // reader before exposing the end of cleanup to its promoted retry.
        await read();
      }
    };
    const controller = new AbortController();
    const queued = enrollment(
      (db as unknown as { waiters: (() => void)[] }).waiters,
    );
    try {
      await watchdog(
        Promise.all(Array.from({ length: 7 }, read)),
        'seven pinned native slots',
      );
      const cancelled = assertRejects(
        () =>
          db.tx((conn) => conn.execute('INSERT INTO log VALUES (1)'), {
            signal: controller.signal,
          }),
        DOMException,
      );
      tasks.push(cancelled);
      await watchdog(queued.wait, 'promoted writer waits for a native slot');
      assertEquals(db.gate.stats().active, 9);
      controller.abort();
      await watchdog(
        cancelled,
        'native slot waiter aborts before readers release',
      );
      assertEquals(db.gate.stats().active, 8);
      assertEquals((db as unknown as { waiters: unknown[] }).waiters.length, 0);
    } finally {
      release.release();
      await Promise.allSettled(tasks);
      queued.restore();
    }
    assertEquals(await db.execute('INSERT INTO log VALUES (2)'), 1);
    assertEquals(await db.query('SELECT n FROM log'), [{ n: 2 }]);
  });
});

for (const failCleanup of [false, true]) {
  Deno.test(`tenant conflict queues before growth-limit reset (reset fails: ${failCleanup})`, async () => {
    await reviewFixture(true, async (db, ffi) => {
      const reset = latch();
      const release = latch();
      const tasks: Promise<unknown>[] = [];
      const order: number[] = [];
      const execute = ffi.execute.bind(ffi);
      ffi.execute = () => {
        ffi.execute = execute;
        return Promise.reject(new StoreError(5, 'database is busy', 'Busy'));
      };
      const limit = ffi.setLimit.bind(ffi);
      ffi.setLimit = async (...args) => {
        if (args[1].bytes === 0) {
          ffi.setLimit = limit;
          reset.release();
          await release.wait;
          if (failCleanup) {
            throw new Error('injected growth-limit reset failure');
          }
        }
        return await limit(...args);
      };
      const first = db.execute('INSERT INTO log VALUES (1)').then(() =>
        order.push(1)
      );
      const settled = failCleanup
        ? assertRejects(
          () => first,
          Error,
          'injected growth-limit reset failure',
        )
        : first;
      tasks.push(settled);
      try {
        await watchdog(
          Promise.race([reset.wait, settled]),
          'conflicted attempt reaches limit reset',
        );
        const second = db.execute('INSERT INTO log VALUES (2)').then(() =>
          order.push(2)
        );
        tasks.push(second);
        assertEquals(db.conflictStats().fallback?.queued, 2);
        assertEquals(db.gate.stats().active, 1);
        release.release();
        await watchdog(
          Promise.all(tasks),
          'retry ticket is served or cancelled after reset',
        );
        assertEquals(order, failCleanup ? [2] : [1, 2]);
      } finally {
        release.release();
        await watchdog(Promise.allSettled(tasks), 'drain writers after reset');
      }
    });
  });
}

Deno.test('tenant native capacity wait aborts before its checkpoint releases', async () => {
  await reviewFixture(true, async (db, _, capacity) => {
    const claim = await capacity.tryCheckpoint(db.path);
    assert(claim);
    const waiting = latch();
    const reserve = capacity.reserveNative.bind(capacity);
    capacity.reserveNative = (...args) => {
      const reservation = reserve(...args);
      waiting.release();
      return reservation;
    };
    const controller = new AbortController();
    const cancelled = assertRejects(
      () =>
        db.tx((conn) => conn.execute('INSERT INTO log VALUES (1)'), {
          signal: controller.signal,
        }),
      DOMException,
    );
    try {
      await watchdog(
        Promise.race([waiting.wait, cancelled]),
        'native reservation is deferred',
      );
      await capacity.status();
      controller.abort();
      await watchdog(
        cancelled,
        'native reservation aborts before checkpoint release',
      );
      assertEquals(db.gate.stats().active, 0);
    } finally {
      claim.finish();
      await cancelled.catch(() => {});
    }
    assertEquals(await db.execute('INSERT INTO log VALUES (2)'), 1);
    assertEquals(await db.query('SELECT n FROM log'), [{ n: 2 }]);
  });
});
