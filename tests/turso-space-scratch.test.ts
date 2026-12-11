import { Capacity } from '#engine/store/capacity.ts';
import { StoreError, Turso } from '#engine/store/ffi.ts';
import { StoragePressureError } from '#engine/store/pressure.ts';
import {
  decideUnavailableCheckpointFilesystem,
  openStore,
  type Store,
} from '#engine/store/index.ts';
import { ownershipPath } from '#engine/store/ownership.ts';
import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { lstat } from 'node:fs/promises';
import { statfsSync } from 'node:fs';

function scratchStoreConfig(dir: string) {
  return {
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 4096,
    maxopenfiles: 2,
    idleseconds: 300,
  };
}

async function scratchDirectoryBytes(path: string): Promise<number> {
  let bytes = 0;
  for await (const entry of Deno.readDir(path)) {
    const child = `${path}/${entry.name}`;
    bytes += Number((await lstat(child, { bigint: true })).blocks * 512n);
    if (entry.isDirectory) bytes += await scratchDirectoryBytes(child);
  }
  return bytes;
}

Deno.test('Store ownership excludes a scratch sweep and a nested owner in either startup order', async () => {
  const root = await Deno.makeTempDir();
  const outer = `${root}/store`;
  const nested = `${outer}/.scratch/subtree/inner`;
  try {
    const store = await openStore(scratchStoreConfig(outer), {
      capacityOwner: new Capacity([outer], null),
    });
    try {
      await assertRejects(
        async () => {
          const second = await openStore(scratchStoreConfig(nested));
          await second.close();
        },
        Error,
        'scratch overlaps an owned Store',
      );
    } finally {
      await store.close();
    }
    const inner = await openStore(scratchStoreConfig(nested));
    try {
      await assertRejects(
        async () => {
          const second = await openStore(scratchStoreConfig(outer), {
            capacityOwner: new Capacity([outer], null),
          });
          await second.close();
        },
        Error,
        'store is already owned',
      );
      assert((await Deno.lstat(`${nested}/server/data.db`)).isFile);
    } finally {
      await inner.close();
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('Store scratch sweep preserves preexisting durable data and its stable ownership marker', async () => {
  const root = await Deno.makeTempDir();
  const outer = `${root}/store`;
  const subtree = `${outer}/.scratch/subtree`;
  const oldLock = `${subtree}/.inner.communico.lock`;
  const data = `${subtree}/inner/server/data.db`;
  try {
    // Model a Store laid out before the scratch namespace was protected.
    await Deno.mkdir(`${subtree}/inner/server`, { recursive: true });
    await Deno.writeTextFile(oldLock, 'stable ownership marker');
    await Deno.writeTextFile(data, 'durable data');
    const opened = await openStore(scratchStoreConfig(outer), {
      capacityOwner: new Capacity([outer], null),
    }).then(async (store) => {
      await store.close();
      return undefined;
    }, (error: unknown) => error);
    assertEquals(await Deno.readTextFile(data), 'durable data');
    assertEquals(await Deno.readTextFile(oldLock), 'stable ownership marker');
    assert(
      opened instanceof Error && opened.message.includes('Store ownership'),
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test({
  name:
    'two managed Stores share capacity but own their SQL scratch and drain independently',
  ignore: Deno.build.os !== 'linux',
  async fn() {
    const root = await Deno.makeTempDir();
    const firstDir = `${root}/first`;
    const secondDir = `${root}/second`;
    const capacity = new Capacity([root], null);
    let first: Store | undefined;
    let second: Store | undefined;
    const done = Promise.withResolvers<void>();
    let query: Promise<unknown> | undefined;
    const before = [Deno.env.get('TMPDIR'), Deno.env.get('TURSO_TMPDIR')];
    const connect = Turso.prototype.connect;
    try {
      Turso.prototype.connect = async function (file, bounded) {
        const conn = await connect.call(this, file, bounded);
        try {
          await this.query(conn, 'PRAGMA temp_store=FILE');
          return conn;
        } catch (error) {
          await this.closeConnection(conn);
          throw error;
        }
      };
      await Deno.mkdir(`${firstDir}/.scratch/abandoned`, { recursive: true });
      await Deno.writeTextFile(`${firstDir}/.scratch/abandoned/spill`, 'stale');
      first = await openStore(scratchStoreConfig(firstDir), {
        capacityOwner: capacity,
      });
      second = await openStore(scratchStoreConfig(secondDir), {
        capacityOwner: capacity,
      });
      assertEquals(Array.from(Deno.readDirSync(`${firstDir}/.scratch`)), []);
      assertEquals(
        [Deno.env.get('TMPDIR'), Deno.env.get('TURSO_TMPDIR')],
        before,
      );
      const a = await first.server();
      const b = await second.server();
      const ready = Promise.withResolvers<void>();
      query = a.tx(async (conn) => {
        await conn.query('CREATE TEMP TABLE local_only(n)');
        await conn.query('INSERT INTO local_only VALUES (19)');
        ready.resolve();
        await done.promise;
        return await conn.query('SELECT n FROM local_only');
      });
      await Promise.race([ready.promise, query]);
      const live = await scratchDirectoryBytes(`${firstDir}/.scratch`);
      assert(live > 0);
      assertEquals((await capacity.status()).scratch.currentBytes, live);
      assertEquals(await scratchDirectoryBytes(`${secondDir}/.scratch`), 0);
      assertEquals(await b.query('SELECT 7 AS n'), [{ n: 7 }]);
      const close = first.close();
      done.resolve();
      assertEquals(await query, [{ n: 19 }]);
      await close;
      first = undefined;
      assertEquals(Array.from(Deno.readDirSync(`${firstDir}/.scratch`)), []);
      assertEquals((await capacity.status()).scratch.currentBytes, 0);
      const siblingCheckpoint = capacity.checkpointFilesystem;
      assert(siblingCheckpoint, 'sibling checkpoint registration survived');
      await b.exec('CREATE TABLE survivor(n)');
      await b.execute('INSERT INTO survivor VALUES (?)', [
        new Uint8Array(8192),
      ]);
      if (
        siblingCheckpoint && 'inPlace' in siblingCheckpoint &&
        siblingCheckpoint.inPlace
      ) {
        assert(second.stats().server.completed > 0);
      } else {
        assertEquals(await b.query('SELECT length(n) AS bytes FROM survivor'), [
          { bytes: 8192 },
        ]);
      }
    } finally {
      Turso.prototype.connect = connect;
      done.resolve();
      await query?.catch(() => {});
      await first?.close();
      await second?.close();
      await Deno.remove(root, { recursive: true });
    }
  },
});

for (const bounded of [true, false]) {
  Deno.test({
    name: `managed Store ${
      bounded ? 'qualified' : 'advisory'
    } TEMP under an unrelated grant`,
    ignore: Deno.build.os !== 'linux',
    async fn() {
      const root = await Deno.makeTempDir();
      const config = scratchStoreConfig(`${root}/store`);
      const probe = Turso.prototype.scratchGeometry;
      const open = Turso.prototype.openExisting;
      let native: { ffi: Turso; file: number } | undefined;
      const room = 8 * 1024 * 1024;
      let store: Store | undefined;
      let qualified = false;
      try {
        store = await openStore(config);
        await store.close();
        store = undefined;
        await Deno.mkdir(`${config.dir}/.scratch`);
        const before = new Capacity([root]);
        await before.initialize();
        const capacity = new Capacity([root], before.accountedBytes() + room);
        Turso.prototype.scratchGeometry = async function observeGeometry(
          owner,
        ) {
          const result = bounded
            ? await probe.call(this, owner)
            : 'fixture geometry miss';
          qualified = result === null;
          return result;
        };
        Turso.prototype.openExisting = async function (path, owner) {
          const file = await open.call(this, path, owner);
          if (path === `${config.dir}/server/data.db` && owner !== undefined) {
            native = { ffi: this, file };
          }
          return file;
        };
        store = await openStore(config, { capacityOwner: capacity });
        const db = await store.server();
        assert(native);
        const { ffi, file } = native;
        const conn = await ffi.connect(file, true);
        let grant: Awaited<ReturnType<Capacity['reserve']>> | undefined;
        try {
          await ffi.query(conn, 'PRAGMA temp_store=FILE');
          const { filesystems: [space], scratch: initialScratch } =
            await capacity
              .status();
          const remaining = space.budgetBytes! - space.usedBytes;
          grant = await capacity.reserve(`${root}/unrelated`, {
            bytes: remaining,
            inodes: 1,
            metadataBlocks: 0,
          });
          const create = () =>
            ffi.query(conn, 'CREATE TEMP TABLE local_only(n)');
          if (qualified) {
            assertEquals((await assertRejects(create, StoreError)).code, 13);
          } else {
            await create();
            assertEquals(
              await ffi.query(conn, 'SELECT count(*) AS n FROM local_only'),
              [{ n: 0 }],
            );
          }
          assertEquals(await ffi.query(conn, 'SELECT 17 AS n'), [{ n: 17 }]);
          assertEquals(await db.query('SELECT 23 AS n'), [{ n: 23 }]);
          const status = await capacity.status();
          assertEquals(status.filesystems[0].reservedBytes, remaining);
          if (qualified) {
            assertEquals(
              status.scratch.currentBytes,
              initialScratch.currentBytes,
            );
            assertEquals(status.scratch.peakBytes, initialScratch.peakBytes);
          } else {
            assert(status.scratch.currentBytes > 0);
            assertEquals(
              status.scratch.peakBytes,
              status.scratch.observedPeakBytes,
            );
            assertEquals(status.scratch.accountingUncertain, true);
          }
        } finally {
          grant?.release();
          await ffi.closeConnection(conn);
        }
        await store.close();
        store = undefined;
        assertEquals((await capacity.status()).scratch.currentBytes, 0);
      } finally {
        Turso.prototype.scratchGeometry = probe;
        Turso.prototype.openExisting = open;
        await store?.close();
        await Deno.remove(root, { recursive: true });
      }
    },
  });
}

Deno.test('Store startup policy: one decision refuses or advises for a scratch capability miss', () => {
  const deferred = { deferred: 'no probe space' };
  assertEquals(decideUnavailableCheckpointFilesystem(deferred, 'no geometry'), {
    boundedScratch: false,
  });
  assertThrows(
    () =>
      decideUnavailableCheckpointFilesystem(deferred, 'no geometry', 'refuse'),
    Error,
    'scratch filesystem: no geometry',
  );
  assertEquals(
    decideUnavailableCheckpointFilesystem(deferred, null, 'refuse'),
    { boundedScratch: true },
  );
  const unavailable = { unavailable: 'no in-place overwrite' };
  assertEquals(decideUnavailableCheckpointFilesystem(unavailable, null), {
    boundedScratch: true,
  });
  assertThrows(
    () => decideUnavailableCheckpointFilesystem(unavailable, null, 'refuse'),
    Error,
    'checkpoint filesystem: no in-place overwrite',
  );
});

Deno.test('Store capacity: checkpoint qualification belongs to each Store lock', async () => {
  const root = await Deno.makeTempDir({ prefix: 'tsp-owners-' });
  const library = './.native/libturso_ffi.so';
  const first = new Turso(library);
  const second = new Turso(library);
  const capacity = new Capacity([root]);
  const locks = new Map<Turso, number>();
  async function release(ffi: Turso) {
    const lock = locks.get(ffi);
    if (lock === undefined) return;
    await ffi.unlockStore(lock);
    locks.delete(ffi);
    capacity.releaseCheckpointFilesystem(ffi);
  }
  try {
    for (const [name, ffi] of [['first', first], ['second', second]] as const) {
      const path = `${root}/${name}`;
      await Deno.mkdir(path);
      const lock = await ffi.lockStore(await ownershipPath(path), path);
      locks.set(ffi, lock);
      await capacity.prepareCheckpointFilesystem(path, ffi, lock);
    }
    assertEquals(await capacity.checkpointOwner(first), locks.get(first));
    assertEquals(await capacity.checkpointOwner(second), locks.get(second));
    await release(second);
    assertEquals(await capacity.checkpointOwner(second), undefined);
    assertEquals(await capacity.checkpointOwner(first), locks.get(first));
    assertEquals(
      capacity.checkpointFilesystem,
      capacity.checkpointFilesystemFor(first),
    );
    await release(first);
    assertEquals(capacity.checkpointFilesystem, undefined);
  } finally {
    await release(second);
    await release(first);
    first.close();
    second.close();
    await Deno.remove(root, { recursive: true });
  }
});

const rows = 64;
const payloadBytes = 512;
const sorterSql = 'SELECT n FROM records ORDER BY payload DESC, n DESC';
const sorted = Array.from({ length: rows }, (_, i) => ({ n: rows - i }));

/** More than one page of sort records; no index can satisfy the sort. */
async function seedSorter(ffi: Turso, connection: number, count = rows) {
  await ffi.exec(connection, 'CREATE TABLE records(n INTEGER, payload TEXT)');
  await ffi.exec(
    connection,
    `WITH RECURSIVE numbers(n) AS (
      VALUES (1) UNION ALL SELECT n + 1 FROM numbers WHERE n < ${count}
    ) INSERT INTO records SELECT n, hex(zeroblob(${
      payloadBytes / 2
    })) FROM numbers`,
  );
}

async function openScratchFixture(
  run: (ffi: Turso, file: number, connection: number) => Promise<void>,
) {
  const directory = await Deno.makeTempDir({ prefix: 'tsp-scratch-' });
  const ffi = new Turso('./.native/libturso_ffi.so');
  try {
    const file = await ffi.open(`${directory}/data.db`);
    try {
      const connection = await ffi.connect(file);
      try {
        await ffi.exec(connection, 'PRAGMA temp_store = FILE');
        await ffi.exec(connection, 'PRAGMA cache_size = -4');
        await run(ffi, file, connection);
      } finally {
        await ffi.closeConnection(connection);
      }
    } finally {
      await ffi.closeFile(file);
    }
  } finally {
    ffi.close();
    await Deno.remove(directory, { recursive: true });
  }
}

Deno.test('Turso scratch default: file TEMP table survives across statements and is private', async () => {
  await openScratchFixture(async (ffi, file, connection) => {
    await ffi.exec(connection, 'CREATE TEMP TABLE local_only(n INTEGER)');
    await ffi.exec(connection, 'INSERT INTO local_only VALUES (17)');
    assertEquals(await ffi.query(connection, 'SELECT n FROM local_only'), [
      { n: 17 },
    ]);
    const sibling = await ffi.connect(file);
    try {
      await assertRejects(
        () => ffi.query(sibling, 'SELECT n FROM local_only'),
        Error,
        'no such table',
      );
      assertEquals(await ffi.query(sibling, 'SELECT 19 AS n'), [{ n: 19 }]);
    } finally {
      await ffi.closeConnection(sibling);
    }
  });
});

Deno.test('Store read scratch admits a native sort over budget but not at physical exhaustion', async () => {
  if (Deno.build.os !== 'linux') return;
  const directory = await Deno.realPath(await Deno.makeTempDir());
  const root = `${directory}/store`;
  const device = String((await lstat(directory, { bigint: true })).dev);
  let exhausted: 'bytes' | 'inodes' | undefined;
  function space(path: string) {
    const fs = statfsSync(path, { bigint: true });
    return {
      device,
      totalBytes: Number(fs.blocks * fs.bsize),
      freeBytes: exhausted === 'bytes' ? 0 : Number(fs.bavail * fs.bsize),
      freeInodes: exhausted === 'inodes' ? 0 : Number(fs.ffree),
      blockSize: Number(fs.bsize),
    };
  }
  const capacity = new Capacity([root], 4096, undefined, space);
  const sql = 'SELECT n FROM numbers WHERE n IN (?,?,?) ORDER BY -n';
  const args = [1, 2, 3];
  try {
    const store = await capacity.duringStartup(async () => {
      const store = await openStore(scratchStoreConfig(root), {
        capacityOwner: capacity,
      });
      try {
        const db = await store.server();
        await db.exec('CREATE TABLE numbers(n INTEGER PRIMARY KEY)');
        await db.execute('INSERT INTO numbers VALUES (1), (2), (3)');
        return store;
      } catch (error) {
        await store.close();
        throw error;
      }
    });
    try {
      assert((await capacity.status()).overBudgetBytes > 0);
      const db = await store.server();
      const expected = [{ n: 3 }, { n: 2 }, { n: 1 }];
      assertEquals(await db.query(sql, args), expected);
      assertEquals(await db.tx((conn) => conn.query(sql, args)), expected);
      const { scratch } = await capacity.status();
      assert(scratch.observedPeakBytes > 0);
      assertEquals(scratch.currentBytes, 0);
      await assertRejects(
        () => db.execute('DELETE FROM numbers'),
        StoragePressureError,
      );
      if (scratch.accountingUncertain) return; // Unqualified native geometry.
      await assertRejects(() =>
        db.tx(async (conn) => {
          await assertRejects(
            () => conn.execute('DELETE FROM numbers'),
            StoragePressureError,
          );
          const error = await assertRejects(
            () => conn.query(sql, args),
            StoreError,
          );
          assert(
            error.storageFull,
            'queries after write admission are not exempt',
          );
        }), StoragePressureError);
      for (exhausted of ['bytes', 'inodes'] as const) {
        await assertRejects(() => db.query(sql, args), StoragePressureError);
        assertEquals((await capacity.status()).scratch.currentBytes, 0);
      }
      exhausted = undefined;
      assertEquals(await db.query(sql, args), expected);
    } finally {
      await store.close();
    }
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test('Capacity-owned native TEMP and spill respect live pressure but admit startup recovery', async (t) => {
  if (Deno.build.os !== 'linux') return;
  const directory = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'tsp-cap-' }),
  );
  const root = `${directory}/store`;
  const scratch = `${root}/.scratch`;
  const path = `${root}/data.db`;
  let capacity: Capacity | undefined;
  const ffi = new Turso('./.native/libturso_ffi.so', function startupPermit() {
    return capacity?.startupPermit();
  });
  let owner: number | undefined;
  let file: number | undefined;
  let connection: number | undefined;
  let managed = false;
  try {
    await Deno.mkdir(scratch, { recursive: true });
    file = await ffi.open(path);
    connection = await ffi.connect(file);
    const spillRows = 2048;
    await seedSorter(ffi, connection, spillRows);
    await ffi.closeConnection(connection);
    connection = undefined;
    await ffi.closeFile(file);
    file = undefined;

    const before = new Capacity([root]);
    await before.initialize();
    const room = 64 * 1024 * 1024;
    owner = await ffi.lockStore(await ownershipPath(root), root);
    const ownerCapacity = capacity = new Capacity(
      [root],
      before.accountedBytes() + room,
    );
    // Match managed startup: measure ext4's allocation unit before using a
    // fixed test budget. The fallback geometry is only an upper bound and can
    // vary with the free cluster count even on the same test filesystem.
    const geometry = await capacity.prepareCheckpointFilesystem(
      root,
      ffi,
      owner,
    );
    const bounded = 'allocationUnit' in geometry && geometry.inPlace &&
      await ffi.scratchGeometry(owner) === null;
    const { notify } = await capacity.registerScratchRoot(
      scratch,
      ffi.scratchRuntime(),
      bounded,
    );
    await ffi.attachScratch(owner, notify, bounded);
    file = await ffi.openStoreFile(owner, path);
    managed = true;
    connection = await ffi.connect(file, true);
    const conn = connection;
    await ffi.query(conn, 'PRAGMA temp_store=FILE');
    await ffi.query(conn, 'PRAGMA cache_size=-800');
    const grant = await capacity.reserve(`${root}/unrelated`, {
      bytes: room,
      inodes: 1,
      metadataBlocks: 0,
    });
    const expectedRows = Array.from(
      { length: spillRows },
      (_, i) => ({ n: spillRows - i }),
    );
    try {
      if (bounded) {
        for (
          const sql of ['CREATE TEMP TABLE local_only(n INTEGER)', sorterSql]
        ) {
          const error = await assertRejects(
            () => ffi.query(conn, sql),
            StoreError,
          );
          assertEquals(error.code, 13);
          assertEquals(Array.from(Deno.readDirSync(scratch)), []);
        }
      } else {
        assertEquals(await ffi.query(conn, sorterSql), expectedRows);
      }
      assertEquals(await ffi.query(conn, 'SELECT 17 AS n'), [{ n: 17 }]);
      const status = await capacity.status();
      assertEquals(status.filesystems[0].reservedBytes, room);
      if (bounded) assertEquals(status.scratch.peakBytes, 0);
      else {
        assert(status.scratch.peakBytes > 0);
        assertEquals(status.scratch.accountingUncertain, true);
      }
      await t.step(
        'startup sorter spills under the same software pressure',
        () =>
          ownerCapacity.duringStartup(async function recoverBySorting() {
            assertEquals(await ffi.query(conn, sorterSql), expectedRows);
            assertEquals(
              (await ownerCapacity.status()).scratch.currentBytes,
              0,
            );
          }),
      );
      await t.step(
        'startup file TEMP allocates under the same software pressure',
        () =>
          ownerCapacity.duringStartup(async function recoverWithTemp() {
            const temp = await ffi.connect(file!, true);
            try {
              await ffi.query(temp, 'PRAGMA temp_store=FILE');
              await ffi.query(temp, 'CREATE TEMP TABLE recovery(n INTEGER)');
              await ffi.query(temp, 'INSERT INTO recovery VALUES (23)');
              assertEquals(await ffi.query(temp, 'SELECT n FROM recovery'), [
                { n: 23 },
              ]);
              assert((await ownerCapacity.status()).scratch.currentBytes > 0);
            } finally {
              await ffi.closeConnection(temp);
            }
            assertEquals(
              (await ownerCapacity.status()).scratch.currentBytes,
              0,
            );
          }),
      );
      if (bounded) {
        const error = await assertRejects(
          () => ffi.query(conn, sorterSql),
          StoreError,
        );
        assertEquals(error.code, 13, 'startup permit was revoked');
      }
    } finally {
      grant.release();
    }
    assertEquals(
      await ffi.query(conn, sorterSql),
      expectedRows,
    );
    const spill = (await capacity.status()).scratch;
    assertEquals(spill.currentBytes, 0);
    assert(spill.peakBytes! > 0);
    assertEquals(spill.observedPeakBytes, spill.peakBytes);
    await ffi.query(conn, 'CREATE TEMP TABLE local_only(n INTEGER)');
    await ffi.query(conn, 'INSERT INTO local_only VALUES (19)');
    assertEquals(await ffi.query(conn, 'SELECT n FROM local_only'), [{
      n: 19,
    }]);
    assert((await capacity.status()).scratch.currentBytes > 0);
    await ffi.closeConnection(conn);
    connection = undefined;
    assertEquals((await capacity.status()).scratch.currentBytes, 0);
  } finally {
    if (connection !== undefined) await ffi.closeConnection(connection);
    if (file !== undefined) await ffi.closeFile(file, managed);
    if (owner !== undefined) await ffi.unlockStore(owner);
    ffi.close();
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test('Turso scratch default: file and memory sorters return every row in order', async () => {
  await openScratchFixture(async (ffi, _, connection) => {
    await seedSorter(ffi, connection);
    assertEquals(await ffi.query(connection, sorterSql), sorted);
    await ffi.exec(connection, 'PRAGMA temp_store = MEMORY');
    assertEquals(await ffi.query(connection, sorterSql), sorted);
  });
});
