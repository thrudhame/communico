import { config } from '#engine/config.ts';
import type { startHomeLinks } from '#engine/facade/home.ts';
import type { TlsObservation } from './admin/facade-tls.ts';
import { ManagedHttps } from './managed-https.ts';
import { followManagedMaterial } from './managed-serving.ts';

export function isLanMatrixRoute(path: string): boolean {
  return path === '/.well-known/matrix/client' ||
    path.startsWith('/_matrix/client/') ||
    path.startsWith('/_matrix/media/');
}

export function lanMatrixHandler(
  matrix: Deno.ServeHandler<Deno.NetAddr>,
): Deno.ServeHandler<Deno.NetAddr> {
  return function handleLanMatrix(request, info) {
    const path = new URL(request.url).pathname;
    // The route owner may decode path segments. Never permit encoded separators
    // or traversal on this narrower listener before dispatch to that owner.
    if (!isLanMatrixRoute(path) || /%(?:25|2e|2f|5c)/i.test(path)) {
      return Response.json({
        errcode: 'M_UNRECOGNIZED',
        error: 'Unrecognized request',
      }, { status: 404 });
    }
    return matrix(request, info);
  };
}

export function startHomeLanHttps(
  links: Awaited<ReturnType<typeof startHomeLinks>>,
  matrix: Deno.ServeHandler<Deno.NetAddr>,
) {
  const { lanhttps, server } = config();
  const current = links.currentTls;
  if (!lanhttps.bind || !current) return;
  let error: 'bind' | 'drain' | 'material' | undefined;
  function report(cause: typeof error) {
    if (cause === error || (cause === 'material' && error === 'bind')) return;
    error = cause;
    if (cause) console.warn(`home LAN HTTPS: ${cause}`);
  }
  const https = new ManagedHttps(
    [{
      hostname: lanhttps.bind,
      port: lanhttps.port,
    }],
    lanMatrixHandler(matrix),
    server.shutdowngraceseconds,
    report,
  );
  function applied() {
    report(undefined);
  }
  const close = followManagedMaterial(
    https,
    current,
    () => true,
    report,
    applied,
  );
  function status() {
    return { listener: https.status(), error, lanEnabled: true };
  }
  return { status, close };
}

export async function observeHomeLanTls(
  links: { tlsStatus?: () => Promise<TlsObservation> },
  lan: ReturnType<typeof startHomeLanHttps>,
): Promise<TlsObservation> {
  const observed = await links.tlsStatus?.();
  const serving = lan?.status();
  return { ...observed, ...serving, error: serving?.error ?? observed?.error };
}
