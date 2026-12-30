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
import {
  registryDevice,
  tenantAuthority,
  tenantAuthorityPeers,
} from './session-authority.ts';

export const FALLBACK_PUBLICATIONS_SQL = `
CREATE TABLE fallback_publications(localpart TEXT NOT NULL,device_id TEXT NOT NULL,device_incarnation TEXT NOT NULL,home_incarnation TEXT NOT NULL,revision INTEGER NOT NULL,spare_json TEXT,PRIMARY KEY(localpart,device_id,device_incarnation));
CREATE TABLE fallback_use_intents(localpart TEXT NOT NULL,edge_incarnation TEXT NOT NULL,identity TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(localpart,edge_incarnation,identity));
`;
export const FALLBACK_CONFIRMATION_SQL =
  'ALTER TABLE fallback_publications ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 1 CHECK(confirmed IN (0,1))';

// Keep the signed-only legacy wire format. Only the roaming stream may carry
// an explicit algorithm tag, for the plain Curve25519 spare.
const signed = 'signed_curve25519';
const plain = 'curve25519';
export type FallbackAlgorithm = typeof signed | typeof plain;
type AlgorithmTag = { algorithm?: typeof plain };
export const FALLBACK_ROAMING_SQL = `
ALTER TABLE fallback_publications RENAME TO signed_fallback_publications;
CREATE TABLE fallback_publications(localpart TEXT NOT NULL,device_id TEXT NOT NULL,device_incarnation TEXT NOT NULL,home_incarnation TEXT NOT NULL,revision INTEGER NOT NULL,spare_json TEXT,confirmed INTEGER NOT NULL DEFAULT 1 CHECK(confirmed IN (0,1)),algorithm TEXT NOT NULL CHECK(algorithm IN ('signed_curve25519','curve25519')),PRIMARY KEY(localpart,device_id,device_incarnation,algorithm));
INSERT INTO fallback_publications SELECT *, 'signed_curve25519' FROM signed_fallback_publications;
DROP TABLE signed_fallback_publications;
`;

export function roamingFallbackAlgorithm(
  value: string,
): FallbackAlgorithm | null {
  return value === signed || value === plain ? value : null;
}

export function fallbackAlgorithm(tag: AlgorithmTag): FallbackAlgorithm {
  return tag.algorithm ?? signed;
}

export function fallbackAlgorithmTag(
  algorithm: FallbackAlgorithm,
): AlgorithmTag {
  return algorithm === plain ? { algorithm: plain } : {};
}

function decodeAlgorithm(value: unknown, roaming: boolean): AlgorithmTag {
  if (value === undefined) return {};
  if (roaming && value === plain) return { algorithm: plain };
  return invalid();
}

type Spare = { id: string; key: Json | string };
type Reference = AlgorithmTag & {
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
  algorithm: FallbackAlgorithm,
): Spare {
  if (typeof id !== 'string') invalid();
  keyId(algorithm + ':' + id);
  if (algorithm === plain) {
    if (typeof raw !== 'string') invalid();
    matrixBase64(raw, 32);
    return { id, key: raw };
  }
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

export function fallbackFactOf(
  raw: unknown,
  user: string,
  roaming = false,
): FallbackFact {
  const row = object(raw, 'fallback fact');
  const { deviceId, deviceIncarnation, homeIncarnation, revision } = row;
  if (
    typeof deviceId !== 'string' || !deviceId ||
    typeof deviceIncarnation !== 'string' || !deviceIncarnation ||
    typeof homeIncarnation !== 'string' || !homeIncarnation ||
    typeof revision !== 'number' || !Number.isSafeInteger(revision) ||
    revision < 1
  ) invalid();
  const ref = {
    ...decodeAlgorithm(row.algorithm, roaming),
    deviceId,
    deviceIncarnation,
    homeIncarnation,
    revision,
  };
  let fact: FallbackFact;
  if (row.kind === 'publication') {
    const spare = row.spare === null
      ? null
      : object(row.spare, 'fallback spare');
    fact = {
      ...ref,
      kind: 'publication',
      spare: spare &&
        spareOf(spare.id, spare.key, user, deviceId, fallbackAlgorithm(ref)),
    };
  } else if (
    row.kind === 'used' && typeof row.id === 'string' && row.id &&
    typeof row.hash === 'string' && /^[a-f0-9]{64}$/.test(row.hash)
  ) fact = { ...ref, kind: 'used', id: row.id, hash: row.hash };
  else invalid();
  if (canonicalJson(fact) !== canonicalJson(raw)) invalid();
  if (!roaming) bounded(fact, config().e2ee.maxrequestbytes);
  return fact;
}

async function activeSpare(
  conn: Conn,
  device: DeviceIdentity,
  algorithm: FallbackAlgorithm,
): Promise<Spare | null> {
  const [row] = await conn.query(
    `SELECT key_id,key_json FROM fallback_keys WHERE localpart=? AND device_id=? AND generation=? AND algorithm=?`,
    [device.localpart, device.deviceId, device.generation, algorithm],
  );
  if (!row) return null;
  return await verifiedSpare(
    conn,
    device,
    String(row.key_id),
    JSON.parse(String(row.key_json)),
    algorithm,
  );
}

async function verifiedSpare(
  conn: Conn,
  device: DeviceIdentity,
  id: string,
  source: unknown,
  algorithm: FallbackAlgorithm,
) {
  if (algorithm === plain) {
    try {
      return spareOf(id, source, '', device.deviceId, algorithm);
    } catch {
      return null;
    }
  }
  const [row] = await conn.query(
    `SELECT k.key_json AS device_keys,t.server_name FROM device_keys k CROSS JOIN tenant t
    WHERE k.localpart=? AND k.device_id=? AND k.generation=?`,
    [device.localpart, device.deviceId, device.generation],
  );
  if (!row) return null;
  const user = '@' + device.localpart + ':' + row.server_name;
  const signer = 'ed25519:' + device.deviceId;
  try {
    const spare = spareOf(id, source, user, device.deviceId, algorithm);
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

export type Publication = Extract<FallbackFact, { kind: 'publication' }>;
export type FallbackProposal = AlgorithmTag & Spare & { revision: number };
export function fallbackProposalOf(
  value: unknown,
  user: string,
  device: string,
): FallbackProposal {
  const row = object(value, 'fallback proposal');
  if (!Number.isSafeInteger(row.revision) || Number(row.revision) < 0) {
    invalid();
  }
  const tag = decodeAlgorithm(row.algorithm, true);
  const spare = spareOf(row.id, row.key, user, device, fallbackAlgorithm(tag));
  const proposal = { ...tag, ...spare, revision: Number(row.revision) };
  if (canonicalJson(proposal) !== canonicalJson(value)) invalid();
  return proposal;
}

export async function heldFallback(
  conn: Conn,
  localpart: string,
  ref: Omit<Reference, 'revision'>,
  confirmedOnly = false,
) {
  const [row] = await conn.query(
    'SELECT home_incarnation,revision,spare_json FROM fallback_publications WHERE localpart=? AND device_id=? AND device_incarnation=? AND algorithm=? AND (?=0 OR confirmed=1)',
    [
      localpart,
      ref.deviceId,
      ref.deviceIncarnation,
      fallbackAlgorithm(ref),
      Number(confirmedOnly),
    ],
  );
  if (!row || row.home_incarnation !== ref.homeIncarnation) return;
  return {
    ...fallbackAlgorithmTag(fallbackAlgorithm(ref)),
    deviceId: ref.deviceId,
    deviceIncarnation: ref.deviceIncarnation,
    homeIncarnation: ref.homeIncarnation,
    kind: 'publication',
    revision: Number(row.revision),
    spare: row.spare_json === null ? null : JSON.parse(String(row.spare_json)),
  } as Publication;
}

async function retain(
  conn: Conn,
  localpart: string,
  publication: Publication,
  confirmed = true,
) {
  const old = await heldFallback(conn, localpart, publication);
  if (old && old.revision >= publication.revision) {
    if (
      old.revision === publication.revision &&
      canonicalJson(old) !== canonicalJson(publication)
    ) invalid();
    return;
  }
  await conn.execute(
    `INSERT INTO fallback_publications(localpart,device_id,device_incarnation,home_incarnation,revision,spare_json,confirmed,algorithm) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(localpart,device_id,device_incarnation,algorithm) DO UPDATE SET
      home_incarnation=excluded.home_incarnation,revision=excluded.revision,spare_json=excluded.spare_json,confirmed=excluded.confirmed`,
    [
      localpart,
      publication.deviceId,
      publication.deviceIncarnation,
      publication.homeIncarnation,
      publication.revision,
      publication.spare === null ? null : canonicalJson(publication.spare),
      Number(confirmed),
      fallbackAlgorithm(publication),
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
  roaming?: {
    incarnation: string;
    ensure?: boolean;
    algorithm?: FallbackAlgorithm;
  },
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
    !creation || creation.id !== mapping?.incarnation ||
    (roaming
      ? creation.id !== roaming.incarnation
      : creation.incarnation !== owner.incarnation ||
        creation.node !== 'home') ||
    !await deviceExists(conn, device.deviceId, device.localpart)
  ) return;
  const algorithm = roaming?.algorithm ?? signed;
  const ref = {
    ...fallbackAlgorithmTag(algorithm),
    deviceId: device.deviceId,
    deviceIncarnation: creation.id,
    homeIncarnation: owner.incarnation,
  };
  const previous = await heldFallback(conn, device.localpart, ref);
  const spare = await activeSpare(conn, device, algorithm);
  if (
    (previous || !roaming?.ensure) &&
    canonicalJson(previous?.spare ?? null) === canonicalJson(spare)
  ) return previous;
  const publication = {
    ...ref,
    kind: 'publication' as const,
    spare,
    revision: await nextCounter(conn, 'fallback_publication'),
  };
  await retain(conn, device.localpart, publication);
  return publication;
}

async function poolFallback(
  conn: Conn,
  device: DeviceIdentity,
  ref: Omit<Reference, 'revision'>,
  edge: string,
) {
  const publication = await heldFallback(conn, device.localpart, ref, true);
  const use = publication && fallbackUse(publication);
  if (!use) return false;
  const [used] = await conn.query(
    'SELECT 1 FROM fallback_use_intents WHERE localpart=? AND edge_incarnation IN (?,?) AND identity=?',
    [device.localpart, edge, use.homeIncarnation, digest(use)],
  );
  return !used;
}

/** A use belongs to one published generation, not merely an algorithm. */
export function fallbackUse(publication: Publication) {
  const { spare, ...revision } = publication;
  return spare
    ? { ...revision, kind: 'used' as const, id: spare.id, hash: digest(spare) }
    : null;
}

function recordFallbackUse(
  conn: Conn,
  localpart: string,
  sourceIncarnation: string,
  use: Extract<FallbackFact, { kind: 'used' }>,
) {
  return conn.execute(
    'INSERT INTO fallback_use_intents VALUES(?,?,?,?) ON CONFLICT DO NOTHING',
    [localpart, sourceIncarnation, digest(use), canonicalJson(use)],
  );
}

export async function unusedPublishedFallbacks(
  conn: Conn,
  device: DeviceIdentity,
  ref: Omit<Reference, 'revision' | 'algorithm'>,
  edge: string,
) {
  const unused: string[] = [];
  for (const algorithm of [plain, signed] as const) {
    if (
      await poolFallback(conn, device, {
        ...ref,
        ...fallbackAlgorithmTag(algorithm),
      }, edge)
    ) {
      unused.push(algorithm);
    }
  }
  return unused;
}

export async function prepareFallbackProposal(
  conn: Conn,
  device: DeviceIdentity,
  ref: Omit<Reference, 'revision'>,
  id: string,
  json: string,
) {
  const spare = await verifiedSpare(
    conn,
    device,
    id,
    JSON.parse(json),
    fallbackAlgorithm(ref),
  );
  if (!spare) return null;
  const prior = await heldFallback(conn, device.localpart, ref);
  return {
    ...fallbackAlgorithmTag(fallbackAlgorithm(ref)),
    ...spare,
    revision: prior?.revision ?? 0,
  };
}

export async function commitFallbackProposal(
  conn: Conn,
  device: DeviceIdentity,
  ref: Omit<Reference, 'revision'>,
  proposal: FallbackProposal,
  expectedRevision: number,
): Promise<
  | {
    publication: Publication;
    replaced: { id: string; json: string } | null;
  }
  | 'declined'
  | 'retry'
  | 'conflict'
> {
  const prior = await heldFallback(conn, device.localpart, ref);
  if ((prior?.revision ?? 0) !== expectedRevision) return 'declined';
  const algorithm = fallbackAlgorithm(ref);
  const valid = await verifiedSpare(
    conn,
    device,
    proposal.id,
    proposal.key,
    algorithm,
  );
  if (!valid) return 'declined';
  const args = [
    device.localpart,
    device.deviceId,
    device.generation,
    algorithm,
  ];
  // The active pool may predate roaming history (or even its publication).
  // An exact retry must not revive its unused bit; conflicting bytes must
  // neither overwrite the spare nor reserve its ID in roaming history.
  const [active] = await conn.query(
    'SELECT key_id,key_json FROM fallback_keys WHERE localpart=? AND device_id=? AND generation=? AND algorithm=?',
    args,
  );
  if (active?.key_id === valid.id) {
    const spare = await verifiedSpare(
      conn,
      device,
      valid.id,
      JSON.parse(String(active.key_json)),
      algorithm,
    );
    return spare && digest(spare) === digest(valid) ? 'retry' : 'conflict';
  }
  if (prior?.spare?.id === valid.id) {
    return digest(prior.spare) === digest(valid) ? 'retry' : 'conflict';
  }
  await conn.execute(
    'INSERT INTO fallback_keys VALUES(?,?,?,?,?,?,0) ON CONFLICT(localpart,device_id,generation,algorithm) DO UPDATE SET key_id=excluded.key_id,key_json=excluded.key_json,used=0',
    [...args, valid.id, canonicalJson(valid.key)],
  );
  const publication = await refreshFallbackPublication(conn, device, {
    incarnation: ref.deviceIncarnation,
    algorithm,
  });
  if (!publication || publication.revision === expectedRevision) invalid();
  await poolChanged(conn, device);
  return {
    publication,
    replaced: active
      ? { id: String(active.key_id), json: String(active.key_json) }
      : null,
  };
}

export async function captureFallbackFacts(
  conn: Conn,
  localpart: string,
): Promise<FallbackFact[]> {
  const owner = await tenantAuthority(conn);
  if (!owner) return [];
  if (owner.node !== 'home') {
    return (await conn.query(
      "SELECT payload FROM fallback_use_intents WHERE localpart=? AND edge_incarnation=? AND json_extract(payload,'$.algorithm') IS NULL ORDER BY identity",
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
    });
  }
  const result: Publication[] = [];
  for (
    const row of await conn.query(
      'SELECT device_id,device_incarnation FROM fallback_publications WHERE localpart=? AND home_incarnation=? AND algorithm=? ORDER BY revision',
      [localpart, owner.incarnation, signed],
    )
  ) {
    const deviceId = String(row.device_id);
    if (
      (await registryDevice(conn, localpart, deviceId))?.id !==
        row.device_incarnation ||
      !await deviceExists(conn, deviceId, localpart)
    ) continue;
    const publication = await heldFallback(conn, localpart, {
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
  device?: DeviceIdentity,
  retainUse?: (fact: FallbackFact) => Promise<void>,
): Promise<Json | null> {
  const algorithm = fallbackAlgorithm(ref);
  if (requestedAlgorithm !== algorithm) return null;
  const publication = await heldFallback(conn, localpart, ref, true);
  const use = publication && fallbackUse(publication);
  if (!publication?.spare || !use) return null;
  const { spare } = publication;
  // This single monotone fact is both "used" and its durable export intent.
  // It commits in the claim transaction, before either HTTP adapter responds.
  const changed = await recordFallbackUse(
    conn,
    localpart,
    edgeIncarnation,
    use,
  );
  if (changed && device) await poolChanged(conn, device);
  if (changed) await retainUse?.(use);
  return { [algorithm + ':' + spare.id]: spare.key };
}

/** Authenticated link application. Returns whether the owner's pool changed.
 * A use never inserts into that pool. */
export async function importFallbackFact(
  conn: Conn,
  localpart: string,
  source: string,
  fact: FallbackFact,
  confirmed: boolean,
  roaming = false,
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
    const before = await heldFallback(conn, localpart, fact);
    await retain(conn, localpart, fact, confirmed);
    return roaming && (before?.revision ?? 0) < fact.revision;
  }
  if (roaming && source === 'home' && owner.node !== 'home') {
    if (fact.homeIncarnation !== owner.homeIncarnation) invalid();
    const publication = await heldFallback(conn, localpart, fact, true);
    const use = publication && fallbackUse(publication);
    if (!use || canonicalJson(use) !== canonicalJson(fact)) return false;
    // Home-origin observations are not local edge intents for the legacy exporter.
    return await recordFallbackUse(
      conn,
      localpart,
      owner.homeIncarnation,
      use,
    ) > 0;
  }
  if (owner.node !== 'home') invalid();
  const peers = await tenantAuthorityPeers(conn);
  if (
    source !== owner.edgeNode && !peers.some((peer) => peer.node === source)
  ) {
    invalid();
  }
  return await retainFallbackUse(conn, localpart, fact, roaming) === 'applied';
}

/** Exact prior use is known only after matching the still-current owner spare.
 * Retired authority has already been checked by the bound-archive reader. */
export async function retainFallbackUse(
  conn: Conn,
  localpart: string,
  fact: Extract<FallbackFact, { kind: 'used' }>,
  roaming = false,
): Promise<'applied' | 'known' | 'terminal'> {
  const owner = await tenantAuthority(conn);
  if (owner?.node !== 'home' || fact.homeIncarnation !== owner.incarnation) {
    return 'terminal';
  }
  const creation = await registryDevice(conn, localpart, fact.deviceId);
  if (
    creation?.id !== fact.deviceIncarnation || (!roaming &&
      (creation.node !== 'home' ||
        creation.incarnation !== owner.incarnation)) ||
    !await deviceExists(conn, fact.deviceId, localpart)
  ) return 'terminal';
  const device = await deviceById(conn, fact.deviceId, localpart);
  if (!device) return 'terminal';
  const identity = {
    localpart,
    deviceId: fact.deviceId,
    generation: device.generation,
  };
  const publication = await heldFallback(conn, localpart, fact);
  if (
    publication?.revision !== fact.revision ||
    publication.spare?.id !== fact.id ||
    digest(publication.spare) !== fact.hash
  ) return 'terminal';
  const algorithm = fallbackAlgorithm(fact);
  const spare = await activeSpare(conn, identity, algorithm);
  if (!spare || digest(spare) !== fact.hash) return 'terminal';
  const changed = await conn.execute(
    'UPDATE fallback_keys SET used=1 WHERE localpart=? AND device_id=? AND generation=? AND algorithm=? AND used=0',
    [localpart, fact.deviceId, device.generation, algorithm],
  ) > 0;
  if (changed) await poolChanged(conn, identity);
  return changed ? 'applied' : 'known';
}
