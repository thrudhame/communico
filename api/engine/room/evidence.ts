// api/engine/room/evidence.ts — shared room owner for writing retained
// evidence outliers and resolving their declared-auth readiness transitions.
// Registers evidence-auth waits before signaling status so undecided outliers
// never falsely wake dependents; resolves under the room write lock preserving
// first-writer bytes, origin and received_ts with no timeline position, stay,
// offset, feed, frontier or state insertion.
import type { Pdu } from '#engine/pdu.ts';
import type { EventStore, Rulebook } from '#engine/rulebook/index.ts';
import {
  authInputState,
  checkDeclaredAuth,
  clearDependencyWaits,
  collectUnresolvedEvidenceIntermediaries,
  declaredAuthIds,
  loadRulebookStore,
  unresolvedAuthDeps,
} from '#engine/room/build.ts';
import type { Standing, Status } from '#engine/room/events.ts';
import type { RoomTx } from '#engine/room/index.ts';
import { orderEventsDetailed } from '#engine/room/order.ts';

export type EvidenceWriteInput = {
  eventId: string;
  pdu: Pdu;
  origin: string | null;
  rulebook: Rulebook;
  createId: string | null;
  corrupted?: boolean;
  store?: EventStore;
  receivedTs?: number;
  // History owns its own 'history' change-log projection format while sharing
  // the exact evidence write, wait registration and status decision here.
  recordChange?: boolean;
};

export type EvidenceWriteResult = {
  eventId: string;
  written: boolean;
  standing: Standing;
  unresolved: boolean;
  reason: 'auth' | null;
  rule: string | null;
};

async function persistEvidenceInTx(
  tx: RoomTx,
  input: {
    eventId: string;
    pdu: Pdu;
    standing: Standing;
    origin: string | null;
    receivedTs: number;
    reason: 'auth' | null;
    rule: string | null;
    missingAuth?: readonly string[];
    skipInsert?: boolean;
    recordChange?: boolean;
  },
): Promise<void> {
  const { eventId, pdu, standing, origin, receivedTs, reason, rule } = input;
  if (input.skipInsert !== true) {
    await tx.events.insert(eventId, pdu);
  }
  // Register required waits BEFORE signaling status so readyFor sees the
  // outstanding evidence-auth edges and never falsely wakes dependents.
  for (const missing of input.missingAuth ?? []) {
    await tx.waits.add({
      missing,
      waiting: eventId,
      kind: 'evidence-auth',
      since: receivedTs,
      expires: null,
      state: 'pending',
    });
  }
  await tx.events.setStatus(eventId, {
    standing,
    grounding: 'evidence',
    origin,
    received_ts: receivedTs,
  });
  if (input.recordChange !== false) {
    await tx.changes.append('event', eventId, {
      standing,
      reason,
      rule,
      type: String(pdu.type),
      state_key: pdu.state_key ?? null,
      sender: String(pdu.sender),
      depth: pdu.depth,
      origin_server_ts: pdu.origin_server_ts,
      stay: null,
      offset: null,
      grounding: 'evidence',
      origin,
    });
  }
}

export async function writeEvidenceInTx(
  tx: RoomTx,
  input: EvidenceWriteInput,
): Promise<EvidenceWriteResult> {
  const { eventId, origin, rulebook, createId } = input;
  const existing = await tx.events.get(eventId);
  if (existing !== null) {
    const status = await tx.events.getStatus(eventId);
    if (status !== null) {
      const state = await authInputState(tx, eventId);
      return {
        eventId,
        written: false,
        standing: status.standing,
        unresolved: !state.ready,
        reason: null,
        rule: null,
      };
    }
  }
  const pdu = existing === null ? input.pdu : JSON.parse(existing.pdu) as Pdu;
  const skipInsert = existing !== null;
  const receivedTs = input.receivedTs ?? Date.now();
  const recordChange = input.recordChange;
  if (input.corrupted === true) {
    await persistEvidenceInTx(tx, {
      eventId,
      pdu,
      standing: 'rejected',
      origin,
      receivedTs,
      reason: null,
      rule: 'unverifiable',
      skipInsert,
      recordChange,
    });
    return {
      eventId,
      written: true,
      standing: 'rejected',
      unresolved: false,
      reason: null,
      rule: 'unverifiable',
    };
  }

  const missingAuth = await unresolvedAuthDeps(
    tx,
    pdu,
    eventId,
    rulebook,
    createId,
  );
  if (missingAuth.length > 0) {
    await persistEvidenceInTx(tx, {
      eventId,
      pdu,
      standing: 'rejected',
      origin,
      receivedTs,
      reason: null,
      rule: null,
      missingAuth,
      skipInsert,
      recordChange,
    });
    return {
      eventId,
      written: true,
      standing: 'rejected',
      unresolved: true,
      reason: null,
      rule: null,
    };
  }

  const store = input.store ??
    await loadRulebookStore(tx, pdu.auth_events ?? [], [pdu]);
  const chain = checkDeclaredAuth(pdu, rulebook, store, createId);
  const standing: Standing = chain.ok ? 'accepted' : 'rejected';
  const reason: 'auth' | null = chain.ok ? null : 'auth';
  const rule: string | null = chain.ok ? null : chain.rule;
  await persistEvidenceInTx(tx, {
    eventId,
    pdu,
    standing,
    origin,
    receivedTs,
    reason,
    rule,
    skipInsert,
    recordChange,
  });
  return {
    eventId,
    written: true,
    standing,
    unresolved: false,
    reason,
    rule,
  };
}

export type EvidenceResolveResult =
  | { kind: 'noop' }
  | { kind: 'deferred'; missing: string[] }
  | {
    kind: 'resolved';
    standing: Standing;
    reason: 'auth' | null;
    rule: string | null;
  };

// Recheck an undecided evidence outlier under the room write lock. Preserves
// first-writer bytes, origin and received_ts. Removes its evidence-auth waits
// and signals its decided status in the same transaction so dependents wake
// atomically; never creates a timeline position, stay, offset or state ref.
export async function resolveEvidenceInTx(
  tx: RoomTx,
  eventId: string,
  rulebook: Rulebook,
  createId: string | null,
  opts: { store?: EventStore; recordChange?: boolean } = {},
): Promise<EvidenceResolveResult> {
  const waits = await tx.waits.of(eventId);
  const evidenceWaits = waits.filter((wait) => wait.kind === 'evidence-auth');
  const row = await tx.events.get(eventId);
  const status = await tx.events.getStatus(eventId);
  if (
    row === null || status === null || status.grounding !== 'evidence' ||
    evidenceWaits.length === 0
  ) {
    if (status?.grounding !== 'evidence' && evidenceWaits.length > 0) {
      await clearDependencyWaits(tx, eventId, ['evidence-auth']);
    }
    return { kind: 'noop' };
  }

  const pdu = JSON.parse(row.pdu) as Pdu;
  const missingAuth = await unresolvedAuthDeps(
    tx,
    pdu,
    eventId,
    rulebook,
    createId,
  );
  if (missingAuth.length > 0) {
    const since = Math.min(...evidenceWaits.map((wait) => wait.since));
    await clearDependencyWaits(tx, eventId, ['evidence-auth']);
    for (const missing of missingAuth) {
      await tx.waits.add({
        missing,
        waiting: eventId,
        kind: 'evidence-auth',
        since,
        expires: null,
        state: 'pending',
      });
    }
    return { kind: 'deferred', missing: missingAuth };
  }

  const store = opts.store ??
    await loadRulebookStore(tx, pdu.auth_events ?? [], [pdu]);
  const chain = checkDeclaredAuth(pdu, rulebook, store, createId);
  const standing: Standing = chain.ok ? 'accepted' : 'rejected';
  await clearDependencyWaits(tx, eventId, ['evidence-auth']);
  await tx.events.setStatus(eventId, {
    standing,
    grounding: 'evidence',
    origin: status.origin,
    received_ts: status.received_ts,
  });
  if (opts.recordChange !== false) {
    await tx.changes.append('transition', eventId, {
      from: {
        standing: status.standing,
        grounding: 'evidence',
      },
      standing,
      reason: chain.ok ? null : 'auth',
      rule: chain.ok ? null : chain.rule,
      type: String(pdu.type),
      state_key: pdu.state_key ?? null,
      sender: String(pdu.sender),
      depth: pdu.depth,
      origin_server_ts: pdu.origin_server_ts,
      stay: null,
      offset: null,
      grounding: 'evidence',
      origin: status.origin,
    });
  }
  return {
    kind: 'resolved',
    standing,
    reason: chain.ok ? null : 'auth',
    rule: chain.ok ? null : chain.rule,
  };
}

export type ResolvedTargetEvidence = {
  standing: Standing;
  reason: 'auth' | null;
  rule: string | null;
};

export type HeldEvidencePlacementDecision =
  | { kind: 'not_evidence' }
  | {
    kind: 'allow_promotion';
    pdu: Pdu;
    status: Status;
    resolvedIds: string[];
    resolvedTarget: ResolvedTargetEvidence | null;
  }
  | {
    kind: 'decided_negative';
    pdu: Pdu;
    status: Status;
    resolvedIds: string[];
    resolvedTarget: ResolvedTargetEvidence | null;
  }
  | {
    kind: 'undecided';
    pdu: Pdu;
    status: Status;
    resolvedIds: string[];
    resolvedTarget: null;
  }
  | {
    kind: 'ineligible';
    pdu: Pdu;
    status: Status;
    resolvedIds: string[];
    resolvedTarget: ResolvedTargetEvidence | null;
  };

// Single locked room placement decision for previously held evidence shared by
// live ingest, replica promotion and historical backfill. Resolves outstanding
// evidence work through resolveEvidenceInTx in declared-auth dependency order
// using retained bytes. Only a positive evidence decision plus eligible
// independent provenance may proceed to placement checks; decided negatives
// stay evidence and undecided items stay recoverable.
export async function decideHeldEvidencePlacementInTx(
  tx: RoomTx,
  eventId: string,
  rulebook: Rulebook,
  createId: string | null,
  opts: {
    store?: EventStore;
    cyclic?: boolean;
    eligible?: boolean;
    recordTargetChange?: boolean;
    onResolved?: (id: string, standing: Standing) => void;
  } = {},
): Promise<HeldEvidencePlacementDecision> {
  const row = await tx.events.get(eventId);
  const initialStatus = row === null
    ? null
    : await tx.events.getStatus(eventId);
  if (
    row === null || initialStatus === null ||
    initialStatus.grounding !== 'evidence'
  ) {
    return { kind: 'not_evidence' };
  }
  const pdu = JSON.parse(row.pdu) as Pdu;
  const resolvedIds: string[] = [];
  let resolvedTarget: ResolvedTargetEvidence | null = null;
  let state = await authInputState(tx, eventId);
  if (!state.ready) {
    if (opts.cyclic === true) {
      return {
        kind: 'undecided',
        pdu,
        status: initialStatus,
        resolvedIds,
        resolvedTarget: null,
      };
    }
    const intermediaries = await collectUnresolvedEvidenceIntermediaries(
      tx,
      declaredAuthIds(pdu, rulebook),
      rulebook,
      new Set([eventId]),
    );
    if (intermediaries.size === 0) {
      const res = await resolveEvidenceInTx(tx, eventId, rulebook, createId, {
        store: opts.store,
        recordChange: opts.recordTargetChange,
      });
      if (res.kind === 'resolved') {
        resolvedIds.push(eventId);
        resolvedTarget = {
          standing: res.standing,
          reason: res.reason,
          rule: res.rule,
        };
        opts.onResolved?.(eventId, res.standing);
      }
    } else {
      const nodes: { eventId: string; pdu: Pdu }[] = [];
      for (const [id, heldPdu] of intermediaries) {
        nodes.push({ eventId: id, pdu: heldPdu });
      }
      nodes.push({ eventId, pdu });
      const { ordered, cyclic } = orderEventsDetailed(
        nodes,
        [],
        (node) => declaredAuthIds(node.pdu, rulebook),
      );
      for (const node of ordered) {
        if (cyclic.has(node.eventId)) continue;
        const isTarget = node.eventId === eventId;
        const res = await resolveEvidenceInTx(
          tx,
          node.eventId,
          rulebook,
          createId,
          isTarget ? { recordChange: opts.recordTargetChange } : undefined,
        );
        if (res.kind === 'resolved') {
          resolvedIds.push(node.eventId);
          if (isTarget) {
            resolvedTarget = {
              standing: res.standing,
              reason: res.reason,
              rule: res.rule,
            };
          }
          opts.onResolved?.(node.eventId, res.standing);
        }
      }
    }
    state = await authInputState(tx, eventId);
  }
  const status = (await tx.events.getStatus(eventId)) ?? initialStatus;
  if (!state.ready) {
    return {
      kind: 'undecided',
      pdu,
      status,
      resolvedIds,
      resolvedTarget: null,
    };
  }
  if (state.standing !== 'accepted') {
    return {
      kind: 'decided_negative',
      pdu,
      status,
      resolvedIds,
      resolvedTarget,
    };
  }
  if (opts.eligible === false) {
    return { kind: 'ineligible', pdu, status, resolvedIds, resolvedTarget };
  }
  return { kind: 'allow_promotion', pdu, status, resolvedIds, resolvedTarget };
}
