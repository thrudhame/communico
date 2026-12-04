import { Capacity } from '#engine/store/capacity.ts';
import { Db } from '#engine/store/db.ts';
import { Turso } from '#engine/store/ffi.ts';
import { databaseFiles } from '#engine/store/layout.ts';
import { ownershipPath } from '#engine/store/ownership.ts';
import { assert, assertEquals } from '@std/assert';
import { stat } from 'node:fs/promises';

const [directory, kind] = Deno.args;
const files = databaseFiles(directory);
const ffi = new Turso('./.native/libturso_ffi.so');
const nearBudget = 11 * 1024 * 1024;
const budget = 32 * 1024 * 1024;
const hasFiller = kind === 'tsp-sparse' || kind === 'peak';
const capacity = new Capacity([directory], budget);
const owner = await ffi.lockStore(await ownershipPath(directory), directory);
await capacity.prepareCheckpointFilesystem(directory, ffi, owner);
const threshold = 64 * 1024;
const updates = Array.from({ length: 1024 }, (_, i) => ({ id: i * 128 }));
const updated = "SELECT id FROM t WHERE substr(payload,1,1)='b' ORDER BY id";
const disk = async () => (await capacity.status()).filesystems[0];
const blocks = async (path: string) => (await stat(path)).blocks * 512;
const filler = `${directory}/proof-filler`;

async function fillCheckpointHeadroom() {
  if (!hasFiller) return;
  await Deno.writeFile(filler, new Uint8Array(budget - nearBudget));
  await capacity.status();
}

async function clearCheckpointPressure(arm?: string) {
  if (arm) await Deno.remove(arm);
  if (!hasFiller) return;
  await Deno.remove(filler);
  await capacity.status();
}

async function readCheckpointAllocation() {
  const status = await disk();
  return {
    used: status.usedBytes,
    db: await blocks(files.database),
    log: await blocks(files.log),
    wal: await blocks(files.wal),
    reportedWal: status.checkpoint.retainedWalBytes,
  };
}

let db: Db | undefined;
try {
  db = await Db.open(ffi, files.database, threshold, undefined, capacity);
  await db.exec(
    'CREATE TABLE t (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)',
  );
  // Build a nearly full store using bounded commits. One initial 128K-row
  // commit would need room for its entire journal and cleanup before it fits.
  for (let base = 0; base < 1024 * 128; base += 2048) {
    await db.tx(async (conn) => {
      for (let i = base; i < base + 2048; i += 512) {
        const values = Array.from(
          { length: 512 },
          (_, j) => `(${i + j}, 'a${String(i + j).padStart(64, '0')}')`,
        );
        await conn.exec('INSERT INTO t VALUES ' + values.join(','));
      }
    }, { mode: 'immediate' });
  }
  assert((await disk()).usedBytes < budget);
  assertEquals(await blocks(files.wal), 0);
  const seedCheckpoints = db.gate.stats().completed;
  assert(seedCheckpoints > 0);

  await fillCheckpointHeadroom();
  const pre = await readCheckpointAllocation();
  const arm = Deno.env.get('CHECKPOINT_FAULT_ARM');
  if (arm) await Deno.writeTextFile(arm, '');
  let attempts = 0;
  db.gate.addEventListener('checkpoint', () => attempts++);
  const changed = await db.execute(
    "UPDATE t SET payload = 'b' || payload WHERE id % 128 = 0",
  );
  assertEquals(changed, updates.length);
  assertEquals(attempts, 1);
  const after = await disk();
  assertEquals(after.checkpoint.active, false);
  assertEquals(after.reservedBytes, 0);
  if (hasFiller) {
    assertEquals(after.checkpoint.refused, true);
    assertEquals(after.filesystemFull, false);
    assertEquals(after.checkpoint.peakOvershootBytes, 0);
    assertEquals(after.checkpoint.retainedWalBytes, pre.wal);
    assertEquals(db.gate.stats().completed, seedCheckpoints);
  }
  if (kind.startsWith('tsp-')) {
    const current = await readCheckpointAllocation();
    console.log(JSON.stringify({
      budget,
      otherBytes: pre.used - pre.db - pre.log - pre.wal,
      preWal: pre.wal,
      retainedWal: current.wal,
      reportedWal: current.reportedWal,
    }));
    await clearCheckpointPressure(arm);
    // Retry through ordinary Gate admission after pressure clears. Keep the
    // already acknowledged UPDATE and its exact outcome through reopen.
    if (db.gate.stats().completed === seedCheckpoints) {
      assertEquals(await db.query(updated), updates);
    }
  } else if (kind === 'peak') {
    await clearCheckpointPressure();
    assertEquals(await db.query(updated), updates);
    assertEquals(attempts, 2);
  } else {
    const retained = await blocks(files.wal);
    if (kind === 'main') assert(retained >= 4 * 1024 * 1024);
    else assertEquals(retained, pre.wal, 'early failure must reclaim WAL');
    assertEquals(after.checkpoint.retainedWalBytes, retained);
    assertEquals(after.filesystemFull, true);
    assert(after.protectedBytes >= retained + await blocks(files.database));
    assertEquals(after.usedBytes, after.protectedBytes);
    assertEquals(db.gate.stats().completed, seedCheckpoints);
    await Deno.remove(arm!);
    // An ordinary commit triggers the existing threshold schedule; do not
    // call the checkpoint binding directly to make recovery pass.
    assertEquals(await db.query(updated), updates);
    assertEquals(attempts, 2);
  }
  const released = await disk();
  assertEquals(db.gate.stats().completed, seedCheckpoints + 1);
  assertEquals(released.checkpoint.overshootBytes, 0);
  assertEquals(released.checkpoint.refused, false);
  assertEquals(released.checkpoint.retainedWalBytes, 0);
  assertEquals(released.filesystemFull, false);
  assert(released.usedBytes < budget);
  assertEquals(await blocks(files.wal), 0);
  assertEquals(await blocks(files.log), 0);
  await db.close();
  db = undefined;
  db = await Db.open(ffi, files.database, threshold, undefined, capacity);
  assertEquals(await db.query(updated), updates);
  assertEquals(
    await db.query("SELECT id FROM t WHERE substr(payload,1,2)='bb'"),
    [],
    'maintenance replayed an acknowledged UPDATE',
  );
} finally {
  await db?.close();
  await ffi.unlockStore(owner);
  ffi.close();
}
