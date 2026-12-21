const SESSION_COOKIE = 'communico_admin_session=';
const SETUP_COOKIE = 'communico_admin=';

export function extractBearer(request: Request): string | null {
  return request.headers.get('Authorization')?.match(/^Bearer ([^\s]+)$/i)
    ?.[1] ?? null;
}

export function extractSessionToken(request: Request): string | null {
  if (request.headers.has('Authorization')) return extractBearer(request);
  return readCookie(request, SETUP_COOKIE) ||
    readCookie(request, SESSION_COOKIE);
}

function readCookie(request: Request, name: string): string | null {
  const cookie = (request.headers.get('Cookie') ?? '').split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(name));
  return cookie?.slice(name.length) || null;
}

export function buildSessionCookie(
  request: Request,
  token: string,
  maxAgeSeconds: number,
): string {
  return formatCookie(request, SESSION_COOKIE, token, maxAgeSeconds);
}

export function buildSetupCookie(
  request: Request,
  token: string,
  maxAgeSeconds: number,
): string {
  return formatCookie(request, SETUP_COOKIE, token, maxAgeSeconds);
}

export function clearSetupCookie(request: Request, headers: Headers): void {
  if (readCookie(request, SETUP_COOKIE)) {
    headers.append('Set-Cookie', buildSetupCookie(request, '', 0));
  }
}

function formatCookie(
  request: Request,
  name: string,
  token: string,
  maxAgeSeconds: number,
): string {
  const origin = request.headers.get('Origin');
  // Origin has already been validated against request.url.origin or admin.http.origins.
  const secure = new URL(request.url).protocol === 'https:' ||
      (origin !== null && origin.startsWith('https://'))
    ? '; Secure'
    : '';
  return `${name}${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}${secure}`;
}
