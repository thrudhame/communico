// tests/store-gate.test.ts - real concurrent commits and reader drain. The
// store owns conflict retries, including across checkpoint barriers.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { Db } from '#engine/store/db.ts';
import { StoreError, Turso } from '#engine/store/ffi.ts';
import { Gate } from '#engine/store/gate.ts';
import { databaseFiles } from '#engine/store/layout.ts';
import { enrollment, latch, watchdog } from '#tests/support/ordering.ts';

Deno.test('store gate: a missing expected log is diagnosed without rejecting a commit', async () => {
  const dir = await Deno.makeTempDir();
  let checkpoints = 0;
  const gate = new Gate(
    databaseFiles(dir).database,
    65536,
    () => {
      checkpoints++;
      return Promise.resolve([]);
    },
  );
  const logged: unknown[] = [];
  const log = console.error;
  console.error = (...args: unknown[]) => logged.push(...args);
  try {
    await gate.enter();
    await gate.leave(true);
    const failure = logged.find((value) => value instanceof StoreError);
    assert(failure?.message.includes('expected MVCC logical log missing'));
    assertEquals(checkpoints, 0);
    assertEquals(gate.stats().active, 0);
  } finally {
    console.error = log;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('store gate: one failed shared barrier diagnoses both commits once and reopens', async () => {
  const dir = await Deno.makeTempDir();
  const files = databaseFiles(dir);
  const failure = new Error('checkpoint failed');
  const barrier = Promise.withResolvers<void>();
  const gate = new Gate(files.database, 1, () => Promise.reject(failure));
  gate.addEventListener('barrier', () => barrier.resolve(), { once: true });
  const logged: unknown[] = [];
  const log = console.error;
  console.error = (...args: unknown[]) => logged.push(...args);
  try {
    await Deno.writeTextFile(files.log, 'threshold');
    await gate.enter();
    await gate.enter();
    const first = gate.leave(true);
    await barrier.promise;
    const second = gate.leave(true);
    assertEquals(await Promise.allSettled([first, second]), [
      { status: 'fulfilled', value: undefined },
      { status: 'fulfilled', value: undefined },
    ]);
    assertEquals(logged.filter((value) => value === failure), [failure]);
    assertEquals(gate.stats().closed, false);
    assertEquals(gate.stats().active, 0);
  } finally {
    console.error = log;
    await Deno.remove(dir, { recursive: true });
  }
});

for (const fault of ['log stat', 'eligibility', 'shared checkpoint'] as const) {
  Deno.test(`store gate: broken diagnostics do not reject commits after ${fault} fails`, async () => {
    const dir = await Deno.makeTempDir();
    const files = databaseFiles(dir);
    const entered = Promise.withResolvers<void>();
    const failure = new Error(fault);
    const gate = new Gate(files.database, 1, function failCheckpoint() {
      return Promise.reject(failure);
    }, function eligible() {
      if (fault === 'eligibility') throw failure;
      return true;
    });
    gate.addEventListener('barrier', () => entered.resolve(), { once: true });
    const logged: unknown[] = [];
    const log = console.error;
    try {
      if (fault !== 'log stat') await Deno.writeTextFile(files.log, 'trigger');
      console.error = function failDiagnostic(...args) {
        logged.push(args.at(-1));
        throw new Deno.errors.WriteZero('diagnostic disk is full');
      };
      await gate.enter();
      if (fault === 'shared checkpoint') {
        await gate.enter();
        const first = gate.leave(true);
        await entered.promise;
        const waiting = gate.enter().then(() => gate.leave(false));
        const second = gate.leave(true);
        const settled = await Promise.allSettled([first, second]);
        await waiting;
        assertEquals(settled.map(({ status }) => status), [
          'fulfilled',
          'fulfilled',
        ]);
      } else {
        await gate.leave(true);
      }
      assertEquals(logged.length, 1);
      if (fault === 'log stat') assert(logged[0] instanceof StoreError);
      else assertEquals(logged[0], failure);
      assertEquals(gate.stats().closed, false);
      assertEquals(gate.stats().active, 0);
    } finally {
      console.error = log;
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test('store gate: failed barrier setup does not leave a settled barrier published', async () => {
  const dir = await Deno.makeTempDir();
  const files = databaseFiles(dir);
  let checkpoints = 0;
  const gate = new Gate(files.database, 1, function checkpoint() {
    checkpoints++;
    return Promise.resolve([]);
  });
  const dispatch = gate.dispatchEvent.bind(gate);
  const failure = new Error('barrier setup failed');
  const logged: unknown[] = [];
  const log = console.error;
  gate.dispatchEvent = function failBarrier(event) {
    if (event.type === 'barrier') {
      gate.dispatchEvent = dispatch;
      throw failure;
    }
    return dispatch(event);
  };
  try {
    console.error = function captureFailure(...args) {
      logged.push(args.at(-1));
    };
    await Deno.writeTextFile(files.log, 'threshold');
    await gate.enter();
    await gate.leave(true);
    assertEquals(logged, [failure]);
    assertEquals(gate.stats().closed, false);
    await gate.enter();
    await gate.leave(true);
    assertEquals(checkpoints, 1);
  } finally {
    console.error = log;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('store gate: eight concurrent writers, 16000 rows and bounded logical log', async () => {
  const dir = await Deno.makeTempDir();
  const ffi = new Turso('./.native/libturso_ffi.so');
  const files = databaseFiles(dir);
  const db = await Db.open(ffi, files.database, 65536);
  let measured = 0;
  db.gate.addEventListener('open', () => {
    if (db.gate.stats().completed > measured) {
      assert(Deno.statSync(files.log).size < 65536);
      measured++;
    }
  });
  try {
    await db.exec('CREATE TABLE rows_test(id INTEGER PRIMARY KEY, body TEXT)');
    const initialLogBytes = (await Deno.stat(files.log)).size;
    await db.execute('INSERT INTO rows_test VALUES(-1, ?)', [
      'probe'.repeat(50),
    ]);
    assert(
      (await Deno.stat(files.log)).size > initialLogBytes,
      'expected logical log must grow after a write',
    );
    await db.execute('DELETE FROM rows_test WHERE id = -1');
    await Promise.all(Array.from({ length: 8 }, async (_, writer) => {
      for (let row = 0; row < 2000; row++) {
        await db.execute('INSERT INTO rows_test VALUES(?,?)', [
          writer * 2000 + row,
          'x'.repeat(128),
        ]);
      }
    }));
    assertEquals(
      await db.query(
        'SELECT count(*) AS n, min(id) AS lo, max(id) AS hi FROM rows_test',
      ),
      [{ n: 16000, lo: 0, hi: 15999 }],
    );
    const stats = db.gate.stats();
    assert(stats.barriers > 0);
    assertEquals(stats.completed, stats.barriers);
    assertEquals(stats.completed, measured);
    assertEquals(stats.active, 0);
    assertEquals(stats.closed, false);
    assertEquals(stats.exhausted, 0);
    assert(stats.pauseMs > 0);
    assertEquals(db.conflictStats().exhausted, 0);
    console.log(JSON.stringify({ ...stats, conflicts: db.conflictStats() }));
  } finally {
    await db.close();
    ffi.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('store gate: long reader delays checkpoint and new readers wait without deadlock', async () => {
  const dir = await Deno.makeTempDir();
  const ffi = new Turso('./.native/libturso_ffi.so');
  const db = await Db.open(ffi, databaseFiles(dir).database, 65536);
  let release!: () => void;
  let ready!: () => void;
  const held = new Promise<void>((resolve) => release = resolve);
  const started = new Promise<void>((resolve) => ready = resolve);
  const paused = latch();
  db.gate.addEventListener('barrier', () => paused.release(), { once: true });
  const waiters = (db.gate as unknown as { waiters: (() => void)[] }).waiters;
  let queued = enrollment(waiters);
  const pending: Promise<unknown>[] = [];
  try {
    await db.exec('CREATE TABLE rows_test(id INTEGER PRIMARY KEY, body TEXT)');
    const reader = db.tx(async (tx) => {
      await tx.query('SELECT * FROM rows_test');
      ready();
      await held;
    });
    pending.push(reader);
    await started;
    let committed = false;
    const writer = db.execute('INSERT INTO rows_test VALUES(1,?)', [
      'y'.repeat(70000),
    ])
      .then(() => committed = true);
    pending.push(writer);
    await watchdog(
      paused.wait,
      'committed writer never closed checkpoint admission',
    );
    assert(db.gate.stats().closed);
    assertEquals(db.gate.stats().active, 1);
    assertEquals(db.gate.stats().checkpointing, false);
    assertEquals(committed, false);
    const abort = new AbortController();
    const cancelled = assertRejects(
      () =>
        db.tx((tx) => tx.query('SELECT count(*) FROM rows_test'), {
          readOnly: true,
          signal: abort.signal,
        }),
      DOMException,
    );
    pending.push(cancelled);
    await watchdog(queued.wait, 'cancelled reader enrolls at the closed gate');
    abort.abort();
    await watchdog(cancelled, 'reader aborts before the checkpoint opens');
    assertEquals(waiters.length, 0);
    assertEquals(db.gate.stats().active, 1);
    queued.restore();
    queued = enrollment(waiters);
    let admitted = false;
    const next = db.query('SELECT count(*) AS n FROM rows_test').then(
      (rows) => {
        admitted = true;
        assertEquals(rows, [{ n: 1 }]);
      },
    );
    pending.push(next);
    await watchdog(
      queued.wait,
      'new reader never enrolled at the closed checkpoint gate',
    );
    assertEquals(admitted, false);
    release();
    await Promise.all([reader, writer, next]);
    assertEquals(db.gate.stats().active, 0);
    assertEquals(db.gate.stats().completed, 1);
  } finally {
    release?.();
    await Promise.allSettled(pending);
    queued.restore();
    await db.close();
    ffi.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('store gate: checkpoint busy codes and errors retry, then reopen admission', async () => {
  const dir = await Deno.makeTempDir();
  await Deno.writeTextFile(databaseFiles(dir).log, 'threshold');
  let attempts = 0;
  const gate = new Gate(databaseFiles(dir).database, 1, (started) => {
    started();
    attempts++;
    if (attempts === 1) {
      return Promise.reject(new StoreError(5, 'busy', 'Busy'));
    }
    if (attempts === 2) return Promise.resolve([{ busy: 1 }]);
    return Promise.resolve([{ busy: 0 }]);
  });
  try {
    await gate.enter();
    await gate.leave(true);
    assertEquals(attempts, 3);
    assertEquals(gate.stats().retries, 2);
    assertEquals(gate.stats().completed, 1);
    assertEquals(gate.stats().closed, false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
