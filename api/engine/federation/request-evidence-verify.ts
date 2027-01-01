// Protected original admission evidence. Reconciliation verifies the remote
// signature at the authenticated cut, never the facade's assertion of origin
// and never a fresh request against today's possibly expired remote key.
import {
  b32decode,
  b64encodeStd,
  importPublicKeyFromRaw,
  isKeyName,
  matrixBase64,
} from '#engine/signing-primitives.js';
import {
  type KeyDocShape as KeyDoc,
  validatedKeyDocument,
} from './key-document.ts';
import { requestCanonical, type SignedRequest } from './request-signature.ts';
import { parseXMatrixHeaders } from './xmatrix.ts';
import { evidenceBytes } from './evidence-base64.ts';

export type RequestEvidence = {
  version: 1;
  origin: string;
  destination: string;
  admitted: number;
  keyId: string;
  key: string;
  request: { method: string; uri: string; authorization: string; body: string };
  acquisition: { doc: KeyDoc; fetched: number; until: number } | null;
};

export class InvalidRequestEvidence extends Error {}
function invalid(): never {
  throw new InvalidRequestEvidence('invalid retained request evidence');
}
function material(raw: string): string {
  return b64encodeStd(matrixBase64(raw, 32));
}

export async function verifyRequestEvidence(
  raw: unknown,
  destination: string,
): Promise<{ evidence: RequestEvidence; request: SignedRequest }> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid();
  const v = raw as Partial<RequestEvidence>;
  if (
    v.version !== 1 || v.destination !== destination ||
    typeof v.origin !== 'string' || !v.origin ||
    typeof v.keyId !== 'string' || !/^ed25519:[A-Za-z0-9_]+$/.test(v.keyId) ||
    !Number.isSafeInteger(v.admitted) || Number(v.admitted) < 0 ||
    typeof v.key !== 'string' || !v.request ||
    typeof v.request !== 'object' ||
    !['method', 'uri', 'authorization', 'body'].every((k) =>
      typeof (v.request as unknown as Record<string, unknown>)[k] === 'string'
    ) ||
    !v.request.method || !v.request.uri.startsWith('/')
  ) invalid();
  const evidence = v as RequestEvidence;
  let body: Uint8Array<ArrayBuffer>;
  try {
    body = evidenceBytes(evidence.request.body);
  } catch {
    invalid();
  }
  let pub: CryptoKey;
  try {
    pub = await importPublicKeyFromRaw(matrixBase64(evidence.key, 32));
  } catch {
    invalid();
  }
  if (isKeyName(evidence.origin)) {
    if (
      evidence.acquisition !== null || evidence.keyId !== 'ed25519:0' ||
      b64encodeStd(b32decode(evidence.origin)!) !== evidence.key
    ) invalid();
  } else {
    const acquired = evidence.acquisition;
    if (
      !acquired || typeof acquired !== 'object' ||
      !Number.isSafeInteger(acquired.fetched) || acquired.fetched < 0 ||
      !Number.isSafeInteger(acquired.until) ||
      acquired.fetched > evidence.admitted ||
      acquired.until < evidence.admitted
    ) invalid();
    const doc = await validatedKeyDocument(evidence.origin, acquired.doc);
    if (
      !doc.verify_keys[evidence.keyId] ||
      material(doc.verify_keys[evidence.keyId].key) !==
        material(evidence.key) ||
      acquired.until >
        Math.min(doc.valid_until_ts, acquired.fetched + 7 * 86400_000)
    ) invalid();
  }
  const request: SignedRequest = { ...evidence.request, body };
  let canonical: string;
  try {
    canonical = requestCanonical(destination, request, evidence.origin);
  } catch {
    invalid();
  }
  for (
    const candidate of parseXMatrixHeaders([evidence.request.authorization])
  ) {
    if (
      candidate.origin !== evidence.origin ||
      candidate.key !== evidence.keyId ||
      (candidate.destination !== null && candidate.destination !== destination)
    ) continue;
    let signature: Uint8Array<ArrayBuffer>;
    try {
      signature = matrixBase64(candidate.signature, 64);
    } catch {
      continue;
    }
    if (
      await crypto.subtle.verify(
        { name: 'Ed25519' },
        pub,
        signature,
        new TextEncoder().encode(canonical),
      )
    ) return { evidence, request };
  }
  invalid();
}
