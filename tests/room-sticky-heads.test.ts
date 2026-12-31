import { assertEquals, assertRejects } from '@std/assert';
import type { Pdu } from '#engine/pdu.ts';
import {
  capturedRoom,
  openRoom,
  roomSchema,
  type RoomTx,
} from '#engine/room/index.ts';
import { roomStickyHeads } from '#engine/room/sticky.ts';
import { StoreError } from '#engine/store/ffi.ts';
import { openStore } from '#engine/store/index.ts';

Deno.test('sticky heads: delayed readers, owner isolation and retirement', () => {
  const owner = {};
  const room = '!one:test';
  const transaction = roomStickyHeads.transaction(owner, room);
  const reader = transaction();
  reader.observe(0, 'list');
  const writer = transaction();
  writer.observe(2, 'insert');
  writer.commit();
  reader.commit();
  assertEquals(roomStickyHeads.mayHaveAfter(owner, room, 1), true);
  assertEquals(roomStickyHeads.mayHaveAfter(owner, room, 2), false);
  assertEquals(roomStickyHeads.mayHaveAfter({}, room, 2), true);
  assertEquals(roomStickyHeads.mayHaveAfter(owner, '!two:test', 2), true);

  const escaped = transaction();
  escaped.observe(2, 'list');
  roomStickyHeads.forgetOwner(owner);
  escaped.commit();
  assertEquals(roomStickyHeads.mayHaveAfter(owner, room, 2), true);
  const replacement = roomStickyHeads.transaction(owner, room)();
  replacement.observe(0, 'list');
  replacement.commit();
  const retry = transaction();
  retry.observe(3, 'list');
  retry.commit();
  assertEquals(roomStickyHeads.mayHaveAfter(owner, room, 0), false);
});

Deno.test('sticky heads: retiring another room during a write forces a fresh probe', () => {
  const owner = {};
  const room = '!still-live:test';
  const writer = roomStickyHeads.transaction(owner, room)();
  writer.observe(1, 'insert');
  roomStickyHeads.forgetOwner(owner);
  const transaction = roomStickyHeads.transaction(owner, room);
  const reader = transaction();
  reader.observe(0, 'list');
  const delayed = transaction();
  delayed.observe(0, 'list');
  reader.commit();
  assertEquals(roomStickyHeads.mayHaveAfter(owner, room, 0), false);
  writer.commit();
  delayed.commit();
  assertEquals(roomStickyHeads.mayHaveAfter(owner, room, 0), true);
  assertEquals(roomStickyHeads.mayHaveAfter(owner, room, 1), true);
});

async function insertSticky(tx: RoomTx, id: string) {
  const pdu: Pdu = {
    type: 'm.room.message',
    sender: '@a:test',
    content: { body: id },
    origin_server_ts: 1,
    depth: 1,
    auth_events: [],
    prev_events: [],
    hashes: { sha256: '' },
    signatures: {},
    msc4354_sticky: { duration_ms: 1000 },
  };
  await tx.events.insert(id, pdu);
  await tx.sticky.record(pdu, id, 1, 1);
}

Deno.test('sticky heads: only successful live attempts publish the durable head', async () => {
  const dir = await Deno.makeTempDir();
  const store = await openStore({
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 2,
    idleseconds: 300,
  }, { schemas: { room: roomSchema } });
  try {
    const room = await openRoom(store, '!sticky:test', { create: true });
    const mayHave = (seq: number) =>
      roomStickyHeads.mayHaveAfter(store, room.id, seq);
    const db = await store.room(room.id);
    const captured = capturedRoom(store, room.id, {
      readOnly: (fn) => db.tx(fn, { readOnly: true }),
      query: (sql, values) => db.query(sql, values),
    });
    await captured.tx((tx) => tx.sticky.list({ now: 1 }));
    assertEquals(mayHave(0), true);
    await assertRejects(
      () =>
        room.tx(async (tx) => {
          await tx.sticky.list({ now: 1 });
          throw new Error('abort');
        }),
      Error,
      'abort',
    );
    assertEquals(mayHave(0), true);
    await room.tx((tx) => tx.sticky.list({ now: 1, afterSeq: 99 }));
    assertEquals(mayHave(0), false);

    let attempts = 0;
    await room.tx(async (tx) => {
      if (++attempts === 1) {
        await insertSticky(tx, '$rolledBack');
        throw new StoreError(517, 'snapshot conflict', 'BusySnapshot');
      }
    });
    assertEquals(attempts, 2);
    assertEquals(mayHave(0), false);
    await room.tx(async (tx) => {
      await insertSticky(tx, '$first');
      await insertSticky(tx, '$second');
      assertEquals(mayHave(0), false);
    });
    assertEquals(mayHave(1), true);
    assertEquals(mayHave(2), false);

    roomStickyHeads.forgetOwner(store);
    const page = await room.tx((tx) => tx.sticky.list({ now: 1, limit: 1 }));
    assertEquals(page.map((row) => row.seq), [1]);
    assertEquals(mayHave(1), true);
    assertEquals(mayHave(2), false);
    await room.tx((tx) => tx.sticky.remove('$second'));
    roomStickyHeads.forgetOwner(store);
    await room.tx((tx) => tx.sticky.list({ now: 2000 }));
    assertEquals(mayHave(1), true);
    assertEquals(mayHave(2), false);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
