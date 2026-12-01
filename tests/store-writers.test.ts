import { assert, assertEquals, assertRejects } from '@std/assert';
import { Db, operations, StoreConflictError } from '#engine/store/db.ts';
import { StoreError, Turso } from '#engine/store/ffi.ts';
import { Writers } from '#engine/store/writers.ts';
import { Capacity } from '#engine/store/capacity.ts';
import { StorageBusyError } from '#engine/store/pressure.ts';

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
    assertEquals(await view.query('SELECT n FROM clock'), [{ n: 1 }]);
    await assertRejects(
      () =>
        view.tx(async (conn) => {
          await conn.query(add).catch(() => {});
          return true;
        }, { readOnly: true }),
      TypeError,
      'read-only transaction',
    );
    const abort = new AbortController();
    const cancelled = assertRejects(
      () => view.tx((conn) => conn.query(add), { signal: abort.signal }),
      DOMException,
      'aborted',
    );
    tasks.push(cancelled);
    abort.abort();
    await cancelled;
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
    assertEquals(await db.execute('INSERT INTO log VALUES (2)'), 1);
    assertEquals(await db.query('SELECT n FROM log'), [{ n: 2 }]);
    grant.resolve();
    assertEquals(await update, 1);
    assertEquals(await db.query('SELECT n FROM log ORDER BY n'), [{ n: 1 }, {
      n: 2,
    }]);
  } finally {
    grant.resolve();
    await update?.catch(() => {});
    await db.close();
    ffi.close();
    await Deno.remove(root, { recursive: true });
  }
});
