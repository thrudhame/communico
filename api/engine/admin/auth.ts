import type { App } from '#engine/app.ts';
import { config } from '#engine/config.ts';
import { hashPassword, verifyPassword } from '#engine/tenant/users.ts';
import { AdminHttpError } from './errors.ts';
import {
  type AdminAuthentication,
  type AdminRemovalRevoker,
  adminUser,
  createAdminSession,
  isConfiguredAdmin,
  normalizeAdminLoginUser,
  revokeAdminSession,
} from './sessions.ts';

let dummyPasswordHash: string | undefined;

export async function signInAdmin(
  app: App,
  input: {
    username: string;
    password: string;
    deviceName: string;
    userAgent: string;
    nowMs: number;
  },
  revocations?: Pick<AdminRemovalRevoker, 'trackIssuance'>,
): Promise<AdminAuthentication & { token: string }> {
  const cfg = config();
  if (cfg.admin.users.length === 0) {
    throw new AdminHttpError(
      403,
      'admin_disabled',
      'No admin users configured',
    );
  }
  const identity = normalizeAdminLoginUser(
    input.username,
    app.tenant.serverName,
  );
  const account = identity && isConfiguredAdmin(identity.userId, cfg)
    ? await app.tenant.tx(async (tx) => {
      const profile = await tx.users.byLocalpart(identity.localpart);
      if (!profile || profile.deactivated) return null;
      const hash = await tx.credentials.hash(identity.localpart);
      return hash ? { profile, hash } : null;
    })
    : null;
  // Always perform password verification, even for an ineligible account.
  dummyPasswordHash ??= hashPassword(crypto.randomUUID());
  const verified = verifyPassword(
    account?.hash ?? dummyPasswordHash,
    input.password,
  );
  if (
    !identity || !account || !verified ||
    !isConfiguredAdmin(identity.userId, config())
  ) {
    throw new AdminHttpError(401, 'invalid_credentials', 'Invalid credentials');
  }
  const user = adminUser(identity, account.profile);
  const issuance = createAdminSession(app.server, user, input, cfg);
  const issued = await (revocations?.trackIssuance(user.userId, issuance) ??
    issuance);
  // Deactivation may have committed and swept the old sessions between
  // credential verification and this insert into a different database.
  const profile = await app.tenant.tx((tx) =>
    tx.users.byLocalpart(user.localpart)
  );
  if (
    !profile || profile.deactivated || !isConfiguredAdmin(user.userId, config())
  ) {
    await revokeAdminSession(app.server, issued.session.id, user.userId);
    throw new AdminHttpError(401, 'invalid_credentials', 'Invalid credentials');
  }
  return { user, ...issued };
}
