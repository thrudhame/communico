import { DiagnosticCommand } from '#tests/helpers/child-diagnostics.ts';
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
