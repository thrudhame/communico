import { canonicalJson } from '#engine/canonical.ts';
import type { DeviceDelta } from '#engine/e2ee-remote.ts';
import type { Json } from '#engine/e2ee-wire.ts';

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
