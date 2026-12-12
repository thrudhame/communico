import { canonicalJson } from '#engine/canonical.ts';
import type { Conn } from '#engine/store/db.ts';
import type { ReplayResult } from './restore-log.ts';
import { type LinkRecord, object } from './protocol.ts';

export const DEFERRED_RESULTS_SQL = `
CREATE TABLE facade_restore_deferred_results(
  peer TEXT NOT NULL, source TEXT NOT NULL, incarnation TEXT NOT NULL,
  stream TEXT NOT NULL, sequence INTEGER NOT NULL, hash TEXT NOT NULL,
  owner TEXT NOT NULL, native_id TEXT NOT NULL, final_json TEXT,
  delivered INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(peer,source,incarnation,stream,sequence)
);
CREATE INDEX facade_restore_deferred_owner ON facade_restore_deferred_results(owner,native_id) WHERE final_json IS NULL;
CREATE INDEX facade_restore_deferred_delivery ON facade_restore_deferred_results(peer,source,incarnation,stream,sequence) WHERE delivered=0 AND final_json IS NOT NULL;
`;

/** Tenant cuts can project in an order different from their journal positions. */
export const TENANT_DEFERRED_RESULTS_SQL = DEFERRED_RESULTS_SQL + `
ALTER TABLE facade_restore_deferred_results ADD COLUMN final_order INTEGER;
`;

export function isPairedBackupCut(operation: Record<string, unknown>) {
  if (
    operation.kind !== 'backup-delta' ||
    typeof operation.semanticKey !== 'string'
  ) return false;
  const key: unknown = JSON.parse(operation.semanticKey);
  return Array.isArray(key) && key.length === 5;
}

/** Enlist alongside the durable native debt and its waiting transport ACK. */
export async function deferRestoreResult(
  conn: Conn,
  peer: string,
  record: LinkRecord,
  owner: string,
  nativeId: string,
) {
  await conn.execute(
    'INSERT INTO facade_restore_deferred_results(peer,source,incarnation,stream,sequence,hash,owner,native_id) VALUES(?,?,?,?,?,?,?,?)',
    [
      peer,
      record.source,
      record.incarnation,
      record.stream,
      record.sequence,
      record.hash,
      owner,
      nativeId,
    ],
  );
}

/** The native projection commits this receipt in the same transaction. */
export async function settleDeferredRestoreResult(
  conn: Conn,
  owner: string,
  nativeId: string,
  result: ReplayResult & { disposition: 'applied' | 'refused' | 'terminal' },
  nextOrder?: () => Promise<number>,
) {
  const changed = await conn.execute(
    'UPDATE facade_restore_deferred_results SET final_json=? WHERE owner=? AND native_id=? AND final_json IS NULL',
    [canonicalJson(result), owner, nativeId],
  );
  if (changed && nextOrder) {
    await conn.execute(
      'UPDATE facade_restore_deferred_results SET final_order=? WHERE owner=? AND native_id=? AND final_order IS NULL',
      [await nextOrder(), owner, nativeId],
    );
  }
}

/** Only a waiting retained outcome can advance to a later final receipt. */
export function deferredResultTransition(previous: string, next: unknown) {
  const prior: unknown = JSON.parse(previous);
  if (
    prior === null || typeof prior !== 'object' || Array.isArray(prior) ||
    object(prior).disposition !== 'waiting'
  ) return false;
  if (next === null || typeof next !== 'object' || Array.isArray(next)) {
    return false;
  }
  const disposition = object(next).disposition;
  return disposition === 'applied' || disposition === 'terminal' ||
    disposition === 'refused';
}
