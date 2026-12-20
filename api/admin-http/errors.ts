import { AdminHttpError } from '#engine/admin/errors.ts';
import { LinkError } from '#engine/facade/protocol.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { requestFailure } from '#engine/request-diagnostics.ts';
import { AdminError } from '#root/api/admin/protocol.ts';

export { AdminHttpError };

export function adminHeaders(
  headers: Headers,
  cache = 'private, no-store',
): void {
  headers.set('Cache-Control', cache);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'no-referrer');
}

export function adminHttpError(request: Request, error: unknown): Response {
  if (error instanceof AdminHttpError) {
    const { status, code, message, details } = error;
    const headers = new Headers();
    const retry = details?.retryAfterSeconds;
    if (status === 429 && Number.isInteger(retry)) {
      headers.set('Retry-After', String(retry));
    }
    if (status === 426) headers.set('Upgrade', 'websocket');
    return Response.json({ code, message, ...(details && { details }) }, {
      status,
      headers,
    });
  }
  if (
    error instanceof AdminError || error instanceof LinkError ||
    error instanceof MatrixError
  ) {
    if (error.status >= 500) requestFailure(request, error);
    const code = error instanceof MatrixError ? error.errcode : error.code;
    const message = error.status >= 500
      ? 'Internal server error'
      : error.message;
    return Response.json({ code, message }, {
      status: error.status,
    });
  }
  requestFailure(request, error);
  return Response.json({
    code: 'internal_error',
    message: 'Internal server error',
  }, { status: 500 });
}
