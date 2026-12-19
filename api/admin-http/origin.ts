import type { Config } from '#engine/config.ts';
import { AdminHttpError } from './errors.ts';

export function isAllowedOrigin(
  request: Request,
  origin: string | null,
  cfg: Config,
): boolean {
  return origin !== null && origin !== 'null' &&
    (origin === new URL(request.url).origin ||
      cfg.admin.http.origins.includes(origin));
}

export function isWebSocketUpgrade(request: Request): boolean {
  return request.headers.get('Upgrade')?.toLowerCase() === 'websocket';
}

export function enforceOrigin(
  request: Request,
  hasBearer: boolean,
  cfg: Config,
): void {
  const upgrade = isWebSocketUpgrade(request);
  if (!upgrade && ['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
  const origin = request.headers.get('Origin');
  if (
    (origin === null && hasBearer && !upgrade) ||
    isAllowedOrigin(request, origin, cfg)
  ) return;
  throw new AdminHttpError(403, 'origin_not_allowed', 'Origin not allowed');
}
