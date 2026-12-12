import type { Conn } from '#engine/store/db.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import {
  importRegisterOperation,
  type RegisterOperation,
  registerOperationFromRow,
  writeRegister,
} from '#engine/facade/registers.ts';
import type { DomainHistoryProof } from '#engine/facade/domain-control.ts';
import {
  deferRestoreResult,
  settleDeferredRestoreResult,
} from '#engine/facade/deferred-results.ts';
import type { LinkRecord } from '#engine/facade/protocol.ts';
import {
  type AuthorityIdentity,
  tenantAuthority,
} from './session-authority.ts';
import { requireTenantDomainSource } from './domain-source.ts';
import {
  accountSession,
  EMPTY_BACKUP_BYTES,
  forgetBackupEntries,
} from './backup-accounting.ts';
import {
  backupHash,
  type DigestChange,
  resetBackupDigest,
  updateBackupDigest,
} from './backup-digest.ts';
import { type Json, object } from './e2ee.ts';
import { nextCounter } from './accountdata.ts';

export const BACKUP_DELTA_KIND = 'backup-delta';
const DEFERRED_BACKUP_CUT = 'backup-cut';
export const BACKUP_DELTA_SQL = `
ALTER TABLE users ADD COLUMN paired_backup INTEGER NOT NULL DEFAULT 0;
ALTER TABLE backup_versions ADD COLUMN home_cut INTEGER NOT NULL DEFAULT 0;
ALTER TABLE backup_versions ADD COLUMN edge_cut INTEGER NOT NULL DEFAULT 0;
ALTER TABLE backup_sessions ADD COLUMN winner_home INTEGER NOT NULL DEFAULT 0;
ALTER TABLE backup_sessions ADD COLUMN winner_edge INTEGER NOT NULL DEFAULT 0;
ALTER TABLE backup_sessions ADD COLUMN winner_source TEXT;
CREATE TABLE backup_delete_scopes(
  localpart TEXT NOT NULL, version_no INTEGER NOT NULL, scope TEXT NOT NULL,
  home_cut INTEGER NOT NULL, PRIMARY KEY(localpart,version_no,scope)
);
CREATE TABLE backup_delta_exports(
  localpart TEXT NOT NULL, position INTEGER NOT NULL, operation_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY(localpart,position)
);
`;

export type BackupSession = {
  first_message_index: number;
  forwarded_count: number;
  is_verified: boolean;
  session_data: Json;
};
export type BackupEntry = {
  room: string;
  session: string;
  data: BackupSession;
};
type Owner = 'home' | 'edge';
type Cut = { home: number; edge: number };
type BackupScope = [string?, string?];
type Metadata = { algorithm: string; auth_data: Json; deleted: boolean };
type Delta = {
  cut: Cut;
  legacy: string | null;
  identity: string;
  sessions: string[];
  metadata: Metadata | null;
  deleteScope: BackupScope | null;
  count: number;
  etag: string;
};
type Version = {
  algorithm: string;
  auth_data: string;
  deleted: number;
  home_cut: number;
  edge_cut: number;
  publication_id: string | null;
  key_digest: string | null;
  session_count: number;
};

function invalid(): never {
  throw new Error('invalid paired backup fact');
}
export function validateBackupSession(
  input: unknown,
): BackupSession {
  const body = object(input, 'session');
  for (const field of ['first_message_index', 'forwarded_count']) {
    if (!Number.isSafeInteger(body[field]) || Number(body[field]) < 0) {
      throw new MatrixError(
        400,
        'M_INVALID_PARAM',
        field + ' must be a nonnegative integer',
      );
    }
  }
  if (typeof body.is_verified !== 'boolean') {
    throw new MatrixError(
      400,
      'M_INVALID_PARAM',
      'is_verified must be a boolean',
    );
  }
  return {
    first_message_index: Number(body.first_message_index),
    forwarded_count: Number(body.forwarded_count),
    is_verified: body.is_verified,
    session_data: object(body.session_data, 'session_data'),
  };
}

// The spec compares each lower-priority field only after a tie above it.
export function backupQuality(a: BackupSession, b: BackupSession): number {
  return Number(a.is_verified) - Number(b.is_verified) ||
    b.first_message_index - a.first_message_index ||
    b.forwarded_count - a.forwarded_count;
}

const deltaKey = (
  user: string,
  version: number,
  owner: Owner,
  sequence: number,
) => [BACKUP_DELTA_KIND, user, String(version), owner, sequence] as const;
const recorded = (conn: Conn, key: readonly unknown[]) =>
  conn.query('SELECT * FROM domain_operations WHERE semantic_key=?', [
    JSON.stringify(key),
  ]);

async function versionRow(conn: Conn, user: string, version: number) {
  const [row] = await conn.query(
    'SELECT algorithm,auth_data,deleted,home_cut,edge_cut,publication_id,key_digest,session_count FROM backup_versions WHERE localpart=? AND version_no=?',
    [user, version],
  );
  return row as Version | undefined;
}
const heldCut = (row?: Version): Cut => ({
  home: row?.home_cut ?? 0,
  edge: row?.edge_cut ?? 0,
});
const metadataOf = (row: Version): Metadata => ({
  algorithm: row.algorithm,
  auth_data: JSON.parse(row.auth_data),
  deleted: row.deleted === 1,
});
const identityOf = (meta: Metadata) =>
  backupHash([meta.algorithm, meta.auth_data.public_key ?? null]);
const digestPattern = /^[a-f0-9]{64}$/;

async function retainPublication(
  conn: Conn,
  user: string,
  operationId: string,
) {
  const position = await nextCounter(conn, 'backup-delta:' + user);
  await conn.execute(
    'INSERT INTO backup_delta_exports(localpart,position,operation_id) VALUES(?,?,?)',
    [user, position, operationId],
  );
}

async function authorFact(
  conn: Conn,
  user: string,
  source: { source: string; incarnation: string },
  key: readonly unknown[],
  payload: unknown,
) {
  const { operation } = await writeRegister(
    conn,
    source,
    JSON.stringify(key),
    BACKUP_DELTA_KIND,
    JSON.stringify(payload),
  );
  await retainPublication(conn, user, operation.operationId);
  return operation.operationId;
}

export async function pairedBackupEnabled(conn: Conn, user: string) {
  const [row] = await conn.query(
    'SELECT paired_backup FROM users WHERE localpart=?',
    [user],
  );
  return row?.paired_backup === 1;
}

/** Only a signed, complete home bootstrap can enable the facade writer. */
export async function enablePairedBackupWriter(conn: Conn, user: string) {
  await conn.execute(
    'UPDATE users SET paired_backup=1 WHERE localpart=? AND paired_backup=0 AND deactivated=0',
    [user],
  );
}

export async function activatePairedBackup(conn: Conn, user: string) {
  const authority = await tenantAuthority(conn);
  if (authority?.node !== 'home') {
    throw new Error('backup activation requires home');
  }
  if (await pairedBackupEnabled(conn, user)) return;
  const [account] = await conn.query(
    'SELECT deactivated FROM users WHERE localpart=?',
    [user],
  );
  if (!account || account.deactivated === 1) return;
  const versions = await conn.query(
    'SELECT version_no FROM backup_versions WHERE localpart=? ORDER BY version_no',
    [user],
  );
  for (const row of versions) {
    await publishPairedBackup(conn, authority, user, Number(row.version_no));
  }
  await enablePairedBackupWriter(conn, user);
}

export async function currentPairedBackup(
  conn: Conn,
  user: string,
  version: number,
) {
  return !!(await versionRow(conn, user, version))?.home_cut;
}

async function* versionKeys(
  conn: Conn,
  user: string,
  version: number,
): AsyncGenerator<DigestChange> {
  let after: [string, string] = ['', ''];
  for (;;) {
    const rows = await conn.query(
      'SELECT room_id,session_id,payload FROM backup_sessions WHERE localpart=? AND version_no=? AND (room_id,session_id) > (?,?) ORDER BY room_id,session_id LIMIT 32',
      [user, version, ...after],
    );
    if (!rows.length) return;
    for (const row of rows) {
      after = [String(row.room_id), String(row.session_id)];
      yield { room: after[0], session: after[1], payload: String(row.payload) };
    }
  }
}

async function winnerAt(
  conn: Conn,
  user: string,
  version: number,
  entry: BackupEntry,
) {
  const [row] = await conn.query(
    'SELECT payload,winner_home,winner_edge,winner_source FROM backup_sessions WHERE localpart=? AND version_no=? AND room_id=? AND session_id=?',
    [user, version, entry.room, entry.session],
  );
  return row;
}

async function applySessions(
  conn: Conn,
  user: string,
  version: number,
  cut: Cut,
  source: string,
  updates: BackupEntry[],
) {
  const changes: DigestChange[] = [];
  for (const entry of updates) {
    if (source !== 'home') {
      const [tombstone] = await conn.query(
        'SELECT MAX(home_cut) AS cut FROM backup_delete_scopes WHERE localpart=? AND version_no=? AND scope IN (?,?,?)',
        [
          user,
          version,
          '[]',
          JSON.stringify([entry.room]),
          JSON.stringify([entry.room, entry.session]),
        ],
      );
      if (cut.home < Number(tombstone.cut ?? 0)) continue;
    }
    const previous = await winnerAt(conn, user, version, entry);
    const payload = JSON.stringify(entry.data);
    if (previous) {
      const quality = backupQuality(
        entry.data,
        JSON.parse(String(previous.payload)),
      );
      if (quality < 0) continue;
      if (quality === 0) {
        // Equal-quality causal replacements never win. Only concurrent dots
        // can tie; use the journal's stable source ordering, not receipt time.
        if (
          !previous.winner_source || previous.winner_source === source ||
          cut.home >= Number(previous.winner_home) &&
            cut.edge >= Number(previous.winner_edge) ||
          cut.home <= Number(previous.winner_home) &&
            cut.edge <= Number(previous.winner_edge) ||
          source < String(previous.winner_source)
        ) continue;
      }
    }
    await conn.execute(
      'INSERT INTO backup_sessions(localpart,version_no,room_id,session_id,payload,winner_home,winner_edge,winner_source) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(localpart,version_no,room_id,session_id) DO UPDATE SET payload=excluded.payload,winner_home=excluded.winner_home,winner_edge=excluded.winner_edge,winner_source=excluded.winner_source',
      [
        user,
        version,
        entry.room,
        entry.session,
        payload,
        cut.home,
        cut.edge,
        source,
      ],
    );
    await accountSession(
      conn,
      user,
      version,
      entry.room,
      entry.session,
      payload,
      previous ? String(previous.payload) : undefined,
    );
    changes.push({ ...entry, payload });
  }
  if (changes.length) await updateBackupDigest(conn, user, version, changes);
}

async function applyScope(
  conn: Conn,
  user: string,
  version: number,
  home: number,
  scope: BackupScope,
) {
  const [room, session] = scope;
  await conn.execute(
    'INSERT INTO backup_delete_scopes(localpart,version_no,scope,home_cut) VALUES(?,?,?,?) ON CONFLICT(localpart,version_no,scope) DO UPDATE SET home_cut=excluded.home_cut',
    [user, version, JSON.stringify(scope), home],
  );
  if (room === undefined) {
    await resetBackupDigest(conn, user, version);
  } else {
    const rows = await conn.query(
      'SELECT room_id,session_id FROM backup_sessions WHERE localpart=? AND version_no=? AND room_id=?' +
        (session === undefined ? '' : ' AND session_id=?'),
      [user, version, room, ...(session === undefined ? [] : [session])],
    );
    if (rows.length) {
      await updateBackupDigest(
        conn,
        user,
        version,
        rows.map((row) => ({
          room,
          session: String(row.session_id),
          payload: null,
        })),
      );
    }
  }
  await forgetBackupEntries(conn, user, version, room, session);
}

async function applyDelta(
  conn: Conn,
  user: string,
  version: number,
  owner: Owner,
  source: string,
  delta: Delta,
  updates: BackupEntry[],
  previous?: Version,
) {
  if (delta.metadata) {
    const { algorithm, auth_data, deleted } = delta.metadata;
    await conn.execute(
      'INSERT INTO backup_versions(localpart,version_no,algorithm,auth_data,etag,deleted,session_count,restore_bytes) VALUES(?,?,?,?,0,?,0,?) ON CONFLICT(localpart,version_no) DO UPDATE SET algorithm=excluded.algorithm,auth_data=excluded.auth_data,deleted=excluded.deleted',
      [
        user,
        version,
        algorithm,
        JSON.stringify(auth_data),
        Number(deleted),
        EMPTY_BACKUP_BYTES,
      ],
    );
    if (deleted) {
      await clearPairedKeys(conn, user, version);
      await forgetBackupEntries(conn, user, version);
    } else if (!previous?.home_cut) {
      // One-time upgrade: seed the digest from the complete legacy cut.
      await updateBackupDigest(
        conn,
        user,
        version,
        versionKeys(conn, user, version),
      );
    }
  }
  if (delta.deleteScope !== null) {
    await applyScope(conn, user, version, delta.cut.home, delta.deleteScope);
  }
  if (!(delta.metadata?.deleted ?? previous?.deleted === 1)) {
    await applySessions(conn, user, version, delta.cut, source, updates);
  }
  await conn.execute(
    `UPDATE backup_versions SET ${owner}_cut=? WHERE localpart=? AND version_no=?`,
    [delta.cut[owner], user, version],
  );
}

export async function clearPairedKeys(
  conn: Conn,
  user: string,
  version?: number,
) {
  await resetBackupDigest(conn, user, version);
  await conn.execute(
    'DELETE FROM backup_delete_scopes WHERE localpart=?' +
      (version === undefined ? '' : ' AND version_no=?'),
    version === undefined ? [user] : [user, version],
  );
}

export async function publishPairedBackup(
  conn: Conn,
  authority: AuthorityIdentity,
  user: string,
  version: number,
  uploads: BackupEntry[] = [],
  deleteScope: BackupScope | null = null,
) {
  const previous = await versionRow(conn, user, version);
  if (!previous) throw new Error('backup version unavailable');
  const owner = authority.node === 'home' ? 'home' : 'edge';
  const cut = heldCut(previous);
  cut[owner]++;
  const source = { source: authority.node, incarnation: authority.incarnation };
  const key = deltaKey(user, version, owner, cut[owner]);
  const metadata = metadataOf(previous);
  const changed: BackupEntry[] = [];
  for (const entry of uploads) {
    const earlier = await winnerAt(conn, user, version, entry);
    if (
      !earlier ||
      backupQuality(entry.data, JSON.parse(String(earlier.payload))) > 0
    ) changed.push(entry);
  }
  // Uploads do not advance a cut unless at least one value improved.
  if (uploads.length && !changed.length) {
    return { count: previous.session_count, etag: previous.key_digest! };
  }
  const delta: Delta = {
    cut,
    legacy: owner === 'home' && cut.home === 1 ? previous.publication_id : null,
    identity: identityOf(metadata),
    sessions: [],
    metadata: owner === 'home' ? metadata : null,
    deleteScope,
    count: 0,
    etag: '',
  };
  for (const entry of changed) {
    delta.sessions.push(
      await authorFact(
        conn,
        user,
        source,
        [...key, entry.room, entry.session],
        { identity: delta.identity, data: entry.data },
      ),
    );
  }
  await applyDelta(
    conn,
    user,
    version,
    owner,
    source.source,
    delta,
    changed,
    previous,
  );
  const after = (await versionRow(conn, user, version))!;
  delta.count = after.session_count;
  delta.etag = after.key_digest!;
  await authorFact(conn, user, source, key, delta);
  return { count: delta.count, etag: delta.etag };
}

function position(op: RegisterOperation, authority: AuthorityIdentity) {
  let key: unknown;
  let raw: unknown;
  try {
    key = JSON.parse(op.semanticKey);
    raw = JSON.parse(op.payload);
  } catch {
    invalid();
  }
  const [kind, user, ver, owner, sequence, room, session] = Array.isArray(key)
    ? key
    : [];
  if (
    op.kind !== BACKUP_DELTA_KIND || kind !== op.kind ||
    typeof user !== 'string' || !user ||
    typeof ver !== 'string' || !/^[1-9][0-9]*$/.test(ver) ||
    !Number.isSafeInteger(Number(ver)) ||
    (owner !== 'home' && owner !== 'edge') ||
    op.source !== (owner === 'home' ? 'home' : authority.edgeNode) ||
    !Number.isSafeInteger(sequence) || sequence < 1 || op.sequence !== 1 ||
    op.context.length ||
    !Array.isArray(key) ||
    (key.length !== 5 &&
      (key.length !== 7 || typeof room !== 'string' || !room ||
        typeof session !== 'string' || !session))
  ) invalid();
  return {
    user,
    version: Number(ver),
    owner: owner as Owner,
    sequence: Number(sequence),
    room: room as string | undefined,
    session: session as string | undefined,
    body: object(raw, 'paired backup fact'),
  };
}

function readDelta(body: Json, owner: Owner, sequence: number): Delta {
  const cut = object(body.cut, 'backup cut');
  if (
    !Number.isSafeInteger(cut.home) || Number(cut.home) < 1 ||
    !Number.isSafeInteger(cut.edge) || Number(cut.edge) < 0 ||
    cut[owner] !== sequence ||
    !Number.isSafeInteger(body.count) || Number(body.count) < 0 ||
    typeof body.etag !== 'string' || !digestPattern.test(body.etag) ||
    typeof body.identity !== 'string' || !digestPattern.test(body.identity) ||
    !Array.isArray(body.sessions) ||
    body.sessions.some((id) => typeof id !== 'string' || !id) ||
    new Set(body.sessions).size !== body.sessions.length ||
    (body.legacy !== null &&
      (owner !== 'home' || sequence !== 1 ||
        typeof body.legacy !== 'string')) ||
    (body.deleteScope !== null &&
      (owner !== 'home' || !Array.isArray(body.deleteScope) ||
        body.deleteScope.length > 2 ||
        body.deleteScope.some((id) => typeof id !== 'string' || !id)))
  ) invalid();
  if (owner === 'home') {
    const metadata = object(body.metadata, 'backup metadata');
    object(metadata.auth_data, 'backup auth_data');
    if (
      typeof metadata.algorithm !== 'string' || !metadata.algorithm ||
      typeof metadata.deleted !== 'boolean' ||
      (metadata.deleted &&
        (Object.keys(metadata.auth_data as Json).length || body.count !== 0 ||
          body.sessions.length || body.deleteScope !== null)) ||
      body.identity !== identityOf(metadata as Metadata)
    ) invalid();
  } else if (body.metadata !== null || !body.sessions.length) invalid();
  return body as unknown as Delta;
}

async function selected(conn: Conn, key: readonly unknown[]) {
  const rows = await recorded(conn, key);
  if (rows.length > 1) throw new Error('backup cut divergence');
  return rows[0] ? registerOperationFromRow(rows[0]) : undefined;
}

export async function drainPairedBackup(
  conn: Conn,
  authority: AuthorityIdentity,
  user: string,
  version: number,
) {
  for (;;) {
    let progressed = false;
    for (const owner of ['home', 'edge'] as const) {
      const previous = await versionRow(conn, user, version);
      const held = heldCut(previous);
      const key = deltaKey(user, version, owner, held[owner] + 1);
      const operation = await selected(conn, key);
      if (!operation) continue;
      const delta = readDelta(
        position(operation, authority).body,
        owner,
        key[4],
      );
      if (
        delta.cut.home > held.home + Number(owner === 'home') ||
        delta.cut.edge > held.edge + Number(owner === 'edge')
      ) continue;
      if (
        owner === 'home' && key[4] === 1 &&
        (previous?.publication_id ?? null) !== delta.legacy
      ) continue;
      if (owner === 'edge') {
        const observed = await selected(
          conn,
          deltaKey(user, version, 'home', delta.cut.home),
        );
        if (
          !observed ||
          delta.identity !==
            readDelta(
              position(observed, authority).body,
              'home',
              delta.cut.home,
            ).identity
        ) invalid();
      }
      if (previous?.deleted === 1 && delta.metadata?.deleted === false) {
        invalid();
      }
      const rows: BackupEntry[] = [];
      for (const id of delta.sessions) {
        const [row] = await conn.query(
          'SELECT * FROM domain_operations WHERE operation_id=?',
          [id],
        );
        if (!row) break;
        const fact = registerOperationFromRow(row);
        const entry = position(fact, authority);
        if (
          !entry.room || !entry.session || entry.user !== user ||
          entry.version !== version || entry.owner !== owner ||
          entry.sequence !== key[4] || entry.body.identity !== delta.identity ||
          fact.incarnation !== operation.incarnation
        ) invalid();
        rows.push({
          room: entry.room,
          session: entry.session,
          data: validateBackupSession(entry.body.data),
        });
      }
      if (rows.length !== delta.sessions.length) continue;
      await applyDelta(
        conn,
        user,
        version,
        owner,
        operation.source,
        delta,
        rows,
        previous,
      );
      await settleAppliedBackupCut(conn, operation);
      progressed = true;
    }
    if (!progressed) return;
  }
}

async function settleAppliedBackupCut(
  conn: Conn,
  operation: RegisterOperation,
) {
  const { operationId, payloadHash } = operation;
  await settleDeferredRestoreResult(conn, DEFERRED_BACKUP_CUT, operationId, {
    disposition: 'applied',
    receipt: { operationId, payloadHash },
  }, function nextBackupSettlement() {
    return nextCounter(conn, 'backup-cut-deferred-result');
  });
}

export async function backupCutProjected(
  conn: Conn,
  operation: RegisterOperation,
) {
  const authority = await tenantAuthority(conn);
  if (!authority) invalid();
  const { user, version, owner, sequence } = position(operation, authority);
  return heldCut(await versionRow(conn, user, version))[owner] >= sequence;
}

export async function deferBackupCut(
  conn: Conn,
  operation: RegisterOperation,
  peer: string,
  record: LinkRecord,
) {
  await deferRestoreResult(
    conn,
    peer,
    record,
    DEFERRED_BACKUP_CUT,
    operation.operationId,
  );
}

export async function importPairedBackup(
  conn: Conn,
  operation: RegisterOperation,
  history?: DomainHistoryProof,
) {
  const authority = await tenantAuthority(conn);
  if (!authority) invalid();
  const pos = position(operation, authority);
  await requireTenantDomainSource(conn, operation, pos.user, history);
  if (pos.room === undefined) readDelta(pos.body, pos.owner, pos.sequence);
  else {
    if (
      typeof pos.body.identity !== 'string' ||
      !digestPattern.test(pos.body.identity)
    ) invalid();
    validateBackupSession(pos.body.data);
  }
  const [account] = await conn.query(
    'SELECT deactivated FROM users WHERE localpart=?',
    [pos.user],
  );
  if (!account) throw new Error('backup account unavailable');
  if ((await importRegisterOperation(conn, operation)).inserted) {
    await retainPublication(conn, pos.user, operation.operationId);
  }
  if (account.deactivated !== 1) {
    await drainPairedBackup(conn, authority, pos.user, pos.version);
  }
}
