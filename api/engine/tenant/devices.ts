// api/engine/tenant/devices.ts — device rows and their cascade: deleting
// devices removes their tokens (and those tokens' pushers and refresh
// rows) with them.
import { currentGeneration } from '#engine/store/generation.ts';
import type { Conn } from '#engine/store/db.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { nextCounter } from '#engine/tenant/accountdata.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import { appendDeviceChange } from '#engine/tenant/changes.ts';
import {
  forgetDeviceSignatures,
  signingCollision,
} from '#engine/tenant/cross-signing.ts';
import { config } from '#engine/config.ts';
import { forgetClientCompletions } from './completion.ts';
import { deletePushersForToken } from '#engine/tenant/pushers.ts';
import { uiaAction, type UiaAuthorization } from '#engine/tenant/uia.ts';
import { cancelToDeviceTargets } from './todevice-routing.ts';
import { publicDeviceMetadata } from './device-operations.ts';
import {
  assertDeviceOwner,
  recordDeviceCreation,
  recordDeviceDeletion,
  recordRevocation,
  registryDevice,
} from '#engine/tenant/session-authority.ts';

export type DeviceRow = {
  device_id: string;
  generation: number;
  display_name: string | null;
};

export type DeviceIdentity = {
  localpart: string;
  deviceId: string;
  generation: number;
};

function deviceRow(row: Record<string, unknown>): DeviceRow {
  return {
    device_id: String(row.device_id),
    generation: Number(row.generation),
    display_name: row.display_name == null ? null : String(row.display_name),
  };
}

// --- conn-level rows (bound on TenantTx) -----------------------------------

// Upsert keeping an existing display name when none is given (register
// passes one explicitly; the login path does not).
export async function upsertDeviceRow(
  conn: Conn,
  deviceId: string,
  localpart: string,
  displayName: string | null,
): Promise<void> {
  await assertDeviceOwner(conn, localpart, deviceId);
  await signingCollision(conn, localpart, deviceId);
  const existing = await deviceById(conn, deviceId, localpart);
  if (existing !== null) {
    if (displayName !== null) {
      await renameDevice(conn, deviceId, localpart, displayName);
    }
    return;
  }
  const generation = await nextCounter(conn, 'device_generation');
  await conn.execute(
    'INSERT INTO devices(device_id, localpart, generation, display_name) VALUES(?,?,?,?)',
    [deviceId, localpart, generation, displayName],
  );
  await recordDeviceCreation(conn, localpart, deviceId, generation);
  await appendDeviceChange(conn, { localpart, deviceId, generation });
}

export async function deviceById(
  conn: Conn,
  deviceId: string,
  localpart: string,
): Promise<DeviceRow | null> {
  const rows = await conn.query(
    `SELECT device_id, generation, display_name FROM ${
      currentGeneration(conn).tenant.devices
    } WHERE device_id = ? AND localpart = ?`,
    [deviceId, localpart],
  );
  return rows.length === 0 ? null : deviceRow(rows[0]);
}

export async function devicesOfUser(
  conn: Conn,
  localpart: string,
): Promise<DeviceRow[]> {
  const rows = await conn.query(
    `SELECT device_id, generation, display_name FROM ${
      currentGeneration(conn).tenant.devices
    } WHERE localpart = ? ORDER BY device_id`,
    [localpart],
  );
  return rows.map(deviceRow);
}

/** Lifecycle existence is not possession of another issuer's mutable device
 * row. Deletion may target a known foreign incarnation without claiming its
 * metadata, tokens or pool as locally owned. */
export async function deviceExists(
  conn: Conn,
  deviceId: string,
  localpart: string,
): Promise<boolean> {
  const device = await registryDevice(conn, localpart, deviceId);
  if (!device) return await deviceById(conn, deviceId, localpart) !== null;
  return (await conn.query(
    "SELECT id FROM authority_facts WHERE localpart=? AND kind='delete' AND json_extract(payload,'$.target')=?",
    [localpart, device.id],
  )).length === 0;
}

export async function hasDevice(
  tenant: Tenant,
  localpart: string,
  deviceId: string,
): Promise<boolean> {
  return await tenant.tx((tx) => tx.devices.exists(deviceId, localpart));
}

export async function renameDevice(
  conn: Conn,
  deviceId: string,
  localpart: string,
  displayName?: string,
): Promise<boolean> {
  await assertDeviceOwner(conn, localpart, deviceId);
  const device = await deviceById(conn, deviceId, localpart);
  if (device === null) return false;
  if (displayName === undefined || device.display_name === displayName) {
    return true;
  }
  await conn.execute(
    'UPDATE devices SET display_name = ? WHERE device_id = ? AND localpart = ?',
    [displayName, deviceId, localpart],
  );
  await appendDeviceChange(conn, {
    localpart,
    deviceId,
    generation: device.generation,
  });
  return true;
}

export async function deleteDevice(
  conn: Conn,
  deviceId: string,
  localpart: string,
  record = true,
): Promise<void> {
  // Sole device lifecycle deletion: all consumers revoke through this owner.
  if (record) await recordDeviceDeletion(conn, localpart, deviceId);
  await forgetClientCompletions(conn, localpart, deviceId);
  await conn.execute(
    'DELETE FROM delayed_event_receipts WHERE localpart=? AND device_id=?',
    [localpart, deviceId],
  );
  const device = await deviceById(conn, deviceId, localpart);
  await cancelToDeviceTargets(conn, localpart, deviceId);
  await conn.execute(
    'DELETE FROM sliding_sync_positions WHERE connection_id IN (SELECT id FROM sliding_sync_connections WHERE localpart=? AND device_id=?)',
    [localpart, deviceId],
  );
  await conn.execute(
    'DELETE FROM sliding_sync_connections WHERE localpart=? AND device_id=?',
    [localpart, deviceId],
  );
  const tenant = await conn.query('SELECT server_name FROM tenant');
  await forgetDeviceSignatures(
    conn,
    '@' + localpart + ':' + tenant[0].server_name,
    deviceId,
    config().federation.bulkmaxbytes,
  );
  const tokens = await conn.query(
    'SELECT token FROM access_tokens WHERE localpart = ? AND device_id = ?',
    [localpart, deviceId],
  );
  if (record) {
    for (
      const row of await conn.query(
        'SELECT token FROM access_tokens WHERE localpart=? AND device_id=? UNION SELECT token FROM refresh_tokens WHERE localpart=? AND device_id=?',
        [localpart, deviceId, localpart, deviceId],
      )
    ) {
      await recordRevocation(conn, String(row.token));
    }
  }
  for (const row of tokens) {
    await deletePushersForToken(conn, String(row.token), record);
    await conn.execute('DELETE FROM refresh_tokens WHERE access_token = ?', [
      row.token,
    ]);
  }
  await conn.execute(
    'DELETE FROM refresh_tokens WHERE localpart = ? AND device_id = ?',
    [localpart, deviceId],
  );
  await conn.execute(
    'DELETE FROM access_tokens WHERE localpart = ? AND device_id = ?',
    [localpart, deviceId],
  );
  await conn.execute(
    'DELETE FROM transactions WHERE localpart = ? AND device_id = ?',
    [localpart, deviceId],
  );
  for (
    const table of [
      'device_keys',
      'one_time_keys',
      'fallback_keys',
      'key_pool_updates',
      'to_device_inbox',
      'to_device_transactions',
      'sync_deliveries',
      'device_ack',
    ]
  ) {
    await conn.execute(
      `DELETE FROM ${table} WHERE localpart=? AND device_id=?`,
      [localpart, deviceId],
    );
  }
  if (device !== null) {
    await appendDeviceChange(conn, {
      localpart,
      deviceId,
      generation: device.generation,
    }, true);
  }
  await conn.execute(
    'DELETE FROM devices WHERE device_id = ? AND localpart = ?',
    [deviceId, localpart],
  );
}

export async function deleteDevicesOfUser(
  conn: Conn,
  localpart: string,
  record = true,
): Promise<void> {
  for (const row of await devicesOfUser(conn, localpart)) {
    await deleteDevice(conn, row.device_id, localpart, record);
  }
}

// --- tenant-level behaviour --------------------------------------------------

/** Create or re-attach a device; an omitted display name keeps the old. */
export async function upsertDevice(
  tenant: Tenant,
  localpart: string,
  deviceId: string,
  displayName?: string,
): Promise<void> {
  await tenant.tx(
    (tx) => tx.devices.upsert(deviceId, localpart, displayName ?? null),
  );
}

/** Public metadata is distinct from possession of mutable execution rows. */
export async function deviceMetadata(conn: Conn, localpart: string) {
  return await publicDeviceMetadata(conn, localpart) ??
    (await devicesOfUser(conn, localpart)).map((row) => ({
      device_id: row.device_id,
      display_name: row.display_name,
    }));
}

/** One live device in the account's merged public metadata. */
export async function getDevice(
  tenant: Tenant,
  localpart: string,
  deviceId: string,
): Promise<Omit<DeviceRow, 'generation'> | null> {
  return (await listDevices(tenant, localpart)).find((row) =>
    row.device_id === deviceId
  ) ?? null;
}

export async function listDevices(
  tenant: Tenant,
  localpart: string,
): Promise<Omit<DeviceRow, 'generation'>[]> {
  return await tenant.tx((tx) => tx.devices.metadata(localpart));
}

/** Rename a device the localpart owns; false = not owned/not found. */
export async function updateDeviceName(
  tenant: Tenant,
  localpart: string,
  deviceId: string,
  displayName?: string,
): Promise<boolean> {
  return await tenant.tx((tx) =>
    tx.devices.rename(deviceId, localpart, displayName)
  );
}

/** Delete the named devices of localpart — their tokens and the tokens'
 * pushers and refresh rows go with them. */
export async function deleteDevices(
  tenant: Tenant,
  localpart: string,
  deviceIds: string[],
  authorization?: UiaAuthorization,
): Promise<void> {
  await tenant.tx(async (tx) => {
    if (authorization) {
      const name = authorization.request.action.name;
      if (name !== 'delete-device' && name !== 'delete-devices') {
        throw new MatrixError(
          403,
          'M_FORBIDDEN',
          'UIA action differs from device deletion',
        );
      }
      await tx.uia.authorize(authorization, {
        localpart,
        action: uiaAction(name, deviceIds),
      });
    }
    for (const deviceId of deviceIds) {
      await tx.devices.delete(deviceId, localpart);
    }
  });
}
