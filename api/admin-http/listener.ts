import type { App } from '#engine/app.ts';
import { AdminEventBus } from '#engine/admin/events.ts';
import { AdminLogBuffer } from '#engine/admin/logs.ts';
import { AdminRemovalRevoker } from '#engine/admin/sessions.ts';
import { AdminWarnings } from '#engine/admin/warnings.ts';
import { config } from '#engine/config.ts';
import { loadAdminAssets } from './assets.ts';
import { adminHeaders } from './errors.ts';
import { createAdminHttpHandler } from './index.ts';
import type { AdminHttpDependencies } from './routes.ts';

type Lifetime = {
  controller: AbortController;
  wrap(
    name: string,
    handler: ReturnType<typeof createAdminHttpHandler>,
    unavailable: () => Response,
  ): Deno.ServeHandler<Deno.NetAddr>;
};

export function startAdminHttp(
  app: App,
  lifetime: Lifetime,
  deps:
    & Omit<
      AdminHttpDependencies,
      'events' | 'address' | 'warnings' | 'logs' | 'revocations' | 'assets'
    >
    & {
      events?: AdminEventBus;
    },
) {
  const cfg = config();
  const { bind, port } = cfg.admin.http;
  if (bind === '') return null;
  if (cfg.server.role !== 'home') {
    throw new Error('admin.http.bind is only supported on home nodes');
  }
  const events = deps.events ?? new AdminEventBus();
  const revocations = new AdminRemovalRevoker(app.server, events);
  const warnings = new AdminWarnings(app.server, cfg);
  const logs = new AdminLogBuffer();
  let actualPort = port;
  const handler = createAdminHttpHandler(app, {
    ...deps,
    backups: deps.backups,
    events,
    revocations,
    warnings,
    logs,
    assets: loadAdminAssets().catch(function unavailableAssets(error: unknown) {
      console.warn('admin-http: unable to load Admin UI bundle:', error);
      return null;
    }),
    address: () => ({ bind, port: actualPort }),
  });
  const server = Deno.serve({
    hostname: bind,
    port,
    signal: lifetime.controller.signal,
    onListen(address) {
      actualPort = address.port;
      const host = bind.includes(':') && !bind.startsWith('[')
        ? `[${bind}]`
        : bind;
      console.log(`admin-http: listening on http://${host}:${actualPort}`);
      logs.record('adminListening');
    },
  }, lifetime.wrap('admin-http', handler, unavailable));
  actualPort = server.addr.port;
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    return closing ??= Promise.all([events.close(), server.shutdown()]).then(
      function drainWarnings() {
        return warnings.settled();
      },
    );
  }
  return {
    server,
    close,
    events,
    revocations,
    warnings,
    logs,
    address: () => ({ bind, port: actualPort }),
  };
}

function unavailable(): Response {
  const response = Response.json(
    { code: 'unavailable', message: 'Server draining' },
    { status: 503, headers: { Connection: 'close' } },
  );
  adminHeaders(response.headers);
  return response;
}
