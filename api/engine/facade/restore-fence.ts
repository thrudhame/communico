// Monotonic authority watermarks fence restored Home and facade snapshots.
import type { Conn, Database } from '#engine/store/db.ts';
import { installDeviceWireLane } from '#engine/tenant/device-stream.ts';
import { burnAllPeerKeyShares } from '#engine/tenant/roaming-key-shares.ts';
import { LinkError } from './protocol.ts';

export type ObservedWireRange = {
  source: string;
  incarnation: string;
  firstId: number;
  lastId: number;
};
export type ObservedPeerAuthority = {
  pairing?: string;
  revision: number;
  authorityGeneration: number;
  wireRanges: readonly ObservedWireRange[];
};

function nonnegative(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new LinkError('LINK_DIVERGED', `invalid ${label}`);
  }
  return value;
}

export async function readAuthorityGeneration(
  db: Pick<Database, 'query'>,
): Promise<number> {
  const [row] = await db.query(
    'SELECT generation FROM facade_authority_generation WHERE singleton=1',
  );
  return row ? nonnegative(Number(row.generation), 'authority generation') : 0;
}

export async function readConfirmedPeerGeneration(
  db: Pick<Database, 'query'>,
  pairing: string,
): Promise<number | undefined> {
  const [row] = await db.query(
    'SELECT generation FROM facade_peer_generations WHERE pairing=?',
    [pairing],
  );
  return row
    ? nonnegative(Number(row.generation), 'confirmed peer generation')
    : undefined;
}

export async function recordConfirmedPeerGeneration(
  conn: Conn,
  pairing: string,
  generation: number,
  reconciledAfterRestore?: boolean,
): Promise<number> {
  nonnegative(generation, 'confirmed peer generation');
  const stored = await readConfirmedPeerGeneration(conn, pairing);
  if (stored !== undefined && stored > generation) {
    throw new LinkError('LINK_DIVERGED', 'facade snapshot rollback detected');
  }
  const pending = await homeRestoreReconcilePending(conn);
  const reconciled = reconciledAfterRestore !== undefined
    ? Number(reconciledAfterRestore)
    : Number(!pending);
  await conn.execute(
    `INSERT INTO facade_peer_generations(pairing,generation,reconciled_after_restore) VALUES(?,?,?)
     ON CONFLICT(pairing) DO UPDATE SET
       generation=excluded.generation,
       reconciled_after_restore=CASE
         WHEN ? THEN excluded.reconciled_after_restore
         ELSE facade_peer_generations.reconciled_after_restore
       END`,
    [
      pairing,
      generation,
      reconciled,
      Number(reconciledAfterRestore !== undefined),
    ],
  );
  return generation;
}

export async function homeRestoreReconcilePending(
  db: Pick<Database, 'query'>,
): Promise<boolean> {
  const [row] = await db.query(
    'SELECT reconcile_pending FROM facade_authority_generation WHERE singleton=1',
  );
  return row?.reconcile_pending === 1;
}

export async function assertHomeRestoreReconciled(
  db: Pick<Database, 'query'>,
): Promise<void> {
  if (await homeRestoreReconcilePending(db)) {
    throw new LinkError(
      'LINK_DIVERGED',
      'restored home awaiting surviving peer reconciliation',
      503,
    );
  }
}

export async function readObservedWireRanges(
  tenantDb: Pick<Database, 'query'>,
): Promise<ObservedWireRange[]> {
  return (await tenantDb.query(
    'SELECT source,incarnation,first_id,last_id FROM device_wire_ranges ORDER BY source,incarnation',
  )).map((row) => ({
    source: String(row.source),
    incarnation: String(row.incarnation),
    firstId: nonnegative(Number(row.first_id), 'wire range first ID'),
    lastId: nonnegative(Number(row.last_id), 'wire range last ID'),
  }));
}

export async function observeRestoredPeerHello(
  serverDb: Database,
  pairing: string,
  revision: number,
  authorityGeneration: number,
  tenantDb?: Database,
  wireRanges?: readonly ObservedWireRange[],
): Promise<void> {
  nonnegative(revision, 'observed peer revision');
  nonnegative(authorityGeneration, 'observed authority generation');
  if (wireRanges !== undefined) {
    for (const range of wireRanges) {
      if (!range.source || !range.incarnation) {
        throw new LinkError('LINK_DIVERGED', 'invalid observed wire range');
      }
      nonnegative(range.firstId, 'wire range first ID');
      nonnegative(range.lastId, 'wire range last ID');
      if (range.lastId < range.firstId) {
        throw new LinkError('LINK_DIVERGED', 'invalid observed wire range');
      }
    }
    if (tenantDb && wireRanges.length) {
      await tenantDb.tx(async (conn) => {
        for (const range of wireRanges) {
          await installDeviceWireLane(conn, range.source, range.incarnation, {
            offset: range.firstId,
            stride: 2,
            last: range.lastId,
          });
        }
      });
    }
  }
  const hasWireReport = wireRanges !== undefined;
  await serverDb.tx(async (conn) => {
    await conn.execute(
      'UPDATE facade_control SET revision=? WHERE singleton=1 AND revision<=?',
      [nonnegative(revision + 1, 'next control revision'), revision],
    );
    if (await readAuthorityGeneration(conn) <= authorityGeneration) {
      await advanceAuthorityGeneration(
        conn,
        nonnegative(authorityGeneration + 1, 'next authority generation'),
      );
    }
    await recordConfirmedPeerGeneration(
      conn,
      pairing,
      authorityGeneration,
      hasWireReport,
    );
    if (!hasWireReport) return;
    const missing = await conn.query(
      `SELECT 1 FROM facade_pairings p WHERE p.state='paired'
       AND NOT EXISTS(
         SELECT 1 FROM facade_peer_generations g
         WHERE g.pairing=p.id AND g.reconciled_after_restore=1
       ) LIMIT 1`,
    );
    if (!missing.length) {
      await conn.execute(
        'UPDATE facade_authority_generation SET reconcile_pending=0 WHERE singleton=1',
      );
    }
  });
}

/** Advance at least once and optionally past a confirmed external floor. */
export async function advanceAuthorityGeneration(
  conn: Conn,
  floor = 0,
): Promise<number> {
  nonnegative(floor, 'authority generation floor');
  const current = await readAuthorityGeneration(conn);
  const generation = nonnegative(
    Math.max(current + 1, floor),
    'next authority generation',
  );
  await conn.execute(
    `INSERT INTO facade_authority_generation(singleton,generation) VALUES(1,?)
     ON CONFLICT(singleton) DO UPDATE SET generation=excluded.generation`,
    [generation],
  );
  return generation;
}

function observationCeilings(observedPeers: readonly ObservedPeerAuthority[]) {
  let revision = 0;
  let generation = 0;
  for (const peer of observedPeers) {
    if (
      peer.pairing !== undefined &&
      (typeof peer.pairing !== 'string' || !peer.pairing)
    ) {
      throw new LinkError('LINK_DIVERGED', 'invalid observed peer pairing');
    }
    revision = Math.max(
      revision,
      nonnegative(peer.revision, 'observed peer revision'),
    );
    generation = Math.max(
      generation,
      nonnegative(peer.authorityGeneration, 'observed authority generation'),
    );
    for (const range of peer.wireRanges) {
      nonnegative(range.firstId, 'wire range first ID');
      nonnegative(range.lastId, 'wire range last ID');
      if (range.lastId < range.firstId) {
        throw new LinkError('LINK_DIVERGED', 'invalid observed wire range');
      }
    }
  }
  return { revision, generation };
}

/** Advance Home's control revision and authority generation past any surviving
 * peer observations inside an active server-DB restore transaction. */
export async function reconcileRestoredHomeServer(
  conn: Conn,
  observedPeers: readonly ObservedPeerAuthority[] = [],
): Promise<{ revision: number; generation: number }> {
  const observed = observationCeilings(observedPeers);
  const [control] = await conn.query(
    'SELECT revision FROM facade_control WHERE singleton=1',
  );
  const current = control
    ? nonnegative(Number(control.revision), 'control revision')
    : 0;
  const revision = nonnegative(
    Math.max(current + 1, observed.revision + 1),
    'next control revision',
  );
  await conn.execute(
    `INSERT INTO facade_control(singleton,revision) VALUES(1,?)
     ON CONFLICT(singleton) DO UPDATE SET revision=excluded.revision`,
    [revision],
  );
  const generation = await advanceAuthorityGeneration(
    conn,
    observed.generation + 1,
  );
  await conn.execute(
    'UPDATE facade_peer_generations SET reconciled_after_restore=0',
  );
  for (const peer of observedPeers) {
    if (peer.pairing) {
      await recordConfirmedPeerGeneration(
        conn,
        peer.pairing,
        peer.authorityGeneration,
        true,
      );
    }
  }
  const missing = await conn.query(
    `SELECT 1 FROM facade_pairings p WHERE p.state='paired'
     AND NOT EXISTS(
       SELECT 1 FROM facade_peer_generations g
       WHERE g.pairing=p.id AND g.reconciled_after_restore=1
     ) LIMIT 1`,
  );
  await conn.execute(
    'UPDATE facade_authority_generation SET reconcile_pending=? WHERE singleton=1',
    [Number(missing.length > 0)],
  );
  return { revision, generation };
}

/** Reserve surviving peers' device wire ranges and burn previously granted peer
 * OTK shares inside an active tenant-DB restore transaction. */
export async function reconcileRestoredHomeTenant(
  conn: Conn,
  observedPeers: readonly ObservedPeerAuthority[] = [],
): Promise<{ scopes: number; keys: number }> {
  observationCeilings(observedPeers);
  for (const peer of observedPeers) {
    for (const range of peer.wireRanges) {
      await installDeviceWireLane(conn, range.source, range.incarnation, {
        offset: range.firstId,
        stride: 2,
        last: range.lastId,
      });
    }
  }
  return await burnAllPeerKeyShares(conn);
}

/** Reconcile an older Home backup before any new lane or OTK allocation. The
 * server generation advances first; a failed tenant step can safely be retried. */
export async function reconcileRestoredHome({
  serverDb,
  tenantDb,
  observedPeers,
}: {
  serverDb: Database;
  tenantDb: Database;
  observedPeers: readonly ObservedPeerAuthority[];
}): Promise<{
  revision: number;
  generation: number;
  burnedScopes: number;
  burnedKeys: number;
}> {
  observationCeilings(observedPeers);
  const authority = await serverDb.tx((conn) =>
    reconcileRestoredHomeServer(conn, observedPeers)
  );
  const burned = await tenantDb.tx((conn) =>
    reconcileRestoredHomeTenant(conn, observedPeers)
  );
  return {
    ...authority,
    burnedScopes: burned.scopes,
    burnedKeys: burned.keys,
  };
}

/** The caller supplies the confirmed generation for this facade's exact
 * incarnation/binding. A lower local value is a rolled-back snapshot. */
export async function assertNoSnapshotRollback(
  conn: Conn,
  observedGeneration: number,
): Promise<number> {
  nonnegative(observedGeneration, 'observed authority generation');
  const local = await readAuthorityGeneration(conn);
  if (local < observedGeneration) {
    throw new LinkError(
      'LINK_DIVERGED',
      'facade snapshot rollback detected',
    );
  }
  return await advanceAuthorityGeneration(conn);
}
