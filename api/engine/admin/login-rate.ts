import { AdminHttpError } from './errors.ts';

const WINDOW_MS = 5 * 60 * 1000;
const MAX_FAILURES = 10;
const MAX_ADDRESSES = 1024;

type Attempts = { until: number; failures: number; pending: number };

export class LoginRateLimiter {
  readonly #addresses = new Map<string, Attempts>();

  async attempt<T>(
    address: string,
    nowMs: number,
    verify: () => Promise<T>,
  ): Promise<T> {
    const attempts = this.#bucket(address, nowMs);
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
        this.#addresses.get(address) === attempts
      ) this.#addresses.delete(address);
    }
  }

  #bucket(address: string, nowMs: number): Attempts {
    const current = this.#addresses.get(address);
    if (current && current.until > nowMs) return current;
    this.#addresses.delete(address);
    if (this.#addresses.size >= MAX_ADDRESSES) {
      let earliest = Infinity;
      for (const [key, attempts] of this.#addresses) {
        if (attempts.until <= nowMs) this.#addresses.delete(key);
        else earliest = Math.min(earliest, attempts.until);
      }
      if (this.#addresses.size >= MAX_ADDRESSES) {
        throw rateLimited(earliest, nowMs);
      }
    }
    const attempts = { until: nowMs + WINDOW_MS, failures: 0, pending: 0 };
    this.#addresses.set(address, attempts);
    return attempts;
  }
}

function rateLimited(until: number, nowMs: number): AdminHttpError {
  return new AdminHttpError(429, 'rate_limited', 'Too many login attempts', {
    retryAfterSeconds: Math.max(1, Math.ceil((until - nowMs) / 1000)),
  });
}
