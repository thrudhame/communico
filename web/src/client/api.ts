import {
  AdminRequestError,
  decodeError,
  retryAfter,
} from '../protocol/errors.ts';
import type { AdminRoutes } from '../protocol/types.ts';

export const adminApiPath = '/api/v1';
export const adminEventsPath = `${adminApiPath}/events`;
type HttpRoute = Exclude<keyof AdminRoutes, 'GET /events'>;
type RequestInput = {
  params?: Readonly<Record<string, string | number>>;
  query?: Readonly<Record<string, string | number | boolean | undefined>>;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
};
type Input<R extends HttpRoute> = AdminRoutes[R]['input'] & {
  signal?: AbortSignal;
};

export type AdminApi = ReturnType<typeof createAdminApi>;

/** The transport adapter may resolve the path under a same-origin proxy mount. */
export type AdminFetch = (path: string, init: RequestInit) => Promise<Response>;

export function createAdminApi(
  fetchRequest: AdminFetch,
  now: () => number = Date.now,
) {
  const unauthorized = new Set<() => void>();
  let sessionEpoch = 0;

  function onUnauthorized(listener: () => void) {
    unauthorized.add(listener);
    return function unsubscribe() {
      unauthorized.delete(listener);
    };
  }

  function sessionChanged() {
    sessionEpoch++;
  }

  async function request<R extends HttpRoute>(
    route: R,
    ...args: Record<never, never> extends AdminRoutes[R]['input']
      ? [input?: Input<R>]
      : [input: Input<R>]
  ): Promise<AdminRoutes[R]['response']> {
    const epoch = sessionEpoch;
    const { params, query, body, headers, signal } =
      (args[0] ?? {}) as RequestInput;
    const [method, pattern] = route.split(' ');
    const path = pattern.replace(/:([a-zA-Z]+)/g, function pathPart(_, name) {
      const value = String(params?.[name] ?? '');
      if (!value || value === '.' || value === '..') {
        throw new TypeError(`Invalid admin route parameter: ${name}`);
      }
      return encodeURIComponent(value);
    });
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) search.set(key, String(value));
    }
    const hasBody = body !== undefined;
    const response = await fetchRequest(
      `${adminApiPath}${path}${search.size ? '?' + search.toString() : ''}`,
      {
        method,
        credentials: 'same-origin',
        mode: 'same-origin',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          ...(hasBody && { 'Content-Type': 'application/json' }),
          ...headers,
        },
        body: hasBody ? JSON.stringify(body) : undefined,
        signal,
      },
    );
    if (!response.ok) {
      if (
        response.status === 401 && route !== 'POST /session' &&
        epoch === sessionEpoch
      ) {
        sessionChanged();
        for (const listener of unauthorized) listener();
      }
      // A draining server or reverse proxy may not return the API envelope.
      const envelope = decodeError(
        await response.json().catch(function absentEnvelope() {
          signal?.throwIfAborted();
          return undefined;
        }),
        response.status,
      );
      throw new AdminRequestError(
        response.status,
        envelope,
        retryAfter(response.headers.get('Retry-After'), now()),
      );
    }
    return response.status === 204 ? undefined : await response.json();
  }

  function status(signal?: AbortSignal) {
    return request('GET /status', { signal });
  }

  function storage(signal?: AbortSignal) {
    return request('GET /storage', { signal });
  }

  return { request, onUnauthorized, sessionChanged, status, storage };
}
