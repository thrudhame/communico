import { assert, assertEquals, assertRejects } from '@std/assert';
import { Turso } from '#engine/store/ffi.ts';
import { Gate } from '#engine/store/gate.ts';
import { openStore, type Store } from '#engine/store/index.ts';
import { databaseFiles, keyFor } from '#engine/store/layout.ts';
import { latch, watchdog } from '#tests/support/ordering.ts';

const LIBRARY = './.native/libturso_ffi.so';

type ArchivePosition = {
  seq: number;
  arm: number | null;
  source: {
    dev: number;
    ino: number;
    size: number;
    modified: string;
    changed: string;
  } | null;
  log: number;
  gap: string | null;
  sealed: number[];
  discarded: number;
  drained: number;
};

type ArchiveStats = {
  charged: number;
  peak: number;
  closes: number;
  sources: number;
  limit: number;
};

Deno.test('store archive gate: freeze drains, retains, resumes writers, and serializes freezes', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'archive-gate-' });
  const files = databaseFiles(dir);
  await Deno.writeTextFile(files.log, 'checkpoint');
  let checkpoints = 0;
  const gate = new Gate(files.database, 1, () => {
    checkpoints++;
    return Promise.resolve([{ busy: 0 }]);
  });
  const entered = latch();
  const finish = latch();
  const pending: Promise<unknown>[] = [];
  let releaseFirst: (() => void) | undefined;
  let releaseSecond: (() => void) | undefined;
  try {
    await gate.enter();
    let firstCalls = 0;
    let secondCalls = 0;
    const first = gate.freezeForCheckpoint(async () => {
      firstCalls++;
      entered.release();
      await finish.wait;
      return 'first';
    });
    pending.push(first);
    let liveCommitted = false;
    const live = gate.enter().then(async () => {
      await gate.leave(true);
      liveCommitted = true;
    });
    pending.push(live);
    const second = gate.freezeForCheckpoint(() => {
      secondCalls++;
      return Promise.resolve('second');
    });
    pending.push(second);

    assertEquals(firstCalls, 0, 'freeze must drain the active transaction');
    assertEquals(liveCommitted, false);
    await gate.leave(false);
    await watchdog(entered.wait, 'freeze callback did not run after drain');
    assertEquals(firstCalls, 1);
    assertEquals(gate.stats().active, 0);
    assertEquals(liveCommitted, false);

    finish.release();
    const frozen = await watchdog(
      first,
      'first freeze did not return its retain',
    );
    releaseFirst = frozen.release;
    assertEquals(frozen.value, 'first');
    await watchdog(live, 'live writer did not resume behind retained freeze');
    assertEquals(liveCommitted, true);
    assertEquals(checkpoints, 0, 'retained freeze must defer checkpoints');
    assertEquals(secondCalls, 0, 'second freeze crossed the first retain');

    releaseFirst();
    const next = await watchdog(
      second,
      'second freeze did not wake on release',
    );
    releaseSecond = next.release;
    assertEquals(next.value, 'second');
    assertEquals(secondCalls, 1);
    releaseSecond();

    await gate.enter();
    await gate.leave(true);
    assertEquals(
      checkpoints,
      1,
      'checkpoint did not resume after all releases',
    );
    assertEquals(gate.stats().closed, false);
    assertEquals(gate.stats().active, 0);
  } finally {
    finish.release();
    releaseFirst?.();
    releaseSecond?.();
    await Promise.allSettled(pending);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('store archive gate: a committing writer cannot cross a checkpoint freeze', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'archive-gate-freeze-' });
  const files = databaseFiles(dir);
  await Deno.writeTextFile(files.log, 'checkpoint');
  let checkpoints = 0;
  const gate = new Gate(files.database, 1, () => {
    checkpoints++;
    return Promise.resolve([{ busy: 0 }]);
  });
  const entered = latch();
  const finish = latch();
  const pending: Promise<unknown>[] = [];
  let release: (() => void) | undefined;
  try {
    await gate.enter();
    const freeze = gate.freezeForCheckpoint(async () => {
      entered.release();
      await finish.wait;
    });
    pending.push(freeze);
    const commit = gate.leave(true);
    pending.push(commit);
    await watchdog(entered.wait, 'freeze callback did not run after commit');
    await watchdog(commit, 'commit did not finish behind the freeze');
    assertEquals(checkpoints, 0, 'commit crossed the freeze checkpoint pause');
    assertEquals(gate.stats().closed, true, 'commit cleared the freeze pause');

    finish.release();
    release =
      (await watchdog(freeze, 'freeze did not return its retain')).release;
    release();
    await gate.enter();
    await gate.leave(true);
    assertEquals(checkpoints, 1, 'checkpointing did not resume after release');
  } finally {
    finish.release();
    release?.();
    await Promise.allSettled(pending);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('store archive primitives: sessions reject a shared spool parent', async () => {
  const root = await Deno.makeTempDir({ prefix: 'archive-spool-parent-' });
  const firstRoot = `${root}/first`;
  const secondRoot = `${root}/second`;
  const firstSpool = `${root}/scratch/first-spool`;
  const secondSpool = `${root}/scratch/second-spool`;
  await Promise.all(
    [firstRoot, secondRoot, firstSpool, secondSpool].map((path) =>
      Deno.mkdir(path, { recursive: true, mode: 0o700 })
    ),
  );
  const ffi = new Turso(LIBRARY);
  let firstActive = false;
  let secondActive = false;
  try {
    assert(ffi.hasArchive(), 'native library does not expose ffi_archive');
    await ffi.archive({
      op: 'start',
      root: firstRoot,
      spool: firstSpool,
      limit: 32 * 1024 * 1024,
    });
    firstActive = true;
    await assertRejects(
      () =>
        ffi.archive({
          op: 'start',
          root: secondRoot,
          spool: secondSpool,
          limit: 32 * 1024 * 1024,
        }).then(() => {
          secondActive = true;
        }),
      Error,
      'invalid or overlapping archive session',
    );
  } finally {
    try {
      if (secondActive) await ffi.archive({ op: 'stop', root: secondRoot });
    } finally {
      try {
        if (firstActive) await ffi.archive({ op: 'stop', root: firstRoot });
      } finally {
        ffi.close();
        await Deno.remove(root, { recursive: true });
      }
    }
  }
});

Deno.test('store archive primitives: native LML2 generations survive live retained writes', async () => {
  const root = await Deno.makeTempDir({ prefix: 'store-log-archive-' });
  const storeRoot = `${root}/live`;
  const spool = `${root}/scratch/spool`;
  await Deno.mkdir(storeRoot, { recursive: true, mode: 0o700 });
  await Deno.mkdir(spool, { recursive: true, mode: 0o700 });
  const archiveRoot = await Deno.realPath(storeRoot);
  const archiveSpool = await Deno.realPath(spool);
  const ffi = new Turso(LIBRARY);
  let store: Store | undefined;
  let archiveActive = false;
  const releases: (() => Promise<void>)[] = [];
  const observe = <T>(
    op: string,
    relative?: string,
    fields: Record<string, unknown> = {},
  ): Promise<T> =>
    ffi.archive<T>({
      op,
      root: archiveRoot,
      ...(relative ? { path: `${archiveRoot}/${relative}` } : {}),
      ...fields,
    });
  const position = (
    relative: string,
    op = 'position',
    seq?: number,
    arm?: number,
  ) => observe<ArchivePosition>(op, relative, { seq, arm });
  try {
    assert(ffi.hasArchive(), 'native library does not expose ffi_archive');
    const started = await observe<{ previousDirty: boolean }>(
      'start',
      undefined,
      {
        spool: archiveSpool,
        limit: 32 * 1024 * 1024,
      },
    );
    archiveActive = true;
    assertEquals(started.previousDirty, false);

    store = await openStore({
      dir: archiveRoot,
      library: LIBRARY,
      checkpointlogbytes: 1,
      maxopenfiles: 4,
      idleseconds: 3600,
    });
    const server = await store.server();
    await server.exec('CREATE TABLE traffic(n INTEGER PRIMARY KEY, body TEXT)');
    const roomId = '!archive-primitives:test';
    const room = await store.room(roomId, { create: true });
    await room.exec('CREATE TABLE traffic(n INTEGER PRIMARY KEY, body TEXT)');
    await server.execute('INSERT INTO traffic VALUES(1,?)', ['server-1']);
    await room.execute('INSERT INTO traffic VALUES(1,?)', ['room-1']);
    const roomPath = `rooms/${await keyFor(roomId)}/data.db`;
    const inventory = ['server/data.db', roomPath];
    assertEquals(await store.archiveInventory(), inventory);
    const cut = await store.archiveCut((paths) => {
      assertEquals(paths, inventory);
      return Promise.resolve(paths.length);
    }, inventory);
    assertEquals(cut.value, 2);
    assert(Number.isFinite(cut.pauseMs));

    const serverBase = await store.archiveBaseline(
      'server/data.db',
      async (read, id) => {
        assertEquals(id, null);
        const before = await position('server/data.db');
        const durable = await read();
        const armed = await position('server/data.db', 'arm', before.seq);
        return { durable, armed };
      },
    );
    releases.push(serverBase.release);
    const roomBase = await store.archiveBaseline(roomPath, async (read, id) => {
      assertEquals(id, roomId);
      const before = await position(roomPath);
      const durable = await read();
      const armed = await position(roomPath, 'arm', before.seq);
      return { durable, armed };
    });
    releases.push(roomBase.release);
    for (const baseline of [serverBase, roomBase]) {
      assert(/^[0-9]+$/.test(baseline.value.durable));
      assert(Number.isSafeInteger(Number(baseline.value.durable)));
      assertEquals(baseline.value.armed.gap, null);
      assert(typeof baseline.value.armed.arm === 'number');
      assert(baseline.value.armed.source !== null);
    }
    const serverArm = serverBase.value.armed.arm!;
    const roomArm = roomBase.value.armed.arm!;

    const retainServer = await store.retainArchiveBase('server/data.db');
    releases.push(retainServer);
    const retainRoom = await store.retainArchiveBase(roomPath);
    releases.push(retainRoom);
    await Promise.all([
      server.execute('INSERT INTO traffic VALUES(2,?)', ['server-2']),
      room.execute('INSERT INTO traffic VALUES(2,?)', ['room-2']),
    ]);
    assertEquals(await server.query('SELECT count(*) AS n FROM traffic'), [{
      n: 2,
    }]);
    assertEquals(await room.query('SELECT count(*) AS n FROM traffic'), [{
      n: 2,
    }]);

    const liveServer = await position('server/data.db');
    const liveRoom = await position(roomPath);
    assertEquals(liveServer.source, serverBase.value.armed.source);
    assertEquals(liveRoom.source, roomBase.value.armed.source);
    assert(liveServer.log > 56 && liveRoom.log > 56);

    await serverBase.release();
    await roomBase.release();
    await Promise.all([
      server.execute('INSERT INTO traffic VALUES(3,?)', ['server-3']),
      room.execute('INSERT INTO traffic VALUES(3,?)', ['room-3']),
    ]);
    assertEquals((await position('server/data.db')).source, liveServer.source);
    assertEquals((await position(roomPath)).source, liveRoom.source);
    await retainServer();
    await retainRoom();

    // The first post-retain commits checkpoint and seal the observed generations.
    await Promise.all([
      server.execute('INSERT INTO traffic VALUES(4,?)', ['server-4']),
      room.execute('INSERT INTO traffic VALUES(4,?)', ['room-4']),
    ]);
    assertEquals(await server.query('SELECT count(*) AS n FROM traffic'), [{
      n: 4,
    }]);
    assertEquals(await room.query('SELECT count(*) AS n FROM traffic'), [{
      n: 4,
    }]);
    const drainedServer = await position(
      'server/data.db',
      'drain',
      undefined,
      serverArm,
    );
    const drainedRoom = await position(roomPath, 'drain', undefined, roomArm);
    for (const drained of [drainedServer, drainedRoom]) {
      assertEquals(drained.gap, null);
      assert(drained.sealed.length > 0, 'no sealed LML2 generation');
      assert(drained.sealed.some((length) => length > 56));
    }

    for (const [arm, generation] of [[serverArm, 0], [roomArm, 0]] as const) {
      const piece = await Deno.readFile(`${archiveSpool}/${arm}-${generation}`);
      assert(piece.length > 56);
      const header = new DataView(
        piece.buffer,
        piece.byteOffset,
        piece.byteLength,
      );
      assertEquals(header.getUint32(0, true), 0x4c4d4c32);
      assertEquals(piece[4], 2);
    }
    const status = await observe<ArchiveStats>('stats');
    assert(status.sources >= 2);
    assert(status.charged > 0 && status.peak <= status.limit);

    const releasedServer = await position(
      'server/data.db',
      'release',
      1,
      serverArm,
    );
    const releasedRoom = await position(roomPath, 'release', 1, roomArm);
    assert(releasedServer.discarded >= 1 && releasedRoom.discarded >= 1);
    assert((await observe<ArchiveStats>('stats')).charged < status.charged);

    await store.close();
    store = undefined;
    assert((await observe<ArchiveStats>('stats')).closes >= 2);
    await observe('stop');
    archiveActive = false;
  } finally {
    try {
      await Promise.all(
        releases.splice(0).reverse().map((release) => release()),
      );
    } finally {
      try {
        if (store) await store.close();
      } finally {
        if (archiveActive) await observe('stop');
        ffi.close();
        await Deno.remove(root, { recursive: true });
      }
    }
  }
});
