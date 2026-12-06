import { assert, assertEquals, assertRejects } from '@std/assert';
import { StoreError, Turso } from '#engine/store/ffi.ts';

Deno.test('native scratch callback owns TEMP across files and drains before Store unlock', async () => {
  if (Deno.build.os !== 'linux') return;
  const directory = await Deno.makeTempDir({ prefix: 'tsp-scratch-native-' });
  const root = `${directory}/store`;
  await Deno.mkdir(`${root}/.scratch`, { recursive: true });
  const ffi = new Turso('./.native/libturso_ffi.so');
  let calls = 0;
  let live = 0n;
  let inodes = 0n;
  let failed = false;
  let refuse = false;
  const ceiling = { blockSize: 4096, bytes: 1048576, creates: 3 };
  const files: number[] = [];
  const connections: number[] = [];
  let owner: number | undefined;
  try {
    const handle = owner = await ffi.lockStore(
      `${directory}/.store.communico.lock`,
      root,
    );
    // A failed registration never owns the lock or consumes the next attach.
    await assertRejects(() => ffi.attachScratch(0, () => true), StoreError);
    await assertRejects(() => ffi.scratchGeometry(0), StoreError);
    const bounded = await ffi.scratchGeometry(handle) === null;
    await ffi.attachScratch(handle, function accountScratch(event) {
      calls++;
      if (event.kind === 'settle') {
        live += event.scratch;
        inodes += event.inodes;
      }
      if (event.kind === 'uncertain') failed = true;
      if (event.kind === 'admit' && refuse) throw new Error('test refusal');
      return true;
    }, bounded);
    await assertRejects(
      () => ffi.attachScratch(handle, () => true),
      Error,
      'already has a scratch callback',
    );
    await assertRejects(
      () => ffi.openStoreFile(handle, `${directory}/foreign.db`, ceiling),
      StoreError,
      'outside its Store data paths',
    );
    for (const name of ['a', 'b']) {
      const path = `${root}/${name}.db`;
      let file = await ffi.openStoreFile(handle, path, ceiling);
      if (name === 'b') {
        await ffi.closeFile(file, true);
        file = await ffi.openStoreFile(handle, path);
      }
      files.push(file);
      connections.push(await ffi.connect(file, true));
    }
    const [first, second] = connections;
    for (const connection of connections) {
      await ffi.query(connection, 'PRAGMA temp_store=FILE');
    }
    refuse = true;
    const denied = await assertRejects(
      () => ffi.query(second, 'CREATE TEMP TABLE refused(n INTEGER)'),
      StoreError,
    );
    assertEquals(
      denied.code,
      13,
      'callback exceptions must refuse the syscall',
    );
    assertEquals(await ffi.query(second, 'SELECT 19 AS n'), [{ n: 19 }]);
    assertEquals(Array.from(Deno.readDirSync(`${root}/.scratch`)), []);
    refuse = false;
    await ffi.query(first, 'CREATE TEMP TABLE local_only(n INTEGER)');
    await ffi.query(first, 'INSERT INTO local_only VALUES (17)');
    assertEquals(await ffi.query(first, 'SELECT n FROM local_only'), [{
      n: 17,
    }]);
    const firstLive = live;
    assert(firstLive > 0n);
    await assertRejects(
      () => ffi.unlockStore(handle),
      StoreError,
      'still has live native references',
    );
    await ffi.query(second, 'CREATE TEMP TABLE sibling(n INTEGER)');
    assert(live > firstLive, 'callback must survive a failed unlock');
    assertEquals(Array.from(Deno.readDirSync(`${root}/.scratch`)).length, 2);
  } finally {
    for (const connection of connections) await ffi.closeConnection(connection);
    for (const file of files) await ffi.closeFile(file, true);
    if (owner !== undefined) await ffi.unlockStore(owner);
    const settled = calls;
    ffi.close();
    try {
      assertEquals(failed, false);
      assertEquals([live, inodes], [0n, 0n]);
      assertEquals(Array.from(Deno.readDirSync(`${root}/.scratch`)), []);
      assertEquals(calls, settled);
    } finally {
      await Deno.remove(directory, { recursive: true });
    }
  }
});
