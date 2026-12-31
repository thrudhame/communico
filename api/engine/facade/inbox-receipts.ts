import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';
import type { InboxFact } from '#engine/tenant/roaming-inbox.ts';
import type { DomainBinding } from './domain-control.ts';
import type { Grant } from './pairing.ts';
import {
  integer,
  LinkError,
  type LinkRecord,
  object,
  roamingStream,
  text,
} from './protocol.ts';

export type InboxView = DomainBinding & { pos: number; fact: InboxFact };
export const inboxStream = (view: DomainBinding) => ({
  source: view.source,
  incarnation: view.source === 'home' ? view.pairing : view.incarnation,
  stream: roamingStream(
    `@${view.localpart}:${view.server}`,
    view.grantRevision,
    5,
  ),
});
export const inboxOperation = (view: InboxView) =>
  'roaming-inbox:' +
  createHash('sha256').update(canonicalJson(view)).digest('hex');

function bad(): never {
  throw new LinkError('LINK_BAD_RECORD', 'invalid roaming inbox fact', 400);
}
function hash(v: unknown) {
  if (typeof v !== 'string' || !/^[a-f0-9]{64}$/.test(v)) bad();
  return v;
}
function uuid(v: unknown) {
  if (
    typeof v !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
  ) bad();
  return v;
}
export { factOf as peerInboxFact };
function factOf(raw: unknown): InboxFact {
  const row = object(raw), device = text(row.device);
  if (row.kind === 'request') {
    return { kind: 'request', device, id: uuid(row.id) };
  }
  if (row.kind === 'release' && typeof row.moved === 'boolean') {
    return {
      kind: 'release',
      device,
      id: uuid(row.id),
      epoch: integer(row.epoch),
      moved: row.moved,
    };
  }
  if (row.kind === 'confirmed') {
    return { kind: 'confirmed', device, receipt: hash(row.receipt) };
  }
  if (
    row.kind === 'issued' && Array.isArray(row.targets) &&
    Array.isArray(row.portable) && row.targets.length > 0 &&
    row.targets.length <= 100
  ) {
    const targets = row.targets.map(text);
    const portable = row.portable.map(hash);
    if (
      new Set(targets).size !== targets.length ||
      new Set(portable).size !== portable.length || portable.some((target) =>
        !targets.includes(target)
      )
    ) bad();
    return {
      kind: 'issued',
      device,
      receipt: hash(row.receipt),
      targets,
      portable,
      epoch: row.epoch === null ? null : integer(row.epoch),
    };
  }
  return bad();
}

export async function verifyInboxRecord(
  record: LinkRecord,
  grant: Grant,
  source: string,
) {
  const envelope = object(record.payload), raw = object(envelope.body);
  const { context, key, incarnation } = grant.body.transcript.body;
  const view: InboxView = {
    pos: integer(raw.pos, 1),
    fact: factOf(raw.fact),
    server: text(raw.server),
    pairing: text(raw.pairing),
    localpart: text(raw.localpart),
    grantRevision: integer(raw.grantRevision, 1),
    ownerRevision: integer(raw.ownerRevision, 1),
    source: text(raw.source),
    incarnation: text(raw.incarnation),
  };
  const signature = text(envelope.signature), stream = inboxStream(view);
  if (
    canonicalJson({ body: view, signature }) !== canonicalJson(envelope) ||
    view.source !== source ||
    (source !== 'home' &&
      (source !== context.node || view.incarnation !== incarnation)) ||
    view.server !== context.server || view.pairing !== context.id ||
    view.grantRevision !== grant.body.revision ||
    record.source !== stream.source ||
    record.incarnation !== stream.incarnation ||
    record.stream !== stream.stream ||
    record.operationId !== inboxOperation(view)
  ) bad();
  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      'Ed25519',
      await importPublicKeyFromRaw(
        matrixBase64(
          source === 'home' ? context.home.publicKey : key.publicKey,
          32,
        ),
      ),
      matrixBase64(signature, 64),
      new TextEncoder().encode(canonicalJson(view)),
    );
  } catch { /* no authority from malformed signatures */ }
  if (!valid) {
    throw new LinkError(
      'LINK_IDENTITY_MISMATCH',
      'invalid roaming inbox signature',
      403,
    );
  }
  return view;
}
