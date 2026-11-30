// Push uses the existing TLS socket owner in CA-only mode, never federation
// roster trust. Resolve/check/connect one address identity; do not follow redirects.
import {
  dialNodeTls,
  type DialOpts,
} from '#engine/federation/dial-node-tls.ts';
import { abortable } from '#engine/net/abort.ts';
import { config } from '#engine/config.ts';
import { parseIp } from '#engine/preview/cidr.ts';
import {
  checkedAddresses,
  type ResolveAddresses,
} from '#engine/net/checked-addresses.ts';
import {
  type AddressCheck,
  outboundCheck,
} from '#engine/net/outbound-policy.ts';
import type { Database } from '#engine/store/db.ts';
import { gatewayUrl } from './registration.ts';
import { arrayOf, decodeJson, objectOf, stringOf } from '#engine/net/json.ts';
import {
  limit,
  upstreamDeadline,
  UpstreamHttpError,
} from '#engine/net/upstream-error.ts';

export type GatewayPolicy = {
  checkAddress: AddressCheck;
  caCerts: string[];
  timeoutMs: number;
};
type Deps = {
  resolve?: ResolveAddresses;
  dial?: typeof dialNodeTls;
};

export function gatewayPolicy(server: Database): GatewayPolicy {
  const p = config().push;
  return {
    checkAddress: outboundCheck(server, 'push'),
    caCerts: p.cacerts.map((path) => Deno.readTextFileSync(path)),
    timeoutMs: 10000,
  };
}

/** A verdict is only a bounded, valid HTTP200 rejected array. Transport errors
 * remain retryable work; neither redirects nor arbitrary status codes delete keys. */
export async function sendGateway(
  rawUrl: string,
  payload: unknown,
  signal: AbortSignal,
  policy: GatewayPolicy,
  deps: Deps = {},
): Promise<string[]> {
  const url = gatewayUrl(rawUrl);
  const body = new TextEncoder().encode(JSON.stringify(payload));
  if (body.length > 262144) limit('push', 'push request exceeds 256 KiB');
  const bounded = upstreamDeadline(signal, policy.timeoutMs);
  bounded.throwIfAborted();
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const ips = await checkedAddresses(
    host,
    bounded,
    policy.checkAddress,
    deps.resolve,
  );
  const opts: DialOpts = {
    connectIp: ips[0],
    checkAddress: policy.checkAddress,
    port: url.port ? Number(url.port) : 443,
    sni: parseIp(host) ? null : host,
    hostHeader: url.host,
    trust: { kind: 'ca', caCerts: policy.caCerts },
    method: 'POST',
    path: url.pathname + url.search,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body,
    connectMs: Math.min(5000, policy.timeoutMs),
    timeoutMs: policy.timeoutMs,
    maxBytes: 65536,
    signal: bounded,
  };
  const response = await abortable(
    bounded,
    () => (deps.dial ?? dialNodeTls)(opts),
  );
  if (response.status !== 200) {
    throw new UpstreamHttpError(response.status, 'push');
  }
  const json = objectOf(
    decodeJson(response.body, response.headers.get('content-type')),
    'push',
  );
  return arrayOf(json.rejected, (key) => stringOf(key, 'push'), 'push');
}
