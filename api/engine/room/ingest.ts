// api/engine/room/ingest.ts — local ingest (3b) and the shared locked
// pipeline remote ingest composes (3c-1): one room transaction per
// event/batch, under the per-room lock. The pipeline (requirements
// §4.1/§4.3, old ingest's locked steps): version gate and format guards,
// idempotent redelivery, prev grounding, state before (single-prev
// aliases the parent's after-group — never a resolution), auth chain /
// state / current (soft-fail) checks, standing, event + edges + status +
// event-state refs, extremities (accepted events consume their prevs,
// walking back through flagged ancestors), positions, the change log
// (event, publication via the event's change pos, membership change,
// delivery intent), and the current-state publication through
// materialize(). Rejected events are stored too (standing rejected),
// never published, never extremities (G11).
//
// The remote shape (opts.remote): depth and declared-auth-set checks are
// relaxed (old steps 7/10 — remote events passed the bounds in
// verify.ts and rules 1–2 only apply), verify()'s oversized verdict is a
// stored state-reject, the delivering server is recorded as the status
// origin, no delivery intent is emitted (we do not forward remote
// events), prevs that stay missing land the event `pending` with waits
// rows (R10 — or dropped when ungroundedMs is 0), a pending redelivery
// falls through to a real re-ingest (ruling B), and a gap tip recovered
// with a fetched state uses it as the imported before-state boundary
// only when its own prevs are genuinely absent (R5/G1; with grounded
// parents held, their after-states resolve instead — P15). resumeWaits
// is the recheck driver: a later arrival of what a wait missed re-runs
// it (old ruling B).
import { assertCanonicalNumbers, canonicalJson } from '#engine/canonical.ts';
import { domainOf } from '#engine/ids.ts';
import { eventIdFor } from '#engine/eventid.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import {
  admitLocalJoin,
  completeRoomWrite,
  enrollCompletion,
  enrollRoomWrite,
  prepareJoinObservation,
  prepareMembershipAdmission,
  requireCompletionOwner,
  withMembershipFence,
} from '#engine/room/hooks.ts';
import type { Pdu } from '#engine/pdu.ts';
import {
  getRulebook,
  type RoomVersionSpec,
  type StateMap,
} from '#engine/rulebook/index.ts';
import {
  namedLevel,
  parsePowerLevels,
  requiredLevel,
  userPowerLevel,
} from '#engine/rulebook/power-levels.ts';
import { contentHashOf } from '#engine/signing-primitives.js';
import {
  buildInTx,
  type BuildPartial,
  checkDeclaredAuth,
  clearDependencyWaits,
  loadRulebookStore,
  resolvePrevs,
  roomCreateId,
  roomVersionOf,
  stateBefore,
  stayForEvent,
  ungroundedPrevs,
  unresolvedAuthDeps,
  withRulebookEvent,
} from '#engine/room/build.ts';
import {
  decideHeldEvidencePlacementInTx,
  resolveEvidenceInTx,
} from '#engine/room/evidence.ts';
import type { Grounding } from '#engine/room/events.ts';
import { projectAfterWrite } from '#engine/room/hooks.ts';
import type { EventRow, Room, RoomTx } from '#engine/room/index.ts';
import { withRoomLock } from '#engine/room/lock.ts';
import {
  redactionEffectAllowed,
  redactionTarget,
} from '#engine/room/redaction.ts';
import { prepareSigner, type Signer } from '#engine/room/signer.ts';
import { mapEntries } from '#engine/room/state.ts';
import { copyEventReceipt, oversizedOf } from '#engine/room/verify.ts';
import { assertLocalEncryption } from '#engine/room/encryption-policy.ts';
import { assertAcl } from '#engine/room/acl.ts';
import type {
  CompletionCut,
  CompletionTarget,
} from '#engine/room/completion.ts';

export type Standing = 'accepted' | 'rejected' | 'soft_failed';
export type UnresolvedCause = 'prev' | 'auth' | 'both';

export type IngestLocalResult = {
  eventId: string;
  standing: Standing;
  reason: 'auth' | 'state' | null;
  rule: string | null;
  grounding: Grounding;
  // False only for the remote terminal drop (ungroundedMs = 0): the
  // event is not stored at all (old ruling B).
  stored: boolean;
  // True when the result is the idempotency receipt of an event the
  // room already held grounded (no second write).
  receipt: boolean;
  event: EventRow;
  completion?: CompletionTarget;
  unresolved?: UnresolvedCause;
};

// The remote shape of an ingest (3c-1): the delivering server, our own
// server name (the I15 stay closure), verify()'s lenient-size verdict,
// the terminal rule for events whose prevs stay missing, and — for a
// gap tip recovered via /state_ids — the imported before-state boundary.
export type RemoteIngest = {
  origin: string;
  self: string;
  oversized: boolean;
  ungroundedMs: number;
  boundary?: StateMap;
  // A verified live recovery can promote an auth-only snapshot outlier. It
  // still needs genuine prevs or an admitted boundary and all ordinary auth.
  promoteEvidence?: boolean;
  // Resident-side send_join/send_leave: forward to the other room servers.
  // The only closed-stay write is an invited remote user's self-rejection.
  residentMembership?: boolean;
};

function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((x) => set.has(x));
}

function membershipOfPdu(pdu: string): string | null {
  const membership = (JSON.parse(pdu) as Pdu).content?.membership;
  return typeof membership === 'string' ? membership : null;
}

// Build + ingest as one critical section (old authorAndIngest): the build
// reads the live extremities and the ingest consumes them, so a concurrent
// op always authors on the live tip.
export async function sendLocal(
  room: Room,
  partial: BuildPartial,
  signer: Signer,
  submission?: LocalSubmission,
): Promise<IngestLocalResult> {
  return await submitLocal(
    room,
    signer,
    (tx, permit) => buildInTx(tx, room.id, partial, permit),
    submission,
    localJoiningUser(partial),
    true,
    localMembershipAuthor(partial, signer.serverName),
  );
}

export type StateUpdate = (
  current: Record<string, unknown> | undefined,
  spec: RoomVersionSpec,
) => Record<string, unknown> | null;

// Decide conditional state changes on the same live snapshot that builds and
// ingests them. Callers cannot carry a read across the room-write boundary.
export async function updateLocalState(
  room: Room,
  sender: string,
  type: string,
  stateKey: string,
  update: StateUpdate,
  signer: Signer,
  stickyDurationMs: number | null = null,
): Promise<IngestLocalResult | null> {
  return await submitLocal(room, signer, async (tx, permit) => {
    const stay = await tx.segments.latestStay();
    if (stay === null) throw new Error('E_NO_STAY: ' + room.id);
    const group = await tx.state.current(stay.id);
    const id = group === null
      ? null
      : await tx.state.groupKey(group, type, stateKey);
    const row = id === null ? null : await tx.events.get(id);
    const current = row === null ? undefined : JSON.parse(row.pdu) as Pdu;
    const content = update(
      current?.content,
      getRulebook(await roomVersionOf(tx, stay.id)).spec,
    );
    if (content === null) return null;
    assertCanonicalNumbers(content);
    if (
      stickyDurationMs === null && current?.sender === sender &&
      canonicalJson(current.content ?? {}) === canonicalJson(content)
    ) return current;
    return await buildInTx(tx, room.id, {
      type,
      state_key: stateKey,
      sender,
      content,
      origin_server_ts: Date.now(),
      ...(stickyDurationMs === null
        ? {}
        : { msc4354_sticky: { duration_ms: stickyDurationMs } }),
    }, permit);
  }, undefined);
}

// Only client message composition selects acceptance. The existing helpers keep
// their explicit completed return contract for dependent/internal operations.
export async function acceptLocal(
  room: Room,
  partial: BuildPartial,
  signer: Signer,
  submission: LocalSubmission,
): Promise<IngestLocalResult> {
  return await submitLocal(
    room,
    signer,
    (tx, permit) => buildInTx(tx, room.id, partial, permit),
    submission,
    localJoiningUser(partial),
    false,
    localMembershipAuthor(partial, signer.serverName),
  );
}

export async function assertLocalAnnotation(
  tx: RoomTx,
  partial: BuildPartial,
): Promise<void> {
  const relation = partial.content['m.relates_to'] as {
    rel_type?: unknown;
    event_id?: unknown;
    key?: unknown;
  } | null;
  if (
    relation?.rel_type !== 'm.annotation' ||
    typeof relation.event_id !== 'string' || typeof relation.key !== 'string'
  ) return;
  if (
    await tx.events.hasAnnotation(
      relation.event_id,
      partial.type,
      partial.sender,
      relation.key,
    )
  ) {
    throw new MatrixError(
      400,
      'M_DUPLICATE_ANNOTATION',
      "Can't send same reaction twice",
    );
  }
}

function localJoiningUser(event: BuildPartial): string | undefined {
  return event.type === 'm.room.member' && event.state_key === event.sender &&
      ['join', 'knock'].includes(String(event.content.membership))
    ? event.sender
    : undefined;
}

function localMembershipAuthor(event: BuildPartial, self: string) {
  return event.type === 'm.room.member' && domainOf(event.sender) === self
    ? {
      userId: event.sender,
      allowAbsent: localJoiningUser(event) !== undefined,
      visibilityUser: event.content.membership === 'invite' &&
          typeof event.state_key === 'string' &&
          domainOf(event.state_key) === self
        ? event.state_key
        : undefined,
    }
    : undefined;
}

export type PreparedSubmission = { eventId: string; pdu: Pdu | null };
export type LocalSubmission = {
  // Read-only precondition: before fresh preparation and again in the actual
  // room-write transaction. Grounded receipts reconcile without re-admission.
  admit?(tx: RoomTx): Promise<void>;
  lookup(): Promise<PreparedSubmission | null>;
  prepare(
    pdu: Pdu,
    admit?: import('#engine/store/commit.ts').CommitCheck,
  ): Promise<PreparedSubmission>;
  confirm?(prepared: PreparedSubmission): Promise<void>;
  finish(
    eventId: string,
    accepted: boolean,
    target?: CompletionTarget,
  ): Promise<void>;
};

async function submissionReceipt(
  tx: RoomTx,
  eventId: string,
  prepared: Pdu | null,
): Promise<IngestLocalResult | null> {
  const event = await tx.events.get(eventId);
  if (event === null) return null;
  const status = await tx.events.getStatus(eventId);
  if (status === null || status.grounding !== 'grounded') {
    throw new Error('E_SUBMISSION_STATUS: ' + eventId);
  }
  if (
    prepared !== null &&
    await tx.events.stored(eventId) !==
      canonicalJson(prepared as unknown as Record<string, unknown>)
  ) {
    throw new Error('E_SUBMISSION_PDU_MISMATCH: ' + eventId);
  }
  const completion = await tx.completion.receipt(eventId) ??
    await tx.completion.reconcileLegacy(eventId);
  return {
    eventId,
    completion,
    event,
    standing: status.standing,
    grounding: status.grounding,
    reason: null,
    rule: null,
    stored: true,
    receipt: true,
  };
}

// Persist exact signed bytes before the room commit. A retry reconciles by
// event id before lifecycle/permission checks, without authoring on a new tip.
// Cross-file writes stay outside retryable room transactions.
function submitLocal(
  room: Room,
  signer: Signer,
  build: (tx: RoomTx, signer: Signer) => Promise<Pdu>,
  submission?: LocalSubmission,
  joiningUser?: string,
  completed?: boolean,
  membership?: {
    userId: string;
    allowAbsent: boolean;
    visibilityUser?: string;
  },
): Promise<IngestLocalResult>;
function submitLocal(
  room: Room,
  signer: Signer,
  build: (tx: RoomTx, signer: Signer) => Promise<Pdu | null>,
  submission: undefined,
): Promise<IngestLocalResult | null>;
async function submitLocal(
  room: Room,
  signer: Signer,
  build: (tx: RoomTx, signer: Signer) => Promise<Pdu | null>,
  submission?: LocalSubmission,
  joiningUser?: string,
  completed = true,
  membership?: {
    userId: string;
    allowAbsent: boolean;
    visibilityUser?: string;
  },
): Promise<IngestLocalResult | null> {
  return await room.store.accept(async () => {
    if (!completed) requireCompletionOwner();
    let committed: IngestLocalResult | null | undefined;
    let result: IngestLocalResult | null;
    try {
      result = await withRoomLock(room.id, async () => {
        if (joiningUser !== undefined) {
          await admitLocalJoin(room.store, room.id, joiningUser);
        }
        const visibilityUser = membership?.visibilityUser ?? joiningUser;
        const observation = visibilityUser === undefined
          ? undefined
          : await prepareJoinObservation(room.store, room.id, visibilityUser);
        let prepared = await submission?.lookup() ?? null;
        // Exact committed work needs completion repair, not fresh scope. The
        // new-work fence still covers a prepared event that has not committed.
        if (membership && submission && prepared) {
          const receipt = await room.tx((tx) =>
            submissionReceipt(tx, prepared!.eventId, prepared!.pdu)
          );
          if (receipt) {
            committed = receipt;
            await submission.finish(
              receipt.eventId,
              receipt.standing !== 'rejected',
              receipt.completion,
            );
            return receipt;
          }
        }
        const admission = membership
          ? await prepareMembershipAdmission(
            room.store,
            room.id,
            membership.userId,
            membership.allowAbsent,
          )
          : undefined;
        if (submission === undefined) {
          const permit = await prepareSigner(signer);
          committed = await room.tx((tx) =>
            withMembershipFence(admission, tx, async () => {
              const pdu = await build(tx, permit);
              if (pdu === null) return null;
              await assertLocalAnnotation(tx, pdu);
              const transition = await tx.joinObservations.transition(
                visibilityUser,
                observation,
              );
              const result = await ingestInTx(tx, room.id, pdu, {
                self: signer.serverName,
              });
              if (
                !result.receipt && result.standing === 'accepted' &&
                ['join', 'invite'].includes(String(pdu.content?.membership))
              ) await tx.joinObservations.complete(result.eventId, transition);
              return result;
            })
          );
          return committed;
        }
        const receipt = prepared === null
          ? null
          : await room.tx((tx) =>
            submissionReceipt(tx, prepared!.eventId, prepared!.pdu)
          );
        const permit = receipt === null
          ? await prepareSigner(signer)
          : undefined;
        if (prepared === null) {
          const built = await room.tx((tx) =>
            withMembershipFence(admission, tx, async () => {
              await submission.admit?.(tx);
              const pdu = await build(tx, permit!);
              if (pdu === null) throw new Error('E_SUBMISSION_BUILD_MISSING');
              await assertLocalAnnotation(tx, pdu);
              const stay = await tx.segments.openStay();
              const group = stay === null
                ? null
                : await tx.state.current(stay.id);
              await assertLocalEncryption(
                tx,
                group,
                pdu as BuildPartial,
                signer.serverName,
              );
              if (
                ['join', 'invite'].includes(String(pdu.content?.membership))
              ) {
                await tx.joinObservations.retain(
                  String(pdu.event_id),
                  visibilityUser,
                  observation,
                );
              }
              return pdu;
            })
          );
          prepared = await submission.prepare(built, permit!.admit);
        }
        if (receipt === null) await submission.confirm?.(prepared);
        const result = await room.tx(async (tx) => {
          const receipt = await submissionReceipt(
            tx,
            prepared.eventId,
            prepared.pdu,
          );
          if (receipt !== null) return receipt;
          if (permit?.admit) tx.admit(permit.admit);
          return await withMembershipFence(admission, tx, async () => {
            await submission.admit?.(tx);
            if (prepared.pdu === null) {
              throw new Error(
                'E_SUBMISSION_EVENT_MISSING: ' + prepared.eventId,
              );
            }
            if (prepared.pdu.event_id !== prepared.eventId) {
              throw new Error('E_SUBMISSION_ID_MISMATCH');
            }
            await assertLocalAnnotation(tx, prepared.pdu);
            const result = await ingestInTx(tx, room.id, prepared.pdu, {
              self: signer.serverName,
            });
            if (
              !result.receipt && result.standing === 'accepted' &&
              ['join', 'invite'].includes(
                String(prepared.pdu.content?.membership),
              )
            ) await tx.joinObservations.complete(result.eventId);
            return result;
          });
        });
        committed = result;
        await submission.finish(
          result.eventId,
          result.standing !== 'rejected',
          result.completion,
        );
        return result;
      });
    } finally {
      // Tenant finish may fail AFTER room commit. That durable room obligation is
      // still enrolled; it never belongs to the response's successful lifetime.
      if (committed?.completion !== undefined) {
        enrollCompletion(
          room,
          signer.serverName,
          committed.completion,
        );
      }
    }
    // A wait naming this event (a redaction target, a missing prev) is
    // re-run now that it has arrived (R10 — the 3c recheck driver).
    if (result === null) {
      await projectAfterWrite(room.store, room.id);
    } else if (completed) {
      await afterLocalCommit(room, result.eventId, signer.serverName);
    }
    return result;
  });
}

// Ingest an already-built local PDU: the per-room lock and the room
// transaction are acquired here (R13). Everything the event writes commits
// or rolls back together (G11). `self` is the authoring Signer's server,
// explicit (R16): the event must carry a signature by it; extra caller-
// verified signatures (a countersigned invite) are allowed.
export async function ingestLocal(
  room: Room,
  pdu: Pdu,
  self: string,
  admission?: (tx: RoomTx) => Promise<void>,
): Promise<IngestLocalResult> {
  const result = await withRoomLock(
    room.id,
    async () => {
      const user = localJoiningUser(pdu as BuildPartial);
      if (user !== undefined) await admitLocalJoin(room.store, room.id, user);
      const membership = localMembershipAuthor(pdu as BuildPartial, self);
      const visibilityUser = membership?.visibilityUser ?? user;
      const observation = visibilityUser === undefined
        ? undefined
        : await prepareJoinObservation(room.store, room.id, visibilityUser);
      const scope = membership
        ? await prepareMembershipAdmission(
          room.store,
          room.id,
          membership.userId,
          membership.allowAbsent,
        )
        : undefined;
      return await room.tx((tx) =>
        withMembershipFence(scope, tx, async () => {
          await admission?.(tx);
          const transition = await tx.joinObservations.transition(
            visibilityUser,
            observation,
          );
          const result = await ingestInTx(tx, room.id, pdu, { self });
          if (
            !result.receipt && result.standing === 'accepted' &&
            ['join', 'invite'].includes(String(pdu.content?.membership))
          ) await tx.joinObservations.complete(result.eventId, transition);
          return result;
        })
      );
    },
  );
  await afterLocalCommit(room, result.eventId, self);
  return result;
}

// The recheck trigger: an event that gained waiters re-runs them after
// the current lock is released (each recheck is a locked ingest of its
// own; network never runs here).
export async function afterLocalCommit(
  room: Room,
  eventId: string,
  self: string,
): Promise<void> {
  await afterRoomCommit(room, self, [eventId]);
}

// What a writer's caller waits for after its room commit. 'published' callers
// need the completed state (local sends, joins, history). 'accepted' callers
// answer once the commit is durable: the committed head is the obligation and
// the store-lifetime owner (or startup discovery) completes it.
export type CommitWait = 'published' | 'accepted';

// Every arrival-capable composition completes the same durable dependency
// queue before projection, including history and snapshot evidence. Call only
// after releasing the room lock; recovery acquires it for each eligible job.
export async function afterRoomCommit(
  room: Room,
  self: string,
  arrived: readonly string[] = [],
  signal?: AbortSignal,
  wait: CommitWait = 'published',
  observeCompleted?: (cut: CompletionCut) => void,
): Promise<void> {
  if (wait === 'accepted' && await enrollRoomWrite(room, self)) return;
  const owned = completeRoomWrite(room, self, signal);
  if (owned !== undefined) {
    const completed = await owned;
    observeCompleted?.(completed);
    return;
  }
  try {
    await resumeWaits(room, { self, signal }, arrived);
  } finally {
    await projectAfterWrite(room.store, room.id);
  }
}

// The tx-scoped core: the caller holds the room lock and composes (the
// genesis stay creation, createRoom's sequence, remote batches, rollback
// tests). The local path takes `self` explicitly (R16): the event must
// carry a signature by it — extra caller-verified signatures are allowed
// (the countersigned invite; the caller proves them before ingesting).
export async function ingestInTx(
  tx: RoomTx,
  roomId: string,
  pdu: Pdu,
  opts: IngestOptions = {},
): Promise<IngestLocalResult> {
  const admission = await evaluateIngest(tx, roomId, pdu, opts);
  if (admission.kind === 'finished') return admission.result;
  return await storeGroundedIngest(tx, admission);
}

type IngestOptions = {
  remote?: RemoteIngest;
  self?: string;
  initializing?: boolean;
};

/** Check a newly built local event against the room cut, without acquiring a
 * writer or minting a completion receipt. The consumer owns its commit. */
export async function joinedRoomUsers(
  tx: RoomTx,
  state: ReadonlyMap<string, string>,
  pending?: { id: string; pdu: Pdu },
) {
  const users = new Set<string>();
  for (const [key, id] of state) {
    if (!key.startsWith('m.room.member\0')) continue;
    const bytes = id === pending?.id
      ? JSON.stringify(pending.pdu)
      : (await tx.events.get(id))?.pdu;
    if (bytes !== undefined && membershipOfPdu(bytes) === 'join') {
      users.add(key.slice('m.room.member\0'.length));
    }
  }
  return users;
}

export async function eventDeliveryDestinations(
  tx: RoomTx,
  before: ReadonlyMap<string, string>,
  pdu: Pdu,
  eventId: string,
  self: string,
  origin?: string,
) {
  const stateKey = pdu.state_key ?? null;
  const after = new Map(before);
  if (stateKey !== null) after.set(String(pdu.type) + '\0' + stateKey, eventId);
  const destinations = new Set<string>();
  for (const map of [before, after]) {
    for (const user of await joinedRoomUsers(tx, map, { id: eventId, pdu })) {
      destinations.add(domainOf(user));
    }
  }
  if (pdu.type === 'm.room.member' && stateKey !== null) {
    destinations.add(domainOf(stateKey));
  }
  destinations.delete(self);
  if (origin !== undefined) destinations.delete(origin);
  return [...destinations].sort();
}

export async function evaluateLocalEvent(
  tx: RoomTx,
  roomId: string,
  pdu: Pdu,
  signer: Pick<Signer, 'serverName'>,
) {
  const admission = await evaluateIngest(tx, roomId, pdu, {
    self: signer.serverName,
    checkOnly: true,
  });
  if (admission.kind === 'finished') {
    throw new Error('E_LOCAL_ADMISSION_RESULT');
  }
  const { eventId, stay, createId, before, standing, reason, rule } = admission;
  return {
    eventId,
    stay: stay.id,
    createId,
    before,
    standing,
    reason,
    rule,
    async frontier(tx: RoomTx) {
      const consume = await consumedExtremities(
        tx,
        admission.extremityIds,
        admission.prevs.ids,
      );
      return [
        ...admission.extremityIds.filter((id) => !consume.has(id)),
        eventId,
      ].sort();
    },
    resolvePublication(tx: RoomTx, frontier: readonly string[]) {
      return successorPublication(tx, frontier, admission, pdu);
    },
  };
}

async function evaluateIngest(
  tx: RoomTx,
  roomId: string,
  pdu: Pdu,
  opts:
    | (IngestOptions & { checkOnly?: never })
    | { checkOnly: true; self: string; remote?: never; initializing?: never },
) {
  const remote = opts.remote ?? null;
  const isCreate = pdu.type === 'm.room.create' &&
    (pdu.prev_events ?? []).length === 0;
  const stay = remote === null ||
      (remote.residentMembership === true &&
        domainOf(pdu.sender) === remote.origin && remote.origin !== remote.self)
    ? await stayForEvent(tx, pdu as BuildPartial)
    : await tx.segments.openStay();
  if (stay === null) {
    throw new Error('E_ROOM_ARCHIVED: no open stay for ' + roomId);
  }
  const createId = await roomCreateId(tx, stay.id);
  const version = isCreate && createId === null
    ? String(pdu.content?.room_version)
    : await roomVersionOf(tx, stay.id);
  const rulebook = getRulebook(version); // unknown: never a default

  // Format guards (the old prechecks): thrown before any write.
  if ((pdu.prev_events ?? []).length > 20) {
    throw new Error('M_TOO_MANY_PREV_EVENTS: v11 allows at most 20');
  }
  if ((pdu.auth_events ?? []).length > 10) {
    throw new Error('M_TOO_MANY_AUTH_EVENTS: v11 allows at most 10');
  }
  // unsigned is stripped on receipt — never stored (it is covered by
  // neither the signatures nor the content hash).
  pdu = copyEventReceipt(pdu);
  delete pdu.unsigned;
  let expect: string;
  try {
    expect = await eventIdFor(
      pdu as unknown as Record<string, unknown>,
      version,
    );
  } catch (e) {
    throw new Error('M_BAD_EVENT: ' + String(e));
  }
  if (expect !== pdu.event_id) {
    throw new Error('M_BAD_EVENT: event_id does not recompute');
  }
  const eventId = String(pdu.event_id);
  if (
    rulebook.spec.roomIdFromCreateEvent && pdu.type === 'm.room.create' &&
    roomId !== '!' + eventId.slice(1)
  ) {
    throw new Error(
      'E_ROOM_ID_MISMATCH: v12 room id is not the create event id',
    );
  }

  // Idempotent redelivery (requirements §4.3 I2): the original receipt,
  // no re-verification. Pending redelivery and explicit live recovery of
  // snapshot evidence re-evaluate first-writer bytes, never the new copy.
  const existing = await tx.events.get(eventId);
  let redelivery: {
    standing: Standing;
    grounding: Grounding;
    origin: string | null;
    receivedTs: number;
  } | null = null;
  if (existing !== null) {
    if (opts.checkOnly) throw new Error('E_LOCAL_EVENT_ALREADY_HELD');
    const status = await tx.events.getStatus(eventId);
    if (status === null) {
      throw new Error('E_STATUS_MISSING: ' + eventId);
    }
    if (remote !== null && status.grounding === 'pending') {
      redelivery = {
        standing: status.standing,
        grounding: status.grounding,
        origin: status.origin,
        receivedTs: status.received_ts,
      };
      pdu = JSON.parse(existing.pdu) as Pdu;
    } else if (
      remote !== null && status.grounding === 'evidence' &&
      remote.promoteEvidence === true
    ) {
      // Enforce the single locked room placement decision for held evidence:
      // resolve outstanding evidence work in dependency order; only a positive
      // decision proceeds to placement checks. Decided negatives stay evidence;
      // undecided items stay recoverable.
      const decision = await decideHeldEvidencePlacementInTx(
        tx,
        eventId,
        rulebook,
        createId,
      );
      if (decision.kind === 'allow_promotion') {
        redelivery = {
          standing: decision.status.standing,
          grounding: decision.status.grounding,
          origin: decision.status.origin,
          receivedTs: decision.status.received_ts,
        };
        pdu = decision.pdu;
      } else if (decision.kind === 'undecided') {
        const missingPrevs = await ungroundedPrevs(
          tx,
          decision.pdu.prev_events ?? [],
        );
        const unresolved: UnresolvedCause = missingPrevs.length > 0
          ? 'both'
          : 'auth';
        return {
          kind: 'finished' as const,
          result: {
            eventId,
            standing: decision.status.standing,
            reason: null,
            rule: null,
            grounding: 'evidence',
            stored: true,
            receipt: true,
            event: existing,
            unresolved,
          } satisfies IngestLocalResult,
        };
      } else {
        const finalStanding = decision.kind === 'not_evidence'
          ? status.standing
          : decision.status.standing;
        return {
          kind: 'finished' as const,
          result: {
            eventId,
            standing: finalStanding,
            reason: null,
            rule: null,
            grounding: 'evidence',
            stored: true,
            receipt: true,
            event: existing,
          } satisfies IngestLocalResult,
        };
      }
    } else {
      const completion = remote === null
        ? await tx.completion.receipt(eventId) ??
          await tx.completion.reconcileLegacy(eventId)
        : undefined;
      return {
        kind: 'finished' as const,
        result: {
          eventId,
          completion,
          standing: status.standing,
          reason: null,
          rule: null,
          grounding: status.grounding,
          stored: true,
          receipt: true,
          event: existing,
        } satisfies IngestLocalResult,
      };
    }
  }

  // Select dependencies from the actual retained PDU (after first-writer
  // replacement on redelivery/promotion).
  const prevIds = pdu.prev_events ?? [];
  const declaredAuth = pdu.auth_events ?? [];

  // The content-hash and signature-presence guards are the LOCAL path's
  // (3b: events are signed in-process by the injected signer; a hash
  // mismatch is a stored auth-reject). Remote PDUs were verified before
  // the lock (verify.ts: a hash mismatch was already redacted, the
  // signature already proven — G9/G10).
  let hashOk = true;
  let self: string;
  if (remote !== null) {
    self = remote.self;
  } else {
    // R16: self is EXPLICIT (the authoring Signer's server), never
    // inferred from the signatures map — a countersigned invite carries
    // the invitee's signature beside ours.
    if (opts.self === undefined) {
      throw new Error(
        'E_SELF_REQUIRED: local ingest takes its own server explicitly',
      );
    }
    self = opts.self;
    hashOk = false;
    try {
      const { event_id: _drop, ...noId } = pdu as unknown as Record<
        string,
        unknown
      >;
      void _drop;
      hashOk = (await contentHashOf(noId)) === pdu.hashes?.sha256;
    } catch (e) {
      throw new Error(
        'M_BAD_EVENT: content cannot be canonicalized — ' + String(e),
      );
    }
    // 3b events are signed in-process by the injected signer; ingest
    // verifies the id and content hash and requires a signature entry BY
    // SELF. Additional signatures are allowed — the caller verified them.
    const signatureServers = Object.keys(pdu.signatures ?? {});
    if (!signatureServers.includes(self)) {
      throw new Error('M_UNAUTHORIZED: PDU signature missing or invalid');
    }
  }

  // Prev grounding, declared auth readiness, and the local depth check. A
  // REMOTE event whose prevs or declared auth stay unresolved is not a verdict:
  // it waits as pending (R10) or is dropped on new input (ungroundedMs = 0).
  // Check both dependency sets before resolving state or applying an imported
  // boundary — a boundary is not durable until applied, so auth-blocked inputs
  // retain their actual missing prev edges too.
  let prevs: { ids: string[]; afterGroups: number[]; depths: number[] };
  let boundary: StateMap | undefined;
  if (remote !== null) {
    const missingPrevs = await ungroundedPrevs(tx, prevIds);
    const missingAuth = remote.oversized
      ? []
      : await unresolvedAuthDeps(tx, pdu, eventId, rulebook, createId);
    if (missingAuth.length > 0) {
      return {
        kind: 'finished' as const,
        result: await storePending(
          tx,
          pdu,
          eventId,
          missingPrevs,
          missingAuth,
          remote,
          redelivery,
        ),
      };
    }
    if (missingPrevs.length === 0) {
      prevs = await resolvePrevs(tx, prevIds);
    } else if (remote.boundary !== undefined) {
      boundary = remote.boundary;
      prevs = { ids: [], afterGroups: [], depths: [] };
    } else {
      return {
        kind: 'finished' as const,
        result: await storePending(
          tx,
          pdu,
          eventId,
          missingPrevs,
          [],
          remote,
          redelivery,
        ),
      };
    }
  } else {
    prevs = await resolvePrevs(tx, prevIds);
  }
  const computedDepth = prevs.ids.length === 0
    ? 1
    : Math.max(...prevs.depths) + 1;
  const depthOk = remote !== null ? true : pdu.depth === computedDepth;

  // The rulebook store: the bounded auth closure over the prevs' (or the
  // imported boundary's) and the current extremities' state ids plus the
  // declared auth ids.
  const extremityIds = await tx.extremities.frontier(stay.id);
  const extremityGroups: number[] = [];
  for (const id of extremityIds) {
    const after = await tx.state.eventStateAfter(id);
    if (after !== null) extremityGroups.push(after.group);
  }
  const seeds = new Set<string>(declaredAuth);
  for (const group of [...prevs.afterGroups, ...extremityGroups]) {
    for (const id of (await tx.state.groupMap(group)).values()) seeds.add(id);
  }
  if (boundary !== undefined) {
    for (const id of boundary.values()) seeds.add(id);
  }
  const store = await loadRulebookStore(tx, [...seeds], [pdu]);

  // The state before: the single prev's after-group aliased, the
  // resolution over all prevs — or the gap tip's imported boundary (the
  // remote's answer, never recomputed from absent prevs, G1).
  const before = boundary !== undefined
    ? boundary
    : await stateBefore(tx, prevs.afterGroups, rulebook, store);
  const priorGroup = await tx.state.current(stay.id);
  if (remote === null) {
    if (
      pdu.type === 'm.room.member' && pdu.state_key === pdu.sender &&
      ['join', 'knock'].includes(String(pdu.content?.membership)) &&
      domainOf(pdu.sender) === self
    ) {
      await assertAcl(tx, self);
    }
    await assertLocalEncryption(
      tx,
      priorGroup,
      pdu as BuildPartial,
      self,
      opts.initializing,
    );
  }

  // The S8 sequence: auth chain -> state -> soft-fail against the
  // current resolved state. For remote events the declared-set
  // determinism check is relaxed (the declared set must authorize the event,
  // but need not equal our local selection) and verify()'s oversized verdict
  // is a stored state-reject (never a drop).
  let standing: Standing = 'accepted';
  let reason: 'auth' | 'state' | null = null;
  let rule: string | null = null;
  if (remote !== null && remote.oversized) {
    standing = 'rejected';
    reason = 'state';
    rule = 'oversized';
  } else if (!hashOk || !depthOk) {
    standing = 'rejected';
    reason = 'auth';
  } else {
    const chain = checkDeclaredAuth(pdu, rulebook, store, createId);
    const selected = remote !== null || isCreate
      ? null
      : rulebook.selectAuthEvents(pdu, before);
    if (
      !chain.ok ||
      (selected !== null && !sameIdSet(declaredAuth, selected))
    ) {
      standing = 'rejected';
      reason = 'auth';
      rule = chain.ok ? null : chain.rule;
    } else {
      const state = rulebook.checkAuthAgainstState(pdu, before, store);
      if (!state.ok) {
        standing = 'rejected';
        reason = 'state';
        rule = state.rule;
      } else {
        // The current resolved state of the live stay: the published
        // pointer (the resolution over the frontier is what publication
        // records), which is also correct at a stay's birth — the
        // opening group (an imported snapshot) before the first
        // publication (3c-2 joins).
        const currentGroup = await tx.state.current(stay.id);
        const current = currentGroup === null
          ? new Map()
          : await tx.state.groupMap(currentGroup);
        if (!rulebook.checkAuthAgainstState(pdu, current, store).ok) {
          standing = 'soft_failed';
        }
      }
    }
  }

  return {
    kind: 'grounded' as const,
    remote,
    stay,
    createId,
    rulebook,
    pdu,
    eventId,
    existing,
    redelivery,
    self,
    prevs,
    boundary,
    extremityIds,
    store,
    before,
    priorGroup,
    standing,
    reason,
    rule,
  };
}

type GroundedIngest = Extract<
  Awaited<ReturnType<typeof evaluateIngest>>,
  { kind: 'grounded' }
>;

async function consumedExtremities(
  tx: RoomTx,
  extremities: readonly string[],
  prevs: readonly string[],
) {
  const frontier = new Set(extremities);
  const consume = new Set<string>();
  const queue = [...prevs];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    if (frontier.has(id)) consume.add(id);
    const status = await tx.events.getStatus(id);
    if (status !== null && status.standing !== 'accepted') {
      for (const prev of await tx.events.prevsOf(id)) queue.push(prev);
    }
  }
  return consume;
}

async function successorPublication(
  tx: RoomTx,
  frontier: readonly string[],
  { store, eventId, rulebook }: GroundedIngest,
  retained: Pdu,
) {
  if (frontier.length === 1) {
    const only = await tx.state.eventStateAfter(frontier[0]);
    if (only === null) {
      throw new Error('E_STATE_MISSING: extremity ' + frontier[0]);
    }
    return { group: only.group } as const;
  }
  const groups: number[] = [];
  const seeds = new Set<string>();
  for (const id of frontier) {
    const after = await tx.state.eventStateAfter(id);
    if (after !== null) {
      groups.push(after.group);
      for (const value of (await tx.state.groupMap(after.group)).values()) {
        seeds.add(value);
      }
    }
  }
  // The just-ingested event may itself be a state seed. Keep the existing
  // authorization closure and add the retained event, not a new store lookup.
  const pubStore = withRulebookEvent(store, eventId, retained, [...seeds]);
  return { map: await stateBefore(tx, groups, rulebook, pubStore) } as const;
}

async function storeGroundedIngest(
  tx: RoomTx,
  admission: GroundedIngest,
): Promise<IngestLocalResult> {
  const {
    remote,
    stay,
    rulebook,
    pdu,
    eventId,
    existing,
    redelivery,
    self,
    prevs,
    boundary,
    extremityIds,
    before,
    priorGroup,
    standing,
    reason,
    rule,
  } = admission;
  // Event-state refs (R5): a single parent's before-ref aliases its
  // after-group; a resolved before-map or an imported boundary lands as
  // a fresh snapshot (provenance dag / imported — G1: the boundary is
  // stored, never inferred from absent prevs). The after-map is the
  // before-map plus the event's own key — for accepted AND soft-failed
  // state events (a soft-failed state event is in its own after-state
  // even though it is never published); rejected events get the
  // pass-through map.
  let beforeGroup: number;
  if (boundary !== undefined || prevs.afterGroups.length === 0) {
    beforeGroup = boundary !== undefined
      ? await tx.materialize.newGroup(null, mapEntries(boundary))
      : await tx.materialize.newGroup(null, []);
  } else if (prevs.afterGroups.length === 1) {
    beforeGroup = prevs.afterGroups[0];
  } else {
    beforeGroup = await tx.materialize.newGroup(null, mapEntries(before));
  }
  let afterGroup = beforeGroup;
  if (standing !== 'rejected' && pdu.state_key !== undefined) {
    afterGroup = await tx.materialize.newGroup(beforeGroup, [
      { type: pdu.type, state_key: pdu.state_key, event: eventId },
    ]);
  }

  // Storage (R1/R2): the canonical PDU as truth, its standing, its refs.
  // A pending redelivery or evidence promotion keeps first-writer bytes,
  // origin and receipt time; its refs move from none to genuine groups.
  if (existing === null) {
    await tx.events.insert(
      eventId,
      pdu,
    );
  }
  const now = Date.now();
  const firstOrigin = redelivery !== null
    ? redelivery.origin
    : (remote?.origin ?? null);
  const firstReceivedTs = redelivery?.receivedTs ?? now;
  // Write genuine event state and retire dependency waits (never redaction
  // waits) BEFORE signaling grounded status so readyFor wakes dependents once.
  await tx.materialize.setEventState(
    eventId,
    beforeGroup,
    afterGroup,
    boundary !== undefined ? 'imported' : 'dag',
  );
  if (redelivery !== null) {
    await clearDependencyWaits(tx, eventId);
  }
  await tx.events.setStatus(eventId, {
    standing,
    grounding: 'grounded',
    origin: firstOrigin,
    received_ts: firstReceivedTs,
  });
  if (
    standing === 'accepted' &&
    await tx.changes.redactionOf(eventId) === null
  ) {
    await tx.sticky.record(pdu, eventId, firstReceivedTs, now);
  }

  // Extremities (R9): only accepted events consume prevs and join the
  // frontier; an accepted child of a soft-failed/rejected event walks back
  // through the flagged chain removing the extremities it finds (E4).
  if (standing === 'accepted') {
    const consume = await consumedExtremities(tx, extremityIds, prevs.ids);
    if (consume.size > 0) {
      await tx.extremities.remove(stay.id, [...consume]);
    }
    await tx.extremities.add(stay.id, eventId);
  }

  // Positions: accepted events land on the stay's timeline in arrival
  // order; rejected/soft-failed events are change-log entries only. A
  // retained event that now grounds is a standing/grounding TRANSITION
  // (R11) carrying the full payload, not a new event.
  const offset = standing === 'accepted'
    ? await tx.segments.appendPosition(stay.id, eventId)
    : null;
  const payload = {
    standing,
    reason,
    rule,
    type: String(pdu.type),
    state_key: pdu.state_key ?? null,
    sender: String(pdu.sender),
    depth: pdu.depth,
    origin_server_ts: pdu.origin_server_ts,
    stay: stay.id,
    offset,
    grounding: 'grounded',
    origin: firstOrigin,
  };
  const changePos = redelivery !== null
    ? await tx.changes.append('transition', eventId, {
      from: {
        standing: redelivery.standing,
        grounding: redelivery.grounding,
      },
      ...payload,
    })
    : await tx.changes.append('event', eventId, payload);

  if (
    remote === null && standing === 'accepted' &&
    pdu.type === 'm.room.member' && pdu.sender === pdu.state_key &&
    pdu.content?.membership === 'join'
  ) {
    await tx.changes.localParticipation(eventId, String(pdu.sender));
  }

  // Publication (R6/R7): the live stay's current state is the single
  // extremity's after-group or the resolution over the new frontier —
  // published only when it changed. The resolution's store is seeded
  // from the NEW frontier's after-maps: the just-ingested event itself
  // (when it is a state event in the frontier) must be in the resolver's
  // store or its fork is lost (the masked bug the pointer read exposed).
  let publishedGroup: number | null = null;
  if (standing === 'accepted') {
    const newFrontier = await tx.extremities.frontier(stay.id);
    const publication = await successorPublication(
      tx,
      newFrontier,
      admission,
      existing === null ? pdu : JSON.parse(existing.pdu) as Pdu,
    );
    const currentGroup = publication.group ??
      await tx.materialize.newGroup(null, mapEntries(publication.map!));
    if (await tx.materialize.publish(changePos, stay.id, currentGroup)) {
      await tx.materialize.setCurrent(stay.id, currentGroup);
    }
    publishedGroup = currentGroup;
  }

  const stateKey = pdu.state_key === undefined ? null : String(pdu.state_key);

  // Membership change (R11): the published membership of the event's
  // state_key changed across this ingest.
  if (
    standing === 'accepted' && pdu.type === 'm.room.member' &&
    stateKey !== null && publishedGroup !== null
  ) {
    const fromId = priorGroup === null
      ? null
      : await tx.state.groupKey(priorGroup, 'm.room.member', stateKey);
    const toId = await tx.state.groupKey(
      publishedGroup,
      'm.room.member',
      stateKey,
    );
    const fromRow = fromId === null ? null : await tx.events.get(fromId);
    const toRow = toId === null ? null : await tx.events.get(toId);
    const from = fromRow === null ? null : membershipOfPdu(fromRow.pdu);
    const to = toRow === null ? null : membershipOfPdu(toRow.pdu);
    if (from !== to) {
      await tx.changes.append('membership', eventId, {
        user: stateKey,
        from,
        to,
      });
    }
  }

  // Redaction effect (G13): separate from the event's acceptance. The
  // effect applies per the room version's rules, evaluated at the
  // redaction's own before-state; an unknown target waits (R10) for the
  // recheck driver.
  if (standing === 'accepted' && pdu.type === 'm.room.redaction') {
    const target = redactionTarget(pdu);
    if (target !== null) {
      const targetRow = await tx.events.get(target);
      if (targetRow === null) {
        await tx.waits.add({
          missing: target,
          waiting: eventId,
          kind: 'redaction',
          since: Date.now(),
          expires: null,
          state: 'pending',
        });
      } else if (
        await redactionEffectAllowed(
          tx,
          rulebook.spec,
          pdu,
          targetRow,
          beforeGroup,
        )
      ) {
        await tx.sticky.remove(target);
        await tx.changes.append('redaction', eventId, { target });
      }
    }
  }

  // Delivery intent (R11): servers with joined members in the state
  // before OR after the event, plus — for a membership event — the
  // target user's server, excluding this server (the 3c-1 formula; the
  // old-code contract is requirements §4.3 I11). LOCAL events only:
  // remote-origin events get no delivery intent (we do not forward them).
  if (
    standing === 'accepted' &&
    (remote === null || remote.residentMembership === true)
  ) {
    await tx.changes.append('delivery', eventId, {
      destinations: await eventDeliveryDestinations(
        tx,
        before,
        pdu,
        eventId,
        self,
        remote?.origin,
      ),
    });
  }

  // The last joined local member's leave/ban closes the stay (I15);
  // the stay's extremities are retained (R9).
  if (
    standing === 'accepted' && pdu.type === 'm.room.member' &&
    stateKey !== null && publishedGroup !== null
  ) {
    const membership = pdu.content?.membership;
    if (
      (membership === 'leave' || membership === 'ban') &&
      domainOf(stateKey) === self
    ) {
      let remains = false;
      for (
        const [key, id] of await tx.state.groupMap(publishedGroup)
      ) {
        if (!key.startsWith('m.room.member\0')) continue;
        if (domainOf(key.slice('m.room.member\0'.length)) !== self) continue;
        const row = await tx.events.get(id);
        if (row !== null && membershipOfPdu(row.pdu) === 'join') {
          remains = true;
          break;
        }
      }
      if (!remains) await tx.segments.close(stay.id);
    }
  }

  const stored = await tx.events.get(eventId);
  if (stored === null) throw new Error('E_STORE: ' + eventId);
  const completion = remote === null
    ? await tx.completion.record(eventId)
    : undefined;
  return {
    eventId,
    completion,
    standing,
    reason,
    rule,
    grounding: 'grounded',
    stored: true,
    receipt: false,
    event: stored,
  };
}

// The pending terminal (R10): a remote event whose prevs or declared auth stay
// unresolved is stored rejected with grounding pending and waits rows per unmet
// dependency (old ruling B — "couldn't check yet" is not a verdict; a later
// arrival re-runs it). On new input, ungroundedMs = 0 is the terminal drop:
// nothing is stored (Synapse's behaviour, chosen by the admin), while still
// reporting the typed unresolved cause. Upgrading an existing pending wait
// preserves first-writer bytes, origin, receipt time, finite expiry and any
// unrelated redaction waits.
async function storePending(
  tx: RoomTx,
  pdu: Pdu,
  eventId: string,
  missingPrevs: string[],
  missingAuth: string[],
  remote: RemoteIngest,
  redelivery: {
    standing: Standing;
    grounding: Grounding;
    origin: string | null;
    receivedTs: number;
  } | null,
): Promise<IngestLocalResult> {
  const unresolved: UnresolvedCause =
    missingPrevs.length > 0 && missingAuth.length > 0
      ? 'both'
      : missingAuth.length > 0
      ? 'auth'
      : 'prev';
  // Recovery without usable dependencies leaves retained evidence intact.
  // It cannot discard those bytes or manufacture a live pending transition.
  if (redelivery?.grounding === 'evidence') {
    return {
      eventId,
      standing: redelivery.standing,
      reason: null,
      rule: null,
      grounding: 'evidence',
      stored: true,
      receipt: true,
      event: (await tx.events.get(eventId))!,
      unresolved,
    };
  }
  const canonical = canonicalJson(pdu as unknown as Record<string, unknown>);
  const row: EventRow = {
    id: eventId,
    pdu: canonical,
    type: String(pdu.type),
    state_key: pdu.state_key ?? null,
    sender: String(pdu.sender),
    depth: pdu.depth,
    origin_ts: pdu.origin_server_ts,
  };
  if (redelivery === null && remote.ungroundedMs === 0) {
    return {
      eventId,
      standing: 'rejected',
      reason: null,
      rule: null,
      grounding: 'pending',
      stored: false,
      receipt: false,
      event: row,
      unresolved,
    };
  }
  const now = Date.now();
  let since = now;
  let expires: number | null = remote.ungroundedMs > 0
    ? now + remote.ungroundedMs
    : null;
  let origin: string | null = remote.origin;
  let receivedTs = now;
  if (redelivery !== null) {
    // Still unresolved on a redelivery or wait-driver recheck: preserve
    // first-writer origin, receipt time and finite pending lifetime, and never
    // remove unrelated redaction waits.
    const priorDeps = (await tx.waits.of(eventId)).filter((wait) =>
      wait.kind === 'prev' || wait.kind === 'auth'
    );
    const finite = priorDeps
      .map((wait) => wait.expires)
      .filter((value): value is number => value !== null);
    since = priorDeps.length > 0
      ? Math.min(...priorDeps.map((wait) => wait.since))
      : redelivery.receivedTs;
    expires = finite.length > 0
      ? Math.min(...finite)
      : (remote.ungroundedMs > 0 ? now + remote.ungroundedMs : null);
    origin = redelivery.origin;
    receivedTs = redelivery.receivedTs;
    await clearDependencyWaits(tx, eventId, ['prev', 'auth']);
  } else {
    await tx.events.insert(eventId, pdu);
    await tx.changes.append('event', eventId, {
      standing: 'rejected',
      reason: null,
      rule: null,
      type: row.type,
      state_key: row.state_key,
      sender: row.sender,
      depth: row.depth,
      origin_server_ts: row.origin_ts,
      stay: null,
      offset: null,
      grounding: 'pending',
      origin: remote.origin,
    });
  }
  await tx.events.setStatus(eventId, {
    standing: 'rejected',
    grounding: 'pending',
    origin,
    received_ts: receivedTs,
  });
  for (const m of new Set(missingPrevs)) {
    await tx.waits.add({
      missing: m,
      waiting: eventId,
      kind: 'prev',
      since,
      expires,
      state: 'pending',
    });
  }
  for (const m of new Set(missingAuth)) {
    await tx.waits.add({
      missing: m,
      waiting: eventId,
      kind: 'auth',
      since,
      expires,
      state: 'pending',
    });
  }
  const stored = await tx.events.get(eventId);
  return {
    eventId,
    standing: 'rejected',
    reason: null,
    rule: null,
    grounding: 'pending',
    stored: true,
    receipt: false,
    event: stored === null ? row : stored,
    unresolved,
  };
}

// Drain durable ready/retry work plus dependency edges from committed arrivals,
// never unrelated unresolved history. Newly grounded children and resolved
// evidence outliers feed this owner. Each candidate is revalidated in its own
// transaction, oldest first; live ingest, evidence resolution and redaction
// effects retain the room lock. No network work happens here.
export async function resumeWaits(
  room: Room,
  deps: { self: string; signal?: AbortSignal },
  arrived: readonly string[],
): Promise<number> {
  let resumed = 0;
  try {
    if (deps.signal?.aborted) return resumed;
    const processed = new Set<string>();
    const pending = await room.tx(async (tx) => {
      deps.signal?.throwIfAborted();
      for (const id of new Set(arrived)) await tx.waits.arrive(id);
      return await tx.waits.ready();
    });
    const enqueue = async (ids: readonly string[]) => {
      if (deps.signal?.aborted) return;
      const fresh = [...new Set(ids)];
      if (fresh.length === 0) return;
      const waits = await room.tx(async (tx) => {
        const result: typeof pending = [];
        for (const id of fresh) {
          result.push(
            ...(await tx.waits.for(id)).filter((wait) =>
              wait.state === 'ready'
            ),
          );
        }
        return result;
      });
      pending.push(...waits);
      pending.sort((a, b) => {
        if (a.since !== b.since) return a.since - b.since;
        for (const key of ['waiting', 'missing', 'kind'] as const) {
          if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
        }
        return 0;
      });
    };
    const jobKeyFor = (wait: (typeof pending)[number]): string =>
      wait.kind === 'prev' || wait.kind === 'auth'
        ? 'live|' + wait.waiting
        : wait.kind === 'redaction'
        ? 'redaction|' + wait.waiting + '|' + wait.missing
        : wait.kind + '|' + wait.waiting;
    // The initial ready query already includes every committed arrival. A
    // subsequent grounding or evidence transition must reread its newly ready
    // dependents, even when that identity was also an input. Only completed
    // jobs are deduplicated for this drain; a failed readiness check must not
    // suppress a later wake in the same drain.
    while (pending.length > 0) {
      // Cancellation leaves committed readiness for the next arrival/startup.
      if (deps.signal?.aborted) return resumed;
      const wait = pending.shift()!;
      const jobKey = jobKeyFor(wait);
      if (processed.has(jobKey)) continue;
      const job = await room.tx(async (tx) => {
        deps.signal?.throwIfAborted();
        const currentWaits = await tx.waits.of(wait.waiting);
        const active = currentWaits.some((entry) =>
          entry.missing === wait.missing && entry.kind === wait.kind &&
          entry.state === 'ready'
        );
        if (!active) return null;
        if (wait.kind === 'prev' || wait.kind === 'auth') {
          const status = await tx.events.getStatus(wait.waiting);
          if (status === null || status.grounding !== 'pending') {
            await tx.waits.remove(wait.missing, wait.waiting, wait.kind);
            return null;
          }
          const row = await tx.events.get(wait.waiting);
          if (row === null) {
            await tx.waits.remove(wait.missing, wait.waiting, wait.kind);
            return null;
          }
          const stay = await tx.segments.openStay();
          if (stay === null) {
            await tx.waits.defer(wait);
            return null;
          }
          return { kind: 'prev' as const, eventId: wait.waiting };
        }
        if (wait.kind === 'evidence-auth') {
          const status = await tx.events.getStatus(wait.waiting);
          if (status === null || status.grounding !== 'evidence') {
            await tx.waits.remove(wait.missing, wait.waiting, wait.kind);
            return null;
          }
          const row = await tx.events.get(wait.waiting);
          if (row === null) {
            await tx.waits.remove(wait.missing, wait.waiting, wait.kind);
            return null;
          }
          const stay = await tx.segments.latestStay();
          if (stay === null) {
            await tx.waits.defer(wait);
            return null;
          }
          return { kind: 'evidence-auth' as const, eventId: wait.waiting };
        }
        if (wait.kind === 'redaction') {
          if ((await tx.events.get(wait.missing)) === null) return null;
          return {
            kind: 'redaction' as const,
            eventId: wait.waiting,
            target: wait.missing,
          };
        }
        return null;
      });
      if (job === null) continue;
      // Failure leaves the committed ready row for another arrival or startup.
      // Full dependency readiness recheck happens once under the room lock.
      if (job.kind === 'prev') {
        const outcome = await withRoomLock(
          room.id,
          () =>
            room.tx(async (tx) => {
              deps.signal?.throwIfAborted();
              const row = await tx.events.get(job.eventId);
              const status = await tx.events.getStatus(job.eventId);
              if (
                row === null || status === null ||
                status.grounding !== 'pending'
              ) {
                await clearDependencyWaits(tx, job.eventId, ['prev', 'auth']);
                return 'stale' as const;
              }
              const stay = await tx.segments.openStay();
              if (stay === null) {
                await tx.waits.defer(wait);
                return 'deferred' as const;
              }
              const version = await roomVersionOf(tx, stay.id);
              const pdu = JSON.parse(row.pdu) as Pdu;
              const result = await ingestInTx(tx, room.id, pdu, {
                remote: {
                  origin: status.origin ?? '',
                  self: deps.self,
                  // recomputed — the flag is a deterministic function of
                  // the verified bytes and the version, never persisted
                  oversized: oversizedOf(pdu, version),
                  ungroundedMs: 0,
                },
              });
              return result.grounding === 'grounded'
                ? 'grounded' as const
                : 'deferred' as const;
            }),
        );
        if (outcome === 'grounded') {
          processed.add(jobKey);
          await enqueue([job.eventId]);
          resumed++;
        } else if (outcome === 'stale') {
          processed.add(jobKey);
        }
      } else if (job.kind === 'evidence-auth') {
        const outcome = await withRoomLock(
          room.id,
          () =>
            room.tx(async (tx) => {
              deps.signal?.throwIfAborted();
              const stay = await tx.segments.latestStay();
              if (stay === null) {
                await tx.waits.defer(wait);
                return 'deferred' as const;
              }
              const version = await roomVersionOf(tx, stay.id);
              const createId = await roomCreateId(tx, stay.id);
              const rulebook = getRulebook(version);
              const resolved = await resolveEvidenceInTx(
                tx,
                job.eventId,
                rulebook,
                createId,
              );
              return resolved.kind;
            }),
        );
        if (outcome === 'resolved') {
          processed.add(jobKey);
          await enqueue([job.eventId]);
          resumed++;
        } else if (outcome === 'noop') {
          processed.add(jobKey);
        }
      } else {
        await withRoomLock(room.id, () =>
          room.tx(async (tx) => {
            deps.signal?.throwIfAborted();
            const waiting = await tx.waits.of(job.eventId);
            if (
              !waiting.some((wait) =>
                wait.kind === 'redaction' && wait.missing === job.target
              )
            ) return;
            const row = await tx.events.get(job.eventId);
            const target = await tx.events.get(job.target);
            if (row === null || target === null) return;
            const before = await tx.state.eventStateBefore(job.eventId);
            if (before === null) return;
            const stay = await tx.segments.openStay();
            if (stay === null) return;
            const version = await roomVersionOf(tx, stay.id);
            const pdu = JSON.parse(row.pdu) as Pdu;
            if (
              await redactionEffectAllowed(
                tx,
                getRulebook(version).spec,
                pdu,
                target,
                before.group,
              )
            ) {
              await tx.sticky.remove(job.target);
              await tx.changes.append('redaction', job.eventId, {
                target: job.target,
              });
            }
            await tx.waits.remove(job.target, job.eventId, 'redaction');
          }));
        processed.add(jobKey);
        resumed++;
      }
    }
    return resumed;
  } catch (error) {
    if (deps.signal?.aborted && error === deps.signal.reason) return resumed;
    throw error;
  }
}

async function statePduOf(
  tx: RoomTx,
  group: number,
  type: string,
  stateKey: string,
): Promise<Pdu | null> {
  const id = await tx.state.groupKey(group, type, stateKey);
  if (id === null) return null;
  const row = await tx.events.get(id);
  return row === null ? null : (JSON.parse(row.pdu) as Pdu);
}

// The client-shaped redact operation (old redactEvent): the gate at the
// CURRENT state — one's own event needs the m.room.redaction event level;
// others' events — and unknown targets, where the own-event discount is
// unprovable — need the redact level as well. Distinct from the ingest
// effect check (G13): the op gate is the C-S contract the stage-5
// endpoint will expose; a rulebook reject maps to 403, never a 500.
export async function redactEvent(
  room: Room,
  sender: string,
  targetEventId: string,
  signer: Signer,
  reason?: string,
  submission?: LocalSubmission,
): Promise<{ eventId: string }> {
  const res = await submitLocal(room, signer, async (tx, permit) => {
    const stay = await tx.segments.openStay();
    if (stay === null) {
      throw new Error('E_ROOM_ARCHIVED: no open stay for ' + room.id);
    }
    const version = await roomVersionOf(tx, stay.id);
    const spec = getRulebook(version).spec;
    const group = await tx.state.current(stay.id);
    const plPdu = group === null
      ? null
      : await statePduOf(tx, group, 'm.room.power_levels', '');
    const createPdu = group === null
      ? null
      : await statePduOf(tx, group, 'm.room.create', '');
    const parsed = plPdu === null
      ? null
      : parsePowerLevels(plPdu.content, spec);
    const pl = parsed !== null && parsed.ok ? parsed.pl : null;
    const senderLevel = userPowerLevel(sender, plPdu, createPdu, spec);
    const target = await tx.events.get(targetEventId);
    const targetPdu = target === null ? null : (JSON.parse(target.pdu) as Pdu);
    const eventLevel = requiredLevel('m.room.redaction', undefined, pl);
    const required = targetPdu !== null && targetPdu.sender === sender
      ? eventLevel
      : Math.max(eventLevel, namedLevel('redact', pl));
    if (senderLevel < required) {
      throw new MatrixError(
        403,
        'M_FORBIDDEN',
        `redact requires level ${required}, sender has ${senderLevel}`,
      );
    }
    const content: Record<string, unknown> = {};
    const partial: BuildPartial = {
      type: 'm.room.redaction',
      sender,
      content,
      origin_server_ts: Date.now(),
    };
    if (spec.redactsInContent) {
      content.redacts = targetEventId;
    } else {
      partial.redacts = targetEventId;
    }
    if (reason !== undefined) content.reason = reason;
    return await buildInTx(tx, room.id, partial, permit);
  }, submission);
  if (res.standing === 'rejected') {
    throw new MatrixError(
      403,
      'M_FORBIDDEN',
      `redaction rejected (${res.reason}${
        res.rule === null ? '' : ', rule ' + res.rule
      })`,
    );
  }
  return { eventId: res.eventId };
}
