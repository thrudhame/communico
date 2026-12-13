// api/engine/tenant/txns.ts — client transaction ids (M4): idempotency
// scoped to (device, endpoint, txn) - a repeat send returns the recorded
// event_id regardless of content (Complement txnid_test.go).
import type { Conn } from '#engine/store/db.ts';
import type { Tenant, TenantRead } from '#engine/tenant/index.ts';
import type { Pdu } from '#engine/pdu.ts';
import type {
  LocalSubmission,
  PreparedSubmission,
} from '#engine/room/ingest.ts';
import { assertCanonicalNumbers, canonicalJson } from '#engine/canonical.ts';
import type { DeviceIdentity } from '#engine/tenant/devices.ts';
import { deviceById } from '#engine/tenant/devices.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { CompletionTarget } from '#engine/room/completion.ts';
import { finishCompletion } from './completion.ts';
import { createHash } from 'node:crypto';

export async function deviceIdentity(
  tenant: TenantRead,
  localpart: string,
  deviceId: string,
  generation?: number,
): Promise<DeviceIdentity> {
  const row = await tenant.tx((tx) => tx.devices.byId(deviceId, localpart));
  if (
    row === null || (generation !== undefined && row.generation !== generation)
  ) throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'device no longer exists');
  return { localpart, deviceId, generation: row.generation };
}

function scope(device: DeviceIdentity): [string, string, number] {
  return [device.localpart, device.deviceId, device.generation];
}

async function requireCurrent(
  conn: Conn,
  device: DeviceIdentity,
): Promise<void> {
  const row = await deviceById(conn, device.deviceId, device.localpart);
  if (row === null || row.generation !== device.generation) {
    throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'device no longer exists');
  }
}

export type TransactionEndpoint =
  | { kind: 'send'; roomId: string; eventType: string }
  | { kind: 'redact'; roomId: string; eventId: string };

export function endpointKey(endpoint: TransactionEndpoint): string {
  return JSON.stringify([
    endpoint.kind,
    endpoint.roomId,
    endpoint.kind === 'send' ? endpoint.eventType : endpoint.eventId,
  ]);
}

export function transactionPayload(content: Record<string, unknown>): string {
  assertCanonicalNumbers(content);
  return createHash('sha256').update(canonicalJson(content)).digest('hex');
}

export async function replayTransaction(
  tenant: Tenant,
  device: DeviceIdentity | null,
  endpoint: TransactionEndpoint,
  txnId: string,
  payload: string,
) {
  if (!device) return null;
  const inspect = () =>
    tenant.tx(async (tx) =>
      await tx.txns.portable(device, endpoint, txnId, payload) ?? null
    );
  const local = await inspect();
  if (local !== null || !tenant.requireTransactionCut) return local;
  await tenant.requireTransactionCut(device);
  return await inspect();
}

// --- conn-level rows (bound on TenantTx) -----------------------------------

export async function transactionById(
  conn: Conn,
  device: DeviceIdentity,
  endpoint: TransactionEndpoint,
  txnId: string,
): Promise<string | null> {
  const rows = await conn.query(
    'SELECT event_id FROM transactions WHERE localpart = ? AND device_id = ? AND generation = ? AND endpoint = ? AND txn_id = ? AND completed = 1',
    [...scope(device), endpointKey(endpoint), txnId],
  );
  return rows.length === 0 ? null : String(rows[0].event_id);
}

export async function insertTransaction(
  conn: Conn,
  device: DeviceIdentity,
  endpoint: TransactionEndpoint,
  txnId: string,
  eventId: string,
): Promise<void> {
  await requireCurrent(conn, device);
  await conn.execute(
    `INSERT INTO transactions (localpart, device_id, generation, endpoint, room_id, txn_id, event_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (localpart, device_id, generation, endpoint, txn_id) DO NOTHING`,
    [...scope(device), endpointKey(endpoint), endpoint.roomId, txnId, eventId],
  );
}

// --- tenant-level behaviour --------------------------------------------------

/** The recorded event_id for a (device, endpoint, txn), or null. */
export async function lookupTransaction(
  tenant: Tenant,
  device: DeviceIdentity,
  endpoint: TransactionEndpoint,
  txnId: string,
): Promise<string | null> {
  return await tenant.tx((tx) => tx.txns.lookup(device, endpoint, txnId));
}

/** Record a (device, endpoint, txn) -> event_id after a successful send. */
export async function recordTransaction(
  tenant: Tenant,
  device: DeviceIdentity,
  endpoint: TransactionEndpoint,
  txnId: string,
  eventId: string,
): Promise<void> {
  await tenant.tx((tx) => tx.txns.record(device, endpoint, txnId, eventId));
}

/** The sending device's local echo metadata, resolved from durable receipts. */
export async function transactionForEvent(
  tenant: Tenant,
  device: DeviceIdentity,
  roomId: string,
  eventId: string,
): Promise<string | null> {
  return await tenant.tx((tx) => tx.txns.forEvent(device, roomId, eventId));
}

/** Resolve one sending-device generation for the renderer's whole event batch.
 * A deleted/replaced device never discloses the old generation's receipts. */
export async function transactionsForDeviceEvents(
  tenant: import('./index.ts').TenantRead,
  localpart: string,
  deviceId: string,
  roomId: string,
  eventIds: readonly string[],
): Promise<Map<string, string>> {
  if (!eventIds.length) return new Map();
  return await tenant.tx(async (tx) => {
    const device = await tx.devices.byId(deviceId, localpart);
    const result = new Map<string, string>();
    if (device === null) return result;
    for (const eventId of new Set(eventIds)) {
      const txn = await tx.txns.forEvent(
        { localpart, deviceId, generation: device.generation },
        roomId,
        eventId,
      );
      if (txn !== null) result.set(eventId, txn);
    }
    return result;
  });
}

export async function transactionIdForEvent(
  conn: Conn,
  device: DeviceIdentity,
  roomId: string,
  eventId: string,
): Promise<string | null> {
  const rows = await conn.query(
    'SELECT txn_id FROM transactions WHERE localpart = ? AND device_id = ? AND generation = ? AND room_id = ? AND event_id = ? AND completed = 1 ORDER BY txn_id LIMIT 1',
    [...scope(device), roomId, eventId],
  );
  return rows.length === 0 ? null : String(rows[0].txn_id);
}

export async function submissionById(
  conn: Conn,
  device: DeviceIdentity,
  endpoint: TransactionEndpoint,
  txnId: string,
): Promise<PreparedSubmission | null> {
  const rows = await conn.query(
    'SELECT event_id, pending_pdu FROM transactions WHERE localpart = ? AND device_id = ? AND generation = ? AND endpoint = ? AND txn_id = ?',
    [...scope(device), endpointKey(endpoint), txnId],
  );
  if (rows.length === 0) return null;
  return {
    eventId: String(rows[0].event_id),
    pdu: rows[0].pending_pdu === null
      ? null
      : JSON.parse(String(rows[0].pending_pdu)) as Pdu,
  };
}

export async function prepareSubmission(
  conn: Conn,
  device: DeviceIdentity,
  endpoint: TransactionEndpoint,
  txnId: string,
  pdu: Pdu,
): Promise<PreparedSubmission> {
  await requireCurrent(conn, device);
  await conn.execute(
    `INSERT INTO transactions(localpart, device_id, generation, endpoint, room_id, txn_id, event_id, pending_pdu, completed)
     VALUES(?,?,?,?,?,?,?,?,0) ON CONFLICT(localpart, device_id, generation, endpoint, txn_id) DO NOTHING`,
    [
      ...scope(device),
      endpointKey(endpoint),
      endpoint.roomId,
      txnId,
      String(pdu.event_id),
      canonicalJson(pdu),
    ],
  );
  const row = await submissionById(conn, device, endpoint, txnId);
  if (row === null) throw new Error('E_SUBMISSION_MISSING');
  return row;
}

export async function finishSubmission(
  conn: Conn,
  device: DeviceIdentity,
  endpoint: TransactionEndpoint,
  txnId: string,
  eventId: string,
  accepted: boolean,
  target?: CompletionTarget,
): Promise<void> {
  const key = [...scope(device), endpointKey(endpoint), txnId, eventId];
  if (accepted) {
    await conn.execute(
      'UPDATE transactions SET completed = 1, pending_pdu = NULL WHERE localpart = ? AND device_id = ? AND generation = ? AND endpoint = ? AND txn_id = ? AND event_id = ? AND (completed != 1 OR pending_pdu IS NOT NULL)',
      key,
    );
    if (target !== undefined) {
      await finishCompletion(
        conn,
        device,
        endpointKey(endpoint),
        txnId,
        target,
      );
    }
  } else {
    await conn.execute(
      'DELETE FROM transactions WHERE localpart = ? AND device_id = ? AND generation = ? AND endpoint = ? AND txn_id = ? AND event_id = ? AND completed = 0',
      key,
    );
  }
}

// The room owns serialization; the tenant owns the durable command and receipt.
// No tenant transaction encloses a room mutation or survives a callback.
export function transactionSubmission(
  tenant: Tenant,
  device: DeviceIdentity | null,
  endpoint: TransactionEndpoint,
  txnId: string,
  payloadHash?: string,
  session?: string,
): LocalSubmission | undefined {
  if (device === null) return undefined;
  return {
    lookup: () =>
      tenant.tx((tx) => tx.txns.submission(device, endpoint, txnId)),
    prepare: (pdu, admit) =>
      tenant.tx((tx) => {
        if (admit) tx.admit(admit);
        return tx.txns.prepare(
          device,
          endpoint,
          txnId,
          pdu,
          session,
          payloadHash,
        );
      }),
    confirm: payloadHash && tenant.requireTransactionCut
      ? async ({ eventId }) => {
        await tenant.requireTransactionCut!(device);
        const other = await tenant.tx(async (tx) =>
          await tx.txns.portable(device, endpoint, txnId, payloadHash, true)
        );
        if (other != null && other !== eventId) {
          throw new MatrixError(
            503,
            'M_UNAVAILABLE',
            'original transaction is available on retry',
          );
        }
      }
      : undefined,
    finish: (eventId, accepted, target) =>
      tenant.tx((tx) =>
        tx.txns.finish(
          device,
          endpoint,
          txnId,
          eventId,
          accepted,
          target,
          payloadHash,
        )
      ),
  };
}
