// Exact tenant-owned application evidence bridges owner commit -> journal ACK.
// It permits only completion of that immutable record, never new link work.
import { canonicalJson } from '#engine/canonical.ts';
import { LinkError, type LinkRecord } from '#engine/facade/protocol.ts';
import type { Conn, Database } from '#engine/store/db.ts';
import { pendingTenantProjection } from './hooks.ts';

export const LINK_APPLICATIONS_SQL = `
CREATE TABLE facade_link_applications(peer TEXT NOT NULL,source TEXT NOT NULL,incarnation TEXT NOT NULL,stream TEXT NOT NULL,sequence INTEGER NOT NULL,hash TEXT NOT NULL,result_json TEXT NOT NULL,PRIMARY KEY(peer,source,incarnation,stream,sequence));
`;

// NULL distinguishes old evidence from a receipt that deliberately owns no
// projection. Keep the upgrade's older pending cut for local capture witnesses
// that did not exist before this metadata was introduced.
export const LINK_APPLICATION_PROJECTION_SQL = `
ALTER TABLE facade_link_applications ADD COLUMN projection_revision INTEGER;
INSERT INTO counters(name,value) SELECT 'facade_projection_legacy',value FROM counters WHERE name='projection_pending';
`;

export type LinkApplicationIdentity = Pick<
  LinkRecord,
  'source' | 'incarnation' | 'stream' | 'sequence' | 'hash'
>;

function key(peer: string, record: LinkApplicationIdentity) {
  return [
    peer,
    record.source,
    record.incarnation,
    record.stream,
    record.sequence,
  ];
}

type Outcome<T> = { result: T; projectionRevision?: number };
type Applied<T> = { result: T; projectionRevision: number };

declare const settled: unique symbol;
class SettledReceipt<T> {
  declare private readonly [settled]: T;
}
export type TenantLinkReceipt<T = unknown> = SettledReceipt<T>;

const receipts = new WeakMap<object, {
  tenant: Database;
  peer: string;
  record: LinkApplicationIdentity;
  application: Applied<unknown>;
}>();

function captureIdentity(
  record: LinkApplicationIdentity,
): LinkApplicationIdentity {
  const { source, incarnation, stream, sequence, hash } = record;
  return { source, incarnation, stream, sequence, hash };
}

function issueReceipt<T>(
  tenant: Database,
  peer: string,
  record: LinkApplicationIdentity,
  application: Applied<T>,
): TenantLinkReceipt<T> {
  const receipt = new SettledReceipt<T>();
  Object.freeze(receipt);
  receipts.set(receipt, {
    tenant,
    peer,
    record,
    application: structuredClone(application),
  });
  return receipt;
}

/** Evidence discharges only the exact record at the captured tenant owner.
 * The Database handle pins its file incarnation; a path alone cannot do so. */
export function matchLinkApplication<T>(
  tenant: Database,
  peer: string,
  record: LinkApplicationIdentity,
  receipt: TenantLinkReceipt<T>,
): Applied<T> {
  const evidence = receipts.get(receipt);
  if (
    !evidence || evidence.tenant !== tenant || evidence.peer !== peer ||
    evidence.record.source !== record.source ||
    evidence.record.incarnation !== record.incarnation ||
    evidence.record.stream !== record.stream ||
    evidence.record.sequence !== record.sequence ||
    evidence.record.hash !== record.hash
  ) {
    throw new LinkError(
      'LINK_DIVERGED',
      'tenant application receipt differs from exact record',
    );
  }
  return structuredClone(evidence.application) as Applied<T>;
}

/** Exact replay never performs current admission. Resolve legacy projection
 * debt in the same snapshot as the row, before issuing a receipt. */
export async function readLinkApplication(
  tenant: Database,
  peer: string,
  record: LinkApplicationIdentity,
): Promise<TenantLinkReceipt | null> {
  const identity = captureIdentity(record);
  const application = await tenant.tx(async (conn) => {
    const prior = await linkApplication(conn, peer, identity);
    if (!prior) return null;
    return {
      result: prior.result,
      projectionRevision: await linkApplicationProjection(conn, prior),
    };
  });
  return application && issueReceipt(tenant, peer, identity, application);
}

/** Keep legacy same-file admission before the replay lookup. Transaction bodies
 * carry attempt-local data only; even a final native refusal issues no receipt. */
export async function commitLinkApplication<T, Effect = never>(
  tenant: Database,
  peer: string,
  record: LinkApplicationIdentity,
  apply: (conn: Conn) => Promise<Outcome<T> & { effect?: Effect }>,
  options: {
    admit?: (conn: Conn) => Promise<void>;
    legacyCapture?: boolean;
    committed?: (effect: Effect) => void;
  } = {},
): Promise<TenantLinkReceipt<T>> {
  const identity = captureIdentity(record);
  const { admit, legacyCapture } = options;
  const { application, effect } = await tenant.tx(async (conn) => {
    if (admit) await admit(conn);
    let effect: Effect | undefined;
    const application = await applyLinkApplication(
      conn,
      peer,
      identity,
      async function applyWithEffect() {
        const outcome = await apply(conn);
        effect = outcome.effect;
        return outcome;
      },
      legacyCapture,
    );
    return { application, effect };
  });
  if (effect !== undefined) options.committed?.(effect);
  return issueReceipt(tenant, peer, identity, application);
}

/** Local source capture can be explicitly empty, and leaves no durable result
 * in that case. This is attempt data, never permission to finish a link stage. */
export function captureLinkApplication<T>(
  conn: Conn,
  record: LinkApplicationIdentity,
  capture: () => Promise<Outcome<T> & { retain?: boolean }>,
): Promise<Applied<T>> {
  return applyLinkApplication(conn, 'local', record, capture, true);
}

async function linkApplication(
  conn: Conn,
  peer: string,
  record: LinkApplicationIdentity,
): Promise<Outcome<unknown> | null> {
  const [row] = await conn.query(
    'SELECT hash,result_json,projection_revision FROM facade_link_applications WHERE peer=? AND source=? AND incarnation=? AND stream=? AND sequence=?',
    key(peer, record),
  );
  if (!row) return null;
  if (row.hash !== record.hash) {
    throw new LinkError('LINK_DIVERGED', 'changed tenant application record');
  }
  return {
    result: JSON.parse(String(row.result_json)),
    ...(row.projection_revision === null
      ? {}
      : { projectionRevision: Number(row.projection_revision) }),
  };
}

/** Replay owns its committed cut, not whatever another mutation owes now.
 * Metadata-absent evidence is deliberately conservative. */
async function linkApplicationProjection(
  conn: Conn,
  application: { projectionRevision?: number },
): Promise<number> {
  return application.projectionRevision ?? await pendingTenantProjection(conn);
}

/** The tenant transaction owns state, semantic result, publication hints and
 * completion together. Local ingress/capture uses its durable operation/cut
 * identity at this same boundary, so a crash cannot lose an earlier obligation. */
async function applyLinkApplication<T>(
  conn: Conn,
  peer: string,
  record: LinkApplicationIdentity,
  apply: () => Promise<Outcome<T> & { retain?: boolean }>,
  legacyCapture = false,
): Promise<Applied<T>> {
  const prior = await linkApplication(conn, peer, record);
  if (prior) {
    return {
      result: prior.result as T,
      projectionRevision: await linkApplicationProjection(conn, prior),
    };
  }
  const before = await pendingTenantProjection(conn);
  const applied = await apply();
  const pending = await pendingTenantProjection(conn);
  const [legacy] = legacyCapture
    ? await conn.query(
      "SELECT value FROM counters WHERE name='facade_projection_legacy'",
    )
    : [];
  const projectionRevision = Math.max(
    applied.projectionRevision ?? (pending !== before ? pending : 0),
    Number(legacy?.value ?? 0),
  );
  // Projection debt is independently durable in the tenant counters. It must
  // not turn an explicitly empty capture into a completed result: that capture
  // identity remains current until actual source work advances its export cut.
  if (applied.retain !== false) {
    await retainLinkApplication(
      conn,
      peer,
      record,
      applied.result,
      projectionRevision,
    );
  }
  return { result: applied.result, projectionRevision };
}

async function retainLinkApplication(
  conn: Conn,
  peer: string,
  record: LinkApplicationIdentity,
  result: unknown,
  projectionRevision?: number,
): Promise<void> {
  const prior = await linkApplication(conn, peer, record);
  if (prior) {
    if (
      canonicalJson(prior.result) !== canonicalJson(result) ||
      prior.projectionRevision !== projectionRevision
    ) {
      throw new LinkError('LINK_DIVERGED', 'changed tenant application result');
    }
    return;
  }
  await conn.execute(
    'INSERT INTO facade_link_applications(peer,source,incarnation,stream,sequence,hash,result_json,projection_revision) VALUES(?,?,?,?,?,?,?,?)',
    [
      ...key(peer, record),
      record.hash,
      canonicalJson(result),
      projectionRevision ?? null,
    ],
  );
}
