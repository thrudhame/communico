import { AdminHttpError } from './errors.ts';

const WINDOW_MS = 5 * 60 * 1000;
const MAX_FAILURES = 10;
const MAX_ADDRESSES = 1024;

type Attempts = { until: number; failures: number; pending: number };

export function rateLimitAddressKey(raw: string): string {
  const trimmed = raw.trim().replace(/^\[|\]$/g, '').split('%')[0];
  if (!trimmed.includes(':')) return trimmed || 'unknown';
  const mapped = trimmed.toLowerCase().match(
    /^(?:::(?:ffff:)?|0:0:0:0:0:ffff:)(\d+\.\d+\.\d+\.\d+)$/,
  );
  if (mapped) return mapped[1];
  const expanded = expandIpv6(trimmed);
  if (!expanded) return trimmed;
  return `${expanded.slice(0, 4).join(':')}::/64`;
}

function expandIpv6(address: string): string[] | null {
  const halves = address.toLowerCase().split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const groups = halves.length === 1
    ? left
    : [...left, ...new Array<string>(missing).fill('0'), ...right];
  if (
    groups.length !== 8 ||
    groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))
  ) {
    return null;
  }
  return groups.map((group) => group.padStart(4, '0'));
}

export class LoginRateLimiter {
  readonly #addresses = new Map<string, Attempts>();

  async attempt<T>(
    address: string,
    nowMs: number,
    verify: () => Promise<T>,
  ): Promise<T> {
    const key = rateLimitAddressKey(address);
    const attempts = this.#bucket(key, nowMs);
    if (attempts.failures + attempts.pending >= MAX_FAILURES) {
      throw rateLimited(attempts.until, nowMs);
    }
    // Reserve an attempt before any async DB or password work starts.
    attempts.pending++;
    try {
      return await verify();
    } catch (error) {
      if (
        error instanceof AdminHttpError && error.code === 'invalid_credentials'
      ) {
        attempts.failures++;
      }
      throw error;
    } finally {
      attempts.pending--;
      if (
        attempts.pending === 0 && attempts.failures === 0 &&
        this.#addresses.get(key) === attempts
      ) this.#addresses.delete(key);
    }
  }

  #bucket(address: string, nowMs: number): Attempts {
    const current = this.#addresses.get(address);
    if (current && current.until > nowMs) return current;
    this.#addresses.delete(address);
    if (this.#addresses.size >= MAX_ADDRESSES) {
      for (const [key, attempts] of this.#addresses) {
        if (attempts.until <= nowMs && attempts.pending === 0) {
          this.#addresses.delete(key);
        }
      }
      if (this.#addresses.size >= MAX_ADDRESSES) {
        this.#evictLowestPressure();
      }
    }
    const attempts = { until: nowMs + WINDOW_MS, failures: 0, pending: 0 };
    this.#addresses.set(address, attempts);
    return attempts;
  }

  #evictLowestPressure(): void {
    let victim: string | undefined;
    let victimFailures = Infinity;
    let victimUntil = Infinity;
    for (const [key, attempts] of this.#addresses) {
      if (attempts.pending > 0) continue;
      if (
        attempts.failures < victimFailures ||
        (attempts.failures === victimFailures && attempts.until < victimUntil)
      ) {
        victim = key;
        victimFailures = attempts.failures;
        victimUntil = attempts.until;
      }
    }
    if (victim !== undefined) this.#addresses.delete(victim);
  }
}

function rateLimited(until: number, nowMs: number): AdminHttpError {
  return new AdminHttpError(429, 'rate_limited', 'Too many login attempts', {
    retryAfterSeconds: Math.max(1, Math.ceil((until - nowMs) / 1000)),
  });
}
