// api/engine/server/read.ts — the query functions the later stages
// compose: the feed window, the per-user memberships, event → room, the
// due outbox, the relations index and the search candidates with the old
// matching behaviour (D2: matching in JS, the SQL only scopes). Old
// evidence: syncfeed.ts's window query and roomsFor/membershipOf
// (room.ts), relations.ts's relationRows, search.ts's candidates +
// matchTokens/rankOf, federation/outbox.ts's eventBatchFor.
import type { Database as Db } from '#engine/store/db.ts';
import type { Row } from '#engine/store/ffi.ts';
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
  db: Pick<Db, 'tx'>,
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
       SELECT 1 FROM memberships m WHERE m.user=? AND EXISTS (
         SELECT 1 FROM feed f WHERE f.room=m.room AND f.seq>?
       )
     ) OR EXISTS (
       SELECT 1 FROM prejoin_memberships p WHERE user_id=? AND seq>?
       AND status NOT IN ('attempting','failed-attempt') AND ${
      visiblePrejoin('p')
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
    `SELECT m.room FROM memberships m WHERE m.user=? AND m.membership='join'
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
  roomId: string,
  sinceSeq: number,
  limit: number,
  endSeq = Number.MAX_SAFE_INTEGER,
): Promise<FeedRow[]> {
  const rows = await db.query(
    `SELECT seq, room, pos, event, stay FROM feed
     WHERE room = ? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?`,
    [roomId, sinceSeq, endSeq, limit],
  );
  return rows.map(feedRowOf);
}

// Descending, bounded windows let sync admit visible events before limiting
// without hydrating the entire room history on every initial request.
export async function feedBefore(
  db: Pick<Db, 'query'>,
  roomId: string,
  sinceSeq: number,
  endSeq: number,
  limit: number,
): Promise<FeedRow[]> {
  const rows = await db.query(
    `SELECT seq, room, pos, event, stay FROM feed
     WHERE room = ? AND seq > ? AND seq <= ? ORDER BY seq DESC LIMIT ?`,
    [roomId, sinceSeq, endSeq, limit],
  );
  return rows.map(feedRowOf);
}

/** The publication reads shared by timeline selection and state admission.
 * A caller with a held cut supplies the same reader to all three consumers. */
export function publicationRead(db: Pick<Db, 'query'>) {
  return {
    before: function before(
      room: string,
      since: number,
      end: number,
      limit: number,
    ) {
      return feedBefore(db, room, since, end, limit);
    },
    atSeq: async function atSeq(room: string, ceiling: number) {
      const [row] = await db.query(
        'SELECT seq,room,pos,event,stay FROM feed WHERE room=? AND seq<=? ORDER BY seq DESC LIMIT 1',
        [room, ceiling],
      );
      return row === undefined ? null : feedRowOf(row);
    },
    atPos: async function atPos(room: string, ceiling: number) {
      const [row] = await db.query(
        'SELECT seq,room,pos,event,stay FROM feed WHERE room=? AND pos<=? ORDER BY pos DESC LIMIT 1',
        [room, ceiling],
      );
      return row === undefined ? null : feedRowOf(row);
    },
    byEvent: async function byEvent(room: string, event: string) {
      const [row] = await db.query(
        'SELECT seq,room,pos,event,stay FROM feed WHERE room=? AND event=?',
        [room, event],
      );
      return row === undefined ? null : feedRowOf(row);
    },
    ends: async function ends(room: string, start: number, end: number) {
      const rows = await db.query(
        'SELECT seq,room,pos,event,stay FROM feed WHERE room=? AND seq IN ((SELECT MAX(seq) FROM feed WHERE room=? AND seq<=?), (SELECT MAX(seq) FROM feed WHERE room=? AND seq<=?)) ORDER BY seq',
        [room, room, start, room, end],
      );
      return rows.map(feedRowOf);
    },
  };
}

export type PublicationRead = ReturnType<typeof publicationRead>;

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

const MEMBERSHIP_SELECT =
  `SELECT m.room, m.membership, m.event, m.seq, (f.user IS NOT NULL) AS forgotten
   FROM memberships m
   LEFT JOIN forgotten f ON f.user = m.user AND f.room = m.room`;

// Every room the user has a membership row in, any value (the old
// roomsFor; the forgotten flag rides along, stage 5 decides its read
// semantics — the projection never touches it).
export async function roomsFor(
  db: Pick<Db, 'query'>,
  userId: string,
  access: ForgetAccess = 'read',
): Promise<MembershipRow[]> {
  await requireForgetKnowledge(db, userId, access);
  const rows = await db.query(`${MEMBERSHIP_SELECT} WHERE m.user = ?`, [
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
    `${MEMBERSHIP_SELECT}
    WHERE m.user=? AND ${visibleRoomMembership('m')}`,
    [userId],
  );
  const memberships = rows.map(membershipRowOf);
  const activities = new Map((await db.query(
    `
    SELECT f.room,MAX(f.seq) AS activity FROM feed f
    JOIN memberships m ON m.room=f.room AND m.user=?
    WHERE f.seq<=? AND (m.membership='join' OR f.seq<=m.seq)
    GROUP BY f.room`,
    [userId, eventCut],
  ))
    .map((r) => [String(r.room), Number(r.activity)]));
  const purgeable = new Set((await db.query(
    'SELECT room_id FROM directory WHERE purgeable_ms IS NOT NULL',
  )).map((r) => String(r.room_id)));
  const prejoin = await db.query(
    `SELECT * FROM prejoin_memberships p
    WHERE user_id=? AND ${visiblePrejoin('p')} ORDER BY seq`,
    [userId],
  );
  return { counters, eventCut, memberships, activities, purgeable, prejoin };
}

// The user's membership in one room (the old membershipOf), null when
// there is no row (the reads default that to 'leave', MSC4115).
export async function membershipOf(
  db: Pick<Db, 'query'>,
  roomId: string,
  userId: string,
  access: ForgetAccess = 'read',
): Promise<MembershipRow | null> {
  await requireForgetKnowledge(db, userId, access);
  const rows = await db.query(
    `${MEMBERSHIP_SELECT} WHERE m.room = ? AND m.user = ?`,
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
    "SELECT 1 FROM memberships WHERE room=? AND user=? AND membership='join'",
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
  incarnation?: string;
  // Only expiry pages carry this read-time protection; never a frozen cut.
  capacityHeld?: true;
};

export type OutboxKey = [number, string, number];
export type CommonsOutboxCut = {
  nowMs: number;
  order: 'feed' | 'restore' | 'expiry';
  cutoff?: number;
  through: OutboxKey;
  after?: OutboxKey;
};

function commonsOutboxQuery(
  destination: string,
  cut: Omit<CommonsOutboxCut, 'through'> & { through?: OutboxKey },
  limit: number,
  reverse = false,
) {
  const seq = cut.order === 'feed'
    ? 'f.seq'
    : cut.order === 'restore'
    ? '-o.pos'
    : '0';
  const key = `(${seq},o.room,o.pos)`;
  return {
    sql: `SELECT o.*,${seq} AS seq FROM outbox o ${
      cut.order === 'feed'
        ? 'JOIN feed f ON f.room=o.room AND f.event=o.event'
        : ''
    } WHERE o.destination=? AND o.state='pending' ${
      cut.order === 'expiry'
        ? 'AND o.added_ms<=?'
        : `AND o.next_attempt_ms<=? AND o.pos ${
          cut.order === 'feed' ? '>=0' : '<0'
        }`
    } ${cut.after ? `AND ${key}>(?,?,?)` : ''} ${
      cut.through ? `AND ${key}<=(?,?,?)` : ''
    } ORDER BY seq ${reverse ? 'DESC' : 'ASC'},o.room ${
      reverse ? 'DESC' : 'ASC'
    },o.pos ${reverse ? 'DESC' : 'ASC'} LIMIT ?`,
    args: [
      destination,
      cut.order === 'expiry' ? cut.cutoff! : cut.nowMs,
      ...(cut.after ?? []),
      ...(cut.through ?? []),
      limit,
    ],
  };
}

export async function commonsOutboxCut(
  db: Pick<Db, 'query'>,
  destination: string,
  nowMs: number,
  order: CommonsOutboxCut['order'],
  cutoff?: number,
): Promise<CommonsOutboxCut | null> {
  const query = commonsOutboxQuery(
    destination,
    { nowMs, order, cutoff },
    1,
    true,
  );
  const [row] = await db.query(query.sql, query.args);
  return row
    ? {
      nowMs,
      order,
      cutoff,
      through: [Number(row.seq), String(row.room), Number(row.pos)],
    }
    : null;
}

async function commonsOutboxPage(
  db: Pick<Db, 'query'> & Partial<Pick<Db, 'tx'>>,
  destination: string,
  limit: number,
  cut: CommonsOutboxCut,
): Promise<OutboxDueRow[]> {
  if (!db.tx) throw new Error('Commons queue read requires a writer');
  return await db.tx(async function tagQueuePage(tx) {
    if (
      !(await tx.query(
        'SELECT 1 FROM commons_destinations WHERE destination=? AND EXISTS(SELECT 1 FROM commons_binding)',
        [destination],
      )).length
    ) return [];
    const query = commonsOutboxQuery(destination, cut, limit);
    const rows = await tx.query(query.sql, query.args);
    const tagged: OutboxDueRow[] = [];
    for (const row of rows) {
      if (row.commons_incarnation === null) {
        await tx.execute(
          "UPDATE outbox SET commons_incarnation=? WHERE destination=? AND room=? AND pos=? AND event=? AND added_ms=? AND state='pending' AND commons_incarnation IS NULL",
          [
            crypto.randomUUID(),
            destination,
            row.room,
            row.pos,
            row.event,
            row.added_ms,
          ],
        );
      }
      const [actual] = await tx.query(
        "SELECT commons_incarnation FROM outbox WHERE destination=? AND room=? AND pos=? AND event=? AND added_ms=? AND state='pending'",
        [destination, row.room, row.pos, row.event, row.added_ms],
      );
      if (!actual?.commons_incarnation) {
        throw new Error('Commons queue incarnation unavailable');
      }
      tagged.push({
        room: String(row.room),
        pos: Number(row.pos),
        destination,
        event: String(row.event),
        seq: Number(row.seq),
        attempts: Number(row.attempts),
        addedMs: Number(row.added_ms),
        incarnation: String(actual.commons_incarnation),
        ...(cut.order === 'expiry' && row.capacity_bytes !== null
          ? { capacityHeld: true as const }
          : {}),
      });
    }
    return tagged;
  });
}

// The due rows for one destination (state pending, next attempt not in
// the future), oldest first. Send order is the event's feed position —
// the old "insertion order = send order" (the rows were written beside
// the index row in seq order).
export async function outboxDue(
  db: Pick<Db, 'query'> & Partial<Pick<Db, 'tx'>>,
  destination: string,
  nowMs: number,
  limit: number,
  order: 'feed' | 'restore' = 'feed',
  cut?: CommonsOutboxCut,
): Promise<OutboxDueRow[]> {
  if (cut) return await commonsOutboxPage(db, destination, limit, cut);
  const seq = order === 'feed' ? 'f.seq' : '-o.pos';
  const rows = await db.query(
    `SELECT o.room, o.pos, o.destination, o.event, o.attempts, o.added_ms, ${seq} AS seq
     FROM outbox o ${
      order === 'feed'
        ? 'JOIN feed f ON f.room = o.room AND f.event = o.event'
        : ''
    }
     WHERE o.destination = ? AND o.state = 'pending' AND o.next_attempt_ms <= ?
     AND o.pos ${order === 'feed' ? '>= 0' : '< 0'}
     ORDER BY seq ASC LIMIT ?`,
    [destination, nowMs, limit],
  );
  return rows.map((row) => ({
    room: String(row.room),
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
  db: Pick<Db, 'tx'>,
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

export async function threadRootsOf(db: Pick<Db, 'query'>, roomId: string) {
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
async function threadOfTarget(read: ReceiptRelationRead, eventId: string) {
  const visited = new Set<string>();
  let current = eventId;
  for (let hops = 0; hops < 3 && !visited.has(current); hops++) {
    visited.add(current);
    const parent = await read.parent(current);
    if (!parent) return 'main';
    if (parent.relType === 'm.thread') return parent.relatesTo;
    current = parent.relatesTo;
  }
  return 'main';
}

export type ReceiptRelationRead = ReturnType<typeof receiptRelationRead>;

export function receiptRelationRead(db: Pick<Db, 'query'>, roomId: string) {
  return {
    async known(eventId: string) {
      return (await db.query(
        'SELECT 1 FROM event_index WHERE room=? AND event=?',
        [roomId, eventId],
      )).length > 0;
    },
    async parent(
      eventId: string,
    ): Promise<{ relatesTo: string; relType: string } | null> {
      const row = await parentRelation(db, roomId, eventId);
      return row
        ? { relatesTo: String(row.relates_to), relType: String(row.rel_type) }
        : null;
    },
  };
}

export function threadOfEvent(
  db: Pick<Db, 'query'>,
  roomId: string,
  eventId: string,
) {
  return threadOfTarget(receiptRelationRead(db, roomId), eventId);
}

/** A read-up-to target can be related to a thread while counted on main.
 * Scope admission is distinct from notification bucket classification. */
export function receiptTargetInThread(
  db: Pick<Db, 'query'>,
  roomId: string,
  eventId: string,
  threadId: string,
): Promise<boolean> {
  return relatedReceiptTarget(
    receiptRelationRead(db, roomId),
    eventId,
    threadId,
  );
}

export async function relatedReceiptTarget(
  read: ReceiptRelationRead,
  eventId: string,
  threadId: string,
) {
  if (threadId === 'main') {
    return await threadOfTarget(read, eventId) === 'main';
  }
  const visited = new Set<string>();
  let current = eventId;
  for (let hops = 0; hops <= 3 && !visited.has(current); hops++) {
    if (current === threadId) {
      return await read.known(current);
    }
    if (hops === 3) break;
    visited.add(current);
    const parent = await read.parent(current);
    if (!parent) return false;
    current = parent.relatesTo;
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
