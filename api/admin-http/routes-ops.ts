import type { AdminEventBus, AdminEventTopic } from '#engine/admin/events.ts';
import type { App } from '#engine/app.ts';
import { config, configuredTlsProfile } from '#engine/config.ts';
import { LinkError } from '#engine/facade/protocol.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { listReports, resolveReport } from '#engine/server/reports.ts';
import { homeFacadeOperations } from '#root/api/admin/facade.ts';
import {
  type HomeTlsAdmin,
  tlsOperations,
} from '#root/api/admin/facade-tls.ts';
import {
  federationOperations,
  saveOperatorBlock,
  saveOperatorPeer,
} from '#root/api/admin/federation.ts';
import {
  AdminError,
  type Body,
  type Operation,
  text,
} from '#root/api/admin/protocol.ts';
import { roomOperations } from '#root/api/admin/rooms.ts';
import { AdminHttpError } from './errors.ts';
import { decodePathPart, readAdminBody } from './input.ts';

type Query = (params: URLSearchParams) => Body;

type Route = {
  operation: Operation;
  key?: string;
  status?: number;
  query?: Query;
  fields?: readonly string[];
  topic?: AdminEventTopic;
};

type OperatorDependencies = {
  events: AdminEventBus;
  version: string;
  tls?: HomeTlsAdmin;
  address?: () => { bind: string; port: number };
};

export function operatorRoutes(app: App, deps: OperatorDependencies) {
  const rooms = roomOperations(app);
  const federation = federationOperations(app);
  const facade = homeFacadeOperations(app);
  const tls = tlsOperations(
    'home',
    configuredTlsProfile(),
    deps.tls?.tlsStatus,
    deps.tls?.rotateTls,
  );
  const started = performance.now();
  const routes: Record<string, Route> = {
    'GET /status': read(function status() {
      const { bind, port } = deps.address?.() ?? config().admin.http;
      return {
        server: app.tenant.serverName,
        version: deps.version,
        uptimeSeconds: (performance.now() - started) / 1000,
        role: 'home',
        adminHttp: { bind, port },
      };
    }, 'status'),
    'GET /rooms': read(rooms['/v1/rooms/list'], 'rooms', roomsQuery),
    'POST /rooms/:roomId/drop': write(rooms['/v1/rooms/drop'], 'rooms'),
    'POST /rooms/purge': write(
      (body) => rooms['/v1/rooms/purge']({ olderThan: body.olderThanMs }),
      'rooms',
      ['olderThanMs'],
    ),
    'GET /reports': read(
      async function reportPage(body) {
        const page = await listReports(app.server, body);
        return { reports: page.reports, nextAfter: page.next ?? null };
      },
      undefined,
      reportsQuery,
    ),
    'POST /reports/:id/resolve': write(
      (body) =>
        resolveReport(
          app.server,
          decimal(text(body, 'id')),
          body.resolution === undefined ? undefined : text(body, 'resolution'),
        ),
      'reports',
      ['resolution'],
      { key: 'report' },
    ),
    'GET /federation/blocks': read(
      federation['/v1/federation-block/list'],
      'blocks',
    ),
    'POST /federation/blocks': write(
      (body) => saveOperatorBlock(app, body),
      'federation',
      ['pattern', 'note'],
      { key: 'block', status: 201 },
    ),
    'DELETE /federation/blocks/:pattern': write(
      federation['/v1/federation-block/remove'],
      'federation',
    ),
    'GET /federation/peers': read(
      federation['/v1/federation-peer/list'],
      'peers',
    ),
    'POST /federation/peers': write(
      (body) => saveOperatorPeer(app, body),
      'federation',
      ['name', 'trust', 'host', 'port', 'pin', 'note'],
      { key: 'peer', status: 201 },
    ),
    'DELETE /federation/peers/:name': write(
      federation['/v1/federation-peer/remove'],
      'federation',
    ),
    'GET /federation/pending': read(
      federation['/v1/federation-peer/pending'],
      'pending',
    ),
    'POST /federation/pending/:name/approve': write(
      federation['/v1/federation-peer/approve'],
      'federation',
      ['host', 'port'],
    ),
    'POST /federation/pending/:name/reject': write(
      federation['/v1/federation-peer/reject'],
      'federation',
      ['block'],
    ),
    'GET /federation/keys': read(
      federation['/v1/federation-key/list'],
      undefined,
      (params) => pick(params, ['name']),
    ),
    'POST /federation/keys/:name/forget': write(
      federation['/v1/federation-key/forget'],
      'federation',
    ),
    'POST /federation/keys/:name/accept': write(
      federation['/v1/federation-key/accept'],
      'federation',
    ),
    'GET /federation/outbox': read(
      federation['/v1/federation-outbox/list'],
      'outbox',
      (params) => pick(params, ['destination']),
    ),
    'POST /federation/outbox/:destination/retry': write(
      federation['/v1/federation-outbox/retry'],
      'federation',
    ),
    'POST /federation/outbox/:destination/prune': write(
      federation['/v1/federation-outbox/prune'],
      'federation',
    ),
    'GET /facade/status': read(facade['/v1/facade/status'], 'facade'),
    'GET /facade/replication': read(
      facade['/v1/facade/replication'],
      'replication',
      replicationQuery,
    ),
    'GET /facade/conflicts': read(
      facade['/v1/facade/conflicts'],
      'conflicts',
      (params) => pick(params, ['kind', 'localpart', 'roomId', 'type']),
    ),
    'POST /facade/revoke': write(
      (body) => facade['/v1/facade/revoke']({ id: body.pairing }),
      'facade',
      ['pairing'],
    ),
    'GET /facade/tls/status': read(tls['/v1/facade/tls/status'], 'tls'),
    'POST /facade/tls/rotate': write(tls['/v1/facade/tls/rotate'], 'facade'),
  };
  const matchers = Object.entries(routes).map(function matcher([key, route]) {
    const [method, path] = key.split(' ');
    return {
      method,
      route,
      pattern: new URLPattern({ pathname: '/api/v1' + path }),
    };
  });
  return async function dispatchOperator(
    request: Request,
  ): Promise<Response | null> {
    const url = new URL(request.url);
    for (const { method, pattern, route } of matchers) {
      if (request.method !== method) continue;
      const match = pattern.exec({ pathname: url.pathname });
      if (!match) continue;
      const path = Object.fromEntries(
        Object.entries(match.pathname.groups).map(([key, value]) => [
          key,
          decodePathPart(value!),
        ]),
      );
      const body = route.fields
        ? await readAdminBody(request, route.fields)
        : undefined;
      const query = route.query?.(url.searchParams);
      let result: unknown;
      let mutated = false;
      try {
        result = await route.operation({ ...body, ...query, ...path });
        mutated = true;
      } catch (error) {
        // 4xx validation/precondition rejections do not mutate; unexpected
        // failures (e.g., partial rooms/purge I/O failure) may retain progress.
        const clientRejection =
          (error instanceof AdminError && error.status < 500) ||
          (error instanceof LinkError && error.status < 500) ||
          (error instanceof MatrixError && error.status < 500) ||
          (error instanceof AdminHttpError && error.status < 500);
        if (!clientRejection) mutated = true;
        throw error;
      } finally {
        if (mutated && route.topic) deps.events.emit(route.topic);
      }
      return Response.json(
        route.key ? { [route.key]: result ?? null } : result,
        { status: route.status ?? 200 },
      );
    }
    return null;
  };
}

function read(operation: Operation, key?: string, query?: Query): Route {
  return { operation, key, query };
}

function write(
  operation: Operation,
  topic: AdminEventTopic,
  fields: readonly string[] = [],
  reply: { key: string; status?: number } = { key: 'result' },
): Route {
  return { operation, topic, fields, ...reply };
}

function roomsQuery(params: URLSearchParams): Body {
  const value = params.get('purgeable');
  if (value !== null && value !== 'true' && value !== 'false') {
    throw new AdminHttpError(
      400,
      'invalid_query',
      'purgeable must be true or false',
    );
  }
  return { purgeable: value === 'true' };
}

function pick(params: URLSearchParams, keys: readonly string[]): Body {
  const picked: Body = {};
  for (const key of keys) {
    const value = params.get(key);
    if (value !== null) picked[key] = value;
  }
  return picked;
}

function reportsQuery(params: URLSearchParams): Body {
  const from = params.get('after');
  const limit = params.get('limit');
  return {
    ...pick(params, ['kind', 'status']),
    from: from === null ? undefined : decimal(from),
    limit: limit === null ? undefined : decimal(limit),
  };
}

function decimal(value: string): number {
  // The report owner validates the numeric domain, including unsafe integers.
  return /^\d+$/.test(value) ? Number(value) : NaN;
}

function replicationQuery(params: URLSearchParams): Body {
  const scopes = params.get('scopes');
  return scopes === null ? {} : { scopes: scopes.split(',') };
}
