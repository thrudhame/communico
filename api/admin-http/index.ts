import type { App } from '#engine/app.ts';
import { LoginRateLimiter } from '#engine/admin/login-rate.ts';
import { AdminWarnings } from '#engine/admin/warnings.ts';
import { config } from '#engine/config.ts';
import { extractBearer } from './auth.ts';
import { adminHeaders, adminHttpError } from './errors.ts';
import { enforceOrigin } from './origin.ts';
import { type AdminHttpDependencies, dispatchAdminRoute } from './routes.ts';
import { operatorRoutes } from './routes-ops.ts';

export function createAdminHttpHandler(app: App, deps: AdminHttpDependencies) {
  const limiter = new LoginRateLimiter();
  const warnings = deps.warnings ?? new AdminWarnings(app.server, config());
  const operator = operatorRoutes(app, deps);
  return async function adminHttpHandler(
    request: Request,
    info?: Deno.ServeHandlerInfo,
    transport = request,
  ): Promise<Response> {
    let response: Response;
    try {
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
    adminHeaders(
      response.headers,
      response.headers.get('Cache-Control') ?? undefined,
    );
    return response;
  };
}

function remoteAddress(info?: Deno.ServeHandlerInfo): string {
  if (!info) return 'unknown';
  const address = info.remoteAddr;
  // Use the transport's peer, not client-supplied forwarding headers.
  return 'hostname' in address ? address.hostname : 'unknown';
}
