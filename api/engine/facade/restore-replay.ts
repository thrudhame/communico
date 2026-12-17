import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { canonicalJson } from '#engine/canonical.ts';
import { join } from '@std/path';
import { MatrixError } from '#engine/matrix-error.ts';
import { safeException } from '#engine/request-diagnostics.ts';
import {
  readArchivedIngress,
  readArchivedMembership,
} from '#engine/server/restore-work.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { roomSchema } from '#engine/room/schema.ts';
import { readArchivedRoomInput } from '#engine/room/restore-work.ts';
import type { Database } from '#engine/store/db.ts';
import { removeOwned } from '#engine/store/files.ts';
import type { SnapshotFile, StoreConfig } from '#engine/store/index.ts';
import {
  type CapturedFile,
  type CapturedQuery,
  inspectSnapshot,
  openCapturedSession,
} from '#engine/store/inspect.ts';
import { keyFor } from '#engine/store/layout.ts';
import { canonicalRoot } from '#engine/store/ownership.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import {
  readArchivedToDevice,
  toDeviceEntryId,
} from '#engine/tenant/restore-work.ts';
import {
  keyConsumptionEntryId,
  readArchivedKeyConsumption,
} from '#engine/tenant/key-consumption-replay.ts';
import {
  archivedDeviceEntryId,
  readArchivedDevice,
} from '#engine/tenant/device-replay.ts';
import {
  credentialEntryId,
  type CredentialInput,
  readArchivedCredential,
} from '#engine/tenant/credential-replay.ts';
import {
  archiveBlobName,
  copyVerifiedArchiveDb,
  restoreArchiveRoot,
} from '#engine/store/restore-archive.ts';
import { transactionRooms } from '#engine/federation/transactions.ts';
import { verifyIngressRequest } from './mailbox.ts';
import { appendRecord, type PageLimits } from './journal.ts';
import {
  bad,
  digest,
  type FacadeMediaExports,
  type MediaCopyRoute,
  sha256,
  sizeOf,
} from './media-copy.ts';
import {
  mediaEntryId,
  mediaOutcome,
  readArchivedMedia,
  type RetainedMedia,
  retainedMediaMark,
} from './media-replay.ts';
import { domainAccount, domainStream, serverDomainKind } from './domain.ts';
import { readArchivedRegisterOperation } from './registers.ts';
import {
  archivedFacadeBinding,
  type Grant,
  type SelectedBinding,
} from './pairing.ts';
import {
  type Capability,
  integer,
  LinkError,
  object,
  RETAINED_CREDENTIAL_CAPABILITY,
  RETAINED_DEVICE_CAPABILITY,
  RETAINED_DOMAIN_CAPABILITY,
  RETAINED_EGRESS_CAPABILITY,
  RETAINED_INGRESS_CAPABILITY,
  RETAINED_MEMBERSHIP_CAPABILITY,
  RETAINED_ROOM_CAPABILITY,
  RETAINED_TO_DEVICE_CAPABILITY,
  text,
} from './protocol.ts';
import {
  findLocalRoomPdu,
  loadArchiveFile,
  localRestoreSealed,
  type LogIdentity,
  nextReplayBatch,
  recordRestoreResult,
  type ReplayResult,
  RESTORE_OPERATION_PREFIX,
  restoredReplayEntries,
  restoreLogIdentity,
  type StoredReplayEntry,
} from './restore-log.ts';

type ReplayApp = {
  store: StoreConfig;
  directory: string;
  requireScope(scope: string, allowAbsent: boolean): Promise<void>;
  watchReadiness?(publish: () => Promise<void>): () => void;
  changed(): void;
  blocked(entry: StoredReplayEntry, error: unknown): void;
};

type RetainedPlacement = (commit: () => Promise<boolean>) => Promise<boolean>;

/** Hello changes selection in the same order as retained commits, without
 * waiting for archive reads or scope checks. */
export class RetainedSelection {
  private binding: SelectedBinding | null = null;
  private tail = Promise.resolve();

  private enqueue<T>(job: () => T | Promise<T>): Promise<T> {
    const result = this.tail.then(job);
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  select(binding: SelectedBinding | null): Promise<void> {
    return this.enqueue(() => {
      this.binding = binding;
    });
  }

  current(): SelectedBinding | null {
    return this.binding;
  }

  placement(binding: SelectedBinding): RetainedPlacement {
    return (commit) =>
      this.enqueue(() =>
        this.binding?.fingerprint === binding.fingerprint ? commit() : false
      );
  }

  async confirmMedia(
    binding: SelectedBinding,
    log: Database,
    entry: Pick<StoredReplayEntry, 'id' | 'digest'>,
    result: ReplayResult,
    reserve?: () => Promise<void>,
  ): Promise<void> {
    const admitted = await this.placement(binding)(
      async function commitMedia() {
        // The tenant reservation is an exact, idempotent first commit. Keep
        // selection until the separately durable server result commits too.
        await reserve?.();
        await log.tx(function recordMediaConfirmation(conn) {
          return recordRestoreResult(conn, entry, result);
        });
        return true;
      },
    );
    if (!admitted) {
      throw new LinkError(
        'LINK_UNAVAILABLE',
        'retained media binding changed',
        503,
      );
    }
  }
}

const serverFile: SnapshotFile = {
  kind: 'server',
  id: null,
  path: 'server/data.db',
};

/** Placement already verified the immutable sealed entry for this source. */
export async function isRetainedPlaced(
  db: CapturedQuery,
  binding: Pick<SelectedBinding, 'node' | 'nodeIncarnation'>,
  operationId: string,
): Promise<boolean> {
  const rows = await db.query(
    "SELECT 1 FROM facade_records WHERE peer='home' AND direction='out' AND source=? AND incarnation=? AND operation_id=?",
    [binding.node, binding.nodeIncarnation, operationId],
  );
  return rows.length > 0;
}

/** Scope hints can defer I/O. Publication still verifies the archived input. */
export function deviceAuthScope(resource: string, server: string) {
  try {
    const key: unknown = JSON.parse(resource);
    if (Array.isArray(key) && key[0] === server && typeof key[1] === 'string') {
      return 'auth:@' + key[1] + ':' + server;
    }
  } catch {
    // Without a hint, let the exact archived input determine the scope.
  }
}

export function toDeviceAuthScope(
  entry: Pick<StoredReplayEntry, 'resource' | 'locator'>,
  server: string,
) {
  const [table, id] = entry.locator.key;
  if (table === 'to_device_operations') {
    return deviceAuthScope(entry.resource, server);
  }
  if (table === 'to_device_transactions') {
    try {
      const key: unknown = JSON.parse(id);
      if (Array.isArray(key) && typeof key[0] === 'string') {
        return 'auth:@' + key[0] + ':' + server;
      }
    } catch {
      // A malformed hint does not replace locator verification.
    }
  }
}

export function domainScopeHint(resource: string, server: string) {
  if (resource.startsWith('domain:@') && resource.endsWith(':' + server)) {
    return resource;
  }
}

async function requireDomainScope(app: ReplayApp, scope: string) {
  try {
    await app.requireScope(scope, false);
    return true;
  } catch (error) {
    // An independent domain bootstrap may not have a stream at all yet.
    if (error instanceof MatrixError && error.status === 404) return false;
    throw error;
  }
}

function checkSourceLineage(
  original: SourceBinding,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
) {
  const { context } = original.grant.body.transcript.body;
  if (
    (entry.locator.archive === identity.archiveDigest &&
      original.fingerprint !== identity.oldBinding) ||
    context.id === binding.id || context.node !== binding.node
  ) throw new Error('retained archive lineage differs');
}

async function readSourceBinding(
  db: CapturedQuery,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
) {
  const original = await archivedFacadeBinding(db, binding.server);
  checkSourceLineage(original, identity, entry, binding);
  return original;
}

const replaySchemas = {
  server: serverSchema,
  tenant: tenantSchema,
  room: roomSchema,
};
type SourceBinding = Awaited<ReturnType<typeof archivedFacadeBinding>>;
type BlobStat = Pick<Deno.FileInfo, 'dev' | 'ino' | 'size' | 'mtime'>;

export function archiveBlobStatKey(stat: BlobStat): string {
  return JSON.stringify([
    stat.dev,
    stat.ino,
    stat.size,
    stat.mtime?.getTime() ?? null,
  ]);
}

type ArchiveDb = {
  path: string;
  size: number;
  digest: string;
  statKey: string;
};

type ReplayArchive = {
  workspace: string;
  session: Awaited<ReturnType<typeof openCapturedSession>>;
  files: Map<string, ArchiveDb & { file: CapturedFile }>;
  bindings: Map<string, SourceBinding>;
};

export const MAX_MOUNTED_ROOMS = 16;

async function archiveDb(
  db: CapturedQuery,
  directory: string,
  entry: StoredReplayEntry,
  path: string,
): Promise<ArchiveDb> {
  if (!entry.locator.files.includes(path)) {
    throw new Error('restore archive payload is not referenced');
  }
  const [file] = await db.query(
    'SELECT size,digest FROM facade_restore_archive_files WHERE archive=? AND path=?',
    [entry.locator.archive, path],
  );
  if (!file) throw new Error('restore archive payload is missing');
  const digest = archiveBlobName(String(file.digest));
  const stat = await Deno.lstat(join(directory, digest));
  if (!stat.isFile) throw new Error('backup source must be a regular file');
  return {
    path,
    size: Number(file.size),
    digest,
    statKey: archiveBlobStatKey(stat),
  };
}

/** Coordinate scans and media requests so no reader can race session eviction. */
class ReplayArchiveCache {
  private readonly archives = new Map<string, ReplayArchive>();
  private readonly directory: string;
  private tail = Promise.resolve();
  private closing?: Promise<void>;

  constructor(
    private readonly app: ReplayApp,
    private readonly maxMountedRooms: number,
  ) {
    this.directory = restoreArchiveRoot(app.directory);
  }

  get closed(): boolean {
    return this.closing !== undefined;
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const result = this.tail.then(job);
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  private async open(archive: string): Promise<ReplayArchive> {
    const workspace = await Deno.makeTempDir({
      dir: this.app.directory,
      prefix: '.replay-',
    });
    try {
      const session = await openCapturedSession(
        this.app.store,
        workspace,
        replaySchemas,
      );
      const opened: ReplayArchive = {
        workspace,
        session,
        files: new Map(),
        bindings: new Map(),
      };
      this.archives.set(archive, opened);
      return opened;
    } catch (error) {
      await removeOwned(workspace);
      throw error;
    }
  }

  private async evict(digest: string): Promise<void> {
    const archive = this.archives.get(digest);
    if (!archive) return;
    this.archives.delete(digest);
    try {
      await archive.session.close();
    } finally {
      await removeOwned(archive.workspace);
    }
  }

  private async unmountRoom(archive: ReplayArchive, path: string) {
    const mounted = archive.files.get(path)!;
    archive.files.delete(path);
    await archive.session.unmount(mounted.file.path);
  }

  private async makeRoomMountSpace(archive: ReplayArchive) {
    // Map order is least to most recently used for room files.
    const rooms = [...archive.files.values()].filter(({ file }) =>
      file.kind === 'rooms'
    );
    if (rooms.length >= this.maxMountedRooms) {
      await this.unmountRoom(archive, rooms[0].path);
    }
  }

  prune(activePaths: ReadonlySet<string>): Promise<void> {
    return this.enqueue(async () => {
      for (const archive of this.archives.values()) {
        for (const [path, { file }] of archive.files) {
          if (file.kind === 'rooms' && !activePaths.has(path)) {
            await this.unmountRoom(archive, path);
          }
        }
      }
    });
  }

  private async acquire(
    db: CapturedQuery,
    entry: StoredReplayEntry,
    files: readonly SnapshotFile[],
  ) {
    const digest = entry.locator.archive;
    try {
      const directory = await canonicalRoot(this.directory);
      const inputs = [];
      for (const file of files) {
        inputs.push(
          await archiveDb(db, directory, entry, 'store/' + file.path),
        );
      }
      let archive = this.archives.get(digest);
      // Decide eviction for the whole read before giving it either file.
      if (
        inputs.some(function hasChanged(input) {
          const saved = archive?.files.get(input.path);
          return saved && (saved.size !== input.size ||
            saved.digest !== input.digest || saved.statKey !== input.statKey);
        })
      ) {
        await this.evict(digest);
        archive = undefined;
      }
      archive ??= await this.open(digest);
      const mounted = [];
      for (const [index, input] of inputs.entries()) {
        const source = files[index];
        let saved = archive.files.get(input.path);
        if (saved) {
          if (source.kind === 'rooms') {
            // Reinsert the hit so it is most recently used.
            archive.files.delete(input.path);
            archive.files.set(input.path, saved);
          }
        } else {
          if (source.kind === 'rooms') await this.makeRoomMountSpace(archive);
          const target = join(archive.workspace, input.path);
          await loadArchiveFile(
            db,
            directory,
            entry,
            input.path,
            async function copyArchiveDb(fd) {
              await copyVerifiedArchiveDb(fd, target);
              if (
                archiveBlobStatKey(await fd.stat()) !== input.statKey ||
                archiveBlobStatKey(
                    await Deno.lstat(join(directory, input.digest)),
                  ) !== input.statKey
              ) {
                throw new Error(
                  'restore archive payload changed while copying',
                );
              }
            },
          );
          const file = await archive.session.mount(
            join(archive.workspace, 'store'),
            source,
          );
          await Deno.remove(target);
          saved = { ...input, file };
          archive.files.set(input.path, saved);
        }
        mounted.push(saved);
      }
      return { archive, mounted };
    } catch (error) {
      await this.evict(digest);
      throw error;
    }
  }

  readSource<T>(
    db: CapturedQuery,
    identity: LogIdentity,
    entry: StoredReplayEntry,
    binding: SelectedBinding,
    file: SnapshotFile,
    read: (owner: CapturedQuery, binding: SourceBinding) => Promise<T>,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('replay archive cache is closed'));
    }
    return this.enqueue(async () => {
      const files = file.kind === 'server' ? [serverFile] : [serverFile, file];
      const { archive, mounted } = await this.acquire(db, entry, files);
      const server = mounted[0];
      const key = canonicalJson([server.statKey, binding.fingerprint]);
      let original = archive.bindings.get(key);
      if (!original) {
        original = await archive.session.read(
          server.file,
          (owner) => readSourceBinding(owner, identity, entry, binding),
        );
        archive.bindings.set(key, original);
      } else {
        checkSourceLineage(original, identity, entry, binding);
      }
      return await archive.session.read(
        mounted.at(-1)!.file,
        (owner) => read(owner, original),
      );
    });
  }

  close(): Promise<void> {
    return this.closing ??= this.enqueue(async () => {
      const outcomes = await Promise.allSettled(
        Array.from(this.archives.keys(), (digest) => this.evict(digest)),
      );
      const failed = outcomes.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
    });
  }
}

async function readSourceServerArchive<T>(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
  read: (owner: CapturedQuery, grant: Grant) => Promise<T>,
  cache: ReplayArchiveCache,
) {
  return await readSourceArchiveOwner(
    db,
    app,
    identity,
    entry,
    binding,
    serverFile,
    read,
    cache,
  );
}

async function readSourceArchiveOwner<T>(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
  file: SnapshotFile,
  read: (owner: CapturedQuery, grant: Grant) => Promise<T>,
  cache?: ReplayArchiveCache,
) {
  const path = 'store/' + file.path;
  if (entry.locator.owner !== path) {
    throw new Error('retained server locator differs');
  }
  return await readReplayArchive(
    db,
    app,
    identity,
    entry,
    binding,
    file,
    async function readSourceOwner(owner, original) {
      const { context } = original.grant.body.transcript.body;
      return {
        claim: {
          archive: entry.locator.archive,
          retired: context.id,
          oldBinding: original.fingerprint,
        },
        original: await read(owner, original.grant),
      };
    },
    cache,
  );
}

async function readReplayArchive<T>(
  db: CapturedQuery,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
  file: SnapshotFile,
  read: (owner: CapturedQuery, binding: SourceBinding) => Promise<T>,
  cache?: ReplayArchiveCache,
): Promise<T> {
  if (cache && !cache.closed) {
    return await cache.readSource(db, identity, entry, binding, file, read);
  }
  // A retry for a settled media entry still needs its original proof.
  const workspace = await Deno.makeTempDir({
    dir: app.directory,
    prefix: '.replay-',
  });
  try {
    const files = file.kind === 'server' ? [serverFile] : [serverFile, file];
    for (const { path } of files) {
      const archived = 'store/' + path;
      await loadArchiveFile(
        db,
        restoreArchiveRoot(app.directory),
        entry,
        archived,
        (fd) => copyVerifiedArchiveDb(fd, join(workspace, archived)),
      );
    }
    return await inspectSnapshot(
      app.store,
      join(workspace, 'store'),
      files,
      workspace,
      replaySchemas,
      async function inspectSource(snapshot) {
        const original = await snapshot.read(
          snapshot.files[0],
          (owner) => readSourceBinding(owner, identity, entry, binding),
        );
        return await snapshot.read(
          snapshot.files.at(-1)!,
          (owner) => read(owner, original),
        );
      },
    );
  } finally {
    await removeOwned(workspace);
  }
}

async function publishCredential(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
  stillNegotiated: RetainedPlacement,
  cache: ReplayArchiveCache,
) {
  const operationId = RESTORE_OPERATION_PREFIX + entry.id;
  if (await isRetainedPlaced(db, binding, operationId)) return false;
  const [table, key, localpart] = entry.locator.key;
  const suffix = '@' + localpart + ':' + binding.server;
  if (
    (table !== 'authority_facts' && table !== 'session_authority') ||
    entry.locator.key.length !== 3 ||
    entry.resource !== 'authority:' + suffix ||
    entry.id !== credentialEntryId({ table, key })
  ) throw new Error('retained credential locator differs');
  await app.requireScope('auth:' + suffix, false);
  const file: SnapshotFile = {
    kind: 'tenants',
    id: binding.server,
    path: 'tenants/' + await keyFor(binding.server) + '/data.db',
  };
  const { claim, original } = await readSourceArchiveOwner(
    db,
    app,
    identity,
    entry,
    binding,
    file,
    function readCredential(db, grant) {
      const { context, incarnation } = grant.body.transcript.body;
      return readArchivedCredential(
        db,
        context.node,
        incarnation,
        table,
        key,
        localpart,
      );
    },
    cache,
  );
  if (
    !original ||
    createHash('sha256').update(original.bytes).digest('hex') !== entry.digest
  ) {
    throw new Error('retained credential bytes differ');
  }
  const input: CredentialInput = {
    table,
    key,
    localpart,
    bytes: original.bytes,
  };
  return await placeRetained(db, binding, stillNegotiated, {
    stream: entry.resource,
    operationId,
    payload: {
      kind: 'retained-credential',
      restore: { id: entry.id, digest: entry.digest },
      claim,
      input,
    },
    ...RETAINED_CREDENTIAL_CAPABILITY,
  });
}

async function publishDomain(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
  stillNegotiated: RetainedPlacement,
  cache: ReplayArchiveCache,
) {
  const operationId = RESTORE_OPERATION_PREFIX + entry.id;
  if (await isRetainedPlaced(db, binding, operationId)) return false;
  const [owner, id] = entry.locator.key;
  const server = entry.locator.owner === 'store/' + serverFile.path;
  if (
    owner !== 'domain-operation' || entry.locator.key.length !== 2 ||
    entry.id !== id
  ) {
    throw new Error('retained domain locator differs');
  }
  const scope = domainScopeHint(entry.resource, binding.server);
  if (scope !== undefined && !await requireDomainScope(app, scope)) {
    return false;
  }
  const { claim, original } = await readSourceArchiveOwner(
    db,
    app,
    identity,
    entry,
    binding,
    server ? serverFile : {
      kind: 'tenants',
      id: binding.server,
      path: 'tenants/' + await keyFor(binding.server) + '/data.db',
    },
    function readDomain(db, grant) {
      const { context, incarnation } = grant.body.transcript.body;
      if (entry.provenance === 'local') {
        if (
          entry.family !== 'domain' || !server ||
          entry.receipt.source !== context.node ||
          !entry.receipt.incarnation.startsWith('restore-')
        ) {
          throw new Error('retained local receipt origin differs');
        }
        return Promise.resolve(entry.receipt);
      }
      return readArchivedRegisterOperation(db, context.node, incarnation, id);
    },
    cache,
  );
  if (
    !original || original.stream !== entry.resource ||
    serverDomainKind(original.kind) !== server ||
    createHash('sha256').update(canonicalJson(original)).digest('hex') !==
      entry.digest
  ) throw new Error('retained domain bytes differ');
  const stream = domainStream(
    domainAccount(original, binding.server),
    binding.server,
  );
  if (!await requireDomainScope(app, stream)) return false;
  return await placeRetained(db, binding, stillNegotiated, {
    stream,
    operationId,
    payload: {
      kind: 'retained-domain',
      restore: {
        id,
        digest: entry.digest,
        ...(entry.provenance === 'local' && entry.family === 'domain'
          ? { local: entry.receipt.incarnation.slice('restore-'.length) }
          : {}),
      },
      claim,
      operation: original,
    },
    ...RETAINED_DOMAIN_CAPABILITY,
  });
}

async function publishDevice(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
  stillNegotiated: RetainedPlacement,
  cache: ReplayArchiveCache,
) {
  const operationId = RESTORE_OPERATION_PREFIX + entry.id;
  if (await isRetainedPlaced(db, binding, operationId)) return false;
  const key = entry.locator.key;
  const consumption = key[0] === 'key_consumptions';
  if (
    entry.id !==
      (consumption
        ? keyConsumptionEntryId(binding.server, key)
        : archivedDeviceEntryId(binding.server, key))
  ) {
    throw new Error('retained device locator differs');
  }
  const scope = deviceAuthScope(entry.resource, binding.server);
  if (scope !== undefined) await app.requireScope(scope, false);
  const { claim, original } = await readSourceArchiveOwner(
    db,
    app,
    identity,
    entry,
    binding,
    {
      kind: 'tenants',
      id: binding.server,
      path: 'tenants/' + await keyFor(binding.server) + '/data.db',
    },
    async function readDevice(owner, grant) {
      const { context, incarnation } = grant.body.transcript.body;
      return await (consumption
        ? readArchivedKeyConsumption(
          owner,
          binding.server,
          context.node,
          incarnation,
          key,
        )
        : readArchivedDevice(owner, context.node, incarnation, key));
    },
    cache,
  );
  if (
    !original ||
    createHash('sha256').update(original.bytes).digest('hex') !== entry.digest
  ) {
    throw new Error('retained device bytes differ');
  }
  const suffix = '@' + ('localpart' in original ? original.localpart : key[1]) +
    ':' + binding.server;
  await app.requireScope('auth:' + suffix, false);
  return await placeRetained(db, binding, stillNegotiated, {
    stream: 'devices:' + suffix,
    operationId,
    payload: {
      kind: consumption ? 'retained-key-consumption' : 'retained-device-fact',
      restore: { id: entry.id, digest: entry.digest },
      claim,
      input: original,
    },
    ...RETAINED_DEVICE_CAPABILITY,
  });
}

async function publishToDevice(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
  stillNegotiated: RetainedPlacement,
  cache: ReplayArchiveCache,
) {
  const operationId = RESTORE_OPERATION_PREFIX + entry.id;
  if (await isRetainedPlaced(db, binding, operationId)) return false;
  const locator = entry.locator.key;
  if (
    locator.length !== 2 || entry.id !== toDeviceEntryId(locator[0], locator[1])
  ) {
    throw new Error('retained to-device locator differs');
  }
  const scope = toDeviceAuthScope(entry, binding.server);
  if (scope !== undefined) await app.requireScope(scope, false);
  const { claim, original } = await readSourceArchiveOwner(
    db,
    app,
    identity,
    entry,
    binding,
    {
      kind: 'tenants',
      id: binding.server,
      path: 'tenants/' + await keyFor(binding.server) + '/data.db',
    },
    function readToDevice(owner, grant) {
      const { context, incarnation } = grant.body.transcript.body;
      return readArchivedToDevice(owner, context.node, incarnation, locator);
    },
    cache,
  );
  if (
    !original ||
    createHash('sha256').update(original.bytes).digest('hex') !== entry.digest
  ) {
    throw new Error('retained to-device bytes differ');
  }
  const suffix = '@' + original.localpart + ':' + binding.server;
  await app.requireScope('auth:' + suffix, false);
  return await placeRetained(db, binding, stillNegotiated, {
    stream: 'to-device:' + suffix,
    operationId,
    payload: {
      kind: 'retained-to-device',
      claim,
      restore: { id: entry.id, digest: entry.digest },
      locator,
      bytes: original.bytes,
    },
    ...RETAINED_TO_DEVICE_CAPABILITY,
  });
}

async function publishMembership(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
  stillNegotiated: RetainedPlacement,
  cache: ReplayArchiveCache,
) {
  const operationId = RESTORE_OPERATION_PREFIX + entry.id;
  if (await isRetainedPlaced(db, binding, operationId)) return false;
  const [owner, operation] = entry.locator.key;
  const stream = entry.resource;
  await app.requireScope(stream, false);
  const kind = owner === 'membership_operations'
    ? 'retained-invite'
    : 'retained-lifecycle';
  if (
    (owner !== 'membership_operations' && owner !== 'domain-operation') ||
    entry.locator.key.length !== 2 ||
    entry.id !==
      (kind === 'retained-invite'
        ? 'membership-invite:' + operation
        : operation)
  ) {
    throw new Error('retained membership locator differs');
  }
  const { claim, original } = await readSourceServerArchive(
    db,
    app,
    identity,
    entry,
    binding,
    function readMembership(owner, grant) {
      return readArchivedMembership(owner, grant, kind, operation);
    },
    cache,
  );
  if (
    original?.stream !== stream ||
    createHash('sha256').update(original.bytes).digest('hex') !== entry.digest
  ) {
    throw new Error('retained membership bytes differ');
  }
  return await placeRetained(db, binding, stillNegotiated, {
    stream,
    operationId,
    payload: {
      kind,
      restore: { id: entry.id, digest: entry.digest },
      claim,
      bytes: original.bytes,
    },
    ...RETAINED_MEMBERSHIP_CAPABILITY,
  });
}

async function readIngressInput(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
  cache: ReplayArchiveCache,
) {
  const [owner, origin, txnId] = entry.locator.key;
  const path = 'store/' + serverFile.path;
  if (
    entry.locator.owner !== path || owner !== 'facade_ingress' ||
    entry.locator.key.length !== 3 || entry.resource !== origin
  ) throw new Error('retained ingress locator differs');
  const { claim, original: bytes } = await readSourceServerArchive(
    db,
    app,
    identity,
    entry,
    binding,
    (archive, grant) => readArchivedIngress(archive, grant, origin, txnId),
    cache,
  );
  if (
    bytes === null ||
    createHash('sha256').update(bytes).digest('hex') !== entry.digest
  ) throw new Error('retained ingress bytes differ');
  return {
    kind: 'retained-ingress',
    restore: { id: entry.id, digest: entry.digest },
    claim,
    origin,
    txnId,
    bytes,
  };
}

async function publishIngress(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
  stillNegotiated: RetainedPlacement,
  cache: ReplayArchiveCache,
): Promise<boolean> {
  const operationId = RESTORE_OPERATION_PREFIX + entry.id;
  if (await isRetainedPlaced(db, binding, operationId)) return false;
  // Room scopes are only known after reading the original signed envelope.
  const payload = await readIngressInput(
    db,
    app,
    identity,
    entry,
    binding,
    cache,
  );
  const row = JSON.parse(payload.bytes);
  const { transaction } = await verifyIngressRequest(
    payload.txnId,
    JSON.parse(row.evidence_json),
    binding.server,
  );
  for (const room of transactionRooms(transaction.pdus).keys()) {
    await app.requireScope('room:' + room, true);
  }
  return await placeRetained(db, binding, stillNegotiated, {
    stream: 'ingress:' + payload.origin,
    operationId,
    payload,
    ...RETAINED_INGRESS_CAPABILITY,
  });
}

type RetainedRecord = Capability & {
  stream: string;
  operationId: string;
  payload: unknown;
};

async function placeRetained(
  db: Database,
  binding: SelectedBinding,
  admit: RetainedPlacement,
  record: RetainedRecord | RetainedRecord[],
): Promise<boolean> {
  return await admit(function commitRetainedPlacement() {
    return db.tx(async function placeRetainedRecord(conn) {
      if (!await binding.matches(conn, 'exact')) return false;
      let placed = false;
      for (const item of Array.isArray(record) ? record : [record]) {
        const held = await isRetainedPlaced(conn, binding, item.operationId);
        await appendRecord(conn, 'home', {
          ...item,
          source: binding.node,
          incarnation: binding.nodeIncarnation,
        });
        if (!held) placed = true;
      }
      return placed;
    });
  });
}

type LocalEgress = Extract<StoredReplayEntry, {
  family: 'egress';
  provenance: 'local';
}>;

/** Definitive local receipts add journal facts, not wire sends. The sequenced
 * stream can carry that whole prefix and the first uncertain send together. */
function localCustodyPrefixes(entries: readonly StoredReplayEntry[]) {
  const lanes = new Map<string, LocalEgress[]>();
  const held = new Set<string>();
  const pending = new Set(
    entries.filter(function unresolved(entry) {
      return entry.result === null || entry.result.disposition === 'waiting';
    }).map(({ id }) => id),
  );
  for (const entry of entries) {
    if (
      entry.provenance !== 'local' || entry.family !== 'egress' ||
      !pending.has(entry.id) || held.has(entry.resource)
    ) continue;
    if (
      entry.dependencies.some(function pendingDependency(id) {
        return pending.has(id);
      })
    ) {
      held.add(entry.resource);
      continue;
    }
    const lane = lanes.get(entry.resource) ?? [];
    lane.push(entry);
    lanes.set(entry.resource, lane);
    if (entry.custody.verdict === null) held.add(entry.resource);
  }
  return lanes.values();
}

async function publishLocalCustody(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entries: readonly LocalEgress[],
  binding: SelectedBinding,
  stillNegotiated: RetainedPlacement,
  cache: ReplayArchiveCache,
) {
  if (!await localRestoreSealed(db)) return false;
  const stream = 'retained-egress:' + entries[0].resource;
  const placed = new Set((await db.query(
    "SELECT operation_id FROM facade_records WHERE peer='home' AND direction='out' AND source=? AND incarnation=? AND stream=?",
    [binding.node, binding.nodeIncarnation, stream],
  )).map(function identityOf(row) {
    return text(row.operation_id);
  }));
  const records: RetainedRecord[] = [];
  for (const entry of entries) {
    const operationId = RESTORE_OPERATION_PREFIX + entry.id;
    // A sealed entry is immutable and placement already verified its archive.
    if (placed.has(operationId)) continue;
    const { claim } = await readSourceServerArchive(
      db,
      app,
      identity,
      entry,
      binding,
      function sourceBindingOnly() {
        return Promise.resolve();
      },
      cache,
    );
    records.push({
      ...RETAINED_EGRESS_CAPABILITY,
      stream,
      operationId,
      payload: {
        restore: { id: entry.id, digest: entry.digest },
        source: { ...claim, log: entry.custody.logId },
        custody: entry.custody,
      },
    });
  }
  return records.length > 0 &&
    await placeRetained(db, binding, stillNegotiated, records);
}

async function publishRoom(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  unit: readonly StoredReplayEntry[],
  binding: SelectedBinding,
  stillNegotiated: RetainedPlacement,
  cache: ReplayArchiveCache,
): Promise<boolean> {
  const [entry] = unit;
  const operationId = RESTORE_OPERATION_PREFIX + entry.id;
  if (await isRetainedPlaced(db, binding, operationId)) return false;
  const roomId = entry.resource, stream = 'room:' + roomId;
  await app.requireScope(stream, true);
  const roomFile: SnapshotFile = {
    kind: 'rooms',
    id: roomId,
    path: 'rooms/' + await keyFor(roomId) + '/data.db',
  };
  if (
    !unit.every((member) =>
      member.resource === roomId &&
      member.locator.archive === entry.locator.archive &&
      member.locator.owner === 'store/' + roomFile.path &&
      member.locator.key.length === 1 &&
      member.id === stream + ':' + member.locator.key[0]
    )
  ) throw new Error('retained room locator differs');
  const payload = await readReplayArchive(
    db,
    app,
    identity,
    entry,
    binding,
    roomFile,
    async function loadRoomEvidence(archive, original) {
      const { context, key } = original.grant.body.transcript.body;
      const local = entry.provenance === 'local' && entry.family === 'room'
        ? entry.room
        : undefined;
      async function readLocal(id: string) {
        if (id === entry.locator.key[0]) return local?.pdu;
        return (await findLocalRoomPdu(db, roomId, id))?.pdu;
      }
      if (local && (unit.length !== 1 || entry.locator.unit)) {
        throw new Error('retained local room unit differs');
      }
      const input = await readArchivedRoomInput(
        archive,
        unit.map((member) => member.locator.key[0]),
        local && readLocal,
      );
      const members = unit.map(({ id, digest }) => ({ id, digest }));
      if (
        !input.bytes.every((bytes, index) =>
          createHash('sha256').update(bytes).digest('hex') ===
            members[index].digest &&
          typeof JSON.parse(bytes).signatures?.[binding.server]
              ?.[key.keyId] === 'string'
        )
      ) throw new Error('retained room bytes differ');
      return {
        kind: 'retained-room',
        roomId,
        restore: {
          ...members[0],
          ...(entry.locator.unit ? { members } : {}),
          ...(local
            ? {
              local: { archive: entry.locator.archive, log: local.logId },
            }
            : {}),
        },
        retired: context.id,
        oldBinding: original.fingerprint,
        ...input,
      };
    },
    cache,
  );
  return await placeRetained(db, binding, stillNegotiated, {
    stream,
    operationId,
    payload,
    ...RETAINED_ROOM_CAPABILITY,
  });
}

export async function retainedMediaPage(
  batch: readonly StoredReplayEntry[],
  { maxItems, maxBytes }: PageLimits,
  readOffer: (entry: StoredReplayEntry) => Promise<RetainedMedia>,
  blocked: ReplayApp['blocked'],
): Promise<RetainedMedia[]> {
  const manifests = [];
  let bytes = 2;
  for (const entry of batch) {
    if (manifests.length === maxItems) break;
    try {
      const offer = await readOffer(entry);
      const nextBytes = bytes + sizeOf(offer) + (manifests.length ? 1 : 0);
      if (nextBytes > maxBytes) {
        if (!manifests.length) {
          bad('retained media manifest exceeds link page budget');
        }
        break;
      }
      manifests.push(offer);
      bytes = nextBytes;
    } catch (error) {
      if (!(error instanceof MatrixError && error.status === 503)) {
        blocked(entry, error);
      }
    }
  }
  return manifests;
}

/** Authenticated hello starts the scan for its pairing. Scope application and
 * source ACKs trigger new scans of durable state, including skipped entries. */
export function startRestoreReplay(
  log: Database,
  app: ReplayApp,
  { maxMountedRooms = MAX_MOUNTED_ROOMS }: { maxMountedRooms?: number } = {},
) {
  const selection = new RetainedSelection();
  let archiveCache = new ReplayArchiveCache(app, maxMountedRooms);
  const mediaRequests = new Set<Promise<unknown>>();
  let running: Promise<void> | undefined;
  let dirty = false;
  let closed = false;

  async function mediaOffer(
    binding: SelectedBinding,
    identity: LogIdentity,
    entry: StoredReplayEntry,
    cache: ReplayArchiveCache,
  ) {
    const { claim, original } = await readSourceArchiveOwner(
      log,
      app,
      identity,
      entry,
      binding,
      {
        kind: 'tenants',
        id: binding.server,
        path: `tenants/${await keyFor(binding.server)}/data.db`,
      },
      function readMedia(owner, grant) {
        return readArchivedMedia(
          owner,
          binding.server,
          grant.body.transcript.body.context.node,
          entry.locator.key,
        );
      },
      entry.result === null || entry.result.disposition === 'waiting'
        ? cache
        : undefined,
    );
    if (
      !original || original.digest !== entry.digest ||
      mediaEntryId(original.fact.kind, original.fact.manifest.id) !== entry.id
    ) {
      throw new Error('retained media bytes differ');
    }
    return {
      ...original.fact,
      claim,
      restore: { id: entry.id, digest: entry.digest },
    };
  }

  async function exchangeMediaRequest(
    cache: ReplayArchiveCache,
    binding: SelectedBinding,
    route: MediaCopyRoute,
    body: Record<string, unknown>,
    exports: FacadeMediaExports,
    limits: { maxItems: number; maxBytes: number },
  ) {
    if (selection.current()?.fingerprint !== binding.fingerprint) {
      throw new LinkError(
        'LINK_UNAVAILABLE',
        'retained media awaits selected hello',
        503,
      );
    }
    const identity = await restoreLogIdentity(log);
    if (!identity) return { manifests: [] };
    const entries = await restoredReplayEntries(log);
    const budget = () => Math.min(integer(body.maxBytes, 1), limits.maxBytes);
    if (route === 'media-manifests') {
      const after = body.after === '' ? '' : text(body.after);
      const maxItems = Math.min(integer(body.maxItems, 1), limits.maxItems),
        maxBytes = budget();
      const batch = nextReplayBatch(entries, 'media').map(([entry]) => entry)
        .filter((entry) => entry.resource > after)
        .sort((a, b) =>
          a.resource < b.resource ? -1 : a.resource > b.resource ? 1 : 0
        );
      const manifests = await retainedMediaPage(
        batch,
        { maxItems, maxBytes },
        async function readReadyMediaOffer(entry) {
          const offer = await mediaOffer(binding, identity, entry, cache);
          await app.requireScope(
            'auth:@' + offer.manifest.owner + ':' + binding.server,
            true,
          );
          return offer;
        },
        (entry, error) => app.blocked(entry, error),
      );
      return { manifests };
    }
    const entry = entries.find((entry) =>
      entry.family === 'media' && entry.id === body.retained
    );
    if (!entry) return bad('unknown retained media entry');
    const offer = await mediaOffer(binding, identity, entry, cache);
    const { manifest } = offer;
    const mark = retainedMediaMark(offer);
    if (manifest.id !== body.id || mark !== digest(body.fingerprint)) {
      return bad('retained media identity changed');
    }
    const base = { id: manifest.id, fingerprint: mark, retained: entry.id };
    if (route === 'media-applied') {
      const { disposition, receipt } = object(body.result);
      if (
        disposition !== 'applied' && disposition !== 'known' &&
        disposition !== 'refused' && disposition !== 'terminal' &&
        !(disposition === 'waiting' && offer.kind === 'reservation')
      ) {
        return bad('invalid retained media outcome');
      }
      const reason = object(receipt).reason;
      const result = mediaOutcome(
        offer,
        disposition,
        reason === undefined ? undefined : text(reason),
      );
      if (canonicalJson(body.result) !== canonicalJson(result)) {
        return bad('retained media receipt changed');
      }
      await selection.confirmMedia(
        binding,
        log,
        entry,
        result,
        offer.kind === 'reservation' && disposition === 'waiting'
          ? function acceptExactReservation() {
            return exports.acceptReservation(
              manifest.id,
              manifest.owner,
              manifest.created,
            );
          }
          : undefined,
      );
      await changed();
      return { applied: { ...base, result } };
    }
    if (offer.kind !== 'upload') return bad('a reservation has no media body');
    const offset = integer(body.offset);
    if (offset >= offer.manifest.size) {
      return bad('media range outside manifest');
    }
    const header = { ...base, offset, sha256: sha256(''), base64: '' };
    const length = Math.min(
      offer.manifest.size - offset,
      Math.floor((budget() - sizeOf(header)) / 4) * 3,
    );
    if (length <= 0) return bad('media chunk cannot fit link page budget');
    return await loadArchiveFile(
      log,
      restoreArchiveRoot(app.directory),
      entry,
      `media/${manifest.id}`,
      async function readMediaChunk(file) {
        const bytes = Buffer.alloc(length);
        for (let done = 0; done < length;) {
          const { bytesRead } = await file.read(
            bytes,
            done,
            length - done,
            offset + done,
          );
          if (!bytesRead) {
            throw new Error(
              'retained media file ended below its durable size',
            );
          }
          done += bytesRead;
        }
        return {
          chunk: {
            ...header,
            sha256: sha256(bytes),
            base64: bytes.toString('base64'),
          },
        };
      },
    );
  }

  async function exchangeMedia(
    binding: SelectedBinding,
    route: MediaCopyRoute,
    body: Record<string, unknown>,
    exports: FacadeMediaExports,
    limits: PageLimits,
  ) {
    if (closed) {
      throw new LinkError('LINK_UNAVAILABLE', 'restore replay is closed', 503);
    }
    const request = exchangeMediaRequest(
      archiveCache,
      binding,
      route,
      body,
      exports,
      limits,
    );
    mediaRequests.add(request);
    try {
      return await request;
    } finally {
      mediaRequests.delete(request);
    }
  }

  async function publishReady() {
    do {
      dirty = false;
      const identity = await restoreLogIdentity(log);
      const entries = identity ? await restoredReplayEntries(log) : [];
      const unresolved = entries.filter((entry) =>
        entry.result === null || entry.result.disposition === 'waiting'
      );
      if (!identity || !unresolved.length) {
        const settled = archiveCache;
        archiveCache = new ReplayArchiveCache(app, maxMountedRooms);
        await settled.close();
        return;
      }
      await archiveCache.prune(
        new Set(unresolved.flatMap((entry) => entry.locator.files)),
      );
      const binding = selection.current();
      if (!binding) return;
      const negotiated = selection.placement(binding);
      for (const lane of localCustodyPrefixes(entries)) {
        try {
          if (
            await publishLocalCustody(
              log,
              app,
              identity,
              lane,
              binding,
              negotiated,
              archiveCache,
            )
          ) app.changed();
        } catch (error) {
          if (
            !(error instanceof LinkError && error.code === 'LINK_UNAVAILABLE')
          ) app.blocked(lane[0], error);
        }
      }
      for (const [entry] of nextReplayBatch(entries, 'domain')) {
        try {
          if (
            await publishDomain(
              log,
              app,
              identity,
              entry,
              binding,
              negotiated,
              archiveCache,
            )
          ) {
            app.changed();
          }
        } catch (error) {
          if (
            !(error instanceof MatrixError && error.status === 503) &&
            !(error instanceof LinkError && error.code === 'LINK_UNAVAILABLE')
          ) app.blocked(entry, error);
        }
      }
      for (const [entry] of nextReplayBatch(entries, 'device')) {
        try {
          if (
            await publishDevice(
              log,
              app,
              identity,
              entry,
              binding,
              negotiated,
              archiveCache,
            )
          ) {
            app.changed();
          }
        } catch (error) {
          if (
            !(error instanceof MatrixError && error.status === 503) &&
            !(error instanceof LinkError && error.code === 'LINK_UNAVAILABLE')
          ) app.blocked(entry, error);
        }
      }
      for (const [entry] of nextReplayBatch(entries, 'todevice')) {
        try {
          if (
            await publishToDevice(
              log,
              app,
              identity,
              entry,
              binding,
              negotiated,
              archiveCache,
            )
          ) app.changed();
        } catch (error) {
          if (
            !(error instanceof MatrixError && error.status === 503) &&
            !(error instanceof LinkError && error.code === 'LINK_UNAVAILABLE')
          ) app.blocked(entry, error);
        }
      }
      for (const [entry] of nextReplayBatch(entries, 'credential')) {
        try {
          if (
            await publishCredential(
              log,
              app,
              identity,
              entry,
              binding,
              negotiated,
              archiveCache,
            )
          ) app.changed();
        } catch (error) {
          if (
            !(error instanceof MatrixError && error.status === 503) &&
            !(error instanceof LinkError && error.code === 'LINK_UNAVAILABLE')
          ) app.blocked(entry, error);
        }
      }
      for (const [entry] of nextReplayBatch(entries, 'membership')) {
        try {
          if (
            await publishMembership(
              log,
              app,
              identity,
              entry,
              binding,
              negotiated,
              archiveCache,
            )
          ) app.changed();
        } catch (error) {
          if (
            !(error instanceof MatrixError && error.status === 503) &&
            !(error instanceof LinkError && error.code === 'LINK_UNAVAILABLE')
          ) app.blocked(entry, error);
        }
      }
      for (const [entry] of nextReplayBatch(entries, 'ingress')) {
        try {
          if (
            await publishIngress(
              log,
              app,
              identity,
              entry,
              binding,
              negotiated,
              archiveCache,
            )
          ) app.changed();
        } catch (error) {
          if (
            !(error instanceof MatrixError && error.status === 503) &&
            !(error instanceof LinkError && error.code === 'LINK_UNAVAILABLE')
          ) app.blocked(entry, error);
        }
      }
      for (const unit of nextReplayBatch(entries, 'room')) {
        try {
          if (
            await publishRoom(
              log,
              app,
              identity,
              unit,
              binding,
              negotiated,
              archiveCache,
            )
          ) {
            app.changed();
          }
        } catch (error) {
          if (
            !(error instanceof MatrixError && error.status === 503) &&
            !(error instanceof LinkError && error.code === 'LINK_UNAVAILABLE')
          ) app.blocked(unit[0], error);
        }
      }
    } while (dirty && !closed);
  }

  async function runScans() {
    try {
      // Clear ownership in the same turn as the final dirty check. A wake
      // between a completed scan and an outer .finally would be lost.
      await publishReady();
      while (dirty && !closed) await publishReady();
    } finally {
      running = undefined;
    }
  }

  function changed() {
    if (closed) return Promise.resolve();
    dirty = true;
    return running ??= Promise.resolve().then(runScans);
  }

  function wake(): void {
    if (closed) return;
    dirty = true;
    running ??= Promise.resolve().then(runScans).catch(
      function reportScanFailure(error) {
        console.warn('facade restore replay scan failed', safeException(error));
      },
    );
  }

  async function select(binding: SelectedBinding, supported: boolean) {
    await selection.select(supported ? binding : null);
    wake();
  }

  async function hello(binding: SelectedBinding, supported: boolean) {
    await selection.select(supported ? binding : null);
    return changed();
  }

  const unwatch = app.watchReadiness?.(changed);
  async function close() {
    closed = true;
    unwatch?.();
    try {
      await running;
    } finally {
      await Promise.allSettled(mediaRequests);
      await archiveCache.close();
    }
  }

  return { select, wake, hello, changed, exchangeMedia, close };
}
