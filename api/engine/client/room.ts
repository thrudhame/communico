// Client room lookup and state reads. Room truth stays behind RoomTx;
// server membership is the read-position authority (including forgotten).
import { theApp } from '#engine/app.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { Pdu } from '#engine/pdu.ts';
import { roomVersionOf } from '#engine/room/build.ts';
import { openRoom, parseCursor, type Room } from '#engine/room/index.ts';
import { membershipOf } from '#engine/server/read.ts';
import { localPaginationToken, parseLocalStreamToken } from './positions.ts';
import { admitState } from './state-admission.ts';

export type RoomAccess = 'read' | 'admission';

export async function lookupRoom(roomId: string): Promise<Room | null> {
  return await lookup(roomId, 'read');
}

export async function lookupRoomForAdmission(
  roomId: string,
): Promise<Room | null> {
  return await lookup(roomId, 'admission');
}

async function lookup(
  roomId: string,
  access: RoomAccess,
): Promise<Room | null> {
  try {
    const replica = theApp().replica;
    if (access === 'read') {
      await replica?.requireReadScope('room:' + roomId, true);
    } else await replica?.requireScope('room:' + roomId, true);
    return await openRoom(theApp().store, roomId);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    throw e;
  }
}

export async function requireRoom(roomId: string): Promise<Room> {
  return requireFound(await lookupRoom(roomId), roomId);
}

export async function requireRoomForAdmission(roomId: string): Promise<Room> {
  return requireFound(await lookupRoomForAdmission(roomId), roomId);
}

function requireFound(room: Room | null, roomId: string): Room {
  if (room === null) {
    throw new MatrixError(404, 'M_NOT_FOUND', 'room not found: ' + roomId);
  }
  return room;
}

export async function versionOf(room: Room): Promise<string> {
  return await room.tx(async (tx) => {
    const stay = await tx.segments.latestStay();
    if (stay === null) throw new Error('E_NO_STAY: ' + room.id);
    return await roomVersionOf(tx, stay.id);
  });
}

export async function readPositionFor(
  userId: string,
  roomId: string,
  view?: {
    room: import('#engine/room/index.ts').RoomRead;
    server: Parameters<typeof membershipOf>[0];
  },
) {
  const server = view?.server ?? theApp().server;
  const m = await membershipOf(server, roomId, userId);
  if (m === null || m.membership === 'knock') {
    throw new MatrixError(403, 'M_FORBIDDEN', 'not a member of ' + roomId);
  }
  if (m.forgotten) {
    throw new MatrixError(403, 'M_FORBIDDEN', 'room forgotten: ' + roomId);
  }
  return m.membership === 'join'
    ? null
    : (await admitState(view?.room ?? await requireRoom(roomId), {
      userId,
      ceiling: m.seq,
    }, server))
      .seq;
}

export type StateRow = {
  type: string;
  stateKey: string;
  eventId: string;
  content: Record<string, unknown>;
};

/** Translate either sync bookmark form to its live publication cut. Unknown
 * tokens are errors, never an omitted cut that leaks newer room membership. */
export async function stateAtToken(
  roomId: string,
  raw: string | null,
  leaveAt: number | null,
): Promise<StateRow[]> {
  return await stateAtSeq(roomId, await stateSeqAtToken(roomId, raw, leaveAt));
}

export async function stateSeqAtToken(
  roomId: string,
  raw: string | null,
  leaveAt: number | null,
): Promise<number | null> {
  let seq = leaveAt;
  if (raw !== null) {
    const stream = await parseLocalStreamToken(theApp().server, raw);
    let requested = stream?.eSeq;
    if (requested === undefined) {
      const cursor = parseCursor(
        await localPaginationToken(theApp().server, raw),
      );
      if (cursor === null) {
        throw new MatrixError(400, 'M_INVALID_PARAM', 'unknown state token');
      }
      const room = await requireRoom(roomId);
      const position = await room.tx((tx) =>
        tx.segments.positionsPage(cursor.segment, cursor.offset, 'f', 1)
      );
      const event = position[0]?.offset === cursor.offset
        ? position[0].event
        : null;
      const rows = event === null ? [] : await theApp().server.query(
        'SELECT seq FROM feed WHERE room=? AND event=? LIMIT 1',
        [roomId, event],
      );
      if (rows.length === 0) {
        throw new MatrixError(
          400,
          'M_INVALID_PARAM',
          'unknown sync state token',
        );
      }
      requested = Number(rows[0].seq) - 1;
    }
    seq = leaveAt === null ? requested : Math.min(requested, leaveAt);
  }
  return seq;
}

export async function stateAtSeq(
  roomId: string,
  seq: number | null,
  keys?: readonly (readonly [type: string, stateKey: string])[],
  access: RoomAccess = 'read',
): Promise<StateRow[]> {
  const room = access === 'read'
    ? await requireRoom(roomId)
    : await requireRoomForAdmission(roomId);
  const feed = seq === null ? [] : await theApp().server.query(
    'SELECT stay, pos FROM feed WHERE room = ? AND seq <= ? ORDER BY seq DESC LIMIT 1',
    [roomId, seq],
  );
  return await room.tx(async (tx) => {
    const stay = seq === null ? await tx.segments.latestStay() : null;
    const group = seq === null
      ? stay === null ? null : await tx.state.current(stay.id)
      : feed.length === 0
      ? null
      : await tx.state.publishedAt(Number(feed[0].stay), Number(feed[0].pos));
    if (group === null) return [];
    const rows: StateRow[] = [];
    const entries = keys === undefined
      ? await tx.state.groupEntries(group)
      : [];
    for (const [type, state_key] of keys ?? []) {
      entries.push({
        type,
        state_key,
        event: await tx.state.groupKey(group, type, state_key),
      });
    }
    for (const entry of entries) {
      if (entry.event === null) continue;
      const row = await tx.events.get(entry.event);
      if (row === null) continue;
      rows.push({
        type: entry.type,
        stateKey: entry.state_key,
        eventId: entry.event,
        content: (JSON.parse(row.pdu) as Pdu).content ?? {},
      });
    }
    return rows;
  });
}
