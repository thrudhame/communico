import type { App } from '#engine/app.ts';
import { LoginRateLimiter } from '#engine/admin/login-rate.ts';
import { AdminLogBuffer } from '#engine/admin/logs.ts';
import { AdminWarnings } from '#engine/admin/warnings.ts';
import { config } from '#engine/config.ts';
import { dispatchAdminAssets } from './assets.ts';
import { extractBearer } from './auth.ts';
import { adminHeaders, adminHttpError } from './errors.ts';
import { enforceOrigin } from './origin.ts';
import { type AdminHttpDependencies, dispatchAdminRoute } from './routes.ts';
import { operatorRoutes } from './routes-ops.ts';

export function createAdminHttpHandler(app: App, deps: AdminHttpDependencies) {
  const limiter = new LoginRateLimiter();
  const warnings = deps.warnings ?? new AdminWarnings(app.server, config());
  const logs = deps.logs ?? new AdminLogBuffer();
  const operator = operatorRoutes(app, { ...deps, logs });
  return async function adminHttpHandler(
    request: Request,
    info?: Deno.ServeHandlerInfo,
    transport = request,
  ): Promise<Response> {
    let response: Response;
    try {
      const asset = dispatchAdminAssets(request, deps.assets);
      if (asset) return await asset;
      enforceOrigin(request, extractBearer(request) !== null, config());
      response = await dispatchAdminRoute({
        app,
        deps,
        limiter,
        request,
        transport,
        address: remoteAddress(info),
        warnings,
        operator,
      });
    } catch (error) {
      response = adminHttpError(request, error);
    }
    recordSessionNotice(logs, request, response.status, deps.now ?? Date.now);
    adminHeaders(
      response.headers,
      response.headers.get('Cache-Control') ?? undefined,
    );
    return response;
  };
}

function recordSessionNotice(
  logs: AdminLogBuffer,
  request: Request,
  status: number,
  now: () => number,
): void {
  if (request.method !== 'POST' && request.method !== 'DELETE') return;
  if (new URL(request.url).pathname !== '/api/v1/session') return;
  if (request.method === 'POST') {
    logs.record(status === 201 ? 'signIn' : 'signInRejected', now());
  } else {
    logs.record(status === 204 ? 'signOut' : 'signOutRejected', now());
  }
}

function remoteAddress(info?: Deno.ServeHandlerInfo): string {
  if (!info) return 'unknown';
  const address = info.remoteAddr;
  // Use the transport's peer, not client-supplied forwarding headers.
  return 'hostname' in address ? address.hostname : 'unknown';
}
