import type { App } from '#engine/app.ts';
import { deactivateAccount } from '#engine/client/account.ts';
import type { Config } from '#engine/config.ts';
import { splitId } from '#engine/ids.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { Tenant, TenantTx } from '#engine/tenant/index.ts';
import {
  changePassword,
  registerUser,
  type UserSummaryPageOptions,
  type UserSummaryRow,
} from '#engine/tenant/users.ts';
import { AdminHttpError } from './errors.ts';
import type { AdminEventBus } from './events.ts';
import {
  adminUser,
  isConfiguredAdmin,
  revokeAdminUserSessions,
} from './sessions.ts';

export const ADMIN_USERS_PAGE = { limit: 100, maxLimit: 500 };

function localUser(tenant: Tenant, userId: string): string {
  const { localpart, server } = splitId(userId);
  // Lookups address an exact MXID, including previously stored localparts.
  // Apply current registration rules only when creating an account.
  if (!userId.startsWith('@') || !localpart || server !== tenant.serverName) {
    throw new AdminHttpError(
      400,
      'invalid_user_id',
      'Expected a local user ID',
    );
  }
  return localpart;
}

function missingUser(): AdminHttpError {
  return new AdminHttpError(404, 'not_found', 'User not found');
}

async function requireUser(tx: TenantTx, localpart: string): Promise<void> {
  if (!await tx.users.exists(localpart)) throw missingUser();
}

function userSummary(tenant: Tenant, cfg: Config, row: UserSummaryRow) {
  const { localpart, deactivated, deviceCount, sessionCount } = row;
  const userId = `@${localpart}:${tenant.serverName}`;
  return {
    ...adminUser({ userId, localpart }, row),
    deactivated,
    isAdmin: isConfiguredAdmin(userId, cfg),
    deviceCount,
    sessionCount,
  };
}

export async function listAdminUsers(
  tenant: Tenant,
  cfg: Config,
  {
    search = '',
    includeDeactivated = false,
    limit = ADMIN_USERS_PAGE.limit,
    offset = 0,
  }: Partial<UserSummaryPageOptions> = {},
) {
  const { rows, total } = await tenant.tx(
    (tx) => tx.users.summaryPage({ search, includeDeactivated, limit, offset }),
    { readOnly: true },
  );
  return {
    users: rows.map((row) => userSummary(tenant, cfg, row)),
    offset,
    limit,
    total,
  };
}

export async function getAdminUser(
  tenant: Tenant,
  cfg: Config,
  userId: string,
) {
  const localpart = localUser(tenant, userId);
  return await tenant.tx(async (tx) => {
    const row = await tx.users.summary(localpart);
    if (!row) throw missingUser();
    return {
      ...userSummary(tenant, cfg, row),
      devices: await devicesWithSessions(tx, localpart),
    };
  }, { readOnly: true });
}

export async function createAdminUser(
  tenant: Tenant,
  { username, password, displayName }: {
    username: string;
    password: string;
    displayName?: string;
  },
): Promise<string> {
  try {
    const result = await registerUser(tenant, {
      localpart: username,
      password,
      displayName,
      accessToken: null,
    });
    return result.user_id;
  } catch (error) {
    if (error instanceof MatrixError) {
      if (error.errcode === 'M_USER_IN_USE') {
        throw new AdminHttpError(409, 'user_exists', 'User already exists');
      }
      if (
        error.errcode === 'M_INVALID_USERNAME' ||
        error.errcode === 'M_BAD_REQUEST'
      ) {
        throw new AdminHttpError(
          400,
          'invalid_body',
          'Invalid username or password',
        );
      }
    }
    throw error;
  }
}

export async function resetAdminUserPassword(
  app: App,
  userId: string,
  { password, logoutDevices = true }: {
    password: string;
    logoutDevices?: boolean;
  },
): Promise<void> {
  const localpart = localUser(app.tenant, userId);
  try {
    await changePassword(app.tenant, localpart, password, {
      logoutDevices,
      requireActive: true,
    });
  } catch (error) {
    if (error instanceof MatrixError) {
      if (error.errcode === 'M_NOT_FOUND') throw missingUser();
      if (error.errcode === 'M_USER_DEACTIVATED') {
        throw new AdminHttpError(
          409,
          'user_deactivated',
          'User is deactivated',
        );
      }
    }
    throw error;
  }
}

export async function deactivateAdminUser(
  app: App,
  events: AdminEventBus,
  actorUserId: string,
  userId: string,
  { erase = false }: { erase?: boolean },
): Promise<void> {
  const localpart = localUser(app.tenant, userId);
  if (actorUserId === userId) {
    throw new AdminHttpError(
      400,
      'cannot_deactivate_self',
      'Cannot deactivate your own account',
    );
  }
  await app.tenant.tx((tx) => requireUser(tx, localpart), { readOnly: true });
  await deactivateAccount(app, localpart, erase);
  // Close sockets as soon as the tenant deactivation is committed, even
  // if durable session cleanup needs to be retried.
  events.revokeUser(userId);
  await revokeAdminUserSessions(app.server, userId);
}

async function devicesWithSessions(tx: TenantTx, localpart: string) {
  const devices = await tx.devices.ofUser(localpart);
  const counts = new Map<string, number>();
  for (const { device_id, generation } of await tx.tokens.ofUser(localpart)) {
    if (device_id === null) continue;
    const key = JSON.stringify([device_id, generation]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return devices.map(function summarize(device) {
    const { device_id: deviceId, display_name: displayName, generation } =
      device;
    return {
      deviceId,
      displayName,
      sessionCount: counts.get(JSON.stringify([deviceId, generation])) ?? 0,
    };
  });
}

export function listAdminUserDevices(tenant: Tenant, userId: string) {
  const localpart = localUser(tenant, userId);
  return tenant.tx(async (tx) => {
    await requireUser(tx, localpart);
    return await devicesWithSessions(tx, localpart);
  }, { readOnly: true });
}

export async function deleteAdminUserDevice(
  app: App,
  userId: string,
  deviceId: string,
): Promise<void> {
  const localpart = localUser(app.tenant, userId);
  await app.tenant.tx(async (tx) => {
    await requireUser(tx, localpart);
    if (!await tx.devices.exists(deviceId, localpart)) {
      throw new AdminHttpError(404, 'not_found', 'Device not found');
    }
    await tx.devices.delete(deviceId, localpart);
  });
}
