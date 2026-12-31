import type { App } from '#engine/app.ts';
import { signInAdmin } from '#engine/admin/auth.ts';
import type { AdminEventBus } from '#engine/admin/events.ts';
import type { LoginRateLimiter } from '#engine/admin/login-rate.ts';
import type { AdminLogBuffer } from '#engine/admin/logs.ts';
import type { AdminWarnings } from '#engine/admin/warnings.ts';
import type { AutomatedBackupRuntime } from '#engine/backup/automated/runtime.ts';
import {
  type AdminAuthentication,
  type AdminRemovalRevoker,
  authenticateAdminSession,
  listAdminSessions,
  revokeAdminSession,
} from '#engine/admin/sessions.ts';
import { config } from '#engine/config.ts';
import type { HomeTlsAdmin } from '#root/api/admin/facade-tls.ts';
import type { AdminAssets } from './assets.ts';
import {
  buildSessionCookie,
  clearSetupCookie,
  extractSessionToken,
} from './auth.ts';
import { AdminHttpError } from './errors.ts';
import { upgradeAdminEvents } from './events.ts';
import { decodePathPart, readAdminBody } from './input.ts';
import { isAllowedOrigin, isWebSocketUpgrade } from './origin.ts';
import { backupRoutes } from './routes-backups.ts';
import { dispatchConfigRoute } from './routes-config.ts';

export type AdminHttpDependencies = {
  events: AdminEventBus;
  version: string;
  now?: () => number;
  tls?: HomeTlsAdmin;
  address?: () => { bind: string; port: number };
  warnings?: AdminWarnings;
  logs?: AdminLogBuffer;
  backups?: AutomatedBackupRuntime;
  b2Fetch?: typeof fetch;
  assets?: Promise<AdminAssets | null>;
  revocations?: Pick<
    AdminRemovalRevoker,
    'pendingRemovedAtMs' | 'revision' | 'trackIssuance'
  >;
};

export type RouteContext = {
  app: App;
  deps: AdminHttpDependencies;
  limiter: LoginRateLimiter;
  request: Request;
  transport: Request;
  address: string;
  warnings: AdminWarnings;
  operator(request: Request, actorUserId: string): Promise<Response | null>;
};

const API = '/api/v1';

export async function dispatchAdminRoute(ctx: RouteContext): Promise<Response> {
  const { app, deps, request } = ctx;
  const pathname = new URL(request.url).pathname;
  const route = `${request.method} ${pathname}`;
  if (route === `GET ${API}/setup/status`) return liveSetupStatus(request);
  const signIn = config().admin.users.length > 0 ? 'login' : 'disabled';
  const identity = { version: deps.version, serverName: app.tenant.serverName };
  if (route === `GET ${API}/discovery`) {
    return Response.json({
      product: 'communico',
      apiVersion: 1,
      features: [
        'sessions',
        'events',
        'status',
        'rooms',
        'reports',
        'federation',
        'facade',
        'config',
        'warnings',
        'users',
        'storage',
        ...(deps.backups ? ['backups'] : []),
        'logs',
      ],
      role: 'home',
      originAllowed: isAllowedOrigin(
        request,
        request.headers.get('Origin'),
        config(),
      ),
      signIn,
      ...identity,
    }, { headers: { 'Cache-Control': 'no-store' } });
  }
  if (route === `POST ${API}/session`) return await login(ctx);

  const token = extractSessionToken(request);
  const auth = await authenticate(ctx, token);
  if (route === `GET ${API}/session`) {
    return Response.json(
      auth
        ? { authenticated: true, ...auth, ...identity }
        : { authenticated: false, signIn, ...identity },
    );
  }
  if (!token || !auth) {
    throw new AdminHttpError(401, 'unauthenticated', 'Sign in required');
  }
  return await authenticatedRoute(ctx, auth, token, pathname, route);
}

function liveSetupStatus(request: Request): Response {
  const headers = new Headers({ Vary: 'Origin' });
  const origin = request.headers.get('Origin');
  const source = origin && URL.parse(origin);
  const target = new URL(request.url);
  // Setup and Admin HTTP can use different ports. This public status has no
  // credentials or configuration and is readable only from the same host.
  if (
    source && source.origin === origin && source.protocol === target.protocol &&
    source.hostname === target.hostname
  ) headers.set('Access-Control-Allow-Origin', origin!);
  return Response.json({ setupRequired: false }, { headers });
}

function authenticate(ctx: RouteContext, token: string | null, touch = true) {
  return token
    ? authenticateAdminSession(
      ctx.app.server,
      ctx.app.tenant,
      token,
      (ctx.deps.now ?? Date.now)(),
      config,
      { touch, revocations: ctx.deps.revocations },
    )
    : null;
}

async function login(ctx: RouteContext): Promise<Response> {
  const { app, deps, request, address, limiter } = ctx;
  const body = await readAdminBody(request, [
    'username',
    'password',
    'deviceName',
    'use',
  ]);
  const { username, password, deviceName = '', use = 'cookie' } = body;
  if (
    typeof username !== 'string' || typeof password !== 'string' ||
    typeof deviceName !== 'string' || (use !== 'cookie' && use !== 'bearer')
  ) {
    throw new AdminHttpError(400, 'invalid_body', 'Invalid sign-in fields');
  }
  const nowMs = (deps.now ?? Date.now)();
  const { user, session, token } = await limiter.attempt(
    address,
    nowMs,
    () =>
      signInAdmin(app, {
        username,
        password,
        deviceName,
        userAgent: request.headers.get('User-Agent') ?? '',
        nowMs,
      }, deps.revocations),
  );
  if (use === 'bearer') {
    return Response.json({ user, session, token }, { status: 201 });
  }
  const ttlSeconds = Math.floor(
    (session.expiresAtMs - session.createdAtMs) / 1000,
  );
  const response = Response.json({ user, session }, {
    status: 201,
    headers: { 'Set-Cookie': buildSessionCookie(request, token, ttlSeconds) },
  });
  clearSetupCookie(request, response.headers);
  return response;
}

async function authenticatedRoute(
  ctx: RouteContext,
  auth: AdminAuthentication,
  token: string,
  pathname: string,
  route: string,
): Promise<Response> {
  const { app, deps, request, transport } = ctx;
  const userId = auth.user.userId;
  if (route === `DELETE ${API}/session`) {
    await readAdminBody(request, []);
    await revokeAdminSession(app.server, auth.session.id, userId);
    deps.events.revokeSession(auth.session.id);
    const response = new Response(null, {
      status: 204,
      headers: { 'Set-Cookie': buildSessionCookie(request, '', 0) },
    });
    clearSetupCookie(request, response.headers);
    return response;
  }
  if (route === `GET ${API}/sessions`) {
    return Response.json({
      sessions: await listAdminSessions(
        app.server,
        userId,
        (deps.now ?? Date.now)(),
      ),
    });
  }
  const target = /^\/api\/v1\/sessions\/([^/]+)$/.exec(pathname);
  if (request.method === 'DELETE' && target) {
    await readAdminBody(request, []);
    const id = decodePathPart(target[1]);
    if (!await revokeAdminSession(app.server, id, userId)) {
      throw new AdminHttpError(404, 'not_found', 'Session not found');
    }
    deps.events.revokeSession(id);
    return new Response(null, { status: 204 });
  }
  if (route === `GET ${API}/events`) {
    if (!isWebSocketUpgrade(request)) {
      throw new AdminHttpError(
        426,
        'upgrade_required',
        'WebSocket upgrade required',
      );
    }
    if (request.signal.aborted) {
      throw new AdminHttpError(503, 'unavailable', 'Server draining');
    }
    return upgradeAdminEvents(
      transport,
      deps.events,
      auth,
      async function isCurrent() {
        const current = await authenticate(ctx, token, false);
        return current?.session.id === auth.session.id;
      },
    );
  }
  const result =
    await backupRoutes(app, deps, request, pathname, ctx.address) ??
      await dispatchConfigRoute(
        request,
        pathname,
        userId,
        ctx.warnings,
        deps.events,
        deps.now ?? Date.now,
      ) ?? await ctx.operator(request, userId);
  if (result) return result;
  throw new AdminHttpError(404, 'not_found', 'Unknown admin route');
}
