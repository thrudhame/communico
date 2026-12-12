import { theApp } from '#engine/app.ts';
import { config, serverName } from '#engine/config.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { productionFetcher } from '#engine/federation/fetcher.ts';
import { productionKeyResolver } from '#engine/federation/keyresolver.ts';
import { backfill, bridgeForwardAnchor } from '#engine/room/history.ts';
import {
  type EventRow,
  formatCursor,
  parseCursor,
  type Room,
  type RoomRead,
  type WalkCursor,
  type WalkStep,
} from '#engine/room/index.ts';
import {
  membershipOf,
  type PublicationRead,
  publicationRead,
} from '#engine/server/read.ts';
import {
  eventMatchesRoomEventFilter,
  type RoomEventFilter,
  roomEventFilterOf,
} from '#engine/tenant/filters.ts';
import { serversInRoom } from './membership.ts';
import { renderEvent, renderEvents } from './render.ts';
import { readPositionFor, requireRoom, type StateRow } from './room.ts';
import { admittedClientEvents } from './state.ts';
import { admitState } from './state-admission.ts';
import { canSeeEvent } from './visibility.ts';
import { integerParameter } from '#engine/operation.ts';
import type { TenantRead } from '#engine/tenant/index.ts';

import {
  bindPaginationToken,
  localPaginationToken,
  paginationPayload,
  parseLocalStreamToken,
} from './positions.ts';
import { formatPosition, parseStreamToken } from './tokens.ts';
export { parseStreamToken } from './tokens.ts';

export async function cursorForToken(
  room: RoomRead,
  token: string,
  dir: 'b' | 'f',
  cut?: HistoryRoomCut,
): Promise<WalkCursor | null> {
  if (cut !== undefined) {
    const payload = paginationPayload(cut.domain, false, token);
    const cursor = parseCursor(payload);
    if (cursor !== null) return cursor;
    const stream = parseStreamToken(token);
    if (stream !== null) {
      return await cursorForSeq(room, stream.eSeq, dir, cut.feed);
    }
    throw unknownPaginationToken(token);
  }
  const stream = parseStreamToken(token);
  const cursor = stream === null
    ? parseCursor(await localPaginationToken(theApp().server, token))
    : null;
  if (cursor !== null) return cursor;
  const local = await parseLocalStreamToken(theApp().server, token);
  if (local === null) {
    throw unknownPaginationToken(token);
  }
  return await cursorForSeq(room, local.eSeq, dir);
}

function unknownPaginationToken(token: string) {
  return new MatrixError(
    400,
    'M_INVALID_PARAM',
    'unknown pagination token: ' + token,
  );
}

// Internal publication cuts are already local facts, not public wire tokens.
async function cursorForSeq(
  room: RoomRead,
  seq: number,
  dir: 'b' | 'f',
  feed = publicationRead(theApp().server),
): Promise<WalkCursor | null> {
  const row = await feed.atSeq(room.id, seq);
  if (row === null) return null;
  const position = await room.tx((tx) => tx.segments.positionOf(row.event));
  return position === null ? null : {
    segment: position.segment,
    offset: position.offset,
    ...(dir === 'b' ? { inclusive: true as const } : {}),
  };
}

async function compare(room: RoomRead, a: WalkCursor, b: WalkCursor) {
  return await room.tx(async (tx) => {
    const rank = async (c: WalkCursor) => {
      const s = await tx.segments.get(c.segment);
      return s === null ? [c.segment, 1, c.offset] : [
        s.kind === 'stay' ? s.id : s.prev!,
        s.kind === 'stay' ? 1 : 0,
        c.offset,
      ];
    };
    const x = await rank(a), y = await rank(b);
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
    return 0;
  });
}

export async function stateAtEvent(
  room: Room,
  eventId: string,
): Promise<StateRow[]> {
  return await room.tx(async (tx) => {
    const refs = await tx.state.eventReadState(eventId);
    if (refs === null) return [];
    const out: StateRow[] = [];
    for (const entry of await tx.state.groupEntries(refs.after.group)) {
      const row = entry.event === null
        ? null
        : await tx.events.get(entry.event);
      if (row !== null) {
        out.push({
          type: entry.type,
          stateKey: entry.state_key,
          eventId: row.id,
          content: JSON.parse(row.pdu).content ?? {},
        });
      }
    }
    return out;
  });
}

export type MessagesWindow =
  & {
    roomId: string;
    userId: string;
    deviceId: string | null;
    leaveAt: number | null;
    dir: 'b' | 'f';
    toToken: string | null;
    limit: number;
    lazyLoadMembers: boolean;
    containsUrl?: boolean;
    filter?: RoomEventFilter;
    // Room previews never start a history fetch or change participation.
    localOnly?: boolean;
  }
  & (
    | { fromToken: string | null; fromSeq?: never }
    | { fromSeq: number; fromToken?: never }
  );
export async function messages(
  w: MessagesWindow,
  history?: HistoryReadView,
) {
  if (history !== undefined) {
    const cut = await history.captureRoom(w.roomId);
    const leaveAt = await readPositionFor(w.userId, w.roomId, cut);
    return await messagesAt({ ...w, leaveAt }, cut.room, cut);
  }
  const room = await requireRoom(w.roomId);
  return await messagesAt(w, room, undefined, w.localOnly ? undefined : room);
}

async function messagesAt(
  w: MessagesWindow,
  room: RoomRead,
  cut?: HistoryRoomCut,
  writable?: Room,
): Promise<{
  chunk: Record<string, unknown>[];
  start: string;
  end?: string;
  state?: Record<string, unknown>[];
}> {
  const tenant = cut?.tenant ?? theApp().tenant;
  const requested = integerParameter(w.limit, 'limit', 0)!;
  const filter = {
    ...w.filter,
    ...(w.containsUrl === undefined ? {} : { contains_url: w.containsUrl }),
  };
  const limit = Math.min(requested, filter.limit ?? requested);
  const leave = w.leaveAt === null
    ? null
    : await cursorForSeq(room, w.leaveAt, 'f', cut?.feed);
  let cursor = w.fromSeq !== undefined
    ? await cursorForSeq(room, w.fromSeq, w.dir, cut?.feed)
    : w.fromToken == null
    ? null
    : await cursorForToken(room, w.fromToken, w.dir, cut);
  if (cursor === null) {
    if (w.dir === 'b') {
      cursor = leave === null
        ? await room.tx((tx) => tx.segments.walkStart())
        : { ...leave, inclusive: true };
    } else {
      const segments = await room.tx((tx) => tx.segments.list());
      const first = segments.find((s) => s.kind === 'stay');
      const history = first === undefined
        ? null
        : await room.tx((tx) => tx.segments.historyOf(first.id));
      cursor = first === undefined ? null : {
        segment: history?.id ?? first.id,
        offset: -Number.MAX_SAFE_INTEGER,
      };
    }
  }
  if (cursor === null) return { chunk: [], start: w.fromToken ?? '' };
  const to = w.toToken === null
    ? null
    : await cursorForToken(room, w.toToken, w.dir, cut);
  // Filtering can cross a long excluded prefix. Retain only the two cut
  // anchors, never every scanned event merely to fill a small result window.
  type Scanned = { event: string; cursor: WalkCursor };
  let firstScanned: Scanned | undefined, lastScanned: Scanned | undefined;
  const chunk: Record<string, unknown>[] = [];
  let filtered = false;
  let ended = false, filled = false;
  let frontier: WalkCursor | null = null;
  let pending: Extract<WalkStep, { kind: 'event' }>[] = [];
  let storedPage = new Map<string, EventRow>();
  let renderedPage = new Map<string, Record<string, unknown>>();
  while (chunk.length < limit) {
    let step: WalkStep;
    if (pending.length > 0) step = pending.shift()!;
    else {
      const page = await room.tx(async (tx) => {
        const page = await tx.segments.page(cursor!, w.dir, 32);
        return page.kind === 'events'
          ? {
            ...page,
            stored: await tx.events.list(
              page.events.map((entry) => entry.event),
            ),
          }
          : page;
      });
      if (page.kind === 'events') {
        pending = page.events;
        storedPage = page.stored;
        const selected: string[] = [];
        for (const entry of pending) {
          if (leave !== null && await compare(room, entry.cursor, leave) > 0) {
            if (w.dir === 'f') break;
            continue;
          }
          if (to !== null) {
            const cmp = await compare(room, entry.cursor, to);
            if ((w.dir === 'f' && cmp > 0) || (w.dir === 'b' && cmp <= 0)) {
              break;
            }
          }
          const row = storedPage.get(entry.event);
          if (
            row !== undefined && eventMatchesRoomEventFilter(row, {
              type: row.type,
              sender: row.sender,
              room_id: w.roomId,
              ...(filter.contains_url === undefined
                ? {}
                : { content: JSON.parse(row.pdu).content }),
            }, filter)
          ) selected.push(entry.event);
        }
        renderedPage = await renderEvents(room, selected, {
          userId: w.userId,
          deviceId: w.deviceId,
          tenant,
        }, { take: limit - chunk.length });
        step = pending.shift()!;
      } else step = page;
    }
    if (step.kind === 'end') {
      ended = true;
      break;
    }
    if (step.kind === 'gap') {
      if (writable === undefined) {
        frontier = step.cursor;
        break;
      }
      if (!filled) {
        filled = true;
        const signer = theApp().tenant.signer();
        await bridgeForwardAnchor(
          writable,
          step.cursor,
          (await serversInRoom(room.id)).filter((s) => s !== serverName()),
          config().federation.backfillbatch,
          {
            self: signer.serverName,
            keys: productionKeyResolver(theApp().federationKeys),
            fetcher: productionFetcher(theApp().server, signer, theApp().store),
          },
        );
        const resolved = await room.tx((tx) =>
          tx.segments.step(cursor!, w.dir)
        );
        if (resolved.kind !== 'gap') continue;
      }
      frontier = step.cursor;
      break;
    }
    if (step.kind === 'frontier') {
      if (writable === undefined) {
        frontier = step.cursor;
        break;
      }
      if (filled) {
        frontier = step.cursor;
        break;
      }
      filled = true;
      const candidates = (await serversInRoom(room.id)).filter((s) =>
        s !== serverName()
      );
      const segment = await room.tx((tx) =>
        tx.segments.get(step.cursor.segment)
      );
      const stay = segment !== null && segment.kind !== 'stay'
        ? segment.prev!
        : step.cursor.segment;
      const signer = theApp().tenant.signer();
      let outcome = 'open';
      const first = segment?.kind === 'stay'
        ? await room.tx((tx) =>
          tx.segments.positionsPage(
            segment.id,
            -Number.MAX_SAFE_INTEGER,
            'f',
            1,
          )
        )
        : [];
      for (const via of candidates) {
        const res = await backfill(writable, {
          from: step.prevs,
          limit: config().federation.backfillbatch,
          via,
          stay,
          segment: segment?.kind === 'anchor' ? segment.id : undefined,
          isolated: segment?.kind === 'stay' &&
            first[0]?.offset !== step.cursor.offset,
        }, {
          self: signer.serverName,
          keys: productionKeyResolver(theApp().federationKeys),
          fetcher: productionFetcher(theApp().server, signer, theApp().store),
        });
        outcome = res.outcome;
        if (outcome !== 'open') break;
      }
      if (outcome === 'open') {
        frontier = step.cursor;
        break;
      }
      continue;
    }
    if (leave !== null && await compare(room, step.cursor, leave) > 0) {
      if (w.dir === 'f') break;
      cursor = step.cursor;
      continue;
    }
    if (to !== null) {
      const cmp = await compare(room, step.cursor, to);
      if ((w.dir === 'f' && cmp > 0) || (w.dir === 'b' && cmp <= 0)) break;
    }
    cursor = step.cursor;
    firstScanned ??= step;
    lastScanned = step;
    const row = step;
    const stored = storedPage.get(row.event);
    // Indexed fields suffice for most filters. Only contains_url needs JSON;
    // excluded prefixes do not deserialize every unrelated stored event.
    const pdu = stored === undefined ? null : {
      type: stored.type,
      sender: stored.sender,
      room_id: w.roomId,
      ...(filter.contains_url === undefined ? {} : {
        content: JSON.parse(stored.pdu).content,
      }),
    };
    if (
      pdu === null ||
      !eventMatchesRoomEventFilter(
        stored,
        { ...pdu, room_id: w.roomId },
        filter,
      )
    ) {
      filtered = true;
      continue;
    }
    const ev = renderedPage.get(row.event);
    if (ev !== undefined) chunk.push(ev);
    else filtered = true;
  }
  const last = lastScanned === undefined
    ? null
    : await room.tx((tx) => tx.events.get(lastScanned!.event));
  const result: {
    chunk: Record<string, unknown>[];
    start: string;
    end?: string;
    state?: Record<string, unknown>[];
  } = { chunk, start: w.fromToken ?? '' };
  if (!((ended || last?.type === 'm.room.create') && !filtered)) {
    if (frontier !== null) {
      result.end = await bindHistoryCursor(frontier, cut);
    } else if (lastScanned !== undefined || limit === 0) {
      result.end = await bindHistoryCursor(cursor, cut);
    }
  }
  if (w.lazyLoadMembers) {
    const senders = new Set(chunk.map((e) => String(e.sender)));
    const anchor = w.dir === 'f' ? lastScanned : firstScanned;
    const admission = await admitState(
      room,
      {
        userId: w.userId,
        ...(anchor === undefined ? {} : { point: { eventId: anchor.event } }),
        ...(cut === undefined && w.leaveAt === null
          ? {}
          : { ceiling: w.leaveAt ?? cut?.head }),
      },
      cut?.server,
      cut?.feed,
    );
    const rows = anchor === undefined ? [] : admission.rows;
    result.state = await admittedClientEvents(
      room,
      rows.filter((r) => r.type === 'm.room.member' && senders.has(r.stateKey)),
      w.userId,
      tenant,
      admission,
    );
  }
  return result;
}

type HistoryRoomCut = {
  room: RoomRead;
  tenant: TenantRead;
  server: Parameters<typeof membershipOf>[0];
  feed: PublicationRead;
  domain: string;
  head: number;
};

export type HistoryReadView = {
  captureRoom(roomId: string): Promise<HistoryRoomCut>;
};

async function bindHistoryCursor(cursor: WalkCursor, cut?: HistoryRoomCut) {
  const payload = formatCursor(cursor);
  return cut === undefined
    ? await bindPaginationToken(theApp().server, payload)
    : formatPosition(cut.domain, payload);
}

export type EventReadView = {
  tenant: TenantRead;
  requireRoom(id: string): Promise<RoomRead>;
};

export async function eventFor(
  userId: string,
  deviceId: string | null,
  roomId: string,
  eventId: string,
  view?: EventReadView,
) {
  const room = await (view?.requireRoom ?? requireRoom)(roomId);
  return await eventAtRoom(
    room,
    eventId,
    userId,
    deviceId,
    view?.tenant ?? theApp().tenant,
  );
}

async function eventAtRoom(
  room: RoomRead,
  eventId: string,
  userId: string,
  deviceId: string | null,
  tenant: TenantRead,
) {
  if (!await canSeeEvent(userId, room, eventId)) {
    throw new MatrixError(404, 'M_NOT_FOUND', 'event not found: ' + eventId);
  }
  const event = await renderEvent(room, eventId, {
    userId,
    deviceId,
    tenant,
  });
  if (event === null) {
    throw new MatrixError(404, 'M_NOT_FOUND', 'event not found: ' + eventId);
  }
  return event;
}

export async function eventContext(
  userId: string,
  deviceId: string | null,
  roomId: string,
  eventId: string,
  opts: { limit: number; filter: RoomEventFilter; lazyLoadMembers: boolean },
  history?: HistoryReadView,
) {
  const cut = await history?.captureRoom(roomId);
  const writable = cut === undefined ? await requireRoom(roomId) : undefined;
  const room = cut?.room ?? writable!;
  const tenant = cut?.tenant ?? theApp().tenant;
  const event = await eventAtRoom(room, eventId, userId, deviceId, tenant);
  const member = await membershipOf(
    cut?.server ?? theApp().server,
    roomId,
    userId,
  );
  if (member?.forgotten) {
    throw new MatrixError(403, 'M_FORBIDDEN', 'room forgotten: ' + roomId);
  }
  const pivot = await room.tx((tx) => tx.segments.positionOf(eventId));
  if (pivot === null) {
    throw new MatrixError(404, 'M_NOT_FOUND', 'event not found: ' + eventId);
  }
  const window = {
    roomId,
    userId,
    deviceId,
    leaveAt: member === null || member.membership === 'join'
      ? null
      : member.seq,
    fromToken: await bindHistoryCursor(pivot, cut),
    toToken: null,
    lazyLoadMembers: false,
  };
  const before = await messagesAt(
    {
      ...window,
      dir: 'b',
      limit: Math.floor(opts.limit / 2),
    },
    room,
    cut,
    writable,
  );
  const after = await messagesAt(
    {
      ...window,
      dir: 'f',
      limit: opts.limit - Math.floor(opts.limit / 2),
    },
    room,
    cut,
    writable,
  );
  const matches = (e: Record<string, unknown>) =>
    eventMatchesRoomEventFilter(null, {
      type: String(e.type),
      sender: String(e.sender),
      room_id: roomId,
      content: e.content as Record<string, unknown>,
    }, opts.filter);
  const eventsBefore = before.chunk.filter(matches),
    eventsAfter = after.chunk.filter(matches);
  const at = eventsAfter.length > 0
    ? String(eventsAfter[eventsAfter.length - 1].event_id)
    : eventId;
  const admission = await admitState(
    room,
    {
      userId,
      point: { eventId: at },
      ...(window.leaveAt === null && cut === undefined
        ? {}
        : { ceiling: window.leaveAt ?? cut?.head }),
    },
    cut?.server,
    cut?.feed,
  );
  let state = (await admittedClientEvents(
    room,
    admission.rows,
    userId,
    tenant,
    admission,
  ))
    .filter(matches);
  if (opts.lazyLoadMembers) {
    const senders = new Set(
      [event, ...eventsBefore, ...eventsAfter].map((e) => String(e.sender)),
    );
    state = state.filter((e) =>
      e.type !== 'm.room.member' || senders.has(String(e.state_key))
    );
  }
  const result: Record<string, unknown> = {
    events_before: eventsBefore,
    event,
    events_after: eventsAfter,
    state,
  };
  if (before.end !== undefined) result.start = before.end;
  if (after.end !== undefined) result.end = after.end;
  return result;
}

export { roomEventFilterOf };
