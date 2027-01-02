// The actual redact/strip/verify path, shared by resident and snapshot keys.
// Acquisition/refusal policy is injected; this module never imports a store.
import { redact } from '#engine/eventid.ts';
import type {
  EventSignatureArgs,
  EventSignatureStatus,
  KeyResolver,
} from '#engine/room/deps.ts';
import { verifyJson } from '#engine/signing-primitives.js';

export function eventKeyResolver(
  lookup: (args: EventSignatureArgs) => Promise<CryptoKey | null>,
): KeyResolver {
  async function checkEventSignature(
    args: EventSignatureArgs,
  ): Promise<EventSignatureStatus> {
    args.signal?.throwIfAborted();
    const pub = await lookup(args);
    args.signal?.throwIfAborted();
    if (pub === null) return 'key-unavailable';
    let redacted: Record<string, unknown>;
    try {
      redacted = redact(
        args.pdu as unknown as Record<string, unknown>,
        args.roomVersion,
      );
    } catch {
      return 'invalid';
    }
    delete redacted.event_id;
    redacted.signatures = args.pdu.signatures;
    return await verifyJson(redacted, args.server, args.keyId, pub)
      ? 'verified'
      : 'invalid';
  }
  return {
    eventSignatureStatus: checkEventSignature,
    async verifyEventSignature(args) {
      return await checkEventSignature(args) === 'verified';
    },
  };
}
