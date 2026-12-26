import { assertEquals, assertRejects } from '@std/assert';
import { dirname, join } from '@std/path';
import { CommitOrder } from '#engine/store/commit-order.ts';
import { Db } from '#engine/store/db.ts';
import { Turso } from '#engine/store/ffi.ts';
import { storageHeld, withStorageHold } from '#engine/store/holds.ts';
import type { Writers } from '#engine/store/writers.ts';
import { enrollment, latch, watchdog } from '#tests/support/ordering.ts';

async function fixture(run: (db: Db, ffi: Turso) => Promise<void>) {
  const root = await Deno.makeTempDir();
  const dir = `${root}/tenants/example`;
  await Deno.mkdir(dir, { recursive: true });
  const ffi = new Turso('./.native/libturso_ffi.so');
  const db = await Db.open(ffi, `${dir}/data.db`, 2 ** 20);
  try {
    await db.exec('CREATE TABLE log (n INTEGER)');
    await run(db, ffi);
  } finally {
    await db.close();
    ffi.close();
    await Deno.remove(root, { recursive: true });
  }
}

// Drain continuations of an observed event, without measuring wall time.
async function nextTurn() {
  const { port1, port2 } = new MessageChannel();
  const turn = latch();
  try {
    port1.onmessage = turn.release;
    port2.postMessage(null);
    await turn.wait;
  } finally {
    port1.close();
    port2.close();
  }
}

Deno.test('immediate begin follows both overlapping reader commits on the same Db', async () => {
  await fixture(async (db, ffi) => {
    const entered = [latch(), latch()];
    const release = [latch(), latch()];
    const events: string[] = [];
    const commit = ffi.commit.bind(ffi);
    const begin = ffi.begin.bind(ffi);
    let commits = 0;
    ffi.commit = async function holdReader(handle) {
      const index = commits++;
      if (index >= entered.length) return await commit(handle);
      entered[index].release();
      await release[index].wait;
      await commit(handle);
      events.push(`settled ${index}`);
    };
    ffi.begin = function observeBegin(handle, mode) {
      if (mode === 'immediate') events.push('begin');
      return begin(handle, mode);
    };
    const tasks: Promise<unknown>[] = [];
    try {
      tasks.push(db.query('SELECT n FROM log'));
      await watchdog(entered[0].wait, 'read-only commit');
      tasks.push(
        db.tx((c) => c.query('SELECT n FROM log'), { mode: 'deferred' }),
      );
      await watchdog(entered[1].wait, 'unmarked deferred commit overlaps');
      const owner = db as unknown as {
        acquire(signal?: AbortSignal): Promise<number>;
      };
      const acquire = owner.acquire.bind(db);
      const granted = latch();
      owner.acquire = async function observeSlot(signal) {
        const handle = await acquire(signal);
        granted.release();
        return handle;
      };
      tasks.push(db.tx((c) => c.execute('INSERT INTO log VALUES (1)'), {
        mode: 'immediate',
      }));
      await watchdog(granted.wait, 'immediate has a native slot');
      await nextTurn();
      release[0].release();
      await watchdog(tasks[0], 'first reader released independently');
      await nextTurn();
      release[1].release();
      await watchdog(Promise.all(tasks), 'both readers and writer drain');
      assertEquals(events, ['settled 0', 'settled 1', 'begin']);
      assertEquals(await db.query('SELECT n FROM log'), [{ n: 1 }]);
    } finally {
      for (const hold of release) hold.release();
      await Promise.allSettled(tasks);
    }
  });
});

Deno.test('FIFO batches shared work without passing an immediate or inheriting its context', async () => {
  const order = new CommitOrder();
  const release = latch();
  const batch = latch();
  const events: string[] = [];
  function record(value: string) {
    events.push(`${value}:${storageHeld()}`);
    return Promise.resolve(value);
  }
  const first = order.shared(() => release.wait);
  const begin = withStorageHold(() => order.immediate(() => record('begin')));
  const a = order.shared(async () => {
    await record('a');
    await batch.wait;
  });
  const b = order.shared(() => record('b'));
  const last = order.immediate(() => record('last'));
  try {
    await nextTurn();
    assertEquals(events, []);
    release.release();
    assertEquals(await watchdog(b, 'second shared grant in batch'), 'b');
    assertEquals(events, ['begin:true', 'a:false', 'b:false']);
  } finally {
    release.release();
    batch.release();
    await watchdog(Promise.all([first, begin, a, b, last]), 'FIFO drains');
  }
  assertEquals(events.at(-1), 'last:false');
});

Deno.test('cancelling the queued immediate unblocks a shared successor before its peer leaves', async () => {
  const order = new CommitOrder();
  const release = latch();
  const controller = new AbortController();
  const peer = order.shared(() => release.wait);
  const cancelled = assertRejects(
    () => order.immediate(() => Promise.resolve(), controller.signal),
    DOMException,
  );
  const next = order.shared(() => Promise.resolve(42));
  controller.abort();
  try {
    await watchdog(cancelled, 'queued immediate removed');
    assertEquals(await watchdog(next, 'next shared joins peer'), 42);
  } finally {
    release.release();
    await peer;
  }
});

function observeAbortListeners() {
  const { signal } = new AbortController();
  const events: string[] = [];
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    add(type, listener, options);
    if (type === 'abort') events.push('add');
  };
  signal.removeEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => {
    remove(type, listener, options);
    if (type === 'abort') events.push('remove');
  };
  return { signal, events };
}

Deno.test('queued shared abort leaves the next immediate able to proceed', async () => {
  const order = new CommitOrder();
  const release = latch();
  const controller = new AbortController();
  const events: string[] = [];
  const owner = order.immediate(() => release.wait);
  function record(name: string) {
    return Promise.resolve(events.push(name));
  }
  const cancelled = assertRejects(
    () => order.shared(() => record('shared'), controller.signal),
    DOMException,
  );
  const next = order.immediate(() => record('next'));
  try {
    controller.abort();
    await watchdog(cancelled, 'shared removed while immediate still held');
    assertEquals(events, []);
  } finally {
    release.release();
    await watchdog(Promise.all([owner, next]), 'immediate successor drains');
  }
  assertEquals(events, ['next']);
});

for (const kind of ['immediate', 'shared'] as const) {
  Deno.test(`${kind} reserves inline and only its blocked successor listens for abort`, async () => {
    const order = new CommitOrder();
    const release = latch();
    const idle = observeAbortListeners();
    const blocked = observeAbortListeners();
    const owner = order[kind](() => release.wait, idle.signal);
    try {
      if (kind === 'shared') {
        const peer = order.shared(() => Promise.resolve(), idle.signal);
        await watchdog(peer, 'shared joins existing owner');
      }
      assertEquals(idle.events, []);
      const successor = kind === 'shared' ? 'immediate' : 'shared';
      const next = order[successor](() => {
        assertEquals(blocked.events, ['add', 'remove']);
        return Promise.resolve();
      }, blocked.signal);
      const waiting = blocked.events.slice();
      release.release();
      await watchdog(next, 'blocked successor granted');
      assertEquals(waiting, ['add']);
      assertEquals(blocked.events, ['add', 'remove']);
    } finally {
      release.release();
      await owner;
    }
    assertEquals(idle.events, []);
  });

  Deno.test(`${kind} cancels on grant and releases on callback failure`, async () => {
    const order = new CommitOrder();
    const controller = new AbortController();
    let calls = 0;
    function dispatch() {
      return Promise.resolve(++calls);
    }
    const reserved = order[kind](dispatch, controller.signal);
    controller.abort();
    await assertRejects(() => reserved, DOMException);
    await assertRejects(
      () => order[kind](dispatch, controller.signal),
      DOMException,
    );
    assertEquals(calls, 0);
    const failure = order[kind](() => {
      throw new Error('failed before returning');
    });
    const rejected = order[kind](() =>
      Promise.reject(new Error('failed later'))
    );
    const next = order.immediate(dispatch);
    await assertRejects(() => failure, Error, 'failed before returning');
    await assertRejects(() => rejected, Error, 'failed later');
    assertEquals(await watchdog(next, 'released after errors'), 1);
  });
}

// Observe real enrollment on the physical owner, without changing its schedule.
function observeShared(db: Db) {
  const order = (db as unknown as { commitOrder: CommitOrder }).commitOrder;
  const shared = order.shared.bind(order);
  const entered = latch();
  order.shared = function observe<T>(
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ) {
    order.shared = shared;
    const result = shared(fn, signal);
    entered.release();
    return result;
  };
  return entered.wait;
}

Deno.test('an in-flight begin delays final authority and connects only on its own file', async () => {
  await fixture(async (db, ffi) => {
    const dir = join(dirname(dirname(db.path)), 'other');
    await Deno.mkdir(dir);
    const other = await Db.open(ffi, `${dir}/data.db`, 2 ** 20);
    const ready = latch();
    const finishRead = latch();
    const begun = latch();
    const release = latch();
    const body = latch();
    const endBody = latch();
    const tasks: Promise<unknown>[] = [];
    let revoked = false;
    let checks = 0;
    function admit() {
      checks++;
      if (revoked) throw new Error('revoked');
    }
    try {
      const reader = assertRejects(
        () =>
          db.tx(async (c) => {
            await c.query('SELECT n FROM log');
            ready.release();
            await finishRead.wait;
          }, { readOnly: true, admit }),
        Error,
        'revoked',
      );
      tasks.push(reader);
      await watchdog(ready.wait, 'reader body entered');
      const begin = ffi.begin.bind(ffi);
      ffi.begin = async function holdBegin(handle, mode) {
        ffi.begin = begin;
        await begin(handle, mode);
        begun.release();
        await release.wait;
      };
      const writer = db.tx(() => {
        body.release();
        return endBody.wait;
      }, { mode: 'immediate' });
      tasks.push(writer);
      await watchdog(begun.wait, 'immediate dispatched');
      await watchdog(
        other.tx((c) => c.query('SELECT 1'), { mode: 'immediate' }),
        'other file proceeds',
      );
      const commitWaiting = observeShared(db);
      finishRead.release();
      await watchdog(commitWaiting, 'reader commit enrolled behind begin');
      const commit = ffi.commit.bind(ffi);
      const connect = ffi.connect.bind(ffi);
      let commits = 0;
      let connects = 0;
      ffi.commit = function observeCommit(handle) {
        commits++;
        return commit(handle);
      };
      ffi.connect = function observeConnect(file, bounded) {
        connects++;
        return connect(file, bounded);
      };
      const snapshotWaiting = observeShared(db);
      const snapshot = db.prepareReadSnapshot().then((s) => s.release());
      tasks.push(snapshot);
      await watchdog(snapshotWaiting, 'maintenance connect enrolled');
      const controller = new AbortController();
      const directWaiting = observeShared(db);
      const cancelled = assertRejects(() =>
        db.tx((c) => c.query('SELECT 1'), {
          readOnly: true,
          signal: controller.signal,
        }), DOMException);
      tasks.push(cancelled);
      await watchdog(directWaiting, 'direct connect enrolled');
      controller.abort();
      await watchdog(
        cancelled,
        'queued connect cancelled before BEGIN settles',
      );
      assertEquals([checks, commits, connects], [1, 0, 0]);
      revoked = true;
      release.release();
      await watchdog(
        Promise.all([reader, snapshot, body.wait]),
        'revocation and snapshot during writer body',
      );
      assertEquals([checks, commits, connects], [2, 0, 1]);
      endBody.release();
      await watchdog(writer, 'writer completes');
      assertEquals(commits, 1);
    } finally {
      finishRead.release();
      release.release();
      endBody.release();
      await Promise.allSettled(tasks);
      await other.close();
    }
  });
});

Deno.test('abort after immediate dispatch waits for settlement and rolls back without a body', async () => {
  await fixture(async (db, ffi) => {
    const controller = new AbortController();
    const dispatched = latch();
    const release = latch();
    const events: string[] = [];
    const begin = ffi.begin.bind(ffi);
    const rollback = ffi.rollback.bind(ffi);
    ffi.begin = async function holdBegin(handle, mode) {
      ffi.begin = begin;
      await begin(handle, mode);
      dispatched.release();
      await release.wait;
      events.push('settled');
    };
    ffi.rollback = function observeRollback(handle, checkpoint) {
      events.push('rollback');
      return rollback(handle, checkpoint);
    };
    const cancelled = assertRejects(() =>
      db.tx(() => {
        events.push('body');
        return Promise.resolve();
      }, { mode: 'immediate', signal: controller.signal }), DOMException);
    try {
      await watchdog(dispatched.wait, 'native BEGIN in flight');
      controller.abort();
      await nextTurn();
      assertEquals(db.gate.stats().active, 1);
      assertEquals(events, []);
    } finally {
      release.release();
      await watchdog(cancelled, 'drain and rollback');
    }
    assertEquals(events, ['settled', 'rollback']);
    assertEquals(db.gate.stats().active, 0);
    assertEquals(
      await db.tx((c) => c.execute('INSERT INTO log VALUES (2)'), {
        mode: 'immediate',
      }),
      1,
    );
  });
});

Deno.test('read-only immediate takes a tenant turn but cannot write', async () => {
  await fixture(async (db) => {
    const writers =
      (db as unknown as { writeAdmission: Writers }).writeAdmission;
    const owner = await writers.enqueue();
    const refused = assertRejects(
      () =>
        db.tx(
          (c) => c.execute('INSERT INTO log VALUES (1)'),
          { mode: 'immediate', readOnly: true },
        ),
      TypeError,
      'read-only transaction',
    );
    try {
      assertEquals(writers.stats().queued, 2);
      assertEquals(
        await watchdog(db.query('SELECT n FROM log'), 'ordinary read bypasses'),
        [],
      );
    } finally {
      owner.leave();
      await watchdog(refused, 'mixed mode refuses writes');
    }
    assertEquals(await db.query('SELECT n FROM log'), []);
  });
});

Deno.test('eight readers can commit to supply a slot to an immediate', async () => {
  await fixture(async (db) => {
    const ready = Array.from({ length: 8 }, latch);
    const finish = latch();
    const readers = ready.map((entered) =>
      db.tx(async (c) => {
        await c.query('SELECT n FROM log');
        entered.release();
        await finish.wait;
      }, { readOnly: true })
    );
    const queued = enrollment(
      (db as unknown as { waiters: unknown[] }).waiters,
    );
    const tasks: Promise<unknown>[] = [...readers];
    try {
      await watchdog(
        Promise.all(ready.map((r) => r.wait)),
        'eight slots occupied',
      );
      const writer = db.tx((c) => c.execute('INSERT INTO log VALUES (3)'), {
        mode: 'immediate',
      });
      tasks.push(writer);
      await watchdog(queued.wait, 'immediate waits for a slot');
      assertEquals(db.gate.stats().active, 9);
      finish.release();
      await watchdog(
        Promise.all(tasks),
        'readers supply slot without deadlock',
      );
      assertEquals(db.conflictStats().conflicts, 0);
      assertEquals(await db.query('SELECT n FROM log'), [{ n: 3 }]);
    } finally {
      queued.restore();
      finish.release();
      await Promise.allSettled(tasks);
    }
  });
});

Deno.test('late abort returns the durable result exactly once', async () => {
  await fixture(async (db, ffi) => {
    const controller = new AbortController();
    const commit = ffi.commit.bind(ffi);
    const committed = latch();
    const release = latch();
    ffi.commit = async function holdReply(handle) {
      ffi.commit = commit;
      await commit(handle);
      committed.release();
      await release.wait;
    };
    const write = db.tx((c) => c.execute('INSERT INTO log VALUES (4)'), {
      mode: 'immediate',
      signal: controller.signal,
    });
    try {
      await watchdog(committed.wait, 'native commit before abort');
      controller.abort();
      await nextTurn();
      assertEquals(db.gate.stats().active, 1);
    } finally {
      release.release();
      assertEquals(await watchdog(write, 'durable result'), 1);
    }
    assertEquals(await db.query('SELECT n FROM log'), [{ n: 4 }]);
  });
});
