// Rebuild a semantic room manifest with the existing admission, ingest and
// history owners. Source row IDs and source verdicts never become local truth.
import { canonicalJson } from '#engine/canonical.ts';
import { domainOf } from '#engine/ids.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { Pdu } from '#engine/pdu.ts';
import type { Store } from '#engine/store/index.ts';
import { getRulebook } from '#engine/rulebook/index.ts';
import { assertAcl } from './acl.ts';
import {
  authInputState,
  isGroundedParent,
  roomCreateId,
  roomVersionOf,
  ungroundedPrevs,
  unresolvedAuthDeps,
} from './build.ts';
import { decideHeldEvidencePlacementInTx } from './evidence.ts';
import type { CompletionCut } from './completion.ts';
import type { EventRead, Fetcher, KeyResolver } from './deps.ts';
import { backfill, recoverSuppliedHistory } from './history.ts';
import { completeCapturedRoomCut } from './hooks.ts';
import {
  afterRoomCommit,
  eventDeliveryDestinations,
  ingestInTx,
} from './ingest.ts';
import { openRoom, type RoomAdmissionOptions, type RoomTx } from './index.ts';
import type {
  LocalPduDelivery,
  RetainedPduDelivery,
} from '#engine/server/restore-pdu-coverage.ts';
import { withRoomLock } from './lock.ts';
import { importReplicaBoundary, importReplicaGenesis } from './replica.ts';
import {
  readRoomReplicaApplication,
  recordReplicaPhase,
  type ReplicaPhase,
  replicaPhaseDone,
  type RoomReplicaAttempt,
  type RoomReplicaTerminal,
  SettledRoomReplica,
  withRoomReplicaCommit,
} from './replica-applications.ts';
import type { ReplicaRoom } from './replica-export.ts';
import {
  assertAuthorizedSnapshotBoundary,
  stageSnapshotEvidence,
} from './snapshot-install.ts';
import { verifySnapshot } from './snapshot.ts';
import { prepareReceiptPack, type Verified, verify } from './verify.ts';
import {
  prepareEventSignatures,
  type SignatureEvidence,
} from './signatures.ts';

function unavailable(message: string): never {
  throw new MatrixError(503, 'M_UNAVAILABLE', message);
}

// The closed pack is not an authoritative peer: a miss cannot prove absence.
// The import owner has already recomputed and verified each map key.
function replicaEventResult(
  pack: ReadonlyMap<string, Pdu>,
  roomId: string,
  id: string,
  room: string,
  signal?: AbortSignal,
): EventRead {
  signal?.throwIfAborted();
  if (room !== roomId) return { kind: 'unavailable' };
  const pdu = pack.get(id);
  if (!pdu) return { kind: 'unavailable' };
  if (
    pdu.event_id !== id ||
    (pdu.room_id !== undefined && pdu.room_id !== roomId)
  ) return { kind: 'invalid' };
  return { kind: 'found', pdu };
}

export function replicaEventReads(
  pack: ReadonlyMap<string, Pdu>,
  roomId: string,
): Pick<Fetcher, 'eventResult' | 'event'> {
  const eventResult: Fetcher['eventResult'] = (id, _via, room, signal) =>
    Promise.resolve().then(() =>
      replicaEventResult(pack, roomId, id, room, signal)
    );
  return {
    eventResult,
    event: async (id, via, room, signal) => {
      const result = await eventResult(id, via, room, signal);
      return result.kind === 'found' ? result.pdu : null;
    },
  };
}

export type QuarantinedRoomOpening = {
  disposition: 'quarantined';
  evidence: readonly { eventId: string; reason: string }[];
};

export function quarantinedRoomOpening(
  eventIds: Iterable<string>,
  omitted: ReadonlyMap<string, string>,
): QuarantinedRoomOpening {
  const evidence: QuarantinedRoomOpening['evidence'][number][] = [];
  for (const eventId of [...eventIds].sort()) {
    const reason = omitted.get(eventId);
    if (reason) evidence.push({ eventId, reason });
  }
  return { disposition: 'quarantined', evidence };
}

type RoomReplicaInput = {
  self: string;
  keys: KeyResolver;
  signal?: AbortSignal;
  signatureUnion?: boolean;
  home?: boolean;
  attempt?: RoomReplicaAttempt;
  /** Filter terminal dispositions before genesis, snapshot evidence and history. */
  quarantine?(events: readonly Pdu[]): Promise<
    RoomAdmissionOptions & { omitted: ReadonlyMap<string, string> }
  >;
} & RoomAdmissionOptions;

export class RetainedRoomDropped extends Error {
  constructor() {
    super('room-dropped');
  }
}

export type RetainedRoomInput = {
  roomId: string;
  roomVersion: string;
  createId: string;
  events: readonly Pdu[];
  evidence: readonly Pdu[];
  retiredKey: string;
  retiredAt: number;
  // Only signed candidates admitted by a confirmed manifest use these keys.
  // Supplied ancestry always uses the ordinary retained resolver.
  sealedCandidateKeys?: KeyResolver;
  delivery?: RetainedPduDelivery & {
    destinations(event: string): Promise<string[]>;
  };
  localDelivery?: LocalPduDelivery;
  authorize(senders: readonly string[]): Promise<boolean>;
};

export function importReplicaRoom(
  store: Store,
  retained: RetainedRoomInput,
  input: RoomReplicaInput,
): Promise<RoomReplicaTerminal | undefined>;
export function importReplicaRoom(
  store: Store,
  manifest: ReplicaRoom,
  input: RoomReplicaInput & { attempt?: undefined; quarantine?: undefined },
): Promise<CompletionCut | undefined>;
export function importReplicaRoom(
  store: Store,
  manifest: ReplicaRoom,
  input: RoomReplicaInput,
): Promise<
  CompletionCut | RoomReplicaTerminal | QuarantinedRoomOpening | undefined
>;
export async function importReplicaRoom(
  store: Store,
  manifest: ReplicaRoom | RetainedRoomInput,
  input: RoomReplicaInput,
): Promise<
  CompletionCut | RoomReplicaTerminal | QuarantinedRoomOpening | undefined
> {
  try {
    if ('retiredKey' in manifest) {
      await importRetainedRoom(store, manifest, input);
      return;
    }
    return await importRoomManifest(store, manifest, input);
  } catch (error) {
    if (error instanceof SettledRoomReplica) return error.terminal;
    // Preparation and post-commit projection run unlocked and can encounter
    // a retired handle. Only an exact terminal journal result supersedes that.
    const reader = input.attempt?.readTerminal;
    const terminal = reader && await withRoomLock(manifest.roomId, reader);
    if (terminal) return terminal;
    throw error;
  }
}

async function importRetainedRoom(
  store: Store,
  retained: RetainedRoomInput,
  input: RoomReplicaInput,
): Promise<void> {
  const { roomId, roomVersion, createId } = retained;
  const attempt = input.attempt;
  if (!attempt) throw new Error('E_RETAINED_ROOM_ATTEMPT_MISSING');
  const { enforceKeyValidity } = getRulebook(roomVersion).spec;
  const entries = await prepareReceiptPack(
    retained.events,
    async function prepareRetainedEvent(raw) {
      const rawId = raw.event_id;
      if (
        !retained.sealedCandidateKeys && enforceKeyValidity &&
        raw.origin_server_ts > retained.retiredAt
      ) {
        throw new MatrixError(
          403,
          'M_FORBIDDEN',
          'retained event exceeds original key validity',
        );
      }
      const prepared = await prepareEventSignatures(
        raw,
        roomVersion,
        retained.sealedCandidateKeys ?? input.keys,
        { roomId },
      );
      if (
        rawId !== prepared.eventId ||
        domainOf(prepared.pdu.sender) !== input.self ||
        !prepared.evidence.signatures[input.self]?.[retained.retiredKey]
      ) {
        throw new MatrixError(
          403,
          'M_FORBIDDEN',
          'retained event lacks its original author',
        );
      }
      return prepared;
    },
  );
  const [create, join] = entries;
  if (entries.length === 1 && create.pdu.type !== 'm.room.create') {
    return await importRetainedEvent(store, retained, input, attempt, create);
  }
  if (
    entries.length !== 2 || create.eventId !== createId ||
    create.pdu.type !== 'm.room.create' || create.pdu.sender !== join.pdu.sender
  ) {
    throw new MatrixError(
      400,
      'M_BAD_JSON',
      'retained genesis does not match the original opening',
    );
  }
  const deliveries = await Promise.all(
    entries.map(({ eventId }) =>
      prepareRetainedDelivery(retained.delivery, eventId)
    ),
  );
  await importReplicaGenesis(store, {
    ...input,
    roomId,
    roomVersion,
    create: create.pdu,
    join: join.pdu,
    retained: {
      attempt,
      async authorize() {
        if (await retained.authorize([create.pdu.sender])) {
          throw new RetainedRoomDropped();
        }
      },
      async finish(tx, known) {
        if (known) {
          for (const event of entries) {
            await tx.events.mergeSignatures(event.evidence);
          }
        }
        for (const [index, event] of entries.entries()) {
          await appendRetainedDelivery(tx, event.eventId, deliveries[index]);
        }
        await tx.replicaApplications.finish(attempt, {
          disposition: known ? 'known' : 'applied',
          receipt: {
            roomId,
            createId,
            events: entries.map(({ eventId }) => eventId),
          },
        });
      },
    },
  });
}

async function prepareRetainedDelivery(
  delivery: RetainedRoomInput['delivery'],
  event: string,
) {
  if (!delivery) return;
  const { destinations: readDestinations, ...retained } = delivery;
  const destinations = await readDestinations(event);
  if (destinations.length) return { destinations, retained };
}

async function appendRetainedDelivery(
  tx: RoomTx,
  event: string,
  delivery: Awaited<ReturnType<typeof prepareRetainedDelivery>>,
) {
  if (delivery) await tx.changes.append('delivery', event, delivery);
}

async function importRetainedEvent(
  store: Store,
  retained: RetainedRoomInput,
  input: RoomReplicaInput,
  attempt: RoomReplicaAttempt,
  event: Awaited<ReturnType<typeof prepareEventSignatures>>,
): Promise<void> {
  const { roomId, createId, roomVersion } = retained;
  const { eventId, pdu, evidence, oversized } = event;
  const delivery = await prepareRetainedDelivery(retained.delivery, eventId);
  async function appendAcceptedDelivery(tx: RoomTx) {
    if (!retained.localDelivery) {
      return await appendRetainedDelivery(tx, eventId, delivery);
    }
    const before = await tx.state.eventStateBefore(eventId);
    if (!before) unavailable('retained local delivery awaits before-state');
    const destinations = await eventDeliveryDestinations(
      tx,
      await tx.state.groupMap(before.group),
      pdu,
      eventId,
      input.self,
    );
    if (destinations.length) {
      await tx.changes.append('delivery', eventId, {
        destinations,
        retained: retained.localDelivery,
      });
    }
  }
  function authorizeRetainedSender() {
    return retained.authorize([pdu.sender]);
  }
  async function requireRetainedStay(tx: RoomTx, dropped: boolean) {
    if (!dropped) return;
    const live = await tx.segments.openStay();
    if (!live || !await tx.stayProof.proves(live.id, pdu)) {
      throw new RetainedRoomDropped();
    }
  }
  async function commitRetainedEvent() {
    const dropped = await authorizeRetainedSender();
    let room;
    try {
      room = await openRoom(store, roomId, { admit: input.admit });
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      if (dropped) throw new RetainedRoomDropped();
      unavailable('retained room awaits its native opening');
    }
    return await room.tx(async function reconcileRetainedEvent(tx) {
      if (await tx.replicaApplications.receipt(attempt)) return;
      await requireRetainedStay(tx, dropped);
      const latest = await tx.segments.latestStay();
      if (!latest) unavailable('retained room awaits its native opening');
      if (
        await roomCreateId(tx, latest.id) !== createId ||
        await roomVersionOf(tx, latest.id) !== roomVersion
      ) {
        throw new MatrixError(
          400,
          'M_BAD_STATE',
          'retained event belongs to a different room opening',
        );
      }
      // The ordinary signature owner compares the original material, including
      // its durable hash-redaction evidence, before using any held disposition.
      await tx.events.mergeSignatures(evidence);
      const status = await tx.events.getStatus(eventId);
      const receipt = { roomId, createId, events: [eventId] };
      if (status !== null && await isGroundedParent(tx, eventId)) {
        if (status.standing === 'accepted') {
          await appendAcceptedDelivery(tx);
        }
        await tx.replicaApplications.finish(
          attempt,
          status.standing === 'accepted' ? { disposition: 'known', receipt } : {
            disposition: 'terminal',
            receipt: { ...receipt, reason: status.standing },
          },
        );
        return;
      }
      if (!await tx.segments.openStay()) {
        unavailable('retained room has no live stay');
      }
      await assertAcl(tx, input.self);
      const rulebook = getRulebook(roomVersion);
      const decision = await decideHeldEvidencePlacementInTx(
        tx,
        eventId,
        rulebook,
        createId,
      );
      if (decision.kind === 'decided_negative') {
        await tx.replicaApplications.finish(attempt, {
          disposition: 'terminal',
          receipt: { ...receipt, reason: 'rejected' },
        });
        return;
      }
      if (decision.kind === 'undecided') {
        return { room, stay: latest.id };
      }
      const existingRow = await tx.events.get(eventId);
      const effectivePdu = existingRow === null
        ? pdu
        : JSON.parse(existingRow.pdu) as Pdu;
      if (
        await missingRetainedHistory(
          tx,
          effectivePdu,
          eventId,
          rulebook,
          createId,
        )
      ) {
        return { room, stay: latest.id };
      }
      const promoteEvidence = decision.kind === 'allow_promotion';
      const result = await ingestInTx(tx, roomId, effectivePdu, {
        remote: {
          origin: input.self,
          self: input.self,
          oversized,
          ungroundedMs: 0,
          promoteEvidence,
        },
      });
      if (result.grounding !== 'grounded') {
        // Pending placeholders, unresolved evidence or ungrounded attempts must
        // stay retryable without an application receipt, delivery or projection.
        if (
          result.grounding === 'pending' || result.unresolved !== undefined
        ) {
          unavailable('retained room event awaits native grounding');
        }
        const finalState = await authInputState(tx, eventId);
        if (!finalState.ready || finalState.standing !== 'rejected') {
          unavailable('retained room event awaits native grounding');
        }
      }
      if (result.grounding === 'grounded' && result.standing === 'accepted') {
        await appendAcceptedDelivery(tx);
      }
      await tx.replicaApplications.finish(
        attempt,
        result.grounding === 'grounded' && result.standing === 'accepted'
          ? { disposition: result.receipt ? 'known' : 'applied', receipt }
          : {
            disposition: 'terminal',
            receipt: { ...receipt, reason: result.reason ?? result.standing },
          },
      );
    });
  }
  const missing = await withRoomReplicaCommit(
    roomId,
    attempt,
    commitRetainedEvent,
  );
  if (!missing) return;
  // Prepare the closure unlocked; history admission takes the same room lock
  // with the same native generation and carrier as the original live input.
  if (
    await recoverSuppliedHistory(missing.room, {
      opening: createId,
      version: roomVersion,
      stay: missing.stay,
      attempt,
      async authorize() {
        const dropped = await authorizeRetainedSender();
        if (dropped) {
          await missing.room.tx(function recheckRetainedStay(tx) {
            return requireRetainedStay(tx, dropped);
          });
        }
      },
      event: pdu,
      evidence: retained.evidence,
      self: input.self,
      keys: input.keys,
    }) && !await withRoomReplicaCommit(roomId, attempt, commitRetainedEvent)
  ) return;
  unavailable('retained room event awaits verified missing history');
}

async function missingRetainedHistory(
  tx: RoomTx,
  pdu: Pdu,
  eventId: string,
  rulebook: ReturnType<typeof getRulebook>,
  createId: string | null,
): Promise<boolean> {
  if ((await ungroundedPrevs(tx, pdu.prev_events ?? [])).length > 0) {
    return true;
  }
  return (await unresolvedAuthDeps(tx, pdu, eventId, rulebook, createId))
    .length > 0;
}

async function importRoomManifest(
  store: Store,
  manifest: ReplicaRoom,
  input: RoomReplicaInput,
): Promise<CompletionCut | QuarantinedRoomOpening | undefined> {
  if (manifest.version !== 1) {
    throw new MatrixError(400, 'M_BAD_JSON', 'replica manifest version');
  }
  if (
    input.attempt &&
    (await readRoomReplicaApplication(store, manifest.roomId, input.attempt))
      .receipt
  ) return;
  const roomHandle = () => openRoom(store, manifest.roomId, input);
  function phase(name: string): ReplicaPhase | undefined {
    return input.attempt ? { attempt: input.attempt, name } : undefined;
  }
  function commit(operation: () => Promise<void>) {
    return withRoomReplicaCommit(manifest.roomId, input.attempt, operation);
  }
  // Only ordinary suffixes require a previously installed room. Quarantine
  // can advance the source cut without one; let ensure install the first
  // eligible opening and record its phase in the same transaction.
  if (manifest.after > 0 && !input.quarantine) await roomHandle();
  const residents = new Map(Object.entries(manifest.residents));
  const pack = new Map<string, Pdu>();
  const signatures = new Map<string, SignatureEvidence>();
  const receipts = await prepareReceiptPack(manifest.events, async (raw) => {
    input.signal?.throwIfAborted();
    const options = {
      roomId: manifest.roomId,
      signal: input.signal,
      exemptPrevAuthLimits: true,
      localSnapshotFallback: residents.has(String(raw.event_id))
        ? { self: input.self, resident: residents.get(String(raw.event_id))! }
        : undefined,
    };
    let verified: Verified;
    let evidence: SignatureEvidence | undefined;
    if (input.signatureUnion) {
      const prepared = await prepareEventSignatures(
        raw,
        manifest.roomVersion,
        input.keys,
        options,
      );
      evidence = prepared.evidence;
      verified = prepared;
    } else {
      verified = await verify(raw, manifest.roomVersion, input.keys, options);
    }
    return { raw, verified, evidence };
  });
  for (const { raw, verified, evidence } of receipts) {
    if (raw.event_id !== verified.eventId || pack.has(verified.eventId)) {
      throw new MatrixError(
        400,
        'M_BAD_JSON',
        'replica event identity collision',
      );
    }
    if (evidence) signatures.set(verified.eventId, evidence);
    pack.set(verified.eventId, verified.pdu);
  }
  if (input.quarantine) {
    const { omitted, ...admission } = await input.quarantine(
      receipts.map(({ raw }) => raw),
    );
    input = { ...input, ...admission };
    if (omitted.size) {
      const available = (id: string) => !omitted.has(id);
      const stays = manifest.stays.filter(({ opening }) =>
        available(opening.createId) && available(opening.eventId)
      );
      if (manifest.stays.length && !stays.length) {
        return quarantinedRoomOpening(pack.keys(), omitted);
      }
      const kept = new Set(stays.map(({ opening }) => opening.eventId));
      manifest = {
        ...manifest,
        stays,
        steps: manifest.steps.filter((step) =>
          kept.has(step.stay) && available(step.eventId)
        ),
        boundaries: manifest.boundaries.filter(({ eventId }) =>
          available(eventId)
        ),
      };
      for (const id of omitted.keys()) {
        pack.delete(id);
        signatures.delete(id);
        residents.delete(id);
      }
    }
  }
  const event = (id: string): Pdu =>
    pack.get(id) ?? unavailable('replica event is unavailable');
  // Keep the compact wire descriptions, not a complete state/auth copy per
  // join. Validate all references and removals before any room effects, then
  // materialize only the boundary requested by a snapshot consumer.
  const boundaries = new Map<string, ReplicaRoom['boundaries'][number]>();
  const contains = (
    boundary: ReplicaRoom['boundaries'][number],
    field: 'state' | 'authChain',
    id: string,
  ): boolean => {
    for (;;) {
      if (boundary[field].includes(id)) return true;
      if (boundary.base === undefined) return false;
      const removed = field === 'state'
        ? boundary.removedState
        : boundary.removedAuth;
      if (removed?.includes(id)) return false;
      boundary = boundaries.get(boundary.base) ??
        unavailable('replica boundary base is unavailable');
    }
  };
  for (const boundary of manifest.boundaries) {
    if (boundaries.has(boundary.eventId)) {
      throw new MatrixError(400, 'M_BAD_JSON', 'duplicate replica boundary');
    }
    if (boundary.base === undefined) {
      boundaries.set(boundary.eventId, boundary);
      continue;
    }
    const base = boundaries.get(boundary.base);
    if (!base) unavailable('replica boundary base is unavailable');
    for (
      const [field, removed] of [
        ['state', boundary.removedState ?? []],
        ['authChain', boundary.removedAuth ?? []],
      ] as const
    ) {
      const seen = new Set<string>();
      for (const id of removed) {
        if (seen.has(id) || !contains(base, field, id)) {
          throw new MatrixError(
            400,
            'M_BAD_JSON',
            'replica removes unknown boundary event',
          );
        }
        seen.add(id);
      }
    }
    boundaries.set(boundary.eventId, boundary);
  }
  const expandedBoundary = (id: string) => {
    let boundary = boundaries.get(id);
    if (!boundary) return undefined;
    // Preserve complete-list ordering/duplicates for the existing snapshot
    // verifier. Only a delta has set semantics in the original wire contract.
    if (boundary.base === undefined) return boundary;
    const chain = [boundary];
    while (boundary.base !== undefined) {
      boundary = boundaries.get(boundary.base) ??
        unavailable('replica boundary base is unavailable');
      chain.push(boundary);
    }
    const state = new Set<string>(), auth = new Set<string>();
    for (let i = chain.length - 1; i >= 0; i--) {
      const part = chain[i];
      if (part.base !== undefined) {
        for (const event of part.removedState ?? []) state.delete(event);
        for (const event of part.removedAuth ?? []) auth.delete(event);
      }
      for (const event of part.state) state.add(event);
      for (const event of part.authChain) auth.add(event);
    }
    return {
      ...chain[0],
      state: [...state].sort(),
      authChain: [...auth].sort(),
    };
  };
  const snapshot = (id: string) => {
    const boundary = expandedBoundary(id);
    if (!boundary) unavailable('replica before-state is unavailable');
    return {
      resident: boundary.resident,
      residents,
      state: boundary.state.map(event),
      authChain: boundary.authChain.map(event),
    };
  };
  const unsupported = () =>
    Promise.reject(new Error('replica is not a network fetcher'));
  let page: Pdu[] = [];
  const fetcher: Fetcher = {
    ...replicaEventReads(pack, manifest.roomId),
    timestampToEvent: (_room, _ts, _dir, _via, signal) => {
      signal?.throwIfAborted();
      return Promise.resolve(null);
    },
    missingEvents: (_room, _earliest, _latest, _limit, _via, signal) => {
      signal?.throwIfAborted();
      return Promise.resolve([]);
    },
    stateIds: (room, id, _via, signal) => {
      signal?.throwIfAborted();
      if (room !== manifest.roomId) return Promise.resolve(null);
      const boundary = expandedBoundary(id);
      return Promise.resolve(
        boundary
          ? { pduIds: boundary.state, authChainIds: boundary.authChain }
          : null,
      );
    },
    state: (room, id, _via, signal) => {
      signal?.throwIfAborted();
      return Promise.resolve(
        room === manifest.roomId && boundaries.has(id) ? snapshot(id) : null,
      );
    },
    eventAuth: (room, id, _via, signal) => {
      signal?.throwIfAborted();
      if (room !== manifest.roomId || !pack.has(id)) {
        return Promise.resolve(null);
      }
      const ids = [...(event(id).auth_events ?? [])];
      const closure = new Set<string>();
      for (let i = 0; i < ids.length; i++) {
        if (closure.has(ids[i])) continue;
        closure.add(ids[i]);
        ids.push(...(event(ids[i]).auth_events ?? []));
      }
      return Promise.resolve([...closure].map(event));
    },
    backfill: (room, _from, _limit, _via, signal) => {
      signal?.throwIfAborted();
      return Promise.resolve(room === manifest.roomId ? page : []);
    },
    makeJoin: unsupported,
    sendJoin: unsupported,
  };
  const stays = new Map(
    manifest.stays.map((stay) => [stay.opening.eventId, stay]),
  );
  const first = manifest.stays[0];
  if (!first) unavailable('replica has no participation');
  const verifyPack = () =>
    verifySnapshot({
      ...input,
      roomId: manifest.roomId,
      roomVersion: manifest.roomVersion,
      resident: input.self,
      residents,
      state: [event(first.opening.createId)],
      authChain: [...pack.values()],
    });
  // Verification using a declared version is not proof that it is the room's
  // version. Authenticate the signed create before any v2 evidence can commit.
  const packEvidence = input.signatureUnion ? await verifyPack() : undefined;
  const initialized = new Set<string>();
  // Known auth/genesis events and signature-only packs need the same immutable
  // material comparison as live steps. Validate them before bootstrap writes.
  if (packEvidence && (await store.rooms()).includes(manifest.roomId)) {
    const room = await roomHandle();
    const merge = phase('signatures');
    await commit(() =>
      room.tx(async (tx) => {
        if (await replicaPhaseDone(tx, merge)) return;
        const stay = await tx.segments.latestStay();
        if (stay && await roomCreateId(tx, stay.id) !== packEvidence.createId) {
          throw new MatrixError(
            400,
            'M_BAD_JSON',
            'replica replaces retained room create',
          );
        }
        await tx.events.list([...signatures.keys()]);
        for (const evidence of signatures.values()) {
          await tx.events.mergeSignatures(evidence, input.home);
        }
        await recordReplicaPhase(tx, merge);
      })
    );
  }
  const ensure = async (id: string) => {
    if (initialized.has(id)) return;
    const stay = stays.get(id);
    if (!stay) unavailable('replica stay is unavailable');
    const opening = stay.opening;
    if (opening.kind === 'genesis') {
      await importReplicaGenesis(store, {
        ...input,
        roomId: manifest.roomId,
        roomVersion: manifest.roomVersion,
        create: event(opening.createId),
        join: event(id),
        phase: phase('opening:' + id),
      });
    } else {
      await importReplicaBoundary(store, {
        ...input,
        roomId: manifest.roomId,
        roomVersion: manifest.roomVersion,
        join: event(id),
        reconcile: input.signatureUnion,
        phase: phase('opening:' + id),
        ...snapshot(id),
      });
    }
    initialized.add(id);
  };
  for (let i = 0; i < manifest.steps.length;) {
    const index = i;
    input.signal?.throwIfAborted();
    const step = manifest.steps[i];
    await ensure(step.stay);
    const room = await roomHandle();
    if (step.kind === 'history') {
      const chunk = [];
      do {
        chunk.push(manifest.steps[i++]);
      } while (
        i < manifest.steps.length && manifest.steps[i].kind === 'history' &&
        manifest.steps[i].stay === step.stay &&
        manifest.steps[i].anchor === step.anchor &&
        manifest.steps[i].origin === step.origin
      );
      page = chunk.map((entry) => event(entry.eventId));
      const stay = await room.tx(async (tx) => {
        const opening = stays.get(step.stay)!.opening;
        return (await tx.segments.list()).find((held) =>
          held.kind === 'stay' &&
          (opening.kind === 'genesis'
            ? held.opened_by === null
            : held.opened_by === step.stay)
        );
      });
      const history = phase('history:' + index);
      if (history && await room.tx((tx) => replicaPhaseDone(tx, history))) {
        continue;
      }
      if (!stay) unavailable('replica history has no participation');
      // Closed local bytes need no network request/work/time quota. Cancellation
      // belongs to the caller; normal history verification and auth still run.
      const signal = input.signal ?? new AbortController().signal;
      await backfill(room, {
        from: chunk.map((entry) => entry.eventId),
        limit: page.length,
        via: step.origin,
        stay: stay.id,
        isolated: step.anchor !== null,
        replicaPhase: history,
      }, {
        self: input.self,
        keys: input.keys,
        fetcher,
        signal,
        budget: {
          signal,
          requests: Infinity,
          work: Infinity,
          exhausted: false,
        },
      });
      for (const entry of chunk) {
        if (!(await room.tx((tx) => tx.state.eventStateAfter(entry.eventId)))) {
          unavailable('replica history did not ground');
        }
      }
      continue;
    }
    i++;
    const live = phase('live:' + index);
    if (live && await room.tx((tx) => replicaPhaseDone(tx, live))) continue;
    if (
      input.signatureUnion &&
      await room.tx((tx) => tx.segments.openStay()) === null &&
      (await room.tx((tx) => tx.events.getStatus(step.eventId)))?.grounding !==
        'grounded'
    ) {
      // A source stay may never have closed. Its next logical-local join is
      // still authentic participation for this receiver. Install that verified
      // boundary before suffix admission, without discarding our archived DAG.
      let candidate: ReplicaRoom['steps'][number] | undefined;
      for (const entry of manifest.steps) {
        const pdu = event(entry.eventId);
        if (
          entry.kind === 'live' && boundaries.has(entry.eventId) &&
          pdu.type === 'm.room.member' && pdu.state_key === pdu.sender &&
          domainOf(pdu.sender) === input.self &&
          pdu.content?.membership === 'join' &&
          (await room.tx((tx) => tx.events.getStatus(entry.eventId)))
              ?.grounding !== 'grounded'
        ) {
          candidate = entry;
          break;
        }
      }
      if (!candidate) unavailable('replica live participation is unavailable');
      await importReplicaBoundary(store, {
        ...input,
        roomId: manifest.roomId,
        roomVersion: manifest.roomVersion,
        join: event(candidate.eventId),
        reconcile: true,
        phase: phase('reconcile:' + index + ':' + candidate.eventId),
        ...snapshot(candidate.eventId),
      });
    }
    const pdu = event(step.eventId);
    const verified = await verify(pdu, manifest.roomVersion, input.keys, {
      roomId: manifest.roomId,
    });
    const boundary = boundaries.has(step.eventId)
      ? await verifySnapshot({
        ...input,
        roomId: manifest.roomId,
        roomVersion: manifest.roomVersion,
        ...snapshot(step.eventId),
      })
      : undefined;
    await commit(() =>
      room.tx(async (tx) => {
        if (await replicaPhaseDone(tx, live)) return;
        if (input.signatureUnion) {
          await tx.events.mergeSignatures(
            signatures.get(step.eventId)!,
            input.home,
          );
        } else {
          const existing = await tx.events.get(step.eventId);
          if (
            existing &&
            canonicalJson(JSON.parse(existing.pdu)) !==
              canonicalJson(verified.pdu)
          ) {
            throw new MatrixError(
              400,
              'M_BAD_JSON',
              'replica changes a retained event',
            );
          }
        }
        if (
          (await tx.events.getStatus(step.eventId))?.grounding === 'grounded'
        ) return await recordReplicaPhase(tx, live);
        const stay = await tx.segments.openStay();
        if (
          !stay || await roomVersionOf(tx, stay.id) !== manifest.roomVersion
        ) unavailable('replica live stay is unavailable');
        await assertAcl(tx, step.origin);
        if (boundary) {
          if (await roomCreateId(tx, stay.id) !== boundary.createId) {
            throw new MatrixError(
              400,
              'M_BAD_JSON',
              'replica replaces room create',
            );
          }
          await stageSnapshotEvidence(tx, boundary, step.eventId);
          await assertAuthorizedSnapshotBoundary(tx, boundary);
        }
        const result = await ingestInTx(tx, room.id, verified.pdu, {
          remote: {
            origin: step.origin,
            self: input.self,
            oversized: verified.oversized,
            ungroundedMs: 0,
            promoteEvidence: true,
            boundary: boundary?.snapshot,
          },
        });
        if (result.grounding !== 'grounded') {
          unavailable('replica live event did not ground');
        }
        await recordReplicaPhase(tx, live);
      })
    );
    await afterRoomCommit(room, input.self);
  }
  for (const [id, expected] of stays) {
    if (!initialized.has(id)) {
      await ensure(id);
    }
    const room = await roomHandle();
    const closed = await room.tx(async (tx) => {
      const stay = (await tx.segments.list()).find((held) =>
        held.kind === 'stay' &&
        (expected.opening.kind === 'genesis'
          ? held.opened_by === null
          : held.opened_by === id)
      );
      return stay?.status === 'closed';
    });
    if (!input.signatureUnion && closed !== expected.closed) {
      unavailable('replica participation cut is incomplete');
    }
  }
  // Retain outlier/pending bytes as independently auth-checked evidence, not
  // copied source status or live publication. Later source transitions can
  // ground them normally. This also works after the final stay has closed.
  const evidence = packEvidence ?? await verifyPack();
  const room = await roomHandle();
  await commit(() =>
    room.tx(async (tx) => {
      if (
        input.attempt && await tx.replicaApplications.receipt(input.attempt)
      ) {
        return;
      }
      const stay = await tx.segments.latestStay();
      if (!stay || await roomCreateId(tx, stay.id) !== evidence.createId) {
        throw new MatrixError(
          400,
          'M_BAD_JSON',
          'replica replaces retained room create',
        );
      }
      await stageSnapshotEvidence(tx, evidence, evidence.createId);
      if (input.attempt) await tx.replicaApplications.finish(input.attempt);
    })
  );
  if (input.attempt) return;
  // Forward the existing completion owner's exact projection target. This
  // is neither proof of which manifest ran nor an import receipt for the link.
  let completed: CompletionCut | undefined;
  await afterRoomCommit(
    room,
    input.self,
    [],
    undefined,
    'published',
    function observeReplicaCompletion(cut) {
      completed = cut;
    },
  );
  return completed;
}

export async function projectRoomReplica(
  store: Store,
  self: string,
  cut: CompletionCut,
): Promise<void> {
  const room = await openRoom(store, cut.roomId);
  await room.tx((tx) => tx.completion.validate(cut));
  const completion = completeCapturedRoomCut(room, self, cut);
  if (completion !== undefined) await completion;
  else await afterRoomCommit(room, self);
}
