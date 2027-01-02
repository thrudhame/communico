// Resident capture and Matrix HTTP errors stay outside the portable verifier.
import { MatrixError } from '#engine/matrix-error.ts';
import {
  b32decode,
  b64encodeStd,
  exportPublicKeyRaw,
  isKeyName,
  matrixBase64,
} from '#engine/signing-primitives.js';
import type { KeyStore } from './keys.ts';
import { validatedKeyDocument } from './key-document.ts';
import type { SignedRequest } from './request-signature.ts';
import { evidenceBase64 } from './evidence-base64.ts';
import {
  InvalidRequestEvidence,
  type RequestEvidence,
  verifyRequestEvidence as verifyPortableEvidence,
} from './request-evidence-verify.ts';

export type { RequestEvidence } from './request-evidence-verify.ts';

function unavailable(): never {
  throw new MatrixError(
    503,
    'M_UNAVAILABLE',
    'request key evidence changed during admission',
  );
}
function material(raw: string): string {
  return b64encodeStd(matrixBase64(raw, 32));
}

export async function captureRequestEvidence(
  keys: Pick<KeyStore, 'listServerKeys'>,
  destination: string,
  request: SignedRequest,
  verified: { origin: string; keyId: string; publicKey: CryptoKey },
): Promise<RequestEvidence> {
  const key = b64encodeStd(await exportPublicKeyRaw(verified.publicKey));
  let acquisition: RequestEvidence['acquisition'] = null;
  if (isKeyName(verified.origin)) {
    if (
      verified.keyId !== 'ed25519:0' ||
      b64encodeStd(b32decode(verified.origin)!) !== key
    ) unavailable();
  } else {
    const [held] = await keys.listServerKeys(verified.origin);
    if (!held?.doc) unavailable();
    const doc = await validatedKeyDocument(
      verified.origin,
      JSON.parse(held.doc.key_json),
    );
    const row = held.rows.find((r) =>
      r.key_id === verified.keyId && r.expired_ts === null
    );
    if (
      !row || material(row.pubkey_b64) !== key ||
      !doc.verify_keys[verified.keyId] ||
      material(doc.verify_keys[verified.keyId].key) !== key
    ) unavailable();
    acquisition = {
      doc,
      fetched: held.doc.fetched_ms,
      until: Math.min(
        row.valid_until_ts,
        doc.valid_until_ts,
        held.doc.fetched_ms + 7 * 86400_000,
      ),
    };
  }
  const evidence: RequestEvidence = {
    version: 1,
    origin: verified.origin,
    destination,
    admitted: Date.now(),
    keyId: verified.keyId,
    key,
    request: {
      method: request.method,
      uri: request.uri,
      authorization: request.authorization === null
        ? ''
        : request.authorization,
      body: evidenceBase64(request.body),
    },
    acquisition,
  };
  if (
    acquisition &&
    (acquisition.fetched > evidence.admitted ||
      acquisition.until < evidence.admitted)
  ) unavailable();
  await verifyRequestEvidence(evidence, destination);
  return evidence;
}

export async function verifyRequestEvidence(
  raw: unknown,
  destination: string,
): Promise<{ evidence: RequestEvidence; request: SignedRequest }> {
  try {
    return await verifyPortableEvidence(raw, destination);
  } catch (error) {
    if (error instanceof InvalidRequestEvidence) {
      throw new MatrixError(400, 'M_BAD_JSON', error.message);
    }
    throw error;
  }
}
