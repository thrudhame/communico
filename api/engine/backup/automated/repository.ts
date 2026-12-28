import { isAbsolute, join, relative, resolve } from '@std/path';
import {
  type SignedCommitRecord,
  type SignedRetentionRecord,
  verifyCommitRecord,
  verifyRetentionRecord,
} from '#engine/backup/automated/kit.ts';
import { canonicalJson } from '#engine/canonical.ts';

export type ObjectReceipt = {
  id: string;
  size: number;
  sha256: string;
};

export type HoldRecord = {
  holdId: string;
  pointIds: string[];
  createdAt: string;
};

export type CapabilityReport = {
  mode: 'read_only' | 'writer';
  ok: boolean;
  checks: Record<string, boolean>;
  detail?: string;
};

export type SweepResult = {
  keptObjectIds: string[];
  deletedObjectIds: string[];
  protectedPointIds: string[];
  skippedReason?: string;
};

export interface BackupDestinationAdapter {
  readonly id: string;
  putObject(id: string, bytes: Uint8Array): Promise<ObjectReceipt>;
  getObject(id: string): Promise<Uint8Array>;
  hasObject(id: string): Promise<boolean>;
  listObjects(): Promise<string[]>;
  deleteObject(id: string): Promise<void>;
  publishCommit(pointId: string, record: SignedCommitRecord): Promise<void>;
  readCommit(pointId: string): Promise<SignedCommitRecord>;
  listCommits(): Promise<string[]>;
  publishRetirement(
    recordId: string,
    record: SignedRetentionRecord,
  ): Promise<void>;
  listRetirements(): Promise<{ id: string; record: SignedRetentionRecord }[]>;
  acquireHold(hold: HoldRecord): Promise<void>;
  releaseHold(holdId: string): Promise<void>;
  listHolds(): Promise<HoldRecord[]>;
  testReadOnly(): Promise<CapabilityReport>;
  testWriter(): Promise<CapabilityReport>;
}

type Directory = 'objects' | 'commits' | 'retirements' | 'holds' | 'probes';

type Reachability = {
  markedObjectIds: Set<string>;
  protectedPointIds: string[];
};

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const directories: Directory[] = [
  'objects',
  'commits',
  'retirements',
  'holds',
  'probes',
];

function assertValidId(id: string): void {
  if (
    typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)
  ) {
    throw new Error('invalid backup repository identifier');
  }
}

function isWithin(parent: string, candidate: string): boolean {
  const path = relative(parent, candidate);
  return path === '' ||
    (!isAbsolute(path) && path !== '..' && !path.startsWith('../') &&
      !path.startsWith('..\\'));
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', bytes as BufferSource),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await Deno.open(path, { read: true });
  try {
    await directory.sync();
  } finally {
    directory.close();
  }
}

async function directoryEntries(path: string): Promise<Deno.DirEntry[]> {
  const entries: Deno.DirEntry[] = [];
  for await (const entry of Deno.readDir(path)) entries.push(entry);
  return entries;
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(decoder.decode(await Deno.readFile(path)));
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function validateHold(hold: HoldRecord, expectedId?: string): void {
  if (expectedId !== undefined && hold.holdId !== expectedId) {
    throw new Error('backup hold identifier does not match its record');
  }
  assertValidId(hold.holdId);
  if (!Array.isArray(hold.pointIds)) {
    throw new Error('backup hold point IDs must be an array');
  }
  for (const pointId of hold.pointIds) assertValidId(pointId);
}

async function readVerifiedBytes(
  path: string,
  expected: Uint8Array,
): Promise<string> {
  const stored = await Deno.readFile(path);
  if (stored.length !== expected.length) {
    throw new Error('backup object read-back length mismatch');
  }
  const [expectedDigest, storedDigest] = await Promise.all([
    sha256Hex(expected),
    sha256Hex(stored),
  ]);
  if (expectedDigest !== storedDigest) {
    throw new Error('backup object read-back digest mismatch');
  }
  return storedDigest;
}

async function listIds(
  root: string,
  directory: Directory,
  suffix = '',
): Promise<string[]> {
  const ids: string[] = [];
  for (const entry of await directoryEntries(join(root, directory))) {
    if (!entry.isFile || entry.isSymlink || !entry.name.endsWith(suffix)) {
      throw new Error('unexpected entry in backup repository');
    }
    const id = entry.name.slice(0, entry.name.length - suffix.length);
    assertValidId(id);
    ids.push(id);
  }
  return ids.sort();
}

function markCommit(
  pointId: string,
  record: SignedCommitRecord,
  markedObjectIds: Set<string>,
): void {
  const payload = record.payload;
  const objectIds = [
    payload.manifestObjectId,
    payload.inventoryRootId,
    ...payload.referencedObjectIds,
  ];
  for (const objectId of objectIds) {
    assertValidId(objectId);
    markedObjectIds.add(objectId);
  }
  if (objectIds.length < 2) {
    throw new Error('commit ' + pointId + ' has an incomplete inventory');
  }
}

async function readReachability(
  adapter: BackupDestinationAdapter,
  writerPublicKeyB64: string,
): Promise<Reachability> {
  const pointIds = await adapter.listCommits();
  const holds = await adapter.listHolds();
  const heldPointIds = new Set(holds.flatMap((hold) => hold.pointIds));
  for (const pointId of heldPointIds) {
    if (!pointIds.includes(pointId)) {
      throw new Error('an active hold names an unlisted commit');
    }
  }

  const commits: { pointId: string; record: SignedCommitRecord }[] = [];
  for (const pointId of pointIds) {
    const record = await adapter.readCommit(pointId);
    if (!await verifyCommitRecord(record, writerPublicKeyB64)) {
      throw new Error('commit signature verification failed');
    }
    commits.push({ pointId, record });
  }

  const retiredPointIds = new Set<string>();
  for (const { record } of await adapter.listRetirements()) {
    if (!await verifyRetentionRecord(record, writerPublicKeyB64)) {
      throw new Error('retention signature verification failed');
    }
    const action: unknown = record.payload.action;
    if (action !== 'pin' && action !== 'unpin' && action !== 'retire') {
      throw new Error('unknown retention action');
    }
    assertValidId(record.payload.pointId);
    if (action === 'retire') retiredPointIds.add(record.payload.pointId);
  }

  const markedObjectIds = new Set<string>();
  const protectedPointIds: string[] = [];
  for (const { pointId, record } of commits) {
    if (retiredPointIds.has(pointId) && !heldPointIds.has(pointId)) continue;
    markCommit(pointId, record, markedObjectIds);
    protectedPointIds.push(pointId);
  }
  protectedPointIds.sort();
  return { markedObjectIds, protectedPointIds };
}

function skippedSweep(
  objectIds: string[],
  protectedPointIds: string[],
  error: unknown,
): SweepResult {
  return {
    keptObjectIds: objectIds,
    deletedObjectIds: [],
    protectedPointIds,
    skippedReason: errorDetail(error),
  };
}

export function assertDisjointBackupRoot(
  destinationRoot: string,
  protectedRoots: readonly string[],
): void {
  const destination = resolve(destinationRoot);
  for (const protectedRoot of protectedRoots) {
    const protectedPath = resolve(protectedRoot);
    if (
      isWithin(protectedPath, destination) ||
      isWithin(destination, protectedPath)
    ) {
      throw new Error(
        'backup destination overlaps protected root: ' + protectedPath,
      );
    }
  }
}

export async function verifyMountDevice(
  destinationRoot: string,
  expectedDev: number | null,
): Promise<void> {
  if (expectedDev === null) return;
  const stat = await Deno.stat(destinationRoot);
  if (!stat.isDirectory || stat.dev !== expectedDev) {
    throw new Error('backup destination is not on the expected mount device');
  }
}

export class LocalBackupAdapter implements BackupDestinationAdapter {
  readonly id: string;
  readonly root: string;

  constructor(
    root: string,
    private readonly expectedDev: number | null = null,
  ) {
    this.root = resolve(root);
    this.id = this.root;
  }

  private path(directory: Directory, id: string, suffix = ''): string {
    assertValidId(id);
    return join(this.root, directory, id + suffix);
  }

  private async ensureLayout(): Promise<void> {
    await verifyMountDevice(this.root, this.expectedDev);
    await Deno.mkdir(this.root, { recursive: true, mode: 0o700 });
    for (const directory of directories) {
      await Deno.mkdir(join(this.root, directory), {
        recursive: true,
        mode: 0o700,
      });
    }
  }

  private async writeOnce(
    directory: Directory,
    id: string,
    bytes: Uint8Array,
    suffix = '',
  ): Promise<string> {
    const path = this.path(directory, id, suffix);
    const file = await Deno.open(path, {
      createNew: true,
      write: true,
      mode: 0o600,
    });
    try {
      let offset = 0;
      while (offset < bytes.length) {
        const written = await file.write(bytes.subarray(offset));
        if (written <= 0) throw new Error('short backup repository write');
        offset += written;
      }
      await file.sync();
    } finally {
      file.close();
    }
    await syncDirectory(join(this.root, directory));
    return path;
  }

  private async writeJsonOnce(
    directory: Directory,
    id: string,
    value: unknown,
  ): Promise<void> {
    const path = await this.writeOnce(
      directory,
      id,
      encoder.encode(canonicalJson(value)),
      '.json',
    );
    const stored = await readJson(path);
    if (canonicalJson(stored) !== canonicalJson(value)) {
      throw new Error('backup repository JSON read-back mismatch');
    }
  }

  async putObject(id: string, bytes: Uint8Array): Promise<ObjectReceipt> {
    await this.ensureLayout();
    const path = await this.writeOnce('objects', id, bytes);
    return {
      id,
      size: bytes.length,
      sha256: await readVerifiedBytes(path, bytes),
    };
  }

  async getObject(id: string): Promise<Uint8Array> {
    return await Deno.readFile(this.path('objects', id));
  }

  async hasObject(id: string): Promise<boolean> {
    try {
      const stat = await Deno.stat(this.path('objects', id));
      if (!stat.isFile) throw new Error('backup object is not a regular file');
      return true;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return false;
      throw error;
    }
  }

  async listObjects(): Promise<string[]> {
    return await listIds(this.root, 'objects');
  }

  async deleteObject(id: string): Promise<void> {
    await Deno.remove(this.path('objects', id));
    await syncDirectory(join(this.root, 'objects'));
  }

  async publishCommit(
    pointId: string,
    record: SignedCommitRecord,
  ): Promise<void> {
    await this.ensureLayout();
    assertValidId(pointId);
    await this.writeJsonOnce('commits', pointId, record);
  }

  async readCommit(pointId: string): Promise<SignedCommitRecord> {
    return await readJson(
      this.path('commits', pointId, '.json'),
    ) as SignedCommitRecord;
  }

  async listCommits(): Promise<string[]> {
    return await listIds(this.root, 'commits', '.json');
  }

  async publishRetirement(
    recordId: string,
    record: SignedRetentionRecord,
  ): Promise<void> {
    await this.ensureLayout();
    assertValidId(recordId);
    await this.writeJsonOnce('retirements', recordId, record);
  }

  async listRetirements(): Promise<
    { id: string; record: SignedRetentionRecord }[]
  > {
    const records: { id: string; record: SignedRetentionRecord }[] = [];
    for (const id of await listIds(this.root, 'retirements', '.json')) {
      const record = await readJson(
        this.path('retirements', id, '.json'),
      ) as SignedRetentionRecord;
      records.push({ id, record });
    }
    return records;
  }

  async acquireHold(hold: HoldRecord): Promise<void> {
    await this.ensureLayout();
    validateHold(hold);
    await this.writeJsonOnce('holds', hold.holdId, hold);
  }

  async releaseHold(holdId: string): Promise<void> {
    await Deno.remove(this.path('holds', holdId, '.json'));
    await syncDirectory(join(this.root, 'holds'));
  }

  async listHolds(): Promise<HoldRecord[]> {
    const holds: HoldRecord[] = [];
    for (const id of await listIds(this.root, 'holds', '.json')) {
      const hold = await readJson(
        this.path('holds', id, '.json'),
      ) as HoldRecord;
      validateHold(hold, id);
      holds.push(hold);
    }
    return holds;
  }

  async testReadOnly(): Promise<CapabilityReport> {
    const checks = {
      mount_device: false,
      directory_readable: false,
      commit_listing: false,
    };
    try {
      await verifyMountDevice(this.root, this.expectedDev);
      checks.mount_device = true;
      const stat = await Deno.stat(this.root);
      if (!stat.isDirectory) throw new Error('backup root is not a directory');
      await directoryEntries(this.root);
      checks.directory_readable = true;
      await this.listCommits();
      checks.commit_listing = true;
      return { mode: 'read_only', ok: true, checks };
    } catch (error) {
      return {
        mode: 'read_only',
        ok: false,
        checks,
        detail: errorDetail(error),
      };
    }
  }

  async testWriter(): Promise<CapabilityReport> {
    const checks = {
      mount_device: false,
      write: false,
      read_back: false,
      listing: false,
      delete: false,
    };
    const probeId = 'probe-' + crypto.randomUUID();
    const probePath = this.path('probes', probeId);
    try {
      await this.ensureLayout();
      checks.mount_device = true;
      const bytes = crypto.getRandomValues(new Uint8Array(64));
      await this.writeOnce('probes', probeId, bytes);
      checks.write = true;
      await readVerifiedBytes(probePath, bytes);
      checks.read_back = true;
      if (!(await listIds(this.root, 'probes')).includes(probeId)) {
        throw new Error('backup writer probe is missing from listing');
      }
      checks.listing = true;
      await Deno.remove(probePath);
      await syncDirectory(join(this.root, 'probes'));
      try {
        await Deno.stat(probePath);
        throw new Error('backup writer probe survived deletion');
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      checks.delete = true;
      return { mode: 'writer', ok: true, checks };
    } catch (error) {
      await Deno.remove(probePath).catch(() => {});
      return {
        mode: 'writer',
        ok: false,
        checks,
        detail: errorDetail(error),
      };
    }
  }
}

export async function sweepUnreachableObjects(
  adapter: BackupDestinationAdapter,
  writerPublicKeyB64: string,
): Promise<SweepResult> {
  let objectIds: string[];
  try {
    objectIds = (await adapter.listObjects()).sort();
  } catch (error) {
    return skippedSweep([], [], error);
  }

  let reachability: Reachability;
  let fresh: Reachability;
  try {
    reachability = await readReachability(adapter, writerPublicKeyB64);
    // Reconcile immediately before deletion so a new commit or hold protects
    // its objects even when it raced the first mark pass.
    fresh = await readReachability(adapter, writerPublicKeyB64);
  } catch (error) {
    return skippedSweep(objectIds, [], error);
  }

  const protectedPointIds = [
    ...new Set([
      ...reachability.protectedPointIds,
      ...fresh.protectedPointIds,
    ]),
  ].sort();
  const deletedObjectIds: string[] = [];
  for (const objectId of objectIds) {
    if (
      reachability.markedObjectIds.has(objectId) ||
      fresh.markedObjectIds.has(objectId)
    ) {
      continue;
    }
    try {
      if (!await adapter.hasObject(objectId)) {
        throw new Error('backup object listing changed during sweep');
      }
      await adapter.deleteObject(objectId);
      deletedObjectIds.push(objectId);
    } catch (error) {
      return {
        keptObjectIds: objectIds.filter((id) => !deletedObjectIds.includes(id)),
        deletedObjectIds,
        protectedPointIds,
        skippedReason: errorDetail(error),
      };
    }
  }

  return {
    keptObjectIds: objectIds.filter((id) => !deletedObjectIds.includes(id)),
    deletedObjectIds,
    protectedPointIds,
  };
}
