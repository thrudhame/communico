import { createHash } from 'node:crypto';
import type { CapturedQuery } from '#engine/store/inspect.ts';
import {
  auditFailure,
  counterCeiling,
  counters,
  nonnegative,
  scan,
} from '#engine/backup/checks.ts';
import { nativeNameFor } from './index.ts';
import {
  b64decode,
  importPrivateKeyFromPkcs8,
  importPublicKeyFromRaw,
} from '#engine/signing-primitives.js';
import type { Manifest } from '#engine/backup/manifest.ts';
import { tenantProjectionSources } from '#engine/store/projection-sources.ts';
import { completionCounterName } from './completion.ts';

export async function auditTenant(
  db: CapturedQuery,
  id: string,
  activePairing: string | null = null,
) {
  const rows = await db.query(
    'SELECT server_name,native_name,key_id,pubkey_b64,privkey_enc FROM tenant',
  );
  if (rows.length !== 1 || rows[0].server_name !== id) {
    auditFailure('tenant identity mismatch');
  }
  const row = rows[0];
  const pub = b64decode(String(row.pubkey_b64));
  try {
    const privateKey = await importPrivateKeyFromPkcs8(
      b64decode(String(row.privkey_enc)),
    );
    const publicKey = await importPublicKeyFromRaw(pub);
    const challenge = new TextEncoder().encode(
      'communico backup identity audit',
    );
    const signature = await crypto.subtle.sign(
      'Ed25519',
      privateKey,
      challenge,
    );
    if (
      !await crypto.subtle.verify('Ed25519', publicKey, signature, challenge) ||
      nativeNameFor(pub) !== row.native_name
    ) auditFailure('signing identity mismatch');
  } catch {
    auditFailure('signing identity mismatch');
  }
  if (typeof row.key_id !== 'string' || !/^[A-Za-z0-9_]+$/.test(row.key_id)) {
    auditFailure('invalid signing key id');
  }
  const identity: Manifest['tenants'][number] = {
    id,
    nativeName: String(row.native_name),
    keyId: 'ed25519:' + row.key_id,
    publicKey: String(row.pubkey_b64),
    fingerprint: createHash('sha256').update(pub).digest('hex'),
  };
  const heads = await counters(db);
  // Receipt-owned projection cuts (NULL is legacy), and the upgrade's legacy
  // capture witness, are retained obligations bounded by the tenant allocator.
  for await (
    const receipt of scan(
      db,
      'facade_link_applications',
      'projection_revision',
      'projection_revision IS NOT NULL',
    )
  ) {
    if (
      nonnegative(receipt.projection_revision, 'invalid link projection cut') >
        (heads.projection_revision ?? 0)
    ) {
      auditFailure('link projection cut exceeds allocator');
    }
  }
  if (
    (heads.facade_projection_legacy ?? 0) > (heads.projection_revision ?? 0)
  ) {
    auditFailure('legacy link projection cut exceeds allocator');
  }
  for (const table of new Set(Object.values(tenantProjectionSources))) {
    const [{ head }] = await db.query(
      `SELECT COALESCE(MAX(pos),0) AS head FROM ${table}`,
    );
    heads['source:' + table] = nonnegative(head, 'invalid source head');
  }
  for (
    const [counter, table, column] of [
      ['account_data', 'account_data', 'seq'],
      ['account_data', 'push_rules', 'seq'],
      ['account_data', 'push_rules_stream', 'seq'],
      ['account_changes', 'account_changes', 'pos'],
      ['e2ee_changes', 'e2ee_changes', 'pos'],
      ['pusher_changes', 'pusher_changes', 'pos'],
      ['to_device', 'to_device_inbox', 'msg_pos'],
      ['key_upload', 'one_time_keys', 'upload_pos'],
      ['key_pools', 'key_pool_updates', 'seq'],
      ['device_generation', 'devices', 'generation'],
      ['cross_signing', 'cross_signing_keys', 'revision'],
    ]
  ) await counterCeiling(db, heads, counter, table, column);
  for (const table of ['transaction_completions', 'client_completion_cuts']) {
    for await (const target of scan(db, table, '*')) {
      const devices = await db.query(
        'SELECT 1 FROM devices WHERE localpart=? AND device_id=? AND generation=?',
        [target.localpart, target.device_id, target.generation],
      );
      if (
        devices.length !== 1 || typeof target.room_id !== 'string' ||
        target.room_id.length === 0 ||
        typeof target.room_generation !== 'string' ||
        target.room_generation.length === 0 ||
        nonnegative(target.through, 'completion cut') === 0
      ) auditFailure('completion target ownership');
      if (table === 'client_completion_cuts') {
        const counter = completionCounterName({
          localpart: String(target.localpart),
          deviceId: String(target.device_id),
          generation: Number(target.generation),
        }, {
          roomId: String(target.room_id),
          generation: String(target.room_generation),
          through: Number(target.through),
        });
        const revision = nonnegative(target.revision, 'completion revision');
        // Unchanged legacy markers still belong to the old global allocator;
        // first mutation of a scope durably switches it to its own ceiling.
        if (
          revision === 0 ||
          revision > (heads[counter] ?? heads.client_completion ?? 0)
        ) {
          auditFailure('completion revision');
        }
      } else {
        if (target.retired !== 0 && target.retired !== 1) {
          auditFailure('completion retirement witness');
        }
        const receipt = await db.query(
          'SELECT event_id,room_id,completed FROM transactions WHERE localpart=? AND device_id=? AND generation=? AND endpoint=? AND txn_id=?',
          [
            target.localpart,
            target.device_id,
            target.generation,
            target.endpoint,
            target.txn_id,
          ],
        );
        if (
          receipt.length !== 1 || receipt[0].event_id !== target.event_id ||
          receipt[0].room_id !== target.room_id || receipt[0].completed !== 1
        ) auditFailure('completion transaction receipt');
      }
    }
  }
  const backing = activePairing === null ? '0' : `EXISTS (
         SELECT 1 FROM media_backing b
         WHERE b.media_id = m.media_id AND b.pairing = ?)
       OR EXISTS (SELECT 1 FROM media_export_confirmations c
         WHERE c.media_id = m.media_id AND c.pairing = ?)`;
  const media = (await db.query(
    `SELECT m.media_id,m.size_bytes,${backing} AS backed
     FROM media m WHERE m.state='uploaded' ORDER BY m.media_id`,
    activePairing === null ? [] : [activePairing, activePairing],
  )).map((m) => {
    if (
      typeof m.media_id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(m.media_id)
    ) auditFailure('invalid local media id');
    return {
      tenant: id,
      id: m.media_id,
      path: 'media/' + m.media_id,
      size: nonnegative(m.size_bytes, 'invalid local media size'),
      backed: Number(m.backed) === 1,
    };
  });
  return { identity, heads, media };
}
