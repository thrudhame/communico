// Restore authors are namespaces subordinate to a pairing, not enrolled nodes.
// This registry is shared by server and tenant transaction owners. Retired
// entries remain valid for recovering their exact archived semantic facts.
import { canonicalJson } from '#engine/canonical.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';
import type { Conn } from '#engine/store/db.ts';
import type { NodeIdentity } from './identity.ts';
import type { Grant, Signed } from './pairing.ts';
import { LinkError, object, text } from './protocol.ts';

export const RESTORE_AUTHORS_SQL = `
CREATE TABLE facade_restore_authors(
  pairing TEXT NOT NULL, epoch TEXT NOT NULL, incarnation TEXT NOT NULL,
  node TEXT NOT NULL, enrolled_incarnation TEXT NOT NULL,
  grant_revision INTEGER NOT NULL, proof_json TEXT NOT NULL,
  activation_order INTEGER,
  PRIMARY KEY(pairing,epoch), UNIQUE(pairing,incarnation)
);
CREATE TABLE facade_restore_active(
  pairing TEXT PRIMARY KEY NOT NULL, epoch TEXT NOT NULL
);
`;

export type RestoreAuthor = {
  kind: 'facade-restore-author';
  server: string;
  pairing: string;
  grantRevision: number;
  node: string;
  enrolledIncarnation: string;
  epoch: string;
  incarnation: string;
};

/** The same generation key selects separate home and facade stream families. */
export type RestoreGeneration = Pick<RestoreAuthor, 'epoch' | 'incarnation'>;

type Query = Pick<Conn, 'query'>;

function mismatch(): never {
  throw new LinkError(
    'LINK_IDENTITY_MISMATCH',
    'restore author does not match enrolled authority',
    403,
  );
}

function authorFor(grant: Grant, epoch: string): RestoreAuthor {
  if (!/^[0-9a-f]{32}$/.test(epoch)) mismatch();
  const { context, incarnation } = grant.body.transcript.body;
  return {
    kind: 'facade-restore-author',
    server: context.server,
    pairing: context.id,
    grantRevision: grant.body.revision,
    node: context.node,
    enrolledIncarnation: incarnation,
    epoch,
    incarnation: 'restore-' + epoch,
  };
}

/** Only the enrolled facade key can mint a namespace, including offline. */
export class RestoreAuthorProof {
  private constructor(private readonly encoded: string) {}

  static async sign(grant: Grant, epoch: string, node: NodeIdentity) {
    const body = authorFor(grant, epoch);
    if (
      body.server !== node.server || body.node !== node.node ||
      body.enrolledIncarnation !== node.incarnation ||
      grant.body.transcript.body.key.publicKey !== node.publicKey
    ) mismatch();
    const signature = await node.signer().sign(canonicalJson(body));
    return await this.verify(grant, { body, signature });
  }

  static async verify(grant: Grant, raw: unknown) {
    const proof = object(raw);
    const body = authorFor(grant, text(object(proof.body).epoch));
    const signature = text(proof.signature);
    if (canonicalJson(proof.body) !== canonicalJson(body)) mismatch();
    const key = grant.body.transcript.body.key.publicKey;
    if (
      !await crypto.subtle.verify(
        'Ed25519',
        await importPublicKeyFromRaw(matrixBase64(key, 32)),
        matrixBase64(signature, 64),
        new TextEncoder().encode(canonicalJson(body)),
      )
    ) mismatch();
    return new RestoreAuthorProof(canonicalJson({ body, signature }));
  }

  get signed(): Signed<RestoreAuthor> {
    return JSON.parse(this.encoded);
  }

  /** Call alongside the owner's current grant check, in its transaction. */
  async retain(conn: Conn): Promise<void> {
    const { body } = this.signed;
    const [held] = await conn.query(
      'SELECT proof_json FROM facade_restore_authors WHERE pairing=? AND epoch=?',
      [body.pairing, body.epoch],
    );
    if (held) {
      if (held.proof_json !== this.encoded) mismatch();
      return;
    }
    await conn.execute(
      'INSERT INTO facade_restore_authors(pairing,epoch,incarnation,node,enrolled_incarnation,grant_revision,proof_json) VALUES(?,?,?,?,?,?,?)',
      [
        body.pairing,
        body.epoch,
        body.incarnation,
        body.node,
        body.enrolledIncarnation,
        body.grantRevision,
        this.encoded,
      ],
    );
  }
}

export async function activeRestoreAuthor(conn: Query, pairing: string) {
  const [held] = await conn.query(
    'SELECT a.proof_json FROM facade_restore_active s JOIN facade_restore_authors a ON a.pairing=s.pairing AND a.epoch=s.epoch WHERE s.pairing=?',
    [pairing],
  );
  return held
    ? JSON.parse(String(held.proof_json)) as Signed<RestoreAuthor>
    : null;
}

/** A home-owned projection starts a new transport baseline at restore, but
 * its owner, grant, and semantic operation identities do not change. */
export async function homeGeneration(conn: Query, pairing: string) {
  return (await activeRestoreAuthor(conn, pairing))?.body.incarnation ??
    pairing;
}

export async function homeJournalSourceMatches(
  conn: Query,
  pairing: string,
  record: { source: string; incarnation: string },
) {
  return record.source === 'home' &&
    record.incarnation === await homeGeneration(conn, pairing);
}

export async function assertRestoreEpoch(
  conn: Query,
  pairing: string,
  epoch: string | undefined,
) {
  const [active] = await conn.query(
    'SELECT epoch FROM facade_restore_active WHERE pairing=?',
    [pairing],
  );
  if (active?.epoch !== epoch) {
    throw new LinkError('LINK_DIVERGED', 'wrong active restore epoch');
  }
}

/** Idempotent for the active epoch. A previously seen inactive epoch can carry
 * archived facts, but may never take over the current link. Activate the live
 * epoch before retaining the separately supplied archived proofs. */
export async function activateRestoreAuthor(
  conn: Conn,
  proof: RestoreAuthorProof,
) {
  const { body } = proof.signed;
  const active = await activeRestoreAuthor(conn, body.pairing);
  if (active?.body.epoch !== body.epoch) {
    const [seen] = await conn.query(
      'SELECT 1 FROM facade_restore_authors WHERE pairing=? AND epoch=?',
      [body.pairing, body.epoch],
    );
    if (seen) throw new LinkError('LINK_DIVERGED', 'restore epoch superseded');
  }
  await proof.retain(conn);
  if (active?.body.epoch === body.epoch) return;
  await conn.execute(
    `UPDATE facade_restore_authors SET activation_order=(
      SELECT coalesce(max(activation_order),0)+1 FROM facade_restore_authors WHERE pairing=?
    ) WHERE pairing=? AND epoch=?`,
    [body.pairing, body.pairing, body.epoch],
  );
  await conn.execute(
    'INSERT INTO facade_restore_active VALUES(?,?) ON CONFLICT(pairing) DO UPDATE SET epoch=excluded.epoch',
    [body.pairing, body.epoch],
  );
}

/** An alias can only match the exact selected owner within its signed grant. */
export async function restoreAuthorMatches(
  conn: Query,
  pairing: string,
  grantRevision: number,
  node: string,
  enrolled: string,
  incarnation: string,
) {
  if (incarnation === enrolled) return true;
  if (!incarnation.startsWith('restore-')) return false;
  const [row] = await conn.query(
    'SELECT 1 FROM facade_restore_authors WHERE pairing=? AND grant_revision=? AND node=? AND enrolled_incarnation=? AND incarnation=?',
    [pairing, grantRevision, node, enrolled, incarnation],
  );
  return !!row;
}

/** Validate journal placement independently of the enclosed author's identity.
 * The link fences live and sealed streams; owners still require their grant. */
export async function facadeJournalSourceMatches(
  conn: Query,
  grant: Grant,
  record: { source: string; incarnation: string },
) {
  const { context, incarnation } = grant.body.transcript.body;
  return record.source === context.node && await restoreAuthorMatches(
    conn,
    context.id,
    grant.body.revision,
    context.node,
    incarnation,
    record.incarnation,
  );
}

/** The owner transaction selects the grant through its active ownership
 * control. A retained restore activation cannot select a grant by itself.
 * Device, account, and grant routing still use the enrolled identity. */
export async function localAuthorIncarnation(
  conn: Query,
  node: string,
  enrolled: string,
): Promise<string> {
  if (node === 'home') return enrolled;
  const rows = await conn.query(
    `SELECT author.incarnation FROM facade_owner_activation selected
     JOIN facade_owner_controls control ON control.pairing=selected.pairing
       AND control.revision=selected.revision AND control.body_hash=selected.body_hash
     LEFT JOIN facade_restore_active active ON active.pairing=selected.pairing
     LEFT JOIN facade_restore_authors author ON author.pairing=active.pairing
       AND author.epoch=active.epoch
       AND author.grant_revision=json_extract(control.signed_json,'$.body.grantRevision')
       AND author.node=? AND author.enrolled_incarnation=?
     WHERE EXISTS (SELECT 1 FROM json_each(control.signed_json,'$.body.nodes') owner
       WHERE json_extract(owner.value,'$.node')=? AND json_extract(owner.value,'$.incarnation')=?)`,
    [node, enrolled, node, enrolled],
  );
  if (rows.length > 1) mismatch();
  return rows[0]?.incarnation == null ? enrolled : String(rows[0].incarnation);
}

/** Resolve an authenticated historical semantic author to the enrolled owner
 * in this tenant. The active epoch is not required for a historical fact. */
export async function selectedAuthorMatches(
  conn: Query,
  node: string,
  enrolled: string,
  author: string,
) {
  if (author === enrolled) return true;
  if (node === 'home' || !author.startsWith('restore-')) return false;
  const [selected, other] = await selectedGrants(conn, node, enrolled);
  return !!selected && !other && await restoreAuthorMatches(
    conn,
    String(selected.pairing),
    Number(selected.grant_revision),
    node,
    enrolled,
    author,
  );
}

function selectedGrants(conn: Query, node: string, enrolled: string) {
  return conn.query(
    `SELECT selected.pairing, json_extract(control.signed_json,'$.body.grantRevision') AS grant_revision
     FROM facade_owner_activation selected JOIN facade_owner_controls control
       ON control.pairing=selected.pairing AND control.revision=selected.revision
       AND control.body_hash=selected.body_hash
     WHERE EXISTS (SELECT 1 FROM json_each(control.signed_json,'$.body.nodes') owner
       WHERE json_extract(owner.value,'$.node')=? AND json_extract(owner.value,'$.incarnation')=?)`,
    [node, enrolled],
  );
}

/** Export original and historical facts belonging to the selected owner, not
 * every retained alias. An alias is only a source counter namespace. */
export async function localAuthorIncarnations(
  conn: Query,
  node: string,
  enrolled: string,
): Promise<string[]> {
  if (node === 'home') return [enrolled];
  const rows = await selectedGrants(conn, node, enrolled);
  if (rows.length > 1) mismatch();
  if (!rows.length) return [enrolled];
  const authors = await conn.query(
    'SELECT incarnation FROM facade_restore_authors WHERE pairing=? AND grant_revision=? AND node=? AND enrolled_incarnation=? ORDER BY incarnation',
    [String(rows[0].pairing), Number(rows[0].grant_revision), node, enrolled],
  );
  return [enrolled, ...authors.map((row) => String(row.incarnation))];
}
