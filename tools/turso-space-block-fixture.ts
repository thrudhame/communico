import { assert, assertEquals, assertRejects } from '@std/assert';
import { Capacity } from '#engine/store/capacity.ts';
import { Db } from '#engine/store/db.ts';
import { Turso } from '#engine/store/ffi.ts';
import { databaseFiles } from '#engine/store/layout.ts';
import { ownershipPath } from '#engine/store/ownership.ts';
import { StoragePressureError } from '#engine/store/pressure.ts';
import { stat } from 'node:fs/promises';
import { assertColdOpenRows } from './turso-space-cold-open.ts';

const root = '/fixture/work/store';
const files = databaseFiles(root);
const output = '/proof/out';
const filler = '/fixture/work/filler';
const ackPath = `${output}/acks.json`;
const expected = Array.from(
  { length: 128 },
  (_, i) => ({ id: i + 1, n: 8192 }),
);
const rows = 'SELECT id,length(payload) AS n FROM receipts ORDER BY id';
const coldRows = 'SELECT id,payload FROM receipts ORDER BY id';

async function withDatabase(
  body: (db: Db, capacity: Capacity) => Promise<void>,
  threshold = 128 * 1024,
  allocatingRecovery = false,
  budget: number | null = null,
) {
  const ffi = new Turso('/proof/libturso_ffi.so');
  try {
    const owner = await ffi.lockStore(await ownershipPath(root), root);
    try {
      const capacity = new Capacity(['/fixture/work'], budget);
      const fs = await capacity.prepareCheckpointFilesystem(root, ffi, owner);
      assert(
        ('inPlace' in fs && fs.inPlace) || 'deferred' in fs,
        JSON.stringify(fs),
      );
      const db = await Db.open(
        ffi,
        files.database,
        threshold,
        undefined,
        allocatingRecovery ? undefined : capacity,
      );
      try {
        await body(db, capacity);
      } finally {
        await db.close();
      }
    } finally {
      await ffi.unlockStore(owner);
    }
  } finally {
    ffi.close();
  }
}

async function verify(db: Db, acks: unknown) {
  assertEquals(await db.query(rows), acks, 'ACK_LOST or unexpected row');
  assertEquals(Object.values((await db.query('PRAGMA integrity_check'))[0]), [
    'ok',
  ]);
}

async function cold() {
  await withDatabase(async (db) => {
    await verify(db, JSON.parse(await Deno.readTextFile(ackPath)));
    console.log(`TSP cold ACKs=${expected.length} integrity=ok`);
  });
}

async function coldSeed() {
  // Bypass the owned lease only to generate the older, unreserved cut. The
  // managed opens below use the same existing Store entry point on red/green.
  const ffi = new Turso('/proof/libturso_ffi.so');
  try {
    const handle = await ffi.open(files.database);
    try {
      const connection = await ffi.connect(handle);
      try {
        await ffi.exec(connection, 'PRAGMA wal_autocheckpoint=0');
        await ffi.exec(
          connection,
          'CREATE TABLE receipts(id INTEGER PRIMARY KEY, payload BLOB)',
        );
        await ffi.checkpoint(connection, 'TRUNCATE');
        assertEquals((await stat(files.wal)).size, 0);
        assertEquals((await stat(files.log)).size, 0);
        assertEquals(
          await ffi.execute(
            connection,
            'WITH RECURSIVE ids(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM ids WHERE id<128) ' +
              "INSERT INTO receipts SELECT id, replace(hex(zeroblob(4096)), '00', 'ab')||id FROM ids",
          ),
          expected.length,
        );
        const acknowledged = expected.map(({ id }) => ({
          id,
          payload: 'ab'.repeat(4096) + id,
        }));
        assertColdOpenRows(await ffi.query(connection, coldRows), acknowledged);
        ackRows(acknowledged);
        console.log(
          `TSP cold seed main-eof=${(await stat(files.database)).size}`,
        );
        await Deno.writeTextFile(`${output}/cold-cut-armed`, '');
        await ffi.checkpoint(connection, 'TRUNCATE');
        throw new Error('expected fixture exit after synced WAL commit');
      } finally {
        await ffi.closeConnection(connection);
      }
    } finally {
      await ffi.closeFile(handle);
    }
  } finally {
    ffi.close();
  }
}

async function coldAllocation() {
  return await Promise.all(
    [files.database, files.wal, files.log].map(async (path) => {
      try {
        const s = await stat(path);
        return [s.ino, s.size, s.blocks];
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw cause;
      }
    }),
  );
}

async function coldRead(
  mode:
    | 'managed'
    | 'repeat'
    | 'absent'
    | 'tail'
    | 'legacy'
    | 'legacy-repeat'
    | 'legacy-retry'
    | 'retry',
) {
  const before = await coldAllocation();
  const acks = JSON.parse(await Deno.readTextFile(ackPath));
  try {
    await withDatabase(
      async (db) => {
        assertColdOpenRows(await db.query(coldRows), acks);
        assertEquals(
          Object.values((await db.query('PRAGMA integrity_check'))[0]),
          ['ok'],
        );
        if (mode === 'retry') {
          assertEquals(
            db.gate.stats().completed,
            1,
            'recovery maintenance not settled',
          );
          assertEquals((await stat(files.wal)).size, 0);
          assertEquals((await stat(files.log)).size, 0);
        }
        if (mode === 'absent') {
          assertEquals(before.slice(1), [null, null]);
          await assertRejects(
            () => db.execute("INSERT INTO receipts VALUES(129, 'refused')"),
            StoragePressureError,
          );
          assertColdOpenRows(await db.query(coldRows), acks);
        }
      },
      Number.MAX_SAFE_INTEGER,
      mode.startsWith('legacy'),
    );
  } catch (cause) {
    if (mode.startsWith('legacy')) throw cause;
    throw new Error(`cold open must expose exact prior ACKs (${mode})`, {
      cause,
    });
  }
  if (mode === 'managed' || mode === 'repeat' || mode === 'absent') {
    assertEquals(
      await coldAllocation(),
      before,
      'cold read changed data or allocation',
    );
  }
  console.log(`TSP cold ${mode} ACKs=${acks.length} integrity=ok`);
}

function ackRows(values: unknown = expected, path = ackPath) {
  using file = Deno.openSync(path, { createNew: true, write: true });
  let data = new TextEncoder().encode(JSON.stringify(values));
  while (data.length) data = data.subarray(file.writeSync(data));
  file.syncSync();
}

const replaySeedRow = { id: 0, payload: 'seed' };
const replayRows = 'SELECT id,payload FROM receipts ORDER BY id';
const firstAckPath = `${output}/first-ack.json`;

async function replaySeed() {
  await withDatabase(async (db) => {
    await db.exec(
      'CREATE TABLE receipts(id INTEGER PRIMARY KEY, payload TEXT)',
    );
    assertEquals(await db.execute("INSERT INTO receipts VALUES(0, 'seed')"), 1);
    assertEquals((await stat(files.log)).size, 0);
    assertEquals((await stat(files.wal)).size, 0);
  }, 1);
}

function replayMarker() {
  const marks = Deno.dlopen('/proof/barrier.so', {
    tsp_mark: { parameters: ['buffer'], result: 'void' },
  });
  function mark(name: string) {
    marks.symbols.tsp_mark(new TextEncoder().encode(`${name}\0`));
  }
  return { mark, close: () => marks.close() };
}

async function replayRecord() {
  const { mark, close } = replayMarker();
  try {
    await withDatabase(async (db) => {
      const release = await db.gate.retain();
      try {
        // Turso clamps its cache to at least 200 pages. These 128 overflow
        // records exceed that floor and force a real spill, even at cache=64.
        await db.exec('PRAGMA cache_size=64');
        mark('before-ack');
        await db.tx(async (conn) => {
          assertEquals(
            await conn.execute(
              "UPDATE receipts SET payload=payload||'+one' WHERE id=0",
            ),
            1,
          );
          assertEquals(
            await conn.execute(
              'WITH RECURSIVE ids(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM ids WHERE id<128) ' +
                "INSERT INTO receipts SELECT id, replace(hex(zeroblob(3200)), '00', 'AB')||id FROM ids",
            ),
            128,
          );
        });
        const payload = 'AB'.repeat(3200);
        const acks = [
          { id: 0, payload: 'seed+one' },
          ...expected.map(({ id }) => ({ id, payload: payload + id })),
        ];
        ackRows(acks);
        mark('ack');
      } finally {
        release();
      }
      mark('checkpoint-start');
      const completed = db.gate.stats().completed;
      await db.query('SELECT 1');
      mark('checkpoint-end');
      assertEquals(db.gate.stats().completed, completed + 1);
      assertEquals((await stat(files.wal)).size, 0);
      assertEquals((await stat(files.log)).size, 0);
    });
  } finally {
    close();
  }
}

async function recordFirstAppend() {
  const { mark, close } = replayMarker();
  try {
    await withDatabase(async (db) => {
      assertEquals((await coldAllocation()).slice(1), [null, null]);
      mark('first-append-start');
      assertEquals(
        await db.execute(
          "UPDATE receipts SET payload=payload||'+first' WHERE id=0",
        ),
        1,
      );
      assertEquals(await db.query(replayRows), [{
        id: 0,
        payload: 'seed+first',
      }]);
      assertEquals((await coldAllocation())[1], null);
      ackRows(await db.query(replayRows), firstAckPath);
      mark('first-append-ack');
    }, Number.MAX_SAFE_INTEGER);
  } finally {
    close();
  }
}

type ReplayRead =
  | 'seed'
  | 'acked'
  | 'first-seed'
  | 'first-optional'
  | 'first-directory'
  | 'first-acked';

async function replayVerify(mode: ReplayRead, managed: boolean) {
  const first = mode.startsWith('first-');
  const acks = mode === 'seed' || mode === 'first-seed'
    ? [replaySeedRow]
    : JSON.parse(await Deno.readTextFile(first ? firstAckPath : ackPath));
  const before = managed ? await coldAllocation() : null;
  if (first) {
    assertEquals(before?.[1], null, 'unexpected WAL at first log append cut');
    if (mode === 'first-seed') assertEquals(before?.[2], null);
    if (mode === 'first-directory') assertEquals(before?.[2]?.[1], 0);
  }
  await withDatabase(
    async (db) => {
      const release = await db.gate.retain();
      try {
        const rows = await db.query(replayRows);
        // A lost write must be detected by the actual SQL read, not by an open,
        // ABI or integrity failure. Avoid printing megabytes of fixture payload.
        const wanted = mode === 'first-directory' ||
            (mode === 'first-optional' &&
              rows[0]?.payload === replaySeedRow.payload)
          ? [replaySeedRow]
          : acks;
        assertEquals(
          rows.length,
          wanted.length,
          'ACK_LOST replay durable write',
        );
        for (const [index, actual] of rows.entries()) {
          assertEquals(actual.id, wanted[index].id);
          assert(
            actual.payload === wanted[index].payload,
            `ACK_LOST replay durable write: payload differs for row ${index}`,
          );
        }
        assertEquals(
          Object.values((await db.query('PRAGMA integrity_check'))[0]),
          ['ok'],
        );
        console.log(
          `TSP ACKs=${rows.length} integrity=ok mode=${mode} managed=${managed}`,
        );
      } finally {
        release();
      }
    },
    128 * 1024,
    !managed,
    managed ? 0 : null,
  );
  if (before !== null) {
    const [main, wal, log] = await coldAllocation();
    assertEquals(
      [main, log],
      [before[0], before[2]],
      'cold read changed main or log',
    );
    const originalWal = before[1];
    if (wal === null || originalWal === null) {
      assertEquals(wal, originalWal, 'cold read changed WAL presence');
    } else {
      assertEquals(wal[0], originalWal[0], 'cold read replaced WAL');
      assert(
        wal[1] <= originalWal[1] && wal[2] <= originalWal[2],
        'cold read grew WAL',
      );
    }
  }
}

async function underPressure(coldCut: boolean) {
  await withDatabase(async (db, capacity) => {
    await db.exec(
      'CREATE TABLE receipts(id INTEGER PRIMARY KEY, payload BLOB)',
    );
    const main = await stat(files.database);
    const before = (await stat(files.wal)).blocks * 512;
    const completed = db.gate.stats().completed;
    await Deno.writeTextFile(`${output}/armed`, '');
    const affected = await db.execute(
      'WITH RECURSIVE ids(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM ids WHERE id<128) ' +
        'INSERT INTO receipts SELECT id, zeroblob(8192) FROM ids',
    );
    assertEquals(
      affected,
      expected.length,
      'checkpoint changed committed outcome',
    );
    ackRows();
    assertEquals(
      db.gate.stats().completed,
      completed,
      'physical ENOSPC did not defer checkpoint',
    );
    const retained = (await stat(files.wal)).blocks * 512;
    const settledMain = await stat(files.database);
    const fillerStat = await stat(filler);
    assert(fillerStat.blocks > 0, 'main growth did not arm real fill');
    console.log(
      `TSP entry-wal=${before} settled-wal=${retained} filler-blocks=${fillerStat.blocks}`,
    );
    const status = (await capacity.status()).filesystems[0];
    assertEquals(status.checkpoint.retainedWalBytes, retained);
    assertEquals(status.checkpoint.refused, false);
    assertEquals(status.filesystemFull, true);
    assertEquals(
      retained,
      before,
      'real main-growth ENOSPC left disposable WAL allocated',
    );
    assertEquals([settledMain.size, settledMain.blocks], [
      main.size,
      main.blocks,
    ]);
    // The rejected row would need more physical space than cleanup returned.
    await assertRejects(
      () =>
        db.execute('INSERT INTO receipts VALUES (129, zeroblob(32*1024*1024))'),
      StoragePressureError,
    );
    await verify(db, expected);
    console.log(
      `TSP full ACKs=${expected.length} rejected-row=absent integrity=ok`,
    );
    // Process exit releases the lock without native close performing additional
    // maintenance. The cold lane runs this same acknowledged cut on a separate
    // fixture incarnation so the retry lane can keep its original owner.
    if (coldCut) Deno.exit(0);
    await Deno.remove(filler);
    await verify(db, expected);
    assertEquals(
      db.gate.stats().completed,
      completed + 1,
      'same owner did not run the scheduled retry',
    );
    assertEquals((await stat(files.wal)).blocks, 0);
    assertEquals((await stat(files.log)).blocks, 0);
    console.log('TSP same-owner-retry=ok');
  });
}

switch (Deno.args[0]) {
  case 'pressure':
    await underPressure(false);
    break;
  case 'pressure-cold':
    await underPressure(true);
    break;
  case 'cold':
    await cold();
    break;
  case 'cold-seed':
    await coldSeed();
    break;
  case 'cold-managed':
  case 'cold-repeat':
  case 'cold-absent':
  case 'cold-tail':
  case 'cold-legacy':
  case 'cold-legacy-repeat':
  case 'cold-legacy-retry':
  case 'cold-retry':
    await coldRead(
      Deno.args[0].slice('cold-'.length) as Parameters<typeof coldRead>[0],
    );
    break;
  case 'replay-seed':
    await replaySeed();
    break;
  case 'replay-record':
    await replayRecord();
    break;
  case 'replay-first-record':
    await recordFirstAppend();
    break;
  case 'replay-verify-seed':
  case 'replay-verify-acked':
  case 'replay-verify-first-seed':
  case 'replay-verify-first-optional':
  case 'replay-verify-first-directory':
  case 'replay-verify-first-acked':
    await replayVerify(
      Deno.args[0].slice('replay-verify-'.length) as ReplayRead,
      Deno.args[1] === 'managed',
    );
    break;
  default:
    throw new Error('unknown block fixture mode');
}
