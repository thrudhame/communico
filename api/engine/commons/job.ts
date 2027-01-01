import { canonicalJson } from '#engine/canonical-json.ts';
import type { Signer } from '#engine/room/signer.ts';
import {
  type SignedRequest,
  signFederationRequest,
} from '#engine/federation/request-signature.ts';
import { parseXMatrixHeaders } from '#engine/federation/xmatrix.ts';
import {
  TransactionOriginMismatch,
  transactionRequest,
  transactionTarget as outboundTransactionTarget,
  TransactionTargetError,
} from '#engine/federation/transaction-request.ts';
import { UpstreamError } from '#engine/net/upstream-error.ts';
import { badRequest } from './errors.ts';

export type SignedJob = {
  kind: 'commons-signed-job';
  version: 1;
  origin: string;
  destination: string;
  txnId: string;
  method: 'PUT';
  uri: string;
  body: string;
  authorization: string;
};

/** Commons' typed error boundary around the shared direct-sender builder. */
export function transactionTarget(txnId: string): string {
  try {
    return outboundTransactionTarget(txnId);
  } catch (error) {
    if (error instanceof TransactionTargetError) badRequest(error.message);
    throw error;
  }
}

export function jobRequest(job: SignedJob): SignedRequest {
  return {
    method: job.method,
    uri: job.uri,
    authorization: job.authorization,
    body: new TextEncoder().encode(job.body),
  };
}

export async function sha256(value: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)),
  );
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Exact handoff identity includes body whitespace and Authorization, unlike
 * the receiver's authenticated, timestamp-tolerant Matrix replay identity. */
export function signedJobDigest(job: SignedJob): Promise<string> {
  return sha256(canonicalJson(job));
}

export function validateSignedJob(raw: unknown, origin: string): SignedJob {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    badRequest('invalid signed job');
  }
  const job = raw as SignedJob;
  if (
    job.kind !== 'commons-signed-job' || job.version !== 1 ||
    job.origin !== origin || job.method !== 'PUT' ||
    !['origin', 'destination', 'txnId', 'uri', 'body', 'authorization'].every(
      (key) => typeof (raw as Record<string, unknown>)[key] === 'string',
    ) || !job.destination || job.uri !== transactionTarget(job.txnId) ||
    !parseXMatrixHeaders([job.authorization]).some((candidate) =>
      candidate.origin === origin &&
      candidate.destination === job.destination
    )
  ) badRequest('invalid signed transaction job');
  try {
    transactionRequest(JSON.parse(job.body), origin);
  } catch (error) {
    if (
      error instanceof SyntaxError || error instanceof UpstreamError ||
      error instanceof TransactionOriginMismatch
    ) badRequest('invalid signed transaction body');
    throw error;
  }
  // Return only protocol fields, never arbitrary URLs, private keys or extras.
  return {
    kind: job.kind,
    version: job.version,
    origin: job.origin,
    destination: job.destination,
    txnId: job.txnId,
    method: job.method,
    uri: job.uri,
    body: job.body,
    authorization: job.authorization,
  };
}

export async function createSignedJob(
  signer: Signer,
  envelope: { destination: string; txnId: string; body: string },
  signal?: AbortSignal,
): Promise<SignedJob> {
  const { destination, txnId, body } = envelope;
  const origin = signer.serverName;
  const uri = transactionTarget(txnId);
  const authorization = await signFederationRequest(signer, {
    method: 'PUT',
    uri,
    destination,
    body: new TextEncoder().encode(body),
  }, signal);
  return validateSignedJob({
    kind: 'commons-signed-job',
    version: 1,
    origin,
    destination,
    txnId,
    body,
    method: 'PUT',
    uri,
    authorization,
  }, origin);
}
