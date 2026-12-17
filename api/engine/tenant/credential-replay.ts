import { canonicalJson } from '#engine/canonical.ts';
import type { ArchiveFact, ReplayResult } from '#engine/facade/restore-log.ts';
import { scan } from '#engine/backup/checks.ts';
import type { Conn } from '#engine/store/db.ts';
import type { Row } from '#engine/store/ffi.ts';
import type { CapturedQuery } from '#engine/store/inspect.ts';
import type { ErasureCut } from '#engine/room/state.ts';
import {
  type AuthorityFact,
  installSessionAuthority,
  retainArchivedDeletionCreation,
  validateSessionAuthority,
} from './session-authority.ts';

export type CredentialInput = {
  localpart: string;
  table: 'authority_facts' | 'session_authority';
  key: string;
  bytes: string;
};

type CredentialProof = CredentialInput & {
  revocation?: AuthorityFact;
  creation?: AuthorityFact;
};

export function credentialEntryId(
  input: Pick<CredentialInput, 'table' | 'key'>,
) {
  return 'credential:' + input.table + ':' + input.key;
}

function credentialFact(
  server: string,
  input: CredentialInput,
): ArchiveFact {
  return {
    id: credentialEntryId(input),
    family: 'credential',
    resource: 'authority:@' + input.localpart + ':' + server,
    key: [input.table, input.key, input.localpart],
    bytes: input.bytes,
  };
}

function revocationFromRow(row: Row): AuthorityFact {
  const fact = JSON.parse(String(row.payload)) as AuthorityFact;
  const localpart = String(row.localpart);
  validateSessionAuthority(localpart, { facts: [fact], sessions: [] }, {
    sources: [{ node: String(row.node), incarnation: String(row.incarnation) }],
  });
  if (
    fact.id !== row.id || fact.kind !== row.kind ||
    fact.seq !== Number(row.seq) ||
    fact.kind === 'device' || canonicalJson(fact) !== row.payload
  ) throw new Error('archived revocation differs from native identity');
  return fact;
}

export async function archivedCredentialFacts(
  db: CapturedQuery,
  server: string,
  node: string,
  incarnation: string,
) {
  const entries: ArchiveFact[] = [];
  // seq is the original fact order. A session row has no issuance dot or
  // observed auth revision. It is a refusal candidate, never a replayed grant.
  let after = 0;
  for (;;) {
    const rows = await db.query(
      "SELECT * FROM authority_facts WHERE node=? AND incarnation=? AND seq>? AND kind IN ('barrier','revoke','delete','deactivate') ORDER BY seq LIMIT 256",
      [node, incarnation, after],
    );
    if (!rows.length) break;
    for (const row of rows) {
      const fact = revocationFromRow(row);
      after = fact.seq;
      entries.push(credentialFact(server, {
        localpart: fact.localpart,
        table: 'authority_facts',
        key: fact.id,
        bytes: String(row.payload),
      }));
    }
  }
  for await (
    const row of scan(
      db,
      'session_authority',
      '*',
      'node=? AND incarnation=?',
      [
        node,
        incarnation,
      ],
    )
  ) {
    const { audit_rowid: _, ...session } = row;
    entries.push(credentialFact(server, {
      localpart: String(row.localpart),
      table: 'session_authority',
      key: String(row.hash),
      bytes: canonicalJson(session),
    }));
  }
  return entries;
}

export async function readArchivedCredential(
  db: CapturedQuery,
  node: string,
  incarnation: string,
  table: CredentialInput['table'],
  key: string,
  localpart: string,
): Promise<CredentialProof | null> {
  if (table === 'session_authority') {
    const [row] = await db.query(
      'SELECT * FROM session_authority WHERE hash=? AND localpart=? AND node=? AND incarnation=?',
      [key, localpart, node, incarnation],
    );
    return row ? { localpart, table, key, bytes: canonicalJson(row) } : null;
  }
  const [row] = await db.query(
    "SELECT * FROM authority_facts WHERE id=? AND localpart=? AND node=? AND incarnation=? AND kind IN ('barrier','revoke','delete','deactivate')",
    [key, localpart, node, incarnation],
  );
  if (!row) return null;
  const revocation = revocationFromRow(row);
  let creation: AuthorityFact | undefined;
  if (revocation.kind === 'delete') {
    const [target] = await db.query(
      "SELECT payload FROM authority_facts WHERE id=? AND localpart=? AND kind='device'",
      [revocation.target!, localpart],
    );
    if (!target) return null;
    creation = JSON.parse(String(target.payload)) as AuthorityFact;
    validateSessionAuthority(localpart, {
      facts: [creation, revocation],
      sessions: [],
    }, {
      complete: true,
    });
  }
  return {
    localpart,
    table,
    key,
    bytes: String(row.payload),
    revocation,
    creation,
  };
}

export async function reconcileArchivedCredential(
  conn: Conn,
  proof: CredentialProof | null,
  bytes: string,
  erasureCuts?: Record<string, ErasureCut>,
): Promise<ReplayResult> {
  if (!proof || proof.bytes !== bytes) {
    return {
      disposition: 'refused',
      receipt: { reason: 'no exact bound archive credential fact' },
    };
  }
  const revocation = proof.revocation;
  if (!revocation) {
    return {
      disposition: 'refused',
      receipt: { reason: 'revision not provable' },
    };
  }
  const [held] = await conn.query(
    'SELECT payload FROM authority_facts WHERE id=?',
    [revocation.id],
  );
  if (held) {
    return held.payload === bytes
      ? { disposition: 'known', receipt: { id: revocation.id } }
      : {
        disposition: 'refused',
        receipt: { reason: 'changed credential fact' },
      };
  }
  if (
    proof.creation &&
    !await retainArchivedDeletionCreation(conn, revocation, proof.creation)
  ) {
    return {
      disposition: 'refused',
      receipt: { reason: 'credential device creation differs' },
    };
  }
  await installSessionAuthority(
    conn,
    proof.localpart,
    { facts: [revocation], sessions: [] },
    erasureCuts,
    { retiredEdgeIncarnations: [revocation.incarnation] },
  );
  return { disposition: 'applied', receipt: { id: revocation.id } };
}
