// Public material only. The issuer, refresh chain, private key pools and
// device delivery authorities are not moved by a public edit.
import { canonicalJson } from '#engine/canonical.ts';
import { config } from '#engine/config.ts';
import type { DomainBinding } from '#engine/facade/domain-control.ts';
import { integer, LinkError, object, text } from '#engine/facade/protocol.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { Conn } from '#engine/store/db.ts';
import { nextCounter } from './accountdata.ts';
import { appendImportedKeyNotice } from './changes.ts';
import { forgetDeviceSignatures } from './cross-signing.ts';
import type { DeviceIdentity } from './devices.ts';
import { type Json, validateUpload } from './e2ee.ts';
import { captureEmbeddedSignatures } from './signature-operations.ts';
import { registryDevice } from './session-authority.ts';
import { publicDeviceKeys } from './device-operations.ts';

export const ROAMING_DEVICES_SQL = `
CREATE TABLE roaming_device_cuts(pairing TEXT NOT NULL,grant_revision INTEGER NOT NULL,localpart TEXT NOT NULL,source TEXT NOT NULL,sequence INTEGER NOT NULL,signed_json TEXT NOT NULL,record_hash TEXT,bootstrap_hash TEXT,PRIMARY KEY(pairing,grant_revision,localpart,source,sequence));
CREATE TABLE roaming_device_edits(pairing TEXT NOT NULL,grant_revision INTEGER NOT NULL,localpart TEXT NOT NULL,source TEXT NOT NULL,incarnation TEXT NOT NULL,sequence INTEGER NOT NULL,body_json TEXT NOT NULL,result TEXT,PRIMARY KEY(pairing,grant_revision,localpart,source,incarnation,sequence));
CREATE TABLE roaming_device_views(pairing TEXT NOT NULL,grant_revision INTEGER NOT NULL,localpart TEXT NOT NULL,device_id TEXT NOT NULL,device_incarnation TEXT NOT NULL,PRIMARY KEY(pairing,grant_revision,localpart,device_id,device_incarnation));
CREATE TABLE roaming_client_receipts(pairing TEXT NOT NULL,grant_revision INTEGER NOT NULL,localpart TEXT NOT NULL,device_id TEXT NOT NULL,device_incarnation TEXT NOT NULL,endpoint TEXT NOT NULL,txn_id TEXT NOT NULL,source TEXT NOT NULL,payload_hash TEXT NOT NULL,event_id TEXT NOT NULL,status TEXT NOT NULL,PRIMARY KEY(pairing,grant_revision,localpart,device_id,device_incarnation,endpoint,txn_id,source));
CREATE TABLE roaming_room_admissions(pairing TEXT NOT NULL,grant_revision INTEGER NOT NULL,event_id TEXT NOT NULL,proof_json TEXT NOT NULL,PRIMARY KEY(pairing,grant_revision,event_id));
CREATE TABLE roaming_room_quarantine(room_id TEXT NOT NULL,event_id TEXT NOT NULL,reason TEXT NOT NULL,pdu_json TEXT NOT NULL,proof_json TEXT,PRIMARY KEY(room_id,event_id));
`;

export const ROAMING_RECEIPT_DELTA_SQL = `
ALTER TABLE roaming_client_receipts ADD COLUMN capture_pending INTEGER NOT NULL DEFAULT 1;
CREATE INDEX roaming_client_receipts_pending ON roaming_client_receipts(pairing,grant_revision,localpart,source) WHERE capture_pending=1;
`;

export type PublicDeviceEdit = { name: string } | { keys: Json };
export type DeviceEdit = PublicDeviceEdit & {
  sequence: number;
  deviceId: string;
  deviceIncarnation: string;
};
export type SettledDevice = {
  deviceId: string;
  deviceIncarnation: string;
  name: string | null;
  keys: Json | null;
};
export type ClientReceipt = {
  deviceId: string;
  deviceIncarnation: string;
  endpoint: string;
  txnId: string;
  payloadHash: string;
  eventId: string;
  status: 'prepared' | 'accepted' | 'rejected';
};
export type DeviceCut = {
  edits: DeviceEdit[];
  settled: SettledDevice[];
  through: number;
  receipts: ClientReceipt[];
};

function invalid(): never {
  throw new LinkError(
    'LINK_BAD_RECORD',
    'invalid roaming device material',
    400,
  );
}

const list = (raw: unknown): unknown[] => Array.isArray(raw) ? raw : invalid();

function validatedKeys(
  binding: DomainBinding,
  deviceId: string,
  raw: unknown,
): Json {
  try {
    const keys = object(raw);
    validateUpload(
      { device_keys: keys },
      `@${binding.localpart}:${binding.server}`,
      deviceId,
      config().e2ee,
    );
    return keys;
  } catch {
    return invalid();
  }
}

export function deviceCutOf(raw: unknown, binding: DomainBinding): DeviceCut {
  const cut = object(raw);
  let prior = 0;
  const edits = list(cut.edits).map((raw) => {
    const input = object(raw);
    const sequence = integer(input.sequence, 1);
    const deviceId = text(input.deviceId);
    const deviceIncarnation = text(input.deviceIncarnation);
    if (sequence <= prior) invalid();
    prior = sequence;
    return {
      sequence,
      deviceId,
      deviceIncarnation,
      ...(typeof input.name === 'string'
        ? { name: input.name }
        : { keys: validatedKeys(binding, deviceId, input.keys) }),
    };
  });
  const settled = list(cut.settled).map((raw) => {
    const input = object(raw);
    const deviceId = text(input.deviceId);
    if (input.name !== null && typeof input.name !== 'string') invalid();
    return {
      deviceId,
      deviceIncarnation: text(input.deviceIncarnation),
      name: input.name,
      keys: input.keys === null
        ? null
        : validatedKeys(binding, deviceId, input.keys),
    };
  });
  const through = integer(cut.through);
  const receipts = list(cut.receipts).map((raw): ClientReceipt => {
    const held = object(raw);
    const endpoint = text(held.endpoint);
    let path: unknown;
    try {
      path = JSON.parse(endpoint);
    } catch {
      invalid();
    }
    if (
      !Array.isArray(path) || path.length !== 3 ||
      (path[0] !== 'send' && path[0] !== 'redact') ||
      typeof path[1] !== 'string' || !path[1].startsWith('!') ||
      typeof path[2] !== 'string' || !path[2] ||
      canonicalJson(path) !== endpoint
    ) invalid();
    const payloadHash = text(held.payloadHash), eventId = text(held.eventId);
    const status = held.status;
    if (!/^[a-f0-9]{64}$/.test(payloadHash) || !eventId.startsWith('$')) {
      invalid();
    }
    if (
      status !== 'prepared' && status !== 'accepted' && status !== 'rejected'
    ) invalid();
    return {
      deviceId: text(held.deviceId),
      deviceIncarnation: text(held.deviceIncarnation),
      endpoint,
      txnId: text(held.txnId),
      payloadHash,
      eventId,
      status,
    };
  });
  const value = { edits, settled, through, receipts };
  if (
    (binding.source === 'home' ? edits.length || through : settled.length) ||
    (edits.length > 0 && through !== edits.at(-1)!.sequence) ||
    new Set(settled.map(({ deviceId }) => deviceId)).size !== settled.length ||
    canonicalJson(raw) !== canonicalJson(value)
  ) invalid();
  return value;
}

const scope = (
  binding: DomainBinding,
) => [binding.pairing, binding.grantRevision, binding.localpart];
const source = (
  binding: DomainBinding,
) => [...scope(binding), binding.source, binding.incarnation];

async function deviceRow(conn: Conn, binding: DomainBinding, deviceId: string) {
  return (await conn.query(
    `SELECT d.generation,d.display_name,a.incarnation,k.key_json FROM devices d
      JOIN authority_devices a USING(localpart,device_id,generation)
      LEFT JOIN device_keys k USING(localpart,device_id,generation)
      WHERE d.localpart=? AND d.device_id=?`,
    [binding.localpart, deviceId],
  ))[0];
}

export async function retainClientReceipt(
  conn: Conn,
  binding: DomainBinding,
  receipt: ClientReceipt,
  locallyAuthored: boolean,
) {
  const {
    deviceId,
    deviceIncarnation,
    endpoint,
    txnId,
    payloadHash,
    eventId,
    status,
  } = receipt;
  const [known] = await conn.query(
    "SELECT 1 FROM authority_facts WHERE id=? AND localpart=? AND kind='device' AND json_extract(payload,'$.deviceId')=?",
    [deviceIncarnation, binding.localpart, deviceId],
  );
  if (!known) invalid();
  const args = [
    ...scope(binding),
    deviceId,
    deviceIncarnation,
    endpoint,
    txnId,
    binding.source,
  ];
  const [retained] = await conn.query(
    'SELECT payload_hash,event_id,status FROM roaming_client_receipts WHERE pairing=? AND grant_revision=? AND localpart=? AND device_id=? AND device_incarnation=? AND endpoint=? AND txn_id=? AND source=?',
    args,
  );
  if (retained) {
    if (
      retained.payload_hash !== payloadHash || retained.event_id !== eventId ||
      (retained.status !== 'prepared' && status !== retained.status)
    ) invalid();
    if (retained.status !== status) {
      await conn.execute(
        'UPDATE roaming_client_receipts SET status=?,capture_pending=? WHERE pairing=? AND grant_revision=? AND localpart=? AND device_id=? AND device_incarnation=? AND endpoint=? AND txn_id=? AND source=?',
        [status, Number(locallyAuthored), ...args],
      );
    }
    return;
  }
  await conn.execute(
    `INSERT INTO roaming_client_receipts(
      pairing,grant_revision,localpart,device_id,device_incarnation,endpoint,txn_id,source,payload_hash,event_id,status,capture_pending
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    [...args, payloadHash, eventId, status, Number(locallyAuthored)],
  );
}

export async function lookupClientReceipt(
  conn: Conn,
  binding: DomainBinding,
  device: DeviceIdentity,
  endpoint: string,
  txnId: string,
  payloadHash: string,
  peerOnly = false,
) {
  const row = await deviceRow(conn, binding, device.deviceId);
  if (!row || row.generation !== device.generation) {
    throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'device no longer exists');
  }
  const [held] = await conn.query(
    `SELECT payload_hash,event_id,status,source FROM roaming_client_receipts
    WHERE pairing=? AND grant_revision=? AND localpart=? AND device_id=? AND device_incarnation=? AND endpoint=? AND txn_id=?
    AND (?=0 OR source<>?)
    ORDER BY CASE WHEN source=? THEN 0 WHEN source='home' THEN 1 ELSE 2 END LIMIT 1`,
    [
      ...scope(binding),
      device.deviceId,
      String(row.incarnation),
      endpoint,
      txnId,
      peerOnly ? 1 : 0,
      binding.source,
      binding.source,
    ],
  );
  if (!held) return null;
  if (held.payload_hash !== payloadHash) {
    throw new MatrixError(
      409,
      'M_CONFLICT',
      'client transaction payload changed',
    );
  }
  if (held.status === 'prepared') {
    if (held.source === binding.source) return null;
    throw new MatrixError(
      503,
      'M_UNAVAILABLE',
      'peer is completing the original transaction',
    );
  }
  if (held.status === 'rejected') {
    throw new MatrixError(
      403,
      'M_FORBIDDEN',
      'original transaction was rejected',
    );
  }
  return String(held.event_id);
}

export async function duplicateClientTransactions(conn: Conn, pairing: string) {
  const [row] = await conn.query(
    `SELECT COUNT(*) AS count FROM (
      SELECT 1 FROM roaming_client_receipts WHERE pairing=? AND status='accepted'
      GROUP BY grant_revision,localpart,device_id,device_incarnation,endpoint,txn_id
      HAVING COUNT(DISTINCT event_id)>1
    )`,
    [pairing],
  );
  return Number(row?.count ?? 0);
}

async function installPublicEdit(
  conn: Conn,
  binding: DomainBinding,
  edit: {
    deviceId: string;
    deviceIncarnation: string;
    name?: string | null;
    keys?: Json | null;
  },
  generation: number,
  original = false,
) {
  const { localpart, server } = binding;
  const row = await deviceRow(conn, binding, edit.deviceId);
  if (
    !row || row.incarnation !== edit.deviceIncarnation ||
    row.generation !== generation
  ) return null;
  const key = edit.keys === undefined
    ? row.key_json
    : edit.keys === null
    ? null
    : canonicalJson(edit.keys);
  let changed = false;
  if (edit.name !== undefined && row.display_name !== edit.name) {
    await conn.execute(
      'UPDATE devices SET display_name=? WHERE localpart=? AND device_id=? AND generation=?',
      [edit.name, localpart, edit.deviceId, generation],
    );
    changed = true;
  }
  if (key !== row.key_json) {
    await forgetDeviceSignatures(
      conn,
      `@${localpart}:${server}`,
      edit.deviceId,
      config().federation.bulkmaxbytes,
    );
    if (key === null) {
      await conn.execute(
        'DELETE FROM device_keys WHERE localpart=? AND device_id=? AND generation=?',
        [localpart, edit.deviceId, generation],
      );
    } else {
      await conn.execute(
        'INSERT INTO device_keys VALUES(?,?,?,?) ON CONFLICT(localpart,device_id,generation) DO UPDATE SET key_json=excluded.key_json',
        [localpart, edit.deviceId, generation, key],
      );
      if (original) {
        await captureEmbeddedSignatures(
          conn,
          localpart,
          `@${localpart}:${server}`,
          edit.deviceId,
          edit.keys!,
        );
      }
    }
    changed = true;
  }
  const inserted = await conn.execute(
    'INSERT INTO roaming_device_views VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING',
    [...scope(binding), edit.deviceId, edit.deviceIncarnation],
  );
  if (changed || inserted) {
    await appendImportedKeyNotice(
      conn,
      localpart,
      `@${localpart}:${server}`,
      true,
    );
  }
  return changed || inserted > 0;
}

export async function stageDeviceEdit(
  conn: Conn,
  binding: DomainBinding,
  device: DeviceIdentity,
  change: PublicDeviceEdit,
) {
  const row = await deviceRow(conn, binding, device.deviceId);
  const live = row &&
    await registryDevice(conn, binding.localpart, device.deviceId);
  if (
    !row || row.incarnation !== live?.id || row.generation !== device.generation
  ) {
    throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'device no longer exists');
  }
  const edit = {
    ...change,
    deviceId: device.deviceId,
    deviceIncarnation: live.id,
  };
  if (binding.source !== 'home') {
    const sequence = await nextCounter(conn, 'roaming_device_edit');
    await conn.execute(
      'INSERT INTO roaming_device_edits VALUES(?,?,?,?,?,?,?,NULL)',
      [...source(binding), sequence, canonicalJson({ ...edit, sequence })],
    );
  }
  await installPublicEdit(conn, binding, edit, device.generation, true);
}

async function captureClientReceipts(
  conn: Conn,
  binding: DomainBinding,
  previouslySigned: readonly ClientReceipt[],
) {
  const args = [...scope(binding), binding.source];
  const pending = (await conn.query(
    `SELECT device_id,device_incarnation,endpoint,txn_id,payload_hash,event_id,status
    FROM roaming_client_receipts WHERE pairing=? AND grant_revision=? AND localpart=? AND source=? AND capture_pending=1
    ORDER BY device_id,device_incarnation,endpoint,txn_id`,
    args,
  )).map((row) => ({
    deviceId: String(row.device_id),
    deviceIncarnation: String(row.device_incarnation),
    endpoint: String(row.endpoint),
    txnId: String(row.txn_id),
    payloadHash: String(row.payload_hash),
    eventId: String(row.event_id),
    status: row.status as ClientReceipt['status'],
  }));
  if (!pending.length) return pending;
  // This commits with the signed cut. A rollback leaves the receipt pending,
  // and a later terminal transition queues the same identity again.
  await conn.execute(
    'UPDATE roaming_client_receipts SET capture_pending=0 WHERE pairing=? AND grant_revision=? AND localpart=? AND source=? AND capture_pending=1',
    args,
  );
  // On upgrade the last v3 cut already includes the full previously signed
  // history. Use its exact bytes rather than sending migrated rows again.
  const signed = new Set(
    previouslySigned.map((receipt) => canonicalJson(receipt)),
  );
  return pending.filter((receipt) => !signed.has(canonicalJson(receipt)));
}

/** Home publishes its complete current public view on its account cut. Edge
 * carries only immutable edits not yet named in an earlier signed cut. */
export async function captureDeviceCut(
  conn: Conn,
  binding: DomainBinding,
  previous?: DeviceCut,
): Promise<DeviceCut> {
  const after = previous?.through ?? 0;
  const edits: DeviceEdit[] = binding.source === 'home'
    ? []
    : (await conn.query(
      'SELECT body_json FROM roaming_device_edits WHERE pairing=? AND grant_revision=? AND localpart=? AND source=? AND incarnation=? AND sequence>? ORDER BY sequence',
      [...source(binding), after],
    )).map(({ body_json }) => JSON.parse(String(body_json)));
  const settled: SettledDevice[] = [];
  if (binding.source === 'home') {
    const keys = new Map((await publicDeviceKeys(conn, binding.localpart) ?? [])
      .map((row) => [row.device_id, JSON.parse(row.key_json) as Json]));
    for (
      const row of await conn.query(
        `SELECT d.device_id,a.incarnation,d.display_name FROM devices d
       JOIN authority_devices a USING(localpart,device_id,generation)
       WHERE d.localpart=? ORDER BY d.device_id`,
        [binding.localpart],
      )
    ) {
      const deviceId = String(row.device_id);
      settled.push({
        deviceId,
        deviceIncarnation: String(row.incarnation),
        name: row.display_name === null ? null : String(row.display_name),
        keys: keys.get(deviceId) ?? null,
      });
    }
  }
  const receipts = await captureClientReceipts(
    conn,
    binding,
    previous?.receipts ?? [],
  );
  return { edits, settled, through: edits.at(-1)?.sequence ?? after, receipts };
}

/** Report changes to the live public view, not to the retained evidence. */
export async function applyDeviceCut(
  conn: Conn,
  binding: DomainBinding,
  cut: DeviceCut,
  previous: number,
): Promise<boolean> {
  if (
    cut.edits.length
      ? cut.edits[0].sequence <= previous
      : cut.through !== previous
  ) invalid();
  let changed = false;
  for (const edit of cut.settled) {
    const row = await deviceRow(conn, binding, edit.deviceId);
    if (row?.incarnation !== edit.deviceIncarnation) continue;
    const installed = await installPublicEdit(
      conn,
      binding,
      edit,
      Number(row.generation),
    );
    changed ||= installed === true;
  }
  for (const edit of cut.edits) {
    const args = [...source(binding), edit.sequence];
    const body = canonicalJson(edit);
    const [held] = await conn.query(
      'SELECT body_json FROM roaming_device_edits WHERE pairing=? AND grant_revision=? AND localpart=? AND source=? AND incarnation=? AND sequence=?',
      args,
    );
    if (held && held.body_json !== body) invalid();
    if (held) continue;
    const row = await deviceRow(conn, binding, edit.deviceId);
    const [creation] = await conn.query(
      "SELECT 1 FROM authority_facts WHERE id=? AND localpart=? AND kind='device' AND json_extract(payload,'$.deviceId')=?",
      [edit.deviceIncarnation, binding.localpart, edit.deviceId],
    );
    if (!creation) invalid();
    const installed = row?.incarnation === edit.deviceIncarnation
      ? await installPublicEdit(conn, binding, edit, Number(row.generation))
      : null;
    changed ||= installed === true;
    await conn.execute(
      'INSERT INTO roaming_device_edits VALUES(?,?,?,?,?,?,?,?)',
      [...args, body, installed === null ? 'retired-incarnation' : 'applied'],
    );
  }
  for (const receipt of cut.receipts) {
    await retainClientReceipt(conn, binding, receipt, false);
  }
  return changed;
}
