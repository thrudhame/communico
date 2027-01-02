// api/engine/room/waits.ts — R10: durable waits for missing prevs and
// delayed redaction targets. Kind and state are caller words; expires is
// NULL for the never-expiring (unverifiable) records.
import type { Conn } from '#engine/store/db.ts';
import type { Row } from '#engine/store/ffi.ts';
import { changedColumns } from '#engine/store/changed.ts';

export type Wait = {
  missing: string;
  waiting: string;
  kind: string;
  since: number;
  expires: number | null;
  state: string;
};

function waitOf(row: Row): Wait {
  return {
    missing: String(row.missing),
    waiting: String(row.waiting),
    kind: String(row.kind),
    since: Number(row.since),
    expires: row.expires === null ? null : Number(row.expires),
    state: String(row.state),
  };
}

// The inserted row and already-retained siblings use the same eligibility:
// - redaction: target bytes exist in `events`.
// - prev: parent is grounded with genuine after-state.
// - auth / evidence-auth: input is grounded with genuine after-state, or
//   decided evidence (zero outstanding evidence-auth edges, including ready).
export const PREV_READY_SQL = (missing: string) =>
  `EXISTS(SELECT 1 FROM event_status s JOIN event_state st ON st.event=s.event
   WHERE s.event=${missing} AND s.grounding='grounded' AND st.after_group IS NOT NULL)`;

export const AUTH_READY_SQL = (missing: string) =>
  `EXISTS(SELECT 1 FROM event_status s LEFT JOIN event_state st ON st.event=s.event
   WHERE s.event=${missing} AND (
     (s.grounding='grounded' AND st.after_group IS NOT NULL) OR
     (s.grounding='evidence' AND NOT EXISTS(
       SELECT 1 FROM waits w WHERE w.waiting=s.event AND w.kind='evidence-auth'
     ))
   ))`;

const eligible = (kind: string, missing: string) =>
  `((${kind}='redaction' AND EXISTS(SELECT 1 FROM events WHERE id=${missing})) OR
    (${kind}='prev' AND ${PREV_READY_SQL(missing)}) OR
    (${kind} IN ('auth','evidence-auth') AND ${AUTH_READY_SQL(missing)}))`;

export async function addWait(conn: Conn, wait: Wait): Promise<void> {
  await conn.execute(
    `INSERT INTO waits(missing, waiting, kind, since, expires, state)
     VALUES(?,?,?,?,?,CASE WHEN ${eligible('?', '?')} THEN 'ready' ELSE ? END)
     ON CONFLICT(missing, waiting, kind) DO UPDATE SET since = excluded.since,
       expires = excluded.expires, state = excluded.state
     WHERE ${changedColumns('waits', 'since', 'expires', 'state')}`,
    [
      wait.missing,
      wait.waiting,
      wait.kind,
      wait.since,
      wait.expires,
      wait.kind,
      wait.missing,
      wait.kind,
      wait.missing,
      wait.kind,
      wait.missing,
      wait.state,
    ],
  );
  await readyFor(conn, wait.missing);
}

// Eligibility belongs to the durable dependency owner. The arrival and its
// ready edges commit together, including arrivals stored only as evidence.
// Prev recovery needs genuine state; auth needs grounded or decided evidence;
// a redaction needs only the target's bytes.
export async function readyFor(conn: Conn, missing: string): Promise<void> {
  await conn.execute(
    `UPDATE waits SET state='ready' WHERE missing=? AND state!='ready' AND ${
      eligible('kind', '?')
    }`,
    [missing, missing, missing, missing],
  );
}

export async function readyWaits(conn: Conn): Promise<Wait[]> {
  return (await conn.query(
    "SELECT * FROM waits WHERE state='ready' ORDER BY since, waiting, missing, kind",
  )).map(waitOf);
}

export async function deferWait(conn: Conn, wait: Wait): Promise<void> {
  await conn.execute(
    "UPDATE waits SET state='pending' WHERE missing=? AND waiting=? AND kind=? AND state!='pending'",
    [wait.missing, wait.waiting, wait.kind],
  );
}

export async function waitsFor(conn: Conn, missing: string): Promise<Wait[]> {
  const rows = await conn.query(
    'SELECT * FROM waits WHERE missing = ? ORDER BY waiting, kind',
    [missing],
  );
  return rows.map(waitOf);
}

export async function waitsOf(conn: Conn, waiting: string): Promise<Wait[]> {
  const rows = await conn.query(
    'SELECT * FROM waits WHERE waiting = ? ORDER BY missing, kind',
    [waiting],
  );
  return rows.map(waitOf);
}

// Inventory only; foreground recovery uses the indexed ready queue.
export async function allWaits(conn: Conn): Promise<Wait[]> {
  const rows = await conn.query(
    'SELECT * FROM waits ORDER BY since, waiting, missing, kind',
  );
  return rows.map(waitOf);
}

export async function expiredWaits(conn: Conn, now: number): Promise<Wait[]> {
  const rows = await conn.query(
    'SELECT * FROM waits WHERE expires IS NOT NULL AND expires <= ? ORDER BY expires, missing, waiting',
    [now],
  );
  return rows.map(waitOf);
}

export async function removeWait(
  conn: Conn,
  missing: string,
  waiting: string,
  kind: string,
): Promise<void> {
  await conn.execute(
    'DELETE FROM waits WHERE missing = ? AND waiting = ? AND kind = ?',
    [missing, waiting, kind],
  );
}

export async function removeWaitsOf(
  conn: Conn,
  waiting: string,
): Promise<void> {
  await conn.execute('DELETE FROM waits WHERE waiting = ?', [waiting]);
}
