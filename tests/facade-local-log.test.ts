import { assert, assertEquals, assertRejects } from '@std/assert';
import { formatPosition, formatStreamToken } from '#engine/client/tokens.ts';
import {
  localRoomStateReads,
  queryArchivedKeys,
  restoreTransactionId,
} from '#engine/facade/local-view.ts';
import { config } from '#engine/config.ts';
import { stickyEventsForRoom } from '#engine/client/sticky.ts';
import { MatrixError } from '#engine/matrix-error.ts';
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
import { buildInTx, roomCreateId } from '#engine/room/build.ts';
import { createRoom } from '#engine/room/create.ts';
import { formatCursor, openRoom, roomSchema } from '#engine/room/index.ts';
import { foldLocalRoom } from '#engine/room/local-cut.ts';
import { invite, join } from '#engine/room/membership.ts';
import {
  STICKY_EVENT_FIELD,
  STICKY_TTL_UNSIGNED_FIELD,
} from '#engine/room/sticky.ts';
import { project } from '#engine/server/project.ts';
import { publicationRead } from '#engine/server/read.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { eventStreamMax } from '#engine/server/stream.ts';
import { openStore } from '#engine/store/index.ts';
import { openTenant } from '#engine/tenant/index.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';

Deno.test('archived key query validates input before opening an archive read', async function validateArchivedKeyQuery() {
  const limits = { ...config().e2ee, maxkeys: 1, maxrequestbytes: 128 };
  const reader = {
    serverName: 'local.test',
    tx() {
      throw new Error('invalid query reached the archive');
    },
    readOnly() {
      throw new Error('invalid query reached the archive');
    },
  };
  const user = '@alice:local.test';
  for (
    const [body, status, errcode] of [
      [{ device_keys: { [user]: 'D' } }, 400, 'M_BAD_JSON'],
      [{ device_keys: {}, timeout: null }, 400, 'M_BAD_JSON'],
      [{ device_keys: { [user]: ['A', 'B'] } }, 413, 'M_TOO_LARGE'],
      [{ device_keys: { [user]: ['D'.repeat(128)] } }, 413, 'M_TOO_LARGE'],
    ] as const
  ) {
    const error = await assertRejects(
      () => queryArchivedKeys(reader, reader, user, body, limits),
      MatrixError,
    );
    assertEquals([error.status, error.errcode], [status, errcode]);
  }
});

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

Deno.test('local restore state readers share the captured cut and ordinary visibility', async function localStateReaders() {
  const dir = await Deno.makeTempDir({ prefix: 'facade-local-state-' });
  const store = await openStore({
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  }, {
    schemas: { room: roomSchema, server: serverSchema, tenant: tenantSchema },
  });
  try {
    const self = 'local-state.test';
    const alice = '@alice:' + self;
    const bob = '@bob:' + self;
    const carol = '@carol:' + self;
    const tenant = await openTenant(store, self, { create: true });
    const signer = tenant.signer();
    const { roomId } = await createRoom(store, {
      creator: alice,
      preset: 'private_chat',
      name: 'Archived room',
    }, signer);
    const room = await openRoom(store, roomId);
    await invite(room, alice, bob, signer);
    const joined = await join(room, bob, signer, {
      displayname: 'Archived Bob',
    });
    await project(store, roomId);
    const server = await store.server();
    const archived = {
      head: await eventStreamMax(server),
      domain: crypto.randomUUID(),
    };
    const event = await room.tx(async function buildOverlayMessage(tx) {
      const stay = (await tx.segments.openStay())!.id;
      const createId = (await roomCreateId(tx, stay))!;
      const pdu = await buildInTx(tx, roomId, {
        type: 'm.room.message',
        sender: bob,
        content: { msgtype: 'm.text', body: 'Committed during restore' },
      }, signer);
      return { id: pdu.event_id!, pdu, createId, stay, ordinal: 2 };
    });
    const overlay = await foldLocalRoom(room, [event]);
    const head = archived.head + event.ordinal;
    const [publication] = overlay.publications;
    const local = { ...publication, room: roomId, seq: head };
    const feed = publicationRead(server);
    const joinPoint = await feed.byEvent(roomId, joined.eventId);
    assert(joinPoint);
    let selectedSeq: number | undefined;
    const domain = crypto.randomUUID();
    const readers = localRoomStateReads(function capturedRoom() {
      return Promise.resolve({
        room: overlay.room,
        tenant,
        server,
        head,
        domain,
        feed: {
          ...feed,
          atSeq(id, seq) {
            selectedSeq = seq;
            return id === roomId && seq >= head
              ? Promise.resolve(local)
              : feed.atSeq(id, seq);
          },
          byEvent(id, eventId) {
            return id === roomId && eventId === event.id
              ? Promise.resolve(local)
              : feed.byEvent(id, eventId);
          },
        },
      });
    }, archived);
    const since = function since(at: number, id: string) {
      return formatStreamToken(
        at,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        undefined,
        undefined,
        id,
      );
    };
    const bobProfile = async function bobProfile(at: string) {
      const { chunk } = await readers.readMembers(
        roomId,
        alice,
        new URLSearchParams({
          at,
          membership: 'join',
          not_membership: 'leave',
        }),
      );
      return chunk.find(({ state_key }) => state_key === bob)?.content;
    };
    assertEquals(
      await bobProfile(since(joinPoint.seq - 1, archived.domain)),
      undefined,
    );
    assertEquals(selectedSeq, joinPoint.seq - 1);
    const expectedProfile = { membership: 'join', displayname: 'Archived Bob' };
    assertEquals(
      await bobProfile(since(archived.head, archived.domain)),
      expectedProfile,
    );
    assertEquals(selectedSeq, archived.head);
    assertEquals(await bobProfile(since(head - 1, domain)), expectedProfile);
    assertEquals(selectedSeq, head - 1);
    const cursor = await overlay.room.tx((tx) =>
      tx.segments.positionOf(event.id)
    );
    assert(cursor);
    assertEquals(
      await bobProfile(formatPosition(domain, formatCursor(cursor))),
      expectedProfile,
    );
    assertEquals(selectedSeq, head - 1);
    for (
      const at of [
        since(head, domain),
        since(0, crypto.randomUUID()),
        since(head, archived.domain),
      ]
    ) {
      assertEquals(await bobProfile(at), expectedProfile);
      assertEquals(selectedSeq, head);
    }
    await assertRejects(
      () => bobProfile(since(head + 1, domain)),
      Error,
      'unknown local state token',
    );
    assertEquals((await readers.readJoinedMembers(roomId, alice)).joined[bob], {
      display_name: 'Archived Bob',
      avatar_url: null,
    });
    const state = await readers.readRoomState(roomId, alice);
    assertEquals(
      state.find(({ state_key }) => state_key === bob)?.event_id,
      joined.eventId,
    );
    assertEquals(state.find(({ type }) => type === 'm.room.name')?.content, {
      name: 'Archived room',
    });
    for (
      const read of [
        () => readers.readMembers(roomId, carol, new URLSearchParams()),
        () => readers.readJoinedMembers(roomId, carol),
        () => readers.readRoomState(roomId, carol),
      ]
    ) await assertRejects(read, Error, 'not a member of');
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('local fold selects a sticky event outside a zero-length timeline', async function localStickyOutsideTimeline() {
  const dir = await Deno.makeTempDir({ prefix: 'facade-local-sticky-' });
  const store = await openStore({
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  }, {
    schemas: { room: roomSchema, server: serverSchema, tenant: tenantSchema },
  });
  try {
    const self = 'local-sticky.test';
    const alice = '@alice:' + self;
    const tenant = await openTenant(store, self, { create: true });
    const { roomId } = await createRoom(store, {
      creator: alice,
      preset: 'private_chat',
    }, tenant.signer());
    const room = await openRoom(store, roomId);
    const durationMs = 300_000;
    const event = await room.tx(async function buildOverlaySticky(tx) {
      const stay = (await tx.segments.openStay())!.id;
      const createId = (await roomCreateId(tx, stay))!;
      const pdu = await buildInTx(tx, roomId, {
        type: 'm.room.message',
        sender: alice,
        content: { msgtype: 'm.text', body: 'local sticky' },
        msc4354_sticky: { duration_ms: durationMs },
      }, tenant.signer());
      return { id: pdu.event_id!, pdu, createId, stay, ordinal: 1 };
    });
    const overlay = await foldLocalRoom(room, [event]);
    const result = await stickyEventsForRoom(overlay.room, {
      userId: alice,
      deviceId: null,
      tenant,
    }, {
      now: Date.now(),
      timeline: [],
    });

    assertEquals(result.consumed, 1);
    assertEquals(result.events.length, 1);
    assertEquals(result.events[0].event_id, event.id);
    assertEquals(result.events[0][STICKY_EVENT_FIELD], {
      duration_ms: durationMs,
    });
    const unsigned = result.events[0].unsigned as Record<string, unknown>;
    const ttl = unsigned[STICKY_TTL_UNSIGNED_FIELD];
    assert(typeof ttl === 'number' && ttl > 0 && ttl <= durationMs);
    assert(result.nextSeq > 0);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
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
