// Client publication cuts are not event-DAG after-state. Translate the
// server feed cut to (stay, room change pos), then use R6 publications.
import { theApp } from '#engine/app.ts';
import { openRoom, type Room, type RoomRead } from '#engine/room/index.ts';
import type { Pdu } from '#engine/pdu.ts';
import { publicationRead } from '#engine/server/read.ts';

export type StateRow = {
  type: string;
  stateKey: string;
  eventId: string;
  content: Record<string, unknown>;
  sender: string;
  originTs: number;
};

export async function stateAtSeq(
  room: RoomRead,
  seq: number,
  stay?: number,
  keys?: readonly (readonly [string, string])[],
  feed = publicationRead(theApp().server),
): Promise<StateRow[]> {
  const row = await feed.atSeq(room.id, seq);
  return await room.tx(async (tx) => {
    const selected = stay ?? row?.stay ?? null;
    if (selected === null) return [];
    const pos = row?.stay === selected ? row.pos : 0;
    const group = await tx.state.publishedAt(selected, pos);
    if (group === null) return [];
    const map = keys === undefined || keys.some((k) => k.includes('*'))
      ? await tx.state.groupMap(group)
      : new Map<string, string>();
    if (keys !== undefined && !keys.some((k) => k.includes('*'))) {
      for (const [type, key] of keys) {
        const id = await tx.state.groupKey(group, type, key);
        if (id !== null) map.set(type + '\0' + key, id);
      }
    }
    const out: StateRow[] = [];
    for (const [key, eventId] of map) {
      const sep = key.indexOf('\0');
      const type = key.slice(0, sep), stateKey = key.slice(sep + 1);
      if (
        keys !== undefined &&
        !keys.some(([t, k]) =>
          (t === '*' || t === type) && (k === '*' || k === stateKey)
        )
      ) continue;
      const row = await tx.events.get(eventId);
      if (row === null) continue;
      const pdu = JSON.parse(row.pdu) as Pdu;
      out.push({
        type,
        stateKey,
        eventId,
        content: pdu.content,
        sender: pdu.sender,
        originTs: pdu.origin_server_ts,
      });
    }
    return out;
  });
}

export async function heldRoom(
  roomId: string,
  store = theApp().store,
): Promise<Room | null> {
  try {
    return await openRoom(store, roomId);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    throw e;
  }
}
