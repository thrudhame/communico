import {
  type KeyDocShape,
  oldKeysOf,
  validatedKeyDocument,
} from '#engine/federation/key-document.ts';
import {
  b32decode,
  b64encodeStd,
  importPublicKeyFromRaw,
  isKeyName,
  matrixBase64,
} from '#engine/signing-primitives.js';
import { unavailable } from './errors.ts';

/** These are trusted Home publications, never fields from a public PUT. The
 * signature proves document identity; the authenticated Home link grants trust. */
export type PeerKeySnapshot = {
  server: string;
  doc: KeyDocShape | null;
  fetched: number;
  until: number;
};

export async function trustedKeyDocument(
  snapshot: PeerKeySnapshot,
  now: number,
): Promise<KeyDocShape> {
  if (
    !snapshot.doc || !Number.isSafeInteger(snapshot.fetched) ||
    !Number.isSafeInteger(snapshot.until) || snapshot.fetched < 0 ||
    snapshot.fetched > now || snapshot.until < now ||
    snapshot.until > snapshot.fetched + 7 * 86400_000
  ) unavailable('trusted peer key snapshot is unavailable or stale');
  let doc: KeyDocShape;
  try {
    doc = await validatedKeyDocument(snapshot.server, snapshot.doc);
  } catch {
    unavailable('trusted peer key document is invalid');
  }
  if (snapshot.until > doc.valid_until_ts) {
    unavailable('peer validity exceeds the signed document');
  }
  return doc;
}

export async function snapshotVerifyKey(
  snapshot: PeerKeySnapshot,
  keyId: string,
  floor: number,
  purpose: 'request' | 'event',
  now: number,
): Promise<{ key: CryptoKey; material: string; doc: KeyDocShape } | null> {
  const doc = await trustedKeyDocument(snapshot, now);
  if (!/^ed25519:[A-Za-z0-9_]+$/.test(keyId)) return null;
  const active = Object.hasOwn(doc.verify_keys, keyId)
    ? doc.verify_keys[keyId]
    : undefined;
  const oldKeys = oldKeysOf(doc);
  const retired = Object.hasOwn(oldKeys, keyId) ? oldKeys[keyId] : undefined;
  if (floor > snapshot.until) return null;
  const entry = active !== undefined
    ? active
    : purpose === 'event' && retired && retired.expired_ts >= floor
    ? retired
    : null;
  if (entry === null) return null;
  const bytes = matrixBase64(entry.key, 32);
  if (
    isKeyName(snapshot.server) &&
    (keyId !== 'ed25519:0' ||
      b64encodeStd(b32decode(snapshot.server)!) !== b64encodeStd(bytes))
  ) return null;
  return {
    key: await importPublicKeyFromRaw(bytes),
    material: b64encodeStd(bytes),
    doc,
  };
}
