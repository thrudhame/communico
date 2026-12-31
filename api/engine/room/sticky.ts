// MSC4354 sticky-event validation, persistence and stream selection. Room
// acceptance owns writes; client sync owners compose these rows with timelines.
import { MatrixError } from '#engine/matrix-error.ts';
import type { Pdu } from '#engine/pdu.ts';
import type { Conn } from '#engine/store/db.ts';

export const STICKY_QUERY_PARAM = 'org.matrix.msc4354.sticky_duration_ms';
export const STICKY_EVENT_FIELD = 'msc4354_sticky';
export const STICKY_TTL_UNSIGNED_FIELD = 'msc4354_sticky_duration_ttl_ms';
export const STICKY_KEY_CONTENT_FIELD = 'msc4354_sticky_key';
export const STICKY_MAX_DURATION_MS = 3_600_000;
export const STICKY_MAX_SYNC_EVENTS = 100;

export function requestedStickyDuration(query: URLSearchParams): number | null {
  const raw = query.get(STICKY_QUERY_PARAM);
  if (raw === null) return null;
  const value = Number(raw);
  if (
    !/^[+-]?\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0 ||
    value > STICKY_MAX_DURATION_MS
  ) {
    throw new MatrixError(
      400,
      'M_INVALID_PARAM',
      STICKY_QUERY_PARAM +
        ' must be a positive integer no greater than ' +
        STICKY_MAX_DURATION_MS,
    );
  }
  return value;
}

export function stickyDurationMs(
  pdu: Pick<Pdu, 'msc4354_sticky'>,
): number | null {
  const sticky = pdu.msc4354_sticky as unknown;
  if (sticky === null || typeof sticky !== 'object' || Array.isArray(sticky)) {
    return null;
  }
  const duration = (sticky as Record<string, unknown>).duration_ms;
  if (
    typeof duration !== 'number' || !Number.isSafeInteger(duration) ||
    duration <= 0
  ) return null;
  return Math.min(duration, STICKY_MAX_DURATION_MS);
}

export function stickyKeyOf(pdu: Pick<Pdu, 'content'>): string | null {
  const key = pdu.content?.[STICKY_KEY_CONTENT_FIELD];
  return typeof key === 'string' ? key : null;
}

export function stickyExpiresAt(pdu: Pdu, receivedTs: number): number | null {
  const duration = stickyDurationMs(pdu);
  if (duration === null) return null;
  return Math.min(pdu.origin_server_ts, receivedTs) +
    Math.min(duration, STICKY_MAX_DURATION_MS);
}

export const STICKY_EVENTS_SQL = `
CREATE TABLE sticky_events(
  seq INTEGER PRIMARY KEY NOT NULL,
  event_id TEXT NOT NULL UNIQUE REFERENCES events(id),
  sender TEXT NOT NULL,
  type TEXT NOT NULL,
  sticky_key TEXT,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sticky_events_expires ON sticky_events(expires_at);
CREATE TABLE sticky_cursor(
  id INTEGER PRIMARY KEY NOT NULL CHECK(id = 1),
  last_seq INTEGER NOT NULL
);
`;

export type ActiveStickyEvent = {
  seq: number;
  eventId: string;
  expiresAt: number;
};

export type StickyObserver = (seq: number, source: 'list' | 'insert') => void;
type StickyScope = { heads: Map<string, number> };

// A committed head can rule out backlog, never certify visibility or TTL.
// Expiry and redaction leave the durable sequence high-water mark intact.
class StickyHeads {
  private readonly owners = new WeakMap<object, StickyScope>();

  mayHaveAfter(owner: object, room: string, cursor: number): boolean {
    const head = this.owners.get(owner)?.heads.get(room);
    return head === undefined || head > cursor;
  }

  forgetOwner(owner: object): void {
    const scope = this.owners.get(owner);
    if (scope) scope.heads = new Map();
  }

  transaction(owner: object, room: string) {
    // Capture before BEGIN. Retirement detaches this map even from retries
    // that have not yet started, and no attempt retains a database handle.
    const existing = this.owners.get(owner);
    const scope = existing ?? { heads: new Map<string, number>() };
    if (existing === undefined) this.owners.set(owner, scope);
    const heads = scope.heads;
    return function attempt() {
      let head: number | undefined;
      let inserted = false;
      return {
        observe(seq: number, source: 'list' | 'insert') {
          if (source === 'insert') inserted = true;
          head = Math.max(head ?? 0, seq);
        },
        commit() {
          if (head === undefined) return;
          if (scope.heads !== heads) {
            // Retirement drains only the dropped file. A concurrent insert
            // elsewhere can postdate readers in the new generation. Fence
            // those readers too, without publishing any old-generation head.
            if (inserted) scope.heads = new Map();
            return;
          }
          heads.set(room, Math.max(heads.get(room) ?? 0, head));
        },
      };
    };
  }
}

export const roomStickyHeads = new StickyHeads();

export async function stickyHead(conn: Conn): Promise<number> {
  const [cursor] = await conn.query(
    'SELECT last_seq FROM sticky_cursor WHERE id=1',
  );
  const [maxRow] = await conn.query(
    'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM sticky_events',
  );
  return Math.max(
    Number(cursor?.last_seq ?? 0),
    Number(maxRow?.max_seq ?? 0),
  );
}

async function nextStickySeq(
  conn: Conn,
  observe?: StickyObserver,
): Promise<number> {
  const next = await stickyHead(conn) + 1;
  await conn.execute(
    'INSERT INTO sticky_cursor(id, last_seq) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET last_seq=excluded.last_seq',
    [next],
  );
  observe?.(next, 'insert');
  return next;
}

export async function recordStickyEvent(
  conn: Conn,
  pdu: Pdu,
  eventId: string,
  receivedTs: number,
  now: number,
  observe?: StickyObserver,
): Promise<void> {
  await conn.execute('DELETE FROM sticky_events WHERE expires_at <= ?', [now]);
  const expiresAt = stickyExpiresAt(pdu, receivedTs);
  if (expiresAt === null || expiresAt <= now) return;
  const stickyKey = stickyKeyOf(pdu);
  const seq = await nextStickySeq(conn, observe);
  await conn.execute(
    'INSERT INTO sticky_events(seq,event_id,sender,type,sticky_key,expires_at) VALUES(?,?,?,?,?,?)',
    [seq, eventId, pdu.sender, pdu.type, stickyKey, expiresAt],
  );
}

export async function deleteStickyEvent(
  conn: Conn,
  eventId: string,
): Promise<void> {
  await conn.execute('DELETE FROM sticky_events WHERE event_id=?', [eventId]);
}

export async function listActiveStickyEvents(
  conn: Conn,
  input: { now: number; afterSeq?: number; limit?: number },
  observe?: StickyObserver,
): Promise<ActiveStickyEvent[]> {
  // A filtered, expired or limited page need not include the durable head.
  if (observe) observe(await stickyHead(conn), 'list');
  const limit = Math.max(
    0,
    Math.min(
      Math.trunc(input.limit ?? STICKY_MAX_SYNC_EVENTS),
      STICKY_MAX_SYNC_EVENTS,
    ),
  );
  if (limit === 0) return [];
  const rows = await conn.query(
    `SELECT seq,event_id,expires_at FROM sticky_events
     WHERE expires_at>? AND seq>? ORDER BY seq ASC LIMIT ?`,
    [input.now, input.afterSeq ?? 0, limit],
  );
  return rows.map((row) => ({
    seq: Number(row.seq),
    eventId: String(row.event_id),
    expiresAt: Number(row.expires_at),
  }));
}
