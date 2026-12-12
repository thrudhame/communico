import { canonicalJson } from '#engine/canonical.ts';
import { domainOf } from '#engine/ids.ts';
import type { Conn } from '#engine/store/db.ts';
import type { CapturedQuery } from '#engine/store/inspect.ts';
import { enqueueCurrentSigning, enqueueEdu } from './delivery.ts';

export const RESTORE_EDU_COVERAGE_SQL = `
CREATE TABLE facade_restore_edu_coverage(replacement TEXT NOT NULL,destination TEXT NOT NULL,txn_id TEXT NOT NULL,ordinal INTEGER NOT NULL,edu_type TEXT NOT NULL,subject TEXT NOT NULL,identity TEXT NOT NULL,coverage TEXT NOT NULL,PRIMARY KEY(replacement,destination,txn_id,ordinal));
`;

type Coverage = {
  destination: string;
  txnId: string;
  ordinal: number;
  type: string;
  subject: string;
  identity: string;
  content: Record<string, unknown>;
  proved: boolean;
  body: string;
};

type EnvelopeKey = { destination: string; txnId: string; body: string };

export async function archivedEduCoverage(
  db: CapturedQuery,
  retired: string,
  origin: string,
  settling?: EnvelopeKey,
): Promise<Coverage[]> {
  const result: Coverage[] = [];
  // The old lane inserted its fences in dispatch order for this destination.
  for (
    const row of await db.query(
      `SELECT e.destination,e.txn_id,e.body,b.edu_sources
       FROM facade_egress e LEFT JOIN federation_batches b
       ON b.destination=e.destination AND b.txn_id=e.txn_id AND b.body=e.body
       WHERE e.pairing=? AND e.body!=''
       AND ${
        settling
          ? 'e.destination=? AND e.txn_id=? AND e.body=?'
          : 'e.result_json IS NOT NULL'
      }
       ORDER BY e.destination,e.rowid`,
      settling
        ? [retired, settling.destination, settling.txnId, settling.body]
        : [retired],
    )
  ) {
    const body = String(row.body);
    const { origin: from, edus } = JSON.parse(body);
    if (from !== origin || !Array.isArray(edus)) continue;
    const destination = String(row.destination), txnId = String(row.txn_id);
    for (const [ordinal, edu] of edus.entries()) {
      const identified = reliableIdentity(edu, origin);
      if (!identified) continue;
      const fact = { destination, txnId, ordinal, body, ...identified };
      const proved = await nativeEduProof(db, fact, origin) ||
        await frozenEduProof(db, fact, row.edu_sources);
      result.push({ ...fact, proved });
    }
  }
  return result;
}

export function reliableIdentity(raw: unknown, origin: string) {
  if (!raw || typeof raw !== 'object') return null;
  const { edu_type: type, content } = raw as Record<string, unknown>;
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    return null;
  }
  const payload = content as Record<string, unknown>;
  const subject = type === 'm.direct_to_device'
    ? payload.sender
    : payload.user_id;
  if (typeof subject !== 'string' || domainOf(subject) !== origin) return null;
  let identity: string;
  if (type === 'm.direct_to_device' && typeof payload.message_id === 'string') {
    identity = payload.message_id;
  } else if (
    type === 'm.device_list_update' && Number.isSafeInteger(payload.stream_id)
  ) {
    identity = String(payload.stream_id);
  } else if (type === 'm.signing_key_update') identity = '';
  else return null;
  return { type, content: payload, subject, identity };
}

async function nativeEduProof(
  db: CapturedQuery,
  fact: Omit<Coverage, 'proved'>,
  origin: string,
) {
  const { subject, destination, identity, content } = fact;
  const rows = fact.type === 'm.device_list_update'
    ? await db.query(
      'SELECT content FROM device_publications WHERE subject=? AND destination=? AND stream_id=? AND sent=1',
      [subject, destination, Number(identity)],
    )
    : fact.type === 'm.direct_to_device'
    ? await db.query(
      "SELECT payload AS content FROM edu_outbox WHERE destination=? AND source=? AND edu_type=? AND state='sent'",
      [destination, `tenant:${origin}:to-device:${identity}`, fact.type],
    )
    : [];
  return rows.some((row) =>
    canonicalJson(JSON.parse(String(row.content))) === canonicalJson(content)
  );
}

async function frozenEduProof(
  db: CapturedQuery,
  fact: Omit<Coverage, 'proved'>,
  sources: unknown,
) {
  if (typeof sources !== 'string') return false;
  const rows = await db.query(
    'SELECT payload FROM edu_outbox WHERE destination=? AND edu_type=? AND source=json_extract(?,?)',
    [fact.destination, fact.type, sources, `$[${fact.ordinal}]`],
  );
  // The ordinary sender places reliable sources first, then appends extras.
  // This is an ordinal lookup in the exact batch, not a search by payload.
  return rows.some((row) =>
    canonicalJson(JSON.parse(String(row.payload))) ===
      canonicalJson(fact.content)
  );
}

async function survivingEduProof(tx: Conn, retired: string, fact: Coverage) {
  const [batch] = await tx.query(
    `SELECT b.edu_sources FROM federation_batches b JOIN facade_egress e
     ON b.destination=e.destination AND b.txn_id=e.txn_id AND b.body=e.body
     WHERE e.destination=? AND e.txn_id=? AND e.body=? AND e.pairing=? AND e.result_json IS NOT NULL`,
    [fact.destination, fact.txnId, fact.body, retired],
  );
  return await frozenEduProof(tx, fact, batch?.edu_sources);
}

export async function reconcileEduCoverage(
  tx: Conn,
  replacement: string,
  retired: string,
  origin: string,
  facts: readonly Coverage[],
  alreadyRetried = false,
) {
  const destinations = new Set<string>();
  for (const fact of facts) {
    const { destination, txnId, ordinal, type, subject, identity, content } =
      fact;
    const proved = fact.proved || await nativeEduProof(tx, fact, origin) ||
      await survivingEduProof(tx, retired, fact);
    const inserted = await tx.execute(
      'INSERT INTO facade_restore_edu_coverage VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING',
      [
        replacement,
        destination,
        txnId,
        ordinal,
        type,
        subject,
        identity,
        proved ? 'proved' : 'unknown',
      ],
    );
    // The uncertain transaction itself already retried its exact wire work.
    // An unknown native mapping is not a reason to issue a second retry.
    if (!inserted || proved || alreadyRetried) continue;
    destinations.add(destination);
    if (type === 'm.signing_key_update') {
      await enqueueCurrentSigning(tx, replacement, destination, subject);
    } else {
      await enqueueEdu(
        tx,
        'retained-edu:' +
          JSON.stringify([replacement, type, subject, identity]),
        destination,
        type,
        content,
      );
    }
  }
  return [...destinations];
}
