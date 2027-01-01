import { canonicalJson } from '#engine/canonical-json.ts';
import { objectOf, stringOf } from '#engine/net/json.ts';
import { protocol } from '#engine/net/upstream-error.ts';
import { transactionEnvelope } from './peer-json.ts';

/** Transport-independent mismatch; the HTTP owner preserves its Matrix 403. */
export class TransactionOriginMismatch extends Error {}

export class TransactionTargetError extends Error {}

const SEND_PREFIX = '/_matrix/federation/v1/send/';

/** Only outbound callers choose an encoding. Keep the direct sender's bytes for
 * valid IDs, but never produce an empty or URL-normalized dot-segment target. */
export function transactionTarget(txnId: string): string {
  if (typeof txnId !== 'string' || !txnId || txnId === '.' || txnId === '..') {
    throw new TransactionTargetError('invalid transaction ID');
  }
  try {
    return SEND_PREFIX + encodeURIComponent(txnId);
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    throw new TransactionTargetError('transaction ID cannot be URI encoded');
  }
}

/** Inbound peers choose their own spelling. Validate one encoded path segment,
 * decode it once, and leave the received target (including query) untouched for
 * signature and replay authentication. Do not pass it through URL normalization. */
export function assertTransactionTarget(
  method: string,
  uri: string,
  txnId: string,
): void {
  const path = uri.split('?')[0];
  if (
    method !== 'PUT' || !txnId || !path.startsWith(SEND_PREFIX) ||
    uri.includes('#')
  ) throw new TransactionTargetError('request is not this Matrix transaction');
  const segment = path.slice(SEND_PREFIX.length);
  if (!/^(?:[A-Za-z0-9._~!$&'()*+,;=:@-]|%[0-9A-Fa-f]{2})+$/.test(segment)) {
    throw new TransactionTargetError('invalid encoded transaction segment');
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    throw new TransactionTargetError('invalid transaction URI encoding');
  }
  if (decoded !== txnId || decoded === '.' || decoded === '..') {
    throw new TransactionTargetError(
      'request transaction ID differs or is unstable',
    );
  }
}

// Full request authentication still covers the timestamp. After authentication
// and envelope validation, only that compose-time metadata is absent from the
// replay comparison: stock senders may restamp an otherwise identical retry.
export function transactionReplayCanonical(canonicalRequest: string): string {
  const request = JSON.parse(canonicalRequest);
  delete request.content.origin_server_ts;
  return canonicalJson(request);
}

export function transactionRequest(value: unknown, origin: string) {
  const raw = objectOf(value, 'transaction');
  if (stringOf(raw.origin, 'transaction') !== origin) {
    throw new TransactionOriginMismatch(
      'transaction origin does not match the authenticated server',
    );
  }
  const timestamp = raw.origin_server_ts;
  if (
    typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp) ||
    timestamp < 0
  ) {
    protocol(
      'transaction',
      'expected nonnegative origin_server_ts safe integer',
    );
  }
  const { pdus, edus } = transactionEnvelope(raw);
  return { timestamp, pdus, edus };
}
