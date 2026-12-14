// Intrinsic validation for the independently drained roaming v4 journal.
import { canonicalJson } from '#engine/canonical.ts';
import { materialHash, validatePoolKey } from '#engine/tenant/e2ee.ts';
import type { KeyFact } from '#engine/tenant/roaming-key-shares.ts';
import {
  fallbackFactOf,
  fallbackProposalOf,
} from '#engine/tenant/fallback-publications.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';
import { createHash } from 'node:crypto';
import { type DomainBinding } from './domain-control.ts';
import type { Grant } from './pairing.ts';
import {
  integer,
  LinkError,
  type LinkRecord,
  object,
  roamingStream,
  text,
} from './protocol.ts';

export type KeyView = DomainBinding & {
  pos: number;
  deviceCut: number;
  home: string;
  edge: string;
  fact: KeyFact;
};
export const keyStream = (
  view: Pick<
    KeyView,
    | 'source'
    | 'pairing'
    | 'incarnation'
    | 'localpart'
    | 'server'
    | 'grantRevision'
  >,
  version: 4 | 6 = 4,
) => ({
  source: view.source,
  incarnation: view.source === 'home' ? view.pairing : view.incarnation,
  stream: roamingStream(
    `@${view.localpart}:${view.server}`,
    view.grantRevision,
    version,
  ),
});
export const keyOperation = (view: KeyView) =>
  'roaming-keys:' +
  createHash('sha256').update(canonicalJson(view)).digest('hex');

function bad(): never {
  throw new LinkError('LINK_BAD_RECORD', 'invalid roaming key fact', 400);
}

function starterDevice(row: Record<string, unknown>) {
  return {
    deviceId: text(row.deviceId),
    incarnation: text(row.incarnation),
    probe: integer(row.probe, 1),
  };
}

function factOf(value: unknown, user: string, home: boolean): KeyFact {
  const row = object(value), kind = text(row.kind);
  if (kind === 'bootstrap') return { kind };
  if ((home && kind === 'probe') || (!home && kind === 'report')) {
    return row.deviceId === undefined
      ? { kind, probe: integer(row.probe, 1) }
      : { kind, ...starterDevice(row), slots: integer(row.slots, 1) };
  }
  if (home && kind === 'settle') return { kind, ...starterDevice(row) };
  if (kind === 'fallback') {
    const fact = fallbackFactOf(row.fact, user, true);
    if (fact.kind === 'publication' && !home) bad();
    return { kind, fact };
  }
  if (!home && kind === 'replacement') {
    const deviceId = text(row.deviceId);
    return {
      kind,
      deviceId,
      incarnation: text(row.incarnation),
      proposal: fallbackProposalOf(row.proposal, user, deviceId),
    };
  }
  const hash = text(row.hash);
  if (!/^[a-f0-9]{64}$/.test(hash)) bad();
  const ref = {
    deviceId: text(row.deviceId),
    incarnation: text(row.incarnation),
    algorithm: text(row.algorithm),
    id: text(row.id),
    hash,
  };
  if (
    (home && (kind === 'allow' || kind === 'deny')) ||
    (!home && (kind === 'upload' || kind === 'used' || kind === 'legacy'))
  ) return { ...ref, kind };
  if (home && kind === 'grant') {
    const json = text(row.json);
    try {
      // The link admits the envelope; this is an immutable home grant, not
      // another client upload subject to this ingress's E2EE policy.
      const input = validatePoolKey(
        ref.algorithm + ':' + ref.id,
        JSON.parse(json),
      );
      if (
        input.json !== json || input.algorithm !== ref.algorithm ||
        materialHash(json) !== hash
      ) bad();
    } catch {
      bad();
    }
    return {
      ...ref,
      kind,
      json,
      allocation: integer(row.allocation, 1),
      cohort: integer(row.cohort, 1),
      ...(row.probe === undefined ? {} : { probe: integer(row.probe, 1) }),
    };
  }
  return bad();
}

export async function verifyKeyRecord(
  record: LinkRecord,
  grant: Grant,
  source: string,
) {
  const envelope = object(record.payload), raw = object(envelope.body);
  const { context, key, incarnation } = grant.body.transcript.body;
  const view: KeyView = {
    pos: integer(raw.pos, 1),
    deviceCut: integer(raw.deviceCut, 1),
    home: text(raw.home),
    edge: text(raw.edge),
    server: text(raw.server),
    pairing: text(raw.pairing),
    localpart: text(raw.localpart),
    grantRevision: integer(raw.grantRevision, 1),
    ownerRevision: integer(raw.ownerRevision, 1),
    source: text(raw.source),
    incarnation: text(raw.incarnation),
    fact: factOf(
      raw.fact,
      `@${text(raw.localpart)}:${context.server}`,
      source === 'home',
    ),
  };
  const signature = text(envelope.signature);
  if (canonicalJson({ body: view, signature }) !== canonicalJson(envelope)) {
    bad();
  }
  const ready = record.version === 6;
  const stream = keyStream(view, ready ? 6 : 4);
  if (
    view.source !== source || view.edge !== incarnation ||
    (source !== 'home' && source !== context.node) ||
    view.incarnation !== (source === 'home' ? view.home : view.edge) ||
    view.server !== context.server || view.pairing !== context.id ||
    view.grantRevision !== grant.body.revision ||
    record.source !== stream.source ||
    record.incarnation !== stream.incarnation ||
    record.stream !== stream.stream ||
    record.operationId !== (ready ? 'ready:' : '') + keyOperation(view) ||
    (ready &&
      (record.sequence !== 1 || view.pos !== 1 ||
        view.fact.kind !== 'bootstrap'))
  ) bad();
  let valid = false;
  try {
    const publicKey = source === 'home'
      ? context.home.publicKey
      : key.publicKey;
    valid = await crypto.subtle.verify(
      'Ed25519',
      await importPublicKeyFromRaw(matrixBase64(publicKey, 32)),
      matrixBase64(signature, 64),
      new TextEncoder().encode(canonicalJson(view)),
    );
  } catch { /* Malformed signatures carry no authority. */ }
  if (!valid) {
    throw new LinkError(
      'LINK_IDENTITY_MISMATCH',
      'invalid roaming key signature',
      403,
    );
  }
  return view;
}
