// api/engine/room/index.ts — the typed room handle: one room file, one
// transaction per tx() call, every data operation exposed inside it under
// its module's short name. The store must have been opened with the room
// schema provider (R14).
import type { Store } from '#engine/store/index.ts';
import type { ErasureCut } from '#engine/room/state.ts';
import type { Pdu } from '#engine/pdu.ts';
import type { Conn, Database } from '#engine/store/db.ts';
import type { CommitCheck } from '#engine/store/commit.ts';
import type { CapturedOwner } from '#engine/store/inspect.ts';
import * as changes from '#engine/room/changes.ts';
import * as events from '#engine/room/events.ts';
import { type EdgeOverlay, roomEdges } from '#engine/room/edges.ts';
import * as extremities from '#engine/room/extremities.ts';
import * as materialize from '#engine/room/materialize.ts';
import * as segments from '#engine/room/segments.ts';
import { roomSchema } from '#engine/room/schema.ts';
import * as state from '#engine/room/state.ts';
import * as waits from '#engine/room/waits.ts';
import * as remoteBatches from '#engine/room/remote-batches.ts';
import * as membershipReceipts from '#engine/room/membership-receipts.ts';
import * as joinObservations from '#engine/room/join-observations.ts';
import * as creationReceipt from '#engine/room/creation-receipt.ts';
import {
  eventAuthority,
  type LocalJoinObservation,
} from '#engine/room/hooks.ts';
import * as completion from '#engine/room/completion.ts';
import { replicaApplications } from './replica-applications.ts';
import type { RemoteOutcome } from '#engine/room/remote.ts';
import { orderKeys } from '#engine/room/topology.ts';
import { provesStay, recordStayStart } from './stay-proof.ts';
import * as sticky from './sticky.ts';

export { roomSchema };
export { formatCursor, parseCursor } from '#engine/room/segments.ts';
export type { WalkCursor, WalkStep } from '#engine/room/segments.ts';
export type { EventRow, Status, Walk } from '#engine/room/events.ts';
export type { StateChange, StateMap } from '#engine/room/state.ts';
export type { Segment } from '#engine/room/segments.ts';
export type { Wait } from '#engine/room/waits.ts';
export type { Change } from '#engine/room/changes.ts';

// Count only resolutions in committed attempts, not abandoned snapshots.
export const resolutionProbe = { resolutions: 0 };

function bind(
  conn: Conn,
  roomId: string,
  edges: EdgeOverlay,
  groups: state.StateGroups,
  rows: events.EventReads,
  observeSticky?: sticky.StickyObserver,
  appliedAdmissions?: RoomAdmissionOptions['appliedAdmissions'],
  authority?: ReturnType<typeof eventAuthority>,
) {
  const checked = new Set<string>();
  const check = async (id: string, pdu: Pdu) => {
    if (!authority || checked.has(id) || appliedAdmissions?.has(id)) return;
    if (
      !(await conn.query('SELECT 1 FROM roaming_room_applied WHERE event=?', [
        id,
      ])).length
    ) {
      await authority(pdu, async () => {
        if (pdu.type === 'm.room.create') {
          return String(pdu.content?.room_version);
        }
        const [create] = await conn.query(
          "SELECT pdu FROM events WHERE type='m.room.create' AND state_key='' LIMIT 1",
        );
        return String(
          create && JSON.parse(String(create.pdu)).content?.room_version,
        );
      });
    }
    checked.add(id);
  };
  return {
    stayProof: {
      record: (stay: number, event: string, boundary: 'genesis' | 'join') =>
        recordStayStart(conn, stay, event, boundary),
      proves: (stay: number, event: Pdu) => provesStay(conn, stay, event),
    },
    admit: (check: CommitCheck) => conn.admit(check),
    diagnostics: { resolutions: 0 },
    replicaApplications: replicaApplications(conn, roomId),
    creationReceipt: {
      require: (identity: string) =>
        creationReceipt.requireCreationReceipt(conn, identity),
      record: (identity: string) =>
        creationReceipt.recordCreationReceipt(conn, identity),
    },
    joinObservations: {
      transition: (
        user: string | undefined,
        data: LocalJoinObservation | undefined,
      ) => joinObservations.transitionObservation(conn, user, data),
      retain: (
        event: string,
        user: string | undefined,
        data: LocalJoinObservation | undefined,
      ) => joinObservations.retainJoinObservation(conn, event, user, data),
      complete: (event: string, data?: LocalJoinObservation) =>
        joinObservations.completeJoinObservation(conn, event, data),
    },
    completion: {
      state: () => completion.completionState(conn),
      capture: () => completion.captureCompletionCut(conn, roomId),
      accepted: () => completion.captureAcceptedCut(conn, roomId),
      receipt: (eventId: string) =>
        completion.completionReceipt(conn, roomId, eventId),
      record: (eventId: string) =>
        completion.recordCompletion(conn, roomId, eventId),
      reconcileLegacy: (eventId: string) =>
        completion.reconcileLegacyCompletion(conn, roomId, eventId),
      validate: (
        target: completion.CompletionCut | completion.CompletionTarget,
      ) => {
        if (target.roomId !== roomId) throw new Error('E_COMPLETION_ROOM');
        return 'eventId' in target
          ? completion.validateCompletion(conn, target)
          : completion.validateCompletionCut(conn, target);
      },
      complete: (generation: string, through: number) =>
        completion.markCompleted(conn, generation, through),
    },
    membershipReceipts: {
      has: (operation: string) =>
        membershipReceipts.hasMembershipReceipt(conn, operation),
      get: (operation: string, inputHash: string) =>
        membershipReceipts.membershipReceipt(conn, operation, inputHash),
      save: (
        operation: string,
        inputHash: string,
        result: Record<string, unknown>,
      ) =>
        membershipReceipts.saveMembershipReceipt(
          conn,
          operation,
          inputHash,
          result,
        ),
    },
    remoteBatches: {
      get: (operationId: string, inputHash: string) =>
        remoteBatches.remoteBatch(conn, operationId, inputHash),
      save: (
        operationId: string,
        inputHash: string,
        outcomes: RemoteOutcome[],
      ) =>
        remoteBatches.saveRemoteBatch(conn, operationId, inputHash, outcomes),
    },
    sticky: {
      head: () => sticky.stickyHead(conn),
      record: (pdu: Pdu, eventId: string, receivedTs: number, now: number) =>
        sticky.recordStickyEvent(
          conn,
          pdu,
          eventId,
          receivedTs,
          now,
          observeSticky,
        ),
      remove: (eventId: string) => sticky.deleteStickyEvent(conn, eventId),
      list: (input: { now: number; afterSeq?: number; limit?: number }) =>
        sticky.listActiveStickyEvents(conn, input, observeSticky),
    },
    events: {
      insert: async (
        id: string,
        pdu: string | Pdu,
      ) => {
        if (authority) {
          await check(id, typeof pdu === 'string' ? JSON.parse(pdu) : pdu);
        }
        await events.insertEvent(conn, id, pdu, edges);
        await waits.readyFor(conn, id);
      },
      get: (id: string) => rows.get(id),
      stored: (id: string) => rows.stored(id),
      list: (ids: readonly string[]) => rows.list(ids),
      mergeSignatures: async (
        evidence: import('./signatures.ts').SignatureEvidence,
        home = false,
      ) => {
        if (!await events.mergeEventSignatures(conn, rows, evidence, home)) {
          return false;
        }
        await changes.appendChange(conn, 'signature', evidence.eventId, {});
        return true;
      },
      ancestry: (ids: readonly string[]) => events.ancestryNodes(conn, ids),
      prevsOf: (event: string) => events.prevsOf(conn, event, edges),
      authsOf: (event: string) => events.authsOf(conn, event, edges),
      childrenOf: (prev: string) => events.childrenOf(conn, prev),
      orderKeys: (ids: readonly string[]) => orderKeys(conn, ids),
      authChildrenOf: (auth: string) => events.authChildrenOf(conn, auth),
      authClosure: (seeds: readonly string[], limit: number) =>
        events.authClosure(conn, seeds, limit, edges),
      ancestors: (
        seeds: readonly string[],
        stopAt: readonly string[],
        limit: number,
      ) => events.ancestors(conn, seeds, stopAt, limit, edges),
      getStatus: (event: string) => events.getStatus(conn, event),
      setStatus: async (event: string, status: events.Status) => {
        if (
          authority && status.grounding === 'grounded' && !checked.has(event)
        ) {
          const row = await rows.get(event);
          if (row) await check(event, JSON.parse(row.pdu));
        }
        await events.setStatus(conn, event, status);
        const receipt = appliedAdmissions?.get(event);
        if (receipt && status.grounding === 'grounded') {
          await conn.execute(
            'INSERT INTO roaming_room_applied VALUES(?,?,?,?) ON CONFLICT(event) DO NOTHING',
            [
              event,
              receipt.proof,
              receipt.homeIncarnation,
              receipt.homeSequence,
            ],
          );
        }
        await waits.readyFor(conn, event);
        // Whichever path grounds a retained local join completes its exact
        // admission context in that same transaction; it is idempotent.
        if (status.standing === 'accepted' && status.grounding === 'grounded') {
          await joinObservations.completeJoinObservation(conn, event);
        }
      },
      statuses: (ids: readonly string[]) => events.statuses(conn, ids),
      appliedAdmission: async (
        id: string,
      ): Promise<AppliedAdmission | null> => {
        const [row] = await conn.query(
          'SELECT proof,home_incarnation,home_sequence FROM roaming_room_applied WHERE event=?',
          [id],
        );
        return row
          ? {
            proof: String(row.proof),
            homeIncarnation: String(row.home_incarnation),
            homeSequence: Number(row.home_sequence),
          }
          : null;
      },
      missingCandidates: (
        latest: readonly string[],
        earliest: readonly string[],
        minimumDepth: number,
        limit: number,
      ) =>
        events.missingCandidates(conn, latest, earliest, minimumDepth, limit),
      timestampBucket: (ts: number, dir: 'f' | 'b', inclusive: boolean) =>
        events.timestampBucket(conn, ts, dir, inclusive),
      hasAnnotation: (
        target: string,
        type: string,
        sender: string,
        key: string,
      ) => events.hasAnnotation(conn, target, type, sender, key),
    },
    state: {
      groupEntries: (group: number) => groups.entries(group),
      groupMap: (group: number) => groups.map(group),
      groupKey: (group: number, type: string, stateKey: string) =>
        groups.key(group, type, stateKey),
      groupKeys: (keys: readonly state.GroupKey[]) =>
        state.groupKeys(conn, keys),
      eventStateRefs: (events: readonly string[]) =>
        state.eventStateRefs(conn, events),
      eventStateBefore: (event: string) => state.eventStateBefore(conn, event),
      eventStateAfter: (event: string) => state.eventStateAfter(conn, event),
      eventReadState: (event: string) => state.eventReadState(conn, event),
      publishedGroupsAfter: (event: string, cut?: ErasureCut) =>
        state.publishedGroupsAfter(conn, event, cut),
      publishedGroupsAfterMany: (events: readonly string[]) =>
        state.publishedGroupsAfterMany(conn, events),
      hasJoinedBefore: (userId: string, changePos: number) =>
        state.hasJoinedBefore(conn, userId, changePos),
      participationAt: (userId: string, through: number, stay: number) =>
        state.participationAt(conn, userId, through, stay),
      membershipInterrupted: (userId: string, after: number, through: number) =>
        state.membershipInterrupted(conn, userId, after, through),
      erasureCut: () => state.erasureCut(conn),
      changedByOther: (
        type: string,
        stateKey: string,
        sender: string,
        after: number,
        initial: string | null,
      ) => state.changedByOther(conn, type, stateKey, sender, after, initial),
      publishedAt: (stay: number, pos: number) =>
        state.publishedAt(conn, stay, pos),
      publishedAtMany: (points: readonly (readonly [number, number])[]) =>
        state.publishedAtMany(conn, points),
      current: (stay: number) => state.current(conn, stay),
    },
    materialize: {
      newGroup: (parent: number | null, batch: state.StateChange[]) =>
        materialize.newGroup(conn, parent, batch),
      setEventState: async (
        event: string,
        before: number | null,
        after: number | null,
        provenance: materialize.Provenance,
      ) => {
        await materialize.setEventState(conn, event, before, after, provenance);
        if (after !== null) await waits.readyFor(conn, event);
      },
      publish: (changePos: number, stay: number, group: number) =>
        materialize.publish(conn, changePos, stay, group),
      setCurrent: (stay: number, group: number) =>
        materialize.setCurrent(conn, stay, group),
    },
    segments: {
      create: (options: {
        kind: 'stay' | 'history' | 'anchor';
        prev?: number | null;
        opened_by?: string | null;
        opening_group?: number | null;
        status?: string;
      }) => segments.createSegment(conn, options),
      close: (id: number) => segments.closeSegment(conn, id),
      get: (id: number) => segments.getSegment(conn, id),
      list: () => segments.listSegments(conn),
      openStay: () => segments.openStay(conn),
      historyOf: (stay: number) => segments.historyOf(conn, stay),
      latestStay: () => segments.latestStay(conn),
      positionOf: (event: string) => segments.positionOf(conn, event),
      appendPosition: (segment: number, event: string) =>
        segments.appendPosition(conn, segment, event),
      prependPositions: (segment: number, ids: readonly string[]) =>
        segments.prependPositions(conn, segment, ids),
      positionsPage: (
        segment: number,
        from: number,
        dir: 'f' | 'b',
        limit: number,
      ) => segments.positionsPage(conn, segment, from, dir, limit),
      walkStart: (tail?: segments.WalkTail) => segments.walkStart(conn, tail),
      step: (
        cursor: segments.WalkCursor,
        dir: 'f' | 'b',
        tail?: segments.WalkTail,
      ) => segments.stepPosition(conn, cursor, dir, tail),
      page: (
        cursor: segments.WalkCursor,
        dir: 'f' | 'b',
        size: number,
        tail?: segments.WalkTail,
      ) => segments.pagePositions(conn, cursor, dir, size, tail),
      nextStayOf: (stay: number) => segments.nextStayOf(conn, stay),
    },
    extremities: {
      frontier: (stay: number) => extremities.frontier(conn, stay),
      parents: (stay: number) => extremities.parents(conn, stay),
      inherit: (previous: number, stay: number) =>
        extremities.inherit(conn, previous, stay),
      add: (stay: number, event: string) =>
        extremities.addExtremity(conn, stay, event),
      remove: (stay: number, ids: readonly string[]) =>
        extremities.removeExtremities(conn, stay, ids),
    },
    waits: {
      add: (wait: waits.Wait) => waits.addWait(conn, wait),
      for: (missing: string) => waits.waitsFor(conn, missing),
      of: (waiting: string) => waits.waitsOf(conn, waiting),
      all: () => waits.allWaits(conn),
      ready: () => waits.readyWaits(conn),
      arrive: (missing: string) => waits.readyFor(conn, missing),
      defer: (wait: waits.Wait) => waits.deferWait(conn, wait),
      expired: (now: number) => waits.expiredWaits(conn, now),
      remove: (missing: string, waiting: string, kind: string) =>
        waits.removeWait(conn, missing, waiting, kind),
      removeOf: (waiting: string) => waits.removeWaitsOf(conn, waiting),
    },
    changes: {
      localParticipation: async (event: string, user: string) => {
        const row = await rows.get(event);
        const status = await events.getStatus(conn, event);
        const pdu = row === null
          ? null
          : JSON.parse(row.pdu) as import('#engine/pdu.ts').Pdu;
        if (
          pdu?.type !== 'm.room.member' || pdu.sender !== user ||
          pdu.state_key !== user || pdu.content?.membership !== 'join' ||
          status?.standing !== 'accepted' || status.grounding !== 'grounded'
        ) throw new Error('E_LOCAL_PARTICIPATION_IDENTITY');
        await changes.recordLocalParticipation(conn, event, user);
      },
      head: () => changes.head(conn),
      append: (kind: string, event: string | null, data: unknown) =>
        changes.appendChange(conn, kind, event, data),
      after: (pos: number, limit: number) =>
        changes.changesAfter(conn, pos, limit),
      posOf: (event: string) => changes.changePosOf(conn, event),
      redactionOf: (event: string) => changes.redactionOf(conn, event),
    },
  };
}

export type RoomTx = ReturnType<typeof bind>;

export type AppliedAdmission = {
  proof: string;
  homeIncarnation: string;
  homeSequence: number;
};

export type RoomAdmissionOptions = {
  admit?: CommitCheck;
  appliedAdmissions?: ReadonlyMap<string, AppliedAdmission>;
};

export type RoomRead = {
  readonly id: string;
  readonly store: {
    server(): Promise<Pick<Database, 'query' | 'tx'>>;
    tenants(): Promise<string[]>;
    tenant(id: string): Promise<Pick<Database, 'tx'>>;
  };
  tx<T>(fn: (room: RoomTx) => Promise<T>): Promise<T>;
};

export type Room = Omit<RoomRead, 'store'> & {
  readonly id: string;
  // The opening store — the server stage's projection hook reaches the
  // server file through it (room/hooks.ts).
  readonly store: Store;
};

/** Captured room truth runs the same readers in a native read-only attempt. */
export function capturedRoom(
  store: RoomRead['store'],
  roomId: string,
  owner: CapturedOwner,
): RoomRead {
  return {
    id: roomId,
    store,
    tx: (fn) => roomTransaction(store, roomId, fn, owner.readOnly, null),
  };
}

// Initialization runs in one transaction in the store's unpublished file.
// Only the receipt escapes; ordinary room handles open after publication.
export function initializeRoom<T>(
  store: Store,
  roomId: string,
  fn: (tx: RoomTx) => Promise<T>,
  admit?: CommitCheck,
  appliedAdmissions?: RoomAdmissionOptions['appliedAdmissions'],
): Promise<T> {
  admit?.();
  return roomTransaction(
    store,
    roomId,
    fn,
    (body) => store.initializeRoom(roomId, (db) => db.tx(body), admit),
    { admit, appliedAdmissions },
    eventAuthority(store),
  );
}

// One attempt owner for normal files and unpublished initialization. The
// runner resolves only after its transaction/publication boundary succeeds.
async function roomTransaction<T>(
  store: object,
  roomId: string,
  fn: (tx: RoomTx) => Promise<T>,
  run: <R>(body: (conn: Conn) => Promise<R>) => Promise<R>,
  options: RoomAdmissionOptions | null,
  authority?: ReturnType<typeof eventAuthority>,
): Promise<T> {
  const cutoff = roomEdges.cutoff();
  // Captured files (including bases for local cuts) are not live room truth.
  const stickyAttempt = options === null
    ? undefined
    : sticky.roomStickyHeads.transaction(store, roomId);
  const { result, resolutions, edges, heads } = await run(async (conn) => {
    const edges = roomEdges.attempt(store, roomId, cutoff);
    const heads = stickyAttempt?.();
    const groups = new state.StateGroups(conn);
    const rows = new events.EventReads(conn, edges);
    const tx = bind(
      conn,
      roomId,
      edges,
      groups,
      rows,
      heads?.observe,
      options?.appliedAdmissions,
      authority,
    );
    try {
      if (options?.admit) conn.admit(options.admit);
      const result = await fn(tx);
      return { result, resolutions: tx.diagnostics.resolutions, edges, heads };
    } finally {
      // Cache hits must not let an escaped RoomTx outlive its Conn.
      edges.release();
      groups.release();
      rows.release();
    }
  });
  edges.commit();
  heads?.commit();
  resolutionProbe.resolutions += resolutions;
  return result;
}

export async function openRoom(
  store: Store,
  roomId: string,
  options: RoomAdmissionOptions & { create?: boolean } = {},
): Promise<Room> {
  options.admit?.();
  const db: Database = await store.room(roomId, options);
  return {
    id: roomId,
    store,
    tx: (fn) =>
      roomTransaction(
        store,
        roomId,
        fn,
        (body) => db.tx(body),
        options,
        eventAuthority(store),
      ),
  };
}
