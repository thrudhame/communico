// The retained owner-control suffix projects the old lane's destination cut.
// The cut marker and holds are local to the grant which consumed that suffix.
import { canonicalJson } from '#engine/canonical.ts';
import { createHash } from 'node:crypto';
import type { Conn } from '#engine/store/db.ts';
import { appendRecord } from './journal.ts';
import {
  LinkError,
  object,
  RETAINED_CUSTODY_CAPABILITY,
  text,
} from './protocol.ts';

export const EGRESS_CUSTODY_CUT_SQL = `
CREATE TABLE facade_egress_custody_cuts(pairing TEXT PRIMARY KEY NOT NULL,retired TEXT NOT NULL,destinations TEXT NOT NULL,archive_obligations TEXT NOT NULL);
`;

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
    'SELECT retired,destinations,archive_obligations FROM facade_egress_custody_cuts WHERE pairing=?',
    [pairing],
  );
  return row
    ? {
      retired: text(row.retired),
      destinations: JSON.parse(text(row.destinations)) as string[],
      archive: JSON.parse(text(row.archive_obligations)) as CustodyFact[],
    }
    : null;
}

export async function requireLocalCustodyCut(
  conn: Conn,
  pairing: string,
  destination: string,
) {
  const cut = await custodyCut(conn, pairing);
  if (
    cut
      ? cut.destinations.includes(destination)
      : (await conn.query('SELECT 1 FROM facade_restore_log')).length !== 0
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
) {
  await conn.execute(
    'INSERT INTO facade_egress_custody_cuts VALUES(?,?,?,?) ON CONFLICT(pairing) DO UPDATE SET destinations=excluded.destinations,archive_obligations=excluded.archive_obligations',
    [pairing, retired, canonicalJson(destinations), canonicalJson(archive)],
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

export async function pendingHomeCustody(conn: Conn, retired: string) {
  return (await conn.query(
    `SELECT destination FROM facade_egress WHERE pairing=? AND result_json IS NULL
     UNION SELECT r.destination FROM facade_egress_routes r JOIN federation_batches b ON b.destination=r.destination
      WHERE r.pairing=? AND EXISTS (SELECT 1 FROM facade_records j WHERE j.peer=r.peer AND j.direction='out' AND j.source='home' AND j.incarnation=r.pairing AND j.operation_id='egress:propose:'||json_array(b.destination,b.txn_id))
      AND NOT EXISTS (SELECT 1 FROM facade_egress e WHERE e.destination=b.destination AND e.txn_id=b.txn_id AND e.pairing=r.pairing AND e.body=b.body AND e.result_json IS NOT NULL)`,
    [retired, retired],
  )).map((row) => text(row.destination));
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
    return true;
  }
  const settled = canonicalJson(custodyFact(envelope));
  const stillOwed = cut.archive.filter((fact) =>
    canonicalJson(fact) !== settled
  );
  if (
    stillOwed.some((fact) => fact.destination === destination) ||
    (await pendingHomeCustody(conn, retired)).includes(destination)
  ) {
    await putCut(conn, pairing, retired, cut.destinations, stillOwed);
    return false;
  }
  await appendCustodyControl(conn, peer, pairing, {
    kind: 'custody-settled',
    retired,
    destination,
  });
  await putCut(
    conn,
    pairing,
    retired,
    cut.destinations.filter((pending) => pending !== destination),
    stillOwed,
  );
  return true;
}

export async function applyCustodyControl(
  conn: Conn,
  pairing: string,
  raw: unknown,
) {
  const control = custodyControl(raw);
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
