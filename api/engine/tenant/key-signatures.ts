// Verification and persistence share one tenant transaction for local targets.
// Remote target resolution belongs to client composition, outside this gate.
import type { Conn } from '#engine/store/db.ts';
import { domainOf, localpartOf } from '#engine/ids.ts';
import { assertCanonicalNumbers } from '#engine/canonical.ts';
import {
  b64decode,
  importPublicKeyFromRaw,
  verifyJson,
} from '#engine/signing-primitives.js';
import {
  bounded,
  type Json,
  type KeyLimits,
  limitEntries,
  object,
} from '#engine/tenant/e2ee.ts';
import {
  keyMaterial,
  remoteTargetMaterial,
  type SignatureSigner,
  signatureSigner,
  signatureTargetMaterial,
  signatureView,
} from '#engine/tenant/signature-view.ts';
import {
  appendDeviceChange,
  appendDeviceOverlayChange,
} from '#engine/tenant/changes.ts';
import { publicDeviceKeys } from '#engine/tenant/device-operations.ts';
import { appendSigningChange } from '#engine/tenant/cross-signing.ts';
import { ownerSigningViews } from '#engine/tenant/cross-signing.ts';
import { encodeEnvelope } from '#engine/federation-envelope.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import {
  ownsDeviceRow,
  tenantAuthority,
} from '#engine/tenant/session-authority.ts';
import { appendSignatureOperation } from '#engine/tenant/signature-operations.ts';

export type SignatureTarget = {
  user: string;
  id: string;
  json: Json;
  remote?: { json: Json; revision: number; signers: Record<string, string> };
};
const invalid = () => ({
  errcode: 'M_INVALID_SIGNATURE',
  error: 'signature, signer or target is invalid or changed',
});
export async function uploadSignatures(
  conn: Conn,
  localpart: string,
  user: string,
  targets: SignatureTarget[],
  limits: KeyLimits,
  maxEnvelopeBytes: number,
): Promise<Json> {
  const failures: Json = Object.create(null);
  for (const target of targets) {
    const fail = () => {
      if (!Object.hasOwn(failures, target.user)) {
        failures[target.user] = Object.create(null);
      }
      (failures[target.user] as Json)[target.id] = invalid();
    };
    // Local state is read and rechecked in the same transaction as the write.
    const remote = domainOf(target.user) !== domainOf(user);
    if (remote && !target.remote) {
      fail();
      continue;
    }
    const targetLocalpart = localpartOf(target.user);
    const authority = await tenantAuthority(conn);
    const masterRows = remote
      ? [{ key_json: JSON.stringify(target.remote!.json) }]
      : await conn.query(
        "SELECT key_json FROM cross_signing_keys WHERE localpart=? AND usage='master' AND key_id=?",
        [targetLocalpart, 'ed25519:' + target.id],
      );
    const semantic = !masterRows.length && target.user === user && authority
      ? await publicDeviceKeys(conn, targetLocalpart)
      : null;
    const deviceRows = masterRows.length || target.user !== user
      ? []
      : semantic !== null
      ? semantic.filter((row) => row.device_id === target.id)
      : await conn.query(
        'SELECT k.key_json,k.generation FROM device_keys k JOIN devices d ON k.localpart=d.localpart AND k.device_id=d.device_id AND k.generation=d.generation WHERE k.localpart=? AND k.device_id=?',
        [targetLocalpart, target.id],
      );
    const row = masterRows[0] ?? deviceRows[0];
    const material = authority
      ? await signatureTargetMaterial(conn, target.json, target.user, target.id)
      : remote
      ? remoteTargetMaterial(target.json, target.remote!.revision)
      : keyMaterial(target.json);
    if (
      !row ||
      keyMaterial(target.json) !== keyMaterial(JSON.parse(String(row.key_json)))
    ) {
      fail();
      continue;
    }
    const supplied = target.json.signatures;
    if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) {
      fail();
      continue;
    }
    const own = (supplied as Json)[user];
    if (
      !own || typeof own !== 'object' || Array.isArray(own) ||
      !Object.keys(own).length
    ) {
      fail();
      continue;
    }
    const signers: { signer: SignatureSigner; signature: string }[] = [];
    let unchanged = 0;
    const stored = JSON.parse(String(row.key_json)) as Json;
    for (const [key, signature] of Object.entries(own)) {
      if (typeof signature !== 'string') continue;
      const usage = target.user !== user
        ? 'user_signing'
        : deviceRows.length
        ? 'self_signing'
        : null;
      const signer = await signatureSigner(conn, localpart, key);
      const allowed = authority
        ? signer?.usage === (usage === null ? 'device' : usage)
        : usage === null
        ? (await conn.query(
          'SELECT 1 FROM device_keys WHERE localpart=? AND device_id=?',
          [localpart, key.slice(8)],
        )).length > 0
        : (await conn.query(
          'SELECT 1 FROM cross_signing_keys WHERE localpart=? AND usage=? AND key_id=?',
          [localpart, usage, key],
        )).length > 0;
      if (!allowed) {
        const existing =
          ((stored.signatures as Json | undefined)?.[user] as Json | undefined)
            ?.[key];
        if (existing === signature) unchanged++;
        continue;
      }
      if (!signer) continue;
      if (remote && target.remote!.signers[key] !== signer.basis) continue;
      let valid = false;
      try {
        valid = await verifyJson(
          target.json,
          user,
          key,
          await importPublicKeyFromRaw(b64decode(signer.public)),
        );
      } catch { /* Bad key or signature. */ }
      if (valid) signers.push({ signer, signature });
    }
    // One bad supplied signature fails the target, without affecting other keys.
    if (
      !signers.length || signers.length + unchanged !== Object.keys(own).length
    ) {
      fail();
      continue;
    }
    const augmented = await signatureView(
      conn,
      JSON.parse(String(row.key_json)),
      target.user,
      target.id,
      user,
      material,
    );
    const signatures = augmented.signatures as Json;
    signatures[user] = {
      ...(signatures[user] as Json),
      ...Object.fromEntries(
        signers.map(({ signer, signature }) => [signer.key, signature]),
      ),
    };
    try {
      bounded(augmented, limits.maxkeybytes);
      if (target.user === user) {
        let content: Json;
        if (deviceRows.length) {
          content = {
            user_id: user,
            device_id: target.id,
            stream_id: Number.MAX_SAFE_INTEGER,
            prev_id: [Number.MAX_SAFE_INTEGER],
            keys: augmented,
          };
        } else {
          const views = await ownerSigningViews(conn, localpart, user, '');
          content = {
            user_id: user,
            master_key: augmented,
            ...(views.self_signing_keys
              ? { self_signing_key: views.self_signing_keys }
              : {}),
          };
        }
        bounded(
          JSON.parse(
            encodeEnvelope(domainOf(user)!, Number.MAX_SAFE_INTEGER, [], [{
              edu_type: deviceRows.length
                ? 'm.device_list_update'
                : 'm.signing_key_update',
              content,
            }]),
          ),
          maxEnvelopeBytes,
        );
      }
    } catch (error) {
      if (!(error instanceof MatrixError)) throw error;
      if (!Object.hasOwn(failures, target.user)) {
        failures[target.user] = Object.create(null);
      }
      (failures[target.user] as Json)[target.id] = {
        errcode: error.errcode,
        error: error.message,
      };
      continue;
    }
    let changed = false;
    for (const { signer, signature } of signers) {
      const old = await conn.query(
        'SELECT signer_basis,target_material,signature FROM key_signatures WHERE signer_localpart=? AND signer_key=? AND target_user=? AND target_key=?',
        [localpart, signer.key, target.user, target.id],
      );
      if (
        old.length && old[0].signer_basis === signer.basis &&
        old[0].target_material === material && old[0].signature === signature
      ) continue;
      await conn.execute(
        'INSERT INTO key_signatures VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(signer_localpart,signer_key,target_user,target_key) DO UPDATE SET signer_basis=excluded.signer_basis,target_material=excluded.target_material,signature=excluded.signature',
        [
          localpart,
          user,
          signer.key,
          signer.basis,
          target.user,
          target.id,
          material,
          signature,
        ],
      );
      changed = true;
    }
    if (!changed) continue;
    const signatureOperation = await appendSignatureOperation(conn, localpart, {
      user: target.user,
      id: target.id,
      json: target.json,
      material,
    }, signers);
    if (
      deviceRows.length && (row.generation === undefined ||
        !await ownsDeviceRow(
          conn,
          localpart,
          target.id,
          Number(row.generation),
        ))
    ) {
      if (!signatureOperation) {
        throw new Error('public device overlay lacks source intent');
      }
      const imported = deviceRows[0] as { display_name: string | null };
      await appendDeviceOverlayChange(
        conn,
        localpart,
        target.id,
        augmented,
        imported.display_name,
        signatureOperation,
      );
    } else if (deviceRows.length) {
      await appendDeviceChange(
        conn,
        {
          localpart,
          deviceId: target.id,
          generation: Number(row.generation),
        },
        false,
        signatureOperation,
      );
    } else {
      await appendSigningChange(
        conn,
        localpart,
        user,
        target.user === user,
        maxEnvelopeBytes,
        target.user,
        signatureOperation,
      );
    }
  }
  bounded(failures, limits.maxrequestbytes);
  return { failures };
}

export function signatureTargets(
  body: unknown,
  limits: KeyLimits,
): SignatureTarget[] {
  bounded(body, limits.maxrequestbytes);
  const targets: SignatureTarget[] = [];
  for (const [user, keys] of Object.entries(object(body, 'body'))) {
    if (!/^@[^:]+:.+$/.test(user)) {
      throw new MatrixError(400, 'M_BAD_JSON', 'invalid user ID');
    }
    for (const [id, value] of Object.entries(object(keys, 'target keys'))) {
      const json = object(value, 'signed target');
      bounded(json, limits.maxkeybytes);
      if (json.signatures !== undefined) {
        let count = 0;
        for (
          const signer of Object.values(object(json.signatures, 'signatures'))
        ) {
          count += Object.keys(object(signer, 'signer signatures')).length;
        }
        limitEntries(count, limits.maxkeys);
      }
      // Force canonical-number validation before opening a mutation transaction.
      assertCanonicalNumbers(json);
      targets.push({ user, id, json });
    }
  }
  limitEntries(targets.length, limits.maxkeys);
  // Reserve the complete per-target error response before composition commits
  // any independent successes or starts remote resolution.
  const failures: Json = Object.create(null);
  for (const target of targets) {
    failures[target.user] ??= Object.create(null);
    (failures[target.user] as Json)[target.id] = invalid();
  }
  bounded({ failures }, limits.maxrequestbytes);
  return targets;
}
