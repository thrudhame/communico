// Join and replica bootstrap share the same evidence and state materialization
// boundary. Call with a verified, authorized original event and the room lock.
import { MatrixError } from '#engine/matrix-error.ts';
import type { Pdu } from '#engine/pdu.ts';
import { getRulebook } from '#engine/rulebook/index.ts';
import {
  authInputState,
  classifyBoundary,
  collectUnresolvedEvidenceIntermediaries,
  declaredAuthIds,
  loadRulebookStore,
} from './build.ts';
import { resolveEvidenceInTx, writeEvidenceInTx } from './evidence.ts';
import { ingestInTx } from './ingest.ts';
import type { RoomTx } from './index.ts';
import { orderEventsDetailed } from './order.ts';
import type { VerifiedSnapshot } from './snapshot.ts';
import { mapEntries } from './state.ts';
import { oversizedOf } from './verify.ts';

export async function assertAuthorizedSnapshotBoundary(
  tx: RoomTx,
  verified: VerifiedSnapshot,
): Promise<void> {
  const store = await loadRulebookStore(tx, [...verified.snapshot.values()]);
  const status = await classifyBoundary(
    tx,
    verified.snapshot,
    store,
    verified.createId,
  );
  if (status !== 'authorized') {
    throw new MatrixError(
      502,
      'M_UNKNOWN',
      'snapshot boundary contains unresolved or rejected state',
    );
  }
}

export async function installSnapshotBoundary(
  tx: RoomTx,
  input: {
    roomId: string;
    roomVersion: string;
    event: Pdu;
    verified: VerifiedSnapshot;
    resident: string;
    self: string;
    previousStay: number | null;
    preserveFrontier?: boolean;
    localInitiator?: string;
  },
): Promise<void> {
  const eventId = String(input.event.event_id);
  await stageSnapshotEvidence(tx, input.verified, eventId);
  await assertAuthorizedSnapshotBoundary(tx, input.verified);
  const group = input.preserveFrontier && input.previousStay !== null
    ? await tx.state.current(input.previousStay)
    : await tx.materialize.newGroup(null, mapEntries(input.verified.snapshot));
  if (group === null) {
    throw new Error('E_STATE_MISSING: archived replica state');
  }
  const stay = await tx.segments.create({
    kind: 'stay',
    prev: input.previousStay,
    opening_group: group,
  });
  if (input.preserveFrontier && input.previousStay !== null) {
    // Keep the receiver's concurrent branch. Incoming before-state is evidence
    // for the join, never a replacement for already published local history.
    await tx.extremities.inherit(input.previousStay, stay);
  }
  const result = await ingestInTx(tx, input.roomId, input.event, {
    remote: {
      origin: input.resident,
      self: input.self,
      oversized: oversizedOf(input.event, input.roomVersion),
      ungroundedMs: 0,
      promoteEvidence: input.preserveFrontier,
      boundary: input.verified.snapshot,
    },
  });
  if (result.standing !== 'accepted' || result.grounding !== 'grounded') {
    throw new Error(
      `E_JOIN_NOT_ACCEPTED: ${result.standing} (${result.reason ?? ''}${
        result.rule === null ? '' : ', rule ' + result.rule
      })`,
    );
  }
  await tx.stayProof.record(stay, eventId, 'join');
  if (input.localInitiator !== undefined) {
    if (
      input.event.type !== 'm.room.member' ||
      input.event.sender !== input.localInitiator ||
      input.event.state_key !== input.localInitiator ||
      input.event.content?.membership !== 'join'
    ) throw new Error('E_LOCAL_JOIN_IDENTITY');
    await tx.changes.localParticipation(eventId, input.localInitiator);
  }
}

/** Join and in-stay replica recovery use one verified outlier staging owner. */
export async function stageSnapshotEvidence(
  tx: RoomTx,
  verified: VerifiedSnapshot,
  eventId: string,
): Promise<void> {
  const rulebook = getRulebook(verified.roomVersion);
  const createId = verified.createId;
  const candidates = new Map<string, Pdu>();
  const depSeeds = new Set<string>();
  for (const [id, pdu] of verified.ordered) {
    if (id === eventId) continue;
    const existing = await tx.events.get(id);
    const effective = existing === null ? pdu : JSON.parse(existing.pdu) as Pdu;
    candidates.set(id, effective);
    for (const auth of declaredAuthIds(effective, rulebook)) {
      depSeeds.add(auth);
    }
  }
  const exclude = new Set<string>(candidates.keys());
  exclude.add(eventId);
  const heldIntermediaries = await collectUnresolvedEvidenceIntermediaries(
    tx,
    depSeeds,
    rulebook,
    exclude,
  );
  const nodes: { eventId: string; pdu: Pdu }[] = [];
  for (const [id, pdu] of candidates) nodes.push({ eventId: id, pdu });
  for (const [id, pdu] of heldIntermediaries) nodes.push({ eventId: id, pdu });
  if (nodes.length === 0) return;

  const { ordered, cyclic } = orderEventsDetailed(
    nodes,
    [],
    (node) => declaredAuthIds(node.pdu, rulebook),
  );
  const seeds = new Set<string>([createId]);
  for (const node of ordered) {
    seeds.add(node.eventId);
    for (const auth of declaredAuthIds(node.pdu, rulebook)) seeds.add(auth);
  }
  const localRejected = new Set<string>(ordered.map((node) => node.eventId));
  const localAccepted = new Set<string>();
  const store = await loadRulebookStore(
    tx,
    [...seeds],
    ordered.map((node) => node.pdu),
    localRejected,
    localAccepted,
  );

  for (const { eventId: id, pdu } of ordered) {
    if (id === eventId) continue;
    const existing = await tx.events.get(id);
    const existingStatus = existing === null
      ? null
      : await tx.events.getStatus(id);
    if (cyclic.has(id)) {
      localRejected.add(id);
      localAccepted.delete(id);
      if (existingStatus === null) {
        await writeEvidenceInTx(tx, {
          eventId: id,
          pdu,
          origin: verified.residents.get(id) ?? null,
          rulebook,
          createId,
          store,
        });
      }
      continue;
    }
    if (existingStatus !== null) {
      await resolveEvidenceInTx(tx, id, rulebook, createId, { store });
      const state = await authInputState(tx, id);
      if (state.ready && state.standing !== 'rejected') {
        localRejected.delete(id);
        localAccepted.add(id);
      } else {
        localRejected.add(id);
        localAccepted.delete(id);
      }
      continue;
    }
    localRejected.delete(id);
    const res = await writeEvidenceInTx(tx, {
      eventId: id,
      pdu,
      origin: verified.residents.get(id) ?? null,
      rulebook,
      createId,
      store,
    });
    if (!res.unresolved && res.standing === 'accepted') {
      localRejected.delete(id);
      localAccepted.add(id);
    } else {
      localRejected.add(id);
      localAccepted.delete(id);
    }
  }
}
