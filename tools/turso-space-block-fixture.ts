import { assert, assertEquals, assertRejects } from '@std/assert';
import { Capacity } from '#engine/store/capacity.ts';
import { Db } from '#engine/store/db.ts';
import { Turso } from '#engine/store/ffi.ts';
import { databaseFiles } from '#engine/store/layout.ts';
import { ownershipPath } from '#engine/store/ownership.ts';
import { StoragePressureError } from '#engine/store/pressure.ts';
import { stat } from 'node:fs/promises';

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

async function withDatabase(
  body: (db: Db, capacity: Capacity) => Promise<void>,
  threshold = 128 * 1024,
  allocatingRecovery = false,
) {
  const ffi = new Turso('/proof/libturso_ffi.so');
  try {
    const owner = await ffi.lockStore(await ownershipPath(root), root);
    try {
      const capacity = new Capacity(['/fixture/work'], null);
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

function ackRows(values: unknown = expected) {
  using file = Deno.openSync(ackPath, { createNew: true, write: true });
  let data = new TextEncoder().encode(JSON.stringify(values));
  while (data.length) data = data.subarray(file.writeSync(data));
  file.syncSync();
}

const replaySeedRow = { id: 0, payload: 'seed' };
const replayRows = 'SELECT id,payload FROM receipts ORDER BY id';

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

async function replayRecord() {
  const marks = Deno.dlopen('/proof/barrier.so', {
    tsp_mark: { parameters: ['buffer'], result: 'void' },
  });
  function mark(name: string) {
    marks.symbols.tsp_mark(new TextEncoder().encode(`${name}\0`));
  }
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
    marks.close();
  }
}

async function replayVerify(acked: boolean) {
  // PR 1 proves persistence with the existing allocating recovery path. Managed
  // zero-growth recovery at these committed-WAL cuts is the separate PR 2 gate.
  const acks = acked
    ? JSON.parse(await Deno.readTextFile(ackPath))
    : [replaySeedRow];
  await withDatabase(
    async (db) => {
      const release = await db.gate.retain();
      try {
        const rows = await db.query(replayRows);
        // A lost write must be detected by the actual SQL read, not by an open,
        // ABI or integrity failure. Avoid printing megabytes of fixture payload.
        assertEquals(rows.length, acks.length, 'ACK_LOST replay durable write');
        for (const [index, actual] of rows.entries()) {
          assertEquals(actual.id, acks[index].id);
          assert(
            actual.payload === acks[index].payload,
            `ACK payload differs for row ${index}`,
          );
        }
        assertEquals(
          Object.values((await db.query('PRAGMA integrity_check'))[0]),
          ['ok'],
        );
        console.log(`TSP ACKs=${rows.length} integrity=ok`);
      } finally {
        release();
      }
    },
    128 * 1024,
    true,
  );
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
  case 'replay-seed':
    await replaySeed();
    break;
  case 'replay-record':
    await replayRecord();
    break;
  case 'replay-verify-seed':
    await replayVerify(false);
    break;
  case 'replay-verify-acked':
    await replayVerify(true);
    break;
  default:
    throw new Error('unknown block fixture mode');
}
