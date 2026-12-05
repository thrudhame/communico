import { DiagnosticCommand } from '#tests/helpers/child-diagnostics.ts';
import {
  checkpointFilesystemReady,
  probeCheckpointFilesystem,
} from '#tests/helpers/checkpoint-filesystem.ts';
import { Capacity } from '#engine/store/capacity.ts';
import { Db } from '#engine/store/db.ts';
import { Turso } from '#engine/store/ffi.ts';
import { ownershipPath } from '#engine/store/ownership.ts';
import { StoragePressureError } from '#engine/store/pressure.ts';
import { assert, assertEquals, assertThrows } from '@std/assert';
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
    assert(values.every((value) => /^-?\d+$/.test(value)), line);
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

Deno.test('checkpoint allocation trace rejects a missing byte count', () => {
  assertThrows(() => allocationTrace('pwritev wal 32 4120 -1 28  512 4096\n'));
});

function checkpointFault(
  records: readonly Allocation[],
  file: string,
  operation: string,
): Allocation | undefined {
  return records.find((row) =>
    row.file === file && row.operation === operation && row.result === -1 &&
    row.errno === 28
  );
}

Deno.test('checkpoint allocation trace requires the selected failed operation', () => {
  const records = allocationTrace([
    'truncate wal 0 0 -1 28 4096 512 4096',
    'pwritev wal 32 4120 4120 28 4096 512 4096',
    'pwrite db 0 4096 -1 28 4096 512 4096',
    'pwritev wal 32 4120 -1 28 4096 512 4096',
  ].join('\n'));
  assertEquals(checkpointFault(records, 'wal', 'pwritev'), records[3]);
  assertEquals(
    checkpointFault(records.slice(0, 3), 'wal', 'pwritev'),
    undefined,
  );
  assertEquals(checkpointFault(records, 'db', 'pwrite'), records[2]);
});

async function withCheckpointOwner(
  prefix: string,
  run: (root: string, ffi: Turso, owner: number) => Promise<void>,
): Promise<void> {
  const work = await Deno.makeTempDir({ prefix });
  try {
    const root = join(await Deno.realPath(work), 'store');
    await Deno.mkdir(root);
    const ffi = new Turso('./.native/libturso_ffi.so');
    try {
      const owner = await ffi.lockStore(await ownershipPath(root), root);
      try {
        await run(root, ffi, owner);
      } finally {
        await ffi.unlockStore(owner);
      }
    } finally {
      ffi.close();
    }
  } finally {
    await Deno.remove(work, { recursive: true });
  }
}

Deno.test('tsp_checkpoint: unsupported and deferred fixture steps do not run native cases', async (t) => {
  for (
    const result of [{ unavailable: 'unsupported test backend' }, {
      deferred: 'probe pressure',
    }]
  ) {
    assertEquals(await checkpointFilesystemReady(t, result), false);
  }
  assertEquals(
    await checkpointFilesystemReady(t, await simulateQualifiedCheckpoint()),
    true,
  );
});

Deno.test('tsp_checkpoint: dense overflow updates, index, deletion and drop survive reopen', async (t) => {
  await withCheckpointOwner('tsp-dense-', async (root, ffi, owner) => {
    const capacity = new Capacity([root]);
    let db: Db | undefined;
    try {
      const backend = await capacity.prepareCheckpointFilesystem(
        root,
        ffi,
        owner,
      );
      if (!await checkpointFilesystemReady(t, backend)) return;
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
    }
  });
});

for (const privateDatabase of [false, true]) {
  Deno.test(`tsp_checkpoint: skip ineligible ${privateDatabase ? 'private' : 'unsupported'} database before draining`, async () => {
    await withCheckpointOwner('tsp-ineligible-', async (root, ffi, owner) => {
      ffi.checkpointFilesystem = privateDatabase
        ? simulateQualifiedCheckpoint
        : () => Promise.resolve({ unavailable: 'unsupported' });
      const capacity = new Capacity([root]);
      await capacity.prepareCheckpointFilesystem(root, ffi, owner);
      const db = await Db.open(
        ffi,
        join(root, 'data.db'),
        1,
        undefined,
        capacity,
        privateDatabase,
      );
      try {
        await db.exec('CREATE TABLE kept (value INTEGER)');
        await db.exec('INSERT INTO kept VALUES (1)');
        assertEquals(await db.query('SELECT value FROM kept'), [{ value: 1 }]);
        assertEquals(db.gate.stats().barriers, 0);
      } finally {
        await db.close();
      }
    });
  });
}

function simulateQualifiedCheckpoint() {
  return Promise.resolve({
    allocationUnit: 4096,
    inPlace: true,
    preparedNoCow: false,
  });
}

for (
  const fault of [
    'unsettled capacity',
    'rejected reply',
    'refused with failed rollback',
    'unavailable with failed rollback',
    'full with failed rollback',
    'full with failed rollback and close',
  ] as const
) {
  Deno.test(`tsp_checkpoint: acknowledge a committed write despite ${fault}`, async () => {
    await withCheckpointOwner('tsp-connection-', async (root, ffi, owner) => {
      const capacity = new Capacity([root]);
      const closed: number[] = [];
      const close = ffi.closeConnection.bind(ffi);
      const rollback = ffi.rollback.bind(ffi);
      const rejected = new Error('checkpoint reply rejected');
      const closeFailure = new Error('checkpoint close reply rejected');
      const rollbackFailure = new Error('checkpoint rollback failed');
      const pressure = new StoragePressureError(
        new Error('unsettled accounting'),
      );
      const tryCheckpoint = capacity.tryCheckpoint.bind(capacity);
      let admissionFailed = false;
      let writes = 0;
      let handle: number | undefined;
      let db: Db | undefined;
      try {
        // All checkpoint outcomes in these cases are injected; never run an
        // actual native lease using the simulated qualification.
        ffi.checkpointFilesystem = simulateQualifiedCheckpoint;
        await capacity.prepareCheckpointFilesystem(root, ffi, owner);
        db = await Db.open(
          ffi,
          join(root, 'data.db'),
          65536,
          undefined,
          capacity,
        );
        await db.exec('CREATE TABLE counter (value INTEGER, payload BLOB)');
        await db.exec('INSERT INTO counter (value) VALUES (0)');
        capacity.tryCheckpoint = (path) => {
          if (fault === 'unsettled capacity' && !admissionFailed) {
            admissionFailed = true;
            return Promise.reject(pressure);
          }
          return tryCheckpoint(path);
        };
        ffi.closeConnection = async (connection, owned) => {
          if (owned) closed.push(connection);
          await close(connection, owned);
          if (owned && fault === 'full with failed rollback and close') {
            throw closeFailure;
          }
        };
        ffi.rollback = (connection, owned) =>
          owned && connection === handle
            ? Promise.reject(rollbackFailure)
            : rollback(connection, owned);
        ffi.ownedCheckpoint = function simulateCheckpoint(connection) {
          if (handle !== undefined) {
            return Promise.resolve({ peakBytes: 0, rows: [{ busy: 0 }] });
          }
          handle = connection;
          if (fault === 'unsettled capacity') {
            throw new Error('checkpoint acquired a connection without a grant');
          }
          if (fault === 'rejected reply') return Promise.reject(rejected);
          if (fault === 'refused with failed rollback') {
            return Promise.resolve({ peakBytes: 0, refused: true });
          }
          if (fault === 'unavailable with failed rollback') {
            return Promise.resolve({
              peakBytes: 0,
              unavailable: 'unsupported',
            });
          }
          return Promise.resolve({
            peakBytes: 0,
            error: {
              code: 13,
              message: 'database or disk is full',
              lastError: '',
            },
          });
        };
        const diagnostics: unknown[] = [];
        const log = console.error;
        console.error = (...args: unknown[]) => diagnostics.push(...args);
        try {
          const result = await db.tx(async (conn) => {
            writes++;
            await conn.execute(
              'UPDATE counter SET value = value + 1, payload = ?',
              [new Uint8Array(128 * 1024).fill(5)],
            );
            return 'committed';
          });
          assertEquals(result, 'committed');
        } finally {
          console.error = log;
        }
        assertEquals(writes, 1);
        assertEquals(db.conflictStats().retries, 0);
        assertEquals(db.gate.stats().active, 0);
        assertEquals(db.gate.stats().closed, false);
        if (fault.startsWith('full')) {
          assertEquals(
            (await capacity.status()).filesystems[0].filesystemFull,
            true,
          );
        }
        if (fault === 'unsettled capacity') {
          assert(admissionFailed);
          assertEquals(handle, undefined);
          assertEquals(closed, []);
          assert(diagnostics.includes(pressure));
          ffi.ownedCheckpoint = function simulateSuccessfulCheckpoint() {
            return Promise.resolve({ peakBytes: 0, rows: [{ busy: 0 }] });
          };
        } else {
          assert(handle !== undefined, 'owned checkpoint was not called');
          assertEquals(
            closed,
            [handle],
            'maintenance returned its connection to the pool',
          );
          const causes = diagnostics.flatMap(checkpointCauses);
          assert(causes.includes(
            fault === 'rejected reply' ? rejected : rollbackFailure,
          ));
          if (fault === 'full with failed rollback and close') {
            assert(causes.includes(closeFailure));
          }
        }
        const barriers = db.gate.stats().barriers;
        assertEquals(await db.query('SELECT value FROM counter'), [{
          value: 1,
        }]);
        if (fault === 'unavailable with failed rollback') {
          assertEquals(db.gate.stats().barriers, barriers);
          assertEquals(
            (await capacity.status()).filesystems[0].checkpoint.unavailable,
            true,
          );
        }
      } finally {
        await db?.close();
      }
    });
  });
}

for (
  const fault of [
    'limit reset and close',
    'commit permit',
    'reservation release',
  ] as const
) {
  Deno.test(`tsp_checkpoint: committed transaction survives ${fault} cleanup failure`, async () => {
    await withCheckpointOwner('tsp-cleanup-', async (root, ffi) => {
      const capacity = new Capacity([root]);
      const db = await Db.open(
        ffi,
        join(root, 'data.db'),
        65536,
        undefined,
        capacity,
      );
      const commit = ffi.commit.bind(ffi);
      const rollback = ffi.rollback.bind(ffi);
      const setLimit = ffi.setLimit.bind(ffi);
      const close = ffi.closeConnection.bind(ffi);
      const reserve = capacity.tryReserveNative.bind(capacity);
      const primary = new Error(`failed ${fault} cleanup`);
      const discarded = new Error('discard reply failed');
      let committed: number | undefined;
      let writes = 0;
      const rollbacks: number[] = [];
      const closed: number[] = [];
      const diagnostics: unknown[] = [];
      const log = console.error;
      try {
        await db.exec('CREATE TABLE counter (value INTEGER)');
        await db.exec('INSERT INTO counter VALUES (0)');
        ffi.commit = async function confirm(handle) {
          await commit(handle);
          committed ??= handle;
        };
        ffi.rollback = function observeRollback(handle, owned) {
          rollbacks.push(handle);
          return rollback(handle, owned);
        };
        ffi.setLimit = function reset(handle, grant, undo) {
          if (fault === 'limit reset and close' && handle === committed) {
            return Promise.reject(primary);
          }
          return setLimit(handle, grant, undo);
        };
        ffi.closeConnection = async function discard(handle, owned) {
          await close(handle, owned);
          if (fault === 'limit reset and close' && handle === committed) {
            closed.push(handle);
            throw discarded;
          }
        };
        capacity.tryReserveNative = async function reserveWithFault(...args) {
          const grant = await reserve(...args);
          const release = grant.release;
          grant.release = function releaseWithFault() {
            release();
            if (fault === 'reservation release' && committed !== undefined) {
              throw primary;
            }
          };
          return grant;
        };
        console.error = function observeDiagnostic(...args) {
          diagnostics.push(...args);
          throw new Deno.errors.WriteZero('diagnostic disk is full');
        };
        const got = await db.tx(async (conn) => {
          writes++;
          if (fault === 'commit permit') {
            conn.admit(Object.assign(function check() {}, {
              permits: [{
                async run<T>(work: () => Promise<T>): Promise<T> {
                  await work();
                  throw primary;
                },
              }],
            }));
          }
          await conn.execute('UPDATE counter SET value = value + 1');
          return 'committed value';
        });
        assertEquals(got, 'committed value');
        assertEquals(writes, 1);
        assertEquals(rollbacks, []);
        assertEquals(db.gate.stats().active, 0);
        assertEquals((await capacity.status()).filesystems[0].reservedBytes, 0);
        const causes = diagnostics.flatMap(checkpointCauses);
        assert(causes.includes(primary));
        if (fault === 'limit reset and close') {
          assertEquals(closed, [committed]);
          assert(causes.includes(discarded));
        }
        assertEquals(await db.query('SELECT value FROM counter'), [{
          value: 1,
        }]);
      } finally {
        console.error = log;
        ffi.closeConnection = close;
        await db.close();
      }
    });
  });
}

function checkpointCauses(value: unknown): unknown[] {
  if (value instanceof AggregateError) {
    return value.errors.flatMap(checkpointCauses);
  }
  return [value];
}

for (const kind of ['sparse', 'early', 'authoritative'] as const) {
  Deno.test(`tsp_checkpoint: ${kind}`, async (t) => {
    const work = await Deno.makeTempDir({ prefix: 'tsp1-' });
    const decoder = new TextDecoder();
    try {
      const root = await Deno.realPath(work);
      const store = join(root, 'store');
      await Deno.mkdir(store);
      const backend = await probeCheckpointFilesystem(store);
      if (!await checkpointFilesystemReady(t, backend)) return;
      const database = join(store, 'data.db');
      const fault = kind === 'sparse' ? undefined : kind === 'early'
        ? {
          file: 'wal',
          operation: 'pwritev',
          injection: 'pwritev',
          path: `${database}-wal`,
        }
        : {
          file: 'db',
          operation: 'pwrite',
          injection: 'backfill',
          path: database,
        };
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
          ...(!fault ? {} : {
            CHECKPOINT_FAULT_PATH: fault.path,
            CHECKPOINT_FAULT_OPERATION: fault.injection,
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
      const witness = fault
        ? checkpointFault(records, fault.file, fault.operation)
        : records.find((row) =>
          row.errno === 28 || row.db + row.wal + row.log + otherBytes > budget
        );
      console.log(
        JSON.stringify({
          kind,
          budget,
          peak,
          preWal,
          retainedWal,
          witness,
        }),
      );
      if (!fault) {
        assert(
          peak <= budget,
          `sparse spill exceeded checkpoint capacity: peak=${peak} budget=${budget}`,
        );
      } else {
        assert(
          witness,
          `no failed ${fault.operation} with ENOSPC on ${fault.file}`,
        );
        assert(
          diagnostics.includes(
            `injected ENOSPC: ${fault.injection} ${fault.path}\n`,
          ),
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
