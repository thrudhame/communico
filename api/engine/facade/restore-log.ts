import { canonicalJson } from '#engine/canonical.ts';
import { createHash } from 'node:crypto';
import { scan } from '#engine/backup/checks.ts';
import type { CapturedQuery } from '#engine/store/inspect.ts';
import type { Conn } from '#engine/store/db.ts';
import { join } from '@std/path';
import {
  archiveBlobName,
  withVerifiedArchiveFile,
} from '#engine/store/restore-archive.ts';
import type { FileHandle } from 'node:fs/promises';
import {
  isRetainedReplayRecord,
  LinkError,
  type LinkRecord,
  object,
  text,
} from './protocol.ts';

export type ReplayFamily =
  | 'room'
  | 'membership'
  | 'ingress'
  | 'egress'
  | 'domain'
  | 'device'
  | 'todevice'
  | 'media';

export type ReplayResult = {
  disposition: 'known' | 'applied' | 'waiting' | 'terminal' | 'refused';
  receipt: unknown;
};

export type ReplayEntry = {
  id: string;
  family: ReplayFamily;
  resource: string;
  dependencies: readonly string[];
  result: ReplayResult | null;
};

export type ArchiveInput = Omit<ReplayEntry, 'result'> & {
  locator: {
    archive: string;
    owner: string;
    key: readonly string[];
    files: readonly string[];
  };
  digest: string;
};

export type ArchiveFact = {
  id: string;
  family: ReplayFamily;
  resource: string;
  key: readonly string[];
  bytes: string;
  dependencies?: readonly string[];
  files?: readonly string[];
};

export function archiveInput(
  archive: string,
  owner: string,
  fact: ArchiveFact,
): ArchiveInput {
  return {
    id: fact.id,
    family: fact.family,
    resource: fact.resource,
    locator: {
      archive,
      owner,
      key: fact.key,
      files: [
        ...new Set([
          owner,
          'store/server/data.db',
          ...(fact.files ?? []),
        ]),
      ],
    },
    digest: createHash('sha256').update(fact.bytes).digest('hex'),
    dependencies: fact.dependencies ?? [],
  };
}

export type ArchiveFile = { path: string; size: number; sha256: string };

export async function retainedArchiveFiles(
  db: CapturedQuery,
): Promise<(ArchiveFile & { archive: string })[]> {
  const files = [];
  for await (
    const row of scan(
      db,
      'facade_restore_archive_files',
      'archive,path,size,digest',
    )
  ) {
    files.push({
      archive: String(row.archive),
      path: String(row.path),
      size: Number(row.size),
      sha256: String(row.digest),
    });
  }
  return files;
}

export async function recordRetainedArchiveFile(
  conn: Conn,
  archive: string,
  file: ArchiveFile,
): Promise<void> {
  await conn.execute(
    'INSERT INTO facade_restore_archive_files VALUES(?,?,?,?)',
    [
      archive,
      file.path,
      file.size,
      file.sha256,
    ],
  );
}

export async function loadArchiveFile<T>(
  db: CapturedQuery,
  directory: string,
  entry: Pick<ArchiveInput, 'locator'>,
  path: string,
  consume: (file: FileHandle) => Promise<T>,
): Promise<T> {
  if (!entry.locator.files.includes(path)) {
    throw new Error('restore archive payload is not referenced');
  }
  const [file] = await db.query(
    'SELECT size,digest FROM facade_restore_archive_files WHERE archive=? AND path=?',
    [entry.locator.archive, path],
  );
  if (!file) throw new Error('restore archive payload is missing');
  const sha256 = archiveBlobName(String(file.digest));
  return await withVerifiedArchiveFile(join(directory, sha256), {
    size: Number(file.size),
    sha256,
  }, consume);
}

export type StoredReplayEntry = ArchiveInput & { result: ReplayResult | null };

export type ArchiveClaim = {
  archive: string;
  retired: string;
  oldBinding: string;
};

export async function restoredReplayEntries(
  db: CapturedQuery,
): Promise<StoredReplayEntry[]> {
  const result = [];
  for await (const row of scan(db, 'facade_restore_entries', '*')) {
    result.push({
      id: String(row.id),
      family: row.family as ReplayFamily,
      resource: String(row.resource),
      locator: JSON.parse(String(row.locator_json)),
      digest: String(row.digest),
      dependencies: JSON.parse(String(row.dependencies_json)),
      result: row.result_json === null
        ? null
        : JSON.parse(String(row.result_json)),
    } as StoredReplayEntry);
  }
  return result;
}

export type LogIdentity = {
  id: string;
  archiveDigest: string;
  oldBinding: string;
};

export async function writeArchivePrefix(
  conn: Conn,
  identity: LogIdentity,
  entries: readonly (ArchiveInput | StoredReplayEntry)[],
): Promise<void> {
  await conn.execute('INSERT INTO facade_restore_log VALUES(1,?,?,?)', [
    identity.id,
    identity.archiveDigest,
    identity.oldBinding,
  ]);
  for (const [index, entry] of entries.entries()) {
    await conn.execute(
      `INSERT INTO facade_restore_entries(ordinal,id,family,resource,locator_json,provenance,digest,dependencies_json,result_json)
       VALUES(?,?,?,?,?,'archive',?,?,?)`,
      [
        index + 1,
        entry.id,
        entry.family,
        entry.resource,
        canonicalJson(entry.locator),
        entry.digest,
        canonicalJson(entry.dependencies),
        'result' in entry && entry.result !== null
          ? canonicalJson(entry.result)
          : null,
      ],
    );
  }
}

/** An acknowledged final result is immutable, including its owner receipt. */
export async function recordRestoreResult(
  conn: Conn,
  entry: Pick<ReplayEntry, 'id'> & { digest: string },
  result: ReplayResult,
): Promise<void> {
  const [row] = await conn.query(
    'SELECT digest,result_json FROM facade_restore_entries WHERE id=?',
    [entry.id],
  );
  if (!row || row.digest !== entry.digest) {
    throw new Error('restore result entry mismatch');
  }
  const value = canonicalJson(result);
  if (row.result_json === value) return;
  if (
    row.result_json !== null &&
    JSON.parse(String(row.result_json)).disposition !== 'waiting'
  ) {
    throw new Error('restore result conflicts with the durable receipt');
  }
  await conn.execute(
    'UPDATE facade_restore_entries SET result_json=? WHERE id=?',
    [value, entry.id],
  );
}

export const RESTORE_OPERATION_PREFIX = 'restore-log:';

/** Enlisted by the authenticated source ACK in the same server transaction as
 * the exact outgoing result and cut. A receipt-only ACK changes neither. */
export async function recordRestoreAck(
  conn: Conn,
  record: LinkRecord,
  raw: unknown,
) {
  if (
    !isRetainedReplayRecord(record) ||
    !record.operationId.startsWith(RESTORE_OPERATION_PREFIX)
  ) return;
  const key = object(object(record.payload).restore);
  const id = text(key.id), digest = text(key.digest);
  const result = object(raw);
  const disposition = result.disposition;
  if (
    record.operationId !== RESTORE_OPERATION_PREFIX + id ||
    (disposition !== 'known' && disposition !== 'applied' &&
      disposition !== 'terminal' && disposition !== 'refused') ||
    !Object.hasOwn(result, 'receipt')
  ) {
    throw new LinkError(
      'LINK_BAD_RECORD',
      'expected exact final restore receipt',
      400,
    );
  }
  await recordRestoreResult(conn, { id, digest }, {
    disposition,
    receipt: result.receipt,
  });
}

export async function restoreLogIdentity(
  db: CapturedQuery,
): Promise<LogIdentity | null> {
  const [row] = await db.query(
    'SELECT id,archive_digest,old_binding FROM facade_restore_log',
  );
  return row
    ? {
      id: String(row.id),
      archiveDigest: String(row.archive_digest),
      oldBinding: String(row.old_binding),
    }
    : null;
}

// Input is the immutable prefix in original owner order.
export function nextReplayBatch(
  log: readonly ReplayEntry[],
  family: ReplayFamily,
): ReplayEntry[] {
  const unresolved = log.filter((entry) =>
    entry.result === null || entry.result.disposition === 'waiting'
  );
  const pending = new Set(unresolved.map((entry) => entry.id));
  const heldResources = new Set<string>();
  const batch: ReplayEntry[] = [];
  for (const entry of unresolved) {
    if (entry.family !== family || heldResources.has(entry.resource)) continue;
    heldResources.add(entry.resource);
    if (!entry.dependencies.some((dependency) => pending.has(dependency))) {
      batch.push(entry);
    }
  }
  return batch;
}
export const RESTORE_LOG_SQL = `
CREATE TABLE facade_restore_log(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  id TEXT NOT NULL UNIQUE,
  archive_digest TEXT NOT NULL,
  old_binding TEXT NOT NULL
);
CREATE TABLE facade_restore_archive_files(
  archive TEXT NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  digest TEXT NOT NULL,
  PRIMARY KEY(archive,path)
);
CREATE TABLE facade_restore_entries(
  ordinal INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  family TEXT NOT NULL,
  resource TEXT NOT NULL,
  locator_json TEXT NOT NULL,
  provenance TEXT NOT NULL CHECK(provenance='archive'),
  digest TEXT NOT NULL,
  dependencies_json TEXT NOT NULL,
  result_json TEXT
);
`;

export const RESTORE_BINDINGS_SQL = `
CREATE TABLE facade_restore_bindings(
  replacement TEXT PRIMARY KEY,
  archive TEXT NOT NULL,
  retired TEXT NOT NULL,
  old_binding TEXT NOT NULL
);
`;
