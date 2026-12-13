import { assert, assertEquals, assertRejects } from '@std/assert';
import { restoreTransactionId } from '#engine/facade/local-view.ts';
import {
  allowLocalRestoreEntries,
  appendLocalRoomEvent,
  ARCHIVE_RESTORE_LOG_SQL,
  archiveInput,
  readRestoreCut,
  recordRestoreResult,
  RESTORE_SEAL_SQL,
  restoredReplayEntries,
  type StoredReplayEntry,
  writeArchivePrefix,
} from '#engine/facade/restore-log.ts';
import type { Pdu } from '#engine/pdu.ts';
import { openStore } from '#engine/store/index.ts';

Deno.test('restore transaction IDs have a log-bound namespace', function restoreTransactionNamespace() {
  assertEquals(
    /^restore-log-one-[0-9a-f-]{36}$/.test(restoreTransactionId('log-one')),
    true,
  );
  assertEquals(
    /^restore-log-two-[0-9a-f-]{36}$/.test(restoreTransactionId('log-two')),
    true,
  );
});

Deno.test('local restore log retains the archive, gates the durable append and preserves the local suffix', async function appendLocalSuffix() {
  const dir = await Deno.makeTempDir({ prefix: 'facade-local-log-' });
  const config = {
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  const oldSchema = {
    version: 79,
    apply: async function applyArchiveOnlyLog(
      db: { exec(sql: string): Promise<void> },
    ) {
      await db.exec(ARCHIVE_RESTORE_LOG_SQL);
    },
  };
  const newSchema = {
    version: 81,
    apply: oldSchema.apply,
    migrations: {
      79: allowLocalRestoreEntries,
      80: (conn: { exec(sql: string): Promise<void> }) =>
        conn.exec(RESTORE_SEAL_SQL),
    },
  };
  const identity = { id: 'log', archiveDigest: 'archive', oldBinding: 'old' };
  const roomId = '!local:test';
  const owner = 'store/rooms/path/data.db';
  const seed = archiveInput(identity.archiveDigest, owner, {
    id: `room:${roomId}:$parent`,
    family: 'room',
    resource: roomId,
    key: ['$parent'],
    bytes: 'archived PDU fixture',
  });
  const result = {
    disposition: 'known',
    receipt: { eventId: '$parent' },
  } as const;
  const pdu: Pdu = {
    type: 'm.room.message',
    room_id: roomId,
    sender: '@alice:test',
    content: { msgtype: 'm.text', body: 'retained bytes' },
    prev_events: ['$parent'],
    auth_events: ['$create', '$parent'],
    depth: 8,
    origin_server_ts: 1,
    hashes: { sha256: 'hash fixture' },
    signatures: { test: { 'ed25519:archive': 'signature fixture' } },
  };
  const room = {
    pdu,
    createId: '$create',
    stay: 2,
    transaction: {
      device: { localpart: 'alice', deviceId: 'DEVICE', generation: 3 },
      id: 'send-one',
      bodyDigest: 'body digest fixture',
    },
  };
  function captureLocalCut(conn: Parameters<typeof readRestoreCut>[0]) {
    return readRestoreCut(conn, 'local-room');
  }
  let store: Awaited<ReturnType<typeof openStore>> | undefined;
  try {
    store = await openStore(config, { schemas: { server: oldSchema } });
    await (await store.server()).tx(async function retainArchive(conn) {
      await writeArchivePrefix(conn, identity, [seed]);
      await recordRestoreResult(conn, seed, result);
    });
    await store.close();
    store = await openStore(config, { schemas: { server: newSchema } });
    let db = await store.server();
    const prefix: StoredReplayEntry[] = [
      { ...seed, provenance: 'archive', result },
    ];
    assertEquals(await restoredReplayEntries(db), prefix);
    const base = await db.tx(captureLocalCut, { readOnly: true });
    assertEquals(base, { through: 1, entries: [] });

    await assertRejects(
      () =>
        db.tx(async function rejectAppend(conn) {
          await appendLocalRoomEvent(
            conn,
            identity,
            owner,
            roomId,
            '$next',
            room,
            function invalidPermit() {
              throw new Error('signing permit expired');
            },
          );
          assertEquals((await restoredReplayEntries(conn)).length, 2);
        }),
      Error,
      'signing permit expired',
    );
    assertEquals(await restoredReplayEntries(db), prefix);
    assertEquals(await db.tx(captureLocalCut, { readOnly: true }), base);

    await db.tx(async function acceptAppend(conn) {
      await appendLocalRoomEvent(
        conn,
        identity,
        owner,
        roomId,
        '$next',
        room,
        function validPermit() {},
      );
    });
    await store.close();
    store = await openStore(config, { schemas: { server: newSchema } });
    db = await store.server();
    const entries = await restoredReplayEntries(db);
    assertEquals(entries.slice(0, 1), prefix);
    const local = entries[1];
    assertEquals(entries.length, 2);
    assertEquals(local.provenance, 'local');
    assert(local.provenance === 'local' && local.family === 'room');
    assertEquals(local.room, { ...room, logId: identity.id });
    assertEquals(local.locator.key, ['$next']);
    assertEquals(local.dependencies, [`room:${roomId}:$create`, seed.id]);
    const first = await db.tx(function captureFirstLocalCut(conn) {
      return readRestoreCut(conn, 'local-room', base.through);
    }, { readOnly: true });
    assertEquals(first, {
      through: 2,
      entries: [{ ordinal: 2, entry: local }],
    });
    await db.tx(async function acceptSuccessor(conn) {
      await appendLocalRoomEvent(conn, identity, owner, roomId, '$last', {
        ...room,
        pdu: { ...pdu, prev_events: ['$next'] },
      }, function validSuccessorPermit() {});
    });
    await db.tx(async function foldSuccessor(conn) {
      const all = await captureLocalCut(conn);
      assertEquals(all.entries.map(({ entry }) => entry.locator.key), [
        ['$next'],
        ['$last'],
      ]);
      assertEquals(all.entries[0], first.entries[0]);
      assertEquals(await readRestoreCut(conn, 'local-room', first.through), {
        through: 3,
        entries: all.entries.slice(1),
      });
      await assertRejects(
        () => readRestoreCut(conn, 'local-room', 4),
        Error,
        'invalid local recovery cursor',
      );
    }, { readOnly: true });
  } finally {
    await store?.close();
    await Deno.remove(dir, { recursive: true });
  }
});
