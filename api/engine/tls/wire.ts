import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { canonicalJson } from '#engine/canonical.ts';
import {
  integer,
  LINK_CAPABILITIES,
  LinkError,
  MANAGED_TLS_CAPABILITY,
  object,
} from '#engine/facade/protocol.ts';

export const TLS_EXCHANGE = 'tls/exchange';
export const TLS_BODY_BYTES = 65536;
// Leave room for the link envelope and both receipts in the same response.
const TLS_CHAIN_JSON_BYTES = TLS_BODY_BYTES - 4096;
export const KEY_BYTES = 512;
const CERT_BYTES = 8192;
const MAX_INTERMEDIATES = 4;
export const TLS_REQUIRED = [...LINK_CAPABILITIES, MANAGED_TLS_CAPABILITY];

export type TlsProfile = {
  name: string;
  environment: 'production' | 'staging';
};
export type TlsBinding = {
  node: string;
  incarnation: string;
  revision: number;
  grant: string;
};
export type KeyReceipt = { generation: number; keyId: string; digest: string };
export type KeyOffer = KeyReceipt & { pkcs8: string };
export type ChainReceipt = KeyReceipt & { issue: number; chainDigest: string };
export type Chain = { leaf: string; intermediates: string[] };
export type IssuedChain = ChainReceipt & Chain;
export type ExchangeRequest = {
  offer?: KeyOffer;
  ack?: ChainReceipt;
  thumbprint?: string | null;
  chain?: IssuedChain;
};
export type ExchangeResponse = {
  keyReceipt?: KeyReceipt;
  chain?: IssuedChain;
  chainReceipt?: ChainReceipt;
};

export function tlsError(
  code: 'bad' | 'authority' | 'capability' | 'conflict' | 'storage' | 'size',
): LinkError {
  switch (code) {
    case 'bad':
      return new LinkError(
        'TLS_BAD_MATERIAL',
        'invalid managed TLS exchange',
        400,
      );
    case 'authority':
      return new LinkError(
        'TLS_AUTHORITY_CHANGED',
        'managed TLS binding is not active',
        403,
      );
    case 'capability':
      return new LinkError(
        'LINK_CAPABILITY_MISMATCH',
        'managed TLS not negotiated',
        409,
      );
    case 'conflict':
      return new LinkError(
        'TLS_DIVERGED',
        'managed TLS receipt or sequence conflicts',
        409,
      );
    case 'storage':
      return new LinkError(
        'TLS_STORAGE_FAULT',
        'managed TLS material missing or unsafe; check and restore the protected store',
        503,
      );
    case 'size':
      return new LinkError(
        'TLS_ENVELOPE_TOO_LARGE',
        'managed TLS envelope too large',
        413,
      );
  }
}

export const sha256 = (value: string | Uint8Array) =>
  createHash('sha256').update(value).digest('hex');
export const sameTls = (a: unknown, b: unknown) =>
  canonicalJson(a) === canonicalJson(b);

export function exact(
  raw: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
) {
  const row = object(raw);
  if (
    required.some((key) => !Object.hasOwn(row, key)) ||
    Object.keys(row).some((key) =>
      !required.includes(key) && !optional.includes(key)
    )
  ) throw tlsError('bad');
  return row;
}

export function profileOf(raw: unknown): TlsProfile {
  const { name, environment } = exact(raw, ['name', 'environment']);
  if (
    typeof name !== 'string' || name.length > 253 || !name.includes('.') ||
    name.endsWith('.home') || isIP(name) ||
    URL.parse(`https://${name}`)?.hostname !== name ||
    !name.split('.').every((label) =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)
    ) ||
    (environment !== 'production' && environment !== 'staging')
  ) throw tlsError('bad');
  return { name, environment };
}

export function digestOf(raw: unknown): string {
  if (typeof raw !== 'string' || !/^[0-9a-f]{64}$/.test(raw)) {
    throw tlsError('bad');
  }
  return raw;
}

export function thumbprintOf(raw: unknown): string {
  if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(raw)) {
    throw tlsError('bad');
  }
  return raw;
}

export function assertTlsEnvelope(
  raw: unknown,
  binding: TlsBinding,
  profile: TlsProfile,
  required: string[],
  optional: string[],
) {
  const body = exact(raw, [
    'protocol',
    'server',
    'required',
    'source',
    'incarnation',
    'pairing',
    'binding',
    'profile',
    ...required,
  ], optional);
  exact(body.protocol, ['major', 'minor']);
  if (
    !Array.isArray(body.required) ||
    body.required.length !== TLS_REQUIRED.length ||
    !body.required.every((raw, i) => {
      const item = exact(raw, ['type', 'version']);
      return item.type === TLS_REQUIRED[i].type &&
        item.version === TLS_REQUIRED[i].version;
    })
  ) throw tlsError('capability');
  const actual = exact(body.binding, [
    'node',
    'incarnation',
    'revision',
    'grant',
  ]);
  if (
    actual.node !== binding.node ||
    actual.incarnation !== binding.incarnation ||
    actual.revision !== binding.revision || actual.grant !== binding.grant ||
    !sameTls(profileOf(body.profile), profile)
  ) throw tlsError('authority');
  return body;
}

const keyFields = ['generation', 'keyId', 'digest'];
const chainFields = [...keyFields, 'issue', 'chainDigest'];
export function keyReceipt(raw: Record<string, unknown>): KeyReceipt {
  return {
    generation: integer(raw.generation, 1),
    keyId: digestOf(raw.keyId),
    digest: digestOf(raw.digest),
  };
}
export function keyReceiptOf(raw: unknown): KeyReceipt {
  return keyReceipt(exact(raw, keyFields));
}
export function keyOfferOf(raw: unknown): KeyOffer {
  const row = exact(raw, [...keyFields, 'pkcs8']);
  const pkcs8 = row.pkcs8;
  if (
    typeof pkcs8 !== 'string' || pkcs8.length === 0 ||
    pkcs8.length > 4 * Math.ceil(KEY_BYTES / 3)
  ) throw tlsError('bad');
  const decoded = Buffer.from(pkcs8, 'base64');
  if (decoded.length > KEY_BYTES || decoded.toString('base64') !== pkcs8) {
    throw tlsError('bad');
  }
  return { ...keyReceipt(row), pkcs8 };
}
export function chainReceipt(raw: Record<string, unknown>): ChainReceipt {
  return {
    ...keyReceipt(raw),
    issue: integer(raw.issue, 1),
    chainDigest: digestOf(raw.chainDigest),
  };
}
export function chainReceiptOf(raw: unknown): ChainReceipt {
  return chainReceipt(exact(raw, chainFields));
}
export function chainOf(raw: unknown): Chain {
  const { leaf, intermediates } = exact(raw, ['leaf', 'intermediates']);
  const pem = (value: unknown) => {
    if (
      typeof value !== 'string' || value.length > CERT_BYTES ||
      !/^-----BEGIN CERTIFICATE-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END CERTIFICATE-----\r?\n?$/
        .test(value)
    ) throw tlsError('bad');
    return value;
  };
  if (
    !Array.isArray(intermediates) || intermediates.length > MAX_INTERMEDIATES
  ) throw tlsError('bad');
  const chain = { leaf: pem(leaf), intermediates: intermediates.map(pem) };
  if (Buffer.byteLength(JSON.stringify(chain)) > TLS_CHAIN_JSON_BYTES) {
    throw tlsError('size');
  }
  return chain;
}
export function issuedChainOf(raw: unknown): IssuedChain {
  const row = exact(raw, [...chainFields, 'leaf', 'intermediates']);
  return {
    ...chainReceipt(row),
    ...chainOf({ leaf: row.leaf, intermediates: row.intermediates }),
  };
}

export function tlsResponse(value: Record<string, unknown>): Response {
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body) > TLS_BODY_BYTES) throw tlsError('size');
  return new Response(body, {
    headers: { 'content-type': 'application/json' },
  });
}

// Read only a complete, bounded UTF-8 response. A partial/lost body is not a receipt.
export async function tlsJson(
  response: Pick<Response, 'body' | 'headers'>,
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw tlsError('bad');
  try {
    const declared = Number(response.headers.get('content-length'));
    if (declared > TLS_BODY_BYTES) throw tlsError('size');
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > TLS_BODY_BYTES) throw tlsError('size');
      chunks.push(value);
    }
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(
        Buffer.concat(chunks, size),
      ),
    );
  } catch (error) {
    throw error instanceof LinkError ? error : tlsError('bad');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
