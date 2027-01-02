// api/engine/room/history.ts — backfill into history segments (3c-2):
// older events fetched from another server land in the stay's history
// segment, fully authorized per event, never news ("history is never
// news" — R8/requirements §5: no live positions, no publications, no
// delivery intents, change-log entries of kind 'history'). The fetch
// runs OUTSIDE the room lock (R13): the page through Fetcher.backfill,
// every answered event through the ONE verification path (verify.ts
// with the /backfill count exemption — backfill.yaml's note), and
// /state_ids + /event for the page-edge events whose prevs are absent
// (the imported boundary, R5/G1 — or grounding 'evidence' when that
// fails). Under the lock, in one room transaction: topology order
// (never a depth-linear shared map — G4), each event's own auth-chain
// and state-before checks, explicit before/after refs (G3), held
// evidence promoted and first-owner positions prepended (R8 — old
// cursors never renumber). The gap is COMPLETE when the page's boundary
// events' prevs are all grounded (the create is such an event).
import { aclAllows } from '#engine/room/acl.ts';
import type { Pdu } from '#engine/pdu.ts';
import {
  type EventStore,
  getRulebook,
  type StateMap,
} from '#engine/rulebook/index.ts';
import {
  authInputState,
  checkDeclaredAuth,
  classifyBoundary,
  clearDependencyWaits,
  collectUnresolvedEvidenceIntermediaries,
  declaredAuthIds,
  isGroundedParent,
  loadRulebookStore,
  resolvePrevs,
  roomCreateId,
  roomVersionOf,
  stateBefore,
  ungroundedPrevs,
  unresolvedAuthDeps,
} from '#engine/room/build.ts';
import {
  decideHeldEvidencePlacementInTx,
  resolveEvidenceInTx,
  writeEvidenceInTx,
} from '#engine/room/evidence.ts';
import {
  type Fetcher,
  fetchOrNull,
  type KeyResolver,
} from '#engine/room/deps.ts';
import { afterRoomCommit } from '#engine/room/ingest.ts';
import type { Room, RoomTx } from '#engine/room/index.ts';
import { withRoomLock } from '#engine/room/lock.ts';
import {
  recordReplicaPhase,
  type ReplicaPhase,
  withRoomReplicaCommit,
} from './replica-applications.ts';
import { orderEvents, orderEventsDetailed } from '#engine/room/order.ts';
import { mapEntries } from '#engine/room/state.ts';
import { verify } from '#engine/room/verify.ts';
import {
  prepareEventSignatures,
  type SignatureEvidence,
} from './signatures.ts';
import {
  assembleImportedBoundary,
  fetchBoundaryEvents,
} from '#engine/room/boundary-fetch.ts';
import { recoverableUpstream } from '#engine/net/upstream-error.ts';

export type BackfillDeps = {
  self: string;
  keys: KeyResolver;
  fetcher: Fetcher;
  signal?: AbortSignal;
  // Shared by a forward bridge's multiple pages, never reset per boundary.
  budget?: HistoryBudget;
};

type HistoryBudget = {
  signal: AbortSignal;
  requests: number;
  work: number;
  exhausted: boolean;
};

class HistoryExhausted extends Error {}
class HistoryAuthUnresolved extends Error {}

function historyDeps(
  deps: BackfillDeps,
): BackfillDeps & { budget: HistoryBudget } {
  const budget = deps.budget ?? {
    signal: deps.signal === undefined
      ? AbortSignal.timeout(8000)
      : AbortSignal.any([deps.signal, AbortSignal.timeout(8000)]),
    requests: 128,
    work: 10_000,
    exhausted: false,
  };
  return { ...deps, signal: budget.signal, budget };
}

function spend(
  budget: HistoryBudget | undefined,
  work: number,
  requests = 0,
): boolean {
  if (!budget) return true;
  if (
    budget.exhausted || budget.signal.aborted ||
    budget.work < work || budget.requests < requests
  ) {
    budget.exhausted = true;
    return false;
  }
  budget.work -= work;
  budget.requests -= requests;
  return true;
}

// Bound even an injected fetcher that fails to honor cancellation. Real
// federation fetches also receive the signal, so the transport closes its I/O.
async function historyFetch<T>(
  deps: BackfillDeps,
  read: () => Promise<T | null>,
): Promise<T | null> {
  const signal = deps.signal!;
  return await fetchOrNull(async () => {
    signal.throwIfAborted();
    let abort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      return await Promise.race([read(), cancelled]);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }, signal);
}

export type BackfillResult = {
  // filled: the gap moved; complete: the gap closed (all boundary prevs
  // grounded); open: nothing grounded (a failed/empty page).
  outcome: 'filled' | 'open' | 'complete';
  // the stay's history segment the page landed in (null when nothing
  // verified — no segment is created for an empty answer)
  segment: number | null;
  // events that gained a (first-owner) history position, oldest first
  positioned: string[];
};

type PageItem = { pdu: Pdu; eventId: string };

type Classification =
  | { kind: 'dag' }
  | { kind: 'imported'; boundary: StateMap }
  | { kind: 'evidence' };

// /state_ids + /event for one page-edge event: the answer's state ids
// are the event's imported before-state (G1); the unknown state/auth
// events are fetched and verified (G4 — the old path only recomputed
// their ids). A failed state_ids, or an unfetchable/unverifiable piece
// of the answer, fails the whole boundary: the event lands 'evidence'.
async function fetchBoundary(
  room: Room,
  at: string,
  via: string,
  version: string,
  deps: BackfillDeps,
): Promise<{ boundary: StateMap; pack: Map<string, Pdu> } | null> {
  const budget = deps.budget!;
  if (!spend(budget, 1, 1)) return null;
  const ids = await historyFetch(
    deps,
    () => deps.fetcher.stateIds(room.id, at, via, deps.signal),
  );
  if (ids === null) return null;
  const wanted = [...new Set([...ids.pduIds, ...ids.authChainIds])].sort();
  // A boundary that cannot fit is unavailable evidence, not consumption of
  // the operation's remaining allowance. Retain the verified page and allow
  // its other boundaries/peers to progress; never import a partial state map.
  if (wanted.length > budget.work) return null;
  if (!spend(budget, wanted.length)) return null;
  const unknown = await room.tx(async (tx) => {
    const held = await tx.events.list(wanted);
    return wanted.filter((id) => !held.has(id));
  });
  if (unknown.length > budget.work) {
    return null;
  }
  const fetched = await fetchBoundaryEvents(unknown, wanted.length, {
    roomId: room.id,
    at,
    via,
    version,
    fetcher: deps.fetcher,
    keys: deps.keys,
    signal: deps.signal,
    concurrency: 1,
    active: () => spend(budget, 0),
    work: () => spend(budget, 1),
    canReadAll: (count, reservedRequests = 0) =>
      count + reservedRequests <= budget.requests && count <= budget.work,
    read: (op) =>
      spend(budget, 0, 1) ? historyFetch(deps, op) : Promise.resolve(null),
    exemptPrevAuthLimits: true,
  });
  if (fetched === null || fetched.events.size !== unknown.length) return null;
  const pack = fetched.events;
  const boundary = await assembleImportedBoundary(
    ids.pduIds,
    pack,
    (id) =>
      room.tx(async (tx) => {
        const row = await tx.events.get(id);
        return row === null ? null : (JSON.parse(row.pdu) as Pdu);
      }),
    deps.signal,
  );
  if (boundary === null) return null;
  return { boundary, pack };
}

// Fetch one page from `via` and land it in the stay's history segment.
// `from` are the gap-facing prev ids (the walk's frontier); `stay`
// names the stay whose history segment receives the page (the default
// is the live — or latest — stay, the common case); `via` is one
// server — trying the next is the caller's loop.
// Resolve an isolated anchor's forward gap from held newer boundaries. A
// backfill imports only verified/authenticated history and retains first owners;
// the segment walk crosses only when it can observe an actual positioned child.
// Progress is durable between bounded pagination requests, not an empty forever
// cursor and not a made-up connection to the anchor's owning stay.
export async function bridgeForwardAnchor(
  room: Room,
  cursor: { segment: number; offset: number },
  peers: string[],
  limit: number,
  deps: BackfillDeps,
): Promise<boolean> {
  deps = historyDeps(deps);
  const signal = deps.signal!;
  const boundaries = await room.tx(async (tx) => {
    const out: { stay: number; segment?: number; from: string[] }[] = [];
    const segments = await tx.segments.list();
    const owner = (await tx.segments.get(cursor.segment))?.prev;
    segments.sort((a, b) =>
      Number(b.id === owner) - Number(a.id === owner) || a.id - b.id
    );
    for (const segment of segments) {
      if (segment.id === cursor.segment) continue;
      const first = await tx.segments.positionsPage(
        segment.id,
        -Number.MAX_SAFE_INTEGER,
        'f',
        1,
      );
      if (first.length === 0) continue;
      const missing: string[] = [];
      for (const prev of await tx.events.prevsOf(first[0].event)) {
        if (await tx.state.eventStateAfter(prev) === null) missing.push(prev);
      }
      if (missing.length > 0) {
        out.push({
          stay: segment.kind === 'stay' ? segment.id : segment.prev!,
          ...(segment.kind === 'anchor' ? { segment: segment.id } : {}),
          from: missing,
        });
      }
      if (out.length === 3) break;
    }
    return out;
  });
  let progress = false;
  for (const boundary of boundaries) {
    for (const via of peers.slice(0, 3)) {
      if (signal.aborted) return progress;
      const result = await backfill(room, { ...boundary, via, limit }, {
        ...deps,
        signal,
      });
      if (result.outcome !== 'open') {
        progress = true;
        break;
      }
    }
    if ((await room.tx((tx) => tx.segments.step(cursor, 'f'))).kind !== 'gap') {
      break;
    }
  }
  return progress;
}

async function recordReplicaHistory(
  tx: RoomTx,
  from: readonly string[],
  phase?: ReplicaPhase,
): Promise<void> {
  if (!phase) return;
  for (const id of from) {
    if (await tx.state.eventStateAfter(id) === null) {
      // Evidence and positioned events can land before the whole group grounds.
      await recordReplicaPhase(tx, { ...phase, name: phase.name + ':partial' });
      return;
    }
  }
  await recordReplicaPhase(tx, phase);
}

type BackfillRequest = {
  from: string[];
  limit: number;
  via: string;
  stay?: number;
  segment?: number;
  anchor?: Pdu;
  // A missing edge inside a live stay needs its own history anchor, not the
  // stay's pre-join history prefix. First-owner prev edges reconnect it.
  isolated?: boolean;
  replicaPhase?: ReplicaPhase;
};

type SuppliedHistory = {
  opening: string;
  version: string;
  attempt: ReplicaPhase['attempt'];
  authorize(): Promise<void>;
  page: PageItem[];
  auth: Map<string, Pdu>;
  authRoots: readonly string[];
  signatures: Map<string, SignatureEvidence>;
  onAuthBlocked?: () => void;
};

/** Select only the missing dependencies of this event. Auth-only inputs are
 * admitted as outliers, and only the prev path can gain historical positions.
 * Walks retained unresolved intermediaries to missing ancestors even when
 * those intermediaries are omitted from the supplied set. */
export async function recoverSuppliedHistory(
  room: Room,
  args:
    & Pick<SuppliedHistory, 'opening' | 'version' | 'attempt' | 'authorize'>
    & {
      stay: number;
      event: Pdu;
      evidence: readonly Pdu[];
      self: string;
      keys: KeyResolver;
    },
): Promise<boolean> {
  const { event, version } = args;
  const rulebook = getRulebook(version);
  const supplied = new Map<string, Pdu>();
  for (const pdu of args.evidence) {
    if (typeof pdu?.event_id === 'string') supplied.set(pdu.event_id, pdu);
  }
  const authRoots = declaredAuthIds(event, rulebook);
  const needed = new Map<string, boolean>();
  const heldPage = new Map<string, Pdu>();
  const visitedHeldAuth = new Set<string>();
  const prepared = new Map<
    string,
    Awaited<ReturnType<typeof prepareEventSignatures>>
  >();
  const work: { id: string; prev: boolean }[] = [
    ...(event.prev_events ?? []).map((id) => ({ id, prev: true })),
    ...authRoots.map((id) => ({ id, prev: false })),
  ];
  let steps = 0;
  for (const { id, prev } of work) {
    if (++steps > 100_000) return false;
    if (id === event.event_id) return false;
    if (needed.get(id) === true || needed.get(id) === prev) continue;
    if (prev && heldPage.has(id)) continue;
    if (!prev && visitedHeldAuth.has(id)) continue;

    const roomState = await room.tx(async (tx) => {
      const row = await tx.events.get(id);
      if (row === null) {
        return {
          grounded: false,
          pdu: null as Pdu | null,
          auth: { ready: false as const, reason: 'missing' as const },
        };
      }
      return {
        grounded: await isGroundedParent(tx, id),
        pdu: JSON.parse(row.pdu) as Pdu,
        auth: await authInputState(tx, id),
      };
    });

    if (prev) {
      if (roomState.grounded) continue;
      const raw = supplied.get(id);
      if (raw !== undefined) {
        needed.set(id, true);
        let verified = prepared.get(id);
        if (!verified) {
          try {
            verified = await prepareEventSignatures(raw, version, args.keys, {
              roomId: room.id,
              exemptPrevAuthLimits: true,
            });
          } catch (error) {
            if (!recoverableUpstream(error)) throw error;
            return false;
          }
          if (verified.eventId !== id) return false;
          prepared.set(id, verified);
          const effective = roomState.pdu ?? verified.pdu;
          for (const auth of declaredAuthIds(effective, rulebook)) {
            work.push({ id: auth, prev: false });
          }
        }
        const effective = roomState.pdu ?? verified.pdu;
        for (const parent of effective.prev_events ?? []) {
          work.push({ id: parent, prev: true });
        }
        continue;
      }
      if (roomState.pdu !== null) {
        heldPage.set(id, roomState.pdu);
        for (const auth of declaredAuthIds(roomState.pdu, rulebook)) {
          work.push({ id: auth, prev: false });
        }
        for (const parent of roomState.pdu.prev_events ?? []) {
          work.push({ id: parent, prev: true });
        }
        continue;
      }
      return false;
    }

    // Auth-only dependency: never upgrade to a historical placement.
    if (roomState.auth.ready) continue;
    if (roomState.auth.reason === 'pending') {
      // A pending live event cannot be turned into an auth-only outlier.
      return false;
    }
    if (roomState.auth.reason === 'unresolved_evidence') {
      visitedHeldAuth.add(id);
      const raw = supplied.get(id);
      if (raw !== undefined && !prepared.has(id)) {
        try {
          const verified = await prepareEventSignatures(
            raw,
            version,
            args.keys,
            {
              roomId: room.id,
              exemptPrevAuthLimits: true,
            },
          );
          if (verified.eventId !== id) return false;
          prepared.set(id, verified);
        } catch (error) {
          if (!recoverableUpstream(error)) throw error;
          return false;
        }
      }
      const heldPdu = roomState.pdu;
      if (heldPdu === null) return false;
      for (const auth of declaredAuthIds(heldPdu, rulebook)) {
        work.push({ id: auth, prev: false });
      }
      continue;
    }
    // Missing from room: must be supplied and verified.
    const raw = supplied.get(id);
    if (raw === undefined) return false;
    needed.set(id, false);
    let verified = prepared.get(id);
    if (!verified) {
      try {
        verified = await prepareEventSignatures(raw, version, args.keys, {
          roomId: room.id,
          exemptPrevAuthLimits: true,
        });
      } catch (error) {
        if (!recoverableUpstream(error)) throw error;
        return false;
      }
      if (verified.eventId !== id) return false;
      prepared.set(id, verified);
      for (const auth of declaredAuthIds(verified.pdu, rulebook)) {
        work.push({ id: auth, prev: false });
      }
    }
  }
  if (needed.size === 0 && heldPage.size === 0 && visitedHeldAuth.size === 0) {
    return true;
  }
  let authBlocked = false;
  const suppliedHistory: SuppliedHistory = {
    ...args,
    page: [],
    auth: new Map(),
    authRoots,
    signatures: new Map(),
    onAuthBlocked: () => {
      authBlocked = true;
    },
  };
  for (const [id, prev] of needed) {
    const { pdu, evidence } = prepared.get(id)!;
    if (prev) suppliedHistory.page.push({ eventId: id, pdu });
    else suppliedHistory.auth.set(id, pdu);
    suppliedHistory.signatures.set(id, evidence);
  }
  for (const [id, pdu] of heldPage) {
    if (!needed.has(id)) suppliedHistory.page.push({ eventId: id, pdu });
  }
  for (const id of visitedHeldAuth) {
    const verified = prepared.get(id);
    if (verified) suppliedHistory.signatures.set(id, verified.evidence);
  }
  await applyHistoryPage(
    room,
    {
      from: event.prev_events ?? [],
      limit: suppliedHistory.page.length,
      via: args.self,
      stay: args.stay,
      isolated: true,
    },
    { self: args.self, keys: args.keys },
    suppliedHistory,
  );
  return !authBlocked;
}

export function backfill(
  room: Room,
  args: BackfillRequest,
  deps: BackfillDeps,
): Promise<BackfillResult> {
  return applyHistoryPage(room, args, historyDeps(deps));
}

async function applyHistoryPage(
  room: Room,
  args: BackfillRequest,
  deps: BackfillDeps | Pick<BackfillDeps, 'self' | 'keys'>,
  supplied?: SuppliedHistory,
): Promise<BackfillResult> {
  const network = 'fetcher' in deps ? deps : undefined;
  const budget = network?.budget;
  const empty: BackfillResult = {
    outcome: 'open',
    segment: null,
    positioned: [],
  };
  const stayRow = await room.tx(async (tx) => {
    const stay = args.stay === undefined
      ? (await tx.segments.openStay()) ?? await tx.segments.latestStay()
      : await tx.segments.get(args.stay);
    if (stay === null || stay.kind !== 'stay') return null;
    return {
      stay,
      version: await roomVersionOf(tx, stay.id),
      allowed: await aclAllows(tx, args.via),
    };
  });
  if (stayRow === null) throw new Error('M_ROOM_NOT_FOUND: ' + room.id);
  if (!stayRow.allowed) return empty;
  const version = stayRow.version;

  // The fetch phase (never under the lock): the page, each event
  // verified. A fetch/verify failure drops the event; nothing verified
  // means the gap is unresolved.
  let answered: Pdu[];
  if (!network) answered = [];
  else {
    if (!spend(budget, 1, args.anchor === undefined ? 1 : 0)) return empty;
    try {
      answered = args.anchor !== undefined
        ? [args.anchor]
        : await historyFetch(network, () =>
          network.fetcher.backfill(
            room.id,
            args.from,
            args.limit,
            args.via,
            network.signal,
          )) ?? [];
    } catch (error) {
      if (!recoverableUpstream(error, network.signal)) throw error;
      return empty;
    }
  }
  const page: PageItem[] = supplied?.page ?? [];
  if (!spend(budget, answered.length)) return empty;
  const seen = new Set<string>();
  for (const raw of answered) {
    if (!spend(budget, 0)) return empty;
    try {
      const v = await verify(raw, version, deps.keys, {
        roomId: room.id,
        exemptPrevAuthLimits: true,
      });
      if (seen.has(v.eventId)) continue;
      seen.add(v.eventId);
      page.push({ pdu: v.pdu, eventId: v.eventId });
    } catch (error) {
      if (!recoverableUpstream(error, network?.signal)) throw error;
      continue;
    }
  }
  const hasSuppliedWork = (supplied?.auth.size ?? 0) > 0 ||
    (supplied?.authRoots.length ?? 0) > 0;
  if (page.length === 0 && !hasSuppliedWork) return empty;
  const pageRulebook = getRulebook(version);
  const orderedAll = orderEvents(
    page,
    [],
    (item) => [
      ...(item.pdu.prev_events ?? []),
      ...declaredAuthIds(item.pdu, pageRulebook),
    ],
  );
  const pageIds = new Set(page.map((item) => item.eventId));

  // Held-grounding snapshot (grounding only grows, so the locked pass
  // can only resolve MORE).
  const heldGrounded = await room.tx(async (tx) => {
    const cited = new Set<string>();
    for (const item of orderedAll) {
      cited.add(item.eventId);
      for (const prev of item.pdu.prev_events ?? []) cited.add(prev);
    }
    const set = new Set<string>();
    for (const id of cited) {
      const row = await tx.events.get(id);
      if (row !== null && (await tx.state.eventStateAfter(id)) !== null) {
        set.add(id);
      }
    }
    return set;
  });

  // The overlap cut (requirements §5 row 5: the first held grounded
  // event ends this segment's fetch — first chapter wins, nothing is
  // relocated): everything OLDER than an already-grounded page event
  // stays for the previous stay's history, discovered by the frontier
  // behind that held event in its own segment.
  const dropped = new Set<string>();
  const pageById = new Map(page.map((item) => [item.eventId, item]));
  const cut = (id: string): void => {
    const parents = (pageById.get(id)?.pdu.prev_events ?? []).filter(
      (prev) => pageIds.has(prev),
    );
    for (const parent of parents) {
      if (!dropped.has(parent)) {
        dropped.add(parent);
        cut(parent);
      }
    }
  };
  for (const item of orderedAll) {
    if (heldGrounded.has(item.eventId)) cut(item.eventId);
  }
  const ordered = orderedAll.filter((item) => !dropped.has(item.eventId));
  if (ordered.length === 0 && !hasSuppliedWork) {
    // the page is entirely behind held events: the overlap itself
    if (args.replicaPhase) {
      await room.tx((tx) =>
        recordReplicaHistory(tx, args.from, args.replicaPhase)
      );
    }
    return { outcome: 'complete', segment: null, positioned: [] };
  }

  // Pre-lock classification (grounding only grows, so the locked pass
  // can only resolve MORE): each page event resolves from its prevs
  // ('dag'), takes an imported boundary when some prev is absent
  // (G1), or lands 'evidence' when the boundary fetch fails.
  const classified = new Map<string, Classification>();
  const evidencePack = new Map(supplied?.auth);
  const groundedPage = new Set<string>();
  for (const item of ordered) {
    if (!spend(budget, 0)) return empty;
    if (heldGrounded.has(item.eventId)) {
      // already grounded (the overlap) — first writer wins; it still
      // grounds its page children
      classified.set(item.eventId, { kind: 'dag' });
      groundedPage.add(item.eventId);
      continue;
    }
    const absent = (item.pdu.prev_events ?? []).filter((prev) =>
      !heldGrounded.has(prev) && !groundedPage.has(prev)
    );
    if (absent.length === 0) {
      classified.set(item.eventId, { kind: 'dag' });
      groundedPage.add(item.eventId);
      continue;
    }
    const fetched = network
      ? await fetchBoundary(
        room,
        item.eventId,
        args.via,
        version,
        network,
      )
      : null;
    if (fetched === null) {
      // state_ids failed — held bytes, never state-at; page children
      // cascade to their own boundary fetch
      classified.set(item.eventId, { kind: 'evidence' });
      continue;
    }
    for (const [id, pdu] of fetched.pack) evidencePack.set(id, pdu);
    classified.set(item.eventId, {
      kind: 'imported',
      boundary: fetched.boundary,
    });
    groundedPage.add(item.eventId);
  }

  // Before a network history page commits positions, resolve its missing
  // declared auth within the same history budget, signals and peer policy —
  // including pages with fully grounded prevs and ancestors behind held
  // unresolved intermediaries. No network for local supplied history.
  if (network) {
    const activePage = new Map(ordered.map((item) => [item.eventId, item.pdu]));
    const authFetched = new Set<string>();
    for (const item of ordered) {
      if (!spend(budget, 0)) return empty;
      if (heldGrounded.has(item.eventId) || authFetched.has(item.eventId)) {
        continue;
      }
      const initial = declaredAuthIds(item.pdu, pageRulebook);
      if (initial.length === 0) continue;
      const needsAuth = await room.tx(async (tx) => {
        const queue = [...initial];
        const visited = new Set(queue);
        for (let i = 0; i < queue.length; i++) {
          if (visited.size > 100_000) return false;
          const id = queue[i];
          const inBatch = activePage.get(id) ?? evidencePack.get(id);
          if (inBatch !== undefined) {
            for (const auth of declaredAuthIds(inBatch, pageRulebook)) {
              if (!visited.has(auth)) {
                visited.add(auth);
                queue.push(auth);
              }
            }
            continue;
          }
          const state = await authInputState(tx, id);
          if (state.ready) continue;
          if (state.reason === 'missing') return true;
          const row = await tx.events.get(id);
          if (row === null) return true;
          const heldPdu = JSON.parse(row.pdu) as Pdu;
          for (const auth of declaredAuthIds(heldPdu, pageRulebook)) {
            if (!visited.has(auth)) {
              visited.add(auth);
              queue.push(auth);
            }
          }
        }
        return false;
      });
      if (!needsAuth) continue;
      if (!spend(budget, 1, 1)) break;
      authFetched.add(item.eventId);
      const chain = await historyFetch(
        network,
        () =>
          network.fetcher.eventAuth(
            room.id,
            item.eventId,
            args.via,
            network.signal,
          ),
      );
      if (chain === null) continue;
      const sorted = [...chain].sort((a, b) => a.depth - b.depth);
      const verified = new Map<string, Pdu>();
      let completed = true;
      for (const raw of sorted) {
        if (!spend(budget, 1)) {
          completed = false;
          break;
        }
        try {
          const v = await verify(raw, version, deps.keys, {
            roomId: room.id,
            signal: network.signal,
            exemptPrevAuthLimits: true,
          });
          if (!activePage.has(v.eventId)) verified.set(v.eventId, v.pdu);
        } catch (error) {
          if (!recoverableUpstream(error, network.signal)) throw error;
        }
      }
      if (completed) {
        const orderedAuth = orderEvents(
          [...verified].map(([eventId, pdu]) => ({ eventId, pdu })),
          [],
          (entry) => declaredAuthIds(entry.pdu, pageRulebook),
        );
        for (const { eventId, pdu } of orderedAuth) {
          evidencePack.set(eventId, pdu);
        }
      }
    }
  }

  if (!spend(budget, 0)) return empty;
  let written: BackfillResult;
  function commitPage(commit: () => Promise<BackfillResult>) {
    return withRoomReplicaCommit(
      room.id,
      supplied?.attempt ?? args.replicaPhase?.attempt,
      async function admitHistoryPage() {
        await supplied?.authorize();
        return await commit();
      },
    );
  }
  try {
    written = await commitPage(() =>
      room.tx(async (tx) => {
        // Revalidation (G8): the fetch phase ran unlocked.
        if (!spend(budget, 0)) return empty;
        // A policy refusal is the same unresolved page as a refused fetch, not a
        // caller exception. Every pagination/search caller can keep its local
        // result and try the next peer; storage faults still propagate.
        if (!await aclAllows(tx, args.via)) return empty;
        const stay = args.stay === undefined
          ? (await tx.segments.openStay()) ?? await tx.segments.latestStay()
          : await tx.segments.get(args.stay);
        if (stay === null || stay.kind !== 'stay') {
          throw new Error('E_ROOM_ARCHIVED: no stay for ' + room.id);
        }
        const version = await roomVersionOf(tx, stay.id);
        const rulebook = getRulebook(version);
        const createId = await roomCreateId(tx, stay.id);
        if (supplied) {
          if (
            supplied.attempt &&
            await tx.replicaApplications.receipt(supplied.attempt)
          ) return empty;
          if (
            (await tx.segments.openStay())?.id !== stay.id ||
            createId !== supplied.opening || version !== supplied.version
          ) {
            return empty;
          }
          for (const evidence of supplied.signatures.values()) {
            await tx.events.mergeSignatures(evidence);
          }
        }
        let history = args.segment === undefined
          ? args.anchor === undefined && !args.isolated
            ? await tx.segments.historyOf(stay.id)
            : null
          : await tx.segments.get(args.segment);
        if (
          args.segment !== undefined &&
          (history === null || history.kind === 'stay' ||
            history.prev !== stay.id)
        ) {
          throw new Error('E_HISTORY_OWNER: invalid history target');
        }

        // Combined dependency graph over page candidates, fetched/supplied
        // evidence and held unresolved intermediaries. Evidence-only nodes use
        // declared auth links only; placement candidates include prevs and
        // imported boundaries. First-writer bytes win for already-held rows.
        type HistoryNode =
          | { role: 'page'; eventId: string; pdu: Pdu }
          | { role: 'evidence'; eventId: string; pdu: Pdu }
          | { role: 'held-evidence'; eventId: string; pdu: Pdu };
        const positionedCandidates = new Set(
          ordered.map((item) => item.eventId),
        );
        const combined = new Map<string, HistoryNode>();
        const depSeeds = new Set<string>(supplied?.authRoots ?? []);
        for (const [eventId, rawPdu] of evidencePack) {
          if (positionedCandidates.has(eventId)) continue;
          const held = await tx.events.get(eventId);
          const pdu = held === null ? rawPdu : JSON.parse(held.pdu) as Pdu;
          combined.set(eventId, { role: 'evidence', eventId, pdu });
          for (const auth of declaredAuthIds(pdu, rulebook)) depSeeds.add(auth);
        }
        for (const item of ordered) {
          const held = await tx.events.get(item.eventId);
          const pdu = held === null ? item.pdu : JSON.parse(held.pdu) as Pdu;
          combined.set(item.eventId, {
            role: 'page',
            eventId: item.eventId,
            pdu,
          });
          for (const prev of pdu.prev_events ?? []) depSeeds.add(prev);
          for (const auth of declaredAuthIds(pdu, rulebook)) depSeeds.add(auth);
          const c = classified.get(item.eventId);
          if (c?.kind === 'imported') {
            for (const id of c.boundary.values()) depSeeds.add(id);
          }
        }
        const heldIntermediaries =
          await collectUnresolvedEvidenceIntermediaries(
            tx,
            depSeeds,
            rulebook,
            new Set(combined.keys()),
          );
        for (const [eventId, pdu] of heldIntermediaries) {
          combined.set(eventId, { role: 'held-evidence', eventId, pdu });
        }

        const { ordered: allOrdered, cyclic } = orderEventsDetailed(
          [...combined.values()],
          [],
          (node) => {
            if (node.role !== 'page') {
              return declaredAuthIds(node.pdu, rulebook);
            }
            const c = classified.get(node.eventId);
            return [
              ...(node.pdu.prev_events ?? []),
              ...declaredAuthIds(node.pdu, rulebook),
              ...(c?.kind === 'imported' ? [...c.boundary.values()] : []),
            ];
          },
        );
        const seeds = new Set<string>();
        for (const node of allOrdered) {
          seeds.add(node.eventId);
          for (const auth of declaredAuthIds(node.pdu, rulebook)) {
            seeds.add(auth);
          }
        }
        for (const classification of classified.values()) {
          if (classification.kind === 'imported') {
            for (const id of classification.boundary.values()) seeds.add(id);
          }
        }
        const localRejected = new Set<string>(combined.keys());
        const localAccepted = new Set<string>();
        const store: EventStore = await loadRulebookStore(
          tx,
          [...seeds],
          allOrdered.map((node) => node.pdu),
          localRejected,
          localAccepted,
        );

        // The page, in combined dependency order: each event's own auth-chain
        // and state-before checks, explicit before/after refs, first-owner
        // positions. Rejected events get pass-through refs and no position;
        // already-grounded events are the overlap (first writer wins — never
        // relocated). Any still auth-blocked placement rolls back the entire
        // transaction atomically so prepended positions never invert order.
        type Stored = {
          id: string;
          pdu: Pdu;
          standing: 'accepted' | 'rejected';
          reason: 'auth' | 'state' | null;
          rule: string | null;
          grounding: 'grounded' | 'evidence';
          origin: string | null;
        };
        const stored: Stored[] = [];
        const overlapped: string[] = [];
        for (const node of allOrdered) {
          if (!spend(budget, 0)) throw new HistoryExhausted();
          const { eventId: id, pdu } = node;
          if (node.role === 'held-evidence') {
            if (cyclic.has(id)) {
              localRejected.add(id);
              localAccepted.delete(id);
              continue;
            }
            const res = await resolveEvidenceInTx(tx, id, rulebook, createId, {
              store,
            });
            if (res.kind === 'resolved') {
              if (res.standing === 'accepted') {
                localRejected.delete(id);
                localAccepted.add(id);
              } else {
                localRejected.add(id);
                localAccepted.delete(id);
              }
            } else {
              const state = await authInputState(tx, id);
              if (state.ready && state.standing !== 'rejected') {
                localRejected.delete(id);
                localAccepted.add(id);
              } else {
                localRejected.add(id);
                localAccepted.delete(id);
              }
            }
            continue;
          }
          if (node.role === 'evidence') {
            const existingStatus = await tx.events.getStatus(id);
            if (cyclic.has(id)) {
              localRejected.add(id);
              localAccepted.delete(id);
              if (existingStatus === null) {
                await writeEvidenceInTx(tx, {
                  eventId: id,
                  pdu,
                  origin: args.via,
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
              origin: args.via,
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
            continue;
          }

          const existing = await tx.events.get(id);
          const refs = existing === null
            ? null
            : await tx.state.eventStateAfter(id);
          if (existing !== null && refs !== null) {
            // the overlap: first writer wins, never relocated — and it
            // CLOSES this segment's gap: what lies behind the held event
            // belongs to the segment it lives in (the walk's frontier
            // there), not to this history segment
            const st = await tx.events.getStatus(id);
            if (st !== null && st.standing !== 'rejected') {
              localRejected.delete(id);
              localAccepted.add(id);
            } else {
              localRejected.add(id);
              localAccepted.delete(id);
            }
            overlapped.push(id);
            continue;
          }
          const existingStatus = existing === null
            ? null
            : await tx.events.getStatus(id);
          const absent = await ungroundedPrevs(tx, pdu.prev_events ?? []);
          const classification = classified.get(id)!;
          const boundaryStatus =
            absent.length > 0 && classification.kind === 'imported'
              ? await classifyBoundary(
                tx,
                classification.boundary,
                store,
                createId,
              )
              : null;
          if (boundaryStatus === 'unresolved') {
            throw new HistoryAuthUnresolved();
          }
          const invalidBoundary = boundaryStatus === 'unauthorized';
          const hasPlacementProvenance = absent.length === 0 ||
            (classification.kind === 'imported' && !invalidBoundary);

          // Single locked room decision for previously held evidence: resolve
          // outstanding evidence work in dependency order using retained bytes;
          // only a positive decision plus eligible independent provenance may
          // proceed to placement checks. Keep history projection format.
          if (existingStatus?.grounding === 'evidence') {
            const decision = await decideHeldEvidencePlacementInTx(
              tx,
              id,
              rulebook,
              createId,
              {
                store,
                cyclic: cyclic.has(id),
                eligible: hasPlacementProvenance,
                recordTargetChange: false,
                onResolved: (resolvedId, resolvedStanding) => {
                  if (resolvedStanding === 'accepted') {
                    localRejected.delete(resolvedId);
                    localAccepted.add(resolvedId);
                  } else {
                    localRejected.add(resolvedId);
                    localAccepted.delete(resolvedId);
                  }
                },
              },
            );
            if (decision.kind === 'undecided') {
              localRejected.add(id);
              localAccepted.delete(id);
              if (hasPlacementProvenance) {
                throw new HistoryAuthUnresolved();
              }
              continue;
            }
            if (decision.kind === 'decided_negative') {
              // Decided negative stays evidence: no state, no position, no
              // live delivery or fabricated success. Record history projection
              // only if this pass itself transitioned it from undecided.
              localRejected.add(id);
              localAccepted.delete(id);
              if (decision.resolvedTarget !== null) {
                stored.push({
                  id,
                  pdu,
                  standing: 'rejected',
                  reason: decision.resolvedTarget.reason,
                  rule: decision.resolvedTarget.rule,
                  grounding: 'evidence',
                  origin: decision.status.origin,
                });
              }
              continue;
            }
            if (decision.kind === 'ineligible') {
              localRejected.delete(id);
              localAccepted.add(id);
              if (decision.resolvedTarget !== null) {
                stored.push({
                  id,
                  pdu,
                  standing: 'accepted',
                  reason: decision.resolvedTarget.reason,
                  rule: decision.resolvedTarget.rule,
                  grounding: 'evidence',
                  origin: decision.status.origin,
                });
              }
              continue;
            }
          }

          if (!hasPlacementProvenance) {
            // Do not turn an already-pending live event into historical
            // rejected evidence.
            if (existingStatus?.grounding === 'pending') {
              localRejected.add(id);
              localAccepted.delete(id);
              continue;
            }
            // The boundary fetch failed for it (or for a page parent):
            // share the evidence write owner while keeping history's projection
            // format ('history' change log entry).
            localRejected.delete(id);
            const res = await writeEvidenceInTx(tx, {
              eventId: id,
              pdu,
              origin: args.via,
              rulebook,
              createId,
              corrupted: invalidBoundary,
              store,
              recordChange: false,
            });
            if (!res.unresolved && res.standing === 'accepted') {
              localRejected.delete(id);
              localAccepted.add(id);
            } else {
              localRejected.add(id);
              localAccepted.delete(id);
            }
            if (res.written) {
              stored.push({
                id,
                pdu,
                standing: res.standing === 'accepted' ? 'accepted' : 'rejected',
                reason: res.reason,
                rule: res.rule,
                grounding: 'evidence',
                origin: args.via,
              });
            }
            continue;
          }

          // Atomic placement gate: if any declared auth dependency is still
          // unresolved (or cyclic), roll back the entire placement transaction
          // so no partial prefix is prepended out of order.
          const missingAuth = await unresolvedAuthDeps(
            tx,
            pdu,
            id,
            rulebook,
            createId,
          );
          if (missingAuth.length > 0 || cyclic.has(id)) {
            throw new HistoryAuthUnresolved();
          }

          // before(E): resolved from the prevs — or the imported boundary
          // when some prev is genuinely absent (R5, G1)
          let before: StateMap;
          let beforeGroup: number;
          let provenance: 'dag' | 'imported';
          if (absent.length === 0) {
            const prevs = await resolvePrevs(tx, pdu.prev_events ?? []);
            before = await stateBefore(tx, prevs.afterGroups, rulebook, store);
            beforeGroup = prevs.afterGroups.length === 1
              ? prevs.afterGroups[0]
              : await tx.materialize.newGroup(null, mapEntries(before));
            provenance = 'dag';
          } else {
            before = (classification as { boundary: StateMap }).boundary;
            beforeGroup = await tx.materialize.newGroup(
              null,
              mapEntries(before),
            );
            provenance = 'imported';
          }

          localRejected.delete(id);
          let standing: 'accepted' | 'rejected' = 'accepted';
          let reason: 'auth' | 'state' | null = null;
          let rule: string | null = null;
          const chain = checkDeclaredAuth(pdu, rulebook, store, createId);
          if (!chain.ok) {
            standing = 'rejected';
            reason = 'auth';
            rule = chain.rule;
          } else {
            const state = rulebook.checkAuthAgainstState(
              pdu,
              before,
              store,
            );
            if (!state.ok) {
              standing = 'rejected';
              reason = 'state';
              rule = state.rule;
            }
          }
          if (standing === 'accepted') {
            localRejected.delete(id);
            localAccepted.add(id);
          } else {
            localRejected.add(id);
            localAccepted.delete(id);
          }

          let afterGroup = beforeGroup;
          if (standing === 'accepted' && pdu.state_key !== undefined) {
            afterGroup = await tx.materialize.newGroup(beforeGroup, [{
              type: String(pdu.type),
              state_key: String(pdu.state_key),
              event: id,
            }]);
          }

          if (existing === null) {
            await tx.events.insert(id, pdu);
          }
          const status = await tx.events.getStatus(id);
          if (
            status !== null &&
            (status.grounding === 'pending' || status.grounding === 'evidence')
          ) {
            // a pending or evidence event promoted by the page: its dependency
            // waits are spent (never remove redaction waits)
            await clearDependencyWaits(tx, id);
          }
          const firstOrigin = status !== null ? status.origin : args.via;
          const firstReceivedTs = status !== null
            ? status.received_ts
            : Date.now();
          await tx.materialize.setEventState(
            id,
            beforeGroup,
            afterGroup,
            provenance,
          );
          await tx.events.setStatus(id, {
            standing,
            grounding: 'grounded',
            origin: firstOrigin,
            received_ts: firstReceivedTs,
          });
          stored.push({
            id,
            pdu,
            standing,
            reason,
            rule,
            grounding: 'grounded',
            origin: firstOrigin,
          });
        }

        // First-owner positions (R8): accepted events only, oldest first,
        // prepended below every existing offset — old cursors never
        // renumber. An event that is also an auth/prev of live events was
        // held as evidence and is promoted HERE (one position, first owner).
        const positioned = stored
          .filter((entry) =>
            entry.grounding === 'grounded' && entry.standing === 'accepted'
          )
          .map((entry) => entry.id);
        if (history === null) {
          if (
            args.anchor === undefined && !args.isolated &&
            (stored.length > 0 || positioned.length > 0)
          ) {
            const id = await tx.segments.create({
              kind: 'history',
              prev: stay.id,
              opened_by: null,
            });
            history = (await tx.segments.get(id))!;
          } else if (positioned.length > 0) {
            const id = await tx.segments.create({
              kind: 'anchor',
              prev: stay.id,
              opened_by: positioned[0],
            });
            history = (await tx.segments.get(id))!;
          }
        }
        const offsets = history === null
          ? []
          : await tx.segments.prependPositions(history.id, positioned);
        const offsetOf = new Map(
          positioned.map((id, index) => [id, offsets[index]]),
        );
        for (const entry of stored) {
          if (!spend(budget, 0)) throw new HistoryExhausted();
          await tx.changes.append('history', entry.id, {
            standing: entry.standing,
            reason: entry.reason,
            rule: entry.rule,
            type: String(entry.pdu.type),
            state_key: entry.pdu.state_key ?? null,
            sender: String(entry.pdu.sender),
            depth: entry.pdu.depth,
            origin_server_ts: entry.pdu.origin_server_ts,
            segment: history?.id ?? null,
            offset: offsetOf.get(entry.id) ?? null,
            grounding: entry.grounding,
            origin: entry.origin,
          });
        }

        // The gap closes when every non-overlapped event of the processed page
        // actually grounded and every boundary event (no parents inside the
        // processed set) has all of its prevs grounded — the create is such an
        // event; an imported boundary or ungrounded held negative is not.
        const processedIds = new Set(ordered.map((item) => item.eventId));
        const overlappedIds = new Set(overlapped);
        let complete = true;
        for (const item of ordered) {
          if (overlappedIds.has(item.eventId)) continue;
          if (!await isGroundedParent(tx, item.eventId)) {
            complete = false;
            break;
          }
          const inPage = (item.pdu.prev_events ?? []).some((prev) =>
            processedIds.has(prev)
          );
          if (inPage) continue;
          if (
            (await ungroundedPrevs(tx, item.pdu.prev_events ?? [])).length > 0
          ) {
            complete = false;
            break;
          }
        }
        if (!spend(budget, 0)) throw new HistoryExhausted();
        if (history === null) {
          await recordReplicaHistory(tx, args.from, args.replicaPhase);
          return complete
            ? { outcome: 'complete' as const, segment: null, positioned }
            : empty;
        }
        if (complete) await tx.segments.close(history.id);
        if (!spend(budget, 0)) throw new HistoryExhausted();
        await recordReplicaHistory(tx, args.from, args.replicaPhase);
        return {
          outcome: complete
            ? 'complete'
            : positioned.length > 0
            ? 'filled'
            : 'open',
          segment: history.id,
          positioned,
        } satisfies BackfillResult;
      })
    );
  } catch (error) {
    if (error instanceof HistoryExhausted) return empty;
    if (error instanceof HistoryAuthUnresolved) {
      supplied?.onAuthBlocked?.();
      // Independently verified, non-page evidence can still be staged through
      // the shared owner even when page placement rolled back.
      if (!supplied && evidencePack.size > 0 && spend(budget, 0)) {
        const pageSet = new Set(ordered.map((item) => item.eventId));
        const nonPage = new Map<string, Pdu>();
        for (const [id, pdu] of evidencePack) {
          if (!pageSet.has(id)) nonPage.set(id, pdu);
        }
        if (nonPage.size > 0) {
          await withRoomLock(room.id, () =>
            room.tx(async (tx) => {
              if (!await aclAllows(tx, args.via)) return;
              const stay = args.stay === undefined
                ? (await tx.segments.openStay()) ??
                  await tx.segments.latestStay()
                : await tx.segments.get(args.stay);
              if (stay === null || stay.kind !== 'stay') return;
              const lockedVersion = await roomVersionOf(tx, stay.id);
              const rulebook = getRulebook(lockedVersion);
              const createId = await roomCreateId(tx, stay.id);
              const { ordered: stagedOrder, cyclic } = orderEventsDetailed(
                [...nonPage].map(([eventId, pdu]) => ({ eventId, pdu })),
                [],
                (entry) => declaredAuthIds(entry.pdu, rulebook),
              );
              const blocked = new Set<string>(pageSet);
              const readyItems: { eventId: string; pdu: Pdu }[] = [];
              for (const entry of stagedOrder) {
                if (
                  cyclic.has(entry.eventId) ||
                  declaredAuthIds(entry.pdu, rulebook).some((dep) =>
                    blocked.has(dep)
                  )
                ) {
                  blocked.add(entry.eventId);
                  continue;
                }
                readyItems.push(entry);
              }
              if (readyItems.length === 0) return;
              const localRejected = new Set(
                readyItems.map((entry) => entry.eventId),
              );
              const localAccepted = new Set<string>();
              const store = await loadRulebookStore(
                tx,
                readyItems.flatMap((entry) => [
                  entry.eventId,
                  ...declaredAuthIds(entry.pdu, rulebook),
                ]),
                readyItems.map((entry) => entry.pdu),
                localRejected,
                localAccepted,
              );
              for (const { eventId, pdu } of readyItems) {
                if (await tx.events.getStatus(eventId) !== null) {
                  await resolveEvidenceInTx(tx, eventId, rulebook, createId, {
                    store,
                  });
                  const st = await authInputState(tx, eventId);
                  if (st.ready && st.standing !== 'rejected') {
                    localRejected.delete(eventId);
                    localAccepted.add(eventId);
                  } else {
                    localRejected.add(eventId);
                    localAccepted.delete(eventId);
                  }
                  continue;
                }
                localRejected.delete(eventId);
                const res = await writeEvidenceInTx(tx, {
                  eventId,
                  pdu,
                  origin: args.via,
                  rulebook,
                  createId,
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
            }));
          await afterRoomCommit(room, deps.self);
        }
      }
      return empty;
    }
    throw error;
  }
  // The retained live event's exact-cut projection owns publication of its
  // recovered history as well. Do not run the live wait driver in between.
  if (!supplied) await afterRoomCommit(room, deps.self);
  return written;
}
