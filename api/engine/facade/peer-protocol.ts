import { canonicalJson } from '#engine/canonical.ts';
import {
  type CanonicalOperationId,
  canonicalOperationId,
  integer,
  LinkError,
  object,
  type PeerRosterEntry,
  signedPeerRosterOf,
  text,
} from './protocol.ts';
import { mediaIssuedBy } from '#engine/media.ts';

export const PEER_PREFIX = '/_communico/peer/v1/';
export function peerInitiator(a: string, b: string) {
  return a < b ? a : b;
}
export type PeerStatus = {
  node: string;
  connected: boolean;
  rosterRevision: number;
};
function bad(): never {
  throw new LinkError('LINK_BAD_RECORD', 'invalid peer message', 400);
}
function exact(raw: unknown, fields: string[]) {
  const row = object(raw);
  if (
    Object.keys(row).length !== fields.length ||
    fields.some((k) => !Object.hasOwn(row, k))
  ) bad();
  return row;
}
export function peerStatusOf(raw: unknown): PeerStatus {
  const r = exact(raw, ['node', 'connected', 'rosterRevision']);
  if (typeof r.connected !== 'boolean') bad();
  return {
    node: text(r.node),
    connected: r.connected,
    rosterRevision: integer(r.rosterRevision),
  };
}
const reports = new WeakMap<
  object,
  Map<string, { peers: PeerStatus[]; observed: number }>
>();
export function reportPeers(db: object, id: string, peers: PeerStatus[]) {
  const map = reports.get(db) ?? new Map();
  map.set(id, { peers, observed: Date.now() });
  reports.set(db, map);
}
export function reportedPeers(db: object, id: string) {
  return reports.get(db)?.get(id);
}

export function peerHelloOf(raw: unknown, peer: PeerRosterEntry) {
  const row = exact(raw, ['node', 'incarnation', 'roster']);
  if (row.node !== peer.node || row.incarnation !== peer.incarnation) bad();
  const roster = signedPeerRosterOf(row.roster);
  if (canonicalJson(row.roster) !== canonicalJson(roster)) bad();
  return roster;
}
export type Cursor = { stream: string; through: number };
export type PeerOperation = {
  id: CanonicalOperationId;
  type: string;
  payload: unknown;
};
export type Page = Cursor & { after: number; operations: PeerOperation[] };
const streams: Record<string, string> = {
  'room-replica': 'room:',
  'account-auth': 'authority:@',
  'to-device': 'to-device:@',
  'device-operation': 'devices:@',
  'device-publication': 'device-publications:@',
  'signing-operation': 'signing:@',
  'signature-operation': 'signatures:@',
  'domain-operation': 'domain:@',
};
export function peerStream(stream: string) {
  return Object.values(streams).some((prefix) => stream.startsWith(prefix)) ||
    /^roaming:v[235]:[0-9]+:@/.test(stream);
}
export function allowedOperation(type: string, stream: string) {
  return type === 'roaming'
    ? /^roaming:v[235]:[0-9]+:@/.test(stream)
    : Object.hasOwn(streams, type) && stream.startsWith(streams[type]);
}
function validatePayload(
  type: string,
  stream: string,
  raw: unknown,
  peer: PeerRosterEntry,
) {
  if (!allowedOperation(type, stream)) bad();
  if (type === 'room-replica') {
    const { manifest, refs } = exact(raw, ['manifest', 'refs']);
    const room = object(manifest);
    if (
      !Array.isArray(refs) || stream !== 'room:' + text(room.roomId) ||
      room.version !== 1 || !Array.isArray(room.events) ||
      !Array.isArray(room.steps) ||
      !Array.isArray(room.stays) || !Array.isArray(room.boundaries) ||
      !room.steps.length || !room.events.length ||
      new Set(refs).size !== refs.length
    ) bad();
    text(room.roomVersion);
    integer(room.cut, integer(room.after) + 1);
    refs.forEach(text);
    return;
  }
  const envelope = exact(raw, ['body', 'version', 'signature']);
  text(envelope.signature);
  const body = object(envelope.body), version = integer(envelope.version, 1);
  if (
    body.source !== peer.node || body.incarnation !== peer.incarnation ||
    body.pairing !== peer.pairing
  ) bad();
  const user = text(body.localpart) + ':' + text(body.server);
  if (type === 'roaming') {
    if (
      ![2, 3, 5].includes(version) ||
      stream !==
        `roaming:v${version}:${integer(body.grantRevision, 1)}:@${user}`
    ) bad();
  } else {
    if (
      stream !== streams[type] + user ||
      body.kind !== (type === 'account-auth' ? 'session-authority' : type)
    ) bad();
    if (
      version > (type === 'domain-operation' ? 3 : type === 'to-device' ? 2 : 1)
    ) bad();
  }
}
export function peerAckOf(raw: unknown): Cursor[] {
  if (!Array.isArray(raw)) bad();
  const seen = new Set<string>();
  return raw.map((value) => {
    const r = exact(value, ['stream', 'through']), stream = text(r.stream);
    if (!peerStream(stream) || seen.has(stream)) bad();
    seen.add(stream);
    return { stream, through: integer(r.through) };
  });
}
export function peerPullOf(raw: unknown, peer: PeerRosterEntry) {
  const row = exact(raw, ['ack', 'pages']);
  if (!Array.isArray(row.pages)) bad();
  const seen = new Set<string>();
  const pages = row.pages.map((item): Page => {
    const page = exact(item, ['stream', 'through', 'after', 'operations']);
    const after = integer(page.after),
      through = integer(page.through, after + 1);
    if (
      !peerStream(text(page.stream)) || seen.has(text(page.stream)) ||
      !Array.isArray(page.operations) ||
      page.operations.length > through - after
    ) bad();
    seen.add(text(page.stream));
    const operations = page.operations.map((value) => {
      const op = exact(value, ['id', 'type', 'payload']), type = text(op.type);
      validatePayload(type, text(page.stream), op.payload, peer);
      const id = canonicalOperationId(op.id, op.payload);
      if (id.originNode !== peer.node || id.incarnation !== peer.incarnation) {
        bad();
      }
      return { type, id, payload: op.payload };
    });
    return { stream: text(page.stream), after, through, operations };
  });
  return { ack: peerAckOf(row.ack), pages };
}
export function peerMediaOf(raw: unknown, issuer: string) {
  const r = exact(raw, ['id', 'demand', 'offset']);
  const id = text(r.id);
  if (!mediaIssuedBy(id, issuer)) bad();
  return { id, demand: text(r.demand), offset: integer(r.offset) };
}
