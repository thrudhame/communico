// Recovery outliers are immutable evidence, not published room state. Like
// Synapse's outlier owner, hydrate the combined auth graph including held
// unresolved intermediaries at one change cut, propagate live blockers through
// those intermediaries, then persist eligible batches via the shared evidence
// owner. A changed room cut invalidates the prepared pass, never an imported
// state prefix. The final caller still imports its whole boundary in one
// transaction after lifecycle/ACL/auth revalidation.
import { withAuthProofs } from '#engine/auth-proofs.ts';
import type { Pdu } from '#engine/pdu.ts';
import { aclAllows } from '#engine/room/acl.ts';
import {
  authInputState,
  declaredAuthIds,
  roomCreateId,
  roomVersionOf,
} from '#engine/room/build.ts';
import {
  resolveEvidenceInTx,
  writeEvidenceInTx,
} from '#engine/room/evidence.ts';
import type { Room } from '#engine/room/index.ts';
import { withRoomLock } from '#engine/room/lock.ts';
import { orderEventsDetailed } from '#engine/room/order.ts';
import { getRulebook } from '#engine/rulebook/index.ts';

const BATCH = 32;

export async function stageRecoveryEvidence(
  room: Room,
  pack: Map<string, Pdu>,
  live: ReadonlySet<string>,
  origin: string,
  version: string,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (pack.size === 0) return true;
  const rulebook = getRulebook(version);
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    const cut = await room.tx(async (tx) => {
      const stay = await tx.segments.openStay();
      if (
        stay === null || await roomVersionOf(tx, stay.id) !== version ||
        !await aclAllows(tx, origin)
      ) return null;
      return {
        head: await tx.changes.head(),
        createId: await roomCreateId(tx, stay.id),
      };
    });
    if (cut === null) return false;
    // Hydrate held rows, statuses and actual readiness in bounded same-cut
    // snapshots BEFORE classifying live blockers, so a held unresolved
    // intermediary B in A(live) -> B(held) -> C(pack) cannot hide A from C.
    const pdus = new Map<string, Pdu>(pack);
    const heldRows = new Set<string>();
    const heldRejected = new Set<string>();
    const unresolvedEvidence = new Set<string>();
    const seen = new Set<string>();
    const queue = [...pack.keys()];
    if (cut.createId !== null) queue.push(cut.createId);
    const scheduled = new Set(queue);
    let staleRead = false;
    for (let start = 0; start < queue.length;) {
      signal?.throwIfAborted();
      const chunk = queue.slice(start, start + BATCH);
      start += chunk.length;
      const ids = chunk.filter((id) => !seen.has(id));
      for (const id of ids) seen.add(id);
      if (seen.size > 100_000) {
        throw new Error('E_AUTH_CLOSURE: auth closure exceeds 100000 events');
      }
      const read = await room.tx(async (tx) => {
        if (await tx.changes.head() !== cut.head) return null;
        const rows = await tx.events.list(ids);
        const states = new Map<
          string,
          Awaited<ReturnType<typeof authInputState>>
        >();
        for (const id of ids) {
          if (rows.has(id)) states.set(id, await authInputState(tx, id));
        }
        return { rows, states };
      });
      if (read === null) {
        staleRead = true;
        break;
      }
      for (const id of ids) {
        const row = read.rows.get(id);
        if (row !== undefined) {
          heldRows.add(id);
          // Retained first-writer bytes always win over incoming pack copies.
          pdus.set(id, JSON.parse(row.pdu) as Pdu);
        }
        const state = read.states.get(id);
        if (state !== undefined) {
          if (state.ready) {
            if (state.standing === 'rejected') heldRejected.add(id);
          } else if (state.reason === 'unresolved_evidence') {
            unresolvedEvidence.add(id);
          }
        }
        const pdu = pdus.get(id);
        if (pdu !== undefined) {
          for (const auth of declaredAuthIds(pdu, rulebook)) {
            if (!scheduled.has(auth)) {
              scheduled.add(auth);
              queue.push(auth);
            }
          }
        }
      }
    }
    if (staleRead) continue;

    // Combine incoming pack candidates with reached held unresolved
    // intermediaries, using retained bytes and direct auth links only.
    const combinedNodes = new Map<string, Pdu>();
    for (const id of pack.keys()) {
      combinedNodes.set(id, pdus.get(id)!);
    }
    for (const id of unresolvedEvidence) {
      if (!combinedNodes.has(id) && !live.has(id)) {
        const pdu = pdus.get(id);
        if (pdu !== undefined) combinedNodes.set(id, pdu);
      }
    }
    const { ordered, cyclic } = orderEventsDetailed(
      [...combinedNodes].map(([eventId, pdu]) => ({ eventId, pdu })),
      [],
      (node) => declaredAuthIds(node.pdu, rulebook),
    );
    // Evidence whose auth depends on a live candidate (directly or through a
    // retained unresolved intermediary) must follow that live verdict. Keep
    // only a bounded tail in the live batch; an excessive dependency cut leaves
    // the whole recovery unresolved instead of admitting a partial boundary.
    const blocked = new Set<string>(live);
    const eligibleNodes: { eventId: string; pdu: Pdu; isHeld: boolean }[] = [];
    const eligiblePackIds: string[] = [];
    for (const { eventId, pdu } of ordered) {
      const deps = declaredAuthIds(pdu, rulebook);
      if (
        blocked.has(eventId) || cyclic.has(eventId) ||
        deps.some((dep) => blocked.has(dep))
      ) {
        blocked.add(eventId);
        continue;
      }
      if (pack.has(eventId)) eligiblePackIds.push(eventId);
      const isHeld = heldRows.has(eventId);
      if (!isHeld || unresolvedEvidence.has(eventId)) {
        eligibleNodes.push({ eventId, pdu, isHeld });
      }
    }
    const blockedPackCount = [...pack.keys()].filter((id) =>
      blocked.has(id)
    ).length;
    if (blockedPackCount > BATCH) return false;
    if (eligibleNodes.length === 0) {
      for (const id of eligiblePackIds) pack.delete(id);
      return true;
    }

    // Only undecided/blocked/cyclic nodes start in localRejected; already-held
    // decided rows use heldRejected so previously accepted events stay usable.
    const localRejected = new Set<string>([
      ...eligibleNodes.map((node) => node.eventId),
      ...blocked,
      ...unresolvedEvidence,
      ...cyclic,
    ]);
    const localAccepted = new Set<string>();
    const store = await withAuthProofs({
      get: (id) => pdus.get(id),
      isRejected: (id) =>
        localRejected.has(id) ||
        (heldRejected.has(id) && !localAccepted.has(id)),
    }, pdus.values());

    let head = cut.head;
    let stale = false;
    for (let start = 0; start < eligibleNodes.length; start += BATCH) {
      signal?.throwIfAborted();
      const slice = eligibleNodes.slice(start, start + BATCH);
      const next = await withRoomLock(room.id, () =>
        room.tx(async (tx) => {
          signal?.throwIfAborted();
          if (await tx.changes.head() !== head) return null;
          const stay = await tx.segments.openStay();
          if (
            stay === null || await roomVersionOf(tx, stay.id) !== version ||
            !await aclAllows(tx, origin)
          ) return null;
          for (const { eventId, pdu, isHeld } of slice) {
            signal?.throwIfAborted();
            if (isHeld) {
              const res = await resolveEvidenceInTx(
                tx,
                eventId,
                rulebook,
                cut.createId,
                { store },
              );
              if (res.kind === 'resolved') {
                if (res.standing === 'accepted') {
                  localRejected.delete(eventId);
                  localAccepted.add(eventId);
                } else {
                  localRejected.add(eventId);
                  localAccepted.delete(eventId);
                }
              } else {
                const state = await authInputState(tx, eventId);
                if (state.ready && state.standing !== 'rejected') {
                  localRejected.delete(eventId);
                  localAccepted.add(eventId);
                } else {
                  localRejected.add(eventId);
                  localAccepted.delete(eventId);
                }
              }
              continue;
            }
            localRejected.delete(eventId);
            const res = await writeEvidenceInTx(tx, {
              eventId,
              pdu,
              origin,
              rulebook,
              createId: cut.createId,
              store,
            });
            if (!res.unresolved && res.standing === 'accepted') {
              localRejected.delete(eventId);
              localAccepted.add(eventId);
            } else {
              localRejected.add(eventId);
              localAccepted.delete(eventId);
            }
          }
          signal?.throwIfAborted();
          return await tx.changes.head();
        }));
      if (next === null) {
        stale = true;
        break;
      }
      head = next;
    }
    if (stale) continue;
    for (const id of eligiblePackIds) pack.delete(id);
    return true;
  }
  return false;
}
