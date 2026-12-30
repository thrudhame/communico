// Extension selection composes captured owner data, not room timeline deltas.
import type { RoomExtension, StickyEventsExtension } from './types.ts';
import type { AccountDataRow } from '#engine/tenant/accountdata.ts';
import { receiptContent, type ReceiptRow } from '#engine/server/ephemeral.ts';
import type { TypingSnapshot } from '#engine/typing.ts';
import type { Database } from '#engine/store/db.ts';
import type { TenantRead } from '#engine/tenant/index.ts';
import type { DeviceIdentity } from '#engine/tenant/devices.ts';
import { deviceListsBetween } from '#engine/server/e2ee.ts';
import type { RoomRead } from '#engine/room/index.ts';
import type { PublicationRead } from '#engine/server/read.ts';
import type { Viewer } from '#engine/client/render.ts';
import { hasParticipationReset } from '#engine/client/state-delivery.ts';
import { stickyEventsForRoom } from '#engine/client/sticky.ts';

export type E2eeExtensionState = { deviceCut: number; poolSeq: number };

/** The coordinator supplies this connection's last enabled device cut, or its
 * creation baseline when enabling later. Disabled calls read nothing and cannot
 * advance either cut. Initial no-pos requests intentionally have empty deltas. */
export async function e2eeExtension(input: {
  enabled: boolean;
  server: Pick<Database, 'tx'>;
  tenant: TenantRead;
  device: DeviceIdentity;
  keyPools?: 'owned' | 'peer' | 'archive';
  since: number | null;
  through: number;
  previousPoolSeq?: number;
}) {
  if (!input.enabled) return null;
  const { server, tenant, device, since, through } = input;
  // Archive mode has no live pools. Inbox ownership and allocated pools are
  // independent on a live peer.
  const pools = input.keyPools === 'archive'
    ? { counts: {}, unused: [], seq: 0 }
    : await tenant.tx((tx) =>
      tx.e2ee.syncStatus(device, input.keyPools !== 'peer')
    );
  const lists = since === null
    ? { changed: [], left: [] }
    : await deviceListsBetween(
      server,
      `@${device.localpart}:${tenant.serverName}`,
      since,
      through,
      'sync',
    );
  return {
    response: {
      device_lists: lists,
      device_one_time_keys_count: pools.counts,
      device_unused_fallback_key_types: pools.unused,
    },
    state: {
      deviceCut: through,
      poolSeq: pools.seq,
    } satisfies E2eeExtensionState,
    relevant: lists.changed.length > 0 || lists.left.length > 0 ||
      (input.previousPoolSeq !== undefined &&
        input.previousPoolSeq !== pools.seq),
  };
}

export type ExtensionScope = {
  lists: ReadonlyMap<string, ReadonlySet<string>>;
  subscriptions: ReadonlySet<string>;
};

/** Inputs contain only admitted list windows and subscriptions. Extension room
 * IDs cannot request arbitrary rooms or turn a list window into a subscription. */
export function extensionRooms(
  request: RoomExtension | undefined,
  scope: ExtensionScope,
): Set<string> {
  const selected = new Set<string>();
  if (!request?.enabled) return selected;
  for (const name of request.lists) {
    if (name === '*') {
      for (const rooms of scope.lists.values()) {
        for (const room of rooms) selected.add(room);
      }
      break;
    }
    for (const room of scope.lists.get(name) ?? []) selected.add(room);
  }
  for (const room of request.rooms) {
    if (room === '*') {
      for (const id of scope.subscriptions) selected.add(id);
      break;
    }
    if (scope.subscriptions.has(room)) selected.add(room);
  }
  return selected;
}

export type RoomExtensionCuts = Record<string, number>;

/** The owner captures bodies and maximum together. Only rooms actually selected
 * by this extension advance; out-of-window rooms retain their earlier cut. */
export function accountDataExtension(
  snapshot: {
    seq: number;
    global: AccountDataRow[];
    rooms: Map<string, AccountDataRow[]>;
  },
  selected: ReadonlySet<string>,
  previous: RoomExtensionCuts,
) {
  const cuts = { ...previous };
  const rooms: Record<string, AccountDataRow[]> = {};
  for (const room of selected) {
    if (!snapshot.rooms.has(room)) continue;
    cuts[room] = snapshot.seq;
    const events = snapshot.rooms.get(room);
    if (events?.length) rooms[room] = events;
  }
  return {
    response: { global: snapshot.global, rooms },
    cuts,
    relevant: snapshot.global.length > 0 || Object.keys(rooms).length > 0,
  };
}

type Timeline = {
  initial?: boolean;
  unstable_expanded_timeline?: boolean;
  timeline?: { event_id?: unknown }[];
};

function initialReceipts(
  timeline: Timeline | undefined,
  previous: number | undefined,
) {
  return previous === undefined || timeline?.initial === true ||
    timeline?.unstable_expanded_timeline === true;
}

export function receiptCaptureSince(
  timeline: Timeline | undefined,
  previous: number | undefined,
): number {
  return initialReceipts(timeline, previous) ? 0 : previous!;
}

export function receiptsExtension(
  viewer: string,
  selected: ReadonlySet<string>,
  snapshot: ReadonlyMap<string, ReceiptRow[]>,
  through: number,
  previous: RoomExtensionCuts,
  timelines: Readonly<Record<string, Timeline>>,
) {
  const cuts = { ...previous };
  const rooms: Record<
    string,
    { type: 'm.receipt'; content: ReturnType<typeof receiptContent> }
  > = {};
  for (const room of selected) {
    const timeline = timelines[room];
    const initial = initialReceipts(timeline, previous[room]);
    const eventIds = new Set(timeline?.timeline?.map((e) => e.event_id) ?? []);
    const rows = (snapshot.get(room) ?? []).filter((row) =>
      row.seq <= through &&
      (row.receiptType === 'm.read' || row.userId === viewer) &&
      (initial
        ? row.userId === viewer || row.eventIds.some((id) => eventIds.has(id))
        : row.seq > previous[room])
    );
    if (rows.length) {
      rooms[room] = { type: 'm.receipt', content: receiptContent(rows) };
    }
    cuts[room] = through;
  }
  return { response: { rooms }, cuts, relevant: Object.keys(rooms).length > 0 };
}

export type TypingCuts = { epoch: string; rooms: RoomExtensionCuts };

export function typingExtension(
  selected: ReadonlySet<string>,
  snapshot: TypingSnapshot,
  previous: TypingCuts | undefined,
) {
  const sameProcess = previous?.epoch === snapshot.epoch;
  const cuts: TypingCuts = {
    epoch: snapshot.epoch,
    rooms: sameProcess ? { ...previous.rooms } : {},
  };
  const rooms: Record<
    string,
    { type: 'm.typing'; content: { user_ids: string[] } }
  > = {};
  for (const room of selected) {
    const value = snapshot.rooms.get(room);
    if (value === undefined) continue;
    const since = sameProcess ? previous.rooms[room] : undefined;
    // Initial empty values are useful snapshots; subsequent empty stops must
    // also reach clients. A process restart invalidates durable ephemeral cuts.
    if (since === undefined || value.changed > since) {
      rooms[room] = { type: 'm.typing', content: { user_ids: value.userIds } };
    }
    cuts.rooms[room] = snapshot.seq;
  }
  return { response: { rooms }, cuts, relevant: Object.keys(rooms).length > 0 };
}

export type StickyEventsState = {
  batch: number;
  rooms: Record<string, number>;
  roomCuts?: Record<string, number>;
  startAfter?: string;
};

export async function stickyEventsExtension(input: {
  request: StickyEventsExtension;
  previous?: StickyEventsState;
  selected: ReadonlySet<string>;
  timelines: Readonly<Record<string, Timeline>>;
  viewer: Viewer;
  now: number;
  eventCut?: number;
  feed?: PublicationRead;
  room(id: string): Promise<RoomRead | null>;
}) {
  const rooms: Record<string, { events: Record<string, unknown>[] }> = {};
  const matchesPrevious = input.previous !== undefined &&
    input.request.since !== null &&
    input.request.since === input.previous.batch;
  const cuts: Record<string, number> = matchesPrevious
    ? { ...input.previous!.rooms }
    : {};
  const roomCuts: Record<string, number> = matchesPrevious
    ? { ...input.previous!.roomCuts }
    : {};
  const sorted = [...input.selected].sort();
  const pivot = matchesPrevious ? input.previous!.startAfter : undefined;
  const ordered = pivot === undefined ? sorted : [
    ...sorted.filter((id) => id > pivot),
    ...sorted.filter((id) => id <= pivot),
  ];
  let remaining = input.request.limit;
  let relevant = false;
  let exhaustedAt: string | undefined;
  for (const id of ordered) {
    if (remaining <= 0) break;
    const room = await input.room(id);
    if (room === null) continue;
    const prevCut = roomCuts[id];
    const participationReset = matchesPrevious && cuts[id] !== undefined &&
      prevCut !== undefined && input.feed !== undefined &&
      input.eventCut !== undefined &&
      await hasParticipationReset(
        room,
        input.viewer.userId,
        prevCut,
        input.eventCut,
        input.feed,
      );
    const afterSeq = matchesPrevious && !participationReset
      ? (cuts[id] ?? 0)
      : 0;
    const result = await stickyEventsForRoom(room, input.viewer, {
      now: input.now,
      afterSeq,
      limit: remaining,
      timeline: input.timelines[id]?.timeline,
    });
    cuts[id] = result.nextSeq;
    if (input.eventCut !== undefined) roomCuts[id] = input.eventCut;
    remaining -= result.consumed;
    relevant ||= result.consumed > 0;
    if (result.events.length > 0) rooms[id] = { events: result.events };
    if (remaining <= 0) exhaustedAt = id;
  }
  const baseBatch = matchesPrevious
    ? input.previous!.batch
    : (input.request.since ?? 0);
  const nextBatch = relevant ? baseBatch + 1 : baseBatch;
  const state: StickyEventsState = {
    batch: nextBatch,
    rooms: cuts,
    ...(Object.keys(roomCuts).length === 0 ? {} : { roomCuts }),
    ...(exhaustedAt === undefined ? {} : { startAfter: exhaustedAt }),
  };
  return {
    response: { rooms, next_batch: 'sticky_' + nextBatch },
    state,
    relevant,
  };
}
