// Cross-file replica completion. A domain commits independently and idempotently;
// readiness, its terminal result and contiguous journal application commit once.
import type { Conn, Database } from '#engine/store/db.ts';
import { changedColumns } from '#engine/store/changed.ts';
import type { Journal } from './journal.ts';
import type { Pairings } from './pairing.ts';
import { LinkError, type LinkRecord, type Stream } from './protocol.ts';
import type { CommitCheck } from '#engine/store/commit.ts';

export async function applyReplicaScope(options: {
  db: Database;
  pairings: Pairings;
  self: string;
  journal: Journal;
  stream: Stream;
  record: LinkRecord;
  scope: string;
  after: number;
  cut: number;
  // Only home composition supplies a pairing. Facade readers retain their
  // single active home binding and the F1 source contract by default.
  pairing?: string;
  authorize?(conn: Conn): Promise<void>;
  // A snapshot owner may prove these predecessors subsumed by record. They
  // still receive individual durable results in the same contiguous commit.
  superseded?: readonly { record: LinkRecord; result: unknown }[];
  apply(admit: CommitCheck): Promise<unknown>;
  // A control revision may supersede an authenticated snapshot while its
  // independent stream drains. Consume that source cut without enabling it.
  ready?(conn: Conn): Promise<boolean>;
}): Promise<boolean> {
  const { db, journal, stream, record, scope, after, cut } = options;
  const binding = await options.pairings.captureReplicaBinding(options.pairing);
  const prefix = [...(options.superseded ?? []), { record, result: undefined }];
  const entries = new Map(
    prefix.map((entry) => [entry.record.sequence, entry]),
  );
  const { peer, source, incarnation } = binding.inbound;
  if (
    (binding.side === 'home' && binding.id !== options.pairing) ||
    prefix.some((entry, index) =>
      entry.record.source !== source ||
      entry.record.incarnation !== incarnation ||
      entry.record.stream !== scope ||
      (index > 0 &&
        entry.record.sequence !== prefix[index - 1].record.sequence + 1)
    ) ||
    binding.server !== options.self || scope !== stream.stream
  ) {
    throw new LinkError(
      'LINK_IDENTITY_MISMATCH',
      'replica source or scope does not match grant',
      403,
    );
  }
  const checkGrant = async (conn: Conn) => {
    if (!await binding.matches(conn, 'exact')) {
      throw new LinkError('LINK_UNPAIRED', 'replica grant changed', 403);
    }
    await options.authorize?.(conn);
  };
  const admit = binding.verificationCheck();
  await db.tx(async (conn) => {
    conn.admit(admit);
    await checkGrant(conn);
    const [prior] = await conn.query(
      'SELECT source_cut,pending_hash FROM facade_scopes WHERE incarnation=? AND scope=?',
      [binding.id, scope],
    );
    if (
      (prior ? Number(prior.source_cut) : 0) !== after ||
      (prior?.pending_hash && prior.pending_hash !== record.hash)
    ) {
      throw new LinkError(
        'LINK_DIVERGED',
        'replica suffix does not follow applied source cut',
      );
    }
    await conn.execute(
      'INSERT INTO facade_scopes(incarnation,scope,source_cut,ready,pending_hash) VALUES(?,?,?,0,?) ON CONFLICT(incarnation,scope) DO UPDATE SET ready=0,pending_hash=excluded.pending_hash WHERE ' +
        changedColumns('facade_scopes', 'ready', 'pending_hash'),
      [binding.id, scope, after, record.hash],
    );
  });
  const result = await options.apply(admit);
  return await journal.apply(
    peer,
    stream,
    async (conn, current) => {
      await checkGrant(conn);
      const entry = entries.get(current.sequence);
      if (current.hash !== entry?.record.hash) {
        throw new LinkError('LINK_DIVERGED', 'replica application raced');
      }
      if (current.hash !== record.hash) return entry.result;
      const ready = options.ready ? await options.ready(conn) : true;
      const changed = await conn.execute(
        'UPDATE facade_scopes SET source_cut=?,ready=?,pending_hash=NULL WHERE incarnation=? AND scope=? AND source_cut=? AND pending_hash=?',
        [cut, ready ? 1 : 0, binding.id, scope, after, record.hash],
      );
      if (changed !== 1) {
        throw new LinkError(
          'LINK_DIVERGED',
          'replica completion lost its pending identity',
        );
      }
      return result;
    },
    options.superseded?.length
      ? { sequence: record.sequence, hash: record.hash }
      : undefined,
  );
}
