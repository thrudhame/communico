import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from '@std/path';
import { AsyncLocalStorage } from 'node:async_hooks';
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
  runExclusive?<T>(fn: () => Promise<T>): Promise<T>;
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
  listRetirements(
    options?: { allowMissingDirectory?: boolean },
  ): Promise<{ id: string; record: SignedRetentionRecord }[]>;
  acquireHold(hold: HoldRecord): Promise<void>;
  releaseHold(holdId: string): Promise<void>;
  listHolds(): Promise<HoldRecord[]>;
  testReadOnly(): Promise<CapabilityReport>;
  testWriter(): Promise<CapabilityReport>;
}

type Directory =
  | 'objects'
  | 'commits'
  | 'retirements'
  | 'holds'
  | 'probes'
  | 'staging';

type Reachability = {
  markedObjectIds: Set<string>;
  protectedPointIds: string[];
};

const repositoryCoordination = new AsyncLocalStorage<Set<string>>();
const repositoryQueues = new Map<string, Promise<void>>();

async function acquireRepositoryQueue<T>(
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const active = repositoryCoordination.getStore();
  if (active?.has(key)) return await fn();
  const turn = Promise.withResolvers<void>();
  const previous = repositoryQueues.get(key) ?? Promise.resolve();
  const tail = previous.then(() => turn.promise);
  repositoryQueues.set(key, tail);
  await previous;
  const nextActive = new Set(active);
  nextActive.add(key);
  try {
    return await repositoryCoordination.run(nextActive, fn);
  } finally {
    nextActive.delete(key);
    if (repositoryQueues.get(key) === tail) repositoryQueues.delete(key);
    turn.resolve();
  }
}

export async function runExclusiveRepository<T>(
  adapter: BackupDestinationAdapter,
  fn: () => Promise<T>,
): Promise<T> {
  return await acquireRepositoryQueue(
    adapter.id,
    () => adapter.runExclusive ? adapter.runExclusive(fn) : fn(),
  );
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const directories: Directory[] = [
  'objects',
  'commits',
  'retirements',
  'holds',
  'probes',
  'staging',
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

async function assertDirectory(
  path: string,
  rejectSymlink: boolean,
  description: string,
): Promise<void> {
  const stat = await Deno.lstat(path);
  if (stat.isSymlink) {
    if (rejectSymlink || !(await Deno.stat(path)).isDirectory) {
      throw new Error(description + ' is not a real directory');
    }
  } else if (!stat.isDirectory) {
    throw new Error(description + ' is not a real directory');
  }
}

async function ensureDirectory(
  path: string,
  rejectSymlink: boolean,
  description: string,
): Promise<void> {
  try {
    await assertDirectory(path, rejectSymlink, description);
    return;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const parent = dirname(path);
  if (parent === path) throw new Error('backup repository root is unavailable');
  await ensureDirectory(parent, false, 'backup repository parent directory');
  try {
    await Deno.mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    await assertDirectory(path, rejectSymlink, description);
    return;
  }
  await syncDirectory(parent);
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

async function listIds(path: string, suffix = ''): Promise<string[]> {
  const ids: string[] = [];
  for (const entry of await directoryEntries(path)) {
    if (!entry.isFile || entry.isSymlink || !entry.name.endsWith(suffix)) {
      throw new Error('unexpected entry in backup repository');
    }
    const id = entry.name.slice(0, entry.name.length - suffix.length);
    assertValidId(id);
    ids.push(id);
  }
  return ids.sort();
}

function* commitObjectIds({ payload }: SignedCommitRecord) {
  yield payload.manifestObjectId;
  yield payload.inventoryRootId;
  yield* payload.referencedObjectIds;
}

function validateCommit(record: SignedCommitRecord): void {
  const payload = record.payload;
  assertValidId(payload.repositoryId);
  if (
    typeof payload.cutAt !== 'string' ||
    !Number.isFinite(Date.parse(payload.cutAt)) ||
    !Number.isSafeInteger(payload.sequence)
  ) {
    throw new Error('backup commit has an invalid recovery cut');
  }
  if (
    payload.format !== 1 ||
    (payload.role !== 'home' && payload.role !== 'facade') ||
    typeof payload.recipient !== 'string' || !payload.recipient ||
    !Array.isArray(payload.referencedObjectIds) ||
    ![payload.manifestSha256, payload.inventoryRootSha256].every((digest) =>
      typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest)
    )
  ) {
    throw new Error('invalid backup commit metadata');
  }
  for (const id of commitObjectIds(record)) assertValidId(id);
}

type TrustedWriter = string | {
  keyId: string;
  publicKeyB64: string;
};

type TrustedWriters = string | readonly TrustedWriter[];

function normalizeTrustedWriters(
  trustedWriters: TrustedWriters,
): readonly TrustedWriter[] {
  const writers = typeof trustedWriters === 'string'
    ? [trustedWriters]
    : trustedWriters;
  if (
    writers.length === 0 ||
    writers.some((writer) =>
      typeof writer === 'string'
        ? writer.length === 0
        : writer.keyId.length === 0 || writer.publicKeyB64.length === 0
    )
  ) {
    throw new Error('at least one trusted backup writer key is required');
  }
  return writers;
}

async function verifyWithTrustedWriters<
  T extends { payload: { writerKeyId: string } },
>(
  record: T,
  trustedWriters: readonly TrustedWriter[],
  verify: (record: T, writerPublicKeyB64: string) => Promise<boolean>,
): Promise<string | undefined> {
  const keyId = record?.payload?.writerKeyId;
  if (typeof keyId !== 'string' || !keyId) return undefined;
  for (const writer of trustedWriters) {
    if (typeof writer !== 'string' && writer.keyId !== keyId) continue;
    const key = typeof writer === 'string' ? writer : writer.publicKeyB64;
    if (await verify(record, key)) return key;
  }
  return undefined;
}

export type VerifiedCommit = {
  pointId: string;
  record: SignedCommitRecord;
  writerPublicKeyB64: string;
  retired: boolean;
};

async function readVerifiedInventory(
  adapter: BackupDestinationAdapter,
  trustedWriters: TrustedWriters,
  purpose: 'recovery' | 'sweep',
): Promise<Map<string, VerifiedCommit>> {
  const writers = normalizeTrustedWriters(trustedWriters);
  const commits = new Map<string, VerifiedCommit>();
  for (const pointId of await adapter.listCommits()) {
    assertValidId(pointId);
    if (commits.has(pointId)) {
      throw new Error('backup destination has no unambiguous recovery points');
    }
    const record = await adapter.readCommit(pointId);
    const writerPublicKeyB64 = await verifyWithTrustedWriters(
      record,
      writers,
      verifyCommitRecord,
    );
    if (!writerPublicKeyB64) {
      throw new Error('commit signature verification failed');
    }
    validateCommit(record);
    commits.set(pointId, {
      pointId,
      record,
      writerPublicKeyB64,
      retired: false,
    });
  }

  const decisions = await adapter.listRetirements({
    allowMissingDirectory: purpose === 'recovery',
  });
  const decisionIds = new Set<string>();
  for (const { id, record } of decisions) {
    assertValidId(id);
    if (decisionIds.has(id)) throw new Error('ambiguous retention record');
    decisionIds.add(id);
    if (
      !await verifyWithTrustedWriters(record, writers, verifyRetentionRecord)
    ) {
      throw new Error('retention signature verification failed');
    }
    const { action, pointId, repositoryId, issuedAt, format } = record.payload;
    if (action !== 'pin' && action !== 'unpin' && action !== 'retire') {
      throw new Error('unknown retention action');
    }
    if (
      format !== 1 || typeof issuedAt !== 'string' ||
      !Number.isFinite(Date.parse(issuedAt))
    ) {
      throw new Error('invalid backup retention metadata');
    }
    assertValidId(pointId);
    const commit = commits.get(pointId);
    if (!commit || commit.record.payload.repositoryId !== repositoryId) {
      throw new Error('retention record does not match a repository commit');
    }
    if (action === 'retire') commit.retired = true;
  }
  return commits;
}

export async function readRetainedCommits(
  adapter: BackupDestinationAdapter,
  trustedWriters: TrustedWriters,
): Promise<VerifiedCommit[]> {
  const commits = await readVerifiedInventory(
    adapter,
    trustedWriters,
    'recovery',
  );
  return [...commits.values()].filter((commit) => !commit.retired);
}

async function readReachability(
  adapter: BackupDestinationAdapter,
  trustedWriters: TrustedWriters,
): Promise<Reachability> {
  const commits = await readVerifiedInventory(adapter, trustedWriters, 'sweep');
  const holds = await adapter.listHolds();
  const heldPointIds = new Set(holds.flatMap((hold) => hold.pointIds));
  for (const pointId of heldPointIds) {
    if (!commits.has(pointId)) {
      throw new Error('an active hold names an unlisted commit');
    }
  }

  const markedObjectIds = new Set<string>();
  const protectedPointIds: string[] = [];
  for (const { pointId, record, retired } of commits.values()) {
    if (retired && !heldPointIds.has(pointId)) continue;
    for (const id of commitObjectIds(record)) markedObjectIds.add(id);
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

export function canonicalPath(path: string): string {
  const tail: string[] = [];
  let ancestor = resolve(path);
  while (true) {
    try {
      return join(Deno.realPathSync(ancestor), ...tail);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) {
      throw new Error('path has no existing ancestor: ' + ancestor);
    }
    tail.unshift(basename(ancestor));
    ancestor = parent;
  }
}

export function assertDisjointBackupRoot(
  destinationRoot: string,
  protectedRoots: readonly string[],
): string {
  const destination = canonicalPath(destinationRoot);
  for (const protectedRoot of protectedRoots) {
    const protectedPath = canonicalPath(protectedRoot);
    if (
      isWithin(protectedPath, destination) ||
      isWithin(destination, protectedPath)
    ) {
      throw new Error(
        'backup destination overlaps protected root: ' + protectedPath,
      );
    }
  }
  return destination;
}

export class BackupMountDeviceError extends Error {
  constructor() {
    super('backup destination is not on the expected mount device');
    this.name = 'BackupMountDeviceError';
  }
}

export class BackupDeleteSyncError extends Error {
  constructor(cause: unknown) {
    super(
      'backup object deleted but directory sync failed: ' + errorDetail(cause),
    );
    this.name = 'BackupDeleteSyncError';
  }
}

export async function verifyMountDevice(
  destinationRoot: string,
  expectedDev: number | null,
): Promise<void> {
  if (expectedDev === null) return;
  const stat = await Deno.stat(destinationRoot);
  if (!stat.isDirectory || stat.dev !== expectedDev) {
    throw new BackupMountDeviceError();
  }
}

export class LocalBackupAdapter implements BackupDestinationAdapter {
  readonly id: string;
  readonly root: string;

  constructor(
    root: string,
    private readonly expectedDev: number | null = null,
  ) {
    this.root = canonicalPath(root);
    this.id = this.root;
  }

  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    return acquireRepositoryQueue(this.root, fn);
  }

  private async checkMount(): Promise<void> {
    await verifyMountDevice(this.root, this.expectedDev);
  }

  private async layoutDirectory(directory: Directory): Promise<string> {
    const rootStat = await Deno.stat(this.root);
    if (!rootStat.isDirectory) {
      throw new Error('backup root is not a directory');
    }
    const canonicalRoot = await Deno.realPath(this.root);
    const path = join(this.root, directory);
    const stat = await Deno.lstat(path);
    if (stat.isSymlink) {
      throw new Error('backup repository layout directory is a symlink');
    }
    if (!stat.isDirectory) {
      throw new Error('backup repository layout is not a real directory');
    }
    const canonical = await Deno.realPath(path);
    if (canonical === canonicalRoot || !isWithin(canonicalRoot, canonical)) {
      throw new Error(
        'backup repository layout directory escapes the canonical root',
      );
    }
    return canonical;
  }

  private async targetPath(
    directory: Directory,
    id: string,
    suffix = '',
  ): Promise<string> {
    assertValidId(id);
    const directoryPath = await this.layoutDirectory(directory);
    const path = join(directoryPath, id + suffix);
    try {
      const stat = await Deno.lstat(path);
      if (stat.isSymlink) {
        throw new Error('backup repository target is a symlink');
      }
      if (!stat.isFile) {
        throw new Error('backup repository target is not a regular file');
      }
      const canonical = await Deno.realPath(path);
      if (canonical === directoryPath || !isWithin(directoryPath, canonical)) {
        throw new Error(
          'backup repository target escapes its layout directory',
        );
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return path;
  }

  private async ensureLayout(): Promise<void> {
    await ensureDirectory(this.root, false, 'backup repository root');
    for (const directory of directories) {
      await ensureDirectory(
        join(this.root, directory),
        true,
        'backup repository layout directory',
      );
      await this.layoutDirectory(directory);
    }
  }

  private async writeOnce(
    directory: Directory,
    id: string,
    bytes: Uint8Array,
    suffix = '',
  ): Promise<string> {
    const path = await this.targetPath(directory, id, suffix);
    const staging = await this.layoutDirectory('staging');
    const stagedPath = join(staging, crypto.randomUUID() + '.tmp');
    const file = await Deno.open(stagedPath, {
      createNew: true,
      write: true,
      mode: 0o600,
    });
    let failure: unknown;
    try {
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
      await Deno.link(stagedPath, path);
      await syncDirectory(dirname(path));
    } catch (error) {
      failure = error;
    }
    let cleanupFailure: unknown;
    try {
      await Deno.remove(stagedPath);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) cleanupFailure = error;
    }
    if (failure !== undefined) throw failure;
    if (cleanupFailure !== undefined) throw cleanupFailure;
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
    return await this.runExclusive(async () => {
      await this.checkMount();
      await this.ensureLayout();
      const path = await this.writeOnce('objects', id, bytes);
      return {
        id,
        size: bytes.length,
        sha256: await readVerifiedBytes(path, bytes),
      };
    });
  }

  async getObject(id: string): Promise<Uint8Array> {
    await this.checkMount();
    return await Deno.readFile(await this.targetPath('objects', id));
  }

  async hasObject(id: string): Promise<boolean> {
    await this.checkMount();
    try {
      const path = await this.targetPath('objects', id);
      const stat = await Deno.stat(path);
      if (!stat.isFile) throw new Error('backup object is not a regular file');
      return true;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return false;
      throw error;
    }
  }

  async listObjects(): Promise<string[]> {
    await this.checkMount();
    return await listIds(await this.layoutDirectory('objects'));
  }

  async deleteObject(id: string): Promise<void> {
    await this.checkMount();
    const path = await this.targetPath('objects', id);
    await Deno.remove(path);
    try {
      await syncDirectory(dirname(path));
    } catch (error) {
      throw new BackupDeleteSyncError(error);
    }
  }

  async publishCommit(
    pointId: string,
    record: SignedCommitRecord,
  ): Promise<void> {
    await this.runExclusive(async () => {
      await this.checkMount();
      await this.ensureLayout();
      assertValidId(pointId);
      await this.writeJsonOnce('commits', pointId, record);
    });
  }

  async readCommit(pointId: string): Promise<SignedCommitRecord> {
    await this.checkMount();
    return await readJson(
      await this.targetPath('commits', pointId, '.json'),
    ) as SignedCommitRecord;
  }

  async listCommits(): Promise<string[]> {
    await this.checkMount();
    return await listIds(await this.layoutDirectory('commits'), '.json');
  }

  async publishRetirement(
    recordId: string,
    record: SignedRetentionRecord,
  ): Promise<void> {
    await this.checkMount();
    await this.ensureLayout();
    assertValidId(recordId);
    await this.writeJsonOnce('retirements', recordId, record);
  }

  async listRetirements(
    options?: { allowMissingDirectory?: boolean },
  ): Promise<{ id: string; record: SignedRetentionRecord }[]> {
    await this.checkMount();
    let directory: string;
    try {
      directory = await this.layoutDirectory('retirements');
    } catch (error) {
      // Older read-only copies may omit the entire directory. Confirm its
      // absence at the root; a missing listed record is always an error.
      if (
        options?.allowMissingDirectory && error instanceof Deno.errors.NotFound
      ) {
        const entries = await directoryEntries(this.root);
        if (!entries.some((entry) => entry.name === 'retirements')) return [];
      }
      throw error;
    }
    const records: { id: string; record: SignedRetentionRecord }[] = [];
    for (const id of await listIds(directory, '.json')) {
      const record = await readJson(
        await this.targetPath('retirements', id, '.json'),
      ) as SignedRetentionRecord;
      records.push({ id, record });
    }
    return records;
  }

  async acquireHold(hold: HoldRecord): Promise<void> {
    await this.runExclusive(async () => {
      await this.checkMount();
      await this.ensureLayout();
      validateHold(hold);
      await this.writeJsonOnce('holds', hold.holdId, hold);
    });
  }

  async releaseHold(holdId: string): Promise<void> {
    await this.checkMount();
    const path = await this.targetPath('holds', holdId, '.json');
    await Deno.remove(path);
    await syncDirectory(dirname(path));
  }

  async listHolds(): Promise<HoldRecord[]> {
    await this.checkMount();
    const holds: HoldRecord[] = [];
    const directory = await this.layoutDirectory('holds');
    for (const id of await listIds(directory, '.json')) {
      const hold = await readJson(
        await this.targetPath('holds', id, '.json'),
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
      await this.checkMount();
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
    let probePath: string | undefined;
    try {
      await this.checkMount();
      await this.ensureLayout();
      checks.mount_device = true;
      const bytes = crypto.getRandomValues(new Uint8Array(64));
      probePath = await this.targetPath('probes', probeId);
      await this.writeOnce('probes', probeId, bytes);
      checks.write = true;
      await readVerifiedBytes(probePath, bytes);
      checks.read_back = true;
      const probes = await this.layoutDirectory('probes');
      if (!(await listIds(probes)).includes(probeId)) {
        throw new Error('backup writer probe is missing from listing');
      }
      checks.listing = true;
      await Deno.remove(probePath);
      await syncDirectory(dirname(probePath));
      try {
        await Deno.stat(probePath);
        throw new Error('backup writer probe survived deletion');
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      checks.delete = true;
      return { mode: 'writer', ok: true, checks };
    } catch (error) {
      if (probePath !== undefined) {
        try {
          await this.checkMount();
          await Deno.remove(probePath);
          await syncDirectory(dirname(probePath));
        } catch {
          // Preserve the capability failure that required probe cleanup.
        }
      }
      return {
        mode: 'writer',
        ok: false,
        checks,
        detail: errorDetail(error),
      };
    }
  }
}

async function sweepUnreachableObjectsCoordinated(
  adapter: BackupDestinationAdapter,
  trustedWriters: TrustedWriters,
): Promise<SweepResult> {
  let objectIds: string[];
  try {
    objectIds = (await adapter.listObjects()).sort();
  } catch (error) {
    if (error instanceof BackupMountDeviceError) throw error;
    return skippedSweep([], [], error);
  }

  let reachability: Reachability;
  let fresh: Reachability;
  try {
    reachability = await readReachability(adapter, trustedWriters);
    // Reconcile immediately before deletion so a new commit or hold protects
    // its objects even when it raced the first mark pass.
    fresh = await readReachability(adapter, trustedWriters);
  } catch (error) {
    if (error instanceof BackupMountDeviceError) throw error;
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
      if (error instanceof BackupMountDeviceError) throw error;
      if (error instanceof BackupDeleteSyncError) {
        deletedObjectIds.push(objectId);
      }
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

export async function sweepUnreachableObjects(
  adapter: BackupDestinationAdapter,
  trustedWriters: TrustedWriters,
): Promise<SweepResult> {
  return await runExclusiveRepository(
    adapter,
    () => sweepUnreachableObjectsCoordinated(adapter, trustedWriters),
  );
}
