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

export class TlsVerifierUnavailable extends Error {
  constructor() {
    super('managed TLS verifier unavailable');
  }
}

async function openssl(
  args: string[],
  signal?: AbortSignal,
  input?: Uint8Array<ArrayBuffer>,
) {
  const limit = AbortSignal.timeout(10000);
  const verifier = args[0] === 'verify';
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command('openssl', {
      args,
      env: { LC_ALL: 'C' },
      stdout: 'piped',
      stderr: verifier ? 'piped' : 'null',
      stdin: input ? 'piped' : 'null',
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    }).spawn();
  } catch (error) {
    signal?.throwIfAborted();
    if (verifier) throw new TlsVerifierUnavailable();
    throw error;
  }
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
  signal?.throwIfAborted();
  if (
    verifier && (limit.aborted || wrote.status !== 'fulfilled' ||
      status.status !== 'fulfilled' || (!status.value.success &&
        !/^error \d+ at \d+ depth lookup:/m.test(
          new TextDecoder().decode(status.value.stderr),
        )))
  ) {
    throw new TlsVerifierUnavailable();
  }
  if (
    status.status !== 'fulfilled' || !status.value.success ||
    wrote.status !== 'fulfilled'
  ) {
    throw tlsError('bad');
  }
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
      let dir: string | undefined;
      let cleanupFailed = false;
      try {
        const files = await (async () => {
          try {
            dir = await Deno.makeTempDir({ prefix: 'tls-verify-' });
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
            return {
              leaf,
              untrusted,
              roots: roots === undefined ? undefined : ca,
            };
          } catch {
            signal?.throwIfAborted();
            throw new TlsVerifierUnavailable();
          }
        })();
        await openssl([
          'verify',
          '-purpose',
          'sslserver',
          '-verify_hostname',
          profile.name,
          ...(files.roots === undefined
            ? []
            : ['-CAfile', files.roots, '-no-CApath', '-no-CAstore']),
          ...(chain.intermediates.length
            ? ['-untrusted', files.untrusted]
            : []),
          files.leaf,
        ], signal);
      } finally {
        try {
          if (dir) await Deno.remove(dir, { recursive: true });
        } catch {
          cleanupFailed = true;
        }
      }
      signal?.throwIfAborted();
      if (cleanupFailed) throw new TlsVerifierUnavailable();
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

export function lifetime(value: string | X509Certificate | Chain) {
  const certs = typeof value === 'string' || value instanceof X509Certificate
    ? [typeof value === 'string' ? new X509Certificate(value) : value]
    : [value.leaf, ...value.intermediates].map((pem) =>
      new X509Certificate(pem)
    );
  const expires = Math.min(...certs.map((cert) => Date.parse(cert.validTo)));
  const notBefore = Math.max(
    ...certs.map((cert) => Date.parse(cert.validFrom)),
  );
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
    /^(?:[\t ]*X509v3 Authority Key Identifier:[^\r\n]*\r?\n)?[\t ]*(?:keyid:[\t ]*)?([0-9a-f]{2}(?::[0-9a-f]{2})*)[\t ]*\r?$/im
      .exec(result)?.[1];
  if (!serial || !aki) {
    console.warn(
      'facade ACME: renewal ID unavailable; using certificate lifetime',
    );
    return;
  }
  // OpenSSL renders the nonnegative integer (not its DER sign octet).
  // RFC 9773 uses the original DER contents including the positive sign octet.
  let even = serial.length % 2 ? '0' + serial : serial;
  if (parseInt(even[0], 16) >= 8) even = '00' + even;
  return `${base64url(Buffer.from(aki.replaceAll(':', ''), 'hex'))}.${
    base64url(Buffer.from(even, 'hex'))
  }`;
}
