// tests/store-open.test.ts — startup order: sweep, server file, hooks; the
// room/tenant face; a second open sweeps nothing and keeps the rows.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { Capacity } from '#engine/store/capacity.ts';
import { Turso } from '#engine/store/ffi.ts';
import { openStore } from '#engine/store/index.ts';
import { integrityCheck } from '#engine/store/create.ts';
import { get, onStartup, type StartupStore } from '#engine/store/watermark.ts';

const config = (dir: string) => ({
  dir,
  library: './.native/libturso_ffi.so',
  checkpointlogbytes: 65536,
  maxopenfiles: 8,
  idleseconds: 300,
});

Deno.test('store open: sweep, server file, room/tenant, reopen keeps rows', async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/rooms/stale.new`, { recursive: true });
    await Deno.writeTextFile(`${dir}/rooms/stale.new/partial`, 'interrupted');
    await Deno.mkdir(`${dir}/tenants/old.new`, { recursive: true });
    const hooked: StartupStore[] = [];
    onStartup((store) => {
      hooked.push(store);
      return Promise.resolve();
    });
    const store = await openStore(config(dir));
    assertEquals(hooked.length, 1);
    await assertRejectsStat(`${dir}/rooms/stale.new`);
    await assertRejectsStat(`${dir}/tenants/old.new`);
    // The server file exists with its watermark table.
    const server = await store.server();
    await integrityCheck(server);
    assertEquals(await get(server, 'room:!a:test'), 0);
    // Room and tenant files through the pool.
    const room = await store.room('!a:test', { create: true });
    assertEquals(await room.query('SELECT value FROM id'), [{
      value: '!a:test',
    }]);
    const tenant = await store.tenant('@t:test', { create: true });
    assertEquals(await tenant.query('SELECT value FROM id'), [{
      value: '@t:test',
    }]);
    await room.exec('CREATE TABLE probe(n INTEGER)');
    await room.execute('INSERT INTO probe VALUES(1)');
    assert(store.stats().openFiles >= 2, 'pool holds the room and tenant');
    await store.close();
    // A second open: no sweep needed, rows kept, stats start empty.
    const again = await openStore(config(dir));
    assertEquals(hooked.length, 2);
    const reopened = await again.room('!a:test');
    assertEquals(await reopened.query('SELECT n FROM probe'), [{ n: 1 }]);
    assertEquals(again.stats().poolErrors, []);
    await again.close();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

async function assertRejectsStat(path: string): Promise<void> {
  let missing = false;
  try {
    await Deno.stat(path);
  } catch (error) {
    missing = error instanceof Deno.errors.NotFound;
  }
  assert(missing, `${path} must have been swept`);
}

Deno.test('store open: interrupted server publication is swept before retry', async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/server.new`);
    await Deno.writeTextFile(`${dir}/server.new/partial`, 'interrupted');
    const store = await openStore(config(dir));
    try {
      await assertRejectsStat(`${dir}/server.new`);
      await integrityCheck(await store.server());
    } finally {
      await store.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('tsp_checkpoint startup probes under an inode and byte claim before creating children', async () => {
  const dir = await Deno.makeTempDir();
  const capacity = new Capacity([dir], null);
  const probe = Turso.prototype.checkpointFilesystem;
  const reservations: number[] = [];
  Turso.prototype.checkpointFilesystem = async function (...args) {
    await assertRejects(
      () => Deno.stat(`${dir}/.scratch`),
      Deno.errors.NotFound,
    );
    await assertRejects(() => Deno.stat(`${dir}/server`), Deno.errors.NotFound);
    reservations.push((await capacity.status()).filesystems[0].reservedBytes);
    return args[1]
      ? { allocationUnit: 4096, inPlace: true, preparedNoCow: false }
      : { bytes: 4096, plan: 'test plan' };
  };
  try {
    const store = await openStore(config(dir), { capacityOwner: capacity });
    try {
      assert(
        reservations.some((bytes) => bytes > 0),
        'managed startup never ran its overwrite probe under a claim',
      );
      assertEquals(reservations[0], 0, 'discovery allocated a claim');
      assertEquals((await capacity.status()).filesystems[0].reservedBytes, 0);
      await integrityCheck(await store.server());
    } finally {
      await store.close();
    }
  } finally {
    Turso.prototype.checkpointFilesystem = probe;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('tsp_checkpoint startup defers an allocating probe without borrowing startup budget', async () => {
  const dir = await Deno.makeTempDir();
  const probe = Turso.prototype.checkpointFilesystem;
  const calls: (string | undefined)[] = [];
  Turso.prototype.checkpointFilesystem = (_root, plan) => {
    calls.push(plan);
    return Promise.resolve({ bytes: 4096, plan: 'test plan' });
  };
  try {
    const unmanaged = await openStore(config(dir));
    await unmanaged.close();
    assertEquals(calls, [], 'unmanaged Store used the checkpoint probe');

    const capacity = new Capacity([dir], 1);
    const store = await capacity.duringStartup(() =>
      openStore(config(dir), { capacityOwner: capacity })
    );
    try {
      assertEquals(
        calls,
        [undefined],
        'probe allocated after a budget refusal',
      );
      assert(
        capacity.checkpointFilesystem &&
          'deferred' in capacity.checkpointFilesystem,
      );
      await integrityCheck(await store.server());
    } finally {
      await store.close();
    }
  } finally {
    Turso.prototype.checkpointFilesystem = probe;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('tsp_checkpoint startup keeps unsupported filesystems advisory', async () => {
  const dir = await Deno.makeTempDir();
  const capacity = new Capacity([dir], null);
  const probe = Turso.prototype.checkpointFilesystem;
  const unsupported = { unavailable: 'no in-place backend' };
  Turso.prototype.checkpointFilesystem = () => Promise.resolve(unsupported);
  try {
    const store = await openStore(config(dir), { capacityOwner: capacity });
    try {
      assertEquals(capacity.checkpointFilesystem, unsupported);
      await integrityCheck(await store.server());
    } finally {
      await store.close();
    }
  } finally {
    Turso.prototype.checkpointFilesystem = probe;
    await Deno.remove(dir, { recursive: true });
  }
});
