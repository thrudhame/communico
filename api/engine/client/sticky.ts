// Shared MSC4354 delivery for Sync v3 and Simplified Sliding Sync. Selection
// consumes the room-local sticky stream before timeline deduplication, matching
// the extension's pagination contract without applying timeline filters.
import type { RoomRead } from '#engine/room/index.ts';
import {
  STICKY_MAX_SYNC_EVENTS,
  STICKY_TTL_UNSIGNED_FIELD,
} from '#engine/room/sticky.ts';
import { renderEvents, type Viewer } from './render.ts';

export async function stickyEventsForRoom(
  room: RoomRead,
  viewer: Viewer,
  input: {
    now: number;
    afterSeq?: number;
    limit?: number;
    timeline?: readonly Record<string, unknown>[];
    eventFormat?: 'client' | 'federation';
  },
) {
  const rows = await room.tx((tx) =>
    tx.sticky.list({
      now: input.now,
      afterSeq: input.afterSeq,
      limit: input.limit ?? STICKY_MAX_SYNC_EVENTS,
    })
  );
  const nextSeq = rows.at(-1)?.seq ?? input.afterSeq ?? 0;
  const timelineIds = new Set(
    (input.timeline ?? []).map((event) => String(event.event_id)),
  );
  const selected = rows.filter((row) => !timelineIds.has(row.eventId));
  if (selected.length === 0) {
    return { events: [], nextSeq, consumed: rows.length };
  }
  const rendered = await renderEvents(
    room,
    selected.map((row) => row.eventId),
    viewer,
    {
      omitRoomId: true,
      eventFormat: input.eventFormat,
      bypassHistory: true,
    },
  );
  return {
    events: selected.flatMap((row) => {
      const event = rendered.get(row.eventId);
      if (event === undefined) return [];
      const unsigned = event.unsigned as Record<string, unknown> | undefined;
      const ttl = unsigned?.[STICKY_TTL_UNSIGNED_FIELD];
      return typeof ttl === 'number' && ttl > 0 ? [event] : [];
    }),
    nextSeq,
    consumed: rows.length,
  };
}

export async function hasStickyEventsForRoom(
  room: RoomRead,
  input: { now: number; afterSeq?: number },
): Promise<boolean> {
  const rows = await room.tx((tx) => tx.sticky.list({ ...input, limit: 1 }));
  return rows.length > 0;
}
