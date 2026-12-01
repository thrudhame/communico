// Home's public spare and the facade's first-use intent are separate facts.
// Neither fact can create a device or enter its mutable consuming pool.
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { config } from '#engine/config.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
  verifyJson,
} from '#engine/signing-primitives.js';
import type { Conn } from '#engine/store/db.ts';
import { nextCounter } from './accountdata.ts';
import { poolChanged } from './changes.ts';
import { deviceById, deviceExists, type DeviceIdentity } from './devices.ts';
import { bounded, type Json, keyId, object } from './e2ee.ts';
import { registryDevice, tenantAuthority } from './session-authority.ts';

export const FALLBACK_PUBLICATIONS_SQL = `
CREATE TABLE fallback_publications(localpart TEXT NOT NULL,device_id TEXT NOT NULL,device_incarnation TEXT NOT NULL,home_incarnation TEXT NOT NULL,revision INTEGER NOT NULL,spare_json TEXT,PRIMARY KEY(localpart,device_id,device_incarnation));
CREATE TABLE fallback_use_intents(localpart TEXT NOT NULL,edge_incarnation TEXT NOT NULL,identity TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(localpart,edge_incarnation,identity));
`;
export const FALLBACK_CONFIRMATION_SQL =
  'ALTER TABLE fallback_publications ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 1 CHECK(confirmed IN (0,1))';

// Matrix defines signed_curve25519 as its signed Olm starter key format.
const algorithm = 'signed_curve25519';
type Spare = { id: string; key: Json };
type Reference = {
  deviceId: string;
  deviceIncarnation: string;
  homeIncarnation: string;
  revision: number;
};
export type FallbackFact =
  & Reference
  & (
    | { kind: 'publication'; spare: Spare | null }
    | { kind: 'used'; id: string; hash: string }
  );

function invalid(): never {
  throw new MatrixError(409, 'M_UNKNOWN', 'invalid fallback fact');
}

function digest(value: unknown) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/** Do not replicate arbitrary extension/unsigned fields or extraneous
 * signatures from a /keys/upload document. Keep the device's valid signature. */
function spareOf(
  id: unknown,
  raw: unknown,
  user: string,
  device: string,
): Spare {
  if (typeof id !== 'string') invalid();
  keyId(algorithm + ':' + id);
  const key = object(raw, 'fallback key');
  if (key.fallback !== true) invalid();
  matrixBase64(key.key, 32);
  const signatureId = 'ed25519:' + device;
  const signatures = object(key.signatures, 'fallback signatures');
  const signature =
    object(signatures[user], 'device fallback signatures')[signatureId];
  matrixBase64(signature, 64);
  return {
    id,
    key: {
      key: key.key,
      fallback: true,
      signatures: { [user]: { [signatureId]: signature } },
    },
  };
}

export function fallbackFactOf(raw: unknown, user: string): FallbackFact {
  const row = object(raw, 'fallback fact');
  const { deviceId, deviceIncarnation, homeIncarnation, revision } = row;
  if (
    typeof deviceId !== 'string' || !deviceId ||
    typeof deviceIncarnation !== 'string' || !deviceIncarnation ||
    typeof homeIncarnation !== 'string' || !homeIncarnation ||
    typeof revision !== 'number' || !Number.isSafeInteger(revision) ||
    revision < 1
  ) invalid();
  const ref = { deviceId, deviceIncarnation, homeIncarnation, revision };
  let fact: FallbackFact;
  if (row.kind === 'publication') {
    const spare = row.spare === null
      ? null
      : object(row.spare, 'fallback spare');
    fact = {
      ...ref,
      kind: 'publication',
      spare: spare && spareOf(spare.id, spare.key, user, deviceId),
    };
  } else if (
    row.kind === 'used' && typeof row.id === 'string' && row.id &&
    typeof row.hash === 'string' && /^[a-f0-9]{64}$/.test(row.hash)
  ) fact = { ...ref, kind: 'used', id: row.id, hash: row.hash };
  else invalid();
  if (canonicalJson(fact) !== canonicalJson(raw)) invalid();
  bounded(fact, config().e2ee.maxrequestbytes);
  return fact;
}

async function activeSpare(
  conn: Conn,
  device: DeviceIdentity,
): Promise<Spare | null> {
  const [row] = await conn.query(
    `SELECT f.key_id,f.key_json,k.key_json AS device_keys,t.server_name
       FROM fallback_keys f JOIN device_keys k USING(localpart,device_id,generation)
       CROSS JOIN tenant t WHERE f.localpart=? AND f.device_id=? AND f.generation=? AND f.algorithm=?`,
    [device.localpart, device.deviceId, device.generation, algorithm],
  );
  if (!row) return null;
  const user = '@' + device.localpart + ':' + row.server_name;
  const signer = 'ed25519:' + device.deviceId;
  try {
    const source = JSON.parse(String(row.key_json));
    const spare = spareOf(row.key_id, source, user, device.deviceId);
    const pub = JSON.parse(String(row.device_keys)).keys?.[signer];
    const key = await importPublicKeyFromRaw(matrixBase64(pub, 32));
    // An unrecognized signed field would be stripped by spareOf and make
    // this verification fail, rather than letting it cross the link.
    return await verifyJson(spare.key, user, signer, key) ? spare : null;
  } catch {
    // Legacy local pools need not contain a publishable signed spare.
    return null;
  }
}

type Publication = Extract<FallbackFact, { kind: 'publication' }>;

async function held(
  conn: Conn,
  localpart: string,
  ref: Omit<Reference, 'revision'>,
  confirmedOnly = false,
) {
  const [row] = await conn.query(
    'SELECT home_incarnation,revision,spare_json FROM fallback_publications WHERE localpart=? AND device_id=? AND device_incarnation=? AND (?=0 OR confirmed=1)',
    [localpart, ref.deviceId, ref.deviceIncarnation, Number(confirmedOnly)],
  );
  if (!row || row.home_incarnation !== ref.homeIncarnation) return;
  return {
    deviceId: ref.deviceId,
    deviceIncarnation: ref.deviceIncarnation,
    homeIncarnation: ref.homeIncarnation,
    kind: 'publication',
    revision: Number(row.revision),
    spare: row.spare_json === null ? null : JSON.parse(String(row.spare_json)),
  } as Publication;
}

export type FallbackProvenance = 'archive' | 'live' | 'restored-live';

async function retain(
  conn: Conn,
  localpart: string,
  publication: Publication,
  provenance: FallbackProvenance = 'live',
) {
  const old = await held(conn, localpart, publication);
  if (old && old.revision >= publication.revision) {
    if (old.revision === publication.revision) {
      if (canonicalJson(old) !== canonicalJson(publication)) invalid();
      // A legacy duplicate cannot vouch for a withheld spare. Only an
      // unarchived publication in the verified replacement generation can.
      if (provenance === 'restored-live') {
        await conn.execute(
          'UPDATE fallback_publications SET confirmed=1 WHERE localpart=? AND device_id=? AND device_incarnation=? AND confirmed=0',
          [localpart, publication.deviceId, publication.deviceIncarnation],
        );
      }
    }
    return;
  }
  await conn.execute(
    `INSERT INTO fallback_publications(localpart,device_id,device_incarnation,home_incarnation,revision,spare_json,confirmed) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(localpart,device_id,device_incarnation) DO UPDATE SET
      home_incarnation=excluded.home_incarnation,revision=excluded.revision,spare_json=excluded.spare_json,confirmed=excluded.confirmed`,
    [
      localpart,
      publication.deviceId,
      publication.deviceIncarnation,
      publication.homeIncarnation,
      publication.revision,
      publication.spare === null ? null : canonicalJson(publication.spare),
      Number(provenance !== 'archive'),
    ],
  );
}

/** Retain the revision fence and use intents but do not serve an archived spare. */
export async function withholdRestoredFallbacks(conn: Conn): Promise<void> {
  const owner = await tenantAuthority(conn);
  if (owner && owner.node !== 'home') {
    await conn.execute(
      'UPDATE fallback_publications SET confirmed=0 WHERE confirmed=1 AND spare_json IS NOT NULL',
    );
  }
}

/** Captured with the owner's upload; also called when exporting a pre-F2 or
 * pre-migration pool. A metadata-only write does not revise the spare. */
export async function refreshFallbackPublication(
  conn: Conn,
  device: DeviceIdentity,
  includeEmpty = false,
) {
  const owner = await tenantAuthority(conn);
  if (!owner || owner.node !== 'home') return;
  const [mapping] = await conn.query(
    'SELECT incarnation FROM authority_devices WHERE localpart=? AND device_id=? AND generation=?',
    [device.localpart, device.deviceId, device.generation],
  );
  const creation = await registryDevice(
    conn,
    device.localpart,
    device.deviceId,
  );
  if (
    !creation || creation.incarnation !== owner.incarnation ||
    creation.node !== 'home' || creation.id !== mapping?.incarnation ||
    !await deviceExists(conn, device.deviceId, device.localpart)
  ) return;
  const ref = {
    deviceId: device.deviceId,
    deviceIncarnation: creation.id,
    homeIncarnation: owner.incarnation,
  };
  const previous = await held(conn, device.localpart, ref);
  const spare = await activeSpare(conn, device);
  if (
    (previous || !includeEmpty) &&
    canonicalJson(previous?.spare ?? null) === canonicalJson(spare)
  ) return;
  await retain(conn, device.localpart, {
    ...ref,
    kind: 'publication',
    spare,
    revision: await nextCounter(conn, 'fallback_publication'),
  });
}

export async function captureFallbackFacts(
  conn: Conn,
  localpart: string,
  includeEmpty = false,
): Promise<FallbackFact[]> {
  const owner = await tenantAuthority(conn);
  if (!owner) return [];
  if (owner.node !== 'home') {
    return (await conn.query(
      'SELECT payload FROM fallback_use_intents WHERE localpart=? AND edge_incarnation=? ORDER BY identity',
      [localpart, owner.incarnation],
    )).map((row) => JSON.parse(String(row.payload)));
  }
  // Bootstrap current older pools once under their real owner incarnation.
  for (
    const row of await conn.query(
      'SELECT device_id,generation FROM devices WHERE localpart=?',
      [localpart],
    )
  ) {
    await refreshFallbackPublication(conn, {
      localpart,
      deviceId: String(row.device_id),
      generation: Number(row.generation),
    }, includeEmpty);
  }
  const result: Publication[] = [];
  for (
    const row of await conn.query(
      'SELECT device_id,device_incarnation FROM fallback_publications WHERE localpart=? AND home_incarnation=? ORDER BY revision',
      [localpart, owner.incarnation],
    )
  ) {
    const deviceId = String(row.device_id);
    if (
      (await registryDevice(conn, localpart, deviceId))?.id !==
        row.device_incarnation ||
      !await deviceExists(conn, deviceId, localpart)
    ) continue;
    const publication = await held(conn, localpart, {
      deviceId,
      deviceIncarnation: String(row.device_incarnation),
      homeIncarnation: owner.incarnation,
    });
    if (publication) result.push(publication);
  }
  return result;
}

/** Called only by the shared claim policy for a live, foreign home device. */
export async function claimPublishedFallback(
  conn: Conn,
  localpart: string,
  ref: Omit<Reference, 'revision'>,
  requestedAlgorithm: string,
  edgeIncarnation: string,
): Promise<Json | null> {
  if (requestedAlgorithm !== algorithm) return null;
  const publication = await held(conn, localpart, ref, true);
  if (!publication?.spare) return null;
  const { spare, ...revision } = publication;
  const use = {
    ...revision,
    kind: 'used',
    id: spare.id,
    hash: digest(spare),
  } as const;
  // This single monotone fact is both "used" and its durable export intent.
  // It commits in the claim transaction, before either HTTP adapter responds.
  await conn.execute(
    'INSERT INTO fallback_use_intents VALUES(?,?,?,?) ON CONFLICT DO NOTHING',
    [localpart, edgeIncarnation, digest(use), canonicalJson(use)],
  );
  return { [algorithm + ':' + spare.id]: spare.key };
}

/** Authenticated link application. Returns whether the owner's pool changed.
 * A use never inserts into that pool. */
export async function importFallbackFact(
  conn: Conn,
  localpart: string,
  source: string,
  fact: FallbackFact,
  provenance: FallbackProvenance,
): Promise<boolean> {
  const owner = await tenantAuthority(conn);
  if (!owner) {
    throw new MatrixError(
      503,
      'M_UNAVAILABLE',
      'fallback awaits device authority',
    );
  }
  if (fact.kind === 'publication') {
    if (
      source !== 'home' || owner.node === 'home' ||
      fact.homeIncarnation !== owner.homeIncarnation
    ) invalid();
    await retain(conn, localpart, fact, provenance);
    return false;
  }
  if (owner.node !== 'home' || source !== owner.edgeNode) invalid();
  if (fact.homeIncarnation !== owner.incarnation) return false;
  const creation = await registryDevice(conn, localpart, fact.deviceId);
  if (
    creation?.id !== fact.deviceIncarnation || creation.node !== 'home' ||
    creation.incarnation !== owner.incarnation ||
    !await deviceExists(conn, fact.deviceId, localpart)
  ) return false;
  const device = await deviceById(conn, fact.deviceId, localpart);
  if (!device) return false;
  const identity = {
    localpart,
    deviceId: fact.deviceId,
    generation: device.generation,
  };
  const publication = await held(conn, localpart, fact);
  if (
    publication?.revision !== fact.revision ||
    publication.spare?.id !== fact.id ||
    digest(publication.spare) !== fact.hash
  ) return false;
  const spare = await activeSpare(conn, identity);
  if (!spare || digest(spare) !== fact.hash) return false;
  const changed = await conn.execute(
    'UPDATE fallback_keys SET used=1 WHERE localpart=? AND device_id=? AND generation=? AND algorithm=? AND used=0',
    [localpart, fact.deviceId, device.generation, algorithm],
  ) > 0;
  if (changed) await poolChanged(conn, identity);
  return changed;
}
