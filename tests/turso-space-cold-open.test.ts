import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { Capacity } from '#engine/store/capacity.ts';
import { Db } from '#engine/store/db.ts';
import { Turso } from '#engine/store/ffi.ts';
import { Gate } from '#engine/store/gate.ts';
import { openStore } from '#engine/store/index.ts';
import { databaseFiles, directory, keyFor } from '#engine/store/layout.ts';
import { ownershipPath } from '#engine/store/ownership.ts';
import { StoragePressureError } from '#engine/store/pressure.ts';
import {
  checkpointFilesystemReady,
  probeCheckpointFilesystem,
} from '#tests/helpers/checkpoint-filesystem.ts';
import { assertColdOpenRows } from '#root/tools/turso-space-cold-open.ts';

Deno.test('tsp_cold_open_receipts_require_exact_rows_and_payloads', () => {
  const acknowledged = [{ id: 1, payload: 'first' }, {
    id: 2,
    payload: 'second',
  }];
  assertColdOpenRows(acknowledged.map((row) => ({ ...row })), acknowledged);
  assertThrows(() => assertColdOpenRows(acknowledged.slice(1), acknowledged));
  assertThrows(() =>
    assertColdOpenRows([...acknowledged, acknowledged[0]], acknowledged)
  );
  assertThrows(() =>
    assertColdOpenRows(acknowledged.toReversed(), acknowledged)
  );
  assertThrows(() =>
    assertColdOpenRows(
      [{ id: 1, payload: 'FIRST' }, acknowledged[1]],
      acknowledged,
    )
  );
});

Deno.test('tsp_cold_open_pending_checkpoint_waits_for_commit_below_log_threshold', async () => {
  const dir = await Deno.makeTempDir();
  const files = databaseFiles(dir);
  try {
    await Deno.writeFile(files.log, new Uint8Array());
    let attempts = 0;
    const gate = new Gate(files.database, 64, function checkpoint(started) {
      if (++attempts === 1) return Promise.resolve(undefined);
      started();
      return Promise.resolve([{ busy: 0 }]);
    });
    gate.requireCheckpoint();
    assertEquals(attempts, 0, 'marking recovery must not start a checkpoint');
    await gate.enter();
    await gate.leave(false);
    assertEquals(attempts, 0, 'leaving without a commit must not start one');
    for (const [expectedAttempts, completed] of [[1, 0], [2, 1], [2, 1]]) {
      await gate.enter();
      await gate.leave(true);
      assertEquals(attempts, expectedAttempts);
      assertEquals(gate.stats().completed, completed);
      assertEquals(gate.stats().closed, false);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

async function seedCheckpointedDatabase(ffi: Turso, path: string) {
  const file = await ffi.open(path);
  try {
    const conn = await ffi.connect(file);
    try {
      await ffi.query(conn, 'CREATE TABLE records(n INTEGER PRIMARY KEY)');
      await ffi.query(conn, 'INSERT INTO records VALUES (1)');
      const [checkpoint] = await ffi.checkpoint(conn, 'TRUNCATE');
      assertEquals(checkpoint.busy, 0);
    } finally {
      await ffi.closeConnection(conn);
    }
  } finally {
    await ffi.closeFile(file);
  }
}

Deno.test('tsp_cold_open_keeps_optional_sidecars_absent_until_mutation', async (t) => {
  const root = await Deno.makeTempDir();
  const files = databaseFiles(root);
  const ffi = new Turso('./.native/libturso_ffi.so');
  let db: Db | undefined;
  let owner: number | undefined;
  try {
    await seedCheckpointedDatabase(ffi, files.database);
    for (const sidecar of [files.wal, files.log]) {
      assertEquals((await Deno.stat(sidecar)).size, 0);
      await Deno.remove(sidecar);
    }
    // Explicit budget zero denies allocating native bootstrap, not reads.
    const full = new Capacity([root], 0);
    const read = await Db.open(ffi, files.database, 1024, undefined, full)
      .then((opened) => (db = opened).query('SELECT n FROM records'))
      .catch((cause) => ({ cause: String(cause) }));
    assertEquals(
      read,
      [{ n: 1 }],
      'cold read must not require missing sidecars',
    );
    assertEquals(await db!.query('PRAGMA integrity_check'), [{
      integrity_check: 'ok',
    }]);
    await assertRejects(
      () => db!.execute('INSERT INTO records VALUES (99)'),
      StoragePressureError,
    );
    assertEquals(
      (await Array.fromAsync(Deno.readDir(root))).map((entry) => entry.name),
      ['data.db'],
    );
    await db!.close();
    db = undefined;

    const capacity = new Capacity([root], 16 * 1024 * 1024);
    db = await Db.open(ffi, files.database, 1024 * 1024, undefined, capacity);
    await db.execute('INSERT INTO records VALUES (2)');
    assert((await Deno.stat(files.log)).size > 0);
    await assertRejects(() => Deno.stat(files.wal), Deno.errors.NotFound);
    await db.close();
    db = undefined;

    const backend = await probeCheckpointFilesystem(root);
    if (!await checkpointFilesystemReady(t, backend)) return;
    owner = await ffi.lockStore(await ownershipPath(root), root);
    await capacity.prepareCheckpointFilesystem(root, ffi, owner);
    const expected = [{ n: 1 }, { n: 2 }];
    db = await Db.open(ffi, files.database, 1, undefined, capacity);
    // A byte ceiling alone is not an inode/metadata claim.
    const tryCheckpoint = capacity.tryCheckpoint.bind(capacity);
    capacity.tryCheckpoint = (path) => tryCheckpoint(path, false);
    assertEquals(await db.query('SELECT n FROM records ORDER BY n'), expected);
    assertEquals(db.gate.stats().completed, 0);
    await assertRejects(() => Deno.stat(files.wal), Deno.errors.NotFound);
    assertEquals(
      (await capacity.status()).filesystems[0].checkpoint.refused,
      true,
    );

    capacity.tryCheckpoint = tryCheckpoint;
    assertEquals(await db.query('SELECT n FROM records ORDER BY n'), expected);
    assertEquals(db.gate.stats().completed, 1);
    for (const sidecar of [files.wal, files.log]) {
      assertEquals((await Deno.stat(sidecar)).size, 0);
    }
    await db.close();
    db = undefined;

    db = await Db.open(ffi, files.database, 1024, undefined, full);
    assertEquals(await db.query('SELECT n FROM records ORDER BY n'), expected);
    assertEquals(await db.query('PRAGMA integrity_check'), [{
      integrity_check: 'ok',
    }]);
  } finally {
    await db?.close();
    if (owner !== undefined) await ffi.unlockStore(owner);
    ffi.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('tsp_cold_open_existing_room_reads_while_new_room_creation_needs_space', async () => {
  const root = await Deno.makeTempDir();
  const config = {
    dir: root,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  const existing = '!existing:test';
  const fresh = '!fresh:test';
  const freshKey = await keyFor(fresh);
  const probe = Turso.prototype.checkpointFilesystem;
  try {
    const seed = await openStore(config);
    try {
      const room = await seed.room(existing, { create: true });
      await room.exec('CREATE TABLE records(n INTEGER PRIMARY KEY)');
      await room.execute('INSERT INTO records VALUES (1)');
    } finally {
      await seed.close();
    }
    await Deno.mkdir(`${root}/.scratch`, { mode: 0o700 });
    // A filesystem capability miss is advisory even for a cold managed open.
    const unsupported = { unavailable: 'no in-place backend' };
    Turso.prototype.checkpointFilesystem = () => Promise.resolve(unsupported);
    const capacity = new Capacity([root], 0);
    const store = await openStore(config, { capacityOwner: capacity });
    try {
      assertEquals(capacity.checkpointFilesystem, unsupported);
      const room = await store.room(existing);
      const rows = () => room.query('SELECT n FROM records');
      assertEquals(await room.query('SELECT value FROM id'), [{
        value: existing,
      }]);
      assertEquals(await rows(), [{ n: 1 }]);
      await assertRejects(
        () => store.room(fresh, { create: true }),
        StoragePressureError,
      );
      for (const suffix of ['', '.new']) {
        await assertRejects(
          () => Deno.stat(directory(root, 'rooms', freshKey + suffix)),
          Deno.errors.NotFound,
        );
      }
      assertEquals(await rows(), [{ n: 1 }]);
    } finally {
      await store.close();
    }

    const retry = await openStore(config, {
      capacityOwner: new Capacity([root]),
    });
    try {
      const room = await retry.room(fresh, { create: true });
      assertEquals(await room.query('SELECT value FROM id'), [{
        value: fresh,
      }]);
      assertEquals(
        await (await retry.room(existing)).query('SELECT n FROM records'),
        [{ n: 1 }],
      );
    } finally {
      await retry.close();
    }
  } finally {
    Turso.prototype.checkpointFilesystem = probe;
    await Deno.remove(root, { recursive: true });
  }
});
