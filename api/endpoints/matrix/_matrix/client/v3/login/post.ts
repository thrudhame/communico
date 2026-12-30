import { parseJson } from '#engine/operation-body.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { loginUser, loginWithToken } from '#engine/tenant/users.ts';
import { sessionIngress } from '#engine/client/session-ingress.ts';
import type { Context, PathfinderRequest } from '@pathfinder/pathfinder';
import { splitId } from '#engine/ids.ts';
import { ensurePresenceRow } from '#engine/server/ephemeral.ts';
import { decodeLoginRequest } from '#engine/tenant/session-request.ts';

// m.login.password (F1 step 18): argon2id verify against the tenant
// credentials; `identifier.type m.id.user` plus the legacy `user` shape
// (capture rows 1–2). Failures are 403 M_FORBIDDEN (never user-oracle
// details beyond the code).
export default async function (
  request: PathfinderRequest,
  context: Context,
) {
  const decoded = decodeLoginRequest(await parseJson(request));
  const { tenant, server } = sessionIngress(context);
  const { serverName } = tenant;
  const deviceId: string =
    decoded.deviceId !== undefined && decoded.deviceId.length > 0
      ? decoded.deviceId
      : crypto.randomUUID().replaceAll('-', '').slice(0, 10);
  let localpart: string;
  let session: Awaited<ReturnType<typeof loginUser>>;
  if (decoded.type === 'm.login.token') {
    const tokenSession = await loginWithToken(tenant, {
      token: decoded.token,
      deviceId,
      displayName: decoded.displayName,
      refresh: decoded.refresh,
      signal: request._raw.signal,
      now: Date.now(),
    });
    localpart = tokenSession.localpart;
    session = tokenSession;
  } else {
    const rawUser = decoded.user;
    // Full MXID must name this server; bare localparts are accepted and
    // downcased (registration downcases too).
    if (rawUser.startsWith('@')) {
      const parts = splitId(rawUser);
      if (parts.server === null) {
        throw new MatrixError(
          403,
          'M_FORBIDDEN',
          'invalid username or password',
        );
      }
      localpart = parts.localpart.toLowerCase();
      if (parts.server !== serverName) {
        throw new MatrixError(
          403,
          'M_FORBIDDEN',
          'invalid username or password',
        );
      }
    } else {
      localpart = rawUser.toLowerCase();
    }
    session = await loginUser(tenant, {
      localpart,
      deviceId,
      password: decoded.password,
      displayName: decoded.displayName,
      refresh: decoded.refresh,
      signal: request._raw.signal,
    });
  }
  // Band C (D8): refresh_token: true asks for the refresh flow
  // (login.yaml:158-161) — a refresh token is issued with an expiry hint.
  await ensurePresenceRow(server, `@${localpart}:${serverName}`);
  const result: Record<string, unknown> = {
    user_id: `@${localpart}:${serverName}`,
    access_token: session.accessToken,
    device_id: deviceId,
    home_server: serverName,
  };
  if (session.refreshToken !== undefined) {
    result.expires_in_ms = session.expiresInMs;
    result.refresh_token = session.refreshToken;
  }
  return result;
}
