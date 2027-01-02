// Shared admission of an imported state/auth pack. This does not create a join,
// a room, a state group or a publication position. Each consumer must prove its
// own boundary/participation contract before materializing the admitted state.
import { withAuthProofs } from '#engine/auth-proofs.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { recoverableUpstream } from '#engine/net/upstream-error.ts';
import type { Pdu } from '#engine/pdu.ts';
import {
  type EventStore,
  getRulebook,
  type StateMap,
} from '#engine/rulebook/index.ts';
import {
  type AuthInputState,
  checkDeclaredAuth,
  classifyDeclaredAuthSync,
  declaredAuthIds,
} from './build.ts';
import type { KeyResolver } from './deps.ts';
import { orderEventsDetailed } from './order.ts';
import { prepareReceiptPack, verify } from './verify.ts';

export type VerifiedSnapshot = {
  roomVersion: string;
  pack: Map<string, Pdu>;
  residents: Map<string, string>;
  rejected: Map<string, string>;
  unresolved: Map<string, string[]>;
  ordered: (readonly [string, Pdu])[];
  snapshot: StateMap;
  createId: string;
};

function badResponse(message: string): never {
  throw new MatrixError(502, 'M_UNKNOWN', message);
}

export type SnapshotInput = {
  roomId: string;
  roomVersion: string;
  resident: string;
  self: string;
  keys: KeyResolver;
  state: readonly Pdu[];
  authChain: readonly Pdu[];
  // A semantic replica retains the original resident for each evidence PDU.
  // This selects the ordinary local-sender fallback, never an auth verdict.
  residents?: ReadonlyMap<string, string>;
};

export async function verifySnapshot(
  input: SnapshotInput,
): Promise<VerifiedSnapshot> {
  const rulebook = getRulebook(input.roomVersion);
  const pack = new Map<string, Pdu>();
  const residents = new Map<string, string>();
  const stateEventIds: string[] = [];
  const receipts = await prepareReceiptPack(
    [...input.state, ...input.authChain],
    async (raw) => {
      const resident = input.residents?.get(String(raw.event_id)) ??
        input.resident;
      try {
        // The resident can vouch for our own events riding a snapshot back.
        // All other receipt checks still use the ordinary verifier.
        const admitted = await verify(raw, input.roomVersion, input.keys, {
          roomId: input.roomId,
          localSnapshotFallback: { self: input.self, resident },
        });
        return { admitted, resident };
      } catch (error) {
        if (!recoverableUpstream(error)) throw error;
        return null;
      }
    },
  );
  for (const [index, receipt] of receipts.entries()) {
    if (receipt === null) continue;
    const { admitted, resident } = receipt;
    if (!pack.has(admitted.eventId)) {
      pack.set(admitted.eventId, admitted.pdu);
      residents.set(admitted.eventId, resident);
    }
    if (index < input.state.length) stateEventIds.push(admitted.eventId);
  }
  const rejected = new Map([...pack.keys()].map((id) => [id, 'unchecked']));
  const packStore: EventStore = await withAuthProofs({
    get: (id) => pack.get(id),
    isRejected: (id) => rejected.has(id),
  }, pack.values());
  const stateIdSet = new Set(stateEventIds);
  const snapshotCreates = [...stateIdSet].filter((id) =>
    pack.get(id)?.type === 'm.room.create' &&
    checkDeclaredAuth(pack.get(id)!, rulebook, packStore, null).ok
  );
  if (snapshotCreates.length !== 1) {
    badResponse('snapshot has no single create');
  }
  const { ordered: orderedItems, cyclic } = orderEventsDetailed(
    [...pack].map(([eventId, pdu]) => ({ eventId, pdu })),
    [],
    (item) => declaredAuthIds(item.pdu, rulebook),
  );
  const ordered = orderedItems.map(({ eventId, pdu }) =>
    [eventId, pdu] as const
  );
  const unresolved = new Map<string, string[]>();
  const decided = new Set<string>();
  const packLookup = (
    id: string,
  ): { pdu: Pdu | null; state: AuthInputState } => {
    const pdu = pack.get(id) ?? null;
    if (pdu === null) {
      return { pdu: null, state: { ready: false, reason: 'missing' } };
    }
    if (unresolved.has(id) || !decided.has(id)) {
      return {
        pdu,
        state: { ready: false, reason: 'unresolved_evidence' },
      };
    }
    return {
      pdu,
      state: {
        ready: true,
        role: 'evidence',
        standing: rejected.has(id) ? 'rejected' : 'accepted',
      },
    };
  };
  for (const [id, pdu] of ordered) {
    if (cyclic.has(id)) {
      rejected.set(id, 'auth_cycle');
      decided.add(id);
      continue;
    }
    const classification = classifyDeclaredAuthSync(
      pdu,
      id,
      rulebook,
      snapshotCreates[0],
      packLookup,
    );
    if (classification.kind === 'unresolved') {
      unresolved.set(id, classification.missing);
      rejected.set(id, 'unresolved');
      decided.add(id);
      continue;
    }
    rejected.delete(id);
    const chain = checkDeclaredAuth(
      pdu,
      rulebook,
      packStore,
      snapshotCreates[0],
    );
    if (!chain.ok) rejected.set(id, chain.rule);
    decided.add(id);
  }
  const creates = stateEventIds
    .filter((id) => !rejected.has(id))
    .map((id) => pack.get(id)!)
    .filter((pdu) => pdu.type === 'm.room.create');
  if (creates.length !== 1) badResponse('snapshot has no single create');
  if (String(creates[0].content?.room_version ?? '') !== input.roomVersion) {
    badResponse(
      `snapshot create says room_version ${
        String(creates[0].content?.room_version)
      }, expected ${input.roomVersion}`,
    );
  }
  const snapshot: StateMap = new Map();
  for (const id of stateEventIds) {
    if (rejected.has(id)) continue;
    const pdu = pack.get(id)!;
    if (pdu.state_key !== undefined) {
      snapshot.set(String(pdu.type) + '\0' + String(pdu.state_key), id);
    }
  }
  return {
    roomVersion: input.roomVersion,
    pack,
    residents,
    rejected,
    unresolved,
    ordered,
    snapshot,
    createId: String(creates[0].event_id),
  };
}

/** The boundary event must be authorized against the imported before-state,
 * not just have valid bytes or an accepted declared auth chain. */
export async function authorizeSnapshotEvent(
  event: Pdu,
  roomVersion: string,
  verified: VerifiedSnapshot,
): Promise<void> {
  const rulebook = getRulebook(roomVersion);
  const id = String(event.event_id);
  if ([...verified.snapshot.values()].includes(id)) {
    badResponse('boundary event appears in its own before-state');
  }
  const store: EventStore = await withAuthProofs({
    get: (key) => key === id ? event : verified.pack.get(key),
    isRejected: (key) => verified.rejected.has(key),
  }, [...verified.pack.values(), event]);
  const chain = checkDeclaredAuth(event, rulebook, store, verified.createId);
  if (!chain.ok) {
    badResponse(
      `the join is not authorized by its auth events (${chain.rule})`,
    );
  }
  const state = rulebook.checkAuthAgainstState(event, verified.snapshot, store);
  if (!state.ok) {
    badResponse(
      `the join is not authorized against the snapshot state (${state.rule})`,
    );
  }
}
