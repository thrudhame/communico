// Cross-file replica completion. A domain commits independently and idempotently;
// readiness, its terminal result and contiguous journal application commit once.
import type { Conn, Database } from '#engine/store/db.ts';
import { changedColumns } from '#engine/store/changed.ts';
import type { Journal } from './journal.ts';
import type { Pairings, SelectedBinding } from './pairing.ts';
import {
  type Cut,
  LinkError,
  type LinkRecord,
  type Stream,
} from './protocol.ts';
import type { CommitCheck } from '#engine/store/commit.ts';

type ReplicaScope = {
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
  apply(admission: CurrentAdmission): Promise<unknown>;
  // A control revision may supersede an authenticated snapshot while its
  // independent stream drains. Consume that source cut without enabling it.
  ready?(conn: Conn): Promise<boolean>;
};

class CurrentAdmission {
  readonly #binding: SelectedBinding;
  constructor(
    binding: SelectedBinding,
    readonly scope: string,
    readonly nativeCheck: CommitCheck,
  ) {
    this.#binding = binding;
    Object.freeze(this);
  }
  readonly mode = 'current-link' as const;
  get binding(): SelectedBinding {
    return this.#binding;
  }
  async assertSelected(conn: Conn): Promise<void> {
    if (!await this.binding.matches(conn, 'exact')) {
      throw new LinkError('LINK_UNPAIRED', 'replica grant changed', 403);
    }
  }
}
export type { CurrentAdmission };

class StagedRecord {
  readonly #path: string;
  readonly prefix: readonly Readonly<Cut>[];
  readonly stream: Readonly<Stream>;
  readonly peer: string;
  constructor(
    path: string,
    readonly admission: CurrentAdmission,
    stream: Stream,
    prefix: readonly LinkRecord[],
    readonly after: number,
    readonly cut: number,
  ) {
    this.#path = path;
    this.stream = Object.freeze({
      source: stream.source,
      incarnation: stream.incarnation,
      stream: stream.stream,
    });
    this.peer = admission.binding.inbound.peer;
    this.prefix = Object.freeze(prefix.map(function describeRecord(record) {
      return Object.freeze({ sequence: record.sequence, hash: record.hash });
    }));
    Object.freeze(this);
  }
  static belongsTo(stage: StagedRecord, path: string): boolean {
    return typeof stage === 'object' && stage !== null && #path in stage &&
      stage.#path === path;
  }
  get terminal(): Readonly<Cut> {
    return this.prefix[this.prefix.length - 1];
  }
}
export type { StagedRecord };

export function requireStagedRecord(stage: StagedRecord, path: string): void {
  if (!StagedRecord.belongsTo(stage, path)) {
    throw new LinkError('LINK_DIVERGED', 'missing validated replica stage');
  }
}

async function prepareReplicaStage(options: ReplicaScope): Promise<{
  stage: StagedRecord;
  prior: ReadonlyMap<number, unknown>;
}> {
  const { db, stream, record, scope, after, cut } = options;
  const binding = await options.pairings.captureReplicaBinding(options.pairing);
  const prefix = [
    ...(options.superseded ?? []).map(({ record }) => record),
    record,
  ];
  const prior = new Map(
    options.superseded?.map(({ record, result }) => [record.sequence, result]),
  );
  const { source, incarnation } = binding.inbound;
  if (
    (binding.side === 'home' && binding.id !== options.pairing) ||
    prefix.some((entry, index) =>
      entry.source !== source ||
      entry.incarnation !== incarnation ||
      entry.stream !== scope ||
      (index > 0 &&
        entry.sequence !== prefix[index - 1].sequence + 1)
    ) ||
    binding.server !== options.self || scope !== stream.stream
  ) {
    throw new LinkError(
      'LINK_IDENTITY_MISMATCH',
      'replica source or scope does not match grant',
      403,
    );
  }
  const admission = new CurrentAdmission(
    binding,
    scope,
    binding.verificationCheck(),
  );
  await db.tx(async (conn) => {
    conn.admit(admission.nativeCheck);
    await admission.assertSelected(conn);
    await options.authorize?.(conn);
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
  return {
    stage: new StagedRecord(db.path, admission, stream, prefix, after, cut),
    prior,
  };
}

// PR 1 keeps main's reauthorization order. The ordinary owner return is
// deliberately confined here; it is not a durable owner receipt.
async function finishLegacyReplicaStage(
  options: ReplicaScope,
  stage: StagedRecord,
  prior: ReadonlyMap<number, unknown>,
  result: unknown,
): Promise<boolean> {
  const { admission, after, cut, terminal } = stage;
  return await options.journal.applyStaged(
    stage,
    async function reauthorizeLegacyStage(conn) {
      await admission.assertSelected(conn);
      await options.authorize?.(conn);
    },
    async function finishLegacyRecord(conn, current) {
      if (current.hash !== terminal.hash) return prior.get(current.sequence);
      const ready = options.ready ? await options.ready(conn) : true;
      const changed = await conn.execute(
        'UPDATE facade_scopes SET source_cut=?,ready=?,pending_hash=NULL WHERE incarnation=? AND scope=? AND source_cut=? AND pending_hash=?',
        [
          cut,
          ready ? 1 : 0,
          admission.binding.id,
          admission.scope,
          after,
          terminal.hash,
        ],
      );
      if (changed !== 1) {
        throw new LinkError(
          'LINK_DIVERGED',
          'replica completion lost its pending identity',
        );
      }
      return result;
    },
  );
}

export async function applyReplicaScope(
  options: ReplicaScope,
): Promise<boolean> {
  const { stage, prior } = await prepareReplicaStage(options);
  const result = await options.apply(stage.admission);
  return await finishLegacyReplicaStage(options, stage, prior, result);
}
