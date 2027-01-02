// api/engine/room/verify.ts — the ONE verification path for every PDU
// received from another server (G9/G10): by any arrival route (/send, a
// fetched missing event, a fetched auth-chain event), the PDU passes the
// same checks, and what is stored is the verified PDU without `unsigned`
// (G10: never the raw ingress bytes; client redaction stays a read-time
// projection). The receipt ladder (server-server-api.md:456-477):
//   1. per-version format checks — a failure drops the event (thrown).
//      The one lenient case, a codepoint-measured per-key size failure
//      in a ≤ v10 room, comes back as `oversized` (stored rejected —
//      never a drop);
//   —  `unsigned` is stripped on receipt (covered by neither the
//      signatures nor the content hash);
//   —  the event id is RECOMPUTED, never trusted: a mismatch, an
//      uncanonicalizable body, or a v12 room-id mismatch drops the event;
//   3. the content hash — a mismatch means we were given a redacted
//      version: the redacted copy WE calculated replaces the event for
//      further processing (server-server-api.md:1525-1530);
//   2. the signature from the originating server — the server the
//      `sender` belongs to (server-server-api.md:1500-1504; forwarding
//      by any transport origin is allowed, so the delivering server is
//      irrelevant here) — verified through the injected KeyResolver,
//      honoring the room version's key-validity rule at the event's
//      origin_server_ts (v5-signing-requirements.md:2-16). A failure or
//      an unobtainable key drops the event.
// The idempotency check (same-id redelivery returns the original receipt
// WITHOUT re-verification; a pending redelivery falls through) is the
// caller's composition: identify() supplies the recomputed id for it.
import { canonicalJson } from '#engine/canonical-json.ts';
import { domainOf, validEventUserId } from '#engine/ids.ts';
import { eventIdFor, redact } from '#engine/eventid.ts';
import type { Pdu } from '#engine/pdu.ts';
import { getRulebook, type RoomVersionSpec } from '#engine/rulebook/index.ts';
import type { EventSignatureStatus, KeyResolver } from '#engine/room/deps.ts';
import { eventSignatureStatus } from './event-signature.ts';
import { contentHashOf, matrixBase64 } from '#engine/signing-primitives.js';
import {
  recoverableUpstream,
  UpstreamError,
} from '#engine/net/upstream-error.ts';

function invalidEvent(reason: string, cause?: unknown): never {
  throw new UpstreamError('validation', { phase: 'event', reason, cause });
}

/** Ordinary federation still sees its existing PDU validation refusal. A
 * retained receipt owner can distinguish failure to obtain evidence. */
export class EventSignatureError extends UpstreamError {
  constructor(
    readonly outcome: Exclude<EventSignatureStatus, 'verified'>,
    reason: string,
  ) {
    super('validation', { phase: 'event', reason });
  }
}

export type Identified = {
  eventId: string;
  // A lenient-version per-key size failure — the caller stores the event
  // rejected (old 'oversized' reason), never drops it.
  oversized: boolean;
};

export type Verified = Identified & {
  // The verified PDU: the same object, with `unsigned` removed and — on
  // a content-hash mismatch — replaced by its redacted form.
  pdu: Pdu;
};

type VerifyOptions = {
  roomId?: string;
  signal?: AbortSignal;
  exemptPrevAuthLimits?: boolean;
  // Re-join snapshots may carry our own historical events with a resident
  // signature. Only our sender domain is eligible, after all normal checks.
  localSnapshotFallback?: { self: string; resident: string };
};

export function eventMaterial(pdu: Pdu): string {
  const { signatures: _s, unsigned: _u, ...material } = pdu;
  void _s, _u;
  return canonicalJson(material);
}

// Verification may normalize a hash-mismatched receipt into a hash-valid PDU.
// Keep that fact until the owning insertion commits it. It is not a wire field
// and is valid only for the exact normalized immutable material verified here.
const hashRedactions = new WeakMap<Pdu, string>();

export function wasHashRedacted(pdu: Pdu): boolean {
  const material = hashRedactions.get(pdu);
  if (material === undefined) return false;
  if (material !== eventMaterial(pdu)) {
    throw new Error('E_VERIFIED_EVENT_MATERIAL_CHANGED');
  }
  return true;
}

/** The ingest owner removes unsigned without mutating its caller's object.
 * Transfer only exact verified receipt provenance across that defensive copy. */
export function copyEventReceipt(pdu: Pdu): Pdu {
  const redacted = wasHashRedacted(pdu);
  const copy = { ...pdu };
  if (redacted) hashRedactions.set(copy, eventMaterial(copy));
  return copy;
}

/** Independent receipt checks must not serialize key discovery, share mutable
 * normalization, or outlive a failed pack. Consumers supply ordinary admission
 * (including any signature-union checks), then fold results in input order. */
export async function prepareReceiptPack<T>(
  events: readonly Pdu[],
  prepare: (pdu: Pdu) => Promise<T>,
): Promise<T[]> {
  const results = await Promise.allSettled(
    events.map(async (pdu) => await prepare(copyEventReceipt(pdu))),
  );
  return results.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

// The wire checks that do not need room state or a room version.
export function checkPduWireFormat(pdu: unknown): asserts pdu is Pdu {
  validatePduFormat(pdu);
}

// Check 1: wire bounds and per-version format. A hard failure throws; the
// lenient size case is returned. Only /backfill answers exempt prev/auth counts.
export function checkPduFormat(
  pdu: Pdu,
  spec: RoomVersionSpec,
  exemptPrevAuthLimits: boolean,
): boolean {
  return validatePduFormat(pdu, { spec, exemptPrevAuthLimits });
}

// Keep the versioned verifier's error precedence. The early wire pass skips
// checks that depend on the room version or the caller's count exemption.
function validatePduFormat(
  pdu: unknown,
  versioned?: { spec: RoomVersionSpec; exemptPrevAuthLimits: boolean },
): boolean {
  const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
  if (
    !object(pdu) || !object(pdu.hashes) ||
    typeof pdu.hashes.sha256 !== 'string' || !object(pdu.signatures) ||
    Object.values(pdu.signatures).some((signatures) =>
      !object(signatures) ||
      Object.values(signatures).some((signature) =>
        typeof signature !== 'string'
      )
    )
  ) {
    invalidEvent('M_BAD_EVENT: missing or malformed required fields');
  }
  try {
    matrixBase64(pdu.hashes.sha256, 32);
  } catch (cause) {
    invalidEvent('M_BAD_EVENT: invalid SHA-256 content hash encoding', cause);
  }
  const eventIds = (list: unknown): list is string[] =>
    Array.isArray(list) && list.every((id) => typeof id === 'string');
  if (!eventIds(pdu.prev_events) || !eventIds(pdu.auth_events)) {
    invalidEvent('M_BAD_EVENT: prev_events/auth_events must be string arrays');
  }
  if (versioned && !versioned.exemptPrevAuthLimits) {
    if (pdu.prev_events.length > 20) {
      invalidEvent('M_TOO_MANY_PREV_EVENTS: v11 allows at most 20');
    }
    if (pdu.auth_events.length > 10) {
      invalidEvent('M_TOO_MANY_AUTH_EVENTS: v11 allows at most 10');
    }
  }
  if (
    typeof pdu.type !== 'string' || typeof pdu.sender !== 'string' ||
    typeof pdu.depth !== 'number' || !Number.isInteger(pdu.depth) ||
    pdu.depth < 0 ||
    typeof pdu.origin_server_ts !== 'number' ||
    pdu.content === null || typeof pdu.content !== 'object' ||
    Array.isArray(pdu.content)
  ) {
    invalidEvent('M_BAD_EVENT: missing or malformed required fields');
  }
  if (pdu.state_key !== undefined && typeof pdu.state_key !== 'string') {
    invalidEvent('M_BAD_EVENT: state_key must be a string when present');
  }
  const spec = versioned?.spec;
  if (spec) {
    if (!spec.roomIdFromCreateEvent && typeof pdu.room_id !== 'string') {
      invalidEvent('M_BAD_EVENT: room_id required before v12');
    }
    // depth bounded only (components/depth_v6.yaml:19-25 — the only MUST)
    const depthBound = spec.depthLimit === 'int53' ? 2 ** 53 - 1 : 2 ** 63 - 1;
    if (pdu.depth > depthBound) {
      invalidEvent('M_BAD_EVENT: depth exceeds the room version limit');
    }
  }
  let canonical: string;
  try {
    canonical = canonicalJson(pdu);
  } catch (e) {
    invalidEvent('M_BAD_EVENT: event cannot be canonicalized', e);
  }
  // whole canonical event ≤ 65536 bytes (CS:2869-2871)
  if (new TextEncoder().encode(canonical).length > 65536) {
    invalidEvent('M_TOO_LARGE: event exceeds the 65536-byte limit');
  }
  let oversized = false;
  if (spec) {
    // per-key limits: type/state_key ≤ 255 — BYTES for strictByteLimits
    // versions (v11+), codepoints for ≤ v10 (CS:2874-2877)
    const measure = (s: string): number =>
      spec.strictByteLimits
        ? new TextEncoder().encode(s).length
        : [...s].length;
    oversized = measure(pdu.type) > 255 ||
      (pdu.state_key !== undefined && measure(pdu.state_key) > 255);
    if (oversized && spec.strictByteLimits) {
      invalidEvent('M_BAD_EVENT: type/state_key exceed 255 bytes');
    }
  }
  // sender/room_id/event_id bounded by their identifier grammars
  for (const id of [pdu.sender, pdu.room_id, pdu.event_id]) {
    if (typeof id === 'string' && new TextEncoder().encode(id).length > 255) {
      invalidEvent('M_BAD_EVENT: identifier exceeds its grammar limit');
    }
  }
  return oversized;
}

// The lenient-version size verdict over a stored (verified) PDU —
// deterministic, no verification needed (the resume driver recomputes
// it; the flag is never persisted). Strict versions always answer false:
// such an event would have been dropped at receipt, never stored.
export function oversizedOf(pdu: Pdu, roomVersion: string): boolean {
  const spec = getRulebook(roomVersion).spec;
  if (spec.strictByteLimits) return false;
  const measure = (s: string): number => [...s].length;
  return measure(String(pdu.type)) > 255 ||
    (pdu.state_key !== undefined && measure(String(pdu.state_key)) > 255);
}

// Checks 1 + id: format guards, unsigned strip, the recomputed event id
// and the v12 room-id defence. `roomId` is the room context for the v12
// create check (a v12 room id IS the create's event id — v12.md:98-101);
// `exemptPrevAuthLimits` is the /backfill answer exemption.
export async function identify(
  pdu: Pdu,
  roomVersion: string,
  opts: { roomId?: string; exemptPrevAuthLimits?: boolean } = {},
): Promise<Identified> {
  const spec = getRulebook(roomVersion).spec; // unknown: never a default
  const oversized = checkPduFormat(
    pdu,
    spec,
    opts.exemptPrevAuthLimits === true,
  );
  // `unsigned` stripped on receipt — never stored (appendices.md:341-343)
  delete pdu.unsigned;
  let eventId: string;
  try {
    eventId = await eventIdFor(
      pdu as unknown as Record<string, unknown>,
      roomVersion,
    );
  } catch (e) {
    invalidEvent('M_BAD_EVENT: event identity cannot be computed', e);
  }
  if (pdu.event_id !== undefined && pdu.event_id !== eventId) {
    invalidEvent('M_BAD_EVENT: event_id does not recompute');
  }
  // the wire form has no event_id (v3+, transported out-of-band) —
  // restore the computed one: the stored PDU carries its derived id
  pdu.event_id = eventId;
  if (
    spec.roomIdFromCreateEvent && pdu.type === 'm.room.create' &&
    opts.roomId !== undefined && opts.roomId !== '!' + eventId.slice(1)
  ) {
    invalidEvent(
      'E_ROOM_ID_MISMATCH: v12 room id is not the create event id',
    );
  }
  return { eventId, oversized };
}

// The full path: identify + the content hash (check 3, redacting on
// mismatch) + the originating-server signature (check 2). The
// `exemptPrevAuthLimits` option is the /backfill answer exemption
// (backfill.yaml's note).
export async function verify(
  pdu: Pdu,
  roomVersion: string,
  keys: KeyResolver,
  opts: VerifyOptions = {},
): Promise<Verified> {
  opts.signal?.throwIfAborted();
  return await verifyRequired(pdu, roomVersion, keys, opts);
}

// Only resident send_join may defer its own authorizer signature, while it
// verifies the joining sender before deciding whether it may countersign.
// The result must pass ordinary verify() after countersigning, before ingest.
export async function verifyJoinForCountersign(
  pdu: Pdu,
  roomVersion: string,
  keys: KeyResolver,
  self: string,
  roomId: string,
): Promise<Verified> {
  if (
    pdu.type !== 'm.room.member' || pdu.content?.membership !== 'join' ||
    pdu.sender !== pdu.state_key
  ) {
    invalidEvent('M_BAD_EVENT: expected a self join');
  }
  const via = authorizerServer(pdu, roomVersion);
  if (via !== null && via !== self) {
    invalidEvent('M_UNAUTHORIZED: foreign authorising server');
  }
  return await verifyRequired(pdu, roomVersion, keys, { roomId }, self);
}

// Required signatures are a receipt contract, not presence in a signatures
// map. Every network receipt (live/recovery/history/snapshot/prejoin) uses
// verify(); local builders sign in-process. Stored events already crossed
// that boundary, so rulebook/state resolution never fetch keys under locks.
export function authorizerServer(pdu: Pdu, roomVersion: string): string | null {
  if (
    pdu.type !== 'm.room.member' ||
    !getRulebook(roomVersion).spec.restrictedJoinRule
  ) return null;
  const via = pdu.content?.join_authorised_via_users_server;
  if (via === undefined) return null;
  if (!validEventUserId(via)) {
    invalidEvent('M_BAD_EVENT: malformed authorising user id');
  }
  return domainOf(via);
}

export async function contentHashMatches(pdu: Pdu): Promise<boolean> {
  // Check 3: the content hash covers the complete event minus unsigned,
  // signatures and hashes (the v11+ wire form has no event_id — strip
  // our annotation as at signing time). A body that does not
  // canonicalize is malformed (dropped), never redact-accepted.
  try {
    const { event_id: _drop, ...noId } = pdu as unknown as Record<
      string,
      unknown
    >;
    void _drop;
    const expected = matrixBase64(await contentHashOf(noId), 32);
    const received = matrixBase64(pdu.hashes.sha256, 32);
    // Hashes are binary values. Equivalent permitted padding must not redact
    // content, and the original signed representation must remain untouched.
    return expected.every((byte: number, index: number) =>
      byte === received[index]
    );
  } catch (e) {
    invalidEvent('M_BAD_EVENT: content cannot be canonicalized', e);
  }
}

async function verifyRequired(
  pdu: Pdu,
  roomVersion: string,
  keys: KeyResolver,
  opts: VerifyOptions,
  deferredLocalAuthorizer?: string,
): Promise<Verified> {
  const spec = getRulebook(roomVersion).spec;
  const { eventId, oversized } = await identify(pdu, roomVersion, opts);

  const priorRedaction = hashRedactions.get(pdu);
  const inheritedRedaction = priorRedaction !== undefined &&
    priorRedaction === eventMaterial(pdu);
  const hashRedacted = !await contentHashMatches(pdu);
  if (hashRedacted) {
    // We were given a redacted version of the event: use the redacted
    // copy we calculated (server-server-api.md:1525-1530).
    const redacted = redact(
      pdu as unknown as Record<string, unknown>,
      roomVersion,
    );
    for (const key of Object.keys(pdu)) {
      delete (pdu as unknown as Record<string, unknown>)[key];
    }
    Object.assign(pdu, redacted);
  }

  // Check 2: a verifying signature from the sender's server, through the
  // injected resolver. An unobtainable key under one id tries the next;
  // a failure or no key drops the event, never a deferral.
  const senderDomain = domainOf(String(pdu.sender));
  const minValidUntilMs = spec.enforceKeyValidity
    ? Number(pdu.origin_server_ts)
    : 0;
  async function verifiedBy(server: string): Promise<EventSignatureStatus> {
    let unavailable = false;
    for (
      const keyId of Object.keys(
        (pdu.signatures as Record<string, Record<string, string>> | undefined)
          ?.[
            server
          ] ?? {},
      )
    ) {
      try {
        opts.signal?.throwIfAborted();
        const status = await eventSignatureStatus(keys, {
          server,
          keyId,
          pdu,
          roomVersion,
          minValidUntilMs,
          signal: opts.signal,
        });
        if (status === 'verified') {
          opts.signal?.throwIfAborted();
          return 'verified';
        }
        unavailable ||= status === 'key-unavailable';
      } catch (error) {
        opts.signal?.throwIfAborted();
        if (!recoverableUpstream(error)) throw error;
        // key unobtainable under this id - try the next
        unavailable = true;
      }
    }
    return unavailable ? 'key-unavailable' : 'invalid';
  }
  let signature = await verifiedBy(senderDomain);
  const fallback = opts.localSnapshotFallback;
  if (
    signature !== 'verified' && fallback !== undefined &&
    senderDomain === fallback.self
  ) {
    const resident = await verifiedBy(fallback.resident);
    if (resident !== 'invalid') signature = resident;
  }
  if (signature !== 'verified') {
    throw new EventSignatureError(
      signature,
      'M_UNAUTHORIZED: PDU signature missing or invalid',
    );
  }
  const authorizer = authorizerServer(pdu, roomVersion);
  if (authorizer !== null && authorizer !== deferredLocalAuthorizer) {
    const authorization = await verifiedBy(authorizer);
    if (authorization !== 'verified') {
      throw new EventSignatureError(
        authorization,
        'M_UNAUTHORIZED: authorising server signature missing or invalid',
      );
    }
  }
  // Another verifier may finish while our required signature checks await.
  // Exact verified provenance is monotone for unchanged normalized material.
  const concurrentRedaction = hashRedactions.get(pdu);
  if (
    hashRedacted || inheritedRedaction ||
    (concurrentRedaction !== undefined &&
      concurrentRedaction === eventMaterial(pdu))
  ) {
    hashRedactions.set(pdu, eventMaterial(pdu));
  } else {
    hashRedactions.delete(pdu);
  }
  return { eventId, oversized, pdu };
}
