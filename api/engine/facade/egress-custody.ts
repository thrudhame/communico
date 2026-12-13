// The retained owner-control suffix projects the old lane's destination cut.
// The cut marker and holds are local to the grant which consumed that suffix.
import { canonicalJson } from '#engine/canonical.ts';
import { createHash } from 'node:crypto';
import type { Conn } from '#engine/store/db.ts';
import type { CapturedQuery } from '#engine/store/inspect.ts';
import { appendRecord } from './journal.ts';
import {
  type Cut,
  LinkError,
  type LinkRecord,
  object,
  RETAINED_CUSTODY_CAPABILITY,
  text,
} from './protocol.ts';
import type { LocalManifestEntry } from './restore-log.ts';

export const EGRESS_CUSTODY_CUT_SQL = `
CREATE TABLE facade_egress_custody_cuts(pairing TEXT PRIMARY KEY NOT NULL,retired TEXT NOT NULL,destinations TEXT NOT NULL,archive_obligations TEXT NOT NULL);
`;

export const EGRESS_CONTROL_HEAD_SQL = `
CREATE TABLE facade_egress_control_heads(pairing TEXT PRIMARY KEY NOT NULL,sequence INTEGER NOT NULL,hash TEXT NOT NULL,required INTEGER NOT NULL DEFAULT 0);
`;

export const EGRESS_CUSTODY_PUBLICATION_SQL =
  `ALTER TABLE facade_egress_custody_cuts ADD COLUMN published INTEGER NOT NULL DEFAULT 1;`;

/** Stage the authenticated head along with initial control or its retained
 * suffix. Ordinary control application installs the requirement. */
export function stageOwnerControlHead(
  records: readonly LinkRecord[],
  announced: Cut | undefined,
  retained: boolean,
) {
  const control = records.find((record) =>
    record.stream === 'owner-control' && record.type === 'owner-control' &&
    (record.sequence === 1 ||
      (retained && record.version === RETAINED_CUSTODY_CAPABILITY.version))
  );
  if (!control) return undefined;
  const head = retained && announced ? announced : control;
  if (head.sequence === control.sequence && head.hash !== control.hash) {
    throw new LinkError('LINK_DIVERGED', 'announced owner control differs');
  }
  return async function stageControlHead(conn: Conn) {
    // Once the destination set is known, only those destinations wait for
    // settlement. A later head must not suspend unrelated sends again.
    if (retained && await custodyCut(conn, control.incarnation)) return;
    await conn.execute(
      `INSERT INTO facade_egress_control_heads(pairing,sequence,hash,required)
       VALUES(?,?,?,COALESCE((SELECT applied>=1 FROM facade_streams WHERE peer='home' AND direction='in' AND source='home' AND incarnation=? AND stream='owner-control'),0))
       ON CONFLICT(pairing) DO UPDATE SET sequence=excluded.sequence,hash=excluded.hash
       WHERE excluded.sequence>facade_egress_control_heads.sequence`,
      [control.incarnation, head.sequence, head.hash, control.incarnation],
    );
  };
}

export async function applyOwnerControlHead(conn: Conn, pairing: string) {
  await conn.execute(
    'UPDATE facade_egress_control_heads SET required=1 WHERE pairing=?',
    [pairing],
  );
}

type CustodyEnvelope = {
  destination: string;
  txnId: string;
  body: string | null;
  mode: string;
};
type CustodyFact = {
  destination: string;
  txnId: string;
  digest: string | null;
  mode: string;
};
type LocalCustodyMember = Extract<LocalManifestEntry, { family: 'egress' }>;
type PendingCustody = CustodyFact | LocalCustodyMember;

function isLocalCustodyMember(
  fact: PendingCustody,
): fact is LocalCustodyMember {
  return 'family' in fact && fact.family === 'egress';
}

export function custodyFact(
  { destination, txnId, body, mode }: CustodyEnvelope,
): CustodyFact {
  return {
    destination,
    txnId,
    digest: body === null
      ? null
      : createHash('sha256').update(body).digest('hex'),
    mode,
  };
}

type CustodyControl =
  | { kind: 'custody-cut'; retired: string; destinations: string[] }
  | { kind: 'custody-settled'; retired: string; destination: string };

function custodyControl(raw: unknown): CustodyControl {
  const input = object(raw);
  const retired = text(input.retired);
  if (input.kind === 'custody-settled') {
    return { kind: input.kind, retired, destination: text(input.destination) };
  }
  if (input.kind === 'custody-cut' && Array.isArray(input.destinations)) {
    const destinations = input.destinations.map(text);
    if (
      canonicalJson([...new Set(destinations)].sort()) ===
        canonicalJson(destinations)
    ) {
      return { kind: input.kind, retired, destinations };
    }
  }
  throw new LinkError(
    'LINK_BAD_RECORD',
    'invalid retired custody control',
    400,
  );
}

export async function custodyCut(conn: Pick<Conn, 'query'>, pairing: string) {
  const [row] = await conn.query(
    'SELECT retired,destinations,archive_obligations,published FROM facade_egress_custody_cuts WHERE pairing=?',
    [pairing],
  );
  const obligations = row
    ? JSON.parse(text(row.archive_obligations)) as PendingCustody[]
    : [];
  return row
    ? {
      retired: text(row.retired),
      destinations: JSON.parse(text(row.destinations)) as string[],
      archive: obligations.filter(function archivedFact(
        fact,
      ): fact is CustodyFact {
        return !isLocalCustodyMember(fact);
      }),
      local: obligations.filter(isLocalCustodyMember),
      published: row.published === 1,
    }
    : null;
}

export async function requireLocalCustodyCut(
  conn: Conn,
  pairing: string,
  destination: string,
  requireControl = false,
) {
  const cut = await custodyCut(conn, pairing);
  const [head] = await conn.query(
    `SELECT h.sequence,h.hash,h.required,s.applied,s.applied_hash FROM facade_egress_control_heads h
     JOIN facade_streams s ON s.peer='home' AND s.direction='in' AND s.source='home'
       AND s.incarnation=h.pairing AND s.stream='owner-control' WHERE h.pairing=?`,
    [pairing],
  );
  if (
    (head
      ? head.required !== 1 || Number(head.applied) < Number(head.sequence) ||
        (head.applied === head.sequence && head.applied_hash !== head.hash)
      : requireControl && !cut && !(await conn.query(
        "SELECT 1 FROM facade_streams WHERE peer='home' AND direction='in' AND source='home' AND incarnation=? AND stream='owner-control' AND applied>=1",
        [pairing],
      )).length) || cut?.destinations.includes(destination)
  ) {
    throw new LinkError(
      'LINK_UNAVAILABLE',
      'egress awaits retired destination custody',
      503,
    );
  }
}

async function putCut(
  conn: Conn,
  pairing: string,
  retired: string,
  destinations: string[],
  archive: CustodyFact[] = [],
  published = true,
  local: LocalCustodyMember[] = [],
) {
  await conn.execute(
    'INSERT INTO facade_egress_custody_cuts(pairing,retired,destinations,archive_obligations,published) VALUES(?,?,?,?,?) ON CONFLICT(pairing) DO UPDATE SET destinations=excluded.destinations,archive_obligations=excluded.archive_obligations,published=excluded.published',
    [
      pairing,
      retired,
      canonicalJson(destinations),
      canonicalJson([...archive, ...local]),
      published ? 1 : 0,
    ],
  );
}

/** Extend the verified archive cut before owner control can publish it. */
export async function captureSealedLocalCustody(
  conn: Conn,
  pairing: string,
  retired: string,
  manifest: LocalManifestEntry[],
) {
  const inherited = (await custodyCut(conn, retired))?.local ?? [];
  const current = manifest.filter(function localMember(
    fact,
  ): fact is LocalCustodyMember {
    return fact.family === 'egress';
  });
  // An empty new seal does not settle the previous replacement's work.
  // Keep the original member unchanged; replay must still prove its lineage.
  const pending = [...inherited, ...current];
  if (!pending.length) return;
  const cut = await custodyCut(conn, pairing);
  if (!cut || cut.retired !== retired || cut.published) {
    throw new LinkError('LINK_DIVERGED', 'sealed custody requires a bound cut');
  }
  await putCut(
    conn,
    pairing,
    retired,
    [
      ...new Set([
        ...cut.destinations,
        ...pending.map(function destination(fact) {
          return fact.destination;
        }),
      ]),
    ].sort(),
    cut.archive,
    false,
    pending,
  );
}

/** The cut is in owner order: older exact archive/home sends may still run,
 * but only the first local member may settle before ordinary work resumes. */
export async function requireLocalCustodyTurn(
  conn: Conn,
  pairing: string,
  member: LocalCustodyMember,
) {
  const cut = await custodyCut(conn, pairing);
  if (!cut?.published) throw custodyPending();
  const exact = canonicalJson(member);
  const lane = cut.local.filter(function sameDestination(fact) {
    return fact.destination === member.destination;
  });
  if (
    !lane.some(function sameMember(fact) {
      return canonicalJson(fact) === exact;
    })
  ) {
    throw new LinkError(
      'LINK_DIVERGED',
      'exact sealed custody hold is missing',
    );
  }
  if (canonicalJson(lane[0]) !== exact) throw custodyPending();
  // Recording a verdict already obtained in local mode does not use the
  // wire. The older lane remains held when the known result is applied.
  if (
    member.unsettled && (
      cut.archive.some(function olderArchive(fact) {
        return fact.destination === member.destination;
      }) ||
      (await pendingHomeCustody(conn, cut.retired)).includes(member.destination)
    )
  ) throw custodyPending();
}

function custodyPending() {
  return new LinkError(
    'LINK_UNAVAILABLE',
    'egress awaits its destination owner',
    503,
  );
}

function appendCustodyControl(
  conn: Conn,
  peer: string,
  pairing: string,
  payload: CustodyControl,
) {
  return appendRecord(conn, peer, {
    ...RETAINED_CUSTODY_CAPABILITY,
    source: 'home',
    incarnation: pairing,
    stream: 'owner-control',
    operationId: payload.kind === 'custody-cut'
      ? `owner-control:${pairing}:custody-cut`
      : `owner-control:${pairing}:custody-settled:${payload.destination}`,
    payload,
  });
}

export async function publishCustodyCut(
  conn: Conn,
  peer: string,
  pairing: string,
  retired: string,
  destinations: readonly string[],
  archive: readonly CustodyEnvelope[],
) {
  if (await custodyCut(conn, pairing)) return;
  const exact = [
    ...new Set([...destinations, ...archive.map((item) => item.destination)]),
  ].sort();
  await appendCustodyControl(conn, peer, pairing, {
    kind: 'custody-cut',
    retired,
    destinations: exact,
  });
  await putCut(conn, pairing, retired, exact, archive.map(custodyFact));
}

export async function publishBoundCustodyCut(
  conn: Conn,
  peer: string,
  pairing: string,
) {
  const cut = await custodyCut(conn, pairing);
  if (!cut || cut.published) return [];
  await appendCustodyControl(conn, peer, pairing, {
    kind: 'custody-cut',
    retired: cut.retired,
    destinations: cut.destinations,
  });
  await putCut(
    conn,
    pairing,
    cut.retired,
    cut.destinations,
    cut.archive,
    true,
    cut.local,
  );
  return cut.destinations;
}

export function readArchivedCustody(db: CapturedQuery, retired: string) {
  return db.query(
    'SELECT destination,txn_id,body,mode,fence,result_json FROM facade_egress WHERE pairing=?',
    [retired],
  );
}

/** The bound archive can supply an original verdict without a replacement
 * proposal. The exact old fence and immutable envelope still own the receipt. */
export async function retainArchiveVerdict(
  conn: Conn,
  retired: string,
  fact: { destination: string; txnId: string; body: string; mode: string },
  fence: string,
  result: string,
) {
  return await conn.execute(
    `INSERT INTO facade_egress(destination,txn_id,body,mode,pairing,fence,result_json)
     VALUES(?,?,?,?,?,?,?) ON CONFLICT(destination,txn_id) DO UPDATE SET result_json=excluded.result_json
     WHERE facade_egress.pairing=excluded.pairing AND facade_egress.mode=excluded.mode
       AND facade_egress.body=excluded.body AND facade_egress.fence=excluded.fence
       AND (facade_egress.result_json IS NULL OR facade_egress.result_json=excluded.result_json)`,
    [
      fact.destination,
      fact.txnId,
      fact.body,
      fact.mode,
      retired,
      fence,
      result,
    ],
  ) === 1;
}

export async function captureBoundCustody(
  conn: Conn,
  pairing: string,
  retired: string,
  custody: Awaited<ReturnType<typeof readArchivedCustody>>,
) {
  const pendingArchive: CustodyFact[] = [];
  for (const row of custody) {
    const fact = {
      destination: text(row.destination),
      txnId: text(row.txn_id),
      // A surviving fence can outlive its body. Keep that destination held.
      body: row.body === '' ? null : text(row.body),
      mode: text(row.mode),
    };
    if (
      fact.body && row.result_json !== null &&
      await retainArchiveVerdict(
        conn,
        retired,
        { ...fact, body: fact.body },
        text(row.fence),
        text(row.result_json),
      )
    ) continue;
    if (
      !(await conn.query(
        'SELECT 1 FROM facade_egress WHERE destination=? AND txn_id=? AND body=? AND mode=? AND pairing=? AND result_json IS NOT NULL',
        [fact.destination, fact.txnId, fact.body, fact.mode, retired],
      )).length
    ) pendingArchive.push(custodyFact(fact));
  }
  const destinations = [
    ...new Set([
      ...await pendingHomeCustody(conn, retired),
      ...pendingArchive.map((fact) => fact.destination),
    ]),
  ].sort();
  await putCut(conn, pairing, retired, destinations, pendingArchive, false);
}

export async function pendingHomeCustody(
  conn: Pick<Conn, 'query'>,
  retired: string,
) {
  return (await conn.query(
    `SELECT destination FROM facade_egress WHERE pairing=? AND result_json IS NULL
     UNION SELECT r.destination FROM facade_egress_routes r JOIN federation_batches b ON b.destination=r.destination
      WHERE r.pairing=? AND EXISTS (SELECT 1 FROM facade_records j WHERE j.peer=r.peer AND j.direction='out' AND j.source='home' AND j.incarnation=r.pairing AND j.operation_id='egress:propose:'||json_array(b.destination,b.txn_id))
      AND NOT EXISTS (SELECT 1 FROM facade_egress e WHERE e.destination=b.destination AND e.txn_id=b.txn_id AND e.pairing=r.pairing AND e.body=b.body AND e.result_json IS NOT NULL)`,
    [retired, retired],
  )).map((row) => text(row.destination));
}

/** A restore is clear relative to its cut, not to possible later sends by
 * the lost installation. Keep unfinished work and missing envelope bodies
 * at their original owner; local mode never runs archived queues. */
export async function archivedHeldDestinations(
  db: CapturedQuery,
  retired: string,
) {
  const held = new Set(await pendingHomeCustody(db, retired));
  for (const row of await readArchivedCustody(db, retired)) {
    if (row.body === '' || row.result_json === null) {
      held.add(text(row.destination));
    }
  }
  // The retired local view may have reached the peer without writing an
  // ordinary egress receipt (or preserving a frozen batch in this backup).
  // Its unsettled custody survives as an inherited log entry.
  for (
    const row of await db.query(
      `SELECT destination FROM federation_batches
      UNION SELECT destination FROM outbox WHERE state!='sent'
      UNION SELECT destination FROM edu_outbox WHERE state!='sent'
      UNION SELECT destination FROM federation_invite_attempts WHERE status='pending'
      UNION SELECT resource FROM facade_restore_entries WHERE provenance='local' AND family='egress'
        AND json_type(locator_json,'$.custody.verdict')='null'
        AND COALESCE(json_extract(result_json,'$.disposition'),'') NOT IN ('known','applied','terminal')`,
    )
  ) held.add(text(row.destination));
  return held;
}

export async function publishCustodySettlement(
  conn: Conn,
  peer: string,
  pairing: string,
  retired: string,
  envelope: CustodyEnvelope,
) {
  const { destination } = envelope;
  const cut = await custodyCut(conn, pairing);
  if (cut?.retired !== retired || !cut.destinations.includes(destination)) {
    return { settled: true };
  }
  const settled = canonicalJson(custodyFact(envelope));
  const stillOwed = cut.archive.filter((fact) =>
    canonicalJson(fact) !== settled
  );
  return await settleCustodyDestination(
    conn,
    peer,
    pairing,
    cut,
    destination,
    stillOwed,
    cut.local,
  );
}

export async function publishLocalCustodySettlement(
  conn: Conn,
  peer: string,
  pairing: string,
  member: LocalCustodyMember,
) {
  const cut = await custodyCut(conn, pairing);
  const exact = canonicalJson(member);
  const local = cut?.local.filter(function otherLocalMember(fact) {
    return canonicalJson(fact) !== exact;
  });
  if (
    !cut || !local || local.length + 1 !== cut.local.length ||
    !cut.destinations.includes(member.destination)
  ) {
    throw new LinkError(
      'LINK_DIVERGED',
      'exact sealed custody hold is missing',
    );
  }
  return await settleCustodyDestination(
    conn,
    peer,
    pairing,
    cut,
    member.destination,
    cut.archive,
    local,
  );
}

async function settleCustodyDestination(
  conn: Conn,
  peer: string,
  pairing: string,
  cut: NonNullable<Awaited<ReturnType<typeof custodyCut>>>,
  destination: string,
  archive: CustodyFact[],
  local: LocalCustodyMember[],
) {
  const { retired } = cut;
  if (
    archive.some((fact) => fact.destination === destination) ||
    local.some((fact) => fact.destination === destination) ||
    (await pendingHomeCustody(conn, retired)).includes(destination)
  ) {
    await putCut(
      conn,
      pairing,
      retired,
      cut.destinations,
      archive,
      cut.published,
      local,
    );
    return { settled: false };
  }
  const record = cut.published
    ? await appendCustodyControl(conn, peer, pairing, {
      kind: 'custody-settled',
      retired,
      destination,
    })
    : undefined;
  await putCut(
    conn,
    pairing,
    retired,
    cut.destinations.filter((pending) => pending !== destination),
    archive,
    cut.published,
    local,
  );
  return { settled: true, record };
}

export async function applyCustodyControl(
  conn: Conn,
  pairing: string,
  record: LinkRecord,
) {
  const [head] = await conn.query(
    'SELECT hash FROM facade_egress_control_heads WHERE pairing=? AND sequence=?',
    [pairing, record.sequence],
  );
  if (head && head.hash !== record.hash) {
    throw new LinkError('LINK_DIVERGED', 'announced owner control differs');
  }
  const control = custodyControl(record.payload);
  const cut = await custodyCut(conn, pairing);
  const [activation] = await conn.query(
    'SELECT 1 FROM facade_owner_activation WHERE pairing=?',
    [pairing],
  );
  if (!activation || control.retired === pairing) {
    throw new LinkError(
      'LINK_DIVERGED',
      'retired custody requires ordinary owner control',
    );
  }
  if (control.kind === 'custody-cut' && !cut) {
    await putCut(conn, pairing, control.retired, control.destinations);
  } else if (
    control.kind === 'custody-settled' &&
    cut?.retired === control.retired &&
    cut.destinations.includes(control.destination)
  ) {
    await putCut(
      conn,
      pairing,
      control.retired,
      cut.destinations.filter((pending) => pending !== control.destination),
    );
  } else {
    throw new LinkError(
      'LINK_DIVERGED',
      'retired custody control differs from applied cut',
    );
  }
  return {};
}
