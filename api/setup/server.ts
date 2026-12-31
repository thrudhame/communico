import {
  dispatchAdminAssets,
  loadAdminAssets,
} from '#root/api/admin-http/assets.ts';
import {
  adminHeaders,
  AdminHttpError,
  adminHttpError,
} from '#root/api/admin-http/errors.ts';
import type { ServerLifetime } from '#root/api/server-lifetime.ts';
import type { App } from '#engine/app.ts';
import { ConfigError, loadConfig } from '#engine/config.ts';
import {
  inspectFreeDiskBytes,
  MEDIA_CACHE_TIERS_GIB,
  suggestMediaCacheBytes,
} from './disk.ts';
import { setupFacade } from './facade.ts';
import { setupHome } from './home.ts';
import { handleSetupRestoreRequest } from './restore.ts';
import {
  formatBrowserUrl,
  initialAdminBindDefault,
  initialAdminPortDefault,
  type InitialSetup,
  setupListenTarget,
} from './state.ts';

type Serve = (
  options: Deno.ServeTcpOptions,
  handler: Deno.ServeHandler<Deno.NetAddr>,
) => Deno.HttpServer<Deno.NetAddr>;

export function listenForSetup(
  target: ReturnType<typeof setupListenTarget>,
  signal: AbortSignal,
  handler: Deno.ServeHandler<Deno.NetAddr>,
  serve: Serve = Deno.serve,
) {
  const { hostname, preferredPort, fallbackPort } = target;
  if (
    !Number.isInteger(preferredPort) || preferredPort < 0 ||
    preferredPort > 65535
  ) {
    throw new ConfigError([
      'COMMUNICO_SETUP_PORT must be an integer from 0 to 65535',
    ]);
  }
  const options = { hostname, port: preferredPort, signal, onListen() {} };
  try {
    return serve(options, handler);
  } catch (error) {
    if (
      !(error instanceof Deno.errors.PermissionDenied) || fallbackPort === null
    ) throw error;
    return serve({ ...options, port: fallbackPort }, handler);
  }
}

type SetupResult = { role: 'home'; app: App } | { role: 'facade' };
const SETUP = '/api/v1/setup/';

const missingAssetsHint =
  'Communico Setup UI is unavailable. From the source checkout, run deno task build:web and restart Communico, or create config/communico.toml (or your COMMUNICO_CONFIG path) to configure it manually.';

function allowAdminHandoff(request: Request, response: Response) {
  const csp = response.headers.get('Content-Security-Policy');
  if (!csp) return;
  const { protocol, hostname } = new URL(request.url);
  if (!/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])$/i.test(hostname)) return;
  response.headers.set(
    'Content-Security-Policy',
    csp.replace(
      "connect-src 'self'",
      `connect-src 'self' ${protocol}//${hostname}:*`,
    ),
  );
}

export async function runSetupMode(
  setup: InitialSetup,
  lifetime: ServerLifetime,
  env = Deno.env.toObject(),
): Promise<SetupResult> {
  const { config, sources } = loadConfig({
    defaultsPath: setup.defaultsPath,
    configPath: null,
    env,
  });
  const recoveryBootstrapCode = Array.from(
    crypto.getRandomValues(new Uint8Array(32)),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');
  console.log(`setup: recovery bootstrap code: ${recoveryBootstrapCode}`);
  const adminBind = initialAdminBindDefault(config, sources, env);
  const bundle = await loadAdminAssets().catch((error: unknown) => {
    console.warn('setup: unable to load Admin UI bundle:', error);
    return null;
  });
  if (!bundle) console.warn(`setup: ${missingAssetsHint}`);
  const assets = Promise.resolve(bundle);
  const initial = Promise.withResolvers<SetupResult>();
  const { freeBytes, suggestedGiB } = suggestMediaCacheBytes(
    inspectFreeDiskBytes(config.store.dir),
  );
  const facade = setupFacade(config, setup, env);
  let busy = false;
  let finished = false;
  let restoredApp: App | undefined;
  const signal = lifetime.controller.signal;
  const target = setupListenTarget(env);
  const listener = listenForSetup(
    target,
    signal,
    async (request, info) => {
      let response: Response;
      try {
        const url = new URL(request.url);
        const method = request.method;
        if (
          !bundle && url.pathname === '/' &&
          (method === 'GET' || method === 'HEAD')
        ) {
          const headers = new Headers({
            'Content-Type': 'text/plain; charset=utf-8',
          });
          adminHeaders(headers);
          return new Response(
            method === 'HEAD' ? null : missingAssetsHint + '\n',
            {
              status: 503,
              headers,
            },
          );
        }
        const asset = dispatchAdminAssets(request, assets);
        if (asset) {
          const result = await asset;
          allowAdminHandoff(request, result);
          return result;
        }
        const route = `${request.method} ${url.pathname}`;
        if (route === `GET ${SETUP}status`) {
          response = Response.json({
            setupRequired: true,
            defaultRole: setup.defaultRole,
            listenPort: listener.addr.port,
            adminPort: initialAdminPortDefault(
              config,
              sources,
              listener.addr.port,
            ),
            ...(adminBind ? { adminBind } : {}),
            disk: { freeBytes, suggestedGiB, tiersGiB: MEDIA_CACHE_TIERS_GIB },
          });
        } else if (
          route === `POST ${SETUP}home` ||
          route === `POST ${SETUP}facade/prepare` ||
          route === `POST ${SETUP}facade/complete` ||
          route === `POST ${SETUP}restore/b2/buckets` ||
          route === `POST ${SETUP}restore/inspect` ||
          route === `POST ${SETUP}restore/apply`
        ) {
          if (request.headers.get('Origin') !== url.origin) {
            throw new AdminHttpError(
              403,
              'origin_not_allowed',
              'Origin not allowed',
            );
          }
          if (busy || finished) {
            throw new AdminHttpError(
              409,
              'setup_busy',
              'Setup is already in progress',
            );
          }
          busy = true;
          try {
            if (route === `POST ${SETUP}home`) {
              const outcome = await setupHome(
                request,
                setup,
                env,
                config.server.maxrequestbytes,
                { hostname: target.hostname, port: listener.addr.port },
              );
              finished = true;
              const complete = () =>
                initial.resolve({ role: 'home', app: outcome.app });
              void info.completed.then(complete, complete);
              response = outcome.response;
            } else if (route.startsWith(`POST ${SETUP}restore/`)) {
              response = await handleSetupRestoreRequest(request, info, {
                setup,
                config,
                env,
                setupAddress: {
                  hostname: target.hostname,
                  port: listener.addr.port,
                },
                recoveryBootstrapCode,
                onRestored: (app) => restoredApp = app,
              });
              if (restoredApp !== undefined) {
                finished = true;
                const app = restoredApp;
                const complete = () => initial.resolve({ role: 'home', app });
                void info.completed.then(complete, complete);
              }
            } else if (route === `POST ${SETUP}facade/prepare`) {
              response = await facade.prepare(request);
            } else {
              response = await facade.complete(request, listener.addr.port);
              finished = true;
              const complete = () => initial.resolve({ role: 'facade' });
              void info.completed.then(complete, complete);
            }
          } finally {
            busy = false;
          }
        } else {
          throw new AdminHttpError(404, 'not_found', 'Unknown setup route');
        }
      } catch (error) {
        response = adminHttpError(request, error);
      }
      adminHeaders(response.headers);
      return response;
    },
  );
  console.log(
    `setup: open ${
      formatBrowserUrl(target.hostname, listener.addr.port)
    } to configure Communico`,
  );
  let disposing: Promise<void> | undefined;
  const disposeFacade = () => disposing ??= facade.dispose();
  let shuttingDown = false;
  function stopSetupOnSignal() {
    if (shuttingDown) return;
    shuttingDown = true;
    void Promise.allSettled([listener.shutdown(), disposeFacade()]).then(
      (results) => {
        let failed = false;
        for (const result of results) {
          if (result.status === 'rejected') {
            failed = true;
            console.error('setup shutdown cleanup failed:', result.reason);
          }
        }
        Deno.exit(failed ? 1 : 0);
      },
    );
  }
  Deno.addSignalListener('SIGINT', stopSetupOnSignal);
  Deno.addSignalListener('SIGTERM', stopSetupOnSignal);
  try {
    return await Promise.race([
      initial.promise,
      listener.finished.then(async () => {
        if (shuttingDown) await new Promise(() => {});
        throw new Error('Setup listener stopped before completion');
      }),
    ]);
  } finally {
    Deno.removeSignalListener('SIGINT', stopSetupOnSignal);
    Deno.removeSignalListener('SIGTERM', stopSetupOnSignal);
    // The successful response has already been sent, including Set-Cookie.
    // Tear down the temporary listener before main binds the live ports.
    await listener.shutdown();
    await disposeFacade();
  }
}
