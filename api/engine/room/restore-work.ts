import type { CapturedQuery } from '#engine/store/inspect.ts';
import { inventoryRows } from '#engine/backup/checks.ts';
import type { ArchiveFact } from '#engine/facade/restore-log.ts';

/** A locally committed receipt and the original signing key are separate
 * witnesses: a copied PDU or an uncommitted tenant draft is neither. */
export async function archivedRoomFacts(
  db: CapturedQuery,
  room: string,
  server: string,
  keyId: string,
): Promise<ArchiveFact[]> {
  const facts: ArchiveFact[] = [];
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
        dependencies: [...pdu.prev_events, ...pdu.auth_events].map((parent) =>
          `room:${room}:${parent}`
        ),
      });
    }
    if (!rows.length) return facts;
  }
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
    'stage,generation,through',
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
