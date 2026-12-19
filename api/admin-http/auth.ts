const SESSION_COOKIE = 'communico_admin_session=';

export function extractBearer(request: Request): string | null {
  return request.headers.get('Authorization')?.match(/^Bearer ([^\s]+)$/i)
    ?.[1] ?? null;
}

export function extractSessionToken(request: Request): string | null {
  if (request.headers.has('Authorization')) return extractBearer(request);
  const cookie = (request.headers.get('Cookie') ?? '').split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(SESSION_COOKIE));
  return cookie?.slice(SESSION_COOKIE.length) || null;
}

export function buildSessionCookie(
  request: Request,
  token: string,
  maxAgeSeconds: number,
): string {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}${secure}`;
}
