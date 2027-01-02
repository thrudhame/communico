// Preliminary receipt checks only. No DAG, state resolution, client publication
// or EDU routing runs here; the obligation must reach the ordinary Home owners.
import { canonicalJson } from '#engine/canonical-json.ts';
import { eventIdFor } from '#engine/eventid.ts';
import { eventKeyResolver } from '#engine/federation/event-key-resolver.ts';
import { evidenceBase64 } from '#engine/federation/evidence-base64.ts';
import { eduEnvelope } from '#engine/federation/peer-json.ts';
import {
  InvalidRequestEvidence,
  type RequestEvidence,
  verifyRequestEvidence,
} from '#engine/federation/request-evidence-verify.ts';
import {
  requestCanonical,
  type SignedRequest,
} from '#engine/federation/request-signature.ts';
import {
  assertTransactionTarget,
  TransactionOriginMismatch,
  transactionReplayCanonical,
  transactionRequest,
  TransactionTargetError,
} from '#engine/federation/transaction-request.ts';
import { parseXMatrixHeaders } from '#engine/federation/xmatrix.ts';
import { UpstreamError } from '#engine/net/upstream-error.ts';
import type { Pdu } from '#engine/pdu.ts';
import { getRulebook } from '#engine/rulebook/index.ts';
import {
  EventSignatureError,
  verify,
  wasHashRedacted,
} from '#engine/room/verify.ts';
import { isKeyName } from '#engine/signing-primitives.js';
import { badRequest, CommonsError, unavailable } from './errors.ts';
import { sha256 } from './job.ts';
import { type PeerKeySnapshot, snapshotVerifyKey } from './keys.ts';
import { type MatrixResult, matrixResult } from './result.ts';

export type RoomAdmissionScope = {
  roomId: string;
  roomVersion: string;
  allowedOrigins: readonly string[];
  revision: number;
  from: number;
  until: number;
};
export type AdmissionContext = {
  destination: string;
  revision: number;
  now: number;
  maxBytes: number;
  peers: readonly PeerKeySnapshot[];
  rooms: readonly RoomAdmissionScope[];
};
export type ReplayIdentity = {
  version: 1;
  origin: string;
  destination: string;
  txnId: string;
  replayHash: string;
};
export type StoredAdmission = {
  identity: ReplayIdentity;
  result: MatrixResult;
};
export type StagedEvent = {
  index: number;
  roomId: string;
  roomVersion: string;
  scopeRevision: number;
  eventId: string | null;
  verdict: { error?: string };
  verified: { pdu: Pdu; oversized: boolean; hashRedacted: boolean } | null;
};
export type StagedObligation = {
  kind: 'commons-staged-admission';
  version: 1;
  revision: number;
  identity: ReplayIdentity;
  inputHash: string;
  evidence: RequestEvidence;
  events: StagedEvent[];
  verifiedEventIds: string[];
  edus: { index: number; edu_type: string; content: Record<string, unknown> }[];
  result: MatrixResult;
};

type AuthenticationFacts = {
  identity: ReplayIdentity;
  inputHash: string;
  evidence: RequestEvidence;
  transaction: ReturnType<typeof transactionRequest>;
};

// An authentication product, not a JSON wire type. Copies at the public boundary
// keep retained original evidence and the captured Home publication immutable.
class AuthenticatedTransaction {
  readonly #facts: AuthenticationFacts;
  readonly #context: AdmissionContext;
  #freshUntil: number;

  constructor(
    facts: AuthenticationFacts,
    context: AdmissionContext,
    freshUntil: number,
  ) {
    this.#facts = facts;
    this.#context = context;
    this.#freshUntil = freshUntil;
  }

  get identity(): ReplayIdentity {
    return structuredClone(this.#facts.identity);
  }

  get inputHash(): string {
    return this.#facts.inputHash;
  }

  get evidence(): RequestEvidence {
    return structuredClone(this.#facts.evidence);
  }

  /** Minimum validity of evidence actually consumed by this receipt, not of
   * unrelated entries in the Home publication. Recheck at the durable commit. */
  get freshUntil(): number {
    return this.#freshUntil;
  }

  async stage(): Promise<StagedObligation> {
    return await stageFreshTransaction(
      structuredClone(this.#facts),
      this.#context,
      (until) => {
        this.#freshUntil = Math.min(this.#freshUntil, until);
      },
    );
  }
}

function checkContext(context: AdmissionContext): void {
  if (
    !context.destination || !Number.isSafeInteger(context.revision) ||
    context.revision < 0 || !Number.isSafeInteger(context.now) ||
    context.now < 0 || !Number.isSafeInteger(context.maxBytes) ||
    context.maxBytes <= 0 ||
    new Set(context.peers.map((peer) => peer.server)).size !==
      context.peers.length ||
    new Set(context.rooms.map((room) => room.roomId)).size !==
      context.rooms.length
  ) unavailable('invalid Home admission publication');
}

/** Authentication and replay identity precede any room-child work. The caller
 * checks saved identity/results next, and stages children only for fresh work. */
export async function authenticateTransaction(
  publication: AdmissionContext,
  txnId: string,
  original: SignedRequest,
): Promise<AuthenticatedTransaction> {
  const context = structuredClone(publication);
  checkContext(context);
  const request = { ...original, body: original.body.slice() };
  try {
    assertTransactionTarget(request.method, request.uri, txnId);
  } catch (error) {
    if (error instanceof TransactionTargetError) badRequest(error.message);
    throw error;
  }
  if (
    request.body.length > context.maxBytes ||
    new TextEncoder().encode(request.uri).length > context.maxBytes ||
    new TextEncoder().encode(request.authorization ?? '').length >
      context.maxBytes
  ) {
    throw new CommonsError(
      413,
      'M_TOO_LARGE',
      'transaction exceeds byte limit',
    );
  }
  const candidates = parseXMatrixHeaders(
    request.authorization === null ? [] : [request.authorization],
  );
  let missing = false;
  for (const candidate of candidates) {
    if (
      candidate.destination !== null &&
      candidate.destination !== context.destination
    ) continue;
    const peer = context.peers.find((entry) =>
      entry.server === candidate.origin
    );
    if (!peer) continue; // untrusted public origins cannot choose their anchor
    let selected: Awaited<ReturnType<typeof snapshotVerifyKey>>;
    try {
      selected = await snapshotVerifyKey(
        peer,
        candidate.key,
        context.now,
        'request',
        context.now,
      );
    } catch (error) {
      if (!(error instanceof CommonsError) || error.status !== 503) throw error;
      missing = true;
      continue;
    }
    if (!selected) {
      missing = true;
      continue;
    }
    const evidence: RequestEvidence = {
      version: 1,
      origin: candidate.origin,
      destination: context.destination,
      admitted: context.now,
      keyId: candidate.key,
      key: selected.material,
      request: {
        method: request.method,
        uri: request.uri,
        authorization: request.authorization!,
        body: evidenceBase64(request.body),
      },
      acquisition: isKeyName(candidate.origin) ? null : {
        doc: selected.doc,
        fetched: peer.fetched,
        until: peer.until,
      },
    };
    try {
      await verifyRequestEvidence(evidence, context.destination);
    } catch (error) {
      if (error instanceof InvalidRequestEvidence) continue;
      throw error;
    }
    let transaction: ReturnType<typeof transactionRequest>;
    try {
      transaction = transactionRequest(
        JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(request.body),
        ),
        evidence.origin,
      );
    } catch (error) {
      if (error instanceof TransactionOriginMismatch) {
        throw new CommonsError(403, 'M_FORBIDDEN', error.message);
      }
      if (error instanceof SyntaxError || error instanceof TypeError) {
        badRequest('invalid transaction JSON');
      }
      if (error instanceof UpstreamError) {
        throw new CommonsError(
          400,
          error.context.resourceLimit ? 'M_TOO_LARGE' : 'M_BAD_JSON',
          error.context.reason,
        );
      }
      throw error;
    }
    const canonical = requestCanonical(
      context.destination,
      request,
      evidence.origin,
    );
    return new AuthenticatedTransaction(
      {
        identity: {
          version: 1,
          origin: evidence.origin,
          destination: context.destination,
          txnId,
          replayHash: await sha256(transactionReplayCanonical(canonical)),
        },
        inputHash: await sha256(canonical),
        evidence,
        transaction,
      },
      context,
      peer.until,
    );
  }
  if (missing) {
    unavailable('required trusted request key evidence is unavailable');
  }
  throw new CommonsError(401, 'M_UNAUTHORIZED', 'missing or invalid signature');
}

/** Only use after authenticateTransaction. A matching verified retry needs no
 * fresh room scope or event-key resolution, even after payload reclamation. */
export function replayResult(
  authenticated: Awaited<ReturnType<typeof authenticateTransaction>>,
  held: StoredAdmission | null,
): MatrixResult | null {
  if (!held) return null;
  if (canonicalJson(authenticated.identity) !== canonicalJson(held.identity)) {
    badRequest('transaction identity reused with changed signed content');
  }
  return matrixResult(held.result.status, held.result.body);
}

async function roomScope(
  pdu: Pdu,
  context: AdmissionContext,
): Promise<RoomAdmissionScope> {
  let roomId = pdu.room_id;
  if (typeof roomId !== 'string' && pdu.type === 'm.room.create') {
    try {
      const id = await eventIdFor(
        pdu as unknown as Record<string, unknown>,
        '12',
      );
      roomId = '!' + id.slice(1);
    } catch {
      badRequest('unidentifiable transaction room');
    }
  }
  const scope = context.rooms.find((entry) => entry.roomId === roomId);
  if (
    !scope || !Number.isSafeInteger(scope.revision) || scope.revision < 0 ||
    !Number.isSafeInteger(scope.from) || !Number.isSafeInteger(scope.until) ||
    scope.from < 0 || scope.from > context.now || scope.until < context.now ||
    !Array.isArray(scope.allowedOrigins) ||
    !scope.allowedOrigins.every((origin) => typeof origin === 'string')
  ) unavailable('required room admission scope is unavailable or stale');
  try {
    getRulebook(scope.roomVersion);
  } catch {
    unavailable('required room version is unavailable');
  }
  return scope;
}

async function stageEvent(
  pdu: Pdu,
  index: number,
  authenticated: AuthenticationFacts,
  context: AdmissionContext,
  useEvidence: (until: number) => void,
): Promise<StagedEvent> {
  const scope = await roomScope(pdu, context);
  useEvidence(scope.until);
  const entry: StagedEvent = {
    index,
    roomId: scope.roomId,
    roomVersion: scope.roomVersion,
    scopeRevision: scope.revision,
    eventId: null,
    verdict: {},
    verified: null,
  };
  // Match ordinary /send: computable IDs get their own disposition even when
  // the versioned wire-format checks reject that individual PDU.
  try {
    entry.eventId = await eventIdFor(
      pdu as unknown as Record<string, unknown>,
      scope.roomVersion,
    );
  } catch {
    entry.verdict = { error: 'event identity cannot be computed' };
    return entry;
  }
  if (!scope.allowedOrigins.includes(authenticated.identity.origin)) {
    entry.verdict = { error: 'origin is outside the published room ACL scope' };
    return entry;
  }
  const keys = eventKeyResolver(async function lookupPublishedEventKey(args) {
    const peer = context.peers.find((entry) => entry.server === args.server);
    if (!peer) return null;
    const selected = await snapshotVerifyKey(
      peer,
      args.keyId,
      args.minValidUntilMs,
      'event',
      context.now,
    );
    if (selected !== null) useEvidence(peer.until);
    return selected === null ? null : selected.key;
  });
  try {
    const verified = await verify(
      structuredClone(pdu),
      scope.roomVersion,
      keys,
      { roomId: scope.roomId },
    );
    entry.verified = {
      pdu: verified.pdu,
      oversized: verified.oversized,
      hashRedacted: wasHashRedacted(verified.pdu),
    };
  } catch (error) {
    if (
      error instanceof EventSignatureError &&
      error.outcome === 'key-unavailable'
    ) unavailable('required event signature key evidence is unavailable');
    if (error instanceof UpstreamError && error.category === 'validation') {
      entry.verdict = { error: error.context.reason };
    } else throw error;
  }
  return entry;
}

async function stageFreshTransaction(
  authenticated: AuthenticationFacts,
  context: AdmissionContext,
  useEvidence: (until: number) => void,
): Promise<StagedObligation> {
  const events: StagedEvent[] = [];
  const pdus: Record<string, { error?: string }> = Object.create(null);
  for (const [index, pdu] of authenticated.transaction.pdus.entries()) {
    const event = await stageEvent(
      pdu,
      index,
      authenticated,
      context,
      useEvidence,
    );
    events.push(event);
    // A failed duplicate cannot hide another invalid copy under the same ID.
    if (event.eventId && (!pdus[event.eventId] || event.verdict.error)) {
      pdus[event.eventId] = event.verdict;
    }
  }
  const edus: StagedObligation['edus'] = [];
  for (const [index, raw] of authenticated.transaction.edus.entries()) {
    const { type, content } = eduEnvelope(raw);
    if (type === 'm.typing' || type === 'm.presence') continue;
    edus.push({ index, edu_type: type, content });
  }
  return {
    kind: 'commons-staged-admission',
    version: 1,
    revision: context.revision,
    identity: authenticated.identity,
    inputHash: authenticated.inputHash,
    evidence: authenticated.evidence,
    events,
    verifiedEventIds: [
      ...new Set(
        events.filter((event) => event.verified !== null)
          .map((event) => event.eventId!),
      ),
    ],
    edus,
    result: matrixResult(200, { pdus }),
  };
}

export function stageAdmission(
  authenticated: Awaited<ReturnType<typeof authenticateTransaction>>,
): Promise<StagedObligation> {
  return authenticated.stage();
}
