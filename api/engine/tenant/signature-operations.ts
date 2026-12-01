// Portable verified overlays retain exact target material and signer identity.
// Immutable source intent is separate from a node's mutable overlay index.
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { config } from '#engine/config.ts';
import {
  localAuthorIncarnation,
  localAuthorIncarnations,
  selectedAuthorMatches,
} from '#engine/facade/restore-author.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
  verifyJson,
} from '#engine/signing-primitives.js';
import type { Conn } from '#engine/store/db.ts';
import { nextCounter } from '#engine/tenant/accountdata.ts';
import {
  bounded,
  type Json,
  limitEntries,
  object,
} from '#engine/tenant/e2ee.ts';
import { tenantAuthority } from '#engine/tenant/session-authority.ts';
import { KeyHistoryProof } from '#engine/tenant/key-bootstrap.ts';
import { appendImportedKeyNotice } from '#engine/tenant/changes.ts';
import {
  keyMaterial,
  type SignatureSigner,
  signatureSigner,
  signatureTargetMaterial,
} from '#engine/tenant/signature-view.ts';

export const SIGNATURE_OPERATIONS_SQL = `
CREATE TABLE signature_operations(operation_id TEXT PRIMARY KEY NOT NULL,source TEXT NOT NULL,incarnation TEXT NOT NULL,sequence INTEGER NOT NULL,localpart TEXT NOT NULL,target_user TEXT NOT NULL,target_key TEXT NOT NULL,target_material TEXT NOT NULL,payload_json TEXT NOT NULL,UNIQUE(source,incarnation,sequence));
CREATE INDEX signature_operations_target ON signature_operations(target_user,target_key,target_material);
`;

export type SignatureOperation = {
  version: 1;
  operationId: string;
  source: string;
  incarnation: string;
  sequence: number;
  localpart: string;
  target: { user: string; id: string; json: Json; material: string };
  signers: { signer: SignatureSigner; signature: string }[];
  payloadHash: string;
};

function collision(): never {
  throw new MatrixError(409, 'M_UNKNOWN', 'signature operation collision');
}
function hash(
  body: Omit<SignatureOperation, 'payloadHash'>,
): SignatureOperation {
  return {
    ...body,
    payloadHash: createHash('sha256').update(canonicalJson(body)).digest('hex'),
  };
}
async function retain(conn: Conn, operation: SignatureOperation) {
  await conn.execute(
    'INSERT INTO signature_operations VALUES(?,?,?,?,?,?,?,?,?)',
    [
      operation.operationId,
      operation.source,
      operation.incarnation,
      operation.sequence,
      operation.localpart,
      operation.target.user,
      operation.target.id,
      operation.target.material,
      canonicalJson(operation),
    ],
  );
}

/** The signature owner calls this only after ordinary wire/authorization and
 * cryptographic checks, in the same transaction as the accepted overlay. */
export async function appendSignatureOperation(
  conn: Conn,
  localpart: string,
  target: SignatureOperation['target'],
  signers: SignatureOperation['signers'],
): Promise<SignatureOperation | undefined> {
  const identity = await tenantAuthority(conn);
  if (!identity) return;
  const incarnation = await localAuthorIncarnation(
    conn,
    identity.node,
    identity.incarnation,
  );
  const sequence = await nextCounter(
    conn,
    incarnation === identity.incarnation
      ? 'signature_operation'
      : canonicalJson(['signature', identity.node, incarnation]),
  );
  const operation = hash({
    version: 1,
    operationId: canonicalJson([
      identity.node,
      incarnation,
      'signature',
      sequence,
    ]),
    source: identity.node,
    incarnation,
    sequence,
    localpart,
    target: { ...target, json: JSON.parse(keyMaterial(target.json)) },
    signers: [...signers].sort((a, b) =>
      a.signer.key < b.signer.key ? -1 : a.signer.key > b.signer.key ? 1 : 0
    ),
  });
  await retain(conn, operation);
  return operation;
}

/** Embedded mutable overlays become the same exact-basis facts as a signature
 * upload. Call only at original key admission, never while rendering or replaying
 * an old key body: current possession of a reused public key is not provenance. */
export async function captureEmbeddedSignatures(
  conn: Conn,
  localpart: string,
  user: string,
  id: string,
  json: Json,
): Promise<void> {
  if (!await tenantAuthority(conn)) return;
  const [tenant] = await conn.query('SELECT server_name FROM tenant');
  const signerUser = '@' + localpart + ':' + tenant.server_name;
  const signatures = json.signatures;
  if (
    !signatures || typeof signatures !== 'object' || Array.isArray(signatures)
  ) return;
  const own = (signatures as Json)[signerUser];
  if (!own || typeof own !== 'object' || Array.isArray(own)) return;
  const usage = Array.isArray(json.usage) && json.usage.length === 1
    ? json.usage[0]
    : null;
  const signers: SignatureOperation['signers'] = [];
  for (const [key, signature] of Object.entries(own)) {
    if (typeof signature !== 'string') continue;
    const signer = await signatureSigner(conn, localpart, key);
    if (
      !signer ||
      (signerUser !== user
        ? usage !== 'master' || signer.usage !== 'user_signing'
        : usage === 'master'
        ? signer.usage !== 'device'
        : usage !== null || signer.usage !== 'self_signing')
    ) continue;
    try {
      if (
        await verifyJson(
          json,
          signerUser,
          key,
          await importPublicKeyFromRaw(matrixBase64(signer.public, 32)),
        )
      ) {
        signers.push({ signer, signature });
      }
    } catch { /* Unverified embedded signatures never become owner facts. */ }
  }
  if (!signers.length) return;
  await appendSignatureOperation(conn, localpart, {
    user,
    id,
    json,
    material: await signatureTargetMaterial(conn, json, user, id),
  }, signers);
}

export async function captureSignatureOperations(
  conn: Conn,
  localpart: string,
): Promise<SignatureOperation[]> {
  const identity = await tenantAuthority(conn);
  if (!identity) return [];
  const authors = await localAuthorIncarnations(
    conn,
    identity.node,
    identity.incarnation,
  );
  return (await conn.query(
    'SELECT payload_json FROM signature_operations WHERE localpart=? AND source=? AND incarnation IN (SELECT value FROM json_each(?)) ORDER BY rowid',
    [localpart, identity.node, canonicalJson(authors)],
  ))
    .map((row) => JSON.parse(String(row.payload_json)) as SignatureOperation);
}

/** Stale or not-yet-known dependencies are retained as original verified facts.
 * The read projection checks current exact target/signer bases, so neither
 * arrival order nor a later stale operation can overwrite a valid overlay. */
export async function importSignatureOperation(
  conn: Conn,
  raw: unknown,
  expected: { source: string; incarnation: string; localpart: string },
  history?: KeyHistoryProof,
): Promise<void> {
  const identity = await tenantAuthority(conn);
  if (!identity) {
    throw new MatrixError(
      503,
      'M_UNAVAILABLE',
      'signature operation awaits authority',
    );
  }
  const row = object(raw, 'signature operation');
  if (
    row.version !== 1 || row.source !== expected.source ||
    row.incarnation !== expected.incarnation ||
    row.localpart !== expected.localpart ||
    (!history && row.source === identity.node) ||
    !Number.isSafeInteger(row.sequence) ||
    Number(row.sequence) < 1 ||
    (!history &&
      !((row.source === 'home' &&
        row.incarnation === identity.homeIncarnation) ||
        (row.source === identity.edgeNode &&
          await selectedAuthorMatches(
            conn,
            identity.edgeNode,
            identity.edgeIncarnation,
            expected.incarnation,
          )))) ||
    !Array.isArray(row.signers) || !row.signers.length
  ) collision();
  const target = object(row.target, 'signature target');
  if (
    typeof target.user !== 'string' || !/^@[^:]+:.+$/.test(target.user) ||
    typeof target.id !== 'string' || !target.id ||
    typeof target.material !== 'string' || !target.material
  ) collision();
  const json = object(target.json, 'signature target material');
  if (canonicalJson(json) !== keyMaterial(json)) collision();
  bounded(json, config().e2ee.maxkeybytes);
  limitEntries(row.signers.length, config().e2ee.maxkeys);
  const [tenant] = await conn.query('SELECT server_name FROM tenant');
  const user = '@' + expected.localpart + ':' + tenant.server_name;
  const signers: SignatureOperation['signers'] = [];
  for (const rawSigner of row.signers) {
    const item = object(rawSigner, 'signature signer'),
      signer = object(item.signer, 'signature signer identity');
    if (
      typeof signer.key !== 'string' || !signer.key.startsWith('ed25519:') ||
      typeof signer.public !== 'string' || typeof signer.basis !== 'string' ||
      !signer.basis ||
      !['device', 'master', 'self_signing', 'user_signing'].includes(
        String(signer.usage),
      ) || typeof item.signature !== 'string' || signers.some((held) =>
        held.signer.key === signer.key
      )
    ) collision();
    let valid = false;
    try {
      matrixBase64(item.signature, 64);
      valid = await verifyJson(
        { ...json, signatures: { [user]: { [signer.key]: item.signature } } },
        user,
        signer.key,
        await importPublicKeyFromRaw(matrixBase64(signer.public, 32)),
      );
    } catch { /* Malformed or unverified signatures never become facts. */ }
    if (!valid) collision();
    signers.push({
      signer: {
        key: signer.key,
        public: signer.public,
        basis: signer.basis,
        usage: String(signer.usage),
      },
      signature: item.signature,
    });
  }
  signers.sort((a, b) =>
    a.signer.key < b.signer.key ? -1 : a.signer.key > b.signer.key ? 1 : 0
  );
  const operation = hash({
    version: 1,
    operationId: canonicalJson([
      expected.source,
      expected.incarnation,
      'signature',
      row.sequence,
    ]),
    source: expected.source,
    incarnation: expected.incarnation,
    localpart: expected.localpart,
    sequence: Number(row.sequence),
    target: {
      user: target.user,
      id: target.id,
      json,
      material: target.material,
    },
    signers,
  });
  if (canonicalJson(operation) !== canonicalJson(raw)) collision();
  if (history) {
    if (!(history instanceof KeyHistoryProof)) collision();
    await history.require(conn, 'signature-operation', operation);
  }
  const [old] = await conn.query(
    'SELECT payload_json FROM signature_operations WHERE operation_id=?',
    [operation.operationId],
  );
  if (old) {
    if (old.payload_json !== canonicalJson(operation)) collision();
    return;
  }
  await retain(conn, operation);
  await appendImportedKeyNotice(
    conn,
    operation.localpart,
    operation.target.user,
    operation.target.user === user,
  );
}

export async function signatureOperationOverlays(
  conn: Conn,
  user: string,
  id: string,
  material: string,
): Promise<SignatureOperation[]> {
  return (await conn.query(
    'SELECT payload_json FROM signature_operations WHERE target_user=? AND target_key=? AND target_material=? ORDER BY source,incarnation,sequence',
    [user, id, material],
  ))
    .map((row) => JSON.parse(String(row.payload_json)) as SignatureOperation);
}
