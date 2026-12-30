// Peer-verifiable client session credentials. The canonical payload spelling is
// part of the token: alternate JSON or base64url encodings would otherwise
// change its SHA-256 revocation digest without changing the signed claims.
import { canonicalJson } from '#engine/canonical.ts';
import type { PeerRoster } from '#engine/facade/protocol.ts';
import type { Signer } from '#engine/room/signer.ts';
import {
  b64decode,
  b64encode,
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';

export type PortableTokenKind = 'access' | 'refresh';
export type PortableTokenPayload = {
  v: 1;
  kind: PortableTokenKind;
  server: string;
  node: string;
  keyId: string;
  localpart: string;
  deviceId: string | null;
  issuedAt: number;
  expiresAt: number | null;
  jti: string;
};
export type PortableTokenClaims =
  & Omit<
    PortableTokenPayload,
    'v' | 'server' | 'keyId' | 'jti'
  >
  & { jti?: string };
export type PortableTokenIssuer = {
  readonly node: string;
  sign(claims: Omit<PortableTokenClaims, 'node'>): Promise<string>;
};
export type PortableTokenService = {
  issuer(): Promise<PortableTokenIssuer | null>;
  verify(
    token: string,
    kind: PortableTokenKind,
  ): Promise<PortableTokenPayload | null>;
};

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}
function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function decodeSegment(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const bytes = new Uint8Array(b64decode(value));
    return b64encode(bytes) === value ? bytes : null;
  } catch {
    return null;
  }
}
function payloadOf(value: unknown): PortableTokenPayload | null {
  if (!object(value)) return null;
  const keys = [
    'deviceId',
    'expiresAt',
    'issuedAt',
    'jti',
    'keyId',
    'kind',
    'localpart',
    'node',
    'server',
    'v',
  ];
  if (
    canonicalJson(Object.keys(value).sort()) !== canonicalJson(keys) ||
    value.v !== 1 || (value.kind !== 'access' && value.kind !== 'refresh') ||
    !text(value.server) || !text(value.node) || !text(value.jti) ||
    !/^ed25519:[A-Za-z0-9_]+$/.test(String(value.keyId)) ||
    !text(value.localpart) ||
    !(value.deviceId === null || text(value.deviceId)) ||
    !timestamp(value.issuedAt) ||
    !(value.expiresAt === null || timestamp(value.expiresAt))
  ) return null;
  return value as PortableTokenPayload;
}
function parse(token: string) {
  if (!token.startsWith('cm1.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const payloadBytes = decodeSegment(parts[1]);
  const signature = decodeSegment(parts[2]);
  if (!payloadBytes || !signature || signature.length !== 64) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(
      payloadBytes,
    ));
  } catch {
    return null;
  }
  const payload = payloadOf(raw);
  if (!payload) return null;
  // A revocation names the exact token hash. Require the unique signed spelling
  // rather than verifying a semantically equivalent, differently encoded token.
  if (
    b64encode(new TextEncoder().encode(canonicalJson(payload))) !== parts[1]
  ) {
    return null;
  }
  return { payload, signature };
}

export function parsePortableToken(
  token: string,
): PortableTokenPayload | null {
  return parse(token)?.payload ?? null;
}

export async function signPortableToken(
  signer: Pick<Signer, 'serverName' | 'keyId' | 'sign'>,
  claims: PortableTokenClaims,
): Promise<string> {
  const jti = claims.jti ??
    b64encode(crypto.getRandomValues(new Uint8Array(16)));
  const payload: PortableTokenPayload = {
    v: 1,
    server: signer.serverName,
    keyId: signer.keyId,
    ...claims,
    jti,
  };
  if (!payloadOf(payload)) throw new TypeError('invalid portable token claims');
  const encoded = b64encode(new TextEncoder().encode(canonicalJson(payload)));
  const signature = await signer.sign(canonicalJson(payload));
  return `cm1.${encoded}.${b64encode(matrixBase64(signature, 64))}`;
}

export async function verifyPortableToken(
  token: string,
  options: {
    server: string;
    kind: PortableTokenKind;
    roster: Pick<PeerRoster, 'server' | 'peers'> | null;
    home: { keyId: string; publicKey: string } | null;
    now?: number;
  },
): Promise<PortableTokenPayload | null> {
  const parsed = parse(token);
  if (!parsed) return null;
  const { payload, signature } = parsed;
  if (
    payload.server !== options.server || payload.kind !== options.kind ||
    (payload.expiresAt !== null && (options.now ?? Date.now()) >=
        payload.expiresAt)
  ) return null;
  let publicKey: string | undefined;
  if (payload.node === 'home') {
    if (options.home?.keyId === payload.keyId) {
      publicKey = options.home.publicKey;
    }
  } else {
    const peer = options.roster?.server === options.server
      ? options.roster.peers.find((peer) => peer.node === payload.node)
      : undefined;
    if (peer?.signingKeyId === payload.keyId) {
      publicKey = peer.signingPublicKey;
    }
  }
  if (!publicKey) return null;
  try {
    const valid = await crypto.subtle.verify(
      'Ed25519',
      await importPublicKeyFromRaw(matrixBase64(publicKey, 32)),
      signature,
      new TextEncoder().encode(canonicalJson(payload)),
    );
    return valid ? payload : null;
  } catch {
    return null;
  }
}
