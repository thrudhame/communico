// The key/notary wire schema never edits signed JSON. Cryptographic identity
// and signatures are admitted by KeyStore, not this representation boundary.
import { objectOf, optionalField, stringOf } from '#engine/net/json.ts';
import { protocol, UpstreamError } from '#engine/net/upstream-error.ts';
import {
  b64decode,
  importPublicKeyFromRaw,
  matrixBase64,
  verifyJson,
} from '#engine/signing-primitives.js';
import { canonicalJson } from '#engine/canonical-json.ts';

export type KeyDocShape = {
  server_name: string;
  verify_keys: Record<string, { key: string }>;
  old_verify_keys?: Record<string, { key: string; expired_ts: number }> | null;
  valid_until_ts: number;
  signatures: Record<string, Record<string, string>>;
};

// Omission is allowed on the wire; default only at consumption, never in JSON.
export function oldKeysOf(
  doc: KeyDocShape,
): NonNullable<KeyDocShape['old_verify_keys']> {
  const keys = optionalField(
    doc.old_verify_keys,
    (raw) => raw as NonNullable<KeyDocShape['old_verify_keys']>,
  );
  return keys === undefined ? {} : keys;
}

function integer(raw: unknown): void {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) {
    protocol('key-doc', 'expected integer timestamp');
  }
}

function keyMap(raw: unknown, old = false): void {
  for (const [id, value] of Object.entries(objectOf(raw, 'key-doc'))) {
    if (!/^[^:]+:[a-zA-Z0-9_]+$/.test(id)) {
      protocol('key-doc', 'invalid key identifier');
    }
    const entry = objectOf(value, 'key-doc');
    try {
      matrixBase64(entry.key, id.startsWith('ed25519:') ? 32 : undefined);
    } catch (cause) {
      protocol('key-doc', 'invalid key material', cause);
    }
    if (old) integer(entry.expired_ts);
  }
}

export function keyDocument(raw: unknown): KeyDocShape {
  const doc = objectOf(raw, 'key-doc');
  stringOf(doc.server_name, 'key-doc');
  integer(doc.valid_until_ts);
  keyMap(doc.verify_keys);
  optionalField(doc.old_verify_keys, (raw) => {
    const oldKeys = objectOf(raw, 'key-doc');
    keyMap(oldKeys, true);
    for (const id of Object.keys(oldKeys)) {
      if (Object.hasOwn(doc.verify_keys as object, id)) {
        protocol('key-doc', 'key identifier is both current and retired');
      }
    }
  });
  for (const signatures of Object.values(objectOf(doc.signatures, 'key-doc'))) {
    for (const signature of Object.values(objectOf(signatures, 'key-doc'))) {
      stringOf(signature, 'key-doc');
    }
  }
  // All signed extension properties must also be representable canonically.
  const signed = { ...doc };
  delete signed.signatures;
  delete signed.unsigned;
  try {
    canonicalJson(signed);
  } catch (cause) {
    protocol('key-doc', 'invalid signed JSON', cause);
  }
  return doc as KeyDocShape;
}

// Shared by acquisition, Home-approved snapshots and retained evidence. This
// checks signed identity, not whether an untrusted caller may select that key.
export async function validatedKeyDocument(
  name: string,
  raw: unknown,
): Promise<KeyDocShape> {
  const doc = keyDocument(raw);
  if (doc.server_name !== name) {
    throw new UpstreamError('validation', {
      phase: 'key-doc',
      reason: 'server identity mismatch',
    });
  }
  for (const [id, entry] of Object.entries(doc.verify_keys)) {
    if (!id.startsWith('ed25519:')) continue;
    if (
      await verifyJson(
        doc,
        name,
        id,
        await importPublicKeyFromRaw(b64decode(entry.key)),
      )
    ) return doc;
  }
  throw new UpstreamError('validation', {
    phase: 'key-doc',
    reason: 'invalid self signature',
  });
}
