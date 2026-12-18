import { canonicalJson } from '#engine/canonical.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import {
  deferredResultTransition,
  isPairedBackupCut,
} from './deferred-results.ts';
import { createHash } from 'node:crypto';
import { scan } from '#engine/backup/checks.ts';
import type { CapturedQuery } from '#engine/store/inspect.ts';
import type { Conn, Database } from '#engine/store/db.ts';
import type { Row } from '#engine/store/ffi.ts';
import type { CommitCheck } from '#engine/store/commit.ts';
import type { Pdu } from '#engine/pdu.ts';
import type { DeviceIdentity } from '#engine/tenant/devices.ts';
import {
  completeRetainedBatch,
  type DispatchEnvelope,
} from '#engine/server/delivery.ts';
import { sendVerdicts } from '#engine/federation/responses.ts';
import {
  type ReceiptMark,
  type ReceiptOperation,
  receiptOperation,
  receiptOperationMark,
} from '#engine/server/receipt-operations.ts';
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
  RETAINED_DOMAIN_CAPABILITY,
  RETAINED_EGRESS_CAPABILITY,
  text,
} from './protocol.ts';

export type ReplayFamily =
  | 'room'
  | 'membership'
  | 'ingress'
  | 'egress'
  | 'credential'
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
  unit?: string;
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
    unit?: string;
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
  unit?: string;
  files?: readonly string[];
};

export function archiveInput(
  archive: string,
  owner: string,
  fact: ArchiveFact,
): ArchiveInput {
  return {
    id: fact.id,
    ...(fact.unit === undefined ? {} : { unit: fact.unit }),
    family: fact.family,
    resource: fact.resource,
    locator: {
      archive,
      owner,
      key: fact.key,
      ...(fact.unit === undefined ? {} : { unit: fact.unit }),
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

export type LocalRoomFact = {
  logId: string;
  createId: string;
  stay: number;
  pdu: Pdu;
  transaction?: {
    device: DeviceIdentity;
    id: string;
    bodyDigest: string;
  };
};

export type StoredReplayEntry =
  & ArchiveInput
  & { result: ReplayResult | null }
  & (
    | { provenance?: 'archive' }
    | { provenance: 'local'; family: 'room'; room: LocalRoomFact }
    | { provenance: 'local'; family: 'domain'; receipt: ReceiptOperation }
    | { provenance: 'local'; family: 'egress'; custody: LocalCustodyFact }
  );

export type LocalCustodyVerdict =
  | { status: 200; pdus: Record<string, { error?: string }> }
  | { status: number; errcode: string; error: string };

type LocalCustodyFact = DispatchEnvelope & {
  logId: string;
  verdict: LocalCustodyVerdict | null;
};

export function localCustodyVerdict(raw: unknown): LocalCustodyVerdict {
  const verdict = object(raw);
  const { status, errcode, error } = verdict;
  let exact: LocalCustodyVerdict;
  if (status === 200) exact = { status, pdus: sendVerdicts(verdict) };
  else if (
    typeof status === 'number' && Number.isInteger(status) &&
    status >= 400 && status < 500 && status !== 408 && status !== 429 &&
    typeof errcode === 'string' && typeof error === 'string'
  ) exact = { status, errcode, error };
  else {throw new LinkError(
      'LINK_BAD_RECORD',
      'local egress verdict differs',
      400,
    );}
  if (canonicalJson(exact) !== canonicalJson(verdict)) {
    throw new LinkError('LINK_BAD_RECORD', 'local egress verdict differs', 400);
  }
  return exact;
}

export function retainedLocalCustody(record: LinkRecord) {
  const payload = object(record.payload);
  const restore = object(payload.restore);
  const source = object(payload.source);
  const raw = object(payload.custody);
  const custody: LocalCustodyFact = {
    destination: text(raw.destination),
    txnId: text(raw.txnId),
    body: text(raw.body),
    logId: text(raw.logId),
    verdict: raw.verdict === null ? null : localCustodyVerdict(raw.verdict),
  };
  const id = localCustodyId(custody);
  const digest = localCustodyDigest(custody);
  const claim = {
    archive: text(source.archive),
    retired: text(source.retired),
    oldBinding: text(source.oldBinding),
    log: text(source.log),
  };
  if (
    record.type !== RETAINED_EGRESS_CAPABILITY.type ||
    record.version !== RETAINED_EGRESS_CAPABILITY.version ||
    record.stream !== 'retained-egress:' + custody.destination ||
    record.operationId !== RESTORE_OPERATION_PREFIX + id ||
    restore.id !== id || restore.digest !== digest ||
    custody.logId !== claim.log ||
    !custody.txnId.startsWith('restore-' + claim.log + '-') ||
    canonicalJson(custody) !== canonicalJson(raw)
  ) {
    throw new LinkError(
      'LINK_BAD_RECORD',
      'retained local custody differs',
      400,
    );
  }
  const member = {
    family: 'egress' as const,
    id,
    digest,
    destination: custody.destination,
    unsettled: custody.verdict === null,
  };
  const { destination, txnId, body } = custody;
  return {
    claim,
    member,
    envelope: { destination, txnId, body },
    verdict: custody.verdict,
  };
}

function localCustodyId({ destination, txnId }: DispatchEnvelope) {
  return `egress:local:${canonicalJson([destination, txnId])}`;
}

function localCustodyDigest(custody: LocalCustodyFact) {
  return createHash('sha256').update(canonicalJson(custody)).digest('hex');
}

export async function sealedLocalDispatch(
  conn: CapturedQuery,
  replacement: string,
  envelope: DispatchEnvelope,
) {
  const [row] = await conn.query(
    `SELECT * FROM facade_restore_entries WHERE id=? AND provenance='local'
       AND family='egress' AND EXISTS (SELECT 1 FROM facade_restore_seal WHERE replacement=?)`,
    [localCustodyId(envelope), replacement],
  );
  if (!row) return null;
  const entry = decodeRestoreEntry(row);
  if (
    entry.provenance !== 'local' || entry.family !== 'egress' ||
    entry.custody.body !== envelope.body
  ) throw new Error('sealed local dispatch differs from retained bytes');
  return entry.custody;
}

/** A frozen local transaction cannot acquire a new ordinary dispatch owner. */
export async function hasSealedLocalBatch(
  conn: CapturedQuery,
  destination: string,
) {
  const [row] = await conn.query(
    `SELECT b.body AS frozen_body,json_extract(e.locator_json,'$.custody.body') AS retained_body
     FROM federation_batches b
     JOIN facade_restore_entries e ON e.id='egress:local:' || json_array(b.destination,b.txn_id)
     WHERE b.destination=? AND e.provenance='local' AND e.family='egress'
       AND EXISTS (SELECT 1 FROM facade_restore_seal)`,
    [destination],
  );
  if (!row) return false;
  if (row.frozen_body !== row.retained_body) {
    throw new Error('sealed local frozen envelope differs');
  }
  return true;
}

export type ArchiveClaim = {
  archive: string;
  retired: string;
  oldBinding: string;
};

function decodeRestoreEntry(row: Row): StoredReplayEntry {
  const locator = JSON.parse(String(row.locator_json));
  const entry: ArchiveInput & { result: ReplayResult | null } = {
    id: String(row.id),
    ...(locator.unit === undefined ? {} : { unit: locator.unit }),
    family: row.family as ReplayFamily,
    resource: String(row.resource),
    locator,
    digest: String(row.digest),
    dependencies: JSON.parse(String(row.dependencies_json)),
    result: row.result_json === null
      ? null
      : JSON.parse(String(row.result_json)),
  };
  if (row.provenance !== 'local') return { ...entry, provenance: 'archive' };
  const { room, receipt, custody, ...source } = locator;
  if (entry.family === 'egress') {
    if (
      !custody || room !== undefined || receipt !== undefined ||
      custody.destination !== entry.resource ||
      typeof custody.body !== 'string' || typeof custody.logId !== 'string' ||
      typeof custody.txnId !== 'string' ||
      !custody.txnId.startsWith('restore-' + custody.logId + '-') ||
      entry.id !== localCustodyId(custody) ||
      localCustodyDigest(custody) !== entry.digest
    ) throw new Error('invalid local recovery custody');
    return {
      ...entry,
      family: 'egress',
      locator: source,
      provenance: 'local',
      custody,
    };
  }
  if (
    entry.family === 'domain' && room === undefined && receipt &&
    custody === undefined
  ) {
    const mark = receiptOperationMark(receipt);
    if (
      mark.receiptType === 'm.read' && !mark.admission.baseline &&
      receipt.operationId === entry.id && receipt.stream === entry.resource &&
      createHash('sha256').update(canonicalJson(receipt)).digest('hex') ===
        entry.digest
    ) {
      return {
        ...entry,
        family: 'domain',
        locator: source,
        provenance: 'local',
        receipt,
      };
    }
    throw new Error('invalid local recovery receipt');
  }
  if (
    entry.family !== 'room' || receipt !== undefined || custody !== undefined ||
    room === null ||
    typeof room !== 'object' ||
    createHash('sha256').update(canonicalJson(room.pdu)).digest('hex') !==
      entry.digest
  ) {
    throw new Error('invalid local recovery log entry');
  }
  return {
    ...entry,
    family: 'room',
    locator: source,
    provenance: 'local',
    room,
  };
}

export async function restoredReplayEntries(
  db: CapturedQuery,
): Promise<StoredReplayEntry[]> {
  const cut = await readRestoreCut(db, 'all');
  return cut.entries.map(function replayEntry({ entry }) {
    return entry;
  });
}

export async function readLocalRoomPdu(
  db: CapturedQuery,
  logId: string,
  roomId: string,
  eventId: string,
) {
  const entry = await findLocalRoomPdu(db, roomId, eventId);
  if (!entry || entry.logId !== logId) {
    throw new Error('missing local publication PDU');
  }
  return entry.pdu;
}

export async function findLocalRoomPdu(
  db: CapturedQuery,
  roomId: string,
  eventId: string,
) {
  const [row] = await db.query(
    "SELECT * FROM facade_restore_entries WHERE id=? AND provenance='local' AND family='room'",
    [`room:${roomId}:${eventId}`],
  );
  if (!row) return null;
  const entry = decodeRestoreEntry(row);
  if (
    entry.provenance !== 'local' || entry.family !== 'room' ||
    entry.resource !== roomId || entry.room.pdu.event_id !== eventId
  ) {
    throw new Error('missing local publication PDU');
  }
  return entry.room;
}

/** Hold a stable log head. Serving callers pass their held server transaction
 * and select only local room entries after their last folded ordinal. The
 * archive prefix advances the cursor but need not be loaded for that view. */
export async function readRestoreCut(
  db: CapturedQuery,
  selection: 'all' | 'local' | 'local-room' | 'local-receipt',
  after = 0,
) {
  const [head] = await db.query(
    'SELECT MAX(ordinal) AS ordinal FROM facade_restore_entries',
  );
  const through = Number(head.ordinal ?? 0);
  if (!Number.isSafeInteger(after) || after < 0 || after > through) {
    throw new Error('invalid local recovery cursor');
  }
  const where = 'ordinal>? AND ordinal<=?' +
    (selection === 'all'
      ? ''
      : selection === 'local'
      ? " AND provenance='local'"
      : " AND provenance='local' AND family='" +
        (selection === 'local-room' ? 'room' : 'domain') + "'");
  const entries: { ordinal: number; entry: StoredReplayEntry }[] = [];
  for await (
    const row of scan(db, 'facade_restore_entries', '*', where, [
      after,
      through,
    ])
  ) {
    entries.push({
      ordinal: Number(row.ordinal),
      entry: decodeRestoreEntry(row),
    });
  }
  return { through, entries };
}

export type LogIdentity = {
  id: string;
  archiveDigest: string;
  oldBinding: string;
};

export type LocalManifestEntry =
  & {
    id: string;
    digest: string;
  }
  & (
    | { family: 'room' | 'domain' }
    | { family: 'egress'; destination: string; unsettled: boolean }
  );
export type RestoreSeal = {
  log: string;
  archive: string;
  oldBinding: string;
  last: string | null;
  digest: string;
  manifest: LocalManifestEntry[];
};

function manifestDigest(manifest: LocalManifestEntry[]) {
  return createHash('sha256').update(canonicalJson(manifest)).digest('hex');
}

export function restoreSealOf(raw: unknown): RestoreSeal {
  const body = object(raw);
  if (!Array.isArray(body.manifest)) {
    throw new LinkError(
      'LINK_BAD_RECORD',
      'expected local restore manifest',
      400,
    );
  }
  const ids = new Set<string>();
  const manifest = body.manifest.map(
    function decodeManifestEntry(raw): LocalManifestEntry {
      const { family, id: rawId, digest: rawDigest, destination, unsettled } =
        object(raw);
      const id = text(rawId), digest = text(rawDigest);
      if (
        (family !== 'room' && family !== 'domain' && family !== 'egress') ||
        ids.has(id) ||
        (family === 'egress' && typeof unsettled !== 'boolean') ||
        !/^[a-f0-9]{64}$/.test(digest)
      ) {
        throw new LinkError(
          'LINK_BAD_RECORD',
          'invalid restore manifest entry',
          400,
        );
      }
      ids.add(id);
      if (family === 'egress') {
        return {
          family,
          id,
          digest,
          destination: text(destination),
          unsettled: unsettled as boolean,
        };
      }
      return { family, id, digest };
    },
  );
  const seal = {
    log: text(body.log),
    archive: text(body.archive),
    oldBinding: text(body.oldBinding),
    last: manifest.at(-1)?.id ?? null,
    digest: manifestDigest(manifest),
    manifest,
  };
  if (
    canonicalJson(seal) !== canonicalJson(body) ||
    !/^[a-f0-9]{64}$/.test(seal.archive) ||
    !/^[a-f0-9]{64}$/.test(seal.oldBinding)
  ) {
    throw new LinkError(
      'LINK_BAD_RECORD',
      'restore seal differs from its manifest',
      400,
    );
  }
  return seal;
}

export async function localRestoreReplacement(db: CapturedQuery) {
  const [row] = await db.query(
    'SELECT replacement FROM facade_restore_seal WHERE singleton=1',
  );
  return row ? String(row.replacement) : undefined;
}

/** The verified prefix is unique to this replacement. Its digests are not
 * active until the seal commits; they are never loaded into tenant auth. */
export async function sealedArchiveDenial(
  db: CapturedQuery,
  replacement: string,
  hash: string,
  refresh: boolean,
) {
  const [row] = await db.query(
    `SELECT 1 FROM facade_restore_seal s
       JOIN facade_restore_log l ON l.singleton=s.singleton
       JOIN facade_retired_session_digests d ON d.log=l.id
       WHERE s.replacement=? AND d.digest=? AND d.refresh=? LIMIT 1`,
    [replacement, hash, refresh ? 1 : 0],
  );
  return !!row;
}

export const RETIRED_SESSION_DIGESTS_SQL = `
CREATE TABLE facade_retired_session_digests(
  log TEXT NOT NULL,
  predecessor TEXT NOT NULL,
  digest TEXT NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
  refresh INTEGER NOT NULL CHECK(refresh IN (0,1)),
  PRIMARY KEY(log,digest,refresh,predecessor),
  FOREIGN KEY(log) REFERENCES facade_restore_log(id)
);`;

export type RestoreLogWriteOptions = Omit<
  NonNullable<Parameters<Database['tx']>[1]>,
  'mode' | 'readOnly'
>;

/** Every local restore mutation and restore sealing must take the same
 * immediate write boundary so MVCC snapshot isolation cannot interleave
 * disjoint writes to facade_restore_entries and facade_restore_seal. */
export function restoreLogWriteTx<T>(
  db: Database,
  fn: (conn: Conn) => Promise<T>,
  options?: RestoreLogWriteOptions,
): Promise<T> {
  return db.tx(fn, { ...options, mode: 'immediate' });
}

export async function localRestoreSealed(db: CapturedQuery) {
  return (await localRestoreReplacement(db)) !== undefined;
}

export async function requireOpenRestoreLog(conn: Conn, identity: LogIdentity) {
  const held = await restoreLogIdentity(conn);
  if (!held || canonicalJson(held) !== canonicalJson(identity)) {
    throw new Error('local recovery log identity differs');
  }
  if (await localRestoreSealed(conn)) {
    throw new MatrixError(503, 'M_UNAVAILABLE', 'local restore is sealed');
  }
}

/** The pairing's exact receipt is the durable copy of the signed manifest. */
export async function sealLocalRestore(conn: Conn, replacement: string) {
  const identity = await restoreLogIdentity(conn);
  if (identity === null) throw new Error('local recovery log missing');
  await requireOpenRestoreLog(conn, identity);
  const { entries } = await readRestoreCut(conn, 'local');
  const manifest: LocalManifestEntry[] = [];
  for (const { entry } of entries) {
    if (entry.provenance !== 'local') throw new Error('invalid local seal cut');
    if (entry.locator.archive !== identity.archiveDigest) continue;
    const member = { id: entry.id, digest: entry.digest };
    manifest.push(
      entry.family === 'egress'
        ? {
          ...member,
          family: 'egress',
          destination: entry.resource,
          unsettled: entry.custody.verdict === null,
        }
        : { ...member, family: entry.family },
    );
  }
  // A rolled-back insert can still advance Turso's implicit rowid allocator.
  await conn.execute(
    'INSERT INTO facade_restore_seal(singleton,replacement) VALUES(1,?)',
    [replacement],
  );
  return restoreSealOf({
    log: identity.id,
    archive: identity.archiveDigest,
    oldBinding: identity.oldBinding,
    last: manifest.at(-1)?.id ?? null,
    digest: manifestDigest(manifest),
    manifest,
  });
}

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
    const local = 'provenance' in entry && entry.provenance === 'local';
    await conn.execute(
      `INSERT INTO facade_restore_entries(ordinal,id,family,resource,locator_json,provenance,digest,dependencies_json,result_json)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      [
        index + 1,
        entry.id,
        entry.family,
        entry.resource,
        canonicalJson(
          local
            ? entry.family === 'room'
              ? { ...entry.locator, room: entry.room }
              : entry.family === 'domain'
              ? { ...entry.locator, receipt: entry.receipt }
              : { ...entry.locator, custody: entry.custody }
            : entry.locator,
        ),
        local ? 'local' : 'archive',
        entry.digest,
        canonicalJson(entry.dependencies),
        'result' in entry && entry.result !== null
          ? canonicalJson(entry.result)
          : null,
      ],
    );
  }
}

/** Reserve before transport, serialized with completion. Same-ID local retry
 * must keep both the exact envelope and any already committed verdict. */
export async function reserveLocalCustody(
  conn: Conn,
  identity: LogIdentity,
  envelope: DispatchEnvelope,
): Promise<LocalCustodyVerdict | null> {
  await requireOpenRestoreLog(conn, identity);
  if (!envelope.txnId.startsWith('restore-' + identity.id + '-')) {
    throw new Error('local custody is outside its transaction namespace');
  }
  const id = localCustodyId(envelope);
  const previous = await readLocalCustody(conn, identity, envelope);
  if (previous !== null) return previous.verdict;
  const custody = { ...envelope, logId: identity.id, verdict: null };
  const input = archiveInput(identity.archiveDigest, 'store/server/data.db', {
    id,
    family: 'egress',
    resource: envelope.destination,
    key: [envelope.txnId],
    bytes: canonicalJson(custody),
  });
  await conn.execute(
    `INSERT INTO facade_restore_entries(id,family,resource,locator_json,provenance,digest,dependencies_json)
     VALUES(?,?,?,?,'local',?,?)`,
    [
      input.id,
      input.family,
      input.resource,
      canonicalJson({ ...input.locator, custody }),
      input.digest,
      canonicalJson(input.dependencies),
    ],
  );
  return null;
}

async function readLocalCustody(
  conn: Conn,
  identity: LogIdentity,
  envelope: DispatchEnvelope,
) {
  const [row] = await conn.query(
    'SELECT * FROM facade_restore_entries WHERE id=?',
    [localCustodyId(envelope)],
  );
  if (!row) return null;
  const entry = decodeRestoreEntry(row);
  if (
    entry.provenance !== 'local' || entry.family !== 'egress' ||
    entry.locator.archive !== identity.archiveDigest ||
    entry.custody.logId !== identity.id || entry.custody.body !== envelope.body
  ) throw new Error('local custody envelope differs');
  return entry.custody;
}

/** The seal wins over a late response; the retained sender then owns an
 * uncertain transaction. Do not revise any signed manifest member. */
export async function finishLocalCustody(
  conn: Conn,
  identity: LogIdentity,
  envelope: DispatchEnvelope,
  verdict: LocalCustodyVerdict,
) {
  if (await localRestoreSealed(conn)) return false;
  await requireOpenRestoreLog(conn, identity);
  const custody = await readLocalCustody(conn, identity, envelope);
  if (!custody) throw new Error('local custody was not reserved');
  if (custody.verdict !== null) {
    if (canonicalJson(custody.verdict) !== canonicalJson(verdict)) {
      throw new Error('local custody verdict differs');
    }
    return true;
  }
  const finished = { ...custody, verdict };
  await conn.execute(
    `UPDATE facade_restore_entries SET locator_json=json_set(locator_json,'$.custody',json(?)),digest=? WHERE id=?`,
    [
      canonicalJson(finished),
      localCustodyDigest(finished),
      localCustodyId(envelope),
    ],
  );
  return true;
}

/** The caller supplies the exact PDU admitted by the room owner. Its signing
 * permit survives the archive read and fences the actual durable commit. */
export async function appendLocalRoomEvent(
  conn: Conn,
  identity: LogIdentity,
  owner: string,
  roomId: string,
  eventId: string,
  event: Omit<LocalRoomFact, 'logId'>,
  admit: CommitCheck,
): Promise<number> {
  await requireOpenRestoreLog(conn, identity);
  const input = archiveInput(identity.archiveDigest, owner, {
    id: `room:${roomId}:${eventId}`,
    family: 'room',
    resource: roomId,
    key: [eventId],
    bytes: canonicalJson(event.pdu),
    dependencies: [
      ...new Set([
        event.createId,
        ...event.pdu.prev_events,
        ...event.pdu.auth_events,
      ]),
    ].map((id) => `room:${roomId}:${id}`),
  });
  const locator = {
    ...input.locator,
    room: { ...event, logId: identity.id },
  };
  conn.admit(admit);
  const [row] = await conn.query(
    `INSERT INTO facade_restore_entries(id,family,resource,locator_json,provenance,digest,dependencies_json)
     VALUES(?,?,?,?,'local',?,?) RETURNING ordinal`,
    [
      input.id,
      input.family,
      input.resource,
      canonicalJson(locator),
      input.digest,
      canonicalJson(input.dependencies),
    ],
  );
  return Number(row.ordinal);
}

/** Use a recovery incarnation, not the archived author's counter: the lost
 * installation may already have allocated dots beyond the backup cut. */
export async function appendLocalReceipt(
  conn: Conn,
  identity: LogIdentity,
  node: string,
  mark: ReceiptMark,
  archived: readonly ReceiptOperation[],
): Promise<number> {
  if (
    mark.receiptType !== 'm.read' || mark.admission.baseline
  ) throw new Error('local recovery receipt binding differs');
  await requireOpenRestoreLog(conn, identity);
  const cut = await readRestoreCut(conn, 'local-receipt');
  const incarnation = 'restore-' + identity.id;
  const history = [...archived];
  for (const { entry } of cut.entries) {
    if (entry.provenance !== 'local' || entry.family !== 'domain') {
      throw new Error('invalid local receipt cut');
    }
    history.push(entry.receipt);
  }
  const ordinal = cut.through + 1;
  const receipt = receiptOperation(mark, {
    source: node,
    incarnation,
    sequence: ordinal,
  }, history);
  const input = archiveInput(identity.archiveDigest, 'store/server/data.db', {
    id: receipt.operationId,
    family: 'domain',
    resource: receipt.stream,
    bytes: canonicalJson(receipt),
    key: ['domain-operation', receipt.operationId],
    dependencies: [
      ...new Set([
        ...mark.eventIds,
        mark.admission.membershipEvent,
        ...(mark.threadId && mark.threadId !== 'main' ? [mark.threadId] : []),
      ]),
    ].map((event) => `room:${mark.roomId}:${event}`),
  });
  await conn.execute(
    `INSERT INTO facade_restore_entries(ordinal,id,family,resource,locator_json,provenance,digest,dependencies_json)
     VALUES(?,?,?,?,?,'local',?,?)`,
    [
      ordinal,
      input.id,
      input.family,
      input.resource,
      canonicalJson({ ...input.locator, receipt }),
      input.digest,
      canonicalJson(input.dependencies),
    ],
  );
  return ordinal;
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
    !deferredResultTransition(String(row.result_json), result)
  ) {
    throw new Error('restore result conflicts with the durable receipt');
  }
  await conn.execute(
    'UPDATE facade_restore_entries SET result_json=? WHERE id=?',
    [value, entry.id],
  );
}

export const RESTORE_OPERATION_PREFIX = 'restore-log:';

export function isRestoreLogRecord(record: LinkRecord): boolean {
  return isRetainedReplayRecord(record) &&
    record.operationId.startsWith(RESTORE_OPERATION_PREFIX);
}

/** Enlisted by the authenticated source ACK in the same server transaction as
 * the exact outgoing result and cut. A receipt-only ACK changes neither. */
export async function recordRestoreAck(
  conn: Conn,
  record: LinkRecord,
  raw: unknown,
) {
  if (!isRestoreLogRecord(record)) return;
  const key = object(object(record.payload).restore);
  const id = text(key.id), digest = text(key.digest);
  const result = object(raw);
  const disposition = result.disposition;
  const retainedDomain = record.type === RETAINED_DOMAIN_CAPABILITY.type &&
    record.version === RETAINED_DOMAIN_CAPABILITY.version &&
    object(object(record.payload).operation);
  const canWait = retainedDomain &&
    (retainedDomain.kind === 'receipt' || isPairedBackupCut(retainedDomain));
  if (
    record.operationId !== RESTORE_OPERATION_PREFIX + id ||
    (disposition !== 'known' && disposition !== 'applied' &&
      disposition !== 'terminal' && disposition !== 'refused' &&
      !(disposition === 'waiting' && canWait)) ||
    !Object.hasOwn(result, 'receipt')
  ) {
    throw new LinkError(
      'LINK_BAD_RECORD',
      'expected exact restore receipt',
      400,
    );
  }
  const final: ReplayResult = { disposition, receipt: result.receipt };
  if (
    record.type === RETAINED_EGRESS_CAPABILITY.type &&
    record.version === RETAINED_EGRESS_CAPABILITY.version
  ) return await recordLocalEgressAck(conn, record, id, digest, final);
  const [head] = await conn.query(
    'SELECT locator_json FROM facade_restore_entries WHERE id=? AND digest=?',
    [id, digest],
  );
  const unit = head && JSON.parse(String(head.locator_json)).unit;
  if (unit === undefined && key.members === undefined) {
    return await recordRestoreResult(conn, { id, digest }, final);
  }
  await recordRestoreUnitAck(conn, id, digest, unit, key.members, final);
}

async function recordLocalEgressAck(
  conn: Conn,
  record: LinkRecord,
  id: string,
  digest: string,
  final: ReplayResult,
) {
  const [row] = await conn.query(
    'SELECT * FROM facade_restore_entries WHERE id=? AND digest=?',
    [id, digest],
  );
  const entry = row && decodeRestoreEntry(row);
  if (
    entry?.provenance !== 'local' || entry.family !== 'egress' ||
    record.stream !== 'retained-egress:' + entry.resource ||
    !await localRestoreSealed(conn)
  ) throw new LinkError('LINK_BAD_RECORD', 'local egress ACK differs', 400);
  if (final.disposition !== 'refused') {
    const exact = localCustodyVerdict(final.receipt);
    if (
      (final.disposition === 'terminal') === ('pdus' in exact) ||
      (entry.custody.verdict !== null &&
        canonicalJson(exact) !== canonicalJson(entry.custody.verdict))
    ) {
      throw new LinkError(
        'LINK_BAD_RECORD',
        'local egress verdict differs',
        400,
      );
    }
  }
  // A refused sealed send must release its old frozen selection too; only
  // the home room replay may create a new obligation for a retained PDU.
  await completeRetainedBatch(conn, entry.custody);
  await recordRestoreResult(conn, entry, final);
}

async function recordRestoreUnitAck(
  conn: Conn,
  id: string,
  digest: string,
  unit: unknown,
  members: unknown,
  final: ReplayResult,
): Promise<void> {
  if (unit !== id || !Array.isArray(members)) {
    throw new LinkError(
      'LINK_BAD_RECORD',
      'restore unit identity differs',
      400,
    );
  }
  const rows = await conn.query(
    "SELECT id,digest FROM facade_restore_entries WHERE json_extract(locator_json,'$.unit')=? ORDER BY ordinal",
    [id],
  );
  const expected = rows.map((row) => ({
    id: String(row.id),
    digest: String(row.digest),
  }));
  if (
    expected[0]?.id !== id || expected[0]?.digest !== digest ||
    canonicalJson(expected) !== canonicalJson(members)
  ) throw new LinkError('LINK_BAD_RECORD', 'restore unit members differ', 400);
  for (const ref of expected) await recordRestoreResult(conn, ref, final);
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
export function nextReplayBatch<T extends ReplayEntry>(
  log: readonly T[],
  family: ReplayFamily,
): T[][] {
  const unresolved = log.filter((entry) =>
    entry.result === null || entry.result.disposition === 'waiting'
  );
  const pending = new Set(unresolved.map((entry) => entry.id));
  const heldResources = new Set<string>();
  const batch: T[][] = [];
  const grouped = new Map<string, T[]>();
  for (const entry of log) {
    if (entry.unit === undefined) continue;
    const members = grouped.get(entry.unit) ?? [];
    if (!members.length) grouped.set(entry.unit, members);
    members.push(entry);
  }
  for (const entry of unresolved) {
    if (entry.family !== family || heldResources.has(entry.resource)) continue;
    heldResources.add(entry.resource);
    const unit = entry.unit === undefined ? [entry] : grouped.get(entry.unit)!;
    const together = new Set(unit.map((member) => member.id));
    if (
      unit.some((member) =>
        member.family !== family || member.resource !== entry.resource ||
        !pending.has(member.id) || member.dependencies.some((dependency) =>
          pending.has(dependency) && !together.has(dependency)
        )
      )
    ) {
      continue;
    }
    batch.push(unit);
  }
  return batch;
}
function restoreEntryColumns(provenance: string) {
  return `
  ordinal INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  family TEXT NOT NULL,
  resource TEXT NOT NULL,
  locator_json TEXT NOT NULL,
  provenance TEXT NOT NULL CHECK(${provenance}),
  digest TEXT NOT NULL,
  dependencies_json TEXT NOT NULL,
  result_json TEXT`;
}

const LOCAL_RESTORE_ENTRY_COLUMNS = restoreEntryColumns(
  "provenance IN ('archive','local')",
);
const RESTORE_LOG_HEADER_SQL = `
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
`;

export const ARCHIVE_RESTORE_LOG_SQL = RESTORE_LOG_HEADER_SQL + `
CREATE TABLE facade_restore_entries(${
  restoreEntryColumns("provenance='archive'")
});
`;

export const RESTORE_LOG_SQL = RESTORE_LOG_HEADER_SQL + `
CREATE TABLE facade_restore_entries(${LOCAL_RESTORE_ENTRY_COLUMNS});
`;

export async function allowLocalRestoreEntries(conn: Conn): Promise<void> {
  // Installing the final table directly keeps native table rename from
  // reserializing unrelated triggers in the schema catalog.
  await conn.exec(`
    CREATE TABLE facade_restore_entries_v80(${LOCAL_RESTORE_ENTRY_COLUMNS});
    INSERT INTO facade_restore_entries_v80 SELECT * FROM facade_restore_entries;
    DROP TABLE facade_restore_entries;
    CREATE TABLE facade_restore_entries(${LOCAL_RESTORE_ENTRY_COLUMNS});
    INSERT INTO facade_restore_entries SELECT * FROM facade_restore_entries_v80;
    DROP TABLE facade_restore_entries_v80;
  `);
}

export const RESTORE_BINDINGS_SQL = `
CREATE TABLE facade_restore_bindings(
  replacement TEXT PRIMARY KEY,
  archive TEXT NOT NULL,
  retired TEXT NOT NULL,
  old_binding TEXT NOT NULL
);
`;

export const RESTORE_SEAL_SQL = `
CREATE TABLE facade_restore_seal(
  singleton INTEGER PRIMARY KEY DEFAULT 1 CHECK(singleton=1),
  replacement TEXT NOT NULL UNIQUE
);
`;

export const RESTORE_INHERITED_BINDINGS_SQL = `
CREATE TABLE facade_restore_inherited_bindings(
  replacement TEXT NOT NULL,
  archive TEXT NOT NULL,
  retired TEXT NOT NULL,
  old_binding TEXT NOT NULL,
  PRIMARY KEY(replacement,archive),
  UNIQUE(replacement,retired)
);
`;
