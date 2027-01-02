// Import existing logical-server participation, never perform a second join.
// The authenticated home manifest selects the scope; original signed PDUs and
// their complete state/auth evidence must still pass ordinary Matrix admission.
import { domainOf } from '#engine/ids.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { Pdu } from '#engine/pdu.ts';
import type { Store } from '#engine/store/index.ts';
import { assertServerAllowed } from './acl.ts';
import { roomCreateId } from './build.ts';
import type { KeyResolver } from './deps.ts';
import { registerCreatedRoom } from './hooks.ts';
import { initializeRoom, openRoom, type Room, type RoomTx } from './index.ts';
import { afterRoomCommit, ingestInTx } from './ingest.ts';
import {
  recordReplicaPhase,
  type ReplicaPhase,
  replicaPhaseDone,
  type RoomReplicaAttempt,
  withRoomReplicaCommit,
} from './replica-applications.ts';
import {
  authorizeSnapshotEvent,
  type SnapshotInput,
  verifySnapshot,
} from './snapshot.ts';
import {
  assertAuthorizedSnapshotBoundary,
  installSnapshotBoundary,
  stageSnapshotEvidence,
} from './snapshot-install.ts';
import { oversizedOf, verify } from './verify.ts';

export { exportReplicaRoom, type ReplicaRoom } from './replica-export.ts';
export { importReplicaRoom, projectRoomReplica } from './replica-import.ts';

export type ReplicaBoundary = {
  roomId: string;
  roomVersion: string;
  cut: number;
  resident: string;
  join: Pdu;
  state: Pdu[];
  authChain: Pdu[];
};

/** Read the authentic opening event, its before-state and all required auth
 * bytes in one source snapshot. The cut is an export watermark only; receiver
 * positions/groups are allocated by its own domain owners. Missing retained
 * evidence is unavailable, never a current-state substitute or a partial pack. */
export function exportReplicaBoundary(
  room: Room,
  eventId: string,
  self: string,
): Promise<ReplicaBoundary> {
  return room.tx(async (tx) => {
    const stay = (await tx.segments.list()).find((segment) =>
      segment.kind === 'stay' && segment.opened_by === eventId
    );
    const status = await tx.events.getStatus(eventId);
    const row = await tx.events.get(eventId);
    const before = await tx.state.eventStateBefore(eventId);
    if (
      !stay || !row || !before || status?.standing !== 'accepted' ||
      status.grounding !== 'grounded'
    ) {
      throw new MatrixError(
        503,
        'M_UNAVAILABLE',
        'replica participation boundary is not retained',
      );
    }
    const join = JSON.parse(row.pdu) as Pdu;
    if (
      join.type !== 'm.room.member' || join.state_key !== join.sender ||
      domainOf(join.sender) !== self || join.content?.membership !== 'join'
    ) {
      throw new MatrixError(
        400,
        'M_BAD_JSON',
        'replica requires authentic local participation',
      );
    }
    const map = await tx.state.groupMap(before.group);
    const stateIds = [...new Set(map.values())].sort();
    const queue = [...stateIds, ...(join.auth_events ?? [])];
    const pack = new Map<string, Pdu>();
    for (let index = 0; index < queue.length; index++) {
      const id = queue[index];
      if (pack.has(id)) continue;
      const event = await tx.events.get(id);
      if (event === null) {
        throw new MatrixError(
          503,
          'M_UNAVAILABLE',
          'required replica auth/state evidence is unavailable',
        );
      }
      const pdu = JSON.parse(event.pdu) as Pdu;
      pack.set(id, pdu);
      queue.push(...(pdu.auth_events ?? []));
    }
    const createId = map.get('m.room.create\0');
    const create = createId === undefined ? undefined : pack.get(createId);
    if (typeof create?.content?.room_version !== 'string') {
      throw new MatrixError(
        503,
        'M_UNAVAILABLE',
        'replica room version is unavailable',
      );
    }
    return {
      roomId: room.id,
      roomVersion: create.content.room_version,
      cut: await tx.changes.head(),
      resident: status.origin ?? self,
      join,
      state: stateIds.map((id) => pack.get(id)!),
      authChain: [...pack].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map((
        [, pdu],
      ) => pdu),
    };
  });
}

export async function importReplicaBoundary(
  store: Store,
  input: SnapshotInput & {
    join: Pdu;
    reconcile?: boolean;
    phase?: ReplicaPhase;
  } & import('./index.ts').RoomAdmissionOptions,
): Promise<{ roomId: string; eventId: string }> {
  const verified = await verifySnapshot(input);
  const admitted = await verify(input.join, input.roomVersion, input.keys, {
    roomId: input.roomId,
  });
  const join = admitted.pdu;
  if (
    join.type !== 'm.room.member' || join.state_key !== join.sender ||
    domainOf(join.sender) !== input.self || join.content?.membership !== 'join'
  ) {
    throw new MatrixError(
      400,
      'M_BAD_JSON',
      'replica requires authentic local participation',
    );
  }
  await authorizeSnapshotEvent(join, input.roomVersion, verified);
  const aclId = verified.snapshot.get('m.room.server_acl\0');
  const acl = aclId === undefined
    ? null
    : verified.pack.get(aclId)?.content ?? {};
  assertServerAllowed(input.self, acl);
  assertServerAllowed(input.resident, acl);
  const room = await withRoomReplicaCommit(
    input.roomId,
    input.phase?.attempt,
    async () => {
      const room = await openRoom(store, input.roomId, {
        create: true,
        admit: input.admit,
        appliedAdmissions: input.appliedAdmissions,
      });
      await room.tx(async (tx) => {
        if (await replicaPhaseDone(tx, input.phase)) return;
        const existing = await tx.events.getStatus(admitted.eventId);
        const stays = (await tx.segments.list()).filter((segment) =>
          segment.kind === 'stay'
        );
        if (
          stays.some((stay) => stay.opened_by === admitted.eventId) &&
          existing?.standing === 'accepted' && existing.grounding === 'grounded'
        ) return await recordReplicaPhase(tx, input.phase);
        const active = await tx.segments.openStay();
        if (active !== null && !input.reconcile) {
          throw new MatrixError(
            400,
            'M_BAD_STATE',
            'replica already has an unrelated active boundary',
          );
        }
        const previous = stays.at(-1) ?? null;
        if (
          previous !== null &&
          await roomCreateId(tx, previous.id) !== verified.createId
        ) {
          throw new MatrixError(
            400,
            'M_BAD_JSON',
            'snapshot replaces the room create',
          );
        }
        // A previously grounded join is retained history, not permission to
        // reopen again after a later local departure.
        if (input.reconcile && existing?.grounding === 'grounded') {
          return await recordReplicaPhase(tx, input.phase);
        }
        if (active !== null) {
          // A source's new stay is not a new receiver stay. Verify its evidence,
          // then let ordinary ingest retain and resolve this branch locally.
          await stageSnapshotEvidence(tx, verified, admitted.eventId);
          await assertAuthorizedSnapshotBoundary(tx, verified);
          const result = await ingestInTx(tx, input.roomId, join, {
            remote: {
              origin: input.resident,
              self: input.self,
              oversized: admitted.oversized,
              ungroundedMs: 0,
              promoteEvidence: true,
              boundary: verified.snapshot,
            },
          });
          if (result.grounding !== 'grounded') {
            throw new MatrixError(
              503,
              'M_UNAVAILABLE',
              'replica join did not ground',
            );
          }
          return await recordReplicaPhase(tx, input.phase);
        }
        await installSnapshotBoundary(tx, {
          roomId: input.roomId,
          roomVersion: input.roomVersion,
          event: join,
          verified,
          resident: input.resident,
          self: input.self,
          previousStay: previous?.id ?? null,
          preserveFrontier: input.reconcile,
        });
        await recordReplicaPhase(tx, input.phase);
      });
      await registerCreatedRoom(store, input.roomId);
      return room;
    },
  );
  await afterRoomCommit(room, input.self);
  return { roomId: input.roomId, eventId: admitted.eventId };
}

/** Locally created rooms have no imported join boundary. Replaying their actual
 * genesis preserves the create event's genuine empty before-state as well as
 * the creator's existing participation, with no newly authored event. */
export async function importReplicaGenesis(
  store: Store,
  input: {
    roomId: string;
    roomVersion: string;
    self: string;
    keys: KeyResolver;
    create: Pdu;
    join: Pdu;
    phase?: ReplicaPhase;
    retained?: {
      attempt: RoomReplicaAttempt;
      authorize(): Promise<void>;
      finish(tx: RoomTx, known: boolean): Promise<void>;
    };
  } & import('./index.ts').RoomAdmissionOptions,
): Promise<{ roomId: string; eventId: string }> {
  const verified = await verifySnapshot({
    ...input,
    resident: input.self,
    state: [input.create],
    authChain: [],
  });
  const create = verified.pack.get(verified.createId)!;
  const admitted = await verify(input.join, input.roomVersion, input.keys, {
    roomId: input.roomId,
  });
  const join = admitted.pdu;
  if (
    domainOf(create.sender) !== input.self || join.type !== 'm.room.member' ||
    join.state_key !== join.sender || domainOf(join.sender) !== input.self ||
    join.content?.membership !== 'join' || join.prev_events?.length !== 1 ||
    join.prev_events[0] !== verified.createId
  ) {
    throw new MatrixError(
      400,
      'M_BAD_JSON',
      'replica requires original local genesis participation',
    );
  }
  await authorizeSnapshotEvent(join, input.roomVersion, verified);
  const room = await withRoomReplicaCommit(
    input.roomId,
    input.retained?.attempt ?? input.phase?.attempt,
    async function commitReplicaGenesis() {
      await input.retained?.authorize();
      let existing;
      try {
        existing = await openRoom(store, input.roomId, {
          admit: input.admit,
          appliedAdmissions: input.appliedAdmissions,
        });
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      if (existing) {
        const same = await existing.tx(async (tx) => {
          if (await replicaPhaseDone(tx, input.phase)) return true;
          for (const eventId of [verified.createId, admitted.eventId]) {
            const status = await tx.events.getStatus(eventId);
            if (
              status?.standing !== 'accepted' || status.grounding !== 'grounded'
            ) return false;
          }
          await input.retained?.finish(tx, true);
          await recordReplicaPhase(tx, input.phase);
          return true;
        });
        if (!same) {
          throw new MatrixError(
            400,
            'M_BAD_STATE',
            'replica already has an unrelated genesis',
          );
        }
        await registerCreatedRoom(store, input.roomId);
        return existing;
      }
      await initializeRoom(
        store,
        input.roomId,
        async (tx) => {
          const group = await tx.materialize.newGroup(null, []);
          const stay = await tx.segments.create({
            kind: 'stay',
            opening_group: group,
          });
          for (const pdu of [create, join]) {
            const result = await ingestInTx(tx, input.roomId, pdu, {
              remote: {
                origin: input.self,
                self: input.self,
                oversized: oversizedOf(pdu, input.roomVersion),
                ungroundedMs: 0,
              },
              initializing: true,
            });
            if (
              result.standing !== 'accepted' || result.grounding !== 'grounded'
            ) {
              throw new MatrixError(
                400,
                'M_BAD_JSON',
                'replica genesis failed normal ingest',
              );
            }
          }
          await tx.stayProof.record(stay, admitted.eventId, 'genesis');
          await input.retained?.finish(tx, false);
          await recordReplicaPhase(tx, input.phase);
        },
        input.admit,
        input.appliedAdmissions,
      );
      await registerCreatedRoom(store, input.roomId);
      return await openRoom(store, input.roomId);
    },
  );
  if (!input.retained) await afterRoomCommit(room, input.self);
  return { roomId: input.roomId, eventId: admitted.eventId };
}
