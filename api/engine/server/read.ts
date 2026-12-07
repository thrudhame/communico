// api/engine/server/read.ts — the query functions the later stages
// compose: the feed window, the per-user memberships, event → room, the
// due outbox, the relations index and the search candidates with the old
// matching behaviour (D2: matching in JS, the SQL only scopes). Old
// evidence: syncfeed.ts's window query and roomsFor/membershipOf
// (room.ts), relations.ts's relationRows, search.ts's candidates +
// matchTokens/rankOf, federation/outbox.ts's eventBatchFor.
import { currentGeneration } from '#engine/store/generation.ts';
import type { Database as Db } from '#engine/store/db.ts';
import type { Row } from '#engine/store/ffi.ts';
import { type RoomLease, storedRoomLease } from '#engine/store/generation.ts';
import { visiblePrejoin, visibleRoomMembership } from './prejoin.ts';
import { type ForgetAccess, requireForgetKnowledge } from './membership.ts';

export async function redactionOf(
  db: Db,
  roomId: string,
  eventId: string,
): Promise<string | null> {
  return (await redactionsOf(db, roomId, [eventId])).get(eventId) ?? null;
}

/** One projection snapshot for a renderer's selected event/previous-content IDs. */
export async function redactionsOf(
  db: Db,
  roomId: string,
  eventIds: readonly string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(eventIds)];
  if (!ids.length) return new Map();
  return await db.tx(async (conn) => {
    const result = new Map<string, string>();
    for (let start = 0; start < ids.length; start += 32) {
      const page = ids.slice(start, start + 32);
      const rows = await conn.query(
        `SELECT target,event FROM redactions WHERE room=? AND target IN (${
          page.map(() => '?').join(',')
        })`,
        [roomId, ...page],
      );
      for (const row of rows) result.set(String(row.target), String(row.event));
    }
    return result;
  });
}

// --- the feed --------------------------------------------------------------

export async function relevantFeedChanged(
  db: Pick<Db, 'query'>,
  userId: string,
  since: number,
): Promise<boolean> {
  const rows = await db.query(
    // Relevance asks for one fact after the cut, not the retained maximum.
    // Memberships drive room/seq seeks, including retained leave/ban rows.
    `SELECT EXISTS (
       SELECT 1 FROM ${
      currentGeneration(db).server.memberships
    } m WHERE m.user=? AND EXISTS (
         SELECT 1 FROM feed f WHERE f.room=m.room AND f.seq>?
       )
     ) OR EXISTS (
       SELECT 1 FROM ${
      currentGeneration(db).server.prejoin
    } p WHERE user_id=? AND seq>?
       AND status NOT IN ('attempting','failed-attempt') AND ${
      visiblePrejoin(db, 'p')
    }
     ) AS changed`,
    [userId, since, userId, since],
  );
  return Number(rows[0].changed) !== 0;
}

// Select the joined room delta at the caller's server cut. The existing
// room/seq index makes each probe independent of the room's history length.
export async function changedJoinedRooms(
  db: Pick<Db, 'query'>,
  userId: string,
  since: number,
  through: number,
): Promise<Set<string>> {
  if (since >= through) return new Set();
  const rows = await db.query(
    `SELECT m.room FROM ${
      currentGeneration(db).server.memberships
    } m WHERE m.user=? AND m.membership='join'
       AND EXISTS (SELECT 1 FROM feed f WHERE f.room=m.room AND f.seq>? AND f.seq<=?)`,
    [userId, since, through],
  );
  return new Set(rows.map((row) => String(row.room)));
}

export type FeedRow = {
  seq: number;
  room: string;
  pos: number;
  event: string;
  stay: number;
};

export type PublicationCut = {
  readonly lease: RoomLease;
  readonly seq: number;
  readonly pos: number;
  readonly stay: number;
  readonly event: string;
};

function publicationCut(lease: RoomLease, row: Row): PublicationCut {
  return {
    lease,
    seq: Number(row.seq),
    pos: Number(row.pos),
    stay: Number(row.stay),
    event: String(row.event),
  };
}

/** Capture a cut for the same projection as the already-open room. A stream
 * sequence bounds the read; a physical position belongs only to this lease. */
export async function publicationAt(
  db: Pick<Db, 'query'>,
  lease: RoomLease,
  bound: { seq: number } | { pos: number },
): Promise<PublicationCut | null> {
  const rows = 'seq' in bound
    ? await db.query(
      'SELECT seq,pos,stay,event FROM feed WHERE room=? AND seq<=? ORDER BY seq DESC LIMIT 1',
      [lease.projectionId, bound.seq],
    )
    : await db.query(
      'SELECT seq,pos,stay,event FROM feed WHERE room=? AND pos<=? ORDER BY pos DESC LIMIT 1',
      [lease.projectionId, bound.pos],
    );
  return rows.length ? publicationCut(lease, rows[0]) : null;
}

/** Both delivery cuts must come from one server snapshot. */
export async function publicationPair(
  db: Pick<Db, 'query'>,
  lease: RoomLease,
  since: number,
  end: number,
): Promise<PublicationCut[]> {
  const id = lease.projectionId;
  const rows = await db.query(
    'SELECT seq,pos,stay,event FROM feed WHERE room=? AND seq IN ((SELECT MAX(seq) FROM feed WHERE room=? AND seq<=?), (SELECT MAX(seq) FROM feed WHERE room=? AND seq<=?)) ORDER BY seq',
    [id, id, since, id, end],
  );
  return rows.map((row) => publicationCut(lease, row));
}

export async function publicationSequence(
  db: Pick<Db, 'query'>,
  lease: RoomLease,
  eventId: string,
): Promise<number | null> {
  const rows = await db.query(
    'SELECT seq FROM feed WHERE room=? AND event=? LIMIT 1',
    [lease.projectionId, eventId],
  );
  return rows.length ? Number(rows[0].seq) : null;
}

/** Search already holds an exact result event. Preserve the global event
 * index lookup, not a second selection of the current room. */
export async function indexedFeedSequence(
  db: Pick<Db, 'query'>,
  eventId: string,
): Promise<number | null> {
  const rows = await db.query('SELECT seq FROM feed WHERE event=?', [eventId]);
  return rows.length ? Number(rows[0].seq) : null;
}

function feedRowOf(row: Row): FeedRow {
  return {
    seq: Number(row.seq),
    room: String(row.room),
    pos: Number(row.pos),
    event: String(row.event),
    stay: Number(row.stay),
  };
}

// One room's live window after a stream position, oldest first (the old
// roomTimeline raw window). Every feed row is an accepted live event —
// the room positions no other, so the old rejected/soft_failed read-time
// filter has no rows to remove here.
export async function feedAfter(
  db: Db,
  lease: RoomLease,
  sinceSeq: number,
  limit: number,
  endSeq = Number.MAX_SAFE_INTEGER,
): Promise<FeedRow[]> {
  const rows = await db.query(
    `SELECT seq, room, pos, event, stay FROM feed
     WHERE room = ? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?`,
    [lease.projectionId, sinceSeq, endSeq, limit],
  );
  return rows.map(feedRowOf);
}

// Descending, bounded windows let sync admit visible events before limiting
// without hydrating the entire room history on every initial request.
export async function feedBefore(
  db: Db,
  lease: RoomLease,
  sinceSeq: number,
  endSeq: number,
  limit: number,
): Promise<FeedRow[]> {
  const rows = await db.query(
    `SELECT seq, room, pos, event, stay FROM feed
     WHERE room = ? AND seq > ? AND seq <= ? ORDER BY seq DESC LIMIT ?`,
    [lease.projectionId, sinceSeq, endSeq, limit],
  );
  return rows.map(feedRowOf);
}

// The global stream maximum (the old MAX(seq) — next_batch's event part).
export async function feedMax(db: Db): Promise<number> {
  const rows = await db.query('SELECT MAX(seq) AS m FROM feed');
  return rows[0].m === null ? 0 : Number(rows[0].m);
}

// --- memberships -----------------------------------------------------------

export type MembershipRow = {
  roomId: string;
  membership: string;
  eventId: string;
  seq: number;
  forgotten: boolean;
};

function membershipRowOf(row: Row): MembershipRow {
  return {
    roomId: String(row.room),
    membership: String(row.membership),
    eventId: String(row.event),
    seq: Number(row.seq),
    forgotten: Number(row.forgotten) === 1,
  };
}

function membershipSelect(db: Pick<Db, 'query'>) {
  return `SELECT m.room, m.membership, m.event, m.seq, (f.user IS NOT NULL) AS forgotten
   FROM ${currentGeneration(db).server.memberships} m
   LEFT JOIN forgotten f ON f.user = m.user AND f.room = m.room`;
}

// Every room the user has a membership row in, any value (the old
// roomsFor; the forgotten flag rides along, stage 5 decides its read
// semantics — the projection never touches it).
export async function roomsFor(
  db: Pick<Db, 'query'>,
  userId: string,
  access: ForgetAccess = 'read',
): Promise<MembershipRow[]> {
  await requireForgetKnowledge(db, userId, access);
  const rows = await db.query(`${membershipSelect(db)} WHERE m.user = ?`, [
    userId,
  ]);
  return rows.map(membershipRowOf);
}

// Capture candidates and activity in the same server transaction as the cuts.
// No per-room timeline/state hydration is needed to order list windows.
export async function slidingListSnapshot(
  db: Pick<Db, 'query'>,
  userId: string,
) {
  await requireForgetKnowledge(db, userId, 'read');
  const counters = new Map((await db.query('SELECT name,value FROM counters'))
    .map((r) => [String(r.name), Number(r.value)]));
  const eventCut = counters.get('events') ?? 0;
  const rows = await db.query(
    `${membershipSelect(db)}
    WHERE m.user=? AND ${visibleRoomMembership(db, 'm')}`,
    [userId],
  );
  const memberships = rows.map(membershipRowOf);
  const activities = new Map((await db.query(
    `
    SELECT f.room,MAX(f.seq) AS activity FROM feed f
    JOIN ${
      currentGeneration(db).server.memberships
    } m ON m.room=f.room AND m.user=?
    WHERE f.seq<=? AND (m.membership='join' OR f.seq<=m.seq)
    GROUP BY f.room`,
    [userId, eventCut],
  ))
    .map((r) => [String(r.room), Number(r.activity)]));
  const purgeable = new Set((await db.query(
    `SELECT room_id FROM ${
      currentGeneration(db).server.directory
    } WHERE purgeable_ms IS NOT NULL`,
  )).map((r) => String(r.room_id)));
  const prejoin = await db.query(
    `SELECT * FROM ${currentGeneration(db).server.prejoin} p
    WHERE user_id=? AND ${visiblePrejoin(db, 'p')} ORDER BY seq`,
    [userId],
  );
  return { counters, eventCut, memberships, activities, purgeable, prejoin };
}

// The user's membership in one room (the old membershipOf), null when
// there is no row (the reads default that to 'leave', MSC4115).
export async function membershipOf(
  db: Db,
  roomId: string,
  userId: string,
  access: ForgetAccess = 'read',
): Promise<MembershipRow | null> {
  await requireForgetKnowledge(db, userId, access);
  const rows = await db.query(
    `${membershipSelect(db)} WHERE m.room = ? AND m.user = ?`,
    [roomId, userId],
  );
  return rows.length === 0 ? null : membershipRowOf(rows[0]);
}

// --- event → room ----------------------------------------------------------

// Selected membership admission for producers, usable inside their owning
// transaction so a receipt cannot race a projected membership transition.
export async function isJoined(
  db: Pick<Db, 'query'>,
  roomId: string,
  userId: string,
): Promise<boolean> {
  return (await db.query(
    `SELECT 1 FROM ${
      currentGeneration(db).server.memberships
    } WHERE room=? AND user=? AND membership='join'`,
    [roomId, userId],
  )).length !== 0;
}

export async function roomOf(db: Db, eventId: string): Promise<string | null> {
  const rows = await db.query('SELECT room FROM event_index WHERE event = ?', [
    eventId,
  ]);
  return rows.length === 0 ? null : String(rows[0].room);
}

// --- the outbox ------------------------------------------------------------

export type OutboxDueRow = {
  room: string;
  pos: number;
  destination: string;
  event: string;
  seq: number;
  attempts: number;
  addedMs: number;
};

// The due rows for one destination (state pending, next attempt not in
// the future), oldest first. Send order is the event's feed position —
// the old "insertion order = send order" (the rows were written beside
// the index row in seq order).
export async function outboxDue(
  db: Db,
  destination: string,
  nowMs: number,
  limit: number,
): Promise<(OutboxDueRow & { lease: RoomLease })[]> {
  const rows = await db.query(
    `SELECT o.room, o.pos, o.destination, o.event, o.attempts, o.added_ms, f.seq
     FROM outbox o JOIN feed f ON f.room = o.room AND f.event = o.event
     WHERE o.destination = ? AND o.state = 'pending' AND o.next_attempt_ms <= ?
     ORDER BY f.seq ASC LIMIT ?`,
    [destination, nowMs, limit],
  );
  return rows.map((row) => ({
    room: String(row.room),
    lease: storedRoomLease(String(row.room)),
    pos: Number(row.pos),
    destination: String(row.destination),
    event: String(row.event),
    seq: Number(row.seq),
    attempts: Number(row.attempts),
    addedMs: Number(row.added_ms),
  }));
}

// --- relations -------------------------------------------------------------

export type RelationRow = {
  eventId: string;
  relType: string | null;
  seq: number;
};

// The children of a parent event, oldest first; relType optional (the
// /relations/{id} vs /relations/{id}/{relType} forms). Event-type
// filtering happens at render time — the index stores no type column
// (the old relationRows).
export async function relationsOf(
  db: Db,
  roomId: string,
  eventId: string,
  relType?: string,
): Promise<RelationRow[]> {
  const rows = await db.query(
    `SELECT r.event,r.rel_type,r.seq FROM relations r ${RELATION_ELIGIBILITY}
     AND r.room=? AND r.relates_to=? ${
      relType === undefined ? '' : 'AND r.rel_type=?'
    } ORDER BY r.seq ASC,r.event`,
    relType === undefined ? [roomId, eventId] : [roomId, eventId, relType],
  );
  return rows.map((row) => ({
    eventId: String(row.event),
    relType: row.rel_type === null ? null : String(row.rel_type),
    seq: Number(row.seq),
  }));
}

/** Capture direct candidates for a whole render batch, with the same structural
 * admission as the paginated relation reader. No result-size truncation. */
export async function relationsForEvents(
  db: Db,
  roomId: string,
  eventIds: readonly string[],
  relTypes: readonly string[],
): Promise<Map<string, RelationRow[]>> {
  const ids = [...new Set(eventIds)];
  if (!ids.length || !relTypes.length) return new Map();
  return await db.tx(async (conn) => {
    const result = new Map<string, RelationRow[]>();
    for (let start = 0; start < ids.length; start += 32) {
      const page = ids.slice(start, start + 32);
      const rows = await conn.query(
        `SELECT r.relates_to,r.event,r.rel_type,r.seq FROM relations r ${RELATION_ELIGIBILITY}
         AND r.room=? AND r.relates_to IN (${
          page.map(() => '?').join(',')
        }) AND r.rel_type IN (${relTypes.map(() => '?').join(',')})
         ORDER BY r.seq ASC,r.event`,
        [roomId, ...page, ...relTypes],
      );
      for (const row of rows) {
        const parent = String(row.relates_to);
        const entries = result.get(parent) ?? [];
        entries.push({
          eventId: String(row.event),
          relType: row.rel_type === null ? null : String(row.rel_type),
          seq: Number(row.seq),
        });
        result.set(parent, entries);
      }
    }
    return result;
  });
}

export async function threadRootsOf(db: Db, roomId: string) {
  const rows = await db.query(
    `SELECT DISTINCT r.relates_to FROM relations r ${RELATION_ELIGIBILITY} AND r.room=? AND r.rel_type='m.thread'`,
    [roomId],
  );
  return rows.map((r) => ({
    eventId: String(r.relates_to),
  }));
}

// All index consumers use the same structural eligibility, including history
// rows without a live-feed seq and links whose parent arrived out of order.
const RELATION_ELIGIBILITY = `
  JOIN event_index p ON p.event=r.relates_to AND p.room=r.room
  JOIN event_index e ON e.event=r.event AND e.room=r.room
  WHERE e.standing='accepted' AND e.grounding='grounded'
  AND p.standing='accepted' AND p.grounding='grounded'
  AND r.event<>r.relates_to AND typeof(r.rel_type)='text' AND length(r.rel_type)>0
  AND NOT EXISTS (SELECT 1 FROM redactions WHERE room=r.room AND target=r.event)`;

async function parentRelation(
  db: Pick<Db, 'query'>,
  room: string,
  event: string,
) {
  const rows = await db.query(
    `SELECT r.relates_to, r.rel_type FROM relations r ${RELATION_ELIGIBILITY} AND r.room=? AND r.event=?`,
    [room, event],
  );
  return rows[0];
}

/** Notification membership follows at most three relation hops. Roots themselves
 * and non-thread relations to roots are on main; participation is separate. */
export async function threadOfEvent(
  db: Pick<Db, 'query'>,
  roomId: string,
  eventId: string,
): Promise<string> {
  const visited = new Set<string>();
  let current = eventId;
  for (let hops = 0; hops < 3 && !visited.has(current); hops++) {
    visited.add(current);
    const parent = await parentRelation(db, roomId, current);
    if (parent === undefined) return 'main';
    if (parent.rel_type === 'm.thread') return String(parent.relates_to);
    current = String(parent.relates_to);
  }
  return 'main';
}

/** A read-up-to target can be related to a thread while counted on main.
 * Scope admission is distinct from notification bucket classification. */
export async function receiptTargetInThread(
  db: Pick<Db, 'query'>,
  roomId: string,
  eventId: string,
  threadId: string,
): Promise<boolean> {
  if (threadId === 'main') {
    return await threadOfEvent(db, roomId, eventId) === 'main';
  }
  const visited = new Set<string>();
  let current = eventId;
  for (let hops = 0; hops <= 3 && !visited.has(current); hops++) {
    if (current === threadId) {
      return (await db.query(
        'SELECT 1 FROM event_index WHERE room=? AND event=?',
        [roomId, current],
      )).length > 0;
    }
    if (hops === 3) break;
    visited.add(current);
    const parent = await parentRelation(db, roomId, current);
    if (parent === undefined) return false;
    current = String(parent.relates_to);
  }
  return false;
}

/** A missing intermediate edge target can become related later. This reports
 * incomplete knowledge only; the shared receipt admission owns relatedness. */
export async function receiptRelationPending(
  db: Pick<Db, 'query'>,
  room: string,
  event: string,
): Promise<boolean> {
  const visited = new Set<string>();
  let current = event;
  for (let hops = 0; hops <= 3 && !visited.has(current); hops++) {
    visited.add(current);
    const rows = await db.query(
      'SELECT room,standing,grounding FROM event_index WHERE event=?',
      [current],
    );
    if (!rows.length) return true;
    if (rows[0].room !== room || rows[0].standing !== 'accepted') return false;
    if (rows[0].grounding !== 'grounded') return true;
    if (hops === 3) break;
    const edges = await db.query(
      'SELECT relates_to FROM relations WHERE room=? AND event=? AND NOT EXISTS (SELECT 1 FROM redactions WHERE room=? AND target=?)',
      [room, current, room, current],
    );
    if (!edges.length) return false;
    current = String(edges[0].relates_to);
  }
  return false;
}

// --- search ----------------------------------------------------------------

export const SEARCH_KEYS = ['content.body', 'content.name', 'content.topic'];

export type SearchCandidate = {
  eventId: string;
  roomId: string;
  seq: number;
  sender: string;
  bodyLower: string;
};

// The candidates of a room set and keys, newest first, redacted targets
// excluded (the old redacted_by read-time filter — the stored PDU stays
// verbatim, the effect applies at read). Matching and ranking are the
// caller's JS over bodyLower, exactly the old split.
export async function searchCandidates(
  db: Db,
  rooms: readonly string[],
  keys: readonly string[],
): Promise<SearchCandidate[]> {
  if (rooms.length === 0 || keys.length === 0) return [];
  const marks = (values: readonly string[]) => values.map(() => '?').join(',');
  const rows = await db.query(
    `SELECT s.event, s.room, s.seq, s.sender, s.body_lower
     FROM search s
     WHERE s.room IN (${marks(rooms)}) AND s.key IN (${marks(keys)})
       AND s.event NOT IN (SELECT target FROM redactions)
     ORDER BY s.seq DESC`,
    [...rooms, ...keys],
  );
  return rows.map((row) => ({
    eventId: String(row.event),
    roomId: String(row.room),
    seq: Number(row.seq),
    sender: String(row.sender),
    bodyLower: String(row.body_lower),
  }));
}

// The old matching behaviour (search.ts): every token must appear.
export function matchTokens(bodyLower: string, tokens: string[]): boolean {
  return tokens.every((t) => bodyLower.includes(t));
}

// The old rank: total token occurrences per indexed word.
export function rankOf(bodyLower: string, tokens: string[]): number {
  const words = bodyLower.split(/\s+/).filter(Boolean);
  if (words.length === 0) return 0;
  let occ = 0;
  for (const t of tokens) occ += countSubstr(bodyLower, t);
  return occ / words.length;
}

function countSubstr(hay: string, needle: string): number {
  if (needle === '') return 0;
  let n = 0;
  let i = 0;
  for (;;) {
    const j = hay.indexOf(needle, i);
    if (j < 0) break;
    n++;
    i = j + needle.length;
  }
  return n;
}
