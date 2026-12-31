import { createHash } from 'node:crypto';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from '@std/path';
import {
  type BackupRole,
  decryptBackupBytes,
  decryptBackupStream,
  type RecoveryKit,
  verifyCommitRecord,
} from '#engine/backup/automated/kit.ts';
import {
  type BackupDestinationAdapter,
  canonicalPath,
  LocalBackupAdapter,
} from '#engine/backup/automated/repository.ts';
import { AutomatedBackupRuntime } from '#engine/backup/automated/runtime.ts';
import {
  isCanonicalManagedHttpsItem,
  isCanonicalManagedHttpsPrivateKeyItem,
  managedHttpsRestorePath,
} from '#engine/backup/automated/managed-https.ts';
import { BackupStateStore } from '#engine/backup/automated/state.ts';
import {
  LML2_DESCRIPTOR_PATH,
  replayLml2ArchivePoint,
  validateLml2ArchiveDescriptor,
} from '#engine/backup/automated/log-archive.ts';
import {
  drillBackupPoint,
  type EncryptedBackupManifest,
  type ManifestObjectRef,
  scrubBackupPoint,
} from '#engine/backup/automated/verify.ts';

export type RecoveryWriterEpoch = {
  writerKeyId: string;
  writerPublicKeyB64: string;
};

export type RecoveryReadOptions = {
  adapter: BackupDestinationAdapter;
  kit: RecoveryKit;
  pointId?: string;
  retiredEpochs?: readonly RecoveryWriterEpoch[];
  retiredWriterPublicKeys?: readonly string[];
  nativeLibraryPath?: string;
  now?: () => number;
};

export type BackupRecoveryPreview = {
  pointId: string;
  role: BackupRole;
  cutAt: string;
  lossWindowMs: number;
  itemCount: number;
  totalBytes: number;
  counts: { rooms: number; accounts: number; media: number };
  configCategories: string[];
  externalDependencies: string[];
  includesManagedHttpsKeys: boolean;
};

export type PracticeRestoreReport = BackupRecoveryPreview & {
  candidateDir: string;
  activated: false;
  restoredManagedHttpsKeys: boolean;
};

export type ReplacementRestoreReport = BackupRecoveryPreview & {
  format: 1;
  id: string;
  restoredAt: string;
  targetDir: string;
  previousTargetDir: string | null;
  reportPath: string;
  automatedBackupState: 'not_protected_after_restore' | null;
  restoredManagedHttpsKeys: boolean;
};

export type PracticeRestoreOptions = RecoveryReadOptions & {
  candidateDir: string;
  restoreManagedHttpsKeys?: boolean;
};

export type ReplacementRestoreOptions = RecoveryReadOptions & {
  targetDir: string;
  retentionDir?: string;
  stateDir?: string;
  replace: boolean;
  oldServerFenced: boolean;
  restoreManagedHttpsKeys?: boolean;
};

type VerifiedRecoveryPoint = {
  commitWriterPublicKeyB64: string;
  manifest: EncryptedBackupManifest;
  items: LogicalRecoveryItem[];
  preview: BackupRecoveryPreview;
};

type WriterCandidate = {
  writerKeyId?: string;
  writerPublicKeyB64: string;
};

type DirectoryIdentity = {
  dev: number;
  ino: number;
};

const managedHttpsDependency =
  'Managed HTTPS private keys are not restored; an operator decision is required.';
const replacementQueues = new Map<string, Promise<void>>();

function pathsOverlap(left: string, right: string): boolean {
  const a = canonicalPath(left);
  const b = canonicalPath(right);
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

async function assertRecoveryLockFile(
  lockPath: string,
  file: Deno.FsFile,
): Promise<void> {
  const [pathStat, fileStat] = await Promise.all([
    Deno.lstat(lockPath),
    file.stat(),
  ]);
  if (
    pathStat.isSymlink || !pathStat.isFile ||
    pathStat.dev === null || pathStat.ino === null ||
    pathStat.ino === undefined || fileStat.dev === null ||
    fileStat.ino === null || fileStat.ino === undefined ||
    pathStat.dev !== fileStat.dev || pathStat.ino !== fileStat.ino
  ) {
    throw new Error('recovery lock must be a regular non-symlink file');
  }
}

async function openRecoveryLock(lockPath: string): Promise<Deno.FsFile> {
  try {
    const stat = await Deno.lstat(lockPath);
    if (stat.isSymlink || !stat.isFile) {
      throw new Error('recovery lock must be a regular non-symlink file');
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const file = await Deno.open(lockPath, {
    create: true,
    read: true,
    write: true,
    mode: 0o600,
  });
  try {
    await assertRecoveryLockFile(lockPath, file);
    return file;
  } catch (error) {
    file.close();
    throw error;
  }
}

async function runExclusiveReplacement<T>(
  targetDir: string,
  adapter: BackupDestinationAdapter,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = replacementQueues.get(targetDir) ?? Promise.resolve();
  const turn = Promise.withResolvers<void>();
  const tail = previous.then(() => turn.promise);
  replacementQueues.set(targetDir, tail);
  await previous;
  let lockFile: Deno.FsFile | null = null;
  let locked = false;
  try {
    const lockPath = join(
      dirname(targetDir),
      '.' + basename(targetDir) + '.recovery.lock',
    );
    assertOutsideRepository(adapter, [targetDir, lockPath]);
    await Deno.mkdir(dirname(targetDir), { recursive: true, mode: 0o700 });
    lockFile = await openRecoveryLock(lockPath);
    await lockFile.lock(true);
    locked = true;
    await assertRecoveryLockFile(lockPath, lockFile);
    return await fn();
  } finally {
    try {
      if (lockFile !== null) {
        try {
          if (locked) await lockFile.unlock();
        } finally {
          lockFile.close();
        }
      }
    } finally {
      if (replacementQueues.get(targetDir) === tail) {
        replacementQueues.delete(targetDir);
      }
      turn.resolve();
    }
  }
}

function isWithin(parent: string, candidate: string): boolean {
  const path = relative(parent, candidate);
  return path === '' ||
    (!isAbsolute(path) && path !== '..' && !path.startsWith('../') &&
      !path.startsWith('..\\'));
}

function assertOutsideRepository(
  adapter: BackupDestinationAdapter,
  paths: readonly string[],
): void {
  if (!(adapter instanceof LocalBackupAdapter)) return;
  for (const path of paths) {
    if (pathsOverlap(adapter.root, path)) {
      throw new Error('recovery output must not overlap the backup repository');
    }
  }
}

function validateRecoveryPath(path: string): string[] {
  if (
    path.length === 0 || path.includes('\0') || path.includes('\\') ||
    isAbsolute(path) || /^[A-Za-z]:/.test(path)
  ) {
    throw new Error('backup item path is not a confined relative path');
  }
  const segments = path.split('/');
  if (
    segments.some((segment) =>
      segment.length === 0 || segment === '.' || segment === '..'
    )
  ) {
    throw new Error('backup item path contains a forbidden path segment');
  }
  return segments;
}

function assertManagedHttpsKeyExcluded(ref: ManifestObjectRef): void {
  if (isCanonicalManagedHttpsItem(ref.path, ref.scope)) return;
  const path = ref.path.toLowerCase();
  const scope = ref.scope.toLowerCase();
  const managed = /(^|[/_.-])managed-(https|tls)([/_.-]|$)/.test(path) ||
    /(^|[:/_.-])managed-(https|tls)([:/_.-]|$)/.test(scope);
  const privateKey = /(^|[/_.-])private[-_.]?key([/_.-]|$)/.test(path) ||
    /(^|\/)key-[^/]+$/.test(path) ||
    /(^|\/)acme-(production|staging)\.pk8$/.test(path) ||
    scope.includes('private-key');
  if (managed && privateKey) {
    throw new Error(
      'non-canonical managed HTTPS private keys are never eligible for restore',
    );
  }
  if (
    path.startsWith('managed-https/') ||
    scope.startsWith('managed-https:') ||
    path.startsWith('managed-tls/') ||
    scope.startsWith('managed-tls:')
  ) {
    throw new Error('managed HTTPS items must use a canonical path and scope');
  }
}

export type ChunkedRecoveryPath = {
  basePath: string;
  chunkIndex: number | null;
};

export function parseChunkedPath(path: string): ChunkedRecoveryPath {
  if (!path.includes('#chunk=')) return { basePath: path, chunkIndex: null };
  const match = /^(.*)#chunk=([^/]*)$/.exec(path);
  if (
    match === null || match[1].includes('#chunk=') ||
    !/^(0|[1-9][0-9]*)$/.test(match[2])
  ) {
    throw new Error('backup item has a malformed chunk suffix');
  }
  const chunkIndex = Number(match[2]);
  if (!Number.isSafeInteger(chunkIndex)) {
    throw new Error('backup item chunk index is too large');
  }
  return { basePath: match[1], chunkIndex };
}

type LogicalRecoveryItem = {
  baseRef: ManifestObjectRef;
  chunks: ManifestObjectRef[];
};

function validateManifestItems(
  manifest: EncryptedBackupManifest,
): LogicalRecoveryItem[] {
  const paths = new Set<string>();
  const groups = new Map<string, {
    baseRef: ManifestObjectRef;
    unchunked: boolean;
    chunks: { ref: ManifestObjectRef; index: number }[];
    indices: Set<number>;
  }>();
  for (const ref of manifest.objects) {
    if (paths.has(ref.path)) {
      throw new Error('backup manifest contains a duplicate item path');
    }
    paths.add(ref.path);
    const parsed = parseChunkedPath(ref.path);
    validateRecoveryPath(parsed.basePath);
    const baseRef = { ...ref, path: parsed.basePath };
    if (
      parsed.chunkIndex !== null &&
      /(^|\/)managed-(https|tls)(\/|$)/i.test(parsed.basePath)
    ) {
      throw new Error('managed HTTPS items must not be chunked');
    }
    assertManagedHttpsKeyExcluded(baseRef);
    const group = groups.get(parsed.basePath) ?? {
      baseRef,
      unchunked: false,
      chunks: [],
      indices: new Set<number>(),
    };
    groups.set(parsed.basePath, group);
    if (parsed.chunkIndex === null) {
      group.unchunked = true;
      continue;
    }
    if (group.indices.has(parsed.chunkIndex)) {
      throw new Error('backup manifest contains a duplicate chunk index');
    }
    group.indices.add(parsed.chunkIndex);
    group.chunks.push({ ref, index: parsed.chunkIndex });
  }
  return [...groups.values()].map((group) => {
    if (group.unchunked && group.chunks.length > 0) {
      throw new Error('backup manifest mixes chunked and unchunked items');
    }
    if (group.unchunked) {
      return { baseRef: group.baseRef, chunks: [group.baseRef] };
    }
    group.chunks.sort((left, right) => left.index - right.index);
    for (const [index, chunk] of group.chunks.entries()) {
      if (chunk.index !== index) {
        throw new Error('backup manifest chunk indices are not contiguous');
      }
    }
    return {
      baseRef: group.baseRef,
      chunks: group.chunks.map((chunk) => chunk.ref),
    };
  });
}

function identifierFromScope(scope: string, kind: string): string | null {
  const match = new RegExp('^' + kind + 's?[:/-](.+)$', 'i').exec(scope);
  return match?.[1] ?? null;
}

function summarizeManifest(
  items: readonly LogicalRecoveryItem[],
): Pick<
  BackupRecoveryPreview,
  | 'itemCount'
  | 'totalBytes'
  | 'counts'
  | 'configCategories'
  | 'externalDependencies'
  | 'includesManagedHttpsKeys'
> {
  const rooms = new Set<string>();
  const accounts = new Set<string>();
  const media = new Set<string>();
  const configCategories = new Set<string>();
  const externalDependencies = new Set<string>();
  let totalBytes = 0;
  let includesManagedHttpsKeys = false;

  for (const item of items) {
    const ref = item.baseRef;
    for (const chunk of item.chunks) totalBytes += chunk.plaintextBytes;
    const segments = ref.path.split('/');
    const [root, id] = segments;
    if (/^rooms?$/i.test(root) && id !== undefined) {
      rooms.add(id);
    } else {
      const scopeId = identifierFromScope(ref.scope, 'room');
      if (scopeId !== null) rooms.add(scopeId);
    }
    if (
      root === 'store' && id === 'tenants' && segments.length === 4 &&
      segments[3] === 'data.db'
    ) {
      accounts.add(identifierFromScope(ref.scope, 'tenant') ?? segments[2]);
    } else if (/^accounts?$/i.test(root) && id !== undefined) {
      accounts.add(id);
    } else {
      const scopeId = identifierFromScope(ref.scope, 'account');
      if (scopeId !== null) accounts.add(scopeId);
    }
    if (/^media$/i.test(root)) {
      media.add(id ?? ref.scope);
    } else {
      const scopeId = identifierFromScope(ref.scope, 'media');
      if (scopeId !== null) media.add(scopeId);
    }
    if (/^(config|configuration|deployment)$/i.test(root)) {
      if (id !== undefined) configCategories.add(id);
    }
    if (root === 'store' || root === 'store-lml2') {
      configCategories.add('store');
    }
    if (isCanonicalManagedHttpsItem(ref.path, ref.scope)) {
      if (isCanonicalManagedHttpsPrivateKeyItem(ref.path, ref.scope)) {
        includesManagedHttpsKeys = true;
      }
      configCategories.add('managed-https');
    }
    if (/^external(-dependencies?)?$/i.test(root)) {
      externalDependencies.add(segments.slice(1).join('/') || ref.scope);
    }
    if (/^external:/i.test(ref.scope)) {
      externalDependencies.add(ref.scope.slice('external:'.length));
    }
    if (/(^|\/)managed-(https|tls)(\/|$)/i.test(ref.path)) {
      externalDependencies.add(managedHttpsDependency);
    }
  }

  return {
    itemCount: items.length,
    totalBytes,
    counts: {
      rooms: rooms.size,
      accounts: accounts.size,
      media: media.size,
    },
    configCategories: [...configCategories].sort(),
    externalDependencies: [...externalDependencies].sort(),
    includesManagedHttpsKeys,
  };
}

async function readLml2Summary(
  options: RecoveryReadOptions,
  manifest: EncryptedBackupManifest,
): Promise<{ rooms: number; accounts: number } | null> {
  const ref = manifest.objects.find((object) =>
    object.path === LML2_DESCRIPTOR_PATH
  );
  if (!ref) return null;
  const ciphertext = await options.adapter.getObject(ref.objectId);
  if (
    ciphertext.length !== ref.ciphertextBytes ||
    createHash('sha256').update(ciphertext).digest('hex') !==
      ref.ciphertextSha256
  ) {
    throw new Error('LML2 descriptor ciphertext verification failed');
  }
  const plaintext = await decryptBackupBytes(ciphertext, options.kit.identity);
  if (
    plaintext.length !== ref.plaintextBytes ||
    createHash('sha256').update(plaintext).digest('hex') !== ref.plaintextSha256
  ) {
    throw new Error('LML2 descriptor plaintext verification failed');
  }
  const descriptor = validateLml2ArchiveDescriptor(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)),
  );
  return {
    rooms:
      descriptor.files.filter((file) => file.path.startsWith('rooms/')).length,
    accounts:
      descriptor.files.filter((file) => file.path.startsWith('tenants/'))
        .length,
  };
}

function writerCandidates(options: RecoveryReadOptions): WriterCandidate[] {
  const candidates: WriterCandidate[] = [{
    writerKeyId: options.kit.writerKeyId,
    writerPublicKeyB64: options.kit.writerPublicKeyB64,
  }];
  for (const retired of options.retiredEpochs ?? []) {
    candidates.push({
      writerKeyId: retired.writerKeyId,
      writerPublicKeyB64: retired.writerPublicKeyB64,
    });
  }
  for (const writerPublicKeyB64 of options.retiredWriterPublicKeys ?? []) {
    candidates.push({ writerPublicKeyB64 });
  }
  return candidates;
}

async function verifiedCommitWriter(
  record: Parameters<typeof verifyCommitRecord>[0],
  candidates: readonly WriterCandidate[],
): Promise<string> {
  for (const candidate of candidates) {
    if (
      candidate.writerKeyId !== undefined &&
      candidate.writerKeyId !== record.payload?.writerKeyId
    ) {
      continue;
    }
    if (await verifyCommitRecord(record, candidate.writerPublicKeyB64)) {
      return candidate.writerPublicKeyB64;
    }
  }
  throw new Error('commit signature verification failed for this recovery kit');
}

function newestPoint(
  left: { pointId: string; cutAt: string; sequence: number },
  right: { pointId: string; cutAt: string; sequence: number },
): number {
  const cutDifference = Date.parse(left.cutAt) - Date.parse(right.cutAt);
  if (cutDifference !== 0) return cutDifference;
  if (left.sequence !== right.sequence) return left.sequence - right.sequence;
  return left.pointId.localeCompare(right.pointId);
}

async function readVerifiedRecoveryPoint(
  options: RecoveryReadOptions,
): Promise<VerifiedRecoveryPoint> {
  const capability = await options.adapter.testReadOnly();
  if (!capability.ok) {
    throw new Error(
      'backup destination is not readable' +
        (capability.detail === undefined ? '' : ': ' + capability.detail),
    );
  }
  const pointIds = await options.adapter.listCommits();
  if (pointIds.length === 0 || new Set(pointIds).size !== pointIds.length) {
    throw new Error('backup destination has no unambiguous recovery points');
  }
  const candidates = writerCandidates(options);
  const commits = [];
  for (const pointId of pointIds) {
    const record = await options.adapter.readCommit(pointId);
    const writerPublicKeyB64 = await verifiedCommitWriter(record, candidates);
    const cutAt = record.payload?.cutAt;
    const sequence = record.payload?.sequence;
    if (
      typeof cutAt !== 'string' || !Number.isFinite(Date.parse(cutAt)) ||
      !Number.isSafeInteger(sequence)
    ) {
      throw new Error('backup commit has an invalid recovery cut');
    }
    commits.push({
      pointId,
      record,
      writerPublicKeyB64,
      cutAt,
      sequence: sequence as number,
    });
  }
  commits.sort(newestPoint);
  const selected = options.pointId === undefined
    ? commits.at(-1)!
    : commits.find((commit) => commit.pointId === options.pointId);
  if (selected === undefined) throw new Error('unknown backup recovery point');
  const payload = selected.record.payload;
  if (payload.recipient !== options.kit.recipient) {
    throw new Error('recovery kit recipient does not match the selected point');
  }
  if (payload.role !== options.kit.role) {
    throw new Error('recovery kit role does not match the selected point');
  }

  const scrub = await scrubBackupPoint(
    options.adapter,
    selected.pointId,
    selected.writerPublicKeyB64,
  );
  if (!scrub.ok) {
    throw new Error(
      'backup point failed storage verification: ' +
        scrub.failures.map((failure) => failure.reason).join('; '),
    );
  }
  const drill = await drillBackupPoint(options.adapter, selected.pointId, {
    ...options.kit,
    writerKeyId: payload.writerKeyId,
    writerPublicKeyB64: selected.writerPublicKeyB64,
  });
  if (!drill.ok || drill.manifest === undefined) {
    throw new Error(
      'backup point failed plaintext verification: ' +
        drill.failures.map((failure) => failure.reason).join('; '),
    );
  }
  const items = validateManifestItems(drill.manifest);
  const summary = summarizeManifest(items);
  const lml2 = await readLml2Summary(options, drill.manifest);
  if (lml2) summary.counts = { ...summary.counts, ...lml2 };
  const now = (options.now ?? Date.now)();
  if (!Number.isFinite(now)) throw new Error('recovery clock is invalid');
  return {
    commitWriterPublicKeyB64: selected.writerPublicKeyB64,
    manifest: drill.manifest,
    items,
    preview: {
      pointId: selected.pointId,
      role: drill.manifest.role,
      cutAt: drill.manifest.cutAt,
      lossWindowMs: Math.max(0, now - Date.parse(drill.manifest.cutAt)),
      ...summary,
    },
  };
}

export async function inspectBackupDestination(
  options: RecoveryReadOptions,
): Promise<BackupRecoveryPreview> {
  return (await readVerifiedRecoveryPoint(options)).preview;
}

async function preparePrivateCandidate(candidateDir: string): Promise<string> {
  const path = resolve(candidateDir);
  if (path === dirname(path)) {
    throw new Error('recovery candidate must not be a filesystem root');
  }
  await Deno.mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await Deno.lstat(path);
  if (stat.isSymlink || !stat.isDirectory) {
    throw new Error('recovery candidate must be a real directory');
  }
  for await (const _entry of Deno.readDir(path)) {
    throw new Error('recovery candidate directory must be empty');
  }
  await Deno.chmod(path, 0o700);
  return await Deno.realPath(path);
}

async function prepareItemFile(
  candidateRoot: string,
  itemPath: string,
): Promise<{ path: string; file: Deno.FsFile }> {
  const segments = validateRecoveryPath(itemPath);
  let parent = candidateRoot;
  for (const segment of segments.slice(0, -1)) {
    parent = join(parent, segment);
    try {
      const stat = await Deno.lstat(parent);
      if (stat.isSymlink || !stat.isDirectory) {
        throw new Error('backup item parent is not a real directory');
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      await Deno.mkdir(parent, { mode: 0o700 });
    }
    const canonical = await Deno.realPath(parent);
    if (!isWithin(candidateRoot, canonical)) {
      throw new Error('backup item parent escapes the candidate root');
    }
    parent = canonical;
  }
  const path = join(parent, segments.at(-1)!);
  if (!isWithin(candidateRoot, resolve(path))) {
    throw new Error('backup item escapes the candidate root');
  }
  try {
    const existing = await Deno.lstat(path);
    if (existing.isSymlink || !existing.isFile) {
      throw new Error('backup item target is not a regular file');
    }
    throw new Error('backup item target already exists');
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const file = await Deno.open(path, {
    createNew: true,
    write: true,
    mode: 0o600,
  });
  return { path, file };
}

function oneChunkStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

async function writeAll(file: Deno.FsFile, bytes: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const written = await file.write(bytes.subarray(offset));
    if (written <= 0) throw new Error('short recovery item write');
    offset += written;
  }
}

async function restoreItem(
  adapter: BackupDestinationAdapter,
  kit: RecoveryKit,
  item: LogicalRecoveryItem,
  candidateRoot: string,
  storePrefixed: boolean,
): Promise<number> {
  const mappedManagedHttps = managedHttpsRestorePath(
    item.baseRef.path,
    item.baseRef.scope,
    storePrefixed,
  );
  const managedHttps = mappedManagedHttps !== null;
  const { path, file } = await prepareItemFile(
    candidateRoot,
    mappedManagedHttps ?? item.baseRef.path,
  );
  if (managedHttps) await Deno.chmod(dirname(path), 0o700);
  let restoredBytes = 0;
  let failure: unknown;
  try {
    for (const ref of item.chunks) {
      const ciphertext = await adapter.getObject(ref.objectId);
      if (ciphertext.length !== ref.ciphertextBytes) {
        throw new Error('ciphertext byte length mismatch');
      }
      const ciphertextSha256 = createHash('sha256').update(ciphertext).digest(
        'hex',
      );
      if (ciphertextSha256 !== ref.ciphertextSha256) {
        throw new Error('ciphertext SHA-256 mismatch');
      }

      const plaintext = await decryptBackupStream(
        oneChunkStream(ciphertext),
        kit.identity,
      );
      const reader = plaintext.getReader();
      const hash = createHash('sha256');
      let plaintextBytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value === undefined) continue;
          hash.update(value);
          plaintextBytes += value.length;
          await writeAll(file, value);
        }
      } finally {
        reader.releaseLock();
      }
      if (plaintextBytes !== ref.plaintextBytes) {
        throw new Error('plaintext byte length mismatch');
      }
      if (hash.digest('hex') !== ref.plaintextSha256) {
        throw new Error('plaintext SHA-256 mismatch');
      }
      restoredBytes += plaintextBytes;
    }
    await file.sync();
  } catch (error) {
    failure = error;
  } finally {
    file.close();
  }
  if (failure !== undefined) throw failure;

  const stat = await Deno.lstat(path);
  const canonical = await Deno.realPath(path);
  if (
    stat.isSymlink || !stat.isFile || !isWithin(candidateRoot, canonical)
  ) {
    throw new Error('restored backup item is not a confined regular file');
  }
  if (managedHttps) await Deno.chmod(path, 0o600);
  return restoredBytes;
}

async function removeOwned(path: string): Promise<void> {
  try {
    await Deno.remove(path, { recursive: true });
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

function assertManagedHttpsRestoreOptIn(
  options: { restoreManagedHttpsKeys?: boolean },
  verified: VerifiedRecoveryPoint,
): boolean {
  const containsPrivateKeys = verified.manifest.objects.some((ref) =>
    isCanonicalManagedHttpsPrivateKeyItem(ref.path, ref.scope)
  );
  if (containsPrivateKeys && options.restoreManagedHttpsKeys !== true) {
    throw new Error(
      'managed HTTPS private keys require explicit opt-in: set restoreManagedHttpsKeys: true or pass --restore-managed-https-keys',
    );
  }
  return containsPrivateKeys && options.restoreManagedHttpsKeys === true;
}

async function stageRecoveryItems(
  options: RecoveryReadOptions & {
    candidateDir: string;
    restoreManagedHttpsKeys?: boolean;
  },
  verified: VerifiedRecoveryPoint,
): Promise<{
  candidateDir: string;
  totalBytes: number;
  restoredManagedHttpsKeys: boolean;
}> {
  const restoredManagedHttpsKeys = assertManagedHttpsRestoreOptIn(
    options,
    verified,
  );
  assertOutsideRepository(options.adapter, [options.candidateDir]);
  const candidateDir = await preparePrivateCandidate(options.candidateDir);
  try {
    let totalBytes = 0;
    const hasStorePrefix = verified.manifest.objects.some((ref) =>
      ref.path.startsWith('store/') || ref.path.startsWith('store-lml2/')
    );
    for (const item of verified.items) {
      totalBytes += await restoreItem(
        options.adapter,
        options.kit,
        item,
        candidateDir,
        hasStorePrefix,
      );
    }
    if (totalBytes !== verified.preview.totalBytes) {
      throw new Error('restored plaintext inventory is incomplete');
    }
    if (await pathExists(join(candidateDir, LML2_DESCRIPTOR_PATH))) {
      await replayLml2ArchivePoint({
        candidateDir,
        libraryPath: options.nativeLibraryPath,
      });
    }
    return { candidateDir, totalBytes, restoredManagedHttpsKeys };
  } catch (error) {
    await removeOwned(candidateDir);
    throw error;
  }
}

export async function runPracticeRestore(
  options: PracticeRestoreOptions,
): Promise<PracticeRestoreReport> {
  const verified = await readVerifiedRecoveryPoint(options);
  const staged = await stageRecoveryItems(options, verified);
  return {
    ...verified.preview,
    candidateDir: staged.candidateDir,
    activated: false,
    restoredManagedHttpsKeys: staged.restoredManagedHttpsKeys,
  };
}

async function directoryIdentity(
  path: string,
): Promise<DirectoryIdentity | null> {
  try {
    const stat = await Deno.lstat(path);
    if (stat.isSymlink || !stat.isDirectory) {
      throw new Error('replacement target must be a real directory');
    }
    if (stat.dev === null || stat.ino === null || stat.ino === undefined) {
      throw new Error('replacement target identity is unavailable');
    }
    return { dev: stat.dev, ino: stat.ino };
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

function sameIdentity(
  left: DirectoryIdentity | null,
  right: DirectoryIdentity | null,
): boolean {
  return left === null || right === null
    ? left === right
    : left.dev === right.dev && left.ino === right.ino;
}

async function syncPath(path: string): Promise<void> {
  const file = await Deno.open(path, { read: true });
  try {
    await file.sync();
  } finally {
    file.close();
  }
}

async function syncTree(path: string): Promise<void> {
  const stat = await Deno.lstat(path);
  if (stat.isSymlink || (!stat.isDirectory && !stat.isFile)) {
    throw new Error('recovery candidate contains a non-regular entry');
  }
  if (stat.isDirectory) {
    for await (const entry of Deno.readDir(path)) {
      await syncTree(join(path, entry.name));
    }
  }
  await syncPath(path);
}

async function writePrivateJson(path: string, value: unknown): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const bytes = new TextEncoder().encode(JSON.stringify(value, null, 2) + '\n');
  const file = await Deno.open(path, {
    createNew: true,
    write: true,
    mode: 0o600,
  });
  try {
    await writeAll(file, bytes);
    await file.sync();
  } finally {
    file.close();
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

function timestampPath(value: string): string {
  return value.replace(/[:.]/g, '-');
}

async function rollbackPromotion(
  targetDir: string,
  stagingDir: string,
  previousTargetDir: string | null,
  promotedIdentity: DirectoryIdentity,
): Promise<void> {
  const currentIdentity = await directoryIdentity(targetDir);
  if (currentIdentity !== null) {
    if (!sameIdentity(promotedIdentity, currentIdentity)) {
      throw new Error('replacement target changed before recovery rollback');
    }
    await Deno.rename(targetDir, stagingDir);
  }
  if (previousTargetDir !== null && await pathExists(previousTargetDir)) {
    await Deno.rename(previousTargetDir, targetDir);
    await syncPath(dirname(targetDir));
  }
}

async function markStateAfterRestore(stateDir: string): Promise<void> {
  const store = await BackupStateStore.open(stateDir);
  if (store.state.anchor === null) {
    throw new Error('automated backup state has no recovery anchor to mark');
  }
  const runtime = await AutomatedBackupRuntime.open({
    store,
    capture: () =>
      Promise.reject(
        new Error('backup capture is unavailable during recovery'),
      ),
  });
  await runtime.markNotProtectedAfterRestore();
  if (store.state.anchor?.status !== 'not_protected_after_restore') {
    throw new Error('automated backup post-restore marker was not persisted');
  }
}

export async function runReplacementRestore(
  options: ReplacementRestoreOptions,
): Promise<ReplacementRestoreReport> {
  const targetDir = canonicalPath(options.targetDir);
  if (targetDir === dirname(targetDir)) {
    throw new Error('replacement target must not be a filesystem root');
  }
  return await runExclusiveReplacement(
    targetDir,
    options.adapter,
    () => runReplacementRestoreExclusive(options),
  );
}

async function runReplacementRestoreExclusive(
  options: ReplacementRestoreOptions,
): Promise<ReplacementRestoreReport> {
  if (options.replace !== true || options.oldServerFenced !== true) {
    throw new Error(
      'replacement restore requires explicit replace and old-server fencing confirmation',
    );
  }
  const verified = await readVerifiedRecoveryPoint(options);
  const targetDir = resolve(options.targetDir);
  if (targetDir === dirname(targetDir)) {
    throw new Error('replacement target must not be a filesystem root');
  }
  const now = (options.now ?? Date.now)();
  if (!Number.isFinite(now)) throw new Error('recovery clock is invalid');
  const id = crypto.randomUUID();
  const stagingDir = join(
    dirname(targetDir),
    '.' + basename(targetDir) + '.recovery-' + id + '.new',
  );
  const retentionParent = resolve(options.retentionDir ?? dirname(targetDir));
  const previousTargetDir = join(
    retentionParent,
    '.' + basename(targetDir) + '.before-' +
      timestampPath(new Date(now).toISOString()) + '-' + id,
  );
  if (
    pathsOverlap(targetDir, stagingDir) ||
    pathsOverlap(targetDir, previousTargetDir) ||
    pathsOverlap(stagingDir, previousTargetDir)
  ) {
    throw new Error('replacement target, staging and retention paths overlap');
  }
  assertOutsideRepository(options.adapter, [
    targetDir,
    stagingDir,
    previousTargetDir,
  ]);

  await Deno.mkdir(dirname(targetDir), { recursive: true, mode: 0o700 });
  await Deno.mkdir(retentionParent, { recursive: true, mode: 0o700 });
  const retentionStat = await Deno.lstat(retentionParent);
  if (retentionStat.isSymlink || !retentionStat.isDirectory) {
    throw new Error('recovery retention parent must be a real directory');
  }
  const originalIdentity = await directoryIdentity(targetDir);
  if (await pathExists(previousTargetDir)) {
    throw new Error('recovery retention directory already exists');
  }

  const staged = await stageRecoveryItems(
    { ...options, candidateDir: stagingDir },
    verified,
  );
  let completed = false;
  let promoted = false;
  let previousMoved = false;
  const finalReportPath = join(
    targetDir,
    'recovery-reports',
    id + '.json',
  );
  const report: ReplacementRestoreReport = {
    format: 1,
    id,
    ...verified.preview,
    restoredAt: new Date(now).toISOString(),
    targetDir,
    previousTargetDir: originalIdentity === null ? null : previousTargetDir,
    reportPath: finalReportPath,
    automatedBackupState: options.stateDir === undefined
      ? null
      : 'not_protected_after_restore',
    restoredManagedHttpsKeys: staged.restoredManagedHttpsKeys,
  };
  try {
    await writePrivateJson(
      join(stagingDir, 'recovery-reports', id + '.json'),
      report,
    );
    await syncTree(stagingDir);
    if (!sameIdentity(originalIdentity, await directoryIdentity(targetDir))) {
      throw new Error('replacement target changed during recovery staging');
    }
    const promotedIdentity = await directoryIdentity(stagingDir);
    if (promotedIdentity === null) {
      throw new Error('recovery staging directory is unavailable');
    }

    try {
      if (originalIdentity !== null) {
        await Deno.rename(targetDir, previousTargetDir);
        previousMoved = true;
        await syncPath(dirname(previousTargetDir));
      }
      await Deno.rename(stagingDir, targetDir);
      promoted = true;
      await syncPath(dirname(targetDir));
    } catch (error) {
      try {
        await rollbackPromotion(
          targetDir,
          stagingDir,
          previousMoved ? previousTargetDir : null,
          promotedIdentity,
        );
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          'replacement restore and rollback both failed',
        );
      }
      throw error;
    }

    if (options.stateDir !== undefined) {
      try {
        await markStateAfterRestore(options.stateDir);
      } catch (error) {
        try {
          await rollbackPromotion(
            targetDir,
            stagingDir,
            previousMoved ? previousTargetDir : null,
            promotedIdentity,
          );
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            'post-restore state marking and rollback both failed',
          );
        }
        throw error;
      }
    }
    completed = true;
    return report;
  } finally {
    if (!completed || promoted) await removeOwned(stagingDir);
  }
}
