import {
  type AuthenticatedObjectIndex,
  type ObjectIndexKey,
} from '#engine/backup/automated/index-store.ts';
import {
  type BackupRole,
  decryptBackupBytes,
  encryptBackupBytes,
  type PublicCommitPayload,
  recipientFingerprint,
  type RecoveryKit,
  signCommitRecord,
  type SignedCommitRecord,
  verifyCommitRecord,
} from '#engine/backup/automated/kit.ts';
import {
  type BackupDestinationAdapter,
  type ObjectReceipt,
  runExclusiveRepository,
} from '#engine/backup/automated/repository.ts';
import { canonicalJson } from '#engine/canonical.ts';

export type ManifestObjectRef = {
  path: string;
  scope: string;
  encoding: 'age-x25519';
  objectId: string;
  plaintextSha256: string;
  plaintextBytes: number;
  ciphertextSha256: string;
  ciphertextBytes: number;
};

export type EncryptedBackupManifest = {
  format: 1;
  repositoryId: string;
  role: BackupRole;
  pointId: string;
  sequence: number;
  cutAt: string;
  recipient: string;
  objects: ManifestObjectRef[];
};

export type ScrubResult = {
  pointId: string;
  ok: boolean;
  level: 'uploaded' | 'storage_checked';
  checkedObjects: number;
  checkedBytes: number;
  failures: { objectId?: string; reason: string }[];
};

export type DrillResult = {
  pointId: string;
  ok: boolean;
  level: 'uploaded' | 'restore_tested';
  verifiedObjects: number;
  verifiedPlaintextBytes: number;
  manifest?: EncryptedBackupManifest;
  failures: { objectId?: string; path?: string; reason: string }[];
};

type InventoryEntry = {
  id: string;
  sha256: string;
  size: number;
};

export type PublishItem =
  & {
    path: string;
    scope: string;
    knownPlaintext?: { sha256: string; bytes: number };
  }
  & (
    | { plaintext: Uint8Array; readPlaintext?: undefined }
    | {
      plaintext?: undefined;
      readPlaintext: () => Promise<Uint8Array>;
    }
  );

type PublishInput = {
  adapter: BackupDestinationAdapter;
  repositoryId: string;
  role: BackupRole;
  pointId: string;
  sequence: number;
  cutAt: string;
  recipient: string;
  writerKeyId: string;
  writerPrivateKeyPkcs8B64: string;
  items: PublishItem[];
  index?: AuthenticatedObjectIndex;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const sha256Pattern = /^[0-9a-f]{64}$/;

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', bytes as BufferSource),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

async function readItemPlaintext(item: PublishItem): Promise<Uint8Array> {
  if (item.readPlaintext !== undefined) return await item.readPlaintext();
  return item.plaintext;
}

function newObjectId(prefix: string): string {
  return prefix + crypto.randomUUID();
}

function isByteLength(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && sha256Pattern.test(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return canonicalJson(Object.keys(value).sort()) ===
    canonicalJson([...keys].sort());
}

async function uploadObject(
  adapter: BackupDestinationAdapter,
  id: string,
  bytes: Uint8Array,
): Promise<InventoryEntry> {
  const expected: ObjectReceipt = {
    id,
    size: bytes.length,
    sha256: await sha256Hex(bytes),
  };
  const receipt = await adapter.putObject(id, bytes);
  if (
    receipt.id !== expected.id || receipt.size !== expected.size ||
    receipt.sha256 !== expected.sha256
  ) {
    throw new Error('backup object upload acknowledgement mismatch');
  }
  return { id, sha256: expected.sha256, size: expected.size };
}

function addCiphertext(
  ciphertexts: Map<string, InventoryEntry>,
  entry: InventoryEntry,
): void {
  const existing = ciphertexts.get(entry.id);
  if (
    existing &&
    (existing.sha256 !== entry.sha256 || existing.size !== entry.size)
  ) {
    throw new Error('conflicting ciphertext metadata for a reused object');
  }
  ciphertexts.set(entry.id, entry);
}

function scrubResult(
  pointId: string,
  checkedObjects: number,
  checkedBytes: number,
  failures: ScrubResult['failures'],
): ScrubResult {
  return {
    pointId,
    ok: failures.length === 0,
    level: failures.length === 0 ? 'storage_checked' : 'uploaded',
    checkedObjects,
    checkedBytes,
    failures,
  };
}

function drillResult(
  pointId: string,
  verifiedObjects: number,
  verifiedPlaintextBytes: number,
  manifest: EncryptedBackupManifest | undefined,
  failures: DrillResult['failures'],
): DrillResult {
  const result: DrillResult = {
    pointId,
    ok: failures.length === 0,
    level: failures.length === 0 ? 'restore_tested' : 'uploaded',
    verifiedObjects,
    verifiedPlaintextBytes,
    failures,
  };
  if (manifest) result.manifest = manifest;
  return result;
}

function parseInventory(bytes: Uint8Array): InventoryEntry[] {
  const value: unknown = JSON.parse(decoder.decode(bytes));
  if (!Array.isArray(value)) throw new Error('inventory must be an array');
  const ids = new Set<string>();
  return value.map((candidate): InventoryEntry => {
    if (
      candidate === null || typeof candidate !== 'object' ||
      Array.isArray(candidate)
    ) {
      throw new Error('inventory entry must be an object');
    }
    const entry = candidate as Record<string, unknown>;
    if (!hasExactKeys(entry, ['id', 'sha256', 'size'])) {
      throw new Error('inventory entry has missing or unknown fields');
    }
    if (
      typeof entry.id !== 'string' || entry.id.length === 0 ||
      !isSha256(entry.sha256) || !isByteLength(entry.size)
    ) {
      throw new Error('inventory entry has invalid object metadata');
    }
    if (ids.has(entry.id)) {
      throw new Error('inventory contains a duplicate object ID');
    }
    ids.add(entry.id);
    return { id: entry.id, sha256: entry.sha256, size: entry.size };
  });
}

function parseManifestObjectRef(candidate: unknown): ManifestObjectRef {
  if (
    candidate === null || typeof candidate !== 'object' ||
    Array.isArray(candidate)
  ) {
    throw new Error('manifest object reference must be an object');
  }
  const ref = candidate as Record<string, unknown>;
  const keys = [
    'ciphertextBytes',
    'ciphertextSha256',
    'encoding',
    'objectId',
    'path',
    'plaintextBytes',
    'plaintextSha256',
    'scope',
  ];
  if (!hasExactKeys(ref, keys)) {
    throw new Error('manifest object reference has missing or unknown fields');
  }
  if (
    typeof ref.path !== 'string' || typeof ref.scope !== 'string' ||
    ref.encoding !== 'age-x25519' || typeof ref.objectId !== 'string' ||
    ref.objectId.length === 0 || !isSha256(ref.plaintextSha256) ||
    !isByteLength(ref.plaintextBytes) || !isSha256(ref.ciphertextSha256) ||
    !isByteLength(ref.ciphertextBytes)
  ) {
    throw new Error('manifest object reference has invalid metadata');
  }
  return {
    path: ref.path,
    scope: ref.scope,
    encoding: 'age-x25519',
    objectId: ref.objectId,
    plaintextSha256: ref.plaintextSha256,
    plaintextBytes: ref.plaintextBytes,
    ciphertextSha256: ref.ciphertextSha256,
    ciphertextBytes: ref.ciphertextBytes,
  };
}

function parseManifest(bytes: Uint8Array): EncryptedBackupManifest {
  const value: unknown = JSON.parse(decoder.decode(bytes));
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('encrypted manifest must contain a JSON object');
  }
  const manifest = value as Record<string, unknown>;
  const keys = [
    'cutAt',
    'format',
    'objects',
    'pointId',
    'recipient',
    'repositoryId',
    'role',
    'sequence',
  ];
  if (!hasExactKeys(manifest, keys)) {
    throw new Error('manifest has missing or unknown fields');
  }
  if (
    manifest.format !== 1 || typeof manifest.repositoryId !== 'string' ||
    (manifest.role !== 'home' && manifest.role !== 'facade') ||
    typeof manifest.pointId !== 'string' ||
    typeof manifest.sequence !== 'number' ||
    !Number.isSafeInteger(manifest.sequence) ||
    typeof manifest.cutAt !== 'string' ||
    typeof manifest.recipient !== 'string' || !Array.isArray(manifest.objects)
  ) {
    throw new Error('manifest has invalid header fields');
  }
  return {
    format: 1,
    repositoryId: manifest.repositoryId,
    role: manifest.role,
    pointId: manifest.pointId,
    sequence: manifest.sequence,
    cutAt: manifest.cutAt,
    recipient: manifest.recipient,
    objects: manifest.objects.map(parseManifestObjectRef),
  };
}

function sortedIds(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort();
}

function manifestMatchesCommit(
  manifest: EncryptedBackupManifest,
  commit: SignedCommitRecord,
  pointId: string,
): boolean {
  const payload = commit.payload;
  return manifest.repositoryId === payload.repositoryId &&
    manifest.role === payload.role && manifest.pointId === pointId &&
    manifest.sequence === payload.sequence &&
    manifest.cutAt === payload.cutAt &&
    manifest.recipient === payload.recipient;
}

export async function publishEncryptedPoint(input: PublishInput): Promise<{
  commit: SignedCommitRecord;
  manifest: EncryptedBackupManifest;
  uploadedObjects: number;
  reusedObjects: number;
}> {
  return await runExclusiveRepository(input.adapter, async () => {
    const fingerprint = await recipientFingerprint(input.recipient);
    const ciphertexts = new Map<string, InventoryEntry>();
    const objects: ManifestObjectRef[] = [];
    let uploadedObjects = 0;
    let reusedObjects = 0;

    for (const item of input.items) {
      const known = item.knownPlaintext;
      if (
        known && (!isSha256(known.sha256) || !isByteLength(known.bytes))
      ) {
        throw new Error('known plaintext metadata is invalid');
      }
      let plaintext: Uint8Array | undefined;
      let plaintextSha256: string;
      let plaintextBytes: number;
      let key: ObjectIndexKey;
      let reusable:
        | Awaited<
          ReturnType<AuthenticatedObjectIndex['lookupReusable']>
        >
        | undefined;
      if (known) {
        plaintextSha256 = known.sha256;
        plaintextBytes = known.bytes;
        key = {
          scope: item.scope,
          encoding: 'age-x25519',
          plaintextSha256,
          recipientFingerprint: fingerprint,
        };
        reusable = await input.index?.lookupReusable(
          key,
          async (objectId) => await input.adapter.hasObject(objectId),
        );
        if (!reusable) {
          plaintext = await readItemPlaintext(item);
          const actualSha256 = await sha256Hex(plaintext);
          if (
            actualSha256 !== known.sha256 || plaintext.length !== known.bytes
          ) {
            throw new Error('known plaintext digest or byte length mismatch');
          }
        }
      } else {
        plaintext = await readItemPlaintext(item);
        plaintextSha256 = await sha256Hex(plaintext);
        plaintextBytes = plaintext.length;
        key = {
          scope: item.scope,
          encoding: 'age-x25519',
          plaintextSha256,
          recipientFingerprint: fingerprint,
        };
        reusable = await input.index?.lookupReusable(
          key,
          async (objectId) => await input.adapter.hasObject(objectId),
        );
      }

      let objectId: string;
      let ciphertext: InventoryEntry;
      if (reusable) {
        objectId = reusable.objectId;
        ciphertext = {
          id: objectId,
          sha256: reusable.ciphertextSha256,
          size: reusable.ciphertextBytes,
        };
        reusedObjects++;
      } else {
        if (plaintext === undefined) {
          throw new Error('plaintext was not read for an index miss');
        }
        const encrypted = await encryptBackupBytes(
          plaintext,
          input.recipient,
        );
        objectId = newObjectId('object-');
        ciphertext = await uploadObject(input.adapter, objectId, encrypted);
        await input.index?.record({
          ...key,
          objectId,
          ciphertextSha256: ciphertext.sha256,
          ciphertextBytes: ciphertext.size,
        });
        uploadedObjects++;
      }

      addCiphertext(ciphertexts, ciphertext);
      objects.push({
        path: item.path,
        scope: item.scope,
        encoding: 'age-x25519',
        objectId,
        plaintextSha256,
        plaintextBytes,
        ciphertextSha256: ciphertext.sha256,
        ciphertextBytes: ciphertext.size,
      });
    }

    const manifest: EncryptedBackupManifest = {
      format: 1,
      repositoryId: input.repositoryId,
      role: input.role,
      pointId: input.pointId,
      sequence: input.sequence,
      cutAt: input.cutAt,
      recipient: input.recipient,
      objects,
    };
    const manifestObjectId = newObjectId('manifest-');
    const encryptedManifest = await encryptBackupBytes(
      encoder.encode(canonicalJson(manifest)),
      input.recipient,
    );
    const manifestCiphertext = await uploadObject(
      input.adapter,
      manifestObjectId,
      encryptedManifest,
    );
    addCiphertext(ciphertexts, manifestCiphertext);

    const inventory = [...ciphertexts.values()].sort((left, right) =>
      left.id.localeCompare(right.id)
    );
    const inventoryRootId = newObjectId('inventory-');
    const inventoryRoot = await uploadObject(
      input.adapter,
      inventoryRootId,
      encoder.encode(canonicalJson(inventory)),
    );
    const payload: PublicCommitPayload = {
      format: 1,
      repositoryId: input.repositoryId,
      role: input.role,
      writerKeyId: input.writerKeyId,
      sequence: input.sequence,
      cutAt: input.cutAt,
      recipient: input.recipient,
      manifestObjectId,
      manifestSha256: manifestCiphertext.sha256,
      inventoryRootId,
      inventoryRootSha256: inventoryRoot.sha256,
      referencedObjectIds: sortedIds(objects.map((object) => object.objectId)),
    };
    const commit = await signCommitRecord(
      payload,
      input.writerPrivateKeyPkcs8B64,
    );
    await input.adapter.publishCommit(input.pointId, commit);
    return { commit, manifest, uploadedObjects, reusedObjects };
  });
}

export async function scrubBackupPoint(
  adapter: BackupDestinationAdapter,
  pointId: string,
  writerPublicKeyB64: string,
): Promise<ScrubResult> {
  const failures: ScrubResult['failures'] = [];
  let checkedObjects = 0;
  let checkedBytes = 0;
  let commit: SignedCommitRecord;
  try {
    commit = await adapter.readCommit(pointId);
  } catch (error) {
    failures.push({ reason: 'commit read failed: ' + errorDetail(error) });
    return scrubResult(pointId, 0, 0, failures);
  }
  if (!await verifyCommitRecord(commit, writerPublicKeyB64)) {
    failures.push({ reason: 'commit signature verification failed' });
    return scrubResult(pointId, 0, 0, failures);
  }

  const payload = commit.payload;
  let inventoryBytes: Uint8Array;
  try {
    inventoryBytes = await adapter.getObject(payload.inventoryRootId);
  } catch (error) {
    failures.push({
      objectId: payload.inventoryRootId,
      reason: 'inventory read failed: ' + errorDetail(error),
    });
    return scrubResult(pointId, checkedObjects, checkedBytes, failures);
  }
  if (await sha256Hex(inventoryBytes) !== payload.inventoryRootSha256) {
    failures.push({
      objectId: payload.inventoryRootId,
      reason: 'inventory ciphertext SHA-256 mismatch',
    });
    return scrubResult(pointId, checkedObjects, checkedBytes, failures);
  }
  let inventory: InventoryEntry[];
  try {
    inventory = parseInventory(inventoryBytes);
  } catch (error) {
    failures.push({
      objectId: payload.inventoryRootId,
      reason: 'inventory validation failed: ' + errorDetail(error),
    });
    return scrubResult(pointId, checkedObjects, checkedBytes, failures);
  }

  if (!Array.isArray(payload.referencedObjectIds)) {
    failures.push({ reason: 'commit referenced object IDs must be an array' });
    return scrubResult(pointId, checkedObjects, checkedBytes, failures);
  }
  if (
    new Set(payload.referencedObjectIds).size !==
      payload.referencedObjectIds.length
  ) {
    failures.push({
      reason: 'commit contains duplicate referenced object IDs',
    });
  }
  const expectedIds = new Set([
    ...payload.referencedObjectIds,
    payload.manifestObjectId,
  ]);
  const inventoryIds = new Set(inventory.map((entry) => entry.id));
  for (const id of sortedIds(expectedIds)) {
    if (!inventoryIds.has(id)) {
      failures.push({
        objectId: id,
        reason: 'object is missing from inventory',
      });
    }
  }
  for (const id of sortedIds(inventoryIds)) {
    if (!expectedIds.has(id)) {
      failures.push({
        objectId: id,
        reason: 'inventory names an unreferenced object',
      });
    }
  }

  for (const entry of inventory) {
    try {
      const ciphertext = await adapter.getObject(entry.id);
      if (ciphertext.length !== entry.size) {
        throw new Error('ciphertext byte length mismatch');
      }
      const actualSha256 = await sha256Hex(ciphertext);
      if (actualSha256 !== entry.sha256) {
        throw new Error('ciphertext SHA-256 mismatch');
      }
      if (
        entry.id === payload.manifestObjectId &&
        actualSha256 !== payload.manifestSha256
      ) {
        throw new Error('manifest ciphertext does not match signed digest');
      }
      checkedObjects++;
      checkedBytes += ciphertext.length;
    } catch (error) {
      failures.push({
        objectId: entry.id,
        reason: errorDetail(error),
      });
    }
  }
  return scrubResult(pointId, checkedObjects, checkedBytes, failures);
}

export async function drillBackupPoint(
  adapter: BackupDestinationAdapter,
  pointId: string,
  kit: RecoveryKit,
): Promise<DrillResult> {
  const failures: DrillResult['failures'] = [];
  let commit: SignedCommitRecord;
  try {
    commit = await adapter.readCommit(pointId);
  } catch (error) {
    failures.push({ reason: 'commit read failed: ' + errorDetail(error) });
    return drillResult(pointId, 0, 0, undefined, failures);
  }
  if (!await verifyCommitRecord(commit, kit.writerPublicKeyB64)) {
    failures.push({ reason: 'commit signature verification failed' });
    return drillResult(pointId, 0, 0, undefined, failures);
  }
  const payload = commit.payload;
  if (
    payload.recipient !== kit.recipient ||
    payload.writerKeyId !== kit.writerKeyId
  ) {
    failures.push({ reason: 'recovery kit does not match the signed commit' });
    return drillResult(pointId, 0, 0, undefined, failures);
  }

  let manifestCiphertext: Uint8Array;
  try {
    manifestCiphertext = await adapter.getObject(payload.manifestObjectId);
    if (await sha256Hex(manifestCiphertext) !== payload.manifestSha256) {
      throw new Error('manifest ciphertext SHA-256 mismatch');
    }
  } catch (error) {
    failures.push({
      objectId: payload.manifestObjectId,
      reason: errorDetail(error),
    });
    return drillResult(pointId, 0, 0, undefined, failures);
  }

  let manifestBytes: Uint8Array;
  try {
    manifestBytes = await decryptBackupBytes(manifestCiphertext, kit.identity);
  } catch (error) {
    failures.push({
      objectId: payload.manifestObjectId,
      reason: 'manifest decryption failed: ' + errorDetail(error),
    });
    return drillResult(pointId, 0, 0, undefined, failures);
  }

  let manifest: EncryptedBackupManifest;
  try {
    manifest = parseManifest(manifestBytes);
  } catch (error) {
    failures.push({
      objectId: payload.manifestObjectId,
      reason: 'manifest validation failed: ' + errorDetail(error),
    });
    return drillResult(pointId, 0, 0, undefined, failures);
  }
  if (!manifestMatchesCommit(manifest, commit, pointId)) {
    failures.push({
      objectId: payload.manifestObjectId,
      reason: 'manifest header does not match the signed commit',
    });
  }

  const manifestIds = new Set(
    manifest.objects.map((object) => object.objectId),
  );
  const publicIds = new Set(payload.referencedObjectIds);
  if (publicIds.size !== payload.referencedObjectIds.length) {
    failures.push({
      reason: 'commit contains duplicate referenced object IDs',
    });
  }
  for (const id of sortedIds(publicIds)) {
    if (!manifestIds.has(id)) {
      failures.push({
        objectId: id,
        reason: 'public closure object is absent from the manifest',
      });
    }
  }
  for (const id of sortedIds(manifestIds)) {
    if (!publicIds.has(id)) {
      failures.push({
        objectId: id,
        reason: 'manifest object is absent from the public closure',
      });
    }
  }

  let verifiedObjects = 0;
  let verifiedPlaintextBytes = 0;
  for (const ref of manifest.objects) {
    try {
      const ciphertext = await adapter.getObject(ref.objectId);
      if (ciphertext.length !== ref.ciphertextBytes) {
        throw new Error('ciphertext byte length mismatch');
      }
      if (await sha256Hex(ciphertext) !== ref.ciphertextSha256) {
        throw new Error('ciphertext SHA-256 mismatch');
      }
      const plaintext = await decryptBackupBytes(ciphertext, kit.identity);
      if (plaintext.length !== ref.plaintextBytes) {
        throw new Error('plaintext byte length mismatch');
      }
      if (await sha256Hex(plaintext) !== ref.plaintextSha256) {
        throw new Error('plaintext SHA-256 mismatch');
      }
      verifiedObjects++;
      verifiedPlaintextBytes += plaintext.length;
    } catch (error) {
      failures.push({
        objectId: ref.objectId,
        path: ref.path,
        reason: errorDetail(error),
      });
    }
  }
  return drillResult(
    pointId,
    verifiedObjects,
    verifiedPlaintextBytes,
    manifest,
    failures,
  );
}
