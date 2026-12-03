import { AcmeProblem } from './acme-wire.ts';

const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;
export function retryAt(value: string | undefined, now: number) {
  if (!value) return;
  if (/^[0-9]+$/.test(value)) {
    const at = now + Number(value) * 1000;
    if (Number.isSafeInteger(at) && at <= 8640000000000000) return at;
    return;
  }
  // HTTP-date allows the two obsolete RFC 9110 forms as well as IMF-fixdate.
  if (
    !/^(?:[A-Z][a-z]{2}, [0-9]{2} [A-Z][a-z]{2} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT|[A-Z][a-z]+, [0-9]{2}-[A-Z][a-z]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT|[A-Z][a-z]{2} [A-Z][a-z]{2} (?: [0-9]|[0-9]{2}) [0-9]{2}:[0-9]{2}:[0-9]{2} [0-9]{4})$/
      .test(value)
  ) return;
  const at = Date.parse(value);
  return Number.isFinite(at) && at >= now ? at : undefined;
}

export const failureDelay = (failures: number) =>
  [MINUTE, 10 * MINUTE, 100 * MINUTE][failures] ?? DAY;

// Call only for the POST-as-GET of a stored order URL. The POST provenance
// excludes failures from nonce acquisition inside the same operation.
export function isMissingOrderResponse(error: unknown): error is AcmeProblem {
  return error instanceof AcmeProblem && error.method === 'POST' &&
    error.status === 404 &&
    (error.code === 'malformed' || error.code === 'server');
}

export function ariFailurePoll(
  error: unknown,
  now: number,
  due: number,
  expires: number,
) {
  const retry = error instanceof AcmeProblem
    ? retryAt(error.retry, now)
    : undefined;
  if (error instanceof AcmeProblem) {
    if (
      error.status === 429 || error.code === 'rateLimited' ||
      error.code === 'userActionRequired'
    ) throw error;
    if (error.status === 503) {
      if (retry !== undefined) throw error;
      // ARI is unavailable, not issuance. Keep the applicable renewal date;
      // after it arrives, don't poll again before the old certificate expires.
      return due > now ? due : expires;
    }
  }
  return retry ?? now + 3600000;
}

export function rfc3339(value: unknown) {
  if (typeof value !== 'string') return;
  const parts =
    /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/
      .exec(value);
  if (!parts) return;
  const [, y, m, d, hh, mm, ss] = parts.map(Number);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const max =
    [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  const ms = Date.parse(value);
  if (
    d >= 1 && d <= max && hh < 24 && mm < 60 && ss < 60 && Number.isFinite(ms)
  ) return ms;
}
