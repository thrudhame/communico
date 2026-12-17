import { assertEquals, assertRejects, assertStrictEquals } from '@std/assert';
import { dirname, join } from '@std/path';
import { openStore } from '#engine/store/index.ts';
import { inspectSnapshot, openCapturedSession } from '#engine/store/inspect.ts';
import { describePayload } from '#engine/backup/manifest.ts';
import { scan } from '#engine/backup/checks.ts';

Deno.test('captured store inspection: upgrades only private scratch, checks full ids, and releases capabilities', async () => {
  const root = await Deno.makeTempDir({ prefix: 'inspect-' });
  const options = {
    dir: join(root, 'live'),
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  const schema = {
    version: 1,
    apply: (db: import('#engine/store/db.ts').Database) =>
      db.exec(
        'CREATE TABLE entries(n INTEGER NOT NULL); INSERT INTO entries VALUES(7)',
      ),
  };
  const store = await openStore(options, { schemas: { tenant: schema } });
  try {
    await store.tenant('inspect.test', { create: true });
    const cut = await store.snapshot(join(root, 'cut'));
    const before = await Promise.all(
      cut.files.map((f) => describePayload(join(root, 'cut'), f.path)),
    );
    const newer = {
      ...schema,
      version: 2,
      migrations: {
        1: (conn: import('#engine/store/db.ts').Conn) =>
          conn.exec('ALTER TABLE entries ADD COLUMN label TEXT'),
      },
    };
    let retained: import('#engine/store/inspect.ts').CapturedStore | undefined;
    await inspectSnapshot(options, join(root, 'cut'), cut.files, root, {
      tenant: newer,
    }, async (snapshot) => {
      retained = snapshot;
      const file = snapshot.files.find((f) => f.kind === 'tenants')!;
      assertEquals(file.schemaVersion, 1);
      const owner = snapshot.owner(file);
      await assertRejects(
        () =>
          owner.readOnly(async function tryCapturedWrite(conn) {
            await conn.execute('UPDATE entries SET n=8');
          }),
        TypeError,
        'read-only transaction cannot write',
      );
      assertEquals(
        await snapshot.read(
          file,
          (db) => db.query('SELECT n,label FROM entries'),
        ),
        [{ n: 7, label: null }],
      );
    });
    await assertRejects(
      () => retained!.read(retained!.files[0], (db) => db.query('SELECT 1')),
      Error,
      'closed',
    );
    assertEquals(
      await Promise.all(
        cut.files.map((f) => describePayload(join(root, 'cut'), f.path)),
      ),
      before,
    );
    const bad = cut.files.map((f) =>
      f.kind === 'tenants' ? { ...f, id: 'wrong.test' } : f
    );
    await assertRejects(
      () =>
        inspectSnapshot(
          options,
          join(root, 'cut'),
          bad,
          root,
          {},
          async () => {},
        ),
      Error,
      'identity',
    );
    await assertRejects(
      () =>
        inspectSnapshot(
          options,
          join(root, 'cut'),
          cut.files,
          root,
          {},
          async () => {},
        ),
      Error,
      'schema version',
    );
    await assertRejects(
      () =>
        inspectSnapshot(options, join(root, 'cut'), cut.files, root, {
          tenant: newer,
        }, () => Promise.reject(new Error('caller audit failed'))),
      Error,
      'caller audit failed',
    );
    assertEquals(
      [...Deno.readDirSync(root)].filter((e) => e.name.startsWith('.inspect-')),
      [],
    );
  } finally {
    await store.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('captured store inspection: corrupt files refuse before callback; scans visit every batch', async () => {
  const root = await Deno.makeTempDir({ prefix: 'inspect-corrupt-' });
  const options = {
    dir: join(root, 'live'),
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  const schema = {
    version: 1,
    apply: async (db: import('#engine/store/db.ts').Database) => {
      await db.exec('CREATE TABLE entries(n INTEGER NOT NULL)');
      await db.tx(async (tx) => {
        for (let n = 0; n < 600; n++) {
          await tx.execute('INSERT INTO entries VALUES(?)', [n]);
        }
      });
    },
  };
  const store = await openStore(options, { schemas: { tenant: schema } });
  try {
    await store.tenant('scan.test', { create: true });
    const cut = await store.snapshot(join(root, 'cut'));
    await inspectSnapshot(options, join(root, 'cut'), cut.files, root, {
      tenant: schema,
    }, async (snapshot) => {
      const file = snapshot.files.find((f) => f.kind === 'tenants')!;
      await snapshot.read(file, async (db) => {
        let count = 0, total = 0;
        for await (const row of scan(db, 'entries', 'n')) {
          count++;
          total += Number(row.n);
        }
        assertEquals(count, 600);
        assertEquals(total, 599 * 600 / 2);
      });
    });
    await Deno.writeTextFile(
      join(root, 'cut', 'server', 'data.db'),
      'interrupted database',
    );
    let called = false;
    await assertRejects(() =>
      inspectSnapshot(options, join(root, 'cut'), cut.files, root, {
        tenant: schema,
      }, () => {
        called = true;
        return Promise.resolve();
      })
    );
    assertEquals(called, false);
    assertEquals(
      [...Deno.readDirSync(root)].filter((e) => e.name.startsWith('.inspect-')),
      [],
    );
  } finally {
    await store.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('captured session lazily mounts once, reads only, and drains on close', async function capturedSession() {
  const root = await Deno.makeTempDir({ prefix: 'captured-session-' });
  const options = {
    dir: join(root, 'live'),
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  const store = await openStore(options);
  try {
    const input = join(root, 'cut');
    const { files: [server] } = await store.snapshot(input);
    const session = await openCapturedSession(options, root, {});
    const scratch = [...Deno.readDirSync(root)].find((entry) =>
      entry.name.startsWith('.inspect-')
    )!;
    const path = join(root, scratch.name);
    const finishRead = Promise.withResolvers<void>();
    try {
      assertEquals([...Deno.readDirSync(path)], []);
      const [file, concurrent] = await Promise.all([
        session.mount(input, server),
        session.mount(input, { ...server }),
      ]);
      assertStrictEquals(concurrent, file);
      await assertRejects(
        () => session.mount(input, { ...server, id: 'other.test' }),
        Error,
        'file identity/path mismatch',
      );
      await assertRejects(
        () =>
          session.owner(file).readOnly((conn) =>
            conn.execute("UPDATE meta SET v='bad' WHERE k='schema_version'")
          ),
        TypeError,
        'read-only transaction cannot write',
      );
      const entered = Promise.withResolvers<void>();
      const read = session.read(file, async (db) => {
        entered.resolve();
        await finishRead.promise;
        return await db.query("SELECT v FROM meta WHERE k='schema_version'");
      });
      await entered.promise;
      const closed = session.close();
      try {
        await assertRejects(
          () => session.mount(input, server),
          Error,
          'closed',
        );
        await assertRejects(
          () => session.owner(file).query('SELECT 1'),
          Error,
          'closed',
        );
        assertEquals((await Deno.stat(join(path, file.path))).isFile, true);
      } finally {
        finishRead.resolve();
        await Promise.all([read, closed]);
      }
      assertEquals(await read, [{ v: '0' }]);
      await assertRejects(() => Deno.stat(path), Deno.errors.NotFound);
    } finally {
      await session.close();
    }
  } finally {
    await store.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('captured session unmount drains a read and permits a fresh mount', async function capturedSessionUnmount() {
  const root = await Deno.makeTempDir({ prefix: 'captured-unmount-' });
  const options = {
    dir: join(root, 'live'),
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  const store = await openStore(options);
  try {
    await store.room('!inspect:example.test', { create: true });
    const input = join(root, 'cut');
    const { files } = await store.snapshot(input);
    const room = files.find((file) => file.kind === 'rooms')!;
    const server = files.find((file) => file.kind === 'server')!;
    const session = await openCapturedSession(options, root, {});
    try {
      const scratch = [...Deno.readDirSync(root)].find((entry) =>
        entry.name.startsWith('.inspect-')
      )!;
      const path = join(root, scratch.name, room.path);
      const file = await session.mount(input, room);
      const owner = session.owner(file);
      const serverOwner = session.owner(await session.mount(input, server));
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const read = owner.readOnly(async (conn) => {
        entered.resolve();
        await finish.promise;
        return await conn.query('SELECT 1 AS value');
      });
      await entered.promise;
      try {
        const unmounted = session.unmount(room.path);
        await assertRejects(
          () => owner.query('SELECT 1'),
          Error,
          'unknown file',
        );
        await Deno.stat(path);
        finish.resolve();
        await unmounted;
      } finally {
        finish.resolve();
        await read;
      }
      assertEquals(await read, [{ value: 1 }]);
      await assertRejects(() => Deno.stat(dirname(path)), Deno.errors.NotFound);
      await assertRejects(() => owner.query('SELECT 1'), Error, 'unknown file');
      assertEquals(await serverOwner.query('SELECT 1 AS value'), [{
        value: 1,
      }]);
      const remounted = await session.mount(input, room);
      assertEquals(remounted === file, false);
      assertEquals(await session.owner(remounted).query('SELECT 1 AS value'), [
        { value: 1 },
      ]);
      await session.unmount(room.path);
      assertEquals((await Deno.stat(join(input, room.path))).isFile, true);
    } finally {
      await session.close();
    }
  } finally {
    await store.close();
    await Deno.remove(root, { recursive: true });
  }
});
