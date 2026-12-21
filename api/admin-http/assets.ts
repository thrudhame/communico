import { extname, join } from '@std/path';
import {
  bundledPath,
  isCompiledBinary,
  resolveAdminDistPath,
} from '#engine/runtime-paths.ts';
import { adminHeaders } from './errors.ts';

const assetPrefix = '/_ui/assets/';
const indexCsp = "default-src 'self'; script-src 'self'; style-src 'self'; " +
  "img-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; " +
  "base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const mimeTypes = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.ico', 'image/vnd.microsoft.icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.wasm', 'application/wasm'],
]);

type Asset = {
  bytes: Uint8Array<ArrayBuffer>;
  etag: string;
  contentType: string;
};
type ManifestEntry = { file: string; assets?: string[]; css?: string[] };
export type AdminAssets = (request: Request, path: string) => Response | null;

function safeAssetPath(path: string): boolean {
  return path.split('/').every((part) =>
    part !== '.' && part !== '..' && /^[a-zA-Z0-9_.-]+$/.test(part)
  );
}

function manifestPaths(manifest: Record<string, ManifestEntry>): Set<string> {
  const paths = new Set<string>();
  for (const entry of Object.values(manifest)) {
    for (
      const file of [entry.file, ...(entry.css ?? []), ...(entry.assets ?? [])]
    ) {
      if (!file.startsWith(assetPrefix.slice(1)) || !safeAssetPath(file)) {
        throw new Error(`Invalid Admin UI asset path: ${file}`);
      }
      paths.add(file);
    }
  }
  return paths;
}

async function readBundleFile(root: string, path: string, embedded: boolean) {
  const file = join(root, path);
  if (
    !safeAssetPath(path) || !(await Deno.lstat(file)).isFile ||
    (!embedded && await Deno.realPath(file) !== file)
  ) {
    throw new Error(`Admin UI bundle entry must be a regular file: ${path}`);
  }
  return await Deno.readFile(file);
}

function matchesEtag(value: string | null, etag: string): boolean {
  return value?.split(',').some(function matches(tag) {
    const candidate = tag.trim();
    return candidate === '*' || candidate === etag || candidate === `W/${etag}`;
  }) ?? false;
}

function serveAsset(request: Request, asset: Asset, cache?: string): Response {
  const { bytes, contentType, etag } = asset;
  const headers = new Headers({ 'Content-Type': contentType, ETag: etag });
  adminHeaders(headers, cache ?? 'public, max-age=31536000, immutable');
  if (matchesEtag(request.headers.get('If-None-Match'), etag)) {
    return new Response(null, { status: 304, headers });
  }
  headers.set('Content-Length', String(bytes.byteLength));
  return new Response(request.method === 'HEAD' ? null : bytes, { headers });
}

function serveIndex(
  request: Request,
  bytes: Uint8Array<ArrayBuffer>,
): Response {
  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(bytes.byteLength),
    'Content-Security-Policy': indexCsp,
  });
  adminHeaders(headers, 'no-store');
  return new Response(request.method === 'HEAD' ? null : bytes, { headers });
}

/** Snapshot the built bundle at listener startup. Request paths never reach the filesystem. */
export async function loadAdminAssets(
  dist = resolveAdminDistPath(Deno.cwd()),
): Promise<AdminAssets | null> {
  const embedded = isCompiledBinary() && dist === bundledPath('web/dist');
  let root: string, manifest: Uint8Array, index: Uint8Array<ArrayBuffer>;
  try {
    root = embedded ? dist : await Deno.realPath(dist);
    manifest = await readBundleFile(root, 'manifest.json', embedded);
    index = await readBundleFile(root, 'index.html', embedded);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
  const paths = manifestPaths(JSON.parse(new TextDecoder().decode(manifest)));
  const favicon = await readBundleFile(root, 'favicon.ico', embedded).catch(
    (error) => {
      if (error instanceof Deno.errors.NotFound) return null;
      throw error;
    },
  );
  if (favicon) paths.add('favicon.ico');
  const assets = new Map<string, Asset>();
  for (const path of paths) {
    const bytes = await readBundleFile(root, path, embedded);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    assets.set(`/${path}`, {
      bytes,
      etag: `"${new Uint8Array(digest).toHex()}"`,
      contentType: mimeTypes.get(extname(path).toLowerCase()) ??
        'application/octet-stream',
    });
  }
  return function serve(request, path) {
    if (path === '/') return serveIndex(request, index);
    const asset = assets.get(path);
    return asset
      ? serveAsset(
        request,
        asset,
        path === '/favicon.ico' ? 'no-cache' : undefined,
      )
      : null;
  };
}

export function dispatchAdminAssets(
  request: Request,
  bundle?: Promise<AdminAssets | null>,
): Promise<Response> | null {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  // Do not percent-decode or resolve dot segments when looking up published paths.
  const path = /^[a-z]+:\/\/[^/?#]+([^?#]*)/i.exec(request.url)?.[1];
  if (
    path !== '/' && path !== '/favicon.ico' && path !== '/_ui/assets' &&
    !path?.startsWith(assetPrefix)
  ) return null;
  return serveAdminPath(request, path, bundle);
}

async function serveAdminPath(
  request: Request,
  path: string,
  bundle?: Promise<AdminAssets | null>,
): Promise<Response> {
  const serve = await bundle;
  const response = serve?.(request, path);
  if (response) return response;

  const headers = new Headers({ 'Content-Type': 'application/json' });
  adminHeaders(headers);
  return request.method === 'HEAD'
    ? new Response(null, { status: 404, headers })
    : Response.json(
      { code: 'not_found', message: 'Unknown admin route' },
      { status: 404, headers },
    );
}
