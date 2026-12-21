import { certificatePin, readProtectedFile } from '#engine/facade/identity.ts';
import { generateSigningKeypair } from '#engine/signing-primitives.js';
import { writeCertificate } from '#engine/tenant/certificate.ts';
import { join } from '@std/path';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';

export async function ensureLinkCertificate(
  dir: string,
  commonName: string,
  hostname?: string,
) {
  const certPath = join(dir, 'link.crt');
  const keyPath = join(dir, 'link.key');
  let cert: string, key: string;
  try {
    cert = await Deno.readTextFile(certPath);
    key = await readProtectedFile(keyPath);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
    const { privateKey } = await generateSigningKeypair() as CryptoKeyPair;
    const subjectAltName = hostname && linkSubjectName(hostname);
    await writeCertificate(privateKey, commonName, certPath, keyPath, {
      certMode: 0o600,
      subjectAltName,
    });
    cert = await Deno.readTextFile(certPath);
    key = await readProtectedFile(keyPath);
  }
  if (!new X509Certificate(cert).checkPrivateKey(createPrivateKey(key))) {
    throw new Error('The link certificate does not match its private key');
  }
  return { certPath, keyPath, pin: certificatePin(cert), cert };
}

function linkSubjectName(hostname: string) {
  const address = hostname.replace(/^\[|\]$/g, '');
  if (isIP(address)) return `IP:${address}`;
  if (!/^[A-Za-z0-9.-]+$/.test(hostname)) {
    throw new Error('Invalid TLS link hostname');
  }
  return `DNS:${hostname}`;
}
