import type { App } from '#engine/app.ts';
import { AdminEventBus } from '#engine/admin/events.ts';
import { AdminRemovalRevoker } from '#engine/admin/sessions.ts';
import { AdminWarnings } from '#engine/admin/warnings.ts';
import { config } from '#engine/config.ts';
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
      'events' | 'address' | 'warnings' | 'revocations'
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
  let actualPort = port;
  const handler = createAdminHttpHandler(app, {
    ...deps,
    events,
    revocations,
    warnings,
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
    },
  }, lifetime.wrap('admin-http', handler, unavailable));
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    return closing ??= Promise.all([events.close(), server.shutdown()]).then(
      function drainWarnings() {
        return warnings.settled();
      },
    );
  }
  return { server, close, events, revocations, warnings };
}

function unavailable(): Response {
  const response = Response.json(
    { code: 'unavailable', message: 'Server draining' },
    { status: 503, headers: { Connection: 'close' } },
  );
  adminHeaders(response.headers);
  return response;
}
