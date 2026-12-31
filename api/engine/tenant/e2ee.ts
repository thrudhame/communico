// Tenant-owned public keys and consuming pools. All writes use the caller's Conn.
import type { Conn } from '#engine/store/db.ts';
import type { DeviceIdentity } from '#engine/tenant/devices.ts';
import { deviceById, deviceExists } from '#engine/tenant/devices.ts';
import { appendDeviceChange, poolChanged } from '#engine/tenant/changes.ts';
import { captureEmbeddedSignatures } from '#engine/tenant/signature-operations.ts';
import { nextCounter } from '#engine/tenant/accountdata.ts';
import { assertCanonicalNumbers, canonicalJson } from '#engine/canonical.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { Config } from '#engine/config-schema.ts';
import { config } from '#engine/config.ts';
import {
  forgetDeviceSignatures,
  signingViews,
} from '#engine/tenant/cross-signing.ts';
import { signatureView } from '#engine/tenant/signature-view.ts';
import { readPublicReplica } from './public-replica.ts';
import {
  assertDeviceOwner,
  registryDevice,
  tenantAuthority,
} from '#engine/tenant/session-authority.ts';
import {
  claimPublishedFallback,
  fallbackAlgorithmTag,
  heldFallback,
  refreshFallbackPublication,
  roamingFallbackAlgorithm,
  unusedPublishedFallbacks,
} from './fallback-publications.ts';
import { publicDeviceKeys } from '#engine/tenant/device-operations.ts';
import { createHash } from 'node:crypto';
import {
  allocateDeviceWire,
  checkpointDeviceSnapshot,
} from '#engine/tenant/device-stream.ts';
import {
  activePeerOneTimeKeyCounts,
  keyPoolScope,
  publishHomeSpareUse,
  retainSpareUse,
  spendSharedKey,
  unavailable as keyOwnerUnavailable,
  uploadSharedFallback,
  uploadSharedKeys,
} from './roaming-key-shares.ts';

export const KEY_CONSUMPTIONS_SQL = `
CREATE TABLE key_consumptions(localpart TEXT NOT NULL,device_id TEXT NOT NULL,generation INTEGER NOT NULL,algorithm TEXT NOT NULL,key_id TEXT NOT NULL,material_hash TEXT NOT NULL,PRIMARY KEY(localpart,device_id,generation,algorithm,key_id));
`;

export type Json = Record<string, unknown>;
export type KeyLimits = Config['e2ee'];
export function object(value: unknown, name: string): Json {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new MatrixError(400, 'M_BAD_JSON', name + ' must be an object');
  }
  return value as Json;
}
export function bounded(value: unknown, max: number): void {
  if (new TextEncoder().encode(JSON.stringify(value)).length > max) {
    throw new MatrixError(
      413,
      'M_TOO_LARGE',
      'E2EE object exceeds configured limit',
    );
  }
}
export function limitEntries(count: number, max: number): void {
  if (count > max) {
    throw new MatrixError(413, 'M_TOO_LARGE', 'too many E2EE entries');
  }
}
export function keyId(value: string): [string, string] {
  const colon = value.indexOf(':');
  if (colon < 1 || colon === value.length - 1 || value.length > 512) {
    throw new MatrixError(400, 'M_BAD_JSON', 'invalid key ID');
  }
  return [value.slice(0, colon), value.slice(colon + 1)];
}
function signatures(value: unknown): void {
  for (const keys of Object.values(object(value, 'signatures'))) {
    for (const sig of Object.values(object(keys, 'signer keys'))) {
      if (typeof sig !== 'string') {
        throw new MatrixError(400, 'M_BAD_JSON', 'signature must be a string');
      }
    }
  }
}
type PoolKey = { algorithm: string; id: string; json: string };

/** Intrinsic material validation, shared by upload admission and the key journal. */
export function validatePoolKey(name: string, key: unknown): PoolKey {
  const [algorithm, id] = keyId(name);
  assertCanonicalNumbers(key);
  if (typeof key !== 'string') {
    const signed = object(key, 'signed key');
    if (
      typeof signed.key !== 'string' ||
      (signed.fallback !== undefined && typeof signed.fallback !== 'boolean')
    ) throw new MatrixError(400, 'M_BAD_JSON', 'invalid signed key');
    signatures(signed.signatures);
  }
  return { algorithm, id, json: canonicalJson(key) };
}

export type Upload = {
  device: string | null;
  otks: PoolKey[];
  fallbacks: PoolKey[];
  limits: KeyLimits;
};
export function validateUpload(
  value: unknown,
  userId: string,
  deviceId: string,
  limits: KeyLimits,
): Upload {
  bounded(value, limits.maxrequestbytes);
  assertCanonicalNumbers(value);
  const body = object(value, 'body');
  let device: string | null = null;
  if (body.device_keys !== undefined) {
    const key = object(body.device_keys, 'device_keys');
    if (key.user_id !== userId || key.device_id !== deviceId) {
      throw new MatrixError(
        400,
        'M_INVALID_PARAM',
        'key owner does not match authenticated device',
      );
    }
    if (
      !Array.isArray(key.algorithms) ||
      key.algorithms.some((a) => typeof a !== 'string')
    ) {
      throw new MatrixError(
        400,
        'M_BAD_JSON',
        'algorithms must be an array of strings',
      );
    }
    for (const [id, pub] of Object.entries(object(key.keys, 'keys'))) {
      keyId(id);
      if (typeof pub !== 'string') {
        throw new MatrixError(400, 'M_BAD_JSON', 'public key must be a string');
      }
    }
    signatures(key.signatures);
    bounded(key, limits.maxkeybytes);
    device = canonicalJson(key);
  }
  const parse = (raw: unknown): PoolKey[] =>
    raw === undefined
      ? []
      : Object.entries(object(raw, 'key pool')).map(([name, key]) => {
        const parsed = validatePoolKey(name, key);
        bounded(key, limits.maxkeybytes);
        return parsed;
      });
  const otks = parse(body.one_time_keys), fallbacks = parse(body.fallback_keys);
  limitEntries(otks.length + fallbacks.length, limits.maxkeys);
  if (
    new Set(fallbacks.map((key) => key.algorithm)).size !== fallbacks.length
  ) {
    throw new MatrixError(
      400,
      'M_BAD_JSON',
      'one fallback per algorithm is allowed',
    );
  }
  return { device, otks, fallbacks, limits };
}

function identity(device: DeviceIdentity): [string, string, number] {
  return [device.localpart, device.deviceId, device.generation];
}
function material(json: string): string {
  const key = JSON.parse(json);
  if (typeof key === 'string') return json;
  const { signatures: _s, unsigned: _u, ...body } = key;
  return canonicalJson(body);
}
export function materialHash(json: string): string {
  return createHash('sha256').update(material(json)).digest('hex');
}
export async function current(
  conn: Conn,
  device: DeviceIdentity,
): Promise<void> {
  await assertDeviceOwner(conn, device.localpart, device.deviceId);
  const row = await deviceById(conn, device.deviceId, device.localpart);
  if (row === null || row.generation !== device.generation) {
    throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'device no longer exists');
  }
}

export async function uploadKeys(
  conn: Conn,
  device: DeviceIdentity,
  input: Upload,
): Promise<Record<string, number>> {
  const scope = await keyPoolScope(conn, device);
  if (!scope) await current(conn, device);
  else if (scope.burned) keyOwnerUnavailable();
  const args = identity(device);
  if (input.device !== null) {
    const old = await conn.query(
      'SELECT key_json FROM device_keys WHERE localpart=? AND device_id=? AND generation=?',
      args,
    );
    if (!old.length || old[0].key_json !== input.device) {
      if (
        old.length &&
        material(String(old[0].key_json)) !== material(input.device)
      ) {
        const rows = await conn.query('SELECT server_name FROM tenant');
        await forgetDeviceSignatures(
          conn,
          '@' + device.localpart + ':' + rows[0].server_name,
          device.deviceId,
          config().federation.bulkmaxbytes,
        );
      }
      await conn.execute(
        'INSERT INTO device_keys VALUES(?,?,?,?) ON CONFLICT(localpart,device_id,generation) DO UPDATE SET key_json=excluded.key_json',
        [...args, input.device],
      );
      const [tenant] = await conn.query('SELECT server_name FROM tenant');
      await captureEmbeddedSignatures(
        conn,
        device.localpart,
        '@' + device.localpart + ':' + tenant.server_name,
        device.deviceId,
        JSON.parse(input.device),
      );
      await appendDeviceChange(conn, device);
    }
  }
  const sharing = await uploadSharedKeys(
    conn,
    device,
    input.otks,
    input.limits.maxonetimekeys,
  );
  let changed = sharing === true;
  // upload_pos identifies the accepted upload call, not iteration order within
  // its key map. Retries retain existing cohorts; only new inventory joins this
  // call's cohort, allocated on the same retrying owner transaction.
  let cohort: number | undefined;
  for (const key of sharing === undefined ? input.otks : []) {
    // A lost claim response does not make its key available again. Upload is
    // not a new identity for a consumed key in the same device incarnation.
    const [consumed] = await conn.query(
      'SELECT material_hash FROM key_consumptions WHERE localpart=? AND device_id=? AND generation=? AND algorithm=? AND key_id=?',
      [...args, key.algorithm, key.id],
    );
    if (consumed) {
      if (consumed.material_hash !== materialHash(key.json)) {
        throw new MatrixError(
          400,
          'M_INVALID_PARAM',
          'conflicting consumed one-time key',
        );
      }
      continue;
    }
    const old = await conn.query(
      'SELECT key_json FROM one_time_keys WHERE localpart=? AND device_id=? AND generation=? AND algorithm=? AND key_id=?',
      [...args, key.algorithm, key.id],
    );
    if (old.length) {
      if (material(String(old[0].key_json)) !== material(key.json)) {
        throw new MatrixError(
          400,
          'M_INVALID_PARAM',
          'conflicting unclaimed one-time key',
        );
      }
      continue;
    }
    cohort ??= await nextCounter(conn, 'key_upload');
    await conn.execute('INSERT INTO one_time_keys VALUES(?,?,?,?,?,?,?)', [
      ...args,
      key.algorithm,
      key.id,
      cohort,
      key.json,
    ]);
    changed = true;
  }
  for (const key of input.fallbacks) {
    const algorithm = roamingFallbackAlgorithm(key.algorithm);
    if (
      scope && algorithm &&
      await uploadSharedFallback(conn, device, algorithm, key.id, key.json)
    ) continue;
    if (scope && !scope.isHome) keyOwnerUnavailable();
    const old = await conn.query(
      'SELECT key_id,key_json FROM fallback_keys WHERE localpart=? AND device_id=? AND generation=? AND algorithm=?',
      [...args, key.algorithm],
    );
    if (
      old.length && old[0].key_id === key.id &&
      material(String(old[0].key_json)) === material(key.json)
    ) continue;
    await conn.execute(
      'INSERT INTO fallback_keys VALUES(?,?,?,?,?,?,0) ON CONFLICT(localpart,device_id,generation,algorithm) DO UPDATE SET key_id=excluded.key_id,key_json=excluded.key_json,used=0',
      [...args, key.algorithm, key.id, key.json],
    );
    changed = true;
  }
  const fallbackCount = await conn.query(
    'SELECT COUNT(*) AS n FROM fallback_keys WHERE localpart=? AND device_id=? AND generation=?',
    args,
  );
  limitEntries(Number(fallbackCount[0].n), input.limits.maxkeys);
  const status = await keyStatus(conn, device);
  limitEntries(
    Object.values(status.counts).reduce((a, b) => a + b, 0),
    input.limits.maxonetimekeys,
  );
  bounded(status, input.limits.maxrequestbytes);
  if (input.device !== null || input.fallbacks.length) {
    await refreshFallbackPublication(conn, device);
  }
  if (changed) await poolChanged(conn, device);
  return status.counts;
}

export async function keyStatus(
  conn: Conn,
  device: DeviceIdentity,
): Promise<{ counts: Record<string, number>; unused: string[]; seq: number }> {
  const scope = await keyPoolScope(conn, device);
  if (!scope) await assertDeviceOwner(conn, device.localpart, device.deviceId);
  if (scope?.burned) return { counts: {}, unused: [], seq: 0 };
  const args = identity(device);
  const counts: Record<string, number> = Object.create(null);
  // MSC4186 treats an omitted algorithm as unchanged, unlike ordinary sync.
  // Follow Synapse: an exhausted signed pool must explicitly request refill.
  counts.signed_curve25519 = 0;
  for (
    const row of await conn.query(
      'SELECT algorithm,COUNT(*) AS n FROM one_time_keys WHERE localpart=? AND device_id=? AND generation=? GROUP BY algorithm',
      args,
    )
  ) counts[String(row.algorithm)] = Number(row.n);
  for (
    const [algorithm, count] of Object.entries(
      await activePeerOneTimeKeyCounts(conn, device),
    )
  ) {
    counts[algorithm] = (counts[algorithm] ?? 0) + count;
  }
  const unused = scope?.ready && !scope.isHome
    ? await unusedPublishedFallbacks(conn, device, {
      deviceId: device.deviceId,
      deviceIncarnation: scope.incarnation,
      homeIncarnation: scope.home,
    }, scope.edge)
    : (await conn.query(
      'SELECT algorithm FROM fallback_keys WHERE localpart=? AND device_id=? AND generation=? AND used=0 ORDER BY algorithm',
      args,
    )).map((row) => String(row.algorithm));
  const seq = await conn.query(
    'SELECT seq FROM key_pool_updates WHERE localpart=? AND device_id=? AND generation=?',
    args,
  );
  return { counts, unused, seq: seq.length ? Number(seq[0].seq) : 0 };
}

export async function syncKeyStatus(
  conn: Conn,
  device: DeviceIdentity,
  owned: boolean,
) {
  const scope = await keyPoolScope(conn, device);
  return owned || (scope?.ready && !scope.burned)
    ? await keyStatus(conn, device)
    : { counts: {}, unused: undefined, seq: 0 };
}

// A backup may predate a claim or fallback rotation. No restored consuming key
// is safe to republish; long-lived device/signing keys and backups are not pools.
export async function purgeRestoredKeyPools(conn: Conn): Promise<{
  oneTimeKeys: number;
  fallbackKeys: number;
  poolDevices: number;
}> {
  let oneTimeKeys = 0, fallbackKeys = 0, poolDevices = 0;
  for (;;) {
    const devices = await conn.query(
      'SELECT localpart,device_id,generation FROM one_time_keys UNION SELECT localpart,device_id,generation FROM fallback_keys LIMIT 256',
    );
    if (!devices.length) break;
    for (const row of devices) {
      const owner = [row.localpart, row.device_id, row.generation];
      // Restore burns every ambiguous pool identity before dropping inventory.
      // A later client retry must not re-publish an already consumed old key.
      for (
        const key of await conn.query(
          'SELECT algorithm,key_id,key_json FROM one_time_keys WHERE localpart=? AND device_id=? AND generation=?',
          owner,
        )
      ) {
        await conn.execute(
          'INSERT INTO key_consumptions VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING',
          [
            ...owner,
            key.algorithm,
            key.key_id,
            materialHash(String(key.key_json)),
          ],
        );
      }
      oneTimeKeys += await conn.execute(
        'DELETE FROM one_time_keys WHERE localpart=? AND device_id=? AND generation=?',
        owner,
      );
      fallbackKeys += await conn.execute(
        'DELETE FROM fallback_keys WHERE localpart=? AND device_id=? AND generation=?',
        owner,
      );
      await poolChanged(conn, {
        localpart: String(row.localpart),
        deviceId: String(row.device_id),
        generation: Number(row.generation),
      });
      poolDevices++;
    }
  }
  return { oneTimeKeys, fallbackKeys, poolDevices };
}

export async function queryKeys(
  conn: Conn,
  localpart: string,
  deviceIds: string[],
  requester: string,
  owner: string,
  maxKeys: number,
): Promise<Json> {
  const result: Json = Object.create(null);
  const replica = await readPublicReplica(conn, localpart);
  if (replica) {
    if (replica.userId !== owner) {
      throw new Error('public replica owner mismatch');
    }
    for (const raw of replica.devices.devices as Json[]) {
      const id = String(raw.device_id);
      if (!deviceIds.length || deviceIds.includes(id)) result[id] = raw.keys;
    }
    limitEntries(Object.keys(result).length, maxKeys);
    return result;
  }
  const semantic = await publicDeviceKeys(conn, localpart);
  const rows = semantic === null
    ? await conn.query(
      'SELECT d.device_id,d.display_name,k.key_json FROM devices d JOIN device_keys k ON k.localpart=d.localpart AND k.device_id=d.device_id AND k.generation=d.generation WHERE d.localpart=?' +
        (deviceIds.length
          ? ' AND d.device_id IN (' + deviceIds.map(() => '?').join(',') + ')'
          : '') +
        ' ORDER BY d.device_id LIMIT ?',
      [localpart, ...deviceIds, maxKeys + 1],
    )
    : semantic.filter((row) =>
      !deviceIds.length || deviceIds.includes(row.device_id)
    );
  limitEntries(rows.length, maxKeys);
  for (const row of rows) {
    if (deviceIds.length && !deviceIds.includes(String(row.device_id))) {
      continue;
    }
    const key = await signatureView(
      conn,
      JSON.parse(String(row.key_json)),
      owner,
      String(row.device_id),
      requester,
    );
    const unsigned: Json = key.unsigned && typeof key.unsigned === 'object' &&
        !Array.isArray(key.unsigned)
      ? key.unsigned as Json
      : {};
    delete unsigned.device_display_name;
    if (row.display_name !== null) {
      unsigned.device_display_name = String(row.display_name);
    }
    key.unsigned = unsigned;
    result[String(row.device_id)] = key;
  }
  return result;
}

async function publicDeviceSnapshot(
  conn: Conn,
  localpart: string,
  owner: string,
  response: Json,
): Promise<Json> {
  const signing = await signingViews(conn, localpart, owner, '');
  for (const usage of ['master', 'self_signing']) {
    if (signing[usage + '_keys'] !== undefined) {
      response[usage + '_key'] = signing[usage + '_keys'];
    }
  }
  return response;
}

/** Render the complete federation response before naming its causal cut. The
 * adapter must not attach mutable public signing material after retention. */
export async function deviceSnapshot(
  conn: Conn,
  localpart: string,
  owner: string,
  limits: KeyLimits,
): Promise<Json> {
  const replica = await readPublicReplica(conn, localpart);
  if (replica) {
    if (replica.userId !== owner) {
      throw new Error('public replica owner mismatch');
    }
    limitEntries((replica.devices.devices as unknown[]).length, limits.maxkeys);
    const response = await publicDeviceSnapshot(conn, localpart, owner, {
      ...replica.devices,
    });
    bounded(response, limits.maxrequestbytes);
    return response;
  }
  const keys = await queryKeys(conn, localpart, [], '', owner, limits.maxkeys);
  const rows = await conn.query(
    'SELECT value FROM user_device_stream WHERE localpart=?',
    [localpart],
  );
  const devices = Object.entries(keys).map(([device_id, value]) => {
    const key = value as Json;
    const unsigned = key.unsigned as Json;
    return {
      device_id,
      keys: key,
      ...(unsigned.device_display_name === undefined
        ? {}
        : { device_display_name: unsigned.device_display_name }),
    };
  });
  const complete = await publicDeviceSnapshot(conn, localpart, owner, {
    user_id: owner,
    stream_id: rows.length ? Number(rows[0].value) : 0,
    devices,
  });
  const response = await checkpointDeviceSnapshot(conn, localpart, complete);
  bounded(response, limits.maxrequestbytes);
  return response;
}

/** Test a locally authored wire identity against the exact public reader.
 * The F1 snapshot is a copy of the serial home owner's stream. In F2 a
 * snapshot can cover both authoring lanes; prove ancestry, not numeric order. */
export async function coversDevicePublication(
  conn: Conn,
  localpart: string,
  owner: string,
  streamId: number,
): Promise<boolean> {
  const [user] = await conn.query('SELECT 1 FROM users WHERE localpart=?', [
    localpart,
  ]);
  if (!user) return false;
  const replica = await readPublicReplica(conn, localpart);
  if (replica) return Number(replica.devices.stream_id) >= streamId;
  // Zero is the initial invalidation-only reset, not a publication in an
  // F2 author's DAG. Any complete, servable snapshot answers that reset.
  if (
    streamId !== 0 && !await appliedDevicePublication(conn, localpart, streamId)
  ) {
    return false;
  }
  const snapshot = await deviceSnapshot(conn, localpart, owner, config().e2ee);
  if (streamId === 0) return true;
  return (await conn.query(
    'WITH RECURSIVE ancestors(id) AS (SELECT ? UNION SELECT p.previous_id FROM device_stream_predecessors p JOIN ancestors a ON p.stream_id=a.id WHERE p.localpart=?) SELECT 1 FROM ancestors WHERE id=? LIMIT 1',
    [Number(snapshot.stream_id), localpart, streamId],
  )).length > 0;
}

/** A replacement can cover known wire facts with material in its captured
 * projection prefix. An edge alone or a fact applied later is not proof. */
export async function deviceCutPublications(
  conn: Conn,
  localpart: string,
  cut: { streamId: number; through: number },
  ids: readonly number[],
): Promise<number[]> {
  if (!ids.length) return [];
  const rows = await conn.query(
    "WITH RECURSIVE ancestors(id) AS (SELECT ? UNION SELECT p.previous_id FROM device_stream_predecessors p JOIN ancestors a ON p.stream_id=a.id WHERE p.localpart=?) SELECT DISTINCT c.stream_id AS id FROM e2ee_changes c JOIN ancestors a ON a.id=c.stream_id JOIN device_stream_publications p ON p.localpart=c.localpart AND p.stream_id=a.id WHERE c.localpart=? AND c.pos<=? AND json_extract(c.payload,'$.wire.streamId')=a.id AND a.id IN (SELECT value FROM json_each(?))",
    [cut.streamId, localpart, localpart, cut.through, JSON.stringify(ids)],
  );
  return rows.map(function publicationId(row) {
    return Number(row.id);
  });
}

async function appliedDevicePublication(
  conn: Conn,
  localpart: string,
  streamId: number,
) {
  const [publication] = await conn.query(
    'SELECT operation_id,source,incarnation FROM device_stream_publications WHERE localpart=? AND stream_id=?',
    [localpart, streamId],
  );
  // An edge alone may arrive before its predecessor. The independent
  // publication record itself can also arrive before its semantic material.
  if (!publication) return false;
  const identity = await tenantAuthority(conn);
  if (
    identity?.node === publication.source &&
    identity?.incarnation === publication.incarnation
  ) return true;
  const operation = publication.operation_id;
  if (
    (await conn.query(
      'SELECT 1 FROM device_operations WHERE localpart=? AND operation_id=?',
      [localpart, operation],
    )).length
  ) return true;
  // Standalone publications (including signature overlays and checkpoints)
  // have no device operation to match. The applied home manifest attests the
  // complete material, including serial history outside the F2 DAG.
  return (await conn.query(
    "SELECT 1 FROM key_bootstrap_publications b, json_each(b.declaration_json,'$.manifest.device-publication') fact WHERE b.localpart=? AND json_extract(fact.value,'$.operationId')=?",
    [localpart, operation],
  )).length > 0;
}

/** Name a complete F2 home cut only for exact retained serial work. A numeric
 * allocation floor does not establish which stream IDs were serial. */
export async function replacementDeviceCut(
  conn: Conn,
  localpart: string,
  owner: string,
  ids: readonly number[],
): Promise<{ streamId: number; replaced: number[]; through: number } | null> {
  const replaced: number[] = [];
  for (const id of ids) {
    if (id === 0) continue;
    if (
      (await conn.query(
        "SELECT 1 FROM e2ee_changes WHERE localpart=? AND stream_id=? AND json_type(payload,'$.wire') IS NULL AND (json_extract(payload,'$.kind') IS NULL OR json_extract(payload,'$.kind')='restore_reset') LIMIT 1",
        [localpart, id],
      )).length
    ) replaced.push(id);
  }
  if (
    !replaced.length || (await tenantAuthority(conn))?.node !== 'home' ||
    !await allocateDeviceWire(conn, localpart, 0)
  ) return null;
  const snapshot = await deviceSnapshot(conn, localpart, owner, config().e2ee);
  const [change] = await conn.query('SELECT MAX(pos) AS pos FROM e2ee_changes');
  return {
    streamId: Number(snapshot.stream_id),
    replaced,
    through: Number(change.pos ?? 0),
  };
}

/** Shared consuming primitive for C-S and federation; empty means exhaustion. */
export async function claimKey(
  conn: Conn,
  localpart: string,
  deviceId: string,
  algorithm: string,
): Promise<Json | null> {
  if (!await deviceExists(conn, deviceId, localpart)) return null;
  const owner = await tenantAuthority(conn);
  const creation = owner && await registryDevice(conn, localpart, deviceId);
  const row = await deviceById(conn, deviceId, localpart);
  const device = row && { localpart, deviceId, generation: row.generation };
  const scope = device && await keyPoolScope(conn, device);
  if (scope?.burned) keyOwnerUnavailable();
  if (
    !scope?.ready &&
    owner && owner.node !== 'home' && creation?.node === 'home' &&
    creation.incarnation === owner.homeIncarnation
  ) {
    const spare = await claimPublishedFallback(
      conn,
      localpart,
      {
        deviceId,
        deviceIncarnation: creation.id,
        homeIncarnation: owner.homeIncarnation,
      },
      algorithm,
      owner.incarnation,
    );
    if (spare) return spare;
  }
  if (!scope?.ready) await assertDeviceOwner(conn, localpart, deviceId);
  if (!device) return null;
  const args = identity(device);
  const keys = await conn.query(
    'SELECT key_id,key_json FROM one_time_keys WHERE localpart=? AND device_id=? AND generation=? AND algorithm=? ORDER BY upload_pos,key_id LIMIT 1',
    [...args, algorithm],
  );
  if (keys.length) {
    const hash = materialHash(String(keys[0].key_json));
    await spendSharedKey(conn, device, {
      algorithm,
      id: String(keys[0].key_id),
      hash,
    });
    await conn.execute(
      'INSERT INTO key_consumptions VALUES(?,?,?,?,?,?)',
      [
        ...args,
        algorithm,
        keys[0].key_id,
        hash,
      ],
    );
    await conn.execute(
      'DELETE FROM one_time_keys WHERE localpart=? AND device_id=? AND generation=? AND algorithm=? AND key_id=?',
      [...args, algorithm, keys[0].key_id],
    );
    await poolChanged(conn, device);
    return {
      [algorithm + ':' + keys[0].key_id]: JSON.parse(String(keys[0].key_json)),
    };
  }
  if (scope?.ready && !scope.isHome) {
    const shared = roamingFallbackAlgorithm(algorithm);
    if (!shared) return null;
    const ref = {
      ...fallbackAlgorithmTag(shared),
      deviceId,
      deviceIncarnation: scope.incarnation,
      homeIncarnation: scope.home,
    };
    const spare = await claimPublishedFallback(
      conn,
      localpart,
      ref,
      algorithm,
      scope.edge,
      device,
      (fact) => retainSpareUse(conn, scope, fact),
    );
    if (spare) return spare;
    if (!await heldFallback(conn, localpart, ref, true)) keyOwnerUnavailable();
    return null;
  }
  const fallback = await conn.query(
    'SELECT key_id,key_json,used FROM fallback_keys WHERE localpart=? AND device_id=? AND generation=? AND algorithm=?',
    [...args, algorithm],
  );
  if (!fallback.length) return null;
  if (Number(fallback[0].used) === 0) {
    await conn.execute(
      'UPDATE fallback_keys SET used=1 WHERE localpart=? AND device_id=? AND generation=? AND algorithm=?',
      [...args, algorithm],
    );
    const shared = roamingFallbackAlgorithm(algorithm);
    if (scope?.isHome && scope.ready && shared) {
      await publishHomeSpareUse(conn, scope, device, shared);
    }
    await poolChanged(conn, device);
  }
  return {
    [algorithm + ':' + fallback[0].key_id]: JSON.parse(
      String(fallback[0].key_json),
    ),
  };
}
