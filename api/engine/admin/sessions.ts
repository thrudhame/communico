import type { Conn, Database } from '#engine/store/db.ts';
import type { Row } from '#engine/store/ffi.ts';
import type { Config } from '#engine/config.ts';
import { splitId } from '#engine/ids.ts';
import { b64encode } from '#engine/signing-primitives.js';
import { hashToken } from '#engine/tenant/auth.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import { checkLocalpart, type ProfileRow } from '#engine/tenant/users.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { AdminEventBus } from './events.ts';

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

// Serialize activity writes across handles, but never queue revocations.
const sessionTouches = new Map<string, Promise<void>>();

async function touchAdminSession(
  db: Database,
  sessionId: string,
  nowMs: number,
): Promise<Row[]> {
  const key = JSON.stringify([db.path, sessionId]);
  const previous = sessionTouches.get(key);
  const turn = Promise.withResolvers<void>();
  sessionTouches.set(key, turn.promise);
  try {
    if (previous) await previous;
    return await db.tx((conn) =>
      conn.query(
        `UPDATE admin_sessions
         SET last_used_at_ms=MAX(last_used_at_ms,?) WHERE id=? RETURNING last_used_at_ms`,
        [nowMs, sessionId],
      )
    );
  } finally {
    turn.resolve();
    if (sessionTouches.get(key) === turn.promise) sessionTouches.delete(key);
  }
}

export async function authenticateAdminSession(
  db: Database,
  tenant: Tenant,
  token: string,
  nowMs: number,
  currentConfig: () => Config,
  { touch = true, revocations }: {
    touch?: boolean;
    revocations?: Pick<AdminRemovalRevoker, 'pendingRemovedAtMs' | 'revision'>;
  } = {},
): Promise<AdminAuthentication | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  let revision = revocations?.revision;
  const [row] = await db.query(
    `SELECT user_id,localpart,${SESSION_COLUMNS}
     FROM admin_sessions WHERE token_hash=? AND expires_at_ms>?`,
    [await hashToken(token), nowMs],
  );
  if (!row) return null;
  const userId = String(row.user_id);
  const localpart = String(row.localpart);
  const session = sessionFromRow(row);
  function pendingRemoval(): boolean {
    const removedAtMs = revocations?.pendingRemovedAtMs(userId);
    return removedAtMs !== undefined && session.createdAtMs <= removedAtMs;
  }
  if (pendingRemoval()) return null;
  const profile = isConfiguredAdmin(userId, currentConfig())
    ? await tenant.tx((tx) => tx.users.byLocalpart(localpart))
    : null;
  if (!profile || profile.deactivated) {
    await revokeAdminSession(db, session.id, userId);
    return null;
  }
  if (touch) {
    // A concurrent logout must not recreate the row or authorize this request.
    const [updated] = await touchAdminSession(db, session.id, nowMs);
    if (!updated) return null;
    session.lastUsedAtMs = Number(updated.last_used_at_ms);
  }
  // The initial row may come from a snapshot that predates a successful sweep.
  // Recheck existence if pending revocations cleared during this authentication.
  while (revision !== revocations?.revision) {
    if (pendingRemoval()) return null;
    revision = revocations?.revision;
    const [current] = await db.query(
      'SELECT 1 FROM admin_sessions WHERE id=?',
      [session.id],
    );
    if (!current) return null;
  }
  if (pendingRemoval()) return null;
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
  removedAtMs?: number,
): Promise<number> {
  if (removedAtMs !== undefined) {
    return db.execute(
      'DELETE FROM admin_sessions WHERE user_id=? AND created_at_ms<=?',
      [userId, removedAtMs],
    );
  }
  return db.execute('DELETE FROM admin_sessions WHERE user_id=?', [userId]);
}

const FIRST_REMOVAL_RETRY_MS = 100;
const MAX_REMOVAL_RETRY_MS = 5000;

type PendingRemoval = {
  removedAtMs: number;
  generation: number;
  delayMs: number;
  work?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
};

export class AdminRemovalRevoker {
  #pending = new Map<string, PendingRemoval>();
  #issuing = new Map<string, Set<Promise<unknown>>>();
  #revision = 0;
  #closed = false;
  #draining?: Promise<void>;

  constructor(
    private readonly db: Pick<Database, 'execute'>,
    private readonly events: Pick<AdminEventBus, 'revokeUser'>,
  ) {}

  get revision(): number {
    return this.#revision;
  }

  pendingRemovedAtMs(userId: string): number | undefined {
    return this.#pending.get(userId)?.removedAtMs;
  }

  // A login admitted just before a demotion can still be inserting its row.
  // The sweep waits for that insert so a late commit cannot resurrect it.
  trackIssuance<T>(userId: string, issuance: Promise<T>): Promise<T> {
    const issuing = this.#issuing.get(userId) ?? new Set<Promise<unknown>>();
    this.#issuing.set(userId, issuing);
    issuing.add(issuance);
    return issuance.finally(() => {
      issuing.delete(issuance);
      if (issuing.size === 0) this.#issuing.delete(userId);
    });
  }

  schedule(userId: string, removedAtMs: number): void {
    if (this.#closed) throw new Error('admin removal revoker is closed');
    const pending = this.#pending.get(userId) ?? {
      removedAtMs,
      generation: 0,
      delayMs: FIRST_REMOVAL_RETRY_MS,
    };
    pending.removedAtMs = Math.max(pending.removedAtMs, removedAtMs);
    pending.generation++;
    this.#pending.set(userId, pending);
    this.events.revokeUser(userId);
    if (!pending.work && pending.timer === undefined) {
      this.#start(userId, pending);
    }
  }

  close(): void {
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.timer = undefined;
    }
  }

  /** Stop timers, settle in-flight deletes and flush any remaining cutoffs. */
  drain(): Promise<void> {
    this.close();
    return this.#draining ??= this.#flush();
  }

  async #flush(): Promise<void> {
    await Promise.allSettled([...this.#pending.values()].map((p) => p.work));
    const results = await Promise.allSettled(
      [...this.#pending].map(([userId, pending]) =>
        this.#delete(userId, pending)
      ),
    );
    const failures = results.filter((result) => result.status === 'rejected');
    if (failures.length) {
      throw new AggregateError(
        failures.map((failure) => failure.reason),
        'admin-http: removed admin sessions remain pending at shutdown',
      );
    }
  }

  async #delete(userId: string, pending: PendingRemoval): Promise<void> {
    const { removedAtMs, generation } = pending;
    await Promise.allSettled(this.#issuing.get(userId) ?? []);
    await revokeAdminUserSessions(this.db, userId, removedAtMs);
    if (pending.generation === generation) {
      this.#pending.delete(userId);
      this.#revision++;
    }
  }

  #start(userId: string, pending: PendingRemoval): void {
    pending.work = this.#delete(userId, pending);
    void pending.work.then(() => {
      pending.work = undefined;
      if (!this.#closed && this.#pending.get(userId) === pending) {
        this.#start(userId, pending);
      }
    }, (error) => {
      pending.work = undefined;
      console.error(
        'admin-http: failed to revoke removed admin sessions:',
        error,
      );
      if (this.#closed) return;
      pending.timer = setTimeout(() => {
        pending.timer = undefined;
        this.#start(userId, pending);
      }, pending.delayMs);
      pending.delayMs = Math.min(pending.delayMs * 2, MAX_REMOVAL_RETRY_MS);
    });
  }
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
export async function clearRestoredAdminSessions(
  conn: Pick<Conn, 'execute'>,
): Promise<void> {
  await conn.execute('DELETE FROM admin_sessions');
}
