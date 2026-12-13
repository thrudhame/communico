// Cross-file replica completion. A domain commits independently and idempotently;
// readiness, its terminal result and contiguous journal application commit once.
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import {
  provesRoomReplicaStage,
  type RoomReplicaAttempt,
  type RoomReplicaReceipt,
  type RoomReplicaTerminal,
} from '#engine/room/replica-applications.ts';
import { withRoomLock } from '#engine/room/lock.ts';
import type { QuarantinedRoomOpening } from '#engine/room/replica-import.ts';
import type { Conn, Database } from '#engine/store/db.ts';
import { changedColumns } from '#engine/store/changed.ts';
import {
  matchLinkApplication,
  type TenantLinkReceipt,
} from '#engine/tenant/link-applications.ts';
import { Journal } from './journal.ts';
import type { Pairings, SelectedBinding } from './pairing.ts';
import {
  type Cut,
  LinkError,
  type LinkRecord,
  type Stream,
} from './protocol.ts';
import type { CommitCheck } from '#engine/store/commit.ts';
import type { ReplayResult } from './restore-log.ts';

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

type RoomScope =
  & Omit<ReplicaScope, 'apply' | 'superseded' | 'after' | 'cut'>
  & {
    after: number | null;
    cut: number | null;
    peer: string;
    roomId: string;
    withLifecycle<T>(operation: () => Promise<T>): Promise<T>;
    readOwner(attempt?: RoomReplicaAttempt): Promise<{
      generation: string | null;
      receipt: RoomReplicaReceipt | null;
    }>;
    applyOwner(
      admission: CurrentAdmission,
      attempt: RoomReplicaAttempt,
    ): Promise<
      | RoomReplicaTerminal
      | QuarantinedRoomOpening
      | { refusal: ReplayResult }
      | undefined
    >;
    projectOwner(receipt: RoomReplicaReceipt): Promise<void>;
  };

function roomPlacement(options: RoomScope) {
  const { source, incarnation, stream, hash, sequence } = options.record;
  return {
    peer: options.peer,
    source,
    incarnation,
    stream,
    hash,
    sequence,
    roomId: options.roomId,
    server: options.self,
    after: options.after,
    cut: options.cut,
  };
}

type RoomStage = Readonly<
  ReturnType<typeof roomPlacement> & {
    pairing: string;
    fingerprint: string;
    revision: number;
    control: number;
    generation: string | null;
  }
>;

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

class StagedRecord<CutValue extends number | null = number> {
  readonly #path: string;
  readonly prefix: readonly Readonly<Cut>[];
  readonly stream: Readonly<Stream>;
  constructor(
    path: string,
    readonly peer: string,
    stream: Stream,
    prefix: readonly LinkRecord[],
    readonly after: CutValue,
    readonly cut: CutValue,
  ) {
    this.#path = path;
    this.stream = Object.freeze({
      source: stream.source,
      incarnation: stream.incarnation,
      stream: stream.stream,
    });
    this.prefix = Object.freeze(prefix.map(function describeRecord(record) {
      return Object.freeze({ sequence: record.sequence, hash: record.hash });
    }));
    Object.freeze(this);
  }
  static belongsTo(stage: StagedRecord<number | null>, path: string): boolean {
    return typeof stage === 'object' && stage !== null && #path in stage &&
      stage.#path === path;
  }
  get terminal(): Readonly<Cut> {
    return this.prefix[this.prefix.length - 1];
  }
}
export type { StagedRecord };

export function requireStagedRecord(
  stage: StagedRecord<number | null>,
  path: string,
): void {
  if (!StagedRecord.belongsTo(stage, path)) {
    throw new LinkError('LINK_DIVERGED', 'missing validated replica stage');
  }
}

async function prepareReplicaStage<CutValue extends number | null>(
  options: (ReplicaScope | ApplyTenantPrefix | RoomScope) & {
    after: CutValue;
    cut: CutValue;
  },
  room?: { held: RoomStage | null; generation: string | null },
) {
  const { db, stream, record, scope, after, cut } = options;
  const binding = await options.pairings.captureReplicaBinding(options.pairing);
  const superseded = 'roomId' in options ? undefined : options.superseded;
  const prefix = [
    ...(superseded ?? []).map(({ record }) => record),
    record,
  ];
  const prior = new Map(
    superseded?.map(({ record, result }) => [record.sequence, result]),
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
    binding.server !== options.self || scope !== stream.stream ||
    ('peer' in options && options.peer !== binding.inbound.peer)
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
  const stage = new StagedRecord(
    db.path,
    binding.inbound.peer,
    stream,
    prefix,
    after,
    cut,
  );
  const identity = await db.tx(async function stageReplicaRecord(conn) {
    conn.admit(admission.nativeCheck);
    await admission.assertSelected(conn);
    await options.authorize?.(conn);
    const [prior] = await conn.query(
      'SELECT source_cut,pending_hash,pending_stage FROM facade_scopes WHERE incarnation=? AND scope=?',
      [binding.id, scope],
    );
    if (
      (after !== null && (prior ? Number(prior.source_cut) : 0) !== after) ||
      (prior?.pending_hash && prior.pending_hash !== record.hash)
    ) {
      throw new LinkError(
        'LINK_DIVERGED',
        'replica suffix does not follow applied source cut',
      );
    }
    let exact: RoomStage | null = null;
    if ('tenant' in options || room) {
      await options.journal.matchStagedPrefix(conn, stage);
    }
    if ('roomId' in options && room) {
      exact = room.held ?? {
        ...roomPlacement(options),
        pairing: binding.id,
        fingerprint: binding.fingerprint,
        revision: binding.revision,
        control: await installedOwnerRevision(conn, binding.id),
        generation: room.generation,
      };
      if (
        exact.fingerprint !== binding.fingerprint ||
        exact.revision !== binding.revision
      ) {
        throw new LinkError(
          'LINK_DIVERGED',
          'room stage belongs to another grant',
        );
      }
    }
    const encoded = exact ? canonicalJson(exact) : null;
    if (prior?.pending_stage != null && prior.pending_stage !== encoded) {
      throw new LinkError('LINK_DIVERGED', 'replica stage identity changed');
    }
    await conn.execute(
      'INSERT INTO facade_scopes(incarnation,scope,source_cut,ready,pending_hash,pending_stage) VALUES(?,?,?,0,?,?) ON CONFLICT(incarnation,scope) DO UPDATE SET ready=CASE WHEN ? THEN facade_scopes.ready ELSE 0 END,pending_hash=excluded.pending_hash,pending_stage=excluded.pending_stage WHERE ' +
        changedColumns(
          'facade_scopes',
          'ready',
          'pending_hash',
          'pending_stage',
        ),
      [
        binding.id,
        scope,
        after ?? 0,
        record.hash,
        encoded,
        after === null ? 1 : 0,
      ],
    );
    return exact;
  });
  return { stage, prior, admission, identity };
}

// PR 1 keeps main's reauthorization order. The ordinary owner return is
// deliberately confined here; it is not a durable owner receipt.
async function finishLegacyReplicaStage(
  options: ReplicaScope,
  stage: StagedRecord,
  admission: CurrentAdmission,
  prior: ReadonlyMap<number, unknown>,
  result: unknown,
): Promise<boolean> {
  const { after, cut, terminal } = stage;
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
  const { stage, prior, admission } = await prepareReplicaStage(options);
  const result = await options.apply(admission);
  return await finishLegacyReplicaStage(
    options,
    stage,
    admission,
    prior,
    result,
  );
}

type TenantPrefix =
  & Pick<ReplicaScope, 'db' | 'journal' | 'stream' | 'ready'>
  & {
    peer: string;
    tenant: Database;
    prefix: readonly LinkRecord[];
    after: number;
    cut: number;
    result(record: LinkRecord): unknown;
  };

/** Main's account stage stores the terminal hash and preceding owner cut.
 * Each journal digest commits to its predecessor, so no new compatibility
 * format is needed. Only the terminal tenant commit can settle this prefix. */
export async function finishTenantPrefix<T>(
  options: TenantPrefix,
  receipt: TenantLinkReceipt<T>,
  project: (
    application: { result: T; projectionRevision: number },
  ) => Promise<void>,
): Promise<boolean> {
  const { db, journal, stream, peer, tenant, prefix, after, cut } = options;
  const terminal = prefix.at(-1);
  if (
    !terminal || prefix.some(function differsFromStream(record) {
      return record.stream !== stream.stream ||
        record.source !== stream.source ||
        record.incarnation !== stream.incarnation;
    })
  ) {
    throw new LinkError(
      'LINK_DIVERGED',
      'tenant receipt differs from staged prefix',
    );
  }
  const application = matchLinkApplication(tenant, peer, terminal, receipt);
  await project(application);
  const stage = new StagedRecord(db.path, peer, stream, prefix, after, cut);
  return await journal.applyStaged(
    stage,
    undefined,
    async function settleTenantRecord(conn, record) {
      if (record.hash === terminal.hash) {
        const ready = await options.ready?.(conn) ?? true;
        const changed = await conn.execute(
          'UPDATE facade_scopes SET source_cut=?,ready=?,pending_hash=NULL WHERE incarnation=? AND scope=? AND source_cut=? AND pending_hash=? AND pending_stage IS NULL',
          [
            cut,
            ready ? 1 : 0,
            stream.incarnation,
            stream.stream,
            after,
            terminal.hash,
          ],
        );
        if (changed !== 1) {
          throw new LinkError(
            'LINK_DIVERGED',
            'tenant receipt lost its pending prefix',
          );
        }
      }
      return options.result(record);
    },
  );
}

type ApplyTenantPrefix = Omit<ReplicaScope, 'apply'> & {
  tenant: Database;
};

export async function applyTenantPrefix<T>(
  options: ApplyTenantPrefix,
  apply: (admission: CurrentAdmission) => Promise<TenantLinkReceipt<T>>,
  project: (
    application: { result: T; projectionRevision: number },
  ) => Promise<void>,
  terminalResult: unknown,
): Promise<boolean> {
  const { admission, stage, prior } = await prepareReplicaStage(options);
  const binding = admission.binding;
  const receipt = await apply(admission);
  return await finishTenantPrefix(
    {
      ...options,
      peer: stage.peer,
      prefix: [
        ...(options.superseded ?? []).map(function supersededRecord(entry) {
          return entry.record;
        }),
        options.record,
      ],
      async ready(conn) {
        return await binding.matches(conn, 'exact') &&
          (await options.ready?.(conn) ?? true);
      },
      result(record) {
        return record.hash === stage.terminal.hash
          ? terminalResult
          : prior.get(record.sequence);
      },
    },
    receipt,
    project,
  );
}

async function installedOwnerRevision(
  conn: Conn,
  pairing: string,
): Promise<number> {
  const [held] = await conn.query(
    'SELECT revision FROM facade_owner_activation WHERE pairing=?',
    [pairing],
  );
  return Number(held?.revision ?? 0);
}

async function readRoomStage(options: RoomScope): Promise<RoomStage | null> {
  const pairing = options.pairing ?? options.record.incarnation;
  const [row] = await options.db.query(
    'SELECT source_cut,pending_hash,pending_stage FROM facade_scopes WHERE incarnation=? AND scope=?',
    [pairing, options.scope],
  );
  if (row?.pending_stage == null) return null;
  const stage: RoomStage = JSON.parse(String(row.pending_stage));
  if (
    stage.pairing !== pairing ||
    (stage.after !== null && stage.after !== Number(row.source_cut)) ||
    stage.hash !== row.pending_hash || stage.stream !== options.stream.stream ||
    Object.entries(roomPlacement(options)).some(
      function placementChanged([key, value]) {
        return stage[key as keyof RoomStage] !== value;
      },
    )
  ) {
    throw new LinkError(
      'LINK_DIVERGED',
      'room receipt does not match its pending stage',
    );
  }
  return Object.freeze(stage);
}

async function roomStageReady(
  conn: Conn,
  options: RoomScope,
  stage: RoomStage,
): Promise<boolean> {
  const [held] = await conn.query(
    'SELECT state,revision,grant_json FROM facade_pairings WHERE id=? AND side=?',
    [stage.pairing, options.pairing === undefined ? 'facade' : 'home'],
  );
  if (
    !held?.grant_json ||
    createHash('sha256').update(String(held.grant_json)).digest('hex') !==
      stage.fingerprint
  ) {
    throw new LinkError(
      'LINK_DIVERGED',
      'room stage has no matching retained grant',
    );
  }
  if (
    held.state !== 'paired' || Number(held.revision) !== stage.revision ||
    // Forward room application needs the grant, not owner control. A first
    // installation under that same grant cannot supersede a captured control.
    ((options.pairing !== undefined || stage.control !== 0) &&
      await installedOwnerRevision(conn, stage.pairing) !== stage.control)
  ) return false;
  try {
    await options.authorize?.(conn);
  } catch (error) {
    if (
      error instanceof LinkError && (error.code === 'LINK_UNAVAILABLE' ||
        error.code === 'LINK_IDENTITY_MISMATCH')
    ) return false;
    throw error;
  }
  return options.ready ? await options.ready(conn) : true;
}

async function finishRoomStage(
  options: RoomScope,
  identity: RoomStage,
  receipt: RoomReplicaReceipt,
) {
  const encoded = canonicalJson(identity);
  if (!provesRoomReplicaStage(receipt, encoded)) {
    throw new LinkError(
      'LINK_DIVERGED',
      'room owner receipt differs from staged record',
    );
  }
  if (identity.after === null && receipt.result === undefined) {
    throw new Error('E_RETAINED_ROOM_RESULT_MISSING');
  }
  await options.projectOwner(receipt);
  return await settleRoomStage(options, identity, receipt.result);
}

async function settleRoomStage(
  options: RoomScope,
  identity: RoomStage,
  result: unknown,
) {
  return await withRoomLock(options.roomId, function settlePendingRoomStage() {
    return writeRoomStageResult(options, identity, result);
  });
}

async function writeRoomStageResult(
  options: RoomScope,
  identity: RoomStage,
  result: unknown,
  quarantine?: QuarantinedRoomOpening,
) {
  const encoded = canonicalJson(identity);
  const stage = new StagedRecord(
    options.db.path,
    identity.peer,
    options.stream,
    [options.record],
    identity.after,
    identity.cut,
  );
  return await options.journal.applyStaged(
    stage,
    undefined,
    async function finishCommittedRoom(conn) {
      const ready = quarantine
        ? false
        : identity.after === null
        ? null
        : await roomStageReady(conn, options, identity);
      await clearRoomStage(conn, identity, encoded, ready);
      return identity.after === null
        ? result
        : { roomId: identity.roomId, cut: identity.cut, ...quarantine };
    },
  );
}

async function settleUnprojectedRoomStage(
  options: RoomScope,
  identity: RoomStage,
  attempt: RoomReplicaAttempt,
  outcome: { refusal: ReplayResult } | QuarantinedRoomOpening,
): Promise<boolean> {
  const settled = await withRoomLock(
    options.roomId,
    async function preferNativeRoomResult() {
      if (await attempt.readTerminal?.()) return false;
      const { receipt } = await options.readOwner(attempt);
      return receipt ??
        await ('refusal' in outcome
          ? writeRoomStageResult(options, identity, outcome.refusal)
          : writeRoomStageResult(options, identity, undefined, outcome));
    },
  );
  if (typeof settled === 'boolean') return settled;
  return await finishRoomStage(options, identity, settled);
}

async function clearRoomStage(
  conn: Conn,
  identity: RoomStage,
  encoded: string,
  ready: boolean | null,
): Promise<void> {
  const changed = await conn.execute(
    'UPDATE facade_scopes SET source_cut=COALESCE(?,source_cut),ready=COALESCE(?,ready),pending_hash=NULL,pending_stage=NULL WHERE incarnation=? AND scope=? AND source_cut=COALESCE(?,source_cut) AND pending_hash=? AND pending_stage=?',
    [
      identity.cut,
      ready === null ? null : ready ? 1 : 0,
      identity.pairing,
      identity.stream,
      identity.after,
      identity.hash,
      encoded,
    ],
  );
  if (changed !== 1) {
    throw new LinkError(
      'LINK_DIVERGED',
      'replica completion lost its pending identity',
    );
  }
}

/** The lifecycle owner has committed to removal, not successful import. */
export async function settleDroppedRoomStages(conn: Conn, roomId: string) {
  const scope = 'room:' + roomId;
  const rows = await conn.query(
    'SELECT incarnation,pending_stage FROM facade_scopes WHERE scope=? AND pending_stage IS NOT NULL',
    [scope],
  );
  for (const row of rows) {
    const encoded = String(row.pending_stage);
    const identity: RoomStage = JSON.parse(encoded);
    if (
      identity.roomId !== roomId || identity.stream !== scope ||
      identity.pairing !== row.incarnation
    ) {
      throw new LinkError('LINK_DIVERGED', 'drop does not match room stage');
    }
    await clearRoomStage(conn, identity, encoded, false);
    await Journal.finishReceivedRecord(
      conn,
      identity.peer,
      identity,
      identity,
      identity.after === null
        ? {
          disposition: 'terminal',
          receipt: { roomId, reason: 'room-dropped' },
        }
        : {
          roomId,
          cut: identity.cut,
          disposition: 'room-dropped',
        },
    );
  }
}

export async function applyExactRoomScope(
  options: RoomScope,
): Promise<boolean> {
  function readTerminal() {
    return options.journal.result(
      options.peer,
      'in',
      options.stream,
      options.record,
    );
  }
  const prepared = await options.withLifecycle(async function stageForRoom() {
    if (await readTerminal()) return null;
    const held = await readRoomStage(options);
    const owner = await options.readOwner(
      held
        ? {
          stage: canonicalJson(held),
          generation: held.generation,
          readTerminal,
        }
        : undefined,
    );
    if (held && owner.receipt) {
      return { identity: held, receipt: owner.receipt } as const;
    }
    const next = await prepareReplicaStage(options, {
      held,
      generation: owner.generation,
    });
    if (!next.identity) throw new Error('E_REPLICA_STAGE_IDENTITY_MISSING');
    return { identity: next.identity, admission: next.admission } as const;
  });
  if (!prepared) return false;
  const { identity } = prepared;
  try {
    if (prepared.receipt) {
      return await finishRoomStage(options, identity, prepared.receipt);
    }
    const attempt = Object.freeze({
      stage: canonicalJson(identity),
      generation: identity.generation,
      readTerminal,
    });
    const outcome = await options.applyOwner(prepared.admission, attempt);
    if (outcome && !('result' in outcome)) {
      return await settleUnprojectedRoomStage(
        options,
        identity,
        attempt,
        outcome,
      );
    }
    if (outcome) return false;
    const { receipt } = await options.readOwner(attempt);
    if (!receipt) throw new Error('E_REPLICA_ROOM_RECEIPT_MISSING');
    return await finishRoomStage(options, identity, receipt);
  } catch (error) {
    // Drop can remove the owner while a committed receipt projects unlocked.
    if (await withRoomLock(options.roomId, readTerminal)) return false;
    throw error;
  }
}
