import type { Conn } from '#engine/store/db.ts';
import type { Store } from '#engine/store/index.ts';
import {
  captureCompletionCut,
  type CompletionCut,
  completionState,
  validateCompletionCut,
} from './completion.ts';
import { openRoom, type RoomTx } from './index.ts';

export const REPLICA_APPLICATIONS_SQL = `
CREATE TABLE replica_applications(
  stage TEXT PRIMARY KEY,
  generation TEXT NOT NULL,
  phases TEXT NOT NULL CHECK(json_valid(phases) AND json_type(phases)='array'),
  through INTEGER CHECK(through>=0)
);`;

// A terminal row, unlike a grounded event or a partial log, proves that the
// exact stage finished. The scope owner supplies the immutable stage key.
class RoomReplicaReceipt {
  readonly #stage: string;
  constructor(stage: string, readonly projection: CompletionCut) {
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
}>;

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
    'SELECT generation,phases,through FROM replica_applications WHERE stage=?',
    [attempt.stage],
  );
  const { generation } = await completionState(conn);
  assertGeneration(attempt, generation, held?.generation);
  return { held, generation };
}

export function replicaApplications(conn: Conn, roomId: string) {
  return {
    async receipt(
      attempt: RoomReplicaAttempt,
    ): Promise<RoomReplicaReceipt | null> {
      const { held, generation } = await application(conn, attempt);
      if (!held || held.through === null) return null;
      const cut = Object.freeze({
        roomId,
        generation,
        through: Number(held.through),
      });
      await validateCompletionCut(conn, cut);
      return new RoomReplicaReceipt(attempt.stage, cut);
    },
    async has(attempt: RoomReplicaAttempt, phase: string): Promise<boolean> {
      const { held } = await application(conn, attempt);
      return !!held && (held.through !== null ||
        (JSON.parse(String(held.phases)) as string[]).includes(phase));
    },
    async record(attempt: RoomReplicaAttempt, phase: string): Promise<void> {
      const { held, generation } = await application(conn, attempt);
      const phases: string[] = held ? JSON.parse(String(held.phases)) : [];
      if (held?.through !== null && held !== undefined) return;
      if (phases.includes(phase)) return;
      phases.push(phase);
      await conn.execute(
        'INSERT INTO replica_applications(stage,generation,phases) VALUES(?,?,?) ON CONFLICT(stage) DO UPDATE SET phases=excluded.phases',
        [attempt.stage, generation, JSON.stringify(phases)],
      );
    },
    async finish(attempt: RoomReplicaAttempt): Promise<void> {
      const { held } = await application(conn, attempt);
      if (held && held.through !== null) return;
      const cut = await captureCompletionCut(conn, roomId);
      await conn.execute(
        "INSERT INTO replica_applications VALUES(?,?,'[]',?) ON CONFLICT(stage) DO UPDATE SET through=excluded.through",
        [attempt.stage, cut.generation, cut.through],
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
