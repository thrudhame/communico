import { canonicalJson } from '#engine/canonical.ts';
import type { DeviceDelta } from '#engine/e2ee-remote.ts';
import type { Json } from '#engine/e2ee-wire.ts';
import type { Conn } from '#engine/store/db.ts';

type DeviceEffect =
  | { kind: 'reset' | 'unchanged'; removedDevice: null }
  | { kind: 'create' | 'replace'; key: Json; removedDevice: null }
  | { kind: 'remove-by-omission' | 'explicit-delete'; removedDevice: string };

/** Interpret a received update for the remote key view. A reset names no
 * mutation. An ordinary keyless update removes the old key, not the device. */
export function classifyDeviceDelta(
  delta: DeviceDelta,
  prior?: Json,
): DeviceEffect {
  if (!delta.prev.length) return { kind: 'reset', removedDevice: null };
  if (delta.deleted) {
    return { kind: 'explicit-delete', removedDevice: delta.id };
  }
  if (delta.key === null) {
    return { kind: 'remove-by-omission', removedDevice: delta.id };
  }
  if (prior === undefined) {
    return { kind: 'create', key: delta.key, removedDevice: null };
  }
  return canonicalJson(prior) === canonicalJson(delta.key)
    ? { kind: 'unchanged', removedDevice: null }
    : { kind: 'replace', key: delta.key, removedDevice: null };
}

/** Both live admission and migration derive the query fence from the effect. */
export async function insertPendingDeviceUpdate(
  tx: Conn,
  delta: DeviceDelta,
  revision: number,
): Promise<void> {
  const effect = classifyDeviceDelta(delta);
  await tx.execute(
    'INSERT INTO remote_device_pending VALUES(?,?,?,?,?,?)',
    [
      delta.user,
      revision,
      revision,
      effect.kind === 'reset' ? null : delta.stream,
      effect.removedDevice,
      JSON.stringify(delta),
    ],
  );
}
