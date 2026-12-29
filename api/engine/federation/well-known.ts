// Optional discovery, starting at HTTPS and following HTTP(S) redirects. Only
// classified peer outcomes fall back; a local
// CA/configuration fault or caller cancellation is not a cacheable peer miss.
import { config } from '#engine/config.ts';
import { decodeJson, objectOf, stringOf } from '#engine/net/json.ts';
import { fieldList, parameterized, TOKEN } from '#engine/net/fields.ts';
import { http1Request, type Http1Response } from '#engine/net/http1.ts';
import { OutboundAddressRefusal } from '#engine/net/outbound-policy.ts';
import {
  limit,
  protocol,
  recoverableUpstream,
  UpstreamError,
  UpstreamHttpError,
} from '#engine/net/upstream-error.ts';
import { dialNodeTls } from './dial-node-tls.ts';
import { isIpLiteral, splitServerName } from './server-name.ts';

type Answer = { mServer: string | null; maxAgeMs: number | null };
type DiscoveryCache = Map<
  string,
  { answer: Answer; expiresMs: number; failure?: unknown }
>;
const ordinaryCache: DiscoveryCache = new Map();
let guardedCaches = new WeakMap<(ip: string) => void, DiscoveryCache>();
let wellKnownHttpsPortForTests: number | null = null;

export function defaultWellKnownPort(protocol: string): number {
  if (protocol !== 'https:') return 80;
  return wellKnownHttpsPortForTests === null ? 443 : wellKnownHttpsPortForTests;
}

export function setWellKnownPortForTests(port: number | null): void {
  if (
    port !== null &&
    (!Number.isInteger(port) || port < 1 || port > 65535)
  ) {
    throw new RangeError('invalid well-known test port');
  }
  wellKnownHttpsPortForTests = port;
}

export function resetWellKnownCache(): void {
  ordinaryCache.clear();
  guardedCaches = new WeakMap();
}

// Cache-Control is a case-insensitive list, with quoted directive values. A
// malformed/duplicate freshness value is stale, not an invented long lifetime.
function cacheLifetime(
  headers: Headers | null,
  fallback: number,
  maximum: number,
  elapsed: number,
): number {
  if (headers === null) return Math.min(fallback, maximum);
  const cc = headers.get('cache-control');
  const directives = new Map<string, string[]>();
  if (cc !== null) {
    let pieces: string[];
    try {
      pieces = fieldList(cc, 'cache-control');
    } catch (error) {
      if (!(error instanceof UpstreamError) || error.category !== 'protocol') {
        throw error;
      }
      return 0;
    }
    for (const piece of pieces) {
      const directive = piece.replace(/^[ \t]+|[ \t]+$/g, '');
      if (!directive) continue;
      let name: string, value: string;
      if (TOKEN.test(directive)) {
        name = directive.toLowerCase();
        value = '';
      } else {
        try {
          const params =
            parameterized('cache;' + directive, 'cache-control').parameters;
          if (params.size !== 1) return 0;
          const [key, values] = [...params][0];
          if (values.length !== 1) return 0;
          name = key;
          value = values[0];
        } catch (error) {
          // A malformed remote field cannot make discovery fail or cache longer.
          if (!recoverableUpstream(error)) throw error;
          return 0;
        }
      }
      const values = directives.get(name);
      directives.set(name, [...(values === undefined ? [] : values), value]);
    }
  }
  if (directives.has('no-store') || directives.has('no-cache')) return 0;
  const ages = directives.get('max-age');
  let lifetime = Math.min(fallback, maximum);
  if (ages !== undefined) {
    if (ages.length !== 1 || !/^\d+$/.test(ages[0])) return 0;
    lifetime = Math.min(maximum, Number(ages[0]) * 1000);
  }
  const age = headers.get('age');
  if (age !== null && !/^\d+$/.test(age)) return 0;
  const date = headers.get('date');
  const apparentAge = date === null
    ? 0
    : Math.max(0, Date.now() - Date.parse(date));
  return Math.max(
    0,
    lifetime -
      Math.max(
        (age === null ? 0 : Number(age) * 1000) + elapsed,
        Number.isNaN(apparentAge) ? 0 : apparentAge,
      ),
  );
}

export async function wellKnownGet(
  host: string,
  addresses: (host: string) => AsyncIterable<string>,
  caCerts: () => string[],
  signal?: AbortSignal,
  checkAddress?: (ip: string) => void,
): Promise<Answer> {
  signal?.throwIfAborted();
  let cache = ordinaryCache;
  if (checkAddress) {
    const existing = guardedCaches.get(checkAddress);
    cache = existing === undefined ? new Map() : existing;
    guardedCaches.set(checkAddress, cache);
  }
  const hit = cache.get(host);
  if (hit !== undefined && hit.expiresMs > Date.now()) return hit.answer;
  let headers: Headers | null = null, started = Date.now();
  let answer: Answer, failure: unknown;
  const fed = config().federation;
  const maximum = fed.wellknownmaxhours * 3600_000;
  let chainLifetime = Infinity;
  try {
    let url = new URL('https://' + host + '/.well-known/matrix/server');
    for (let hops = 0;; hops++) {
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        protocol('well-known', 'unsupported discovery redirect scheme');
      }
      // Never turn URL user-info into Authorization on a redirected request.
      headers = null;
      const name = splitServerName(url.host);
      const ips = addresses(name.host)[Symbol.asyncIterator]();
      const first = await ips.next();
      if (first.done) protocol('well-known', 'no discovery address');
      checkAddress?.(first.value);
      started = Date.now();
      const request = {
        port: name.port === null
          ? defaultWellKnownPort(url.protocol)
          : name.port,
        hostHeader: url.host,
        method: 'GET',
        path: url.pathname + url.search,
        headers: { Accept: 'application/json' },
        body: null,
        connectMs: fed.connectms,
        timeoutMs: fed.timeoutms,
        maxBytes: fed.maxbytes,
        signal,
        checkAddress,
      };
      let res: Http1Response | undefined;
      if (url.protocol === 'https:') {
        res = await dialNodeTls({
          ...request,
          connectIp: first.value,
          alternatives: (async function* () {
            for (;;) {
              const next = await ips.next();
              if (next.done) break;
              yield { connectIp: next.value, port: request.port };
            }
          })(),
          sni: isIpLiteral(name.host) ? null : name.host,
          trust: { kind: 'ca', caCerts: caCerts() },
        });
      } else {
        let next: IteratorResult<string> = first;
        let failure: unknown;
        while (!next.done) {
          try {
            res = await http1Request({
              ...request,
              connectIp: next.value,
              tls: null,
            });
            break;
          } catch (error) {
            signal?.throwIfAborted();
            if (
              !(error instanceof UpstreamError) ||
              error.category !== 'transport' ||
              error.context.phase !== 'connect'
            ) throw error;
            failure = error;
            next = await ips.next();
          }
        }
        if (res === undefined && failure !== undefined) throw failure;
      }
      if (res === undefined) protocol('well-known', 'no discovery address');
      headers = res.headers;
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        if (hops >= 5) limit('well-known', 'too many discovery redirects');
        const location = headers.get('location');
        if (location === null) {
          protocol('well-known', 'redirect without Location');
        }
        chainLifetime = Math.min(
          chainLifetime,
          cacheLifetime(
            headers,
            fed.wellknownhours * 3600_000,
            maximum,
            Date.now() - started,
          ),
        );
        try {
          url = new URL(location, url);
        } catch (cause) {
          protocol('well-known', 'invalid discovery redirect', cause);
        }
        continue;
      }
      if (res.status !== 200) {
        throw new UpstreamHttpError(res.status, 'well-known');
      }
      const body = objectOf(
        decodeJson(res.body, headers.get('content-type'), 'discovery'),
        'well-known',
      );
      const mServer = stringOf(body['m.server'], 'well-known');
      splitServerName(mServer);
      answer = { mServer, maxAgeMs: null };
      break;
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (
      error instanceof OutboundAddressRefusal ||
      !recoverableUpstream(error, signal)
    ) throw error;
    failure = error;
    answer = { mServer: null, maxAgeMs: null };
  }
  const fallback =
    (failure === undefined ? fed.wellknownhours : fed.wellknownerrorhours) *
    3600_000;
  const effective = Math.min(
    chainLifetime,
    cacheLifetime(headers, fallback, maximum, Date.now() - started),
  );
  answer.maxAgeMs = effective;
  if (effective > 0) {
    cache.set(host, { answer, expiresMs: Date.now() + effective, failure });
  } else cache.delete(host);
  return answer;
}
