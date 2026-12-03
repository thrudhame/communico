import { canonicalJson } from '#engine/canonical.ts';
import { scan } from '#engine/backup/checks.ts';
import type { ArchiveFact } from '#engine/facade/restore-log.ts';
import type { CapturedQuery } from '#engine/store/inspect.ts';
import type { DeviceOperation } from './device-source.ts';
import type { SignatureOperation } from './signature-operations.ts';
import { type AuthorityFact, tenantAuthority } from './session-authority.ts';
import {
  type DevicePublication,
  devicePublication,
  readFrozenDeviceBody,
} from './device-stream.ts';

type DeviceLocator = readonly string[];
export type ArchivedDeviceInput =
  & { locator: DeviceLocator; localpart: string; bytes: string }
  & (
    | {
      kind: 'device-operation';
      operation: DeviceOperation;
      creation: AuthorityFact | null;
    }
    | { kind: 'signature-operation'; operation: SignatureOperation }
    | {
      kind: 'device-publication';
      operation: DevicePublication;
      body: Awaited<ReturnType<typeof readFrozenDeviceBody>>;
    }
    | { kind: 'fallback-use' }
    | { kind: 'fallback-history' }
    | { kind: 'signing-operation' }
  );

export function archivedDeviceEntryId(server: string, locator: DeviceLocator) {
  const [table, id, wire] = locator;
  switch (table) {
    case 'device_stream_publications':
      return 'device:wire:' + canonicalJson([server, id, wire]);
    case 'fallback_use_intents':
      return 'device:fallback-use:' + id;
    default:
      return 'device:' + table + ':' + id;
  }
}

function deviceFact(server: string, input: ArchivedDeviceInput): ArchiveFact {
  return {
    id: archivedDeviceEntryId(server, input.locator),
    family: 'device',
    resource: canonicalJson([server, input.localpart]),
    key: input.locator,
    bytes: input.bytes,
  };
}

/** Native and imported copies of a dot are one fact. Native changes are not
 * inserted into device_operations by the ordinary source exporter. */
export async function archivedDeviceFacts(
  db: CapturedQuery,
  server: string,
  source: string,
  incarnation: string,
) {
  const output: ArchiveFact[] = [];
  const native = new Set<string>();
  for await (
    const row of scan(
      db,
      'e2ee_changes',
      "json_extract(payload,'$.operation.operationId') AS id",
      "json_extract(payload,'$.operation.source')=? AND json_extract(payload,'$.operation.incarnation')=?",
      [source, incarnation],
    )
  ) {
    native.add(String(row.id));
    const input = await readArchivedDevice(db, source, incarnation, [
      'device_operations',
      String(row.id),
    ]);
    if (input) output.push(deviceFact(server, input));
  }
  for (
    const table of [
      'device_operations',
      'signature_operations',
      'signing_operations',
    ] as const
  ) {
    for await (
      const row of scan(
        db,
        table,
        'operation_id',
        'source=? AND incarnation=?',
        [source, incarnation],
      )
    ) {
      if (
        table === 'device_operations' && native.has(String(row.operation_id))
      ) continue;
      const input = await readArchivedDevice(db, source, incarnation, [
        table,
        String(row.operation_id),
      ]);
      if (input) output.push(deviceFact(server, input));
    }
  }
  for await (
    const row of scan(
      db,
      'device_stream_publications',
      '*',
      'source=? AND incarnation=?',
      [source, incarnation],
    )
  ) {
    const input = await readArchivedDevice(db, source, incarnation, [
      'device_stream_publications',
      String(row.localpart),
      String(row.stream_id),
    ]);
    if (input) output.push(deviceFact(server, input));
  }
  for await (
    const row of scan(
      db,
      'fallback_use_intents',
      'identity',
      'edge_incarnation=?',
      [incarnation],
    )
  ) {
    const input = await readArchivedDevice(db, source, incarnation, [
      'fallback_use_intents',
      String(row.identity),
    ]);
    if (input) output.push(deviceFact(server, input));
  }
  // A generation's use history is not derivable from its final spare row.
  // Report one unavailable history scope, not a speculative use per key.
  for await (
    const row of scan(
      db,
      'authority_facts',
      'id',
      "node=? AND incarnation=? AND kind='device'",
      [source, incarnation],
    )
  ) {
    const input = await readArchivedDevice(db, source, incarnation, [
      'fallback-history',
      String(row.id),
    ]);
    if (input) output.push(deviceFact(server, input));
  }
  return output;
}

export async function readArchivedDevice(
  db: CapturedQuery,
  source: string,
  incarnation: string,
  locator: DeviceLocator,
): Promise<ArchivedDeviceInput | null> {
  const identity = await tenantAuthority(db);
  if (identity?.node !== source || identity.incarnation !== incarnation) {
    return null;
  }
  const [table, id, wire] = locator;
  if (
    !id || locator.length !== (table === 'device_stream_publications' ? 3 : 2)
  ) return null;
  const ownership = [source, incarnation];
  if (table === 'device_operations') {
    const rows = await db.query(
      `SELECT json_extract(payload,'$.operation') AS bytes FROM e2ee_changes
       WHERE json_extract(payload,'$.operation.operationId')=? AND json_extract(payload,'$.operation.source')=? AND json_extract(payload,'$.operation.incarnation')=?
       UNION ALL SELECT payload_json FROM device_operations WHERE operation_id=? AND source=? AND incarnation=?`,
      [id, ...ownership, id, ...ownership],
    );
    if (!rows.length) return null;
    const bytes = String(rows[0].bytes);
    const operation = JSON.parse(bytes) as DeviceOperation;
    if (
      rows.some((row) =>
        canonicalJson(JSON.parse(String(row.bytes))) !==
          canonicalJson(operation)
      )
    ) {
      throw new Error('archived device dot has conflicting native bytes');
    }
    const [row] = await db.query(
      "SELECT payload FROM authority_facts WHERE id=? AND kind='device' AND localpart=? AND node=? AND incarnation=?",
      [operation.deviceIncarnation, operation.localpart, ...ownership],
    );
    const creation = row
      ? JSON.parse(String(row.payload)) as AuthorityFact
      : null;
    return {
      kind: 'device-operation',
      locator,
      localpart: operation.localpart,
      bytes,
      operation,
      creation,
    };
  }
  if (table === 'signature_operations' || table === 'signing_operations') {
    const [row] = await db.query(
      `SELECT localpart,payload_json FROM ${table} WHERE operation_id=? AND source=? AND incarnation=?`,
      [id, ...ownership],
    );
    if (!row) return null;
    const base = {
      locator,
      localpart: String(row.localpart),
      bytes: String(row.payload_json),
    };
    return table === 'signature_operations'
      ? {
        ...base,
        kind: 'signature-operation',
        operation: JSON.parse(base.bytes) as SignatureOperation,
      }
      : { ...base, kind: 'signing-operation' };
  }
  if (table === 'device_stream_publications') {
    const [row] = await db.query(
      'SELECT * FROM device_stream_publications WHERE localpart=? AND stream_id=? AND source=? AND incarnation=?',
      [id, Number(wire), ...ownership],
    );
    if (!row || String(row.stream_id) !== wire) return null;
    const operation = devicePublication(id, row);
    const body = await readFrozenDeviceBody(db, operation);
    return {
      kind: 'device-publication',
      locator,
      localpart: id,
      bytes: canonicalJson([operation, body]),
      operation,
      body,
    };
  }
  if (table === 'fallback_use_intents') {
    const [row] = await db.query(
      // Algorithm-tagged uses belong to v4. The restore report inventories
      // them, but the legacy device replay lane cannot authorize them.
      "SELECT localpart,payload FROM fallback_use_intents WHERE identity=? AND edge_incarnation=? AND json_extract(payload,'$.algorithm') IS NULL",
      [id, incarnation],
    );
    return row
      ? {
        kind: 'fallback-use',
        locator,
        localpart: String(row.localpart),
        bytes: String(row.payload),
      }
      : null;
  }
  if (table === 'fallback-history') {
    const [row] = await db.query(
      "SELECT localpart,payload FROM authority_facts WHERE id=? AND node=? AND incarnation=? AND kind='device'",
      [id, ...ownership],
    );
    return row
      ? {
        kind: 'fallback-history',
        locator,
        localpart: String(row.localpart),
        bytes: String(row.payload),
      }
      : null;
  }
  return null;
}
