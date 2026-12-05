import { DiagnosticCommand } from '#tests/helpers/child-diagnostics.ts';
import { Capacity } from '#engine/store/capacity.ts';
import { Db } from '#engine/store/db.ts';
import { Turso } from '#engine/store/ffi.ts';
import { ownershipPath } from '#engine/store/ownership.ts';
import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';

type Allocation = {
  operation: string;
  file: string;
  offset: number;
  length: number;
  result: number;
  errno: number;
  db: number;
  wal: number;
  log: number;
};

function allocationTrace(text: string): Allocation[] {
  return text.trim().split('\n').filter(Boolean).map((line) => {
    const [operation, file, ...values] = line.split(' ');
    assertEquals(values.length, 7, line);
    const [offset, length, result, errno, db, wal, log] = values.map(Number);
    assert(
      [offset, length, result, errno, db, wal, log].every(Number.isSafeInteger),
    );
    return { operation, file, offset, length, result, errno, db, wal, log };
  });
}

Deno.test('checkpoint allocation trace preserves unaligned offsets and errno', () => {
  assertEquals(allocationTrace('pwritev wal 32 4120 -1 28 4096 512 4096\n'), [
    {
      operation: 'pwritev',
      file: 'wal',
      offset: 32,
      length: 4120,
      result: -1,
      errno: 28,
      db: 4096,
      wal: 512,
      log: 4096,
    },
  ]);
});

Deno.test('tsp_checkpoint: dense overflow updates, index, deletion and drop survive reopen', async () => {
  const work = await Deno.makeTempDir({ prefix: 'tsp-dense-' });
  const root = join(work, 'store');
  await Deno.mkdir(root);
  const ffi = new Turso('./.native/libturso_ffi.so');
  const capacity = new Capacity([root]);
  let db: Db | undefined;
  try {
    const owner = await ffi.lockStore(await ownershipPath(root), root);
    try {
      await capacity.prepareCheckpointFilesystem(root, ffi, owner);
      const path = join(root, 'data.db');
      db = await Db.open(ffi, path, 65536, undefined, capacity);
      await db.exec(
        'CREATE TABLE kept (id INTEGER PRIMARY KEY, tag INTEGER, payload TEXT)',
      );
      await db.exec('CREATE INDEX kept_tag ON kept(tag)');
      await db.exec('CREATE TABLE discarded (payload TEXT)');
      await db.tx(async (conn) => {
        for (let i = 0; i < 32; i++) {
          await conn.execute('INSERT INTO kept VALUES (?, ?, ?)', [
            i,
            i,
            'x'.repeat(8192),
          ]);
          await conn.execute('INSERT INTO discarded VALUES (?)', [
            'z'.repeat(8192),
          ]);
        }
      }, { mode: 'immediate' });
      for (const prefix of ['a', 'b']) {
        const before = db.gate.stats().completed;
        await db.execute(
          'UPDATE kept SET payload = ? || payload, tag = tag + 32',
          [prefix],
        );
        assertEquals(db.gate.stats().completed, before + 1);
      }
      const before = db.gate.stats().completed;
      await db.tx(async (conn) => {
        await conn.exec('DELETE FROM kept WHERE tag < 80');
        await conn.exec('DROP TABLE discarded');
        await conn.exec("UPDATE kept SET payload = 'c' || payload");
      }, { mode: 'immediate' });
      assertEquals(db.gate.stats().completed, before + 1);
      for (const sidecar of ['-wal', '-log']) {
        assertEquals((await Deno.stat(path + sidecar)).size, 0);
      }
      await db.close();
      db = await Db.open(ffi, path, 65536, undefined, capacity);
      assertEquals(
        await db.query(
          'SELECT id, tag, payload FROM kept INDEXED BY kept_tag WHERE tag >= 64 ORDER BY tag',
        ),
        Array.from(
          { length: 16 },
          (_, i) => ({
            id: i + 16,
            tag: i + 80,
            payload: 'cba' + 'x'.repeat(8192),
          }),
        ),
      );
      assertEquals(
        await db.query(
          "SELECT name FROM sqlite_schema WHERE name = 'discarded'",
        ),
        [],
      );
      assertEquals(await db.query('PRAGMA integrity_check'), [{
        integrity_check: 'ok',
      }]);
    } finally {
      await db?.close();
      await ffi.unlockStore(owner);
    }
  } finally {
    ffi.close();
    await Deno.remove(work, { recursive: true });
  }
});

for (const kind of ['sparse', 'early', 'authoritative'] as const) {
  Deno.test(`tsp_checkpoint: ${kind}`, async () => {
    const work = await Deno.makeTempDir({ prefix: 'tsp1-' });
    const decoder = new TextDecoder();
    try {
      const root = await Deno.realPath(work);
      const store = join(root, 'store');
      await Deno.mkdir(store);
      const database = join(store, 'data.db');
      const trace = join(root, 'trace');
      const arm = join(root, 'arm');
      const preload = join(root, 'enospc.so');
      const compiler = await new DiagnosticCommand('cc', {
        args: [
          '-shared',
          '-fPIC',
          '-o',
          preload,
          'tests/fixtures/checkpoint-enospc.c',
          '-ldl',
        ],
      }).output();
      assert(compiler.success, decoder.decode(compiler.stderr));
      const run = await new DiagnosticCommand(Deno.execPath(), {
        args: [
          'run',
          '--allow-read',
          '--allow-write',
          '--allow-env',
          '--allow-ffi',
          '--allow-sys=statfs',
          'tests/fixtures/checkpoint-capacity.ts',
          store,
          `tsp-${kind}`,
        ],
        env: {
          LD_PRELOAD: preload,
          CHECKPOINT_TRACE: trace,
          CHECKPOINT_TRACE_DB: database,
          CHECKPOINT_FAULT_ARM: arm,
          ...(kind === 'sparse' ? {} : {
            CHECKPOINT_FAULT_PATH: kind === 'early'
              ? `${database}-wal`
              : database,
            CHECKPOINT_FAULT_OPERATION: kind === 'early'
              ? 'pwritev'
              : 'backfill',
          }),
        },
      }).output();
      const diagnostics = decoder.decode(run.stderr);
      assert(run.success, diagnostics);
      const { budget, otherBytes, preWal, retainedWal, reportedWal } = JSON
        .parse(decoder.decode(run.stdout));
      const records = allocationTrace(await Deno.readTextFile(trace));
      assert(
        records.some((row) => row.file === 'wal' && row.wal > preWal),
        'fixture never allocated in WAL',
      );
      const peak = Math.max(
        ...records.map(({ db, wal, log }) => db + wal + log + otherBytes),
      );
      // Keep the first forbidden allocation / failing range in the receipt.
      const witness = records.find((row) =>
        row.errno === 28 || row.db + row.wal + row.log + otherBytes > budget
      );
      console.log(
        JSON.stringify({ kind, budget, peak, preWal, retainedWal, witness }),
      );
      if (kind === 'sparse') {
        assert(
          peak <= budget,
          `sparse spill exceeded checkpoint capacity: peak=${peak} budget=${budget}`,
        );
      } else {
        const file = kind === 'early' ? 'wal' : 'db';
        assert(
          records.some((row) => row.file === file && row.errno === 28),
          `no ENOSPC on ${file}`,
        );
        assertEquals(
          reportedWal,
          retainedWal,
          'protected WAL reporting differs from allocation',
        );
        if (kind === 'early') {
          assertEquals(
            retainedWal,
            preWal,
            'early ENOSPC did not reclaim the attempt WAL suffix',
          );
        } else {
          assert(
            retainedWal > preWal,
            'post-marker failure discarded authoritative WAL',
          );
        }
      }
    } finally {
      await Deno.remove(work, { recursive: true });
    }
  });
}
