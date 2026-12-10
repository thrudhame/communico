import { canonicalJson } from '#engine/canonical.ts';
import type { Conn } from '#engine/store/db.ts';
import type { Store } from '#engine/store/index.ts';
import {
  captureCompletionCut,
  type CompletionCut,
  completionState,
  validateCompletionCut,
} from './completion.ts';
import { openRoom, type RoomTx } from './index.ts';
import { withRoomLock } from './lock.ts';

export const REPLICA_APPLICATIONS_SQL = `
CREATE TABLE replica_applications(
  stage TEXT PRIMARY KEY,
  generation TEXT NOT NULL,
  through INTEGER NOT NULL CHECK(through>=0)
);
CREATE TABLE replica_application_phases(
  stage TEXT NOT NULL,
  generation TEXT NOT NULL,
  phase TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK(ordinal>=1),
  PRIMARY KEY(stage,phase),
  UNIQUE(stage,ordinal)
);`;

export const REPLICA_RESULT_SQL =
  'ALTER TABLE replica_applications ADD COLUMN result_json TEXT;';

// A terminal row, unlike a grounded event or a partial log, proves that the
// exact stage finished. The scope owner supplies the immutable stage key.
class RoomReplicaReceipt {
  readonly #stage: string;
  constructor(
    stage: string,
    readonly projection: CompletionCut,
    readonly result?: unknown,
  ) {
    this.#stage = stage;
    Object.freeze(this);
  }

  static proves(receipt: RoomReplicaReceipt, stage: string): boolean {
    return typeof receipt === 'object' && receipt !== null &&
      #stage in receipt && receipt.#stage === stage;
  }
}
export type { RoomReplicaReceipt };

export function provesRoomReplicaStage(
  receipt: RoomReplicaReceipt,
  stage: string,
): boolean {
  return RoomReplicaReceipt.proves(receipt, stage);
}

export type RoomReplicaAttempt = Readonly<{
  stage: string;
  generation: string | null;
  readTerminal?(): Promise<RoomReplicaTerminal | null>;
}>;

export type RoomReplicaTerminal = { result: unknown };

export class SettledRoomReplica extends Error {
  constructor(readonly terminal: RoomReplicaTerminal) {
    super('room replica stage already settled');
  }
}

/** Check on the server connection before opening a room write transaction.
 * Removal and terminal acknowledgement use this same room mutex. */
export function withRoomReplicaCommit<T>(
  roomId: string,
  attempt: RoomReplicaAttempt | undefined,
  commit: () => Promise<T>,
): Promise<T> {
  return withRoomLock(roomId, async function commitPendingRoomReplica() {
    const terminal = await attempt?.readTerminal?.();
    if (terminal) throw new SettledRoomReplica(terminal);
    return await commit();
  });
}

function assertGeneration(
  attempt: RoomReplicaAttempt,
  generation: string,
  held?: unknown,
): void {
  if (
    (attempt.generation !== null && attempt.generation !== generation) ||
    (held !== undefined && held !== generation)
  ) throw new Error('E_REPLICA_ROOM_INCARNATION');
}

async function application(conn: Conn, attempt: RoomReplicaAttempt) {
  const [held] = await conn.query(
    'SELECT generation,through,result_json FROM replica_applications WHERE stage=?',
    [attempt.stage],
  );
  const { generation } = await completionState(conn);
  assertGeneration(attempt, generation, held?.generation);
  const [tail] = held ? [] : await conn.query(
    'SELECT generation,ordinal FROM replica_application_phases WHERE stage=? ORDER BY ordinal DESC LIMIT 1',
    [attempt.stage],
  );
  assertGeneration(attempt, generation, tail?.generation);
  return { held, generation, tail };
}

export function replicaApplications(conn: Conn, roomId: string) {
  return {
    async receipt(
      attempt: RoomReplicaAttempt,
    ): Promise<RoomReplicaReceipt | null> {
      const { held, generation } = await application(conn, attempt);
      if (!held) return null;
      const cut = Object.freeze({
        roomId,
        generation,
        through: Number(held.through),
      });
      await validateCompletionCut(conn, cut);
      return new RoomReplicaReceipt(
        attempt.stage,
        cut,
        held.result_json === null
          ? undefined
          : JSON.parse(String(held.result_json)),
      );
    },
    async has(attempt: RoomReplicaAttempt, phase: string): Promise<boolean> {
      const { held } = await application(conn, attempt);
      return !!held || (await conn.query(
            'SELECT 1 FROM replica_application_phases WHERE stage=? AND phase=?',
            [attempt.stage, phase],
          )).length > 0;
    },
    async record(attempt: RoomReplicaAttempt, phase: string): Promise<void> {
      const { held, generation, tail } = await application(conn, attempt);
      if (held) return;
      await conn.execute(
        'INSERT INTO replica_application_phases(stage,generation,phase,ordinal) VALUES(?,?,?,?) ON CONFLICT(stage,phase) DO NOTHING',
        [attempt.stage, generation, phase, Number(tail?.ordinal ?? 0) + 1],
      );
    },
    async finish(attempt: RoomReplicaAttempt, result?: unknown): Promise<void> {
      const { held } = await application(conn, attempt);
      if (held) return;
      const cut = await captureCompletionCut(conn, roomId);
      await conn.execute(
        'INSERT INTO replica_applications(stage,generation,through,result_json) VALUES(?,?,?,?)',
        [
          attempt.stage,
          cut.generation,
          cut.through,
          result === undefined ? null : canonicalJson(result),
        ],
      );
    },
  };
}

export type ReplicaPhase = Readonly<{
  attempt: RoomReplicaAttempt;
  name: string;
}>;

export async function replicaPhaseDone(tx: RoomTx, phase?: ReplicaPhase) {
  return phase
    ? await tx.replicaApplications.has(phase.attempt, phase.name)
    : false;
}

export async function recordReplicaPhase(tx: RoomTx, phase?: ReplicaPhase) {
  if (phase) await tx.replicaApplications.record(phase.attempt, phase.name);
}

export async function readRoomReplicaApplication(
  store: Store,
  roomId: string,
  attempt?: RoomReplicaAttempt,
) {
  let room;
  try {
    room = await openRoom(store, roomId);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    if (attempt?.generation != null) {
      throw new Error('E_REPLICA_ROOM_INCARNATION');
    }
    return { generation: null, receipt: null };
  }
  return await room.tx(async function readApplication(tx) {
    return {
      generation: (await tx.completion.state()).generation,
      receipt: attempt ? await tx.replicaApplications.receipt(attempt) : null,
    };
  });
}
