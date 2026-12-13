import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { eventIdFor } from '#engine/eventid.ts';
import { productionKeyResolver } from '#engine/federation/keyresolver.ts';
import { domainOf } from '#engine/ids.ts';
import { getRulebook, supportedRoomVersions } from '#engine/rulebook/index.ts';
import {
  type EventSignatureArgs,
  eventSignatureStatus,
  type KeyResolver,
} from '#engine/room/deps.ts';
import { checkedMembershipOperation } from '#engine/server/membership-history.ts';
import type {
  MembershipOperation,
  MembershipState,
} from '#engine/server/membership-operations.ts';
import { inviteReceiptIdentity } from '#engine/server/prejoin.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';
import type { Pairings } from './pairing.ts';
import { LinkError, type LinkRecord, object, text } from './protocol.ts';
import { type ArchiveClaim, RESTORE_OPERATION_PREFIX } from './restore-log.ts';

export type ReadRetainedMembership = (
  claim: ArchiveClaim,
  kind: 'retained-invite' | 'retained-lifecycle',
  operation: string,
) => Promise<{ stream: string; bytes: string } | null>;

export function retainedMembershipOf(record: LinkRecord, server: string) {
  const row = object(record.payload), restore = object(row.restore);
  const bound = object(row.claim);
  const claim = {
    archive: text(bound.archive),
    retired: text(bound.retired),
    oldBinding: text(bound.oldBinding),
  };
  const bytes = text(row.bytes);
  const material = decodeRetainedMembership(row.kind, bytes);
  const identity = material.kind === 'retained-invite'
    ? {
      id: 'membership-invite:' + material.receipt.operation,
      userId: material.identity.userId,
    }
    : {
      id: material.operation.operationId,
      userId:
        (JSON.parse(material.operation.payload) as MembershipState).userId,
    };
  if (
    record.stream !== 'membership:' + identity.userId ||
    domainOf(identity.userId) !== server ||
    restore.id !== identity.id ||
    record.operationId !== RESTORE_OPERATION_PREFIX + identity.id ||
    restore.digest !== createHash('sha256').update(bytes).digest('hex')
  ) throw new LinkError('LINK_BAD_RECORD', 'retained membership differs', 400);
  return { ...material, bytes, claim, userId: identity.userId };
}

function decodeRetainedMembership(kind: unknown, bytes: string) {
  try {
    const raw = JSON.parse(bytes);
    object(raw);
    if (canonicalJson(raw) !== bytes) {
      throw new LinkError(
        'LINK_BAD_RECORD',
        'retained membership differs',
        400,
      );
    }
    return kind === 'retained-lifecycle'
      ? {
        kind,
        operation: checkedMembershipOperation(raw as MembershipOperation),
      } as const
      : decodeRetainedInvite(kind, raw);
  } catch (error) {
    if (error instanceof LinkError) throw error;
    // Carrier JSON and embedded native material are both link input. Do not
    // expose native parser diagnostics that may contain membership content.
    throw new LinkError('LINK_BAD_RECORD', 'invalid retained membership', 400);
  }
}

function decodeRetainedInvite(
  kind: unknown,
  raw: Parameters<typeof inviteReceiptIdentity>[0],
) {
  const identity = inviteReceiptIdentity(raw);
  if (kind !== 'retained-invite' || !identity) {
    throw new LinkError(
      'LINK_BAD_RECORD',
      'retained invite receipt differs',
      400,
    );
  }
  return { kind, receipt: raw, identity } as const;
}

export async function retainedMembershipKeys(
  server: string,
  retired: Awaited<ReturnType<Pairings['retiredReplayKey']>>,
  ordinary: KeyResolver,
): Promise<KeyResolver> {
  const key = await importPublicKeyFromRaw(matrixBase64(retired.publicKey, 32));
  const resolver = productionKeyResolver({
    getVerifyKey: function getRetiredKey() {
      return Promise.resolve(key);
    },
  });
  async function checkHistoricalMembership(args: EventSignatureArgs) {
    if (args.server !== server || args.keyId !== retired.keyId) {
      return await eventSignatureStatus(ordinary, args);
    }
    return args.minValidUntilMs <= retired.retiredAt
      ? await eventSignatureStatus(resolver, args)
      : 'invalid';
  }
  return {
    eventSignatureStatus: checkHistoricalMembership,
    verifyEventSignature: async function verifyHistoricalMembership(args) {
      return await checkHistoricalMembership(args) === 'verified';
    },
  };
}

/** Versions can give identical redacted receipts. Establish compatible
 * signature and reference identity without guessing a request version. */
export async function verifyRetainedInvite(
  identity: NonNullable<ReturnType<typeof inviteReceiptIdentity>>,
  server: string,
  retired: Awaited<ReturnType<Pairings['retiredReplayKey']>>,
): Promise<boolean> {
  const { event, eventId } = identity;
  if (!event.signatures?.[server]?.[retired.keyId]) return false;
  const key = await importPublicKeyFromRaw(matrixBase64(retired.publicKey, 32));
  const resolver = productionKeyResolver({
    getVerifyKey: function getRetiredKey() {
      return Promise.resolve(key);
    },
  });
  for (const roomVersion of supportedRoomVersions()) {
    const minValidUntilMs = getRulebook(roomVersion).spec.enforceKeyValidity
      ? event.origin_server_ts
      : 0;
    if (
      minValidUntilMs <= retired.retiredAt &&
      await eventIdFor({ ...event }, roomVersion) === eventId &&
      await resolver.verifyEventSignature({
        server,
        keyId: retired.keyId,
        pdu: event,
        roomVersion,
        minValidUntilMs,
      })
    ) return true;
  }
  return false;
}
