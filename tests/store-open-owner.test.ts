// External diagnostic for Db.open canonical ownership across failed-open
// shutdown and concurrent opening on a tenant database.
import { assert, assertEquals, assertStrictEquals } from '@std/assert';
import { Db } from '#engine/store/db.ts';
import { type BeginMode, type Row, Turso } from '#engine/store/ffi.ts';
import { latch, watchdog } from '#tests/support/ordering.ts';

const LIBRARY_PATH = './.native/libturso_ffi.so';
const CHECKPOINT_LOG_BYTES = 2 ** 20;
const SELECT_ROWS = 'SELECT n, owner FROM log ORDER BY n';

type OpenOutcome =
  | { ok: true; db: Db }
  | { ok: false; error: unknown };

type LiveRef = {
  label: string;
  db: Db;
};

type ProbeRecord = {
  label: string;
  db: Db;
  connection: number;
  file: number;
  initialRows: Row[];
};

type CrossReadRecord = {
  writer: string;
  reader: string;
  rows: Row[];
  expected: Row[];
};

type ExerciseReport = {
  probes: ProbeRecord[];
  crossWrites: { label: string; affected: number }[];
  crossReads: CrossReadRecord[];
  expectedRows: Row[];
};

type FfiObserverOptions = {
  failFirstConnect?: Error;
  deferFirstCloseFile?: boolean;
};

async function createTenantFixture(): Promise<{
  root: string;
  ffi: Turso;
  canonicalPath: string;
  seedRows: Row[];
}> {
  const root = await Deno.makeTempDir();
  const dir = `${root}/tenants/example`;
  await Deno.mkdir(dir, { recursive: true });
  const path = `${dir}/data.db`;
  const ffi = new Turso(LIBRARY_PATH);
  const seedRows: Row[] = [{ n: 1, owner: 'primed' }];
  try {
    const canonicalPath = await primeDatabase(ffi, path);
    return { root, ffi, canonicalPath, seedRows };
  } catch (error) {
    ffi.close();
    await Deno.remove(root, { recursive: true });
    throw error;
  }
}

async function primeDatabase(ffi: Turso, path: string): Promise<string> {
  const db = await Db.open(ffi, path, CHECKPOINT_LOG_BYTES);
  try {
    await db.exec('CREATE TABLE log (n INTEGER PRIMARY KEY, owner TEXT)');
    await db.execute('INSERT INTO log VALUES (1, ?)', ['primed']);
    return db.path;
  } finally {
    await db.close();
  }
}

function settleOpen(
  label: string,
  promise: Promise<Db>,
  events: string[],
  acquired: Db[],
): Promise<OpenOutcome> {
  return promise.then(
    (db): OpenOutcome => {
      acquired.push(db);
      events.push(`${label}:resolved`);
      return { ok: true, db };
    },
    (error): OpenOutcome => {
      events.push(`${label}:rejected`);
      return { ok: false, error };
    },
  );
}

function observeFfi(
  ffi: Turso,
  events: string[],
  options: FfiObserverOptions = {},
) {
  const originalOpen = ffi.open;
  const originalConnect = ffi.connect;
  const originalCloseFile = ffi.closeFile;
  const originalBegin = ffi.begin;
  const realOpen = originalOpen.bind(ffi);
  const realConnect = originalConnect.bind(ffi);
  const realCloseFile = originalCloseFile.bind(ffi);
  const realBegin = originalBegin.bind(ffi);

  const openedHandles: number[] = [];
  const closedFiles: number[] = [];
  const connectionFiles = new Map<number, number>();
  let openSeq = 0;
  let firstOpenHandle: number | undefined;
  let failedFirstConnect = false;
  let activeProbeConnections: number[] | undefined;

  const closeDeferred = Promise.withResolvers<void>();
  const closeCompleted = latch();
  let closeIntercepted = false;
  let closeReleased = false;
  let closeWork: Promise<void> | undefined;
  let closeRealError: { cause: unknown } | undefined;

  ffi.open = function observeOpen(
    ...args: Parameters<Turso['open']>
  ): Promise<number> {
    const seq = ++openSeq;
    events.push(`open:${seq}:start`);
    return realOpen(...args).then((handle) => {
      if (firstOpenHandle === undefined) firstOpenHandle = handle;
      openedHandles.push(handle);
      events.push(`open:${seq}:done:${handle}`);
      return handle;
    });
  };

  ffi.connect = function observeConnect(
    file: number,
    bounded = false,
  ): Promise<number> {
    if (options.failFirstConnect && !failedFirstConnect) {
      failedFirstConnect = true;
      events.push(`connect:fail:${file}`);
      return Promise.reject(options.failFirstConnect);
    }
    events.push(`connect:start:${file}`);
    return realConnect(file, bounded).then((connection) => {
      connectionFiles.set(connection, file);
      events.push(`connect:done:${file}:${connection}`);
      return connection;
    });
  };

  ffi.closeFile = function observeCloseFile(
    file: number,
    bounded = false,
  ): Promise<void> {
    if (
      !options.deferFirstCloseFile || closeIntercepted ||
      file !== firstOpenHandle
    ) {
      events.push(`closeFile:pass:${file}`);
      return realCloseFile(file, bounded).then(() => {
        closedFiles.push(file);
        events.push(`closeFile:pass-done:${file}`);
      });
    }
    closeIntercepted = true;
    events.push(`closeFile:1:start:${file}`);
    closeWork = realCloseFile(file, bounded).then(
      () => {
        closedFiles.push(file);
        events.push(`closeFile:1:done:${file}`);
        closeCompleted.release();
      },
      (error) => {
        closeRealError = { cause: error };
        closeCompleted.release();
        closeDeferred.reject(error);
      },
    );
    return closeDeferred.promise;
  };

  ffi.begin = function observeBegin(
    connection: number,
    mode: BeginMode,
  ): Promise<void> {
    activeProbeConnections?.push(connection);
    return realBegin(connection, mode);
  };

  async function probeConnectionFile(
    db: Db,
    sql: string,
  ): Promise<{ connection: number; file: number; rows: Row[] }> {
    const seen: number[] = [];
    activeProbeConnections = seen;
    try {
      const rows = await db.query(sql);
      if (seen.length !== 1) {
        throw new Error(`expected 1 native begin on probe, saw ${seen.length}`);
      }
      const connection = seen[0];
      const file = connectionFiles.get(connection);
      if (file === undefined) {
        throw new Error(`untracked native connection handle ${connection}`);
      }
      return { connection, file, rows };
    } finally {
      activeProbeConnections = undefined;
    }
  }

  return {
    openedHandles,
    closedFiles,
    closeCompleted: closeCompleted.wait,
    probeConnectionFile,
    releaseCloseFile() {
      if (closeReleased || closeRealError) return;
      closeReleased = true;
      closeDeferred.resolve();
    },
    async releaseCloseIfPending() {
      if (!closeIntercepted || closeReleased || closeRealError) return;
      await closeWork;
      if (closeRealError) return;
      closeReleased = true;
      closeDeferred.resolve();
    },
    restore() {
      ffi.open = originalOpen;
      ffi.connect = originalConnect;
      ffi.closeFile = originalCloseFile;
      ffi.begin = originalBegin;
    },
    get closeIntercepted() {
      return closeIntercepted;
    },
    get closeError() {
      return closeRealError;
    },
    get failedFirstConnect() {
      return failedFirstConnect;
    },
  };
}

function deferRealPathOnce(canonicalPath: string, events: string[]) {
  const originalRealPath = Deno.realPath;
  const deferred = Promise.withResolvers<string>();
  const completed = latch();
  let armed = false;
  let intercepted = false;
  let released = false;
  let resolvedValue: string | undefined;
  let work: Promise<void> | undefined;
  let realError: { cause: unknown } | undefined;

  Deno.realPath = function deferSecondRealPath(
    ...args: Parameters<typeof Deno.realPath>
  ): Promise<string> {
    const [target] = args;
    if (!armed || intercepted || String(target) !== canonicalPath) {
      return originalRealPath.apply(Deno, args);
    }
    armed = false;
    intercepted = true;
    events.push('realPath:2:start');
    work = originalRealPath.apply(Deno, args).then(
      (resolved) => {
        resolvedValue = resolved;
        events.push('realPath:2:done');
        completed.release();
      },
      (error) => {
        realError = { cause: error };
        completed.release();
        deferred.reject(error);
      },
    );
    return deferred.promise;
  };

  return {
    arm() {
      armed = true;
    },
    wait: completed.wait,
    release() {
      if (released || realError || resolvedValue === undefined) return;
      released = true;
      deferred.resolve(resolvedValue);
    },
    async releaseIfPending() {
      if (!intercepted || released || realError) return;
      await work;
      if (realError) return;
      released = true;
      deferred.resolve(resolvedValue ?? canonicalPath);
    },
    restore() {
      Deno.realPath = originalRealPath;
    },
    get intercepted() {
      return intercepted;
    },
    get error() {
      return realError;
    },
  };
}

async function exerciseLiveReferences(
  liveRefs: LiveRef[],
  seedRows: Row[],
  probeConnectionFile: (
    db: Db,
    sql: string,
  ) => Promise<{ connection: number; file: number; rows: Row[] }>,
): Promise<ExerciseReport> {
  const probes: ProbeRecord[] = [];
  for (const { label, db } of liveRefs) {
    const probed = await probeConnectionFile(db, SELECT_ROWS);
    probes.push({
      label,
      db,
      connection: probed.connection,
      file: probed.file,
      initialRows: probed.rows,
    });
  }

  const expectedRows: Row[] = seedRows.map((row) => ({ ...row }));
  const crossWrites: { label: string; affected: number }[] = [];
  const crossReads: CrossReadRecord[] = [];
  let nextId = expectedRows.length + 1;

  for (const writer of liveRefs) {
    const id = nextId++;
    const affected = await writer.db.execute(
      'INSERT INTO log VALUES (?, ?)',
      [id, writer.label],
    );
    crossWrites.push({ label: writer.label, affected });
    expectedRows.push({ n: id, owner: writer.label });
    const snapshot = expectedRows.map((row) => ({ ...row }));
    for (const reader of liveRefs) {
      const rows = await reader.db.query(SELECT_ROWS);
      crossReads.push({
        writer: writer.label,
        reader: reader.label,
        rows,
        expected: snapshot,
      });
    }
  }

  return { probes, crossWrites, crossReads, expectedRows };
}

async function reopenAndInspect(
  ffi: Turso,
  canonicalPath: string,
): Promise<{ rows: Row[]; integrity: Row[] }> {
  const reopened = await Db.open(ffi, canonicalPath, CHECKPOINT_LOG_BYTES);
  try {
    const rows = await reopened.query(SELECT_ROWS);
    const integrity = await reopened.query('PRAGMA integrity_check');
    return { rows, integrity };
  } finally {
    await reopened.close();
  }
}

function assertDataAndCleanup(
  seedRows: Row[],
  exercise: ExerciseReport,
  reopened: { rows: Row[]; integrity: Row[] },
  expectedClosed: number,
  actualClosed: number,
  ffiDisposed: boolean,
): number {
  assertEquals(actualClosed, expectedClosed);
  assert(ffiDisposed, 'FFI must be disposed cleanly after closing references');
  assert(exercise.probes.length >= 2, 'expected at least two live references');

  for (const probe of exercise.probes) {
    assertEquals(probe.initialRows, seedRows);
  }
  const files = new Set(exercise.probes.map((probe) => probe.file));
  assertEquals(
    files.size,
    1,
    `expected one native file handle across live references, got ${
      [...files].join(', ')
    }`,
  );
  for (const write of exercise.crossWrites) {
    assertEquals(write.affected, 1);
  }
  for (const read of exercise.crossReads) {
    assertEquals(
      read.rows,
      read.expected,
      `cross-reference read mismatch (${read.writer} -> ${read.reader})`,
    );
  }
  assertEquals(reopened.rows, exercise.expectedRows);
  assertEquals(reopened.integrity, [{ integrity_check: 'ok' }]);
  return [...files][0];
}

Deno.test(
  'no-failure control: concurrent and subsequent Db.open share one owner',
  async () => {
    const { root, ffi, canonicalPath, seedRows } = await createTenantFixture();
    const events: string[] = [];
    const observer = observeFfi(ffi, events);
    const openTasks: Promise<OpenOutcome>[] = [];
    const acquired: Db[] = [];
    let closedCount = 0;
    let ffiDisposed = false;

    let outcomes: OpenOutcome[];
    let exercise: ExerciseReport;
    let reopened: { rows: Row[]; integrity: Row[] };

    try {
      const firstTask = settleOpen(
        'open1',
        Db.open(ffi, canonicalPath, CHECKPOINT_LOG_BYTES),
        events,
        acquired,
      );
      const secondTask = settleOpen(
        'open2',
        Db.open(ffi, canonicalPath, CHECKPOINT_LOG_BYTES),
        events,
        acquired,
      );
      openTasks.push(firstTask, secondTask);
      const [first, second] = await watchdog(
        Promise.all([firstTask, secondTask]),
        'concurrent no-failure opens',
      );
      const thirdTask = settleOpen(
        'open3',
        Db.open(ffi, canonicalPath, CHECKPOINT_LOG_BYTES),
        events,
        acquired,
      );
      openTasks.push(thirdTask);
      const third = await watchdog(thirdTask, 'third no-failure open');
      const fourthTask = settleOpen(
        'open4',
        Db.open(ffi, canonicalPath, CHECKPOINT_LOG_BYTES),
        events,
        acquired,
      );
      openTasks.push(fourthTask);
      const fourth = await watchdog(fourthTask, 'fourth no-failure open');
      outcomes = [first, second, third, fourth];

      const liveRefs: LiveRef[] = [];
      for (const [index, outcome] of outcomes.entries()) {
        if (outcome.ok) {
          liveRefs.push({ label: `ref${index + 1}`, db: outcome.db });
        }
      }
      exercise = await exerciseLiveReferences(
        liveRefs,
        seedRows,
        observer.probeConnectionFile,
      );

      while (closedCount < acquired.length) {
        await acquired[closedCount++].close();
      }
      observer.restore();
      reopened = await reopenAndInspect(ffi, canonicalPath);
      ffi.close();
      ffiDisposed = true;
    } finally {
      try {
        observer.restore();
        await Promise.allSettled(openTasks);
        while (closedCount < acquired.length) {
          await acquired[closedCount++].close();
        }
        if (!ffiDisposed) {
          ffi.close();
          ffiDisposed = true;
        }
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    }

    for (const outcome of outcomes) {
      assert(outcome.ok, 'no-failure control open unexpectedly rejected');
    }
    assertEquals(observer.openedHandles.length, 1);
    const nativeFile = assertDataAndCleanup(
      seedRows,
      exercise,
      reopened,
      4,
      closedCount,
      ffiDisposed,
    );
    const uniqueOwners = new Set(exercise.probes.map((probe) => probe.db));
    const uniqueGates = new Set(exercise.probes.map((probe) => probe.db.gate));
    assertEquals(uniqueOwners.size, 1);
    assertEquals(uniqueGates.size, 1);
    assertStrictEquals(exercise.probes[0].file, nativeFile);
  },
);

Deno.test(
  'retry control: Db.open after a settled first-connect failure shares one owner',
  async () => {
    const { root, ffi, canonicalPath, seedRows } = await createTenantFixture();
    const connectFailure = new Error('simulated first setup connect failure');
    const events: string[] = [];
    const observer = observeFfi(ffi, events, {
      failFirstConnect: connectFailure,
    });
    const openTasks: Promise<OpenOutcome>[] = [];
    const acquired: Db[] = [];
    let closedCount = 0;
    let ffiDisposed = false;

    let first: OpenOutcome;
    let retries: OpenOutcome[];
    let exercise: ExerciseReport;
    let reopened: { rows: Row[]; integrity: Row[] };

    try {
      const firstTask = settleOpen(
        'open1',
        Db.open(ffi, canonicalPath, CHECKPOINT_LOG_BYTES),
        events,
        acquired,
      );
      openTasks.push(firstTask);
      first = await watchdog(firstTask, 'first setup-connect failure settles');

      const retry1Task = settleOpen(
        'open2',
        Db.open(ffi, canonicalPath, CHECKPOINT_LOG_BYTES),
        events,
        acquired,
      );
      openTasks.push(retry1Task);
      const retry1 = await watchdog(retry1Task, 'first retry open');
      const retry2Task = settleOpen(
        'open3',
        Db.open(ffi, canonicalPath, CHECKPOINT_LOG_BYTES),
        events,
        acquired,
      );
      openTasks.push(retry2Task);
      const retry2 = await watchdog(retry2Task, 'second retry open');
      const retry3Task = settleOpen(
        'open4',
        Db.open(ffi, canonicalPath, CHECKPOINT_LOG_BYTES),
        events,
        acquired,
      );
      openTasks.push(retry3Task);
      const retry3 = await watchdog(retry3Task, 'third retry open');
      retries = [retry1, retry2, retry3];

      const liveRefs: LiveRef[] = [];
      for (const [index, outcome] of retries.entries()) {
        if (outcome.ok) {
          liveRefs.push({ label: `retry${index + 1}`, db: outcome.db });
        }
      }
      exercise = await exerciseLiveReferences(
        liveRefs,
        seedRows,
        observer.probeConnectionFile,
      );

      while (closedCount < acquired.length) {
        await acquired[closedCount++].close();
      }
      observer.restore();
      reopened = await reopenAndInspect(ffi, canonicalPath);
      ffi.close();
      ffiDisposed = true;
    } finally {
      try {
        observer.restore();
        await Promise.allSettled(openTasks);
        while (closedCount < acquired.length) {
          await acquired[closedCount++].close();
        }
        if (!ffiDisposed) {
          ffi.close();
          ffiDisposed = true;
        }
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    }

    assert(observer.failedFirstConnect, 'first setup connect must fail once');
    assert(!first.ok, 'first open must reject on simulated connect failure');
    assertStrictEquals(first.error, connectFailure);
    for (const outcome of retries) {
      assert(outcome.ok, 'ordinary retry open unexpectedly rejected');
    }
    assertEquals(observer.openedHandles.length, 2);
    assertEquals(observer.closedFiles.length, 2);
    const nativeFile = assertDataAndCleanup(
      seedRows,
      exercise,
      reopened,
      3,
      closedCount,
      ffiDisposed,
    );
    const uniqueOwners = new Set(exercise.probes.map((probe) => probe.db));
    const uniqueGates = new Set(exercise.probes.map((probe) => probe.db.gate));
    assertEquals(uniqueOwners.size, 1);
    assertEquals(uniqueGates.size, 1);
    assertStrictEquals(exercise.probes[0].file, nativeFile);
  },
);

Deno.test(
  'diagnostic: late failed-open cleanup must not delete successor and split ownership',
  async () => {
    const { root, ffi, canonicalPath, seedRows } = await createTenantFixture();
    const connectFailure = new Error('simulated first setup connect failure');
    const events: string[] = [];
    const observer = observeFfi(ffi, events, {
      failFirstConnect: connectFailure,
      deferFirstCloseFile: true,
    });
    const realPathHold = deferRealPathOnce(canonicalPath, events);
    const openTasks: Promise<OpenOutcome>[] = [];
    const acquired: Db[] = [];
    let closedCount = 0;
    let ffiDisposed = false;

    let first: OpenOutcome;
    let second: OpenOutcome;
    let third: OpenOutcome;
    let fourth: OpenOutcome;
    let exercise: ExerciseReport;
    let reopened: { rows: Row[]; integrity: Row[] };

    try {
      const firstTask = settleOpen(
        'open1',
        Db.open(ffi, canonicalPath, CHECKPOINT_LOG_BYTES),
        events,
        acquired,
      );
      openTasks.push(firstTask);
      await watchdog(
        observer.closeCompleted,
        'first failed open completed real native closeFile',
      );
      if (observer.closeError) throw observer.closeError.cause;

      realPathHold.arm();
      const secondTask = settleOpen(
        'open2',
        Db.open(ffi, canonicalPath, CHECKPOINT_LOG_BYTES),
        events,
        acquired,
      );
      openTasks.push(secondTask);
      await watchdog(
        realPathHold.wait,
        'second caller completed real Deno.realPath',
      );
      if (realPathHold.error) throw realPathHold.error.cause;
      realPathHold.restore();

      // Release both replies synchronously in the same turn: closeFile first,
      // then realPath.
      events.push('release:closeFile');
      observer.releaseCloseFile();
      events.push('release:realPath2');
      realPathHold.release();

      first = await watchdog(
        firstTask,
        'first open rejection reaches its caller',
      );
      second = await watchdog(secondTask, 'second open settles');

      const thirdTask = settleOpen(
        'open3',
        Db.open(ffi, canonicalPath, CHECKPOINT_LOG_BYTES),
        events,
        acquired,
      );
      openTasks.push(thirdTask);
      third = await watchdog(thirdTask, 'third normal Db.open settles');

      const fourthTask = settleOpen(
        'open4',
        Db.open(ffi, canonicalPath, CHECKPOINT_LOG_BYTES),
        events,
        acquired,
      );
      openTasks.push(fourthTask);
      fourth = await watchdog(fourthTask, 'fourth normal Db.open settles');

      const liveRefs: LiveRef[] = [];
      if (second.ok) liveRefs.push({ label: 'second', db: second.db });
      if (third.ok) liveRefs.push({ label: 'third', db: third.db });
      if (fourth.ok) liveRefs.push({ label: 'fourth', db: fourth.db });

      exercise = await exerciseLiveReferences(
        liveRefs,
        seedRows,
        observer.probeConnectionFile,
      );

      while (closedCount < acquired.length) {
        await acquired[closedCount++].close();
      }
      observer.restore();
      reopened = await reopenAndInspect(ffi, canonicalPath);
      ffi.close();
      ffiDisposed = true;
    } finally {
      try {
        await observer.releaseCloseIfPending();
        await realPathHold.releaseIfPending();
        realPathHold.restore();
        observer.restore();
        await Promise.allSettled(openTasks);
        while (closedCount < acquired.length) {
          await acquired[closedCount++].close();
        }
        if (!ffiDisposed) {
          ffi.close();
          ffiDisposed = true;
        }
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    }

    // Verify harness choreography succeeded before classifying ownership.
    assert(observer.failedFirstConnect, 'first setup connect did not fail');
    assert(observer.closeIntercepted, 'first closeFile was not intercepted');
    assert(realPathHold.intercepted, 'second realPath was not intercepted');
    const closeReleaseAt = events.indexOf('release:closeFile');
    const realPathReleaseAt = events.indexOf('release:realPath2');
    assert(closeReleaseAt > 0, 'missing closeFile release marker');
    assertEquals(
      realPathReleaseAt,
      closeReleaseAt + 1,
      `releases were not adjacent in one turn: ${events.join(' -> ')}`,
    );
    assert(!first.ok, 'first open must reject on simulated connect failure');
    assertStrictEquals(first.error, connectFailure);
    if (!second.ok) {
      assertStrictEquals(second.error, connectFailure);
    }
    assert(third.ok, 'third normal Db.open must succeed');
    assert(fourth.ok, 'fourth normal Db.open must succeed');

    const expectedLive = (second.ok ? 1 : 0) + 2;
    const nativeFile = assertDataAndCleanup(
      seedRows,
      exercise,
      reopened,
      expectedLive,
      closedCount,
      ffiDisposed,
    );

    const uniqueOwners = new Set(exercise.probes.map((probe) => probe.db));
    const uniqueGates = new Set(exercise.probes.map((probe) => probe.db.gate));
    const ownerIds = new Map<Db, number>();
    const probeSummary = exercise.probes.map((probe) => {
      let id = ownerIds.get(probe.db);
      if (id === undefined) {
        id = ownerIds.size + 1;
        ownerIds.set(probe.db, id);
      }
      return `${probe.label}:owner#${id}:conn=${probe.connection}:file=${probe.file}`;
    });
    const outcome = uniqueOwners.size === 1 ? 'shared-owner' : 'split-owner';
    console.log(
      `open-owner diagnostic: ${outcome} | owners=${uniqueOwners.size} gates=${uniqueGates.size} nativeFile=${nativeFile} opens=${observer.openedHandles.length} second=${
        second.ok ? 'ok' : 'shared-rejection'
      } | ${probeSummary.join(', ')} | order=${events.join(' -> ')}`,
    );

    assertEquals(
      uniqueOwners.size,
      1,
      `split canonical ownership: ${uniqueOwners.size} distinct live Db owners and ${uniqueGates.size} distinct gates share native file handle ${nativeFile} (${
        probeSummary.join(', ')
      }); order: ${events.join(' -> ')}`,
    );
    assertEquals(
      uniqueGates.size,
      1,
      `distinct Gate instances (${uniqueGates.size}) share native file handle ${nativeFile}`,
    );
  },
);
