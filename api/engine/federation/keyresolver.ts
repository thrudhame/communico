// api/engine/federation/keyresolver.ts — the production KeyResolver
// (3c's injected interface) over the server key store: the key for
// (server, keyId) covering the event's validity floor, then the
// redact-strip-verify of the old verifyPduSignature (redact per the
// room version, the id rides out-of-band, the full signatures map
// retained for lookup). Unknown key, expired key and bad signature all
// answer false — the interface's contract; a failure acquiring the key
// answers false too (the key store remembers the failure for
// keyfailminutes, bounding re-dials).
import type { KeyResolver } from '#engine/room/deps.ts';
import { eventKeyResolver } from './event-key-resolver.ts';
import { KeyChangeRefused, type KeyStore } from './keys.ts';
import { recoverableUpstream } from '#engine/net/upstream-error.ts';

export function productionKeyResolver(
  keys: Pick<KeyStore, 'getVerifyKey'>,
): KeyResolver {
  return eventKeyResolver(async function lookupEventKey(args) {
    try {
      return await keys.getVerifyKey(
        args.server,
        args.keyId,
        args.minValidUntilMs,
        'event',
        { signal: args.signal, discovery: args.discovery },
      );
    } catch (error) {
      args.signal?.throwIfAborted();
      if (
        !(error instanceof KeyChangeRefused) && !recoverableUpstream(error)
      ) throw error;
      return null; // key unknown, expired before the floor, unobtainable
    }
  });
}
