import type { Conn } from '#engine/store/db.ts';
import { getEvent, getStatus } from './events.ts';
import type { Pdu } from '#engine/pdu.ts';
import { setOpenedBy } from './segments.ts';

export const STAY_START_SQL = `
CREATE TABLE stay_starts(
  stay INTEGER PRIMARY KEY REFERENCES segments(id),
  event TEXT NOT NULL REFERENCES events(id)
);
`;

/** Record the accepted opening membership in the same room transaction.
 * Genesis keeps a null segment opener so the original create is exported. */
export async function recordStayStart(
  conn: Conn,
  stay: number,
  event: string,
  boundary: 'genesis' | 'join',
) {
  if (boundary === 'join') await setOpenedBy(conn, stay, event);
  await conn.execute('INSERT INTO stay_starts(stay,event) VALUES(?,?)', [
    stay,
    event,
  ]);
}

async function groundedStayEvent(conn: Conn, id: string) {
  const status = await getStatus(conn, id);
  return status?.grounding === 'grounded' ? await getEvent(conn, id) : null;
}

/** Only grounded prev edges in home's room prove a stay. Equal depths are
 * possible at the protocol depth ceiling. */
export async function provesStay(conn: Conn, stay: number, event: Pdu) {
  const [row] = await conn.query('SELECT event FROM stay_starts WHERE stay=?', [
    stay,
  ]);
  if (!row) return false;
  const start = String(row.event);
  const opening = await groundedStayEvent(conn, start);
  if (!opening) return false;
  const minimum = opening.depth;
  const pending: string[] = [];
  for (const id of event.auth_events) {
    const member = await groundedStayEvent(conn, id);
    if (member === null) continue;
    if (member.type === 'm.room.member' && member.state_key === event.sender) {
      pending.push(id);
    }
  }
  const seen = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (id === start) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    const row = await groundedStayEvent(conn, id);
    if (!row) continue;
    if (row.depth >= minimum) {
      pending.push(...(JSON.parse(row.pdu) as Pdu).prev_events);
    }
  }
  return false;
}
