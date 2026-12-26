// External candidate checks for uncertain native close and failed staging.
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from '@std/assert';
import {
  createDatabase,
  type CreateOptions,
  mayDiscardFailedStaging,
} from '#engine/store/create.ts';
import { Db, DbCloseError } from '#engine/store/db.ts';
import { StoreError, Turso } from '#engine/store/ffi.ts';

const LIBRARY_PATH = './.native/libturso_ffi.so';
const CHECKPOINT_LOG_BYTES = 65536;

function options(): CreateOptions {
  return {
    checkpointlogbytes: CHECKPOINT_LOG_BYTES,
    discardOnFailure: true,
    schema: () => Promise.resolve(),
    verify: () => Promise.resolve(),
  };
}

function observeNativeFiles(ffi: Turso) {
  const originalOpen = ffi.open;
  const originalConnect = ffi.connect;
  const originalCloseFile = ffi.closeFile;
  const realOpen = originalOpen.bind(ffi);
  const realConnect = originalConnect.bind(ffi);
  const realCloseConnection = ffi.closeConnection.bind(ffi);
  const realCloseFile = originalCloseFile.bind(ffi);
  const openedFiles: number[] = [];
  const closedFiles: number[] = [];
  const closeAttempts: number[] = [];
  const releasedConnections = new Set<number>();

  async function closeFile(file: number, bounded = false): Promise<void> {
    await realCloseFile(file, bounded);
    closedFiles.push(file);
  }

  ffi.open = async function observeOpen(
    ...args: Parameters<Turso['open']>
  ): Promise<number> {
    const file = await realOpen(...args);
    openedFiles.push(file);
    return file;
  };

  ffi.closeFile = async function observeCloseFile(
    file: number,
    bounded = false,
  ): Promise<void> {
    closeAttempts.push(file);
    await closeFile(file, bounded);
  };

  return {
    openedFiles,
    closedFiles,
    closeAttempts,
    realConnect,
    async releaseHandles(file?: number, blocker?: number): Promise<void> {
      try {
        if (blocker !== undefined && !releasedConnections.has(blocker)) {
          await realCloseConnection(blocker);
          releasedConnections.add(blocker);
        }
      } finally {
        if (file !== undefined && !closedFiles.includes(file)) {
          await closeFile(file);
        }
      }
    },
    restore() {
      ffi.open = originalOpen;
      ffi.connect = originalConnect;
      ffi.closeFile = originalCloseFile;
    },
  };
}

Deno.test('store open cleanup: staging discard rejects direct and nested close uncertainty', () => {
  const nativeFailure = new Error('native close refused');
  const path = '/home/tester/work/example/data.db';
  const close = new DbCloseError(path, nativeFailure);
  const setup = new Error('setup failed');
  const ordinaryAggregate = new AggregateError(
    [setup, new Error('ordinary cleanup')],
    'ordinary setup and cleanup failed',
  );
  const closeAggregate = new AggregateError(
    [setup, new AggregateError([close], 'nested close failure')],
    'setup and close failed',
  );

  assertEquals(close.path, path);
  assertStrictEquals(close.cause, nativeFailure);
  assertEquals(mayDiscardFailedStaging(setup), true);
  assertEquals(mayDiscardFailedStaging(ordinaryAggregate), true);
  assertEquals(mayDiscardFailedStaging(close), false);
  assertEquals(mayDiscardFailedStaging(closeAggregate), false);
});

Deno.test('store open cleanup: real close refusal retains causes, owner and staging', async () => {
  const parent = await Deno.makeTempDir();
  const ffi = new Turso(LIBRARY_PATH);
  const observer = observeNativeFiles(ffi);
  const setupFailure = new Error('simulated setup connect failure');
  const staging = `${parent}/uncertain.new/data.db`;
  let blocker: number | undefined;
  let setupIntercepted = false;
  let ffiDisposed = false;

  ffi.connect = async (file: number, bounded = false): Promise<number> => {
    if (!setupIntercepted && file === observer.openedFiles[0]) {
      setupIntercepted = true;
      // Keep this real connection outside Db's accounting. Native closeFile
      // then refuses the close instead of a wrapper inventing a close error.
      blocker = await observer.realConnect(file, bounded);
      throw setupFailure;
    }
    return await observer.realConnect(file, bounded);
  };

  try {
    const creationError = await assertRejects(
      () => createDatabase(ffi, parent, 'uncertain', options()),
      AggregateError,
      'database setup and close failed',
    );
    const successorError = await assertRejects(
      () =>
        Db.open(
          ffi,
          staging,
          CHECKPOINT_LOG_BYTES,
          undefined,
          undefined,
          true,
        ),
      AggregateError,
    );
    const canonicalStaging = await Deno.realPath(staging);
    const file = observer.openedFiles[0];

    // Account for every real native handle before making outcome assertions.
    await observer.releaseHandles(file, blocker);
    ffi.close();
    ffiDisposed = true;

    assert(setupIntercepted, 'the setup connection was not intercepted');
    assert(blocker !== undefined, 'the real blocking connection was not made');
    assertEquals(observer.openedFiles, [file]);
    assertEquals(observer.closeAttempts, [file]);
    assertEquals(observer.closedFiles, [file]);
    assertEquals(creationError.errors.length, 2);
    assertStrictEquals(creationError.errors[0], setupFailure);
    const closeError = creationError.errors[1];
    assert(closeError instanceof DbCloseError);
    assertEquals(closeError.path, canonicalStaging);
    assert(closeError.cause instanceof StoreError);
    assert(closeError.cause.message.includes('live connections'));
    assertStrictEquals(successorError, creationError);
    assertEquals((await Deno.stat(staging)).isFile, true);
    await assertRejects(
      () => Deno.stat(`${parent}/uncertain`),
      Deno.errors.NotFound,
    );
  } finally {
    observer.restore();
    try {
      await observer.releaseHandles(observer.openedFiles[0], blocker);
    } finally {
      try {
        if (!ffiDisposed) ffi.close();
      } finally {
        await Deno.remove(parent, { recursive: true });
      }
    }
  }
});

Deno.test('store open cleanup: a later close and successor return the same close failure', async () => {
  const parent = await Deno.makeTempDir();
  const ffi = new Turso(LIBRARY_PATH);
  const observer = observeNativeFiles(ffi);
  let db: Db | undefined;
  let blocker: number | undefined;
  let closing: Promise<void> | undefined;
  let ffiDisposed = false;

  try {
    const owner = await Db.open(ffi, `${parent}/data.db`, CHECKPOINT_LOG_BYTES);
    db = owner;
    const file = observer.openedFiles[0];
    blocker = await observer.realConnect(file);
    const closeTask = owner.close();
    closing = closeTask;
    const firstClose = await assertRejects(() => closeTask, DbCloseError);
    const secondClose = await assertRejects(() => owner.close(), DbCloseError);
    const successorError = await assertRejects(
      () => Db.open(ffi, `${parent}/data.db`, CHECKPOINT_LOG_BYTES),
      DbCloseError,
    );

    await observer.releaseHandles(file, blocker);
    ffi.close();
    ffiDisposed = true;

    assertStrictEquals(secondClose, firstClose);
    assertStrictEquals(successorError, firstClose);
    assertEquals(firstClose.path, owner.path);
    assert(firstClose.cause instanceof StoreError);
    assert(firstClose.cause.message.includes('live connections'));
    assertEquals(observer.openedFiles, [file]);
    assertEquals(observer.closeAttempts, [file]);
    assertEquals(observer.closedFiles, [file]);
  } finally {
    try {
      if (db && !closing) {
        closing = db.close();
        await closing.catch(() => {});
      }
      await observer.releaseHandles(observer.openedFiles[0], blocker);
    } finally {
      observer.restore();
      try {
        if (!ffiDisposed) ffi.close();
      } finally {
        await Deno.remove(parent, { recursive: true });
      }
    }
  }
});

Deno.test('store open cleanup: ordinary setup failure still discards staging', async () => {
  const parent = await Deno.makeTempDir();
  const ffi = new Turso(LIBRARY_PATH);
  const observer = observeNativeFiles(ffi);
  const setupFailure = new Error('ordinary setup connect failure');
  let connectAttempts = 0;
  let ffiDisposed = false;

  ffi.connect = (_file: number, _bounded = false): Promise<number> => {
    connectAttempts++;
    return Promise.reject(setupFailure);
  };

  try {
    const error = await assertRejects(() =>
      createDatabase(ffi, parent, 'ordinary', options())
    );
    const file = observer.openedFiles[0];
    await observer.releaseHandles(file);
    ffi.close();
    ffiDisposed = true;

    assertStrictEquals(error, setupFailure);
    assertEquals(connectAttempts, 1);
    assertEquals(observer.openedFiles, [file]);
    assertEquals(observer.closeAttempts, [file]);
    assertEquals(observer.closedFiles, [file]);
    await assertRejects(
      () => Deno.stat(`${parent}/ordinary.new`),
      Deno.errors.NotFound,
    );
    await assertRejects(
      () => Deno.stat(`${parent}/ordinary`),
      Deno.errors.NotFound,
    );
  } finally {
    observer.restore();
    try {
      await observer.releaseHandles(observer.openedFiles[0]);
    } finally {
      try {
        if (!ffiDisposed) ffi.close();
      } finally {
        await Deno.remove(parent, { recursive: true });
      }
    }
  }
});
