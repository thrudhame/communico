// The existing immutable device change log owns public semantic export intent.
// Numeric generations are local handles; only the authority fact names a device
// incarnation across nodes. No consuming key inventory enters this record.
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import {
  localAuthorIncarnation,
  localAuthorIncarnations,
} from '#engine/facade/restore-author.ts';
import type { Conn } from '#engine/store/db.ts';
import type { DeviceIdentity } from '#engine/tenant/devices.ts';
import type { Json } from '#engine/tenant/e2ee.ts';
import {
  authorityFactOwnerMatches,
  tenantAuthority,
} from '#engine/tenant/session-authority.ts';
import { appendDeviceChange } from '#engine/tenant/changes.ts';
import { nextCounter } from '#engine/tenant/accountdata.ts';
import type { DeviceWire } from '#engine/tenant/device-stream.ts';
import { mergeDeviceFacts } from './device-fact-merge.ts';

export type DeviceOperation = {
  version: 1;
  operationId: string;
  source: string;
  incarnation: string;
  sequence: number;
  localpart: string;
  deviceId: string;
  deviceIncarnation: string;
  predecessors?: string[];
  value: { displayName: string | null; keys: Json | null } | null;
  payloadHash: string;
  wire?: DeviceWire;
};

/** Both local and imported logs feed the same per-creation causal merge. */
export async function deviceValueOperations(
  conn: Conn,
  localpart: string,
  deviceIncarnation?: string,
) {
  const values = deviceIncarnation === undefined
    ? [localpart]
    : [localpart, deviceIncarnation];
  const local = await conn.query(
    "SELECT json_extract(payload,'$.operation') AS payload_json FROM e2ee_changes WHERE localpart=? AND json_extract(payload,'$.operation') IS NOT NULL" +
      (deviceIncarnation === undefined
        ? ''
        : " AND json_extract(payload,'$.operation.deviceIncarnation')=?"),
    values,
  );
  const imported = await conn.query(
    'SELECT payload_json FROM device_operations WHERE localpart=?' +
      (deviceIncarnation === undefined ? '' : ' AND device_incarnation=?'),
    values,
  );
  return [...local, ...imported].map((row) =>
    JSON.parse(String(row.payload_json)) as DeviceOperation
  );
}

export function mergeDeviceValues(operations: readonly DeviceOperation[]) {
  return mergeDeviceFacts(operations.map((operation) => ({
    id: operation.operationId,
    node: operation.source,
    incarnation: operation.incarnation,
    seq: operation.sequence,
    predecessors: operation.predecessors,
    operation,
  })));
}

export async function deviceChangeOperation(
  conn: Conn,
  device: DeviceIdentity,
  pos: number,
  value: DeviceOperation['value'],
  wire?: DeviceWire,
): Promise<DeviceOperation | null> {
  const identity = await tenantAuthority(conn);
  if (!identity) return null;
  const [mapping] = await conn.query(
    "SELECT d.incarnation,f.node,f.incarnation AS source_incarnation FROM authority_devices d JOIN authority_facts f ON f.id=d.incarnation AND f.kind='device' AND f.localpart=d.localpart AND json_extract(f.payload,'$.deviceId')=d.device_id WHERE d.localpart=? AND d.device_id=? AND d.generation=?",
    [device.localpart, device.deviceId, device.generation],
  );
  if (
    !mapping || !await authorityFactOwnerMatches(
      conn,
      {
        node: String(mapping.node),
        incarnation: String(mapping.source_incarnation),
      },
      identity.node,
      identity.incarnation,
    )
  ) {
    throw new Error('public device intent lacks its owning incarnation');
  }
  const incarnation = await localAuthorIncarnation(
    conn,
    identity.node,
    identity.incarnation,
  );
  const sequence = incarnation === identity.incarnation
    ? pos
    : await nextCounter(
      conn,
      canonicalJson(['device', identity.node, incarnation]),
    );
  const body = {
    version: 1 as const,
    operationId: canonicalJson([
      identity.node,
      incarnation,
      'device',
      sequence,
    ]),
    source: identity.node,
    incarnation,
    sequence,
    localpart: device.localpart,
    deviceId: device.deviceId,
    deviceIncarnation: String(mapping.incarnation),
    predecessors: mergeDeviceValues(
      await deviceValueOperations(
        conn,
        device.localpart,
        String(mapping.incarnation),
      ),
    )
      .frontier.map(({ id }) => id).sort(),
    value,
    ...(wire ? { wire } : {}),
  };
  return {
    ...body,
    payloadHash: createHash('sha256').update(canonicalJson(body)).digest('hex'),
  };
}

/** First export, including an upgrade of an already active F2 owner, captures
 * current material under the registry's exact incarnation. Historical F1 or
 * pre-upgrade rows are never relabeled as globally bound source evidence. */
export async function captureDeviceOperations(
  conn: Conn,
  localpart: string,
): Promise<DeviceOperation[]> {
  const identity = await tenantAuthority(conn);
  if (!identity) return [];
  for (
    const row of await conn.query(
      "SELECT d.device_id,d.generation,a.incarnation FROM devices d LEFT JOIN authority_devices a ON a.localpart=d.localpart AND a.device_id=d.device_id AND a.generation=d.generation WHERE d.localpart=? AND NOT EXISTS(SELECT 1 FROM e2ee_changes c WHERE c.localpart=d.localpart AND c.device_id=d.device_id AND json_extract(c.payload,'$.operation.deviceIncarnation')=a.incarnation)",
      [localpart],
    )
  ) {
    await appendDeviceChange(conn, {
      localpart,
      deviceId: String(row.device_id),
      generation: Number(row.generation),
    });
  }
  const authors = await localAuthorIncarnations(
    conn,
    identity.node,
    identity.incarnation,
  );
  return (await conn.query(
    "SELECT payload FROM e2ee_changes WHERE localpart=? AND json_extract(payload,'$.operation.source')=? AND json_extract(payload,'$.operation.incarnation') IN (SELECT value FROM json_each(?)) ORDER BY pos",
    [localpart, identity.node, canonicalJson(authors)],
  )).map((row) => JSON.parse(String(row.payload)).operation as DeviceOperation);
}
