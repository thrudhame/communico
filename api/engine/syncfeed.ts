// doltgres sync assembly on room publications + tenant streams. History
// has no feed position and cannot enter a new timeline. R6 cuts use the
// published state, never the last event's own DAG state.
import { theApp } from '#engine/app.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { clientCompletion } from '#engine/client/completion.ts';
import type { SessionIngress } from '#engine/client/session-ingress.ts';
import {
  acknowledgeOnRoomReset,
  type ClassicDelivery,
  classicInboxReceipt,
  publishClassicSync,
} from '#engine/client/sync-publication.ts';
import { heldRoom, stateAtSeq } from '#engine/client/read.ts';
import { admitState } from '#engine/client/state-admission.ts';
import { StateDelivery } from '#engine/client/state-delivery.ts';
import { syncWindow } from '#engine/client/sync-window.ts';
import {
  hasStickyEventsForRoom,
  stickyEventsForRoom,
} from '#engine/client/sticky.ts';
import {
  renderPrejoinDeparture,
  renderStateEvents,
} from '#engine/client/render.ts';
import { inviteOf, prejoinDeparture } from '#engine/federation/invites.ts';
import {
  boundFutureToken,
  encodeStreamToken,
  type StreamToken,
} from '#engine/client/tokens.ts';
import { classicStreamDomain } from '#engine/client/positions.ts';
import { localRestoreSealed } from '#engine/facade/restore-log.ts';
import { savedPeerRoster } from '#engine/facade/control.ts';
import { config } from '#engine/config.ts';
import {
  prejoinDisplay,
  savedPrejoinDisplay,
} from '#engine/federation/prejoin.ts';
import { visiblePrejoin } from '#engine/server/prejoin.ts';
import {
  deviceListsBetween,
  deviceListSnapshot,
  deviceStreamMax,
} from '#engine/server/e2ee.ts';
import { recoveryState } from '#engine/server/recovery.ts';
import { syncStreamHeads } from '#engine/server/stream.ts';
import type { DeviceIdentity } from '#engine/tenant/devices.ts';
import type { RoomRead } from '#engine/room/index.ts';
import { roomStickyHeads } from '#engine/room/sticky.ts';
import type { TenantRead } from '#engine/tenant/index.ts';
import type { Conn, Database } from '#engine/store/db.ts';
import type { StoredInvite } from '#engine/federation/invites.ts';
import type { Pdu } from '#engine/pdu.ts';
import { formatCursor } from '#engine/room/segments.ts';
import { formatPosition } from '#engine/client/tokens.ts';
import {
  changedJoinedRooms,
  type PublicationRead,
  publicationRead,
  relevantFeedChanged,
  roomsFor,
} from '#engine/server/read.ts';
import {
  notificationChanged,
  notificationSnapshot,
  syncNotificationCounts,
} from '#engine/server/notifications.ts';
import type { Row } from '#engine/store/ffi.ts';
import { localpartOf } from '#engine/tenant/auth.ts';
import type { PortableTokenPayload } from '#engine/tenant/portable-tokens.ts';
import {
  accountDataMax,
  captureAccountData,
  getAccountData,
} from '#engine/tenant/accountdata.ts';
import { filterEvents, type RoomFilter } from '#engine/tenant/filters.ts';
import { waitForSync } from '#engine/sync-wait.ts';
import {
  captureClassicSyncPresence,
  receiptRoomsSince,
  receiptSnapshot,
  withPresenceSync,
} from '#engine/server/ephemeral.ts';
import {
  captureTyping,
  lastTypingChange,
  sweepTyping,
} from '#engine/typing.ts';

export interface SyncInputs {
  userId: string;
  deviceId: string | null;
  deviceGeneration?: number;
  session?: string;
  portableToken?: PortableTokenPayload;
  signal?: AbortSignal;
  since: StreamToken | null;
  timeoutMs: number;
  filter: RoomFilter;
  fullState: boolean;
  useStateAfter?: boolean;
  stateAfterKey?: 'state_after' | 'org.matrix.msc4222.state_after';
  setPresence?: string;
}

async function roomTimeline(
  room: RoomRead,
  i: SyncInputs,
  now: StreamToken,
  end: number,
  summary: boolean,
  reset: ClassicSyncReset,
  snapshot: {
    receipts: Record<string, unknown>[];
    members: Row[];
    notifications: ReturnType<typeof syncNotificationCounts>;
    accountData: { type: string; content: unknown }[];
    typing: { userIds: string[]; changed: number };
  },
  { server, tenant, feed }: Pick<SyncView, 'server' | 'tenant' | 'feed'>,
) {
  const limit = i.filter.timeline.limit ?? 10;
  // A restored era cannot join a retained newer timeline, even if archived IDs
  // overlap it. Establish the admitted end state with an empty gap boundary;
  // prev_batch below leaves all archived history available to back-pagination.
  // Replaying held timeline IDs instead would let clients deduplicate away their
  // state effects and suppress a limited reset, retaining newer state forever.
  const { rows: returned, events, gap, trimmed } = reset === 'epoch'
    ? { rows: [], events: [], gap: false, trimmed: false }
    : await syncWindow(room, {
      userId: i.userId,
      deviceId: i.deviceId,
      tenant,
    }, {
      since: i.since?.eSeq ?? 0,
      end,
      limit,
      filter: i.filter.timeline,
      eventFormat: i.filter.eventFormat,
    }, feed);
  let joinGap = false;
  const since = i.since?.eSeq;
  const delivery = await StateDelivery.capture(
    room,
    i.userId,
    {
      protocol: 'ordinary',
      since: since ?? null,
      fullState: i.fullState,
    },
    end,
    server,
    feed,
  );
  if (
    summary && since !== undefined &&
    snapshot.members.some((row) =>
      row.user === i.userId && Number(row.seq) > since
    )
  ) {
    if (delivery.participationReset) {
      // A global since token does not mean this newly joined client has seen
      // the room's earlier history. Keep that real discontinuity paginatable.
      joinGap = (await feed.before(room.id, 0, since, 1))
        .length > 0;
    }
  }
  const limited = reset !== null || gap || trimmed || joinGap;
  const start = returned[0];
  const admission = await admitState(
    room,
    {
      userId: i.userId,
      ceiling: end,
      point: {
        seq: i.useStateAfter ? end : start?.seq ?? end,
        ...(i.useStateAfter || start === undefined ? {} : { stay: start.stay }),
      },
    },
    server,
    feed,
  );
  const sticky = summary
    ? await stickyEventsForRoom(room, {
      userId: i.userId,
      deviceId: i.deviceId,
      tenant,
    }, {
      now: Date.now(),
      afterSeq: i.since === null || i.fullState || delivery.participationReset
        ? 0
        : i.since.stickySeq?.[room.id] ?? 0,
      timeline: events,
      eventFormat: i.filter.eventFormat,
    })
    : { events: [], nextSeq: 0, consumed: 0 };
  const prepared = delivery.ordinary(admission, {
    timeline: events,
    sticky: sticky.events,
    limited,
    filter: i.filter,
    stateAfter: i.useStateAfter === true,
    incremental: i.since !== null,
    fullState: i.fullState,
  });
  const stateEvents = [
    ...(await renderStateEvents(room, prepared.rows.map((row) => row.eventId), {
      userId: i.userId,
      deviceId: i.deviceId,
      tenant,
    }, { omitRoomId: true, eventFormat: i.filter.eventFormat, admission }))
      .values(),
  ];
  const prevE = trimmed && returned.length ? returned[0].seq - 1 : end;
  // Like Synapse, an untrimmed window retains its captured end cut. Only a
  // limited window needs a before-event cursor for the missing older history.
  const paginationCursor = limited && start !== undefined
    ? await room.tx((tx) => tx.segments.positionOf(start.event))
    : null;
  const entry: Record<string, unknown> = {
    [i.useStateAfter ? (i.stateAfterKey ?? 'state_after') : 'state']: {
      events: stateEvents,
    },
    timeline: {
      events,
      limited,
      prev_batch: paginationCursor === null
        ? encodeStreamToken({ ...now, eSeq: prevE })
        : formatPosition(now.domain!, formatCursor(paginationCursor)),
    },
    ephemeral: { events: [] },
    account_data: { events: [] },
    ...snapshot.notifications,
  };
  if (summary && sticky.events.length > 0) {
    entry.msc4354_sticky = { events: sticky.events };
  }
  if (summary) {
    const ephemeral: Record<string, unknown>[] = [];
    const typing = snapshot.typing;
    if (
      i.since === null
        ? typing.userIds.length > 0
        : typing.changed > i.since.tSeq
    ) {
      ephemeral.push({
        type: 'm.typing',
        content: { user_ids: typing.userIds },
      });
    }
    const receipts = snapshot.receipts;
    for (const content of receipts) {
      ephemeral.push({ type: 'm.receipt', content });
    }
    entry.ephemeral = {
      events: filterEvents(
        ephemeral as { type: string; content: unknown }[],
        i.filter.ephemeral,
        room.id,
      ),
    };
    const members = snapshot.members;
    const heroes = members.filter((r) => r.user !== i.userId).slice(0, 5).map((
      r,
    ) => String(r.user));
    entry.summary = {
      'm.joined_member_count': members.filter((r) =>
        r.membership === 'join'
      ).length,
      'm.invited_member_count': members.filter((r) =>
        r.membership === 'invite'
      ).length,
      ...(heroes.length ? { 'm.heroes': heroes } : {}),
    };
    entry.account_data = {
      events: filterEvents(
        snapshot.accountData,
        i.filter.roomAccountData,
        room.id,
      ),
    };
  }
  // Presence needs new current joiners, independently of timeline filtering.
  // The captured projection already owns membership and its change sequence.
  const joiners = i.since === null
    ? []
    : snapshot.members.filter((row) =>
      row.membership === 'join' && Number(row.seq) > i.since!.eSeq &&
      Number(row.seq) <= end
    ).map((row) => String(row.user));
  return { entry, joiners, stickySeq: sticky.nextSeq };
}

type SyncRooms = {
  room(room: string): Promise<RoomRead | null>;
  mayHaveStickyAfter?(room: string, cursor: number): boolean;
};

function liveSyncRooms(store: SessionIngress['store']): SyncRooms {
  return {
    room: (id) => heldRoom(id, store),
    mayHaveStickyAfter: (id, cursor) =>
      roomStickyHeads.mayHaveAfter(store, id, cursor),
  };
}

async function hasStickyBacklog(
  rooms: SyncRooms,
  id: string,
  since: StreamToken,
): Promise<boolean> {
  const afterSeq = since.stickySeq?.[id] ?? 0;
  // Local overlays have their own sticky tail and supply no live-store hint.
  if (rooms.mayHaveStickyAfter?.(id, afterSeq) === false) return false;
  const room = await rooms.room(id);
  return room !== null &&
    await hasStickyEventsForRoom(room, { now: Date.now(), afterSeq });
}

async function relevantChanged(
  app: SessionIngress,
  i: SyncInputs,
  device: DeviceIdentity | null,
  receipt: StreamToken | null,
): Promise<boolean> {
  if (i.since === null) return true;
  sweepTyping();
  if (
    await notificationChanged(app.server, i.userId, i.since.nSeq ?? 0)
  ) return true;
  const lists = await deviceListsBetween(
    app.server,
    i.userId,
    i.since.dSeq,
    await deviceStreamMax(app.server),
    'sync',
  );
  if (lists.changed.length || lists.left.length) return true;
  if (
    device !== null &&
    await app.tenant.tx(async function privateStreamsChanged(tx) {
      const { privateStreams } = await tx.syncDevice(device);
      return await tx.toDevice.pendingSyncInbox(
        device,
        classicInboxReceipt(receipt),
        async function pendingLocalInbox() {
          return privateStreams && await tx.toDevice.pending(device, receipt);
        },
      ) ||
        (await tx.e2ee.syncStatus(device, privateStreams)).seq > i.since!.kSeq;
    }, {
      readOnly: true,
      signal: i.signal,
    })
  ) return true;
  if (
    await relevantFeedChanged(app.server, i.userId, i.since.eSeq) ||
    await accountDataMax(app.tenant, localpartOf(i.userId)) > i.since.aSeq
  ) return true;
  const joined = await roomsFor(app.server, i.userId);
  const rooms = liveSyncRooms(app.store);
  for (const membership of joined) {
    if (membership.membership !== 'join') continue;
    if (await hasStickyBacklog(rooms, membership.roomId, i.since)) return true;
  }
  if (
    joined.some((m) =>
      m.membership === 'join' && lastTypingChange(m.roomId) > i.since!.tSeq
    )
  ) return true;
  if (
    (await receiptRoomsSince(app.server, i.userId, i.since.rSeq)).size > 0
  ) return true;
  const presence = await captureClassicSyncPresence(
    app.server,
    i.userId,
    (_tx, capture) => capture.rows,
    i.signal,
  );
  for (const row of presence.values()) {
    if (row.seq > i.since.pSeq) return true;
  }
  return false;
}

async function waitForRelevant(
  app: SessionIngress,
  i: SyncInputs,
  device: DeviceIdentity | null,
  receipt: StreamToken | null,
): Promise<void> {
  if (i.fullState || i.since === null || i.timeoutMs <= 0) return;
  await waitForSync(
    app,
    { timeoutMs: i.timeoutMs, signal: i.signal },
    async () => ({
      relevant: await relevantChanged(app, i, device, receipt),
      value: undefined,
    }),
  );
}

export async function syncFor(
  i: SyncInputs,
  app: SessionIngress = theApp(),
): Promise<Record<string, unknown>> {
  const localpart = localpartOf(i.userId);
  const device = i.deviceId === null || i.deviceGeneration === undefined
    ? null
    : {
      localpart,
      deviceId: i.deviceId,
      generation: i.deviceGeneration,
    };
  const { domain, foreign } = await classicStreamDomain(
    app.server,
    i.since,
    async function restoreOrMultiFacadeGap() {
      if (app.replica && await localRestoreSealed(app.server)) return true;
      const roster = await savedPeerRoster(app.server);
      return (roster?.peers.length ?? 0) >= 2 ||
        config().facade.nodes.length >= 2;
    },
  ).catch(
    async function acknowledgeBeforeRoomReset(error) {
      if (error instanceof MatrixError && error.errcode === 'M_UNKNOWN_POS') {
        await acknowledgeOnRoomReset(
          app,
          device,
          i.session,
          i.signal,
          classicInboxReceipt(i.since),
          i.portableToken,
        );
      }
      throw error;
    },
  );
  if (foreign) {
    await acknowledgeOnRoomReset(
      app,
      device,
      i.session,
      i.signal,
      classicInboxReceipt(i.since),
      i.portableToken,
    );
  }
  const completion = await clientCompletion(
    app,
    device,
    i.signal,
  );
  return await assembleSync(i, app, domain, foreign, {
    localpart,
    device,
    session: i.session,
    portableToken: i.portableToken,
  }, completion.retireIn);
}

type ClassicSyncReset = 'epoch' | 'facade-gap' | null;

export async function classicDurableHeads(
  server: Pick<Database, 'query'>,
  tenant: TenantRead,
  signal?: AbortSignal,
) {
  const serverHeads = await syncStreamHeads(server);
  const tenantHeads = await tenant.tx((tx) => tx.streams.heads(), {
    readOnly: true,
    signal,
  });
  return {
    eSeq: serverHeads.events,
    pSeq: serverHeads.presence,
    rSeq: serverHeads.receipts,
    dSeq: serverHeads.devices,
    nSeq: serverHeads.notifications,
    aSeq: tenantHeads.accountData,
    mSeq: tenantHeads.inbox,
    kSeq: tenantHeads.keyPools,
  };
}

async function assembleSync(
  i: SyncInputs,
  app: SessionIngress,
  domain: string,
  foreign: boolean,
  identity: Parameters<typeof publishClassicSync>[1],
  retire: Parameters<typeof publishClassicSync>[5],
): Promise<Record<string, unknown>> {
  const { device } = identity;
  const epoch = (await recoveryState(app.server))?.epoch;
  const reset = foreign
    ? 'facade-gap'
    : i.since !== null && i.since.epoch !== epoch
    ? 'epoch'
    : null;
  // Resolve the entire delivery baseline BEFORE old inbox proofs or wait logic.
  // Equal numeric counters from another restore era never reestablish authority.
  if (reset !== null) i = { ...i, since: null, fullState: true };
  // Legacy cuts remain original-home read baselines, not a reconstruction of
  // pre-domain deletion authority. Republish their retained inbox once under an
  // exact domain-bound receipt before accepting an acknowledgment.
  const issuedSince = i.since?.domain === domain ? i.since : null;
  if (i.since !== null) {
    i = {
      ...i,
      since: boundFutureToken(
        i.since,
        await classicDurableHeads(app.server, app.tenant, i.signal),
      ),
    };
  }
  // A repaired read baseline is not the exact receipt issued to a client.
  const receipt = i.since === issuedSince ? issuedSince : null;
  return await withPresenceSync(
    app.server,
    i.userId,
    i.setPresence,
    device ?? undefined,
    async function syncWithPresence() {
      sweepTyping();
      await waitForRelevant(app, i, device, receipt);
      sweepTyping();
      return await assembleSyncView(i, domain, epoch, reset, {
        server: app.server,
        tenant: app.tenant,
        feed: publicationRead(app.server),
        ...liveSyncRooms(app.store),
        capture: (fn) =>
          captureClassicSyncPresence(app.server, i.userId, fn, i.signal),
        typing: captureTyping,
        deliver: (now) =>
          publishClassicSync(
            app,
            identity,
            now,
            receipt,
            config().e2ee,
            retire,
            i.signal,
          ),
        departure: (invite) =>
          prejoinDeparture(invite, {
            store: app.store,
            server: app.server,
            signer: app.tenant.signer(),
          }),
      });
    },
    'committed-on-pressure',
  );
}

export type SyncView = SyncRooms & {
  server: Pick<Database, 'query' | 'tx'>;
  tenant: TenantRead;
  feed: PublicationRead;
  capture<T>(
    select: (
      tx: Conn,
      presence: Awaited<
        ReturnType<typeof import('#engine/server/ephemeral.ts').capturePresence>
      >,
    ) => Promise<T>,
  ): Promise<T>;
  local?: { head: number; changed(room: string, since: number): boolean };
  typing(rooms: string[]): ReturnType<typeof captureTyping>;
  deliver(now: StreamToken): ClassicDelivery | Promise<ClassicDelivery>;
  departure(invite: StoredInvite): Promise<Pdu | null>;
};

export async function assembleSyncView(
  i: SyncInputs,
  domain: string,
  epoch: string | undefined,
  reset: ClassicSyncReset,
  view: SyncView,
): Promise<Record<string, unknown>> {
  const lp = localpartOf(i.userId);
  const recoveryReset = reset !== null;
  const incremental = i.since !== null && !i.fullState;
  // One server transaction selects events, receipts, memberships and counts.
  // Rendering afterward may be slow, but cannot mix a later count/receipt cut.
  const snapshot = await view.capture(
    async function selectSyncView(tx, presence) {
      const counters = new Map(
        (await tx.query('SELECT name,value FROM counters')).map((
          r,
        ) => [String(r.name), Number(r.value)]),
      );
      const memberships = await roomsFor(tx, i.userId);
      const changed = incremental
        ? await changedJoinedRooms(
          tx,
          i.userId,
          i.since!.eSeq,
          counters.get('events') ?? 0,
        )
        : new Set<string>();
      const purgeable = i.since === null || i.fullState
        ? new Set((await tx.query(
          `SELECT m.room FROM memberships m JOIN directory d ON d.room_id=m.room
         WHERE m.user=? AND m.membership IN ('leave','ban') AND d.purgeable_ms IS NOT NULL`,
          [i.userId],
        )).map((r) => String(r.room)))
        : new Set<string>();
      const notifications = await notificationSnapshot(
        tx,
        i.userId,
        i.since?.nSeq ?? 0,
      );
      const receipts = await receiptSnapshot(tx, i.userId, i.since?.rSeq ?? 0);
      const members = new Map<string, Row[]>();
      for (
        const row of await tx.query(
          `SELECT m.room,m.user,m.membership,m.seq FROM memberships m
      WHERE m.membership IN ('join','invite') AND EXISTS (
        SELECT 1 FROM memberships mine WHERE mine.user=? AND mine.room=m.room AND mine.membership='join'
      ) ORDER BY m.room,CASE m.membership WHEN 'join' THEN 0 ELSE 1 END,m.user`,
          [i.userId],
        )
      ) {
        const room = String(row.room);
        if (!members.has(room)) members.set(room, []);
        members.get(room)!.push(row);
      }
      const oob = await tx.query(
        `SELECT * FROM prejoin_memberships p WHERE user_id=? AND ${
          visiblePrejoin('p')
        } ORDER BY seq`,
        [i.userId],
      );
      return {
        counters,
        memberships,
        changed,
        purgeable,
        notifications,
        receipts,
        members,
        oob,
        presence,
      };
    },
  );
  const accountSnapshot = await view.tenant.tx(
    (tx) =>
      captureAccountData(tx, lp, view.tenant.serverName, i.since?.aSeq ?? null),
    { readOnly: true, signal: i.signal },
  );
  const typingSnapshot = view.typing(
    snapshot.memberships.map((m) => m.roomId),
  );
  const stickySeq = { ...i.since?.stickySeq };
  const now: StreamToken = {
    domain,
    eSeq: view.local?.head ?? snapshot.counters.get('events') ?? 0,
    pSeq: snapshot.counters.get('presence') ?? 0,
    tSeq: typingSnapshot.seq,
    rSeq: snapshot.counters.get('receipts') ?? 0,
    aSeq: accountSnapshot.seq,
    dSeq: snapshot.counters.get('devices') ?? 0,
    mSeq: 0,
    kSeq: 0,
    nSeq: snapshot.counters.get('notifications') ?? 0,
    ...(epoch === undefined ? {} : { epoch }),
    ...(Object.keys(stickySeq).length === 0 ? {} : { stickySeq }),
  };
  const roomAccountData = accountSnapshot.rooms;
  const memberships = snapshot.memberships;
  const join: Record<string, unknown> = {},
    invite: Record<string, unknown> = {},
    knock: Record<string, unknown> = {},
    leave: Record<string, unknown> = {};
  const roomIncluded = (id: string) =>
    (!i.filter.rooms || i.filter.rooms.includes(id)) &&
    !i.filter.notRooms?.includes(id);
  const ignored = await getAccountData(
    view.tenant,
    lp,
    '',
    'm.ignored_user_list',
  ) as { ignored_users?: Record<string, unknown> } | null;
  const ignoredUsers = new Set(Object.keys(ignored?.ignored_users ?? {}));
  // OOB rows have their own authoritative owner, never synthetic room files.
  const oob = snapshot.oob;
  const oobRooms = new Set<string>();
  for (const row of oob) {
    if (
      ['joined', 'attempting', 'failed-attempt'].includes(String(row.status))
    ) continue;
    const roomId = String(row.room_id);
    oobRooms.add(roomId);
    if (!roomIncluded(roomId)) continue;
    if (i.since !== null && !i.fullState && Number(row.seq) <= i.since.eSeq) {
      continue;
    }
    const event = JSON.parse(String(row.event_json)) as Record<string, unknown>;
    if (row.status === 'pending' && ignoredUsers.has(String(event.sender))) {
      continue;
    }
    if (row.status !== 'pending') {
      if (
        i.since === null
          ? i.filter.includeLeave || recoveryReset
          : Number(row.seq) > i.since.eSeq
      ) {
        const pdu = await view.departure(inviteOf(row));
        if (pdu === null) continue;
        const departure = renderPrejoinDeparture(
          pdu,
          i.userId,
          i.filter.eventFormat,
        );
        leave[roomId] = {
          timeline: { events: [], limited: false, prev_batch: '' },
          [i.useStateAfter ? (i.stateAfterKey ?? 'state_after') : 'state']: {
            events: filterEvents([departure], i.filter.state, roomId),
          },
        };
      }
      continue;
    }
    const saved = JSON.parse(String(row.invite_room_state)) as Record<
      string,
      unknown
    >[];
    const events = [
      ...(await savedPrejoinDisplay(await view.room(roomId), saved, i.userId, {
        userId: i.userId,
        tenant: view.tenant,
      })).filter((e) =>
        !(e.type === 'm.room.member' && e.state_key === i.userId)
      ),
      {
        type: event.type,
        state_key: event.state_key,
        content: event.content,
        sender: event.sender,
      },
    ];
    if (row.status === 'pending' && row.kind === 'knock') {
      knock[roomId] = { knock_state: { events } };
    } else if (row.status === 'pending') {
      invite[roomId] = { invite_state: { events } };
    }
  }
  const allJoiners = new Set<string>();
  const roomCache = new Map<string, RoomRead | null>();
  const rooms: SyncRooms = {
    mayHaveStickyAfter: view.mayHaveStickyAfter,
    async room(id) {
      if (!roomCache.has(id)) roomCache.set(id, await view.room(id));
      return roomCache.get(id)!;
    },
  };
  for (const m of memberships) {
    if (oobRooms.has(m.roomId) || !roomIncluded(m.roomId)) continue;
    const prejoin = m.membership === 'invite' || m.membership === 'knock';
    const left = m.membership === 'leave' || m.membership === 'ban';
    if (prejoin) {
      if (incremental && m.seq <= i.since!.eSeq) continue;
    } else if (left) {
      if (
        (m.forgotten || snapshot.purgeable.has(m.roomId)) &&
        (i.since === null || i.fullState)
      ) continue;
      if (
        !(i.since === null
          ? i.filter.includeLeave || recoveryReset
          : m.seq > i.since.eSeq)
      ) continue;
    } else if (incremental) {
      const relevant = snapshot.changed.has(m.roomId) ||
        view.local?.changed(m.roomId, i.since!.eSeq) === true ||
        (snapshot.receipts.get(m.roomId)?.length ?? 0) > 0 ||
        roomAccountData.has(m.roomId) ||
        snapshot.notifications.changed.has(m.roomId) ||
        (typingSnapshot.rooms.get(m.roomId)?.changed ?? 0) > i.since!.tSeq;
      if (!relevant && !await hasStickyBacklog(rooms, m.roomId, i.since!)) {
        continue;
      }
    }
    const room = await rooms.room(m.roomId);
    if (room === null) continue;
    if (prejoin) {
      const at = await stateAtSeq(room, m.seq, undefined, undefined, view.feed);
      const member = at.find((r) =>
        r.type === 'm.room.member' && r.stateKey === i.userId
      );
      if (member && ignoredUsers.has(member.sender)) continue;
      const section = m.membership === 'knock' ? knock : invite;
      section[m.roomId] = {
        [m.membership === 'knock' ? 'knock_state' : 'invite_state']: {
          events: await prejoinDisplay(
            room,
            at.map((r) => r.eventId),
            i.userId,
            {
              userId: i.userId,
              tenant: view.tenant,
            },
          ),
        },
      };
      continue;
    }
    const result = await roomTimeline(
      room,
      i,
      now,
      left ? m.seq : now.eSeq,
      !left,
      reset,
      {
        receipts: snapshot.receipts.get(m.roomId) ?? [],
        members: snapshot.members.get(m.roomId) ?? [],
        accountData: roomAccountData.get(m.roomId) ?? [],
        typing: typingSnapshot.rooms.get(m.roomId) ??
          { userIds: [], changed: 0 },
        notifications: syncNotificationCounts(
          snapshot.notifications.rooms.get(m.roomId),
          i.filter.timeline.unread_thread_notifications === true,
        ),
      },
      view,
    );
    if (!left) {
      if (result.stickySeq > 0) stickySeq[m.roomId] = result.stickySeq;
      else delete stickySeq[m.roomId];
      now.stickySeq = { ...stickySeq };
    }
    (left ? leave : join)[m.roomId] = result.entry;
    for (const u of result.joiners) allJoiners.add(u);
  }
  const presenceEvents = new Map<string, Record<string, unknown>>();
  const includePresence = (u: string) => {
    const row = snapshot.presence.rows.get(u);
    if (!row) return;
    const content: Record<string, unknown> = { presence: row.presence };
    if (row.statusMsg !== null) content.status_msg = row.statusMsg;
    if (row.presence !== 'offline' && row.lastActiveMs > 0) {
      content.last_active_ago = Math.max(0, Date.now() - row.lastActiveMs);
    }
    presenceEvents.set(u, { type: 'm.presence', sender: u, content });
  };
  for (const [u, row] of snapshot.presence.rows) {
    if (
      i.since === null ||
      row.seq > i.since.pSeq ||
      allJoiners.has(i.userId)
    ) includePresence(u);
  }
  if (i.since !== null) {
    for (const u of allJoiners) {
      includePresence(u);
    }
  }
  const deviceLists = recoveryReset
    ? await deviceListSnapshot(view.server, i.userId, 'sync', now.dSeq)
    : i.since === null
    ? { changed: [], left: [] }
    : await deviceListsBetween(
      view.server,
      i.userId,
      i.since.dSeq,
      now.dSeq,
      'sync',
    );
  const accountData = accountSnapshot.global;
  const delivery = await view.deliver(now);
  return {
    next_batch: encodeStreamToken(delivery.token),
    rooms: { join, invite, knock, leave },
    presence: {
      events: filterEvents(
        [...presenceEvents.values()] as {
          type: string;
          sender: string;
          content: unknown;
        }[],
        i.filter.presence,
      ),
    },
    account_data: { events: filterEvents(accountData, i.filter.accountData) },
    to_device: { events: delivery.events },
    device_lists: deviceLists,
    device_one_time_keys_count: delivery.pools.counts,
    device_unused_fallback_key_types: delivery.pools.unused,
  };
}
