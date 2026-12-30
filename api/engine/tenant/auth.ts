// api/engine/tenant/auth.ts — access and refresh tokens. The old code
// stored tokens plain (doltgres:api/engine/tenant.ts); this module stores
// only the hex sha-256 of each token (plan §3) — the plain token leaves
// the server only at issue time. Rotation revokes the old access token,
// but retains its refresh token until the replacement pair is used. Unknown
// refresh token → 401 M_UNKNOWN_TOKEN (refresh.yaml:89-101).
import type { Conn } from '#engine/store/db.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import {
  type AuthClockAttempt,
  withAccountAuthClock,
} from '#engine/tenant/auth-clock.ts';
import type { Tenant, TenantTx } from '#engine/tenant/index.ts';
import { deviceById } from '#engine/tenant/devices.ts';
import {
  portableSessionAuthority,
  recordOtherSessionRevocations,
  recordRefreshReplacement,
  recordRevocation,
  recordSession,
} from '#engine/tenant/session-authority.ts';
import type {
  PortableTokenIssuer,
  PortableTokenKind,
  PortableTokenPayload,
} from '#engine/tenant/portable-tokens.ts';
import { deletePushersForToken } from '#engine/tenant/pushers.ts';

// The informational access-token lifetime advertised at refresh (band C
// D8: expires_in_ms is advertised, never enforced — spec: optional).
export const REFRESH_LIFETIME_MS = 3_600_000;

export function mintSessionToken(
  issuer: PortableTokenIssuer | null | undefined,
  kind: PortableTokenKind,
  localpart: string,
  deviceId: string | null,
  expiresAt: number | null,
  issuedAt = Date.now(),
): Promise<string> {
  return issuer
    ? issuer.sign({ kind, localpart, deviceId, issuedAt, expiresAt })
    : Promise.resolve(crypto.randomUUID());
}

export { localpartOf } from '#engine/ids.ts';

/** The stored form of a token: lowercase hex sha-256. */
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(token),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export type TokenInfo = {
  localpart: string;
  user_id: string;
  device_id: string | null;
  generation: number | null;
  // band C (D8): informational expiry (nullable; never enforced)
  expires_ms: number | null;
  // Present only when the bearer was admitted by signature rather than a local
  // token row. Later sync transactions repeat the authority checks by hash.
  portableToken?: PortableTokenPayload;
};

// --- conn-level rows (bound on TenantTx) -----------------------------------

export async function insertAccessToken(
  conn: Conn,
  hash: string,
  localpart: string,
  deviceId: string | null,
  expiresMs: number | null,
  reusedIncarnation?: string,
): Promise<void> {
  const device = deviceId === null
    ? null
    : await deviceById(conn, deviceId, localpart);
  if (deviceId !== null && device === null) {
    throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'device no longer exists');
  }
  await conn.execute(
    'INSERT INTO access_tokens (token, localpart, device_id, generation, expires_ms) VALUES (?, ?, ?, ?, ?) ON CONFLICT (token) DO NOTHING',
    [hash, localpart, deviceId, device?.generation ?? null, expiresMs],
  );
  await recordSession(conn, hash, localpart, deviceId, null, reusedIncarnation);
}

export type AccessTokenRow = {
  token: string;
  localpart: string;
  device_id: string | null;
  generation: number | null;
  expires_ms: number | null;
};

function accessRow(row: Record<string, unknown>): AccessTokenRow {
  return {
    token: String(row.token),
    localpart: String(row.localpart),
    device_id: row.device_id == null ? null : String(row.device_id),
    generation: row.generation == null ? null : Number(row.generation),
    expires_ms: row.expires_ms == null ? null : Number(row.expires_ms),
  };
}

export async function accessTokenByHash(
  conn: Conn,
  hash: string,
): Promise<AccessTokenRow | null> {
  const rows = await conn.query(
    'SELECT token, localpart, device_id, generation, expires_ms FROM access_tokens WHERE token = ?',
    [hash],
  );
  return rows.length === 0 ? null : accessRow(rows[0]);
}

export async function portableAccessTokenByHash(
  conn: Conn,
  hash: string,
  claims: PortableTokenPayload,
): Promise<(AccessTokenRow & { portableToken: PortableTokenPayload }) | null> {
  if (claims.kind !== 'access') return null;
  const binding = await portableSessionAuthority(conn, hash, claims);
  if (!binding) return null;
  return {
    token: hash,
    localpart: claims.localpart,
    device_id: claims.deviceId,
    generation: binding.generation,
    expires_ms: claims.expiresAt,
    portableToken: claims,
  };
}

export async function accessTokensOfUser(
  conn: Conn,
  localpart: string,
): Promise<AccessTokenRow[]> {
  const rows = await conn.query(
    'SELECT token, localpart, device_id, generation, expires_ms FROM access_tokens WHERE localpart = ?',
    [localpart],
  );
  return rows.map(accessRow);
}

export async function accessTokensOfDevice(
  conn: Conn,
  deviceId: string,
  localpart: string,
): Promise<AccessTokenRow[]> {
  const rows = await conn.query(
    'SELECT token, localpart, device_id, generation, expires_ms FROM access_tokens WHERE device_id = ? AND localpart = ?',
    [deviceId, localpart],
  );
  return rows.map(accessRow);
}

export async function deleteAccessToken(
  conn: Conn,
  hash: string,
  portableLocalpart?: string,
): Promise<void> {
  await recordRevocation(conn, hash, portableLocalpart);
  await conn.execute('DELETE FROM access_tokens WHERE token = ?', [hash]);
}

export async function deleteOtherTokens(
  conn: Conn,
  localpart: string,
  keepHash: string | null,
): Promise<string | null> {
  const keep = keepHash === null
    ? null
    : await accessTokenByHash(conn, keepHash);
  if (!keep || keep.localpart !== localpart) keepHash = null;
  const keepDevice = keepHash === null ? null : keep!.device_id;
  await recordOtherSessionRevocations(conn, localpart, keepHash, keepDevice);
  for (const token of await accessTokensOfUser(conn, localpart)) {
    if (token.token === keepHash) continue;
    await deletePushersForToken(conn, token.token);
    await deleteRefreshForAccessToken(conn, token.token);
    await deleteAccessToken(conn, token.token);
  }
  return keepDevice;
}

export async function deleteAccessTokensOfUser(
  conn: Conn,
  localpart: string,
  record = true,
): Promise<void> {
  if (record) {
    for (const row of await accessTokensOfUser(conn, localpart)) {
      await recordRevocation(conn, row.token);
    }
  }
  await conn.execute('DELETE FROM access_tokens WHERE localpart = ?', [
    localpart,
  ]);
}

export async function insertRefreshToken(
  conn: Conn,
  hash: string,
  localpart: string,
  deviceId: string | null,
  accessHash: string,
): Promise<void> {
  const access = await accessTokenByHash(conn, accessHash);
  if (
    access === null || access.localpart !== localpart ||
    access.device_id !== deviceId
  ) throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'invalid refresh device');
  await conn.execute(
    'INSERT INTO refresh_tokens (token, localpart, device_id, generation, access_token) VALUES (?, ?, ?, ?, ?)',
    [hash, localpart, deviceId, access.generation, accessHash],
  );
  const [binding] = await conn.query(
    'SELECT device_incarnation FROM session_authority WHERE hash=? AND refresh=0',
    [accessHash],
  );
  await recordSession(
    conn,
    hash,
    localpart,
    deviceId,
    accessHash,
    typeof binding?.device_incarnation === 'string'
      ? binding.device_incarnation
      : undefined,
  );
}

export type RefreshTokenRow = {
  localpart: string;
  device_id: string | null;
  generation: number | null;
  access_token: string;
  next_token: string | null;
  // A peer-verified foreign row carries the device incarnation needed to issue
  // its successor without pretending that this ingress owns the device.
  device_incarnation?: string | null;
};

export async function refreshTokenByHash(
  conn: Conn,
  hash: string,
): Promise<RefreshTokenRow | null> {
  const rows = await conn.query(
    'SELECT localpart, device_id, generation, access_token, next_token FROM refresh_tokens WHERE token = ?',
    [hash],
  );
  if (rows.length === 0) return null;
  return {
    localpart: String(rows[0].localpart),
    device_id: rows[0].device_id == null ? null : String(rows[0].device_id),
    generation: rows[0].generation == null ? null : Number(rows[0].generation),
    access_token: String(rows[0].access_token),
    next_token: rows[0].next_token == null ? null : String(rows[0].next_token),
  };
}

export async function portableRefreshTokenByHash(
  conn: Conn,
  hash: string,
  claims: PortableTokenPayload | null,
): Promise<RefreshTokenRow | null> {
  if (claims?.kind !== 'refresh') return null;
  const binding = await portableSessionAuthority(conn, hash, claims);
  if (!binding?.accessHash) return null;
  return {
    localpart: claims.localpart,
    device_id: claims.deviceId,
    generation: binding.generation,
    access_token: binding.accessHash,
    next_token: null,
    device_incarnation: binding.deviceIncarnation,
  };
}

export async function deleteRefreshToken(
  conn: Conn,
  hash: string,
): Promise<void> {
  await recordRevocation(conn, hash);
  await conn.execute('DELETE FROM refresh_tokens WHERE token = ?', [hash]);
}

export async function deleteRefreshForAccessToken(
  conn: Conn,
  accessHash: string,
): Promise<void> {
  for (
    const row of await conn.query(
      'SELECT token FROM refresh_tokens WHERE access_token=?',
      [accessHash],
    )
  ) await recordRevocation(conn, String(row.token));
  await conn.execute('DELETE FROM refresh_tokens WHERE access_token = ?', [
    accessHash,
  ]);
}

export async function deleteRefreshTokensOfUser(
  conn: Conn,
  localpart: string,
  record = true,
): Promise<void> {
  if (record) {
    for (
      const row of await conn.query(
        'SELECT token FROM refresh_tokens WHERE localpart=?',
        [localpart],
      )
    ) await recordRevocation(conn, String(row.token));
  }
  await conn.execute('DELETE FROM refresh_tokens WHERE localpart = ?', [
    localpart,
  ]);
}

/** First use closes the predecessor's retry window in the same transaction. */
export async function confirmRefreshToken(
  conn: Conn,
  hash: string,
): Promise<void> {
  for (
    const row of await conn.query(
      'SELECT token FROM refresh_tokens WHERE next_token=?',
      [hash],
    )
  ) await recordRevocation(conn, String(row.token));
  await conn.execute('DELETE FROM refresh_tokens WHERE next_token = ?', [hash]);
}

export async function confirmAccessToken(
  conn: Conn,
  hash: string,
  onRevocation?: () => void,
): Promise<void> {
  const predecessors = await refreshPredecessors(conn, hash);
  if (!predecessors.length) return;
  onRevocation?.();
  for (const row of predecessors) {
    await recordRevocation(conn, String(row.token));
  }
  await conn.execute(
    'DELETE FROM refresh_tokens WHERE access_token = ? AND next_token IS NOT NULL',
    [hash],
  );
}

function refreshPredecessors(conn: Pick<Conn, 'query'>, hash: string) {
  return conn.query(
    'SELECT token FROM refresh_tokens WHERE access_token=? AND next_token IS NOT NULL',
    [hash],
  );
}

/** A pending predecessor references the candidate access token, so every
 * device/user/token revocation also removes its retry window. */
export async function replaceRefreshToken(
  conn: Conn,
  hash: string,
  nextHash: string,
  accessHash: string,
): Promise<void> {
  await recordRefreshReplacement(conn, hash, nextHash, accessHash);
  await conn.execute(
    'UPDATE refresh_tokens SET next_token = ?, access_token = ? WHERE token = ?',
    [nextHash, accessHash, hash],
  );
}

// --- tenant-level behaviour --------------------------------------------------

/** Mint an access token; only its hash is stored. */
export async function issueToken(
  tenant: Tenant,
  localpart: string,
  deviceId: string,
  expiresMs?: number,
): Promise<string> {
  const issuer = await tenant.portableTokens?.issuer();
  const token = await mintSessionToken(
    issuer,
    'access',
    localpart,
    deviceId,
    expiresMs ?? null,
  );
  const hash = await hashToken(token);
  const publication = await tenant.tx(async (tx) => {
    await tx.devices.upsert(deviceId, localpart, null);
    await tx.tokens.insert(hash, localpart, deviceId, expiresMs ?? null);
    return await tx.roaming.stage(localpart);
  });
  if (publication) await finishAccessPublication(tenant, hash, publication);
  return token;
}

/** Do not confirm first use merely because a login/refresh reply is ready. */
export async function finishAccessPublication(
  tenant: Tenant,
  hash: string,
  publication: import('./roaming-access.ts').AccessPublication,
  signal?: AbortSignal,
) {
  const result = await publication.wait(signal);
  if (result && !result.accepted.has(hash)) {
    throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'session refused by peer');
  }
  await tenant.tx(async (tx) => {
    await tx.ingress.check({ kind: 'session', hash, refresh: false });
    const row = await tx.tokens.byHash(hash);
    const device = row?.device_id === null || !row
      ? null
      : await tx.devices.byId(row.device_id, row.localpart);
    if (
      !row || (row.device_id !== null && device?.generation !== row.generation)
    ) {
      throw new MatrixError(
        401,
        'M_UNKNOWN_TOKEN',
        'session authority revoked',
      );
    }
  });
}

/** The token's owner, or null when unknown. */
export async function lookupToken(
  tenant: Tenant,
  token: string,
): Promise<TokenInfo | null> {
  const [hash, portableToken] = await Promise.all([
    hashToken(token),
    token.startsWith('cm1.')
      ? tenant.portableTokens?.verify(token, 'access') ?? Promise.resolve(null)
      : Promise.resolve(null),
  ]);
  return await withAccountAuthClock((clock) =>
    tenant.tx(async (tx) => {
      clock.settled = undefined;
      clock.required = false;
      const info = await liveAccess(
        tx,
        tenant.serverName,
        hash,
        clock,
        portableToken,
      );
      if (info === null) return null;
      await tx.refresh.confirmAccess(hash, function requireAuthorityWrite() {
        clock.required = true;
      });
      return info;
    }, { session: { hash, refresh: false } })
  );
}

/** Recheck the exact session without recording refresh first-use again. */
export async function liveAccess(
  tx: TenantTx,
  serverName: string,
  hash: string,
  clock?: AuthClockAttempt,
  portableToken?: PortableTokenPayload | null,
) {
  await tx.ingress.check({
    kind: 'session',
    hash,
    refresh: false,
    clock,
    portableToken,
  });
  const stored = await tx.tokens.byHash(hash) ??
    await tx.tokens.roamingByHash(hash);
  // A present but stale local row must never be bypassed by signature fallback.
  if (stored !== null) return await tokenIdentity(tx, serverName, stored);
  if (!portableToken) return null;
  const portable = await tx.tokens.portableByHash(hash, portableToken);
  const info = await tokenIdentity(tx, serverName, portable);
  return info && portable ? { ...info, portableToken } : null;
}

async function tokenIdentity(
  tx: import('./index.ts').TenantTx,
  serverName: string,
  row: AccessTokenRow | null,
): Promise<TokenInfo | null> {
  if (row === null) return null;
  if (row.device_id !== null) {
    const device = await tx.devices.byId(row.device_id, row.localpart);
    if (device === null || device.generation !== row.generation) return null;
  }
  return {
    localpart: row.localpart,
    user_id: `@${row.localpart}:${serverName}`,
    device_id: row.device_id,
    generation: row.generation,
    expires_ms: row.expires_ms,
  };
}

/** Archive credentials never pass through live ingress authority. A refresh
 * candidate requiring a durable confirmation cannot be accepted by reads alone. */
export async function lookupArchivedToken(
  tenant: import('./index.ts').TenantRead,
  owner: import('#engine/store/inspect.ts').CapturedOwner,
  token: string,
): Promise<TokenInfo | null> {
  const hash = await hashToken(token);
  const info = await tenant.tx(async function readArchivedToken(tx) {
    const info = await tokenIdentity(
      tx,
      tenant.serverName,
      await tx.tokens.byHash(hash),
    );
    if (
      info === null || info.expires_ms !== null && info.expires_ms <= Date.now()
    ) return null;
    const account = await tx.users.byLocalpart(info.localpart);
    return account === null || account.deactivated ? null : info;
  });
  if (info && (await refreshPredecessors(owner, hash)).length) {
    throw new MatrixError(
      503,
      'M_UNAVAILABLE',
      'session confirmation unavailable',
    );
  }
  return info;
}

/** Mint a refresh token paired with an existing access token. */
export async function issueRefreshToken(
  tenant: Tenant,
  localpart: string,
  deviceId: string,
  accessToken: string,
): Promise<string> {
  const issuer = await tenant.portableTokens?.issuer();
  const token = await mintSessionToken(
    issuer,
    'refresh',
    localpart,
    deviceId,
    null,
  );
  const hash = await hashToken(token);
  const accessHash = await hashToken(accessToken);
  await tenant.tx((tx) =>
    tx.refresh.insert(hash, localpart, deviceId, accessHash)
  );
  return token;
}

// MSC2918: retries can replace an unused candidate, never an accepted one.
// All rotation/use decisions are serialized by the tenant transaction, and
// survive restarts without storing plaintext tokens or an in-memory grace timer.
export async function consumeRefreshToken(
  tenant: Tenant,
  refreshToken: string,
  signal?: AbortSignal,
): Promise<
  { accessToken: string; refreshToken: string; expiresInMs: number }
> {
  const hash = await hashToken(refreshToken);
  const [portableToken, issuer] = await Promise.all([
    refreshToken.startsWith('cm1.')
      ? tenant.portableTokens?.verify(refreshToken, 'refresh') ??
        Promise.resolve(null)
      : Promise.resolve(null),
    tenant.portableTokens?.issuer() ?? Promise.resolve(null),
  ]);
  const pending = await tenant.tx(async (tx) => {
    await tx.ingress.check({ kind: 'session', hash, refresh: true });
    const row = await tx.refresh.byHash(hash, portableToken);
    if (!row?.next_token) return null;
    const publication = await tx.roaming.seal(row.localpart, row.access_token);
    return publication ? { candidate: row.access_token, publication } : null;
  }, { session: { hash, refresh: true } });
  const receipt = await pending?.publication.wait(signal);
  const rotated = await tenant.tx(async (tx) => {
    await tx.ingress.check({ kind: 'session', hash, refresh: true });
    const row = await tx.refresh.byHash(hash, portableToken);
    if (row === null) {
      throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'unknown refresh token');
    }
    if (pending) {
      if (
        row.access_token === pending.candidate &&
        receipt?.used.has(pending.candidate)
      ) {
        // Commit confirmation before returning the terminal HTTP outcome.
        // The reverse first-use cut can arrive later and is idempotent.
        await tx.refresh.confirmAccess(pending.candidate);
        return null;
      }
      if (
        row.access_token !== pending.candidate ||
        !receipt?.sealed.has(pending.candidate)
      ) {
        throw new MatrixError(
          503,
          'M_UNAVAILABLE',
          'peer use of refresh candidate is unresolved',
        );
      }
    }
    if (
      row.next_token !== null && !pending &&
      await tx.roaming.stage(row.localpart)
    ) {
      throw new MatrixError(
        503,
        'M_UNAVAILABLE',
        'refresh candidate changed before replacement',
      );
    }
    if (row.device_id !== null) {
      const device = await tx.devices.byId(row.device_id, row.localpart);
      if (device === null || device.generation !== row.generation) {
        throw new MatrixError(
          401,
          'M_UNKNOWN_TOKEN',
          'device no longer exists',
        );
      }
    }
    await tx.refresh.confirm(hash);
    if (row.next_token !== null) await tx.refresh.delete(row.next_token);
    const issuedAt = Date.now();
    const expiresAt = issuedAt + REFRESH_LIFETIME_MS;
    const accessToken = await mintSessionToken(
      issuer,
      'access',
      row.localpart,
      row.device_id,
      expiresAt,
      issuedAt,
    );
    const accessHash = await hashToken(accessToken);
    const reusedIncarnation = row.device_id === null
      ? undefined
      : row.device_incarnation !== undefined
      ? row.device_incarnation ?? undefined
      : await tx.roaming.reuseDevice(row.localpart, row.device_id) ?? undefined;
    await tx.tokens.insert(
      accessHash,
      row.localpart,
      row.device_id,
      expiresAt,
      reusedIncarnation,
    );
    const newRefresh = await mintSessionToken(
      issuer,
      'refresh',
      row.localpart,
      row.device_id,
      null,
      issuedAt,
    );
    const refreshHash = await hashToken(newRefresh);
    await tx.refresh.insert(
      refreshHash,
      row.localpart,
      row.device_id,
      accessHash,
    );
    await tx.refresh.replace(hash, refreshHash, accessHash);
    await tx.pushers.moveToken(row.access_token, accessHash);
    await tx.tokens.delete(row.access_token);
    return {
      accessHash,
      publication: await tx.roaming.stage(row.localpart),
      response: {
        accessToken,
        refreshToken: newRefresh,
        expiresInMs: REFRESH_LIFETIME_MS,
      },
    };
  }, { session: { hash, refresh: true } });
  if (!rotated) {
    throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'unknown refresh token');
  }
  const { response, accessHash, publication } = rotated;
  if (publication) {
    await finishAccessPublication(tenant, accessHash, publication, signal);
  }
  return response;
}

/** Log one token out: its pushers die with it, and logging out removes
 * the device too (Synapse semantics — the logout gate asserts the device
 * list shrinks). Refresh tokens riding the revoked access tokens go as
 * well (child rows first; the old code left them behind). */
export async function revokeToken(tenant: Tenant, token: string) {
  const [hash, portableToken] = await Promise.all([
    hashToken(token),
    token.startsWith('cm1.')
      ? tenant.portableTokens?.verify(token, 'access')
      : Promise.resolve(null),
  ]);
  await tenant.tx(async (tx) => {
    await tx.ingress.check({ kind: 'session', hash, refresh: false });
    const row = await tx.tokens.byHash(hash) ??
      await tx.tokens.roamingByHash(hash) ??
      (portableToken
        ? await tx.tokens.portableByHash(hash, portableToken)
        : null);
    const deviceId = row?.device_id ?? null;
    const localpart = row?.localpart ?? portableToken?.localpart;
    await tx.pushers.deleteForToken(hash);
    await tx.refresh.deleteForAccessToken(hash);
    await tx.tokens.delete(hash, localpart);
    if (deviceId !== null && localpart !== undefined) {
      await tx.devices.delete(deviceId, localpart);
    }
  }, { session: { hash, refresh: false } });
}

/** Revoke a device's sessions without deleting its owned device row. */
export async function revokeDeviceTokens(
  tx: TenantTx,
  deviceId: string,
  localpart: string,
): Promise<void> {
  for (const token of await tx.tokens.ofDevice(deviceId, localpart)) {
    await tx.pushers.deleteForToken(token.token);
    await tx.refresh.deleteForAccessToken(token.token);
    await tx.tokens.delete(token.token);
  }
}

/** Every token, pusher and device of the user goes (child rows first). */
export async function revokeAllTokens(
  tenant: Tenant,
  localpart: string,
): Promise<void> {
  await tenant.tx(async (tx) => {
    await tx.tokens.barrier(localpart);
    await tx.pushers.deleteForUser(localpart);
    await tx.refresh.deleteForUser(localpart);
    await tx.tokens.deleteForUser(localpart);
    await tx.devices.deleteForUser(localpart);
  });
}
