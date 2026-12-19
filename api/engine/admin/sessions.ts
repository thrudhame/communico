import type { Conn, Database } from '#engine/store/db.ts';
import type { Row } from '#engine/store/ffi.ts';
import type { Config } from '#engine/config.ts';
import { splitId } from '#engine/ids.ts';
import { b64encode } from '#engine/signing-primitives.js';
import { hashToken } from '#engine/tenant/auth.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import { checkLocalpart, type ProfileRow } from '#engine/tenant/users.ts';
import { MatrixError } from '#engine/matrix-error.ts';

type AdminIdentity = { userId: string; localpart: string };

export type AdminUser = AdminIdentity & {
  displayName: string | null;
  avatarUrl: string | null;
};

export type AdminSession = {
  id: string;
  deviceName: string;
  userAgent: string;
  createdAtMs: number;
  lastUsedAtMs: number;
  expiresAtMs: number;
};

export type AdminAuthentication = { user: AdminUser; session: AdminSession };

export function isConfiguredAdmin(userId: string, cfg: Config): boolean {
  return cfg.admin.users.includes(userId);
}

export function normalizeAdminLoginUser(
  raw: string,
  serverName: string,
): AdminIdentity | null {
  const id = raw.startsWith('@')
    ? splitId(raw)
    : { localpart: raw, server: serverName };
  if (id.server !== serverName) return null;
  try {
    const localpart = checkLocalpart(id.localpart);
    return { userId: `@${localpart}:${serverName}`, localpart };
  } catch (error) {
    if (error instanceof MatrixError) return null;
    throw error;
  }
}

export function adminUser(id: AdminIdentity, profile: ProfileRow): AdminUser {
  return {
    ...id,
    displayName: profile.display_name,
    avatarUrl: profile.avatar_url,
  };
}

function sessionFromRow(row: Row): AdminSession {
  return {
    id: String(row.id),
    deviceName: String(row.device_name),
    userAgent: String(row.user_agent),
    createdAtMs: Number(row.created_at_ms),
    lastUsedAtMs: Number(row.last_used_at_ms),
    expiresAtMs: Number(row.expires_at_ms),
  };
}

const SESSION_COLUMNS =
  'id,device_name,user_agent,created_at_ms,last_used_at_ms,expires_at_ms';

export async function createAdminSession(
  db: Database,
  user: AdminIdentity,
  input: { deviceName: string; userAgent: string; nowMs: number },
  cfg: Config,
): Promise<{ session: AdminSession; token: string }> {
  const { deviceName, userAgent, nowMs } = input;
  const token = b64encode(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await hashToken(token);
  const session = {
    id: crypto.randomUUID(),
    deviceName,
    userAgent,
    createdAtMs: nowMs,
    lastUsedAtMs: nowMs,
    expiresAtMs: Math.min(
      Number.MAX_SAFE_INTEGER,
      nowMs + cfg.admin.http.sessionseconds * 1000,
    ),
  };
  await db.tx(async (conn) => {
    await pruneExpiredAdminSessions(conn, nowMs);
    await conn.execute(
      `INSERT INTO admin_sessions
       (id,token_hash,user_id,localpart,device_name,user_agent,created_at_ms,last_used_at_ms,expires_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [
        session.id,
        tokenHash,
        user.userId,
        user.localpart,
        deviceName,
        userAgent,
        nowMs,
        nowMs,
        session.expiresAtMs,
      ],
    );
  });
  return { session, token };
}

export async function authenticateAdminSession(
  db: Database,
  tenant: Tenant,
  token: string,
  nowMs: number,
  currentConfig: () => Config,
  { touch = true } = {},
): Promise<AdminAuthentication | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const [row] = await db.query(
    `SELECT user_id,localpart,${SESSION_COLUMNS}
     FROM admin_sessions WHERE token_hash=? AND expires_at_ms>?`,
    [await hashToken(token), nowMs],
  );
  if (!row) return null;
  const userId = String(row.user_id);
  const localpart = String(row.localpart);
  const session = sessionFromRow(row);
  const profile = isConfiguredAdmin(userId, currentConfig())
    ? await tenant.tx((tx) => tx.users.byLocalpart(localpart))
    : null;
  if (!profile || profile.deactivated) {
    await revokeAdminSession(db, session.id, userId);
    return null;
  }
  if (touch) {
    // A concurrent logout must not recreate the row or authorize this request.
    const [updated] = await db.tx((conn) =>
      conn.query(
        `UPDATE admin_sessions
         SET last_used_at_ms=MAX(last_used_at_ms,?) WHERE id=? RETURNING last_used_at_ms`,
        [nowMs, session.id],
      )
    );
    if (!updated) return null;
    session.lastUsedAtMs = Number(updated.last_used_at_ms);
  }
  // Authorization may have changed during tenant lookup or session touch.
  if (!isConfiguredAdmin(userId, currentConfig())) {
    await revokeAdminSession(db, session.id, userId);
    return null;
  }
  return { user: adminUser({ userId, localpart }, profile), session };
}

export async function listAdminSessions(
  db: Database,
  userId: string,
  nowMs = Date.now(),
): Promise<AdminSession[]> {
  const rows = await db.query(
    `SELECT ${SESSION_COLUMNS} FROM admin_sessions
     WHERE user_id=? AND expires_at_ms>? ORDER BY created_at_ms DESC,id`,
    [userId, nowMs],
  );
  return rows.map(sessionFromRow);
}

export async function revokeAdminSession(
  db: Database,
  id: string,
  userId: string,
): Promise<boolean> {
  return (await db.execute(
    'DELETE FROM admin_sessions WHERE id=? AND user_id=?',
    [id, userId],
  )) > 0;
}

export function revokeAdminUserSessions(
  db: Pick<Conn, 'execute'>,
  userId: string,
): Promise<number> {
  return db.execute('DELETE FROM admin_sessions WHERE user_id=?', [userId]);
}

export function pruneExpiredAdminSessions(
  db: Pick<Conn, 'execute'>,
  nowMs: number,
): Promise<number> {
  return db.execute('DELETE FROM admin_sessions WHERE expires_at_ms<=?', [
    nowMs,
  ]);
}

/** A restored backup must never reinstate an operator's old login. */
export async function clearRestoredAdminSessions(conn: Conn): Promise<void> {
  await conn.execute('DELETE FROM admin_sessions');
}
