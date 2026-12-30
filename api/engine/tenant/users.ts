// api/engine/tenant/users.ts — hosted users (custodial, argon2id
// credentials, OWASP defaults m=19456 KiB/t=2/p=1 — the PHC string
// encodes algorithm+params+salt in-band), registration, profiles,
// password change and deactivation. The old registerUser also wrote the
// presence row; presence lives in the server file — stage 4b.
import {
  hash as argonHash,
  verify as argonVerify,
} from '@stdext/crypto/hash/argon2';
import type { Conn } from '#engine/store/db.ts';
import { nextCounter } from '#engine/tenant/accountdata.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import {
  finishAccessPublication,
  hashToken,
  mintSessionToken,
  REFRESH_LIFETIME_MS,
  revokeDeviceTokens,
} from '#engine/tenant/auth.ts';
import type { Tenant, TenantTx } from '#engine/tenant/index.ts';
import { setProfileRow } from '#engine/tenant/profiles.ts';
import type { ErasureCut } from '#engine/room/state.ts';
import { deleteDevicesOfUser } from '#engine/tenant/devices.ts';
import {
  deleteAccessTokensOfUser,
  deleteRefreshTokensOfUser,
} from '#engine/tenant/auth.ts';
import { deletePushersOfUser } from '#engine/tenant/pushers.ts';
import { clearOpenId } from '#engine/tenant/openid.ts';
import { clearSigningKeys } from '#engine/tenant/cross-signing.ts';
import { clearBackup } from '#engine/tenant/key-backup.ts';
import { clearProfileRows } from '#engine/tenant/profiles.ts';
import { clearAccountData } from '#engine/tenant/accountdata.ts';
import { clearFilters } from '#engine/tenant/filters.ts';
import { clearPushRules } from '#engine/tenant/pushrules.ts';
import { removeAll as removeDelayedEvents } from '#engine/tenant/delayed-events.ts';
import { markErased } from '#engine/tenant/erasure.ts';
import { recordDeactivation } from '#engine/tenant/session-authority.ts';
import { config } from '#engine/config.ts';
import { uiaAction, type UiaAuthorization } from '#engine/tenant/uia.ts';
import { clearUserLoginTokens } from '#engine/tenant/login-tokens.ts';

// Spec appendices: user_id_localpart = 1*user_id_char;
// user_id_char = DIGIT / a-z / "-" / "." / "=" / "_" / "/" / "+".
// Downcased before validation (Complement checks downcasing explicitly).
const LOCALPART_RE = /^[a-z0-9._=\-/+]+$/;

export function checkLocalpart(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new MatrixError(400, 'M_INVALID_USERNAME', 'username required');
  }
  const localpart = raw.toLowerCase();
  if (!LOCALPART_RE.test(localpart) || localpart.length > 255) {
    throw new MatrixError(
      400,
      'M_INVALID_USERNAME',
      'invalid username: ' + raw,
    );
  }
  return localpart;
}

const ARGON_OPTS = {
  algorithm: 'argon2id',
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
} as const;

export function hashPassword(password: string): string {
  return argonHash(password, { ...ARGON_OPTS });
}

export function verifyPassword(phc: string, password: string): boolean {
  try {
    return argonVerify(password, phc, { ...ARGON_OPTS });
  } catch {
    return false;
  }
}

// --- conn-level rows (bound on TenantTx) -----------------------------------

export async function userExists(
  conn: Conn,
  localpart: string,
): Promise<boolean> {
  const rows = await conn.query(
    'SELECT localpart FROM users WHERE localpart = ?',
    [localpart],
  );
  return rows.length > 0;
}

export async function insertUser(
  conn: Conn,
  localpart: string,
  displayName: string,
): Promise<void> {
  await conn.execute(
    'INSERT INTO users (localpart, display_name) VALUES (?, ?)',
    [localpart, displayName],
  );
}

export type ProfileRow = {
  display_name: string | null;
  avatar_url: string | null;
  deactivated: boolean;
};

function profileRow(row: Record<string, unknown>): ProfileRow {
  return {
    display_name: row.display_name == null ? null : String(row.display_name),
    avatar_url: row.avatar_url == null ? null : String(row.avatar_url),
    deactivated: row.deactivated === 1,
  };
}

export async function userByLocalpart(
  conn: Conn,
  localpart: string,
): Promise<ProfileRow | null> {
  const rows = await conn.query(
    'SELECT display_name, avatar_url, deactivated FROM users WHERE localpart = ?',
    [localpart],
  );
  return rows.length === 0 ? null : profileRow(rows[0]);
}

export type UserSummaryRow = ProfileRow & {
  localpart: string;
  deviceCount: number;
  sessionCount: number;
};

const USER_SUMMARY_COLUMNS =
  `u.localpart,u.display_name,u.avatar_url,u.deactivated,
  (SELECT COUNT(*) FROM devices d WHERE d.localpart=u.localpart) AS device_count,
  (SELECT COUNT(*) FROM access_tokens t WHERE t.localpart=u.localpart) AS session_count`;

function userSummaryRow(row: Record<string, unknown>): UserSummaryRow {
  return {
    ...profileRow(row),
    localpart: String(row.localpart),
    deviceCount: Number(row.device_count),
    sessionCount: Number(row.session_count),
  };
}

export async function userSummary(
  conn: Conn,
  localpart: string,
): Promise<UserSummaryRow | null> {
  const [row] = await conn.query(
    `SELECT ${USER_SUMMARY_COLUMNS} FROM users u WHERE u.localpart=?`,
    [localpart],
  );
  return row ? userSummaryRow(row) : null;
}

export type UserSummaryPageOptions = {
  search: string;
  includeDeactivated: boolean;
  limit: number;
  offset: number;
};

export async function userSummaryPage(
  conn: Conn,
  serverName: string,
  { search, includeDeactivated, limit, offset }: UserSummaryPageOptions,
): Promise<{ rows: UserSummaryRow[]; total: number }> {
  const where = `FROM users u WHERE (? OR u.deactivated=0)
    AND (?='' OR instr(lower('@' || u.localpart || ':' || ?),lower(?))>0
      OR instr(lower(coalesce(u.display_name,'')),lower(?))>0)`;
  const filter = [
    Number(includeDeactivated),
    search,
    serverName,
    search,
    search,
  ];
  const [count] = await conn.query(`SELECT COUNT(*) AS total ${where}`, filter);
  const rows = await conn.query(
    `SELECT ${USER_SUMMARY_COLUMNS} ${where} ORDER BY u.localpart LIMIT ? OFFSET ?`,
    [...filter, limit, offset],
  );
  return { rows: rows.map(userSummaryRow), total: Number(count.total) };
}

export async function setUserDisplayName(
  conn: Conn,
  localpart: string,
  name: string | null,
): Promise<void> {
  await setProfileRow(conn, localpart, 'displayname', name);
}

export async function setUserAvatarUrl(
  conn: Conn,
  localpart: string,
  url: string | null,
): Promise<void> {
  await setProfileRow(
    conn,
    localpart,
    'avatar_url',
    url === null ? undefined : url,
  );
}

export async function markDeactivated(
  conn: Conn,
  localpart: string,
): Promise<void> {
  const old = await userByLocalpart(conn, localpart);
  if (old === null) return;
  await clearUserLoginTokens(conn, localpart);
  if (old.deactivated) return;
  await removeDelayedEvents(conn, localpart);
  await conn.execute('DELETE FROM delayed_event_receipts WHERE localpart=?', [
    localpart,
  ]);
  await conn.execute(
    'UPDATE users SET deactivated = 1, display_name = NULL, avatar_url = NULL WHERE localpart = ?',
    [localpart],
  );
  await nextCounter(conn, 'credential_revision:' + localpart);
  await conn.execute(
    "INSERT INTO account_changes(pos,localpart,kind) VALUES(?,?,'deactivated')",
    [await nextCounter(conn, 'account_changes'), localpart],
  );
}

export async function setCredential(
  conn: Conn,
  localpart: string,
  phc: string,
): Promise<void> {
  if (await credentialHash(conn, localpart) === phc) return;
  await conn.execute(
    "INSERT INTO credentials (localpart, kind, hash, salt, params) VALUES (?, 'argon2id', ?, NULL, NULL) ON CONFLICT (localpart) DO UPDATE SET hash = excluded.hash",
    [localpart, phc],
  );
  await nextCounter(conn, 'credential_revision:' + localpart);
}

export async function credentialRevision(
  conn: Conn,
  localpart: string,
): Promise<number> {
  const [row] = await conn.query('SELECT value FROM counters WHERE name=?', [
    'credential_revision:' + localpart,
  ]);
  return Number(row?.value ?? 0);
}

export async function credentialHash(
  conn: Conn,
  localpart: string,
): Promise<string | null> {
  const rows = await conn.query(
    "SELECT hash FROM credentials WHERE localpart = ? AND kind = 'argon2id'",
    [localpart],
  );
  return rows.length === 0 ? null : String(rows[0].hash);
}

export async function clearCredential(
  conn: Conn,
  localpart: string,
): Promise<void> {
  const changed = await conn.execute(
    'DELETE FROM credentials WHERE localpart=?',
    [localpart],
  );
  if (changed) await nextCounter(conn, 'credential_revision:' + localpart);
}

// --- tenant-level behaviour --------------------------------------------------

/** Registration's pre-UIA availability check (the old endpoints queried
 * users directly). Keep tenant storage access behind the engine. */
export function isRegistered(
  tenant: Tenant,
  localpart: string,
): Promise<boolean> {
  return tenant.tx((tx) => tx.users.exists(localpart));
}

export type RegisterParams = {
  localpart?: string;
  password: string;
  deviceId?: string;
  displayName?: string;
  deviceDisplayName?: string;
  // Fixed token override (dev seeds). null = inhibit_login (no token).
  // undefined = mint a random token.
  accessToken?: string | null;
};

export type RegisterResult = {
  user_id: string;
  access_token?: string;
  device_id: string;
  home_server: string;
};

type InhibitedRegisterResult = Omit<RegisterResult, 'device_id'>;

// The real /register path (endpoint + dev seeds share it). Throws
// MatrixError M_USER_IN_USE (400) for taken localparts.
export function registerUser(
  tenant: Tenant,
  params: RegisterParams & { accessToken: null },
): Promise<InhibitedRegisterResult>;
export function registerUser(
  tenant: Tenant,
  params: RegisterParams & { accessToken?: string },
): Promise<RegisterResult>;
export function registerUser(
  tenant: Tenant,
  params: RegisterParams,
): Promise<RegisterResult | InhibitedRegisterResult>;
export async function registerUser(
  tenant: Tenant,
  params: RegisterParams,
): Promise<RegisterResult | InhibitedRegisterResult> {
  const generated = params.localpart === undefined;
  const allocate = () => 'u' + crypto.randomUUID().replaceAll('-', '');
  const requestedLocalpart = generated
    ? allocate()
    : checkLocalpart(params.localpart);
  if (typeof params.password !== 'string' || params.password.length === 0) {
    throw new MatrixError(400, 'M_BAD_REQUEST', 'password required');
  }
  const deviceId = params.deviceId && params.deviceId.length > 0
    ? params.deviceId
    : crypto.randomUUID().replaceAll('-', '').slice(0, 10);
  // Explicit test/registration credentials stay verbatim. Newly minted tokens
  // use the active multi-facade issuer when one exists.
  const suppliedAccessToken =
    typeof params.accessToken === 'string' && params.accessToken.length > 0
      ? params.accessToken
      : undefined;
  const issuer = params.accessToken === null
    ? undefined
    : await tenant.portableTokens?.issuer();
  return await tenant.tx(async (tx) => {
    let localpart = requestedLocalpart;
    if (generated) {
      while (await tx.users.exists(localpart)) localpart = allocate();
    }
    const accessToken = suppliedAccessToken ??
      (params.accessToken === null ? undefined : await mintSessionToken(
        issuer,
        'access',
        localpart,
        deviceId,
        null,
      ));
    const accessHash = accessToken === undefined
      ? null
      : await hashToken(accessToken);
    const displayName =
      typeof params.displayName === 'string' && params.displayName.length > 0
        ? params.displayName
        : localpart;
    if (await tx.users.exists(localpart)) {
      throw new MatrixError(400, 'M_USER_IN_USE', 'user in use: ' + localpart);
    }
    await tx.users.insert(localpart, displayName);
    await tx.credentials.set(localpart, hashPassword(params.password));
    if (accessHash !== null) {
      await tx.devices.upsert(
        deviceId,
        localpart,
        params.deviceDisplayName ?? displayName,
      );
      await tx.tokens.insert(accessHash, localpart, deviceId, null);
    }
    return {
      user_id: `@${localpart}:${tenant.serverName}`,
      access_token: accessToken,
      ...(accessHash === null ? {} : { device_id: deviceId }),
      home_server: tenant.serverName,
    };
  });
}

export async function verifyUserPassword(
  tenant: Tenant,
  localpart: string,
  password: string,
): Promise<boolean> {
  const hash = await tenant.tx(async (tx) => {
    await tx.ingress.check({ kind: 'password', localpart });
    return await tx.credentials.hash(localpart);
  });
  if (hash === null) return false;
  return verifyPassword(hash, password);
}

type DeviceSession = {
  localpart: string;
  accessToken: string;
  refreshToken?: string;
  expiresInMs?: number;
};

type DeviceSessionParams = {
  deviceId: string;
  displayName?: string;
  refresh: boolean;
  signal?: AbortSignal;
  now?: number;
};

/** Authentication, device ownership and session replacement are one tenant
 * operation. A failure cannot expose a partial device or revoke an old pair. */
async function issueDeviceSession(
  tenant: Tenant,
  params: DeviceSessionParams,
  authenticate: (tx: TenantTx) => Promise<string>,
): Promise<DeviceSession> {
  const now = params.now ?? Date.now();
  const issuer = await tenant.portableTokens?.issuer();
  const { response, publication, accessHash } = await tenant.tx(async (tx) => {
    const localpart = await authenticate(tx);
    const accessToken = await mintSessionToken(
      issuer,
      'access',
      localpart,
      params.deviceId,
      params.refresh ? now + REFRESH_LIFETIME_MS : null,
      now,
    );
    const accessHash = await hashToken(accessToken);
    const refreshToken = params.refresh
      ? await mintSessionToken(
        issuer,
        'refresh',
        localpart,
        params.deviceId,
        null,
        now,
      )
      : undefined;
    const refreshHash = refreshToken === undefined
      ? null
      : await hashToken(refreshToken);
    const reusedIncarnation = await tx.roaming.reuseDevice(
      localpart,
      params.deviceId,
    );
    if (!reusedIncarnation) {
      await tx.devices.upsert(
        params.deviceId,
        localpart,
        await tx.devices.byId(params.deviceId, localpart) === null
          ? params.displayName ?? null
          : null,
      );
    }
    await revokeDeviceTokens(tx, params.deviceId, localpart);
    await tx.tokens.insert(
      accessHash,
      localpart,
      params.deviceId,
      params.refresh ? now + REFRESH_LIFETIME_MS : null,
      reusedIncarnation ?? undefined,
    );
    if (refreshHash !== null) {
      await tx.refresh.insert(
        refreshHash,
        localpart,
        params.deviceId,
        accessHash,
      );
    }
    return {
      publication: await tx.roaming.stage(localpart),
      accessHash,
      response: {
        localpart,
        accessToken,
        refreshToken,
        expiresInMs: params.refresh ? REFRESH_LIFETIME_MS : undefined,
      },
    };
  });
  if (publication) {
    await finishAccessPublication(
      tenant,
      accessHash,
      publication,
      params.signal,
    );
  }
  return response;
}

export async function loginUser(
  tenant: Tenant,
  params: {
    localpart: string;
    password: string;
    deviceId: string;
    displayName?: string;
    refresh: boolean;
    signal?: AbortSignal;
  },
): Promise<
  { accessToken: string; refreshToken?: string; expiresInMs?: number }
> {
  const session = await issueDeviceSession(tenant, params, async (tx) => {
    // A durable remove-wins tombstone is already a complete refusal. A newer
    // authentication snapshot cannot restore it, so a stale captured cut must
    // not mask that terminal result as temporary unavailability. Deactivation
    // destroys the verifier, so no password can disclose the account's status.
    if ((await tx.users.byLocalpart(params.localpart))?.deactivated) {
      throw new MatrixError(403, 'M_FORBIDDEN', 'invalid username or password');
    }
    await tx.ingress.check({ kind: 'password', localpart: params.localpart });
    const phc = await tx.credentials.hash(params.localpart);
    if (phc === null || !verifyPassword(phc, params.password)) {
      throw new MatrixError(403, 'M_FORBIDDEN', 'invalid username or password');
    }
    return params.localpart;
  });
  return {
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    expiresInMs: session.expiresInMs,
  };
}

function rejectLoginToken(): never {
  throw new MatrixError(403, 'M_FORBIDDEN', 'invalid login token');
}

export async function loginWithToken(
  tenant: Tenant,
  params: {
    token: string;
    deviceId: string;
    displayName?: string;
    refresh: boolean;
    signal?: AbortSignal;
    now: number;
  },
): Promise<DeviceSession> {
  return await issueDeviceSession(tenant, params, async (tx) => {
    const localpart = await tx.loginTokens.consume(params.token, params.now);
    if (localpart === null) rejectLoginToken();
    await tx.ingress.check({ kind: 'password', localpart });
    const account = await tx.users.byLocalpart(localpart);
    if (account === null || account.deactivated) rejectLoginToken();
    return localpart;
  });
}

/** The user's profile fields; null = no such user. Keys omitted when unset. */
export async function getProfile(
  tenant: Tenant,
  localpart: string,
): Promise<{ displayname?: string; avatar_url?: string } | null> {
  return await tenant.tx(async (tx) => {
    const row = await tx.users.byLocalpart(localpart);
    if (row === null) return null;
    const out: { displayname?: string; avatar_url?: string } = {};
    if (row.display_name !== null) out.displayname = row.display_name;
    if (row.avatar_url !== null) out.avatar_url = row.avatar_url;
    return out;
  });
}

// Band C (D5): the setters return the old/new values so callers (the
// profile fan-out) can see the change.
export async function setDisplayName(
  tenant: Tenant,
  localpart: string,
  name: string | null,
): Promise<{ oldValue: string | null; newValue: string | null }> {
  return await tenant.tx(async (tx) => {
    await tx.ingress.check({ kind: 'domain', localpart });
    const row = await tx.users.byLocalpart(localpart);
    const oldValue = row === null ? null : row.display_name;
    await tx.profiles.set(localpart, 'displayname', name);
    return { oldValue, newValue: name };
  });
}

export async function setAvatarUrl(
  tenant: Tenant,
  localpart: string,
  url: string | null,
): Promise<{ oldValue: string | null; newValue: string | null }> {
  return await tenant.tx(async (tx) => {
    await tx.ingress.check({ kind: 'domain', localpart });
    const row = await tx.users.byLocalpart(localpart);
    const oldValue = row === null ? null : row.avatar_url;
    await tx.users.setAvatarUrl(localpart, url);
    return { oldValue, newValue: url };
  });
}

/** Change the password; optionally log out every other device (their
 * tokens and pushers go with them). keepToken (the caller's) survives. */
export async function changePassword(
  tenant: Tenant,
  localpart: string,
  newPassword: string,
  opts: {
    keepToken?: string;
    logoutDevices: boolean;
    authorization?: UiaAuthorization;
    requireActive?: boolean;
  },
): Promise<void> {
  const keepHash = opts.keepToken === undefined
    ? null
    : await hashToken(opts.keepToken);
  await tenant.tx(async (tx) => {
    if (opts.authorization) {
      await tx.uia.authorize(opts.authorization, {
        localpart,
        action: uiaAction('password', {
          password: newPassword,
          logoutDevices: opts.logoutDevices,
        }),
      });
    }
    if (opts.requireActive) {
      const account = await tx.users.byLocalpart(localpart);
      if (!account) {
        throw new MatrixError(404, 'M_NOT_FOUND', 'User not found');
      }
      if (account.deactivated) {
        throw new MatrixError(403, 'M_USER_DEACTIVATED', 'User is deactivated');
      }
    }
    await tx.credentials.set(localpart, hashPassword(newPassword));
    if (!opts.logoutDevices) return;
    await tx.loginTokens.clearUser(localpart);
    const keepDevice = await tx.tokens.deleteOthers(localpart, keepHash);
    for (const device of await tx.devices.ofUser(localpart)) {
      if (keepDevice !== null && device.device_id === keepDevice) continue;
      await tx.devices.delete(device.device_id, localpart);
    }
  });
}

/** Deactivate: pushers, tokens and devices all go; the user row is marked
 * deactivated and its profile fields cleared. Later login → 403. */
export async function deactivateUser(
  tenant: Tenant,
  localpart: string,
  erasureCuts?: Record<string, ErasureCut>,
  authorization?: UiaAuthorization,
): Promise<void> {
  await tenant.tx(async (tx) => {
    if (authorization) {
      await tx.uia.authorize(authorization, {
        localpart,
        action: uiaAction('deactivate', { erase: erasureCuts !== undefined }),
      });
    }
    await tx.users.deactivate(localpart, tenant.serverName, erasureCuts);
  });
}

/** One cleanup owner for local deactivation and imported remove-wins status.
 * Numeric erasure cuts remain local; they are never copied from another store. */
export async function deactivateUserRows(
  conn: Conn,
  server: string,
  localpart: string,
  erasureCuts?: Record<string, ErasureCut>,
  imported = false,
): Promise<void> {
  if (!imported) {
    await recordDeactivation(conn, localpart, erasureCuts !== undefined);
  }
  if (erasureCuts !== undefined) await markErased(conn, localpart, erasureCuts);
  await deletePushersOfUser(conn, localpart, !imported);
  await clearOpenId(conn, localpart);
  await deleteRefreshTokensOfUser(conn, localpart, !imported);
  await deleteAccessTokensOfUser(conn, localpart, !imported);
  await deleteDevicesOfUser(conn, localpart, !imported);
  await clearSigningKeys(
    conn,
    localpart,
    '@' + localpart + ':' + server,
    config().federation.bulkmaxbytes,
  );
  await clearBackup(conn, localpart);
  await clearProfileRows(conn, localpart);
  // Private account state is removed on every deactivation. The erase flag
  // separately controls viewer-specific pruning of public room history.
  await clearAccountData(conn, localpart);
  await clearFilters(conn, localpart);
  await clearPushRules(conn, localpart);
  // A deactivated account never retains a usable verifier, even without erase.
  await clearCredential(conn, localpart);
  await markDeactivated(conn, localpart);
  // Local requests and imported account/session facts commit the same durable
  // work root with their cleanup. Replays do not erase it or downgrade erasure.
  await conn.execute(
    'INSERT INTO deactivation_work(localpart,erase) SELECT localpart,? FROM users WHERE localpart=? AND deactivated=1 ON CONFLICT(localpart) DO UPDATE SET erase=excluded.erase WHERE deactivation_work.erase=0 AND excluded.erase=1',
    [erasureCuts === undefined ? 0 : 1, localpart],
  );
}

export async function isDeactivated(
  tenant: Tenant,
  localpart: string,
): Promise<boolean> {
  return await tenant.tx(async (tx) => {
    const row = await tx.users.byLocalpart(localpart);
    return row !== null && row.deactivated;
  });
}
