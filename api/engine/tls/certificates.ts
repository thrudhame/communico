import { Buffer } from 'node:buffer';
import { X509Certificate } from 'node:crypto';
import { join } from 'node:path';
import { AcmeProblem, base64url } from './acme-wire.ts';
import type { ManagedTlsPolicy } from './custody.ts';
import {
  type Chain,
  chainOf,
  sameTls,
  tlsError,
  type TlsProfile,
} from './wire.ts';

const stagingRoots = new URL('./letsencrypt-staging.pem', import.meta.url);
// Four self-signed roots from https://letsencrypt.org/docs/staging-environment/.
// Only the offline staging validation policy reads this file.
const DAY = 86400000;

async function openssl(
  args: string[],
  signal?: AbortSignal,
  input?: Uint8Array<ArrayBuffer>,
) {
  const child = new Deno.Command('openssl', {
    args,
    stdout: 'piped',
    stderr: 'null',
    stdin: input ? 'piped' : 'null',
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(10000)])
      : AbortSignal.timeout(10000),
  }).spawn();
  const write = async () => {
    if (input) {
      const stdin = child.stdin.getWriter();
      try {
        await stdin.write(input);
      } finally {
        await stdin.close();
      }
    }
  };
  const [status, wrote] = await Promise.allSettled([child.output(), write()]);
  if (
    status.status !== 'fulfilled' || !status.value.success ||
    wrote.status !== 'fulfilled'
  ) {
    signal?.throwIfAborted();
    throw tlsError('bad');
  }
  signal?.throwIfAborted();
  return status.value.stdout;
}

export function managedTlsPolicy(
  profile: TlsProfile,
  testing?: { issuedRoots: string[] },
): ManagedTlsPolicy {
  return {
    profile,
    async validate(chain, selected, signal) {
      if (!sameTls(profile, selected)) throw tlsError('authority');
      const dir = await Deno.makeTempDir({ prefix: 'tls-verify-' });
      try {
        const leaf = join(dir, 'leaf.pem');
        const untrusted = join(dir, 'untrusted.pem');
        const ca = join(dir, 'roots.pem');
        const roots = testing?.issuedRoots.join('\n') ??
          (profile.environment === 'staging'
            ? await Deno.readTextFile(stagingRoots)
            : undefined);
        if (roots !== undefined) await Deno.writeTextFile(ca, roots);
        await Deno.writeTextFile(leaf, chain.leaf);
        if (chain.intermediates.length) {
          await Deno.writeTextFile(
            untrusted,
            chain.intermediates.join('\n'),
          );
        }
        await openssl([
          'verify',
          '-purpose',
          'sslserver',
          '-verify_hostname',
          profile.name,
          ...(roots === undefined
            ? []
            : ['-CAfile', ca, '-no-CApath', '-no-CAstore']),
          ...(chain.intermediates.length ? ['-untrusted', untrusted] : []),
          leaf,
        ], signal);
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    },
  };
}

export async function csrFor(pkcs8: string, name: string, signal: AbortSignal) {
  return base64url(
    await openssl(
      [
        'req',
        '-new',
        '-key',
        '/dev/stdin',
        '-keyform',
        'DER',
        '-outform',
        'DER',
        '-subj',
        '/',
        '-addext',
        `subjectAltName=DNS:${name}`,
      ],
      signal,
      Uint8Array.from(Buffer.from(pkcs8, 'base64')),
    ),
  );
}

export function pemChain(text: string): Chain {
  const block =
    /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g;
  const certs = [...text.matchAll(block)].map(([pem]) => pem + '\n');
  if (!certs.length || text.replace(block, '').trim()) {
    throw new AcmeProblem('invalidChain');
  }
  try {
    return chainOf({ leaf: certs[0], intermediates: certs.slice(1) });
  } catch {
    throw new AcmeProblem('invalidChain');
  }
}

export function lifetime(pem: string | X509Certificate) {
  const cert = typeof pem === 'string' ? new X509Certificate(pem) : pem;
  const expires = Date.parse(cert.validTo);
  const notBefore = Date.parse(cert.validFrom);
  const length = expires - notBefore;
  return {
    notBefore,
    expires,
    fallback: Math.floor(expires - length / (length < 10 * DAY ? 2 : 3)),
  };
}

export async function renewalId(pem: string, signal: AbortSignal) {
  const result = new TextDecoder().decode(
    await openssl(
      ['x509', '-noout', '-serial', '-ext', 'authorityKeyIdentifier'],
      signal,
      new TextEncoder().encode(pem),
    ),
  );
  const serial = /^serial=([0-9A-F]+)$/mi.exec(result)?.[1];
  const aki =
    /Authority Key Identifier:[^\n]*\n\s*([0-9a-f]{2}(?::[0-9a-f]{2})*)\s*$/i
      .exec(result)?.[1];
  if (!serial || !aki) return;
  // OpenSSL renders the nonnegative integer (not its DER sign octet).
  // RFC 9773 uses the original DER contents including the positive sign octet.
  let even = serial.length % 2 ? '0' + serial : serial;
  if (parseInt(even[0], 16) >= 8) even = '00' + even;
  return `${base64url(Buffer.from(aki.replaceAll(':', ''), 'hex'))}.${
    base64url(Buffer.from(even, 'hex'))
  }`;
}
