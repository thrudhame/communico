// The link exchanges domain records, never SQL or forwarded HTTP requests.
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { matrixBase64 } from '#engine/signing-primitives.js';

export class LinkError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) {
    super(message);
    this.name = 'LinkError';
  }
}

export type Stream = {
  source: string;
  incarnation: string;
  stream: string;
};

export function streamKey(stream: Stream): string {
  return canonicalJson(streamOf(stream));
}

export type Cut = { sequence: number; hash: string };
export type LinkRecord = Stream & {
  sequence: number;
  type: string;
  version: number;
  operationId: string;
  previous: string;
  hash: string;
  payload: unknown;
};
export type Version = { major: number; minor: number };
export type Capability = { type: string; version: number };
export type Negotiation = {
  protocol: Version;
  server: string;
  required: Capability[];
};
export const LINK_VERSION: Version = { major: 1, minor: 0 };
export const MAX_FACADE_NODES = 5;
export type PeerRosterEntry = {
  node: string;
  pairing: string;
  incarnation: string;
  url: string;
  pin: string;
  signingKeyId: string;
  signingPublicKey: string;
};
export type PeerRoster = {
  version: 1;
  server: string;
  revision: number;
  homeKeyId: string;
  peers: PeerRosterEntry[];
};
export type SignedPeerRoster = PeerRoster & {
  signatures: Record<string, Record<string, string>>;
};
export const LINK_CAPABILITIES: readonly Capability[] = [{
  type: 'control',
  version: 1,
}, {
  type: 'control',
  version: 2,
}, {
  type: 'room-replica',
  version: 1,
}, {
  type: 'public-replica',
  version: 1,
}, {
  type: 'directory-replica',
  version: 1,
}, {
  type: 'ingress',
  version: 1,
}, {
  type: 'egress',
  version: 1,
}];
export const EMPTY_CUT: Cut = { sequence: 0, hash: '' };

// Supported readers are not required features of an F1 enrollment or request.
// New record types negotiate on their own page and cannot activate old readers.
export const OWNER_CONTROL_CAPABILITY: Capability = {
  type: 'owner-control',
  version: 1,
};
export const OWNER_REPLACEMENT_CAPABILITY: Capability = {
  type: 'owner-control',
  version: 2,
};
export const OWNER_MULTI_CAPABILITY: Capability = {
  type: 'owner-control',
  version: 3,
};
export const ACCOUNT_AUTH_CAPABILITY: Capability = {
  type: 'account-auth',
  version: 1,
};
export const DOMAIN_OPERATION_CAPABILITY: Capability = {
  type: 'domain-operation',
  version: 1,
};
export const DOMAIN_OPERATION_V2_CAPABILITY: Capability = {
  type: 'domain-operation',
  version: 2,
};
export const BACKUP_DELTA_CAPABILITY: Capability = {
  type: 'domain-operation',
  version: 3,
};
export type DomainReaderVersion = 1 | 2 | 3;
export const LIVE_ACTIVITY_CAPABILITY: Capability = {
  type: 'live-activity',
  version: 1,
};

// The domain owners validate snapshots and admit their original source. Elapsed
// time is receiver-local and includes any wait for their own transaction gates.
export type LiveActivity = {
  capture(pairing: string, relayPresence?: boolean): Promise<unknown>;
  apply(
    pairing: string,
    snapshot: unknown,
    elapsed: () => number,
  ): Promise<void>;
};
export const DEVICE_OPERATION_CAPABILITY: Capability = {
  type: 'device-operation',
  version: 1,
};
export const SIGNING_OPERATION_CAPABILITY: Capability = {
  type: 'signing-operation',
  version: 1,
};
export const SIGNATURE_OPERATION_CAPABILITY: Capability = {
  type: 'signature-operation',
  version: 1,
};
export const KEY_BOOTSTRAP_CAPABILITY: Capability = {
  type: 'key-bootstrap',
  version: 1,
};
export const KEY_HISTORY_CAPABILITY: Capability = {
  type: 'key-history',
  version: 1,
};
export const DEVICE_PUBLICATION_CAPABILITY: Capability = {
  type: 'device-publication',
  version: 1,
};
export const DEVICE_FALLBACK_CAPABILITY: Capability = {
  type: 'device-fallback',
  version: 1,
};
export const KEY_BOOTSTRAP_V2_CAPABILITY: Capability = {
  type: 'key-bootstrap',
  version: 2,
};
export const KEY_HISTORY_V2_CAPABILITY: Capability = {
  type: 'key-history',
  version: 2,
};
export const TO_DEVICE_CAPABILITY: Capability = {
  type: 'to-device',
  version: 1,
};
export const RETAINED_TO_DEVICE_CAPABILITY: Capability = {
  type: 'to-device',
  version: 2,
};
export const SYMMETRIC_ROOM_CAPABILITY: Capability = {
  type: 'room-replica',
  version: 2,
};
export const RETAINED_INGRESS_CAPABILITY: Capability = {
  type: 'ingress',
  version: 4,
};
export const RETAINED_ROOM_CAPABILITY: Capability = {
  type: 'room-replica',
  version: 3,
};
export const RETAINED_MEMBERSHIP_CAPABILITY: Capability = {
  type: 'membership-operation',
  version: 2,
};
export const RETAINED_CREDENTIAL_CAPABILITY: Capability = {
  type: 'account-auth',
  version: 2,
};
export const RETAINED_DOMAIN_CAPABILITY: Capability = {
  type: 'domain-operation',
  version: 4,
};
export const RETAINED_DEVICE_CAPABILITY: Capability = {
  type: 'device-operation',
  version: 2,
};
export const RETAINED_CUSTODY_CAPABILITY: Capability = {
  type: 'owner-control',
  version: 3,
};
export const RETAINED_EGRESS_CAPABILITY: Capability = {
  type: 'egress',
  version: 2,
};
export const RETAINED_REPLAY_READERS: readonly Capability[] = [
  RETAINED_CUSTODY_CAPABILITY,
  RETAINED_EGRESS_CAPABILITY,
  RETAINED_INGRESS_CAPABILITY,
  RETAINED_ROOM_CAPABILITY,
  RETAINED_MEMBERSHIP_CAPABILITY,
  RETAINED_CREDENTIAL_CAPABILITY,
  RETAINED_DOMAIN_CAPABILITY,
  RETAINED_DEVICE_CAPABILITY,
  RETAINED_TO_DEVICE_CAPABILITY,
];

export const RESTORE_SEAL_CAPABILITY: Capability = {
  type: 'restore-seal',
  version: 1,
};

export function isRetainedReplayRecord(record: Capability): boolean {
  return RETAINED_REPLAY_READERS.some(({ type, version }) =>
    record.type === type && record.version === version
  );
}

export function supportsRetainedReplay(raw: unknown): boolean {
  return Array.isArray(raw) &&
    RETAINED_REPLAY_READERS.every((cap) =>
      raw.some((reader) =>
        reader?.type === cap.type && reader?.version === cap.version
      )
    );
}
export const MEMBERSHIP_DIRECTORY_CAPABILITY: Capability = {
  type: 'directory-replica',
  version: 2,
};
export const MEMBERSHIP_OPERATION_CAPABILITY: Capability = {
  type: 'membership-operation',
  version: 1,
};
export const OWNER_INGRESS_CAPABILITY: Capability = {
  type: 'ingress',
  version: 2,
};
export const ROUTED_INGRESS_CAPABILITY: Capability = {
  type: 'ingress',
  version: 3,
};
export const MEDIA_COPY_CAPABILITY: Capability = {
  type: 'media-copy',
  version: 1,
};
export const MEDIA_WANTS_CAPABILITY: Capability = {
  type: 'media-wants',
  version: 1,
};
export const MANAGED_TLS_CAPABILITY: Capability = {
  type: 'managed-tls',
  version: 1,
};
export const EGRESS_NEVER_GRANTED_CAPABILITY: Capability = {
  type: 'egress-never-granted',
  version: 1,
};
// Readiness of this record reader is not permission to roam at either ingress.
export const ROAMING_CAPABILITY: Capability = { type: 'roaming', version: 1 };
export const ROAMING_ACCESS_CAPABILITY: Capability = {
  type: 'roaming',
  version: 2,
};
export const ROAMING_DEVICES_CAPABILITY: Capability = {
  type: 'roaming',
  version: 3,
};
export const ROAMING_KEYS_CAPABILITY: Capability = {
  type: 'roaming',
  version: 4,
};
export const ROAMING_INBOX_CAPABILITY: Capability = {
  type: 'roaming',
  version: 5,
};
export const ROAMING_READY_CAPABILITY: Capability = {
  type: 'roaming',
  version: 6,
};
export const roamingStream = (user: string, grant: number, version = 1) =>
  `roaming:v${version}:${grant}:${user}`;
export function roamingCapability(stream: Stream): Capability | undefined {
  if (stream.stream.startsWith('roaming:v1:')) return ROAMING_CAPABILITY;
  if (stream.stream.startsWith('roaming:v2:')) return ROAMING_ACCESS_CAPABILITY;
  if (stream.stream.startsWith('roaming:v3:')) {
    return ROAMING_DEVICES_CAPABILITY;
  }
  if (stream.stream.startsWith('roaming:v4:')) return ROAMING_KEYS_CAPABILITY;
  if (stream.stream.startsWith('roaming:v5:')) return ROAMING_INBOX_CAPABILITY;
  if (stream.stream.startsWith('roaming:v6:')) return ROAMING_READY_CAPABILITY;
}
export const isRoamingStream = (stream: Stream) => !!roamingCapability(stream);

/** Being able to decode v3 does not admit its effects for an account. */
export async function requireRoamingDeviceSelection(
  stream: Stream,
  selected: () => boolean | Promise<boolean> | undefined,
): Promise<void> {
  if (
    roamingCapability(stream) === ROAMING_DEVICES_CAPABILITY &&
    !await selected()
  ) {
    throw new LinkError(
      'LINK_ROAMING_NOT_SELECTED',
      'roaming devices are not selected',
      503,
    );
  }
}

export function supportsRoaming(raw: unknown, version = 1): boolean {
  return Array.isArray(raw) &&
    raw.some((entry) =>
      entry?.type === ROAMING_CAPABILITY.type &&
      entry?.version === version
    );
}

export const LINK_SUPPORTED: readonly Capability[] = [
  ...LINK_CAPABILITIES,
  RESTORE_SEAL_CAPABILITY,
  ROAMING_CAPABILITY,
  ROAMING_ACCESS_CAPABILITY,
  ROAMING_DEVICES_CAPABILITY,
  ROAMING_KEYS_CAPABILITY,
  ROAMING_INBOX_CAPABILITY,
  ROAMING_READY_CAPABILITY,
  EGRESS_NEVER_GRANTED_CAPABILITY,
  OWNER_CONTROL_CAPABILITY,
  OWNER_REPLACEMENT_CAPABILITY,
  OWNER_MULTI_CAPABILITY,
  ACCOUNT_AUTH_CAPABILITY,
  DOMAIN_OPERATION_CAPABILITY,
  DOMAIN_OPERATION_V2_CAPABILITY,
  BACKUP_DELTA_CAPABILITY,
  LIVE_ACTIVITY_CAPABILITY,
  DEVICE_OPERATION_CAPABILITY,
  SIGNING_OPERATION_CAPABILITY,
  SIGNATURE_OPERATION_CAPABILITY,
  KEY_BOOTSTRAP_CAPABILITY,
  KEY_HISTORY_CAPABILITY,
  DEVICE_PUBLICATION_CAPABILITY,
  DEVICE_FALLBACK_CAPABILITY,
  KEY_BOOTSTRAP_V2_CAPABILITY,
  KEY_HISTORY_V2_CAPABILITY,
  TO_DEVICE_CAPABILITY,
  SYMMETRIC_ROOM_CAPABILITY,
  MEMBERSHIP_DIRECTORY_CAPABILITY,
  MEMBERSHIP_OPERATION_CAPABILITY,
  ROUTED_INGRESS_CAPABILITY,
  OWNER_INGRESS_CAPABILITY,
  MEDIA_COPY_CAPABILITY,
  MEDIA_WANTS_CAPABILITY,
  MANAGED_TLS_CAPABILITY,
];

function bad(message: string): never {
  throw new LinkError('LINK_BAD_RECORD', message, 400);
}
export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    bad('expected object');
  }
  return value as Record<string, unknown>;
}
export function text(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    bad('expected nonempty string');
  }
  return value;
}
export function integer(value: unknown, min = 0): number {
  if (
    typeof value !== 'number' || !Number.isSafeInteger(value) || value < min
  ) {
    bad('expected safe integer');
  }
  return value;
}
function signingKeyId(value: unknown): string {
  const id = text(value);
  if (!/^ed25519:[A-Za-z0-9_]+$/.test(id)) bad('invalid signing key ID');
  return id;
}
function signingPublicKey(value: unknown): string {
  const key = text(value);
  try {
    matrixBase64(key, 32);
  } catch {
    bad('invalid signing public key');
  }
  return key;
}
export function peerRosterEntryOf(raw: unknown): PeerRosterEntry {
  const value = object(raw);
  const pin = text(value.pin);
  if (!/^[a-f0-9]{64}$/.test(pin)) bad('invalid peer certificate pin');
  let url: URL;
  try {
    url = new URL(text(value.url));
  } catch {
    bad('invalid peer URL');
  }
  if (
    url.protocol !== 'https:' || url.username || url.password || url.search ||
    url.hash || url.pathname !== '/'
  ) bad('invalid peer URL');
  return {
    node: text(value.node),
    pairing: text(value.pairing),
    incarnation: text(value.incarnation),
    url: url.origin,
    pin,
    signingKeyId: signingKeyId(value.signingKeyId),
    signingPublicKey: signingPublicKey(value.signingPublicKey),
  };
}
export function peerRosterOf(raw: unknown): PeerRoster {
  const value = object(raw);
  if (value.version !== 1) bad('unsupported peer roster version');
  if (!Array.isArray(value.peers)) bad('peer roster peers must be an array');
  if (value.peers.length > MAX_FACADE_NODES) bad('too many facade peers');
  const nodes = new Set<string>();
  const peers = value.peers.map((raw) => {
    const peer = peerRosterEntryOf(raw);
    if (nodes.has(peer.node)) bad('duplicate facade peer node');
    nodes.add(peer.node);
    return peer;
  });
  return {
    version: 1,
    server: text(value.server),
    revision: integer(value.revision),
    homeKeyId: signingKeyId(value.homeKeyId),
    peers,
  };
}
export function signedPeerRosterOf(raw: unknown): SignedPeerRoster {
  const roster = peerRosterOf(raw);
  const signatures: Record<string, Record<string, string>> = {};
  for (
    const [server, entries] of Object.entries(object(object(raw).signatures))
  ) {
    const target: Record<string, string> = signatures[server] = {};
    for (const [keyId, signature] of Object.entries(object(entries))) {
      target[signingKeyId(keyId)] = text(signature);
      try {
        matrixBase64(signature, 64);
      } catch {
        bad('invalid peer roster signature');
      }
    }
  }
  return { ...roster, signatures };
}
function digest(value: unknown): string {
  try {
    return createHash('sha256').update(canonicalJson(value)).digest('hex');
  } catch (error) {
    if (error instanceof LinkError) throw error;
    bad('record is not canonical JSON');
  }
}

export type CanonicalOperationId = {
  originNode: string;
  incarnation: string;
  opId: string;
  payloadHash: string;
};

/** Build an origin-preserving logical ID, or authenticate one against its
 * original payload when fan-out delivers the same operation over another link. */
export function canonicalOperationId(
  originNode: string,
  incarnation: string,
  opId: string,
  payload: unknown,
): CanonicalOperationId;
export function canonicalOperationId(
  raw: unknown,
  payload: unknown,
): CanonicalOperationId;
export function canonicalOperationId(
  rawOrOrigin: unknown,
  payloadOrIncarnation: unknown,
  opId?: string,
  payload?: unknown,
): CanonicalOperationId {
  if (
    typeof rawOrOrigin === 'string' &&
    typeof payloadOrIncarnation === 'string' && typeof opId === 'string' &&
    arguments.length === 4
  ) {
    return {
      originNode: text(rawOrOrigin),
      incarnation: text(payloadOrIncarnation),
      opId: text(opId),
      payloadHash: digest(payload),
    };
  }
  const value = object(rawOrOrigin);
  const id = {
    originNode: text(value.originNode),
    incarnation: text(value.incarnation),
    opId: text(value.opId),
    payloadHash: text(value.payloadHash),
  };
  if (
    canonicalJson(Object.keys(value).sort()) !== canonicalJson([
      'originNode',
      'incarnation',
      'opId',
      'payloadHash',
    ].sort())
  ) bad('unexpected canonical operation identity');
  if (
    !/^[a-f0-9]{64}$/.test(id.payloadHash) ||
    id.payloadHash !== digest(payloadOrIncarnation)
  ) {
    throw new LinkError(
      'LINK_DIVERGED',
      'canonical operation payload digest mismatch',
    );
  }
  return id;
}

export function recordHash(record: Omit<LinkRecord, 'hash'>): string {
  return digest(record);
}
export function streamOf(raw: unknown): Stream {
  const value = object(raw);
  return {
    source: text(value.source),
    incarnation: text(value.incarnation),
    stream: text(value.stream),
  };
}
export function cutOf(raw: unknown): Cut {
  const value = object(raw);
  const sequence = integer(value.sequence);
  const hash = value.hash;
  if (
    typeof hash !== 'string' ||
    (sequence === 0 ? hash !== '' : !/^[a-f0-9]{64}$/.test(hash))
  ) {
    bad('invalid cut digest');
  }
  return { sequence, hash };
}
export function recordOf(raw: unknown): LinkRecord {
  const value = object(raw);
  const hash = text(value.hash);
  const previous = value.previous;
  if (
    typeof previous !== 'string' ||
    (previous !== '' && !/^[a-f0-9]{64}$/.test(previous))
  ) {
    bad('invalid predecessor digest');
  }
  if (!Object.hasOwn(value, 'payload')) bad('missing payload');
  const record = {
    ...streamOf(raw),
    sequence: integer(value.sequence, 1),
    type: text(value.type),
    version: integer(value.version, 1),
    operationId: text(value.operationId),
    previous,
    payload: value.payload,
  };
  if (recordHash(record) !== hash) {
    throw new LinkError('LINK_DIVERGED', 'record digest mismatch');
  }
  return { ...record, hash };
}
export function negotiate(
  raw: unknown,
  server: string,
  supported: readonly Capability[],
): Negotiation {
  const value = object(raw);
  const protocol = object(value.protocol);
  const major = integer(protocol.major, 1);
  const minor = integer(protocol.minor);
  if (major !== LINK_VERSION.major) {
    throw new LinkError('LINK_VERSION_MISMATCH', 'unsupported link major');
  }
  if (text(value.server) !== server) {
    throw new LinkError('LINK_IDENTITY_MISMATCH', 'wrong logical server', 403);
  }
  if (!Array.isArray(value.required)) {
    bad('required capabilities must be an array');
  }
  const required = value.required.map((raw) => {
    const item = object(raw);
    return { type: text(item.type), version: integer(item.version, 1) };
  });
  for (const item of required) {
    if (
      !supported.some((candidate) =>
        candidate.type === item.type && candidate.version === item.version
      )
    ) {
      throw new LinkError(
        'LINK_CAPABILITY_MISMATCH',
        'unsupported required record type',
      );
    }
  }
  return {
    protocol: { major, minor: Math.min(minor, LINK_VERSION.minor) },
    server,
    required,
  };
}

export function assertCapability(
  record: LinkRecord,
  supported: readonly Capability[],
): void {
  const roaming = roamingCapability(record);
  if (
    (record.type === ROAMING_CAPABILITY.type) !== !!roaming ||
    (roaming && roaming.version !== record.version)
  ) {
    bad('roaming records must use their own versioned stream');
  }
  if (
    !supported.some((item) =>
      item.type === record.type && item.version === record.version
    )
  ) {
    throw new LinkError('LINK_CAPABILITY_MISMATCH', 'unsupported record type');
  }
}
