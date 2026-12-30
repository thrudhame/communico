// Short-lived, single-use credentials for Matrix m.login.token. Plaintext
// tokens exist only in the issuance response and the consuming request; SQLite
// retains their SHA-256 digests. Issuance revalidates UIAA and account authority
// in the same transaction as token creation.
import { Buffer } from 'node:buffer';
import { MatrixError } from '#engine/matrix-error.ts';
import type { Conn } from '#engine/store/db.ts';
import { hashToken } from '#engine/tenant/auth.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import { uiaAction, type UiaAuthorization } from '#engine/tenant/uia.ts';

export const LOGIN_TOKEN_LIFETIME_MS = 120_000;

export const LOGIN_TOKENS_SQL = `
CREATE TABLE login_tokens(token_hash TEXT PRIMARY KEY NOT NULL, localpart TEXT NOT NULL REFERENCES users(localpart), expires_ms INTEGER NOT NULL, created_ms INTEGER NOT NULL);
CREATE INDEX login_tokens_expires ON login_tokens(expires_ms);
`;

export async function insertLoginToken(
  conn: Conn,
  hash: string,
  localpart: string,
  expires: number,
  created: number,
): Promise<void> {
  await conn.execute(
    'INSERT INTO login_tokens(token_hash,localpart,expires_ms,created_ms) VALUES(?,?,?,?)',
    [hash, localpart, expires, created],
  );
}

export async function expireLoginTokens(
  conn: Conn,
  now: number,
): Promise<void> {
  await conn.execute('DELETE FROM login_tokens WHERE expires_ms<=?', [now]);
}

export async function issueLoginToken(
  tenant: Tenant,
  localpart: string,
  { authorization, now }: { authorization: UiaAuthorization; now: number },
): Promise<{ login_token: string; expires_in_ms: number }> {
  return await tenant.tx(async (tx) => {
    await tx.uia.authorize(authorization, {
      localpart,
      action: uiaAction('login.get_token', {}),
    });
    const account = await tx.users.byLocalpart(localpart);
    if (account === null || account.deactivated) {
      throw new MatrixError(403, 'M_FORBIDDEN', 'active account required');
    }
    await tx.loginTokens.expire(now);
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32)))
      .toString('base64url');
    await tx.loginTokens.insert(
      await hashToken(token),
      localpart,
      now + LOGIN_TOKEN_LIFETIME_MS,
      now,
    );
    return { login_token: token, expires_in_ms: LOGIN_TOKEN_LIFETIME_MS };
  });
}

/** Consume at most one live row. The conditional delete is the single-use
 * fence; a competing attempt that did not delete exactly that row gets null. */
export async function consumeLoginToken(
  conn: Conn,
  token: string,
  now: number,
): Promise<string | null> {
  if (typeof token !== 'string' || token.length === 0) return null;
  const hash = await hashToken(token);
  const [row] = await conn.query(
    'SELECT localpart FROM login_tokens WHERE token_hash=? AND expires_ms>?',
    [hash, now],
  );
  if (!row) return null;
  const localpart = String(row.localpart);
  const deleted = await conn.execute(
    'DELETE FROM login_tokens WHERE token_hash=? AND localpart=? AND expires_ms>?',
    [hash, localpart, now],
  );
  return deleted === 1 ? localpart : null;
}

export async function clearUserLoginTokens(
  conn: Conn,
  localpart: string,
): Promise<number> {
  return await conn.execute('DELETE FROM login_tokens WHERE localpart=?', [
    localpart,
  ]);
}

export async function clearRestoredLoginTokens(conn: Conn): Promise<number> {
  return await conn.execute('DELETE FROM login_tokens');
}
