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
