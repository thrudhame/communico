import { CommonsError } from '#engine/commons/errors.ts';
import {
  boundedBytes,
  configuration,
  failure,
  PRIVATE_PREFIX,
  requestTarget,
} from './protocol.ts';
import type { Bindings, Config } from './runtime.ts';

export type ClientCertificate = {
  certPresented?: string;
  certVerified?: string;
  certRevoked?: string;
  certFingerprintSHA256?: string;
};
export function enrolledCertificate(
  config: Config,
  certificate: ClientCertificate | undefined,
): boolean {
  return certificate?.certPresented === '1' &&
    certificate.certVerified === 'SUCCESS' &&
    certificate.certRevoked === '0' &&
    typeof certificate.certFingerprintSHA256 === 'string' &&
    certificate.certFingerprintSHA256.toLowerCase() === config.pin;
}
export async function route(
  request: Request,
  env: Bindings,
  privateIdentity: (config: Config, request: Request) => boolean,
): Promise<Response> {
  try {
    const config = configuration(env);
    const url = new URL(request.url);
    if (url.protocol !== 'https:' || url.port) {
      throw new CommonsError(400, 'M_BAD_JSON', 'HTTPS port 443 required');
    }
    if (
      url.hostname === config.server && request.method === 'GET' &&
      url.pathname === '/.well-known/matrix/server' && !url.search
    ) return Response.json({ 'm.server': config.federationHost + ':443' });
    let operation: string;
    let body: Uint8Array<ArrayBuffer> | undefined;
    const headers = new Headers({
      'x-commons-generation': config.generation,
    });
    if (url.pathname.startsWith(PRIVATE_PREFIX)) {
      if (
        url.hostname !== config.privateHost || !privateIdentity(config, request)
      ) throw new CommonsError(403, 'M_FORBIDDEN', 'Home identity required');
      operation = url.pathname.slice(PRIVATE_PREFIX.length);
      const getStatus = operation === 'status' && request.method === 'GET';
      if (
        (!getStatus && request.method !== 'POST') || url.search ||
        ![
          'publish',
          'submit',
          'resume',
          'result',
          'settle',
          'pull',
          'ack',
          'status',
        ]
          .includes(operation)
      ) throw new CommonsError(404, 'M_NOT_FOUND', 'unknown private route');
      body = getStatus
        ? new TextEncoder().encode(JSON.stringify({
          generation: request.headers.get('x-commons-generation'),
        }))
        : await boundedBytes(request, config.limits.private);
    } else if (
      url.hostname === config.federationHost && request.method === 'GET' &&
      url.pathname === '/_matrix/key/v2/server' && !url.search
    ) {
      operation = 'key';
    } else if (
      url.hostname === config.federationHost && request.method === 'PUT' &&
      url.pathname.startsWith('/_matrix/federation/v1/send/')
    ) {
      operation = 'admit';
      const segment = url.pathname.slice('/_matrix/federation/v1/send/'.length);
      if (!segment || segment.includes('/')) {
        throw new CommonsError(400, 'M_BAD_JSON', 'invalid transaction target');
      }
      let txn: string;
      try {
        txn = decodeURIComponent(segment);
      } catch {
        throw new CommonsError(
          400,
          'M_BAD_JSON',
          'invalid transaction encoding',
        );
      }
      headers.set('x-commons-txn', encodeURIComponent(txn));
      headers.set('x-commons-target', requestTarget(request.url));
      const authorization = request.headers.get('authorization');
      if (authorization !== null) headers.set('authorization', authorization);
      body = await boundedBytes(request, config.limits.transaction);
    } else {
      throw new CommonsError(404, 'M_NOT_FOUND', 'unknown public route');
    }
    headers.set('x-commons-operation', operation);
    // No caller routing/identity headers reach the private stub. The object name
    // is the configured logical server, never the public Host or incarnation.
    const stub = env.COMMONS.get(env.COMMONS.idFromName(config.server));
    return await stub.fetch(
      new Request('https://commons.internal/', {
        method: 'POST',
        headers,
        body,
      }),
    );
  } catch (error) {
    return failure(error);
  }
}
