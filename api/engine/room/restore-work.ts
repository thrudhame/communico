import type { CapturedQuery } from '#engine/store/inspect.ts';
import { inventoryRows } from '#engine/backup/checks.ts';
import type { ArchiveFact } from '#engine/facade/restore-log.ts';
import type { Pdu } from '#engine/pdu.ts';

/** The ordinary replica genesis owner admits exactly these native opening
 * positions together. Other initial state is an ordinary live suffix. */
async function archivedGenesis(db: CapturedQuery): Promise<string[]> {
  const rows = await db.query(
    `SELECT e.id,e.pdu FROM segments s JOIN positions p ON p.segment=s.id
     JOIN events e ON e.id=p.event WHERE s.kind='stay' AND s.opened_by IS NULL
     ORDER BY s.id,p.offset LIMIT 2`,
  );
  if (rows.length !== 2) return [];
  const [create, join] = rows.map((row) => JSON.parse(String(row.pdu)));
  if (
    create.type !== 'm.room.create' || join.type !== 'm.room.member' ||
    create.sender !== join.sender || join.state_key !== join.sender ||
    join.content?.membership !== 'join' || join.prev_events?.length !== 1 ||
    join.prev_events[0] !== rows[0].id
  ) return [];
  return rows.map((row) => String(row.id));
}

/** A locally committed receipt and the original signing key are separate
 * witnesses: a copied PDU or an uncommitted tenant draft is neither. */
export async function archivedRoomFacts(
  db: CapturedQuery,
  room: string,
  server: string,
  keyId: string,
): Promise<ArchiveFact[]> {
  const facts: ArchiveFact[] = [];
  const genesis = await archivedGenesis(db);
  let after = 0;
  for (;;) {
    const rows = await db.query(
      `SELECT c.pos AS cursor,e.id,e.pdu FROM changes c
       JOIN events e ON e.id=c.event
       WHERE c.pos>? AND c.kind='event'
       AND json_extract(c.data,'$.origin') IS NULL
       AND (EXISTS(SELECT 1 FROM completion_receipts r WHERE r.event=e.id)
         OR c.pos<=(SELECT legacy_through FROM completion_state))
       ORDER BY c.pos LIMIT 256`,
      [after],
    );
    for (const row of rows) {
      after = Number(row.cursor);
      const id = String(row.id), bytes = String(row.pdu);
      const pdu = JSON.parse(bytes);
      if (typeof pdu.signatures?.[server]?.[keyId] !== 'string') continue;
      facts.push({
        id: `room:${room}:${id}`,
        family: 'room',
        resource: room,
        key: [id],
        bytes,
        ...(genesis.includes(id) ? { unit: `room:${room}:${genesis[0]}` } : {}),
        dependencies: [...pdu.prev_events, ...pdu.auth_events].map((parent) =>
          `room:${room}:${parent}`
        ),
      });
    }
    if (!rows.length) return facts;
  }
}

/** Read exact bytes and their retained references, without turning any of
 * the references into independent live operations. */
export async function readArchivedRoomInput(
  db: CapturedQuery,
  ids: readonly string[],
) {
  async function readEvent(id: string): Promise<string | null> {
    const [row] = await db.query('SELECT pdu FROM events WHERE id=?', [id]);
    return row ? String(row.pdu) : null;
  }
  const bytes: string[] = [];
  const candidates = new Set(ids);
  const pending = new Set<string>();
  let create: Pdu | undefined;
  function collect(pdu: Pdu) {
    if (pdu.type === 'm.room.create') {
      if (create && create.event_id !== pdu.event_id) {
        throw new Error('retained room ancestry has multiple creates');
      }
      create = pdu;
    }
    for (const ref of [...pdu.prev_events, ...pdu.auth_events]) {
      if (!candidates.has(ref)) pending.add(ref);
    }
  }
  for (const id of ids) {
    const value = await readEvent(id);
    if (value === null) throw new Error('retained room input is absent');
    bytes.push(value);
    collect(JSON.parse(value));
  }
  const seen = new Set<string>();
  const evidence: Pdu[] = [];
  for (const id of pending) {
    if (seen.has(id)) continue;
    seen.add(id);
    const value = await readEvent(id);
    if (value === null) continue;
    const pdu: Pdu = JSON.parse(value);
    evidence.push(pdu);
    collect(pdu);
  }
  const roomVersion = create?.content?.room_version;
  const createId = create?.event_id;
  if (typeof roomVersion !== 'string' || typeof createId !== 'string') {
    throw new Error('retained room original create is absent');
  }
  return { bytes, roomVersion, createId, evidence };
}

export async function restoredRoomWork(db: CapturedQuery, position: number) {
  const deliveries = await inventoryRows(
    db,
    'changes',
    "pos,event,json_extract(data,'$.destinations') AS destinations",
    "pos>? AND kind='delivery'",
    [position],
  );
  const [{ count, head }] = await db.query(
    'SELECT COUNT(*) AS count,COALESCE(MAX(pos),0) AS head FROM changes WHERE pos>?',
    [position],
  );
  const [completion] = await db.query(
    'SELECT generation,legacy_through,completed_through FROM completion_state',
  );
  const receipts = await inventoryRows(
    db,
    'completion_receipts',
    'event,through,basis',
  );
  const replicaApplications = await inventoryRows(
    db,
    'replica_applications',
    'stage,generation,through,result_json',
  );
  const replicaApplicationPhases = await inventoryRows(
    db,
    'replica_application_phases',
    'stage,ordinal,generation,phase',
  );
  return {
    position,
    head: Number(head),
    unprojectedChanges: Number(count),
    deliveries,
    replicaApplications,
    replicaApplicationPhases,
    completion: {
      generation: String(completion.generation),
      legacyThrough: Number(completion.legacy_through),
      completedThrough: Number(completion.completed_through),
      receipts,
      publishedThrough: position,
      callbackPending: Number(completion.completed_through) < position,
    },
  };
}
