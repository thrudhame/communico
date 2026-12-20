export type AdminErrorCode =
  | 'invalid_json'
  | 'invalid_body'
  | 'invalid_path'
  | 'invalid_query'
  | 'invalid_upgrade'
  | 'invalid_config'
  | 'admin_self_lockout'
  | 'invalid_user_id'
  | 'cannot_deactivate_self'
  | 'unauthenticated'
  | 'invalid_credentials'
  | 'origin_not_allowed'
  | 'admin_disabled'
  | 'not_found'
  | 'config_conflict'
  | 'env_overridden'
  | 'user_exists'
  | 'user_deactivated'
  | 'payload_too_large'
  | 'upgrade_required'
  | 'rate_limited'
  | 'internal_error'
  | 'reload_failed'
  | 'unavailable'
  | 'BAD_REQUEST'
  | 'UNAVAILABLE'
  | 'TLS_DISABLED'
  | 'M_INVALID_PARAM'
  | 'M_NOT_FOUND'
  | 'M_UNAVAILABLE'
  | `LINK_${string}`;

export type ErrorEnvelope = {
  // Operator and future server versions may supply additional codes.
  code: AdminErrorCode | (string & Record<never, never>);
  message: string;
  details?: Record<string, unknown>;
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function decodeError(value: unknown, status: number): ErrorEnvelope {
  if (
    isRecord(value) && typeof value.code === 'string' &&
    typeof value.message === 'string'
  ) {
    return {
      code: value.code,
      message: value.message,
      ...(isRecord(value.details) && { details: value.details }),
    };
  }
  return {
    code: 'http_error',
    message: `Admin request failed (HTTP ${status})`,
  };
}

export class AdminRequestError extends Error {
  readonly code: ErrorEnvelope['code'];
  readonly details: ErrorEnvelope['details'];

  constructor(
    readonly status: number,
    { code, message, details }: ErrorEnvelope,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = 'AdminRequestError';
    this.code = code;
    this.details = details;
  }
}

/** Retry-After accepts whole seconds or an HTTP date. */
export function retryAfter(value: string | null, nowMs: number): number | null {
  const text = value?.trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    return Number.isSafeInteger(seconds) ? seconds : null;
  }
  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(text)) return null;
  const until = Date.parse(text);
  return Number.isFinite(until)
    ? Math.max(0, Math.ceil((until - nowMs) / 1000))
    : null;
}
