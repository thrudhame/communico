import { assert, assertEquals, assertStrictEquals } from '@std/assert';
import { Db } from '#engine/store/db.ts';
import { Turso } from '#engine/store/ffi.ts';
import {
  drainEnrollment,
  enrollment,
  latch,
  watchdog,
} from '#tests/support/ordering.ts';

type Owner = {
  waiters: { signal?: AbortSignal }[];
  openings: Set<Promise<void>>;
  commitOrder: { pending: Set<{ immediate: boolean }> };
};

const rows = 'SELECT n FROM log ORDER BY n';

async function withDb(path: string, run: (db: Db) => Promise<void>) {
  const ffi = new Turso('./.native/libturso_ffi.so');
  try {
    const db = await Db.open(ffi, path, 2 ** 20);
    try {
      await run(db);
    } finally {
      await db.close();
    }
  } finally {
    ffi.close();
  }
}

function holdReader(db: Db, failure?: Error) {
  const ready = latch();
  const finish = latch();
  const task = db.tx(async (c) => {
    assertEquals(await c.query(rows), []);
    ready.release();
    await finish.wait;
    if (failure) throw failure;
  }, { readOnly: true });
  return { ready: Promise.race([ready.wait, task]), finish, task };
}

function holdWriter(db: Db) {
  const begun = latch();
  const reply = latch();
  const write = latch();
  const begin = db.ffi.begin.bind(db.ffi);
  db.ffi.begin = async function holdBegin(handle, mode) {
    await begin(handle, mode);
    if (mode === 'immediate') {
      begun.release();
      await reply.wait;
    }
  };
  const task = db.tx(async (c) => {
    await write.wait;
    const count = await c.execute('INSERT INTO log VALUES (1)');
    db.gate.requireCheckpoint();
    return count;
  }, { mode: 'immediate' });
  return { ready: Promise.race([begun.wait, task]), reply, write, task };
}

function queueReader(db: Db, owner: Owner, index: number) {
  const controller = new AbortController();
  const reason = new Error(`cancel reader ${index}`);
  const queued = enrollment(owner.waiters);
  let bodies = 0;
  const task = db.tx((c) => {
    bodies++;
    return c.query(rows);
  }, { readOnly: true, signal: controller.signal });
  const result = task.catch((error) => error);
  async function entered() {
    try {
      await watchdog(queued.wait, `reader ${index} queued for a slot`);
      assertStrictEquals(owner.waiters[index].signal, controller.signal);
    } finally {
      queued.restore();
    }
  }
  function abort() {
    controller.abort(reason);
  }
  async function cancelled() {
    assertStrictEquals(await watchdog(result, 'slot cancellation'), reason);
    assertEquals(bodies, 0);
  }
  return { entered, abort, cancelled, result };
}

// Only the two failing bodies can reach rollback during this interval.
async function discardReaders(
  ffi: Turso,
  readers: ReturnType<typeof holdReader>[],
  failures: Error[],
) {
  const rollback = ffi.rollback.bind(ffi);
  const lost = new Error('rollback reply lost');
  const rolledBack: number[] = [];
  ffi.rollback = async function failReply(handle, checkpoint) {
    await rollback(handle, checkpoint);
    rolledBack.push(handle);
    throw lost;
  };
  try {
    const failed = readers.slice(0, failures.length);
    const results = Promise.allSettled(failed.map((r) => r.task));
    for (const reader of failed) reader.finish.release();
    const settled = await watchdog(results, 'both discards finish');
    for (const [i, result] of settled.entries()) {
      assert(result.status === 'rejected');
      assert(result.reason instanceof AggregateError);
      assertEquals(result.reason.errors.length, 2);
      assertStrictEquals(result.reason.errors[0], failures[i]);
      assertStrictEquals(result.reason.errors[1], lost);
    }
    assertEquals(new Set(rolledBack).size, 2);
    return rolledBack;
  } finally {
    ffi.rollback = rollback;
  }
}

// Install after slot eight has begun. Count dispatch before native work and
// hold the two actual handles independently, regardless of reply order.
function observeReplacements(ffi: Turso) {
  const connect = ffi.connect.bind(ffi);
  const closeConnection = ffi.closeConnection.bind(ffi);
  const closeFile = ffi.closeFile.bind(ffi);
  const replies = [latch(), latch()];
  const ready = [latch(), latch()];
  const handles: number[] = [];
  const closed: number[] = [];
  const atFileClose: number[][] = [];
  let dispatched = 0;
  ffi.connect = async function holdConnect(file, bounded) {
    const index = dispatched++;
    const handle = await connect(file, bounded);
    if (index >= replies.length) return handle;
    handles[index] = handle;
    ready[index].release();
    await replies[index].wait;
    return handle;
  };
  ffi.closeConnection = async function recordClose(handle, checkpoint) {
    await closeConnection(handle, checkpoint);
    closed.push(handle);
  };
  ffi.closeFile = function recordFileClose(file, bounded) {
    atFileClose.push(closed.slice());
    return closeFile(file, bounded);
  };
  return {
    replies,
    ready: Promise.all(ready.map((r) => r.wait)),
    handles,
    closed,
    atFileClose,
    dispatched: () => dispatched,
  };
}

async function drainReplacements(
  db: Db,
  owner: Owner,
  opens: ReturnType<typeof observeReplacements>,
) {
  const { replies, handles, closed, atFileClose } = opens;
  assertEquals(opens.dispatched(), 2);
  assertEquals(new Set(handles).size, 2);
  assertEquals(owner.openings.size, 2);
  assertEquals(db.inUse, false);
  const firstDone = Promise.race(owner.openings);
  const drain = drainEnrollment(owner.openings);
  let finished = false;
  const closing = db.close().then(() => {
    finished = true;
  });
  try {
    const enrolled = Promise.race([drain.wait, closing]);
    await watchdog(enrolled, 'shutdown enrolled both pending opens');
    assertEquals([finished, closed.length, atFileClose.length], [false, 0, 0]);
    replies[0].release();
    const returned = Promise.race([firstDone, closing]);
    await watchdog(returned, 'one abandoned open handed back');
    assertEquals(owner.openings.size, 1);
    assertEquals([finished, closed.length, atFileClose.length], [false, 0, 0]);
    replies[1].release();
    await watchdog(closing, 'file closes after both abandoned opens');
    assertEquals(owner.openings.size, 0);
    assertEquals(atFileClose.length, 1);
    const [beforeFile] = atFileClose;
    assertEquals(beforeFile.length, 8);
    assertEquals(new Set(beforeFile).size, 8);
    for (const handle of handles) assert(beforeFile.includes(handle));
  } finally {
    drain.restore();
    for (const reply of replies) reply.release();
    await closing;
  }
}

async function exerciseReplacement(db: Db) {
  await db.exec('CREATE TABLE log (n INTEGER)');
  const owner = db as unknown as Owner;
  const failures = [new Error('reader A'), new Error('reader B')];
  const readers = Array.from({ length: 7 }, (_, i) => {
    return holdReader(db, failures[i]);
  });
  const waiters: ReturnType<typeof queueReader>[] = [];
  let writer: ReturnType<typeof holdWriter> | undefined;
  let opens: ReturnType<typeof observeReplacements> | undefined;
  try {
    await watchdog(Promise.all(readers.map((r) => r.ready)), 'seven readers');
    writer = holdWriter(db);
    await watchdog(writer.ready, 'native immediate begun');
    opens = observeReplacements(db.ffi);
    for (let i = 0; i < 2; i++) {
      const waiter = queueReader(db, owner, i);
      waiters.push(waiter);
      await waiter.entered();
    }
    assertEquals(owner.waiters.length, 2);
    assertEquals(owner.openings.size, 0);
    const discarded = await discardReaders(db.ffi, readers, failures);
    assertEquals(opens.closed.toSorted(), discarded.toSorted());
    opens.closed.length = 0;
    // discardConnection enrolls the replacement before its tx rejects.
    const pending = owner.commitOrder.pending;
    assertEquals([...pending].map((w) => w.immediate), [false, false]);
    assertEquals(owner.openings.size, 2);
    assertEquals(opens.dispatched(), 0);
    for (const waiter of waiters) waiter.abort();
    for (const waiter of waiters) await waiter.cancelled();
    assertEquals(owner.waiters.length, 0);
    assertEquals(pending.size, 2);
    assertEquals(opens.dispatched(), 0);

    writer.reply.release();
    await watchdog(opens.ready, 'both real replacement replies held');
    const survivors = readers.slice(2);
    for (const reader of survivors) reader.finish.release();
    const committed = Promise.all(survivors.map((r) => r.task));
    await watchdog(committed, 'reader commits');
    const before = db.gate.stats().completed;
    writer.write.release();
    assertEquals(await watchdog(writer.task, 'immediate commit'), 1);
    assertEquals(db.gate.stats().completed, before + 1);
    await drainReplacements(db, owner, opens);
  } finally {
    for (const waiter of waiters) waiter.abort();
    for (const reader of readers) reader.finish.release();
    writer?.reply.release();
    writer?.write.release();
    for (const reply of opens?.replies ?? []) reply.release();
    await Promise.allSettled([
      ...readers.map((r) => r.task),
      ...waiters.map((w) => w.result),
      writer?.task,
    ]);
  }
}

async function verifyReopen(db: Db) {
  assertEquals(await db.query(rows), [{ n: 1 }]);
  const sql = 'INSERT INTO log VALUES (2)';
  const inserted = await db.tx((c) => c.execute(sql), { mode: 'immediate' });
  assertEquals(inserted, 1);
  assertEquals(await db.query(rows), [{ n: 1 }, { n: 2 }]);
  const integrity = await db.query('PRAGMA integrity_check');
  assertEquals(integrity, [{ integrity_check: 'ok' }]);
}

Deno.test('shutdown drains both replacement opens abandoned behind immediate BEGIN', async () => {
  const root = await Deno.makeTempDir();
  try {
    const dir = `${root}/tenants/example`;
    await Deno.mkdir(dir, { recursive: true });
    const path = `${dir}/data.db`;
    await withDb(path, exerciseReplacement);
    await withDb(path, verifyReopen);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
