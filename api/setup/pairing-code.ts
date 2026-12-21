import { AdminHttpError } from '#engine/admin/errors.ts';
import { certificatePin } from '#engine/facade/identity.ts';
import { Buffer } from 'node:buffer';

const FACADE = 'communico-facade-v1:';
const HOME = 'communico-home-v1:';

export type FacadePairingCode = {
  node: string;
  url: string;
  facadePin: string;
  facadeCertPem: string;
  acme: 'off' | 'staging' | 'production';
};

type HomeEnrollmentCode = {
  bundle: Record<string, unknown>;
  homeCertPem: string;
};

function invalidCode() {
  return new AdminHttpError(
    400,
    'invalid_pairing_code',
    'Invalid pairing code',
  );
}

function encode(prefix: string, value: Record<string, unknown>): string {
  return prefix + Buffer.from(JSON.stringify(value)).toString('base64url');
}

function decode(prefix: string, raw: string): Record<string, unknown> {
  const code = raw.trim();
  if (!code.startsWith(prefix)) throw invalidCode();
  const contents = code.slice(prefix.length);
  if (!/^[A-Za-z0-9_-]+$/.test(contents)) throw invalidCode();
  try {
    const bytes = Buffer.from(contents, 'base64url');
    if (bytes.toString('base64url') !== contents) throw invalidCode();
    const value = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    );
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw invalidCode();
    }
    return value;
  } catch {
    throw invalidCode();
  }
}

function matchingCertificate(pem: unknown, pin: unknown): string {
  if (
    typeof pem !== 'string' || typeof pin !== 'string' ||
    !/^[a-f0-9]{64}$/.test(pin) ||
    !/^-----BEGIN CERTIFICATE-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END CERTIFICATE-----$/
      .test(pem.trim())
  ) throw invalidCode();
  // The trust store may accept several PEMs; admit only the pinned one.
  const certificate = pem.trim() + '\n';
  try {
    if (certificatePin(certificate) === pin) return certificate;
  } catch {
    // Invalid X.509 data and pin mismatch have the same public outcome.
  }
  throw invalidCode();
}

export function encodeFacadePairingCode(payload: FacadePairingCode): string {
  return encode(FACADE, payload);
}

export function decodeFacadePairingCode(raw: string): FacadePairingCode {
  const payload = decode(FACADE, raw);
  const { node, url, facadePin, facadeCertPem, acme } = payload;
  const address = typeof url === 'string' ? URL.parse(url) : null;
  if (
    Object.keys(payload).length !== 5 || typeof node !== 'string' ||
    !node.trim() ||
    !address || address.protocol !== 'https:' || address.username ||
    address.password || address.pathname !== '/' || address.search ||
    address.hash ||
    typeof facadePin !== 'string' ||
    (acme !== 'off' && acme !== 'staging' && acme !== 'production')
  ) throw invalidCode();
  return {
    node,
    url: address.origin,
    facadePin,
    facadeCertPem: matchingCertificate(facadeCertPem, facadePin),
    acme,
  };
}

export function encodeHomeEnrollmentCode(
  payload: HomeEnrollmentCode,
): string {
  return encode(HOME, payload);
}

export function decodeHomeEnrollmentCode(raw: string): HomeEnrollmentCode {
  const payload = decode(HOME, raw);
  const { bundle, homeCertPem } = payload;
  if (
    Object.keys(payload).length !== 2 || !bundle ||
    typeof bundle !== 'object' || Array.isArray(bundle)
  ) throw invalidCode();
  const record = bundle as Record<string, unknown>;
  return {
    bundle: record,
    homeCertPem: matchingCertificate(homeCertPem, record.homePin),
  };
}
