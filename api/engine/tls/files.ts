import { Buffer } from 'node:buffer';
import {
  createPrivateKey,
  createPublicKey,
  X509Certificate,
} from 'node:crypto';
import { join } from 'node:path';
import { canonicalJson } from '#engine/canonical.ts';
import {
  readProtectedBytes,
  writeProtectedBytes,
} from '#engine/facade/identity.ts';
import {
  type Chain,
  chainOf,
  digestOf,
  KEY_BYTES,
  type KeyOffer,
  type KeyReceipt,
  sha256,
  TLS_BODY_BYTES,
  tlsError,
  type TlsProfile,
} from './wire.ts';

export function servingKey(bytes: Uint8Array) {
  try {
    const der = Buffer.from(bytes);
    const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    if (
      key.asymmetricKeyType !== 'ec' ||
      !der.equals(key.export({ format: 'der', type: 'pkcs8' }))
    ) throw tlsError('bad');
    const publicKey = createPublicKey(key);
    if (publicKey.export({ format: 'jwk' }).crv !== 'P-256') {
      throw tlsError('bad');
    }
    return {
      keyId: sha256(publicKey.export({ format: 'der', type: 'spki' })),
      digest: sha256(der),
    };
  } catch {
    throw tlsError('bad');
  }
}

export async function generateServingKey(): Promise<Uint8Array> {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  return new Uint8Array(
    await crypto.subtle.exportKey('pkcs8', pair.privateKey),
  );
}

// Common checks even in fixtures. The issuer policy (PR 2) additionally
// verifies the complete chain against the chosen offline trust roots.
export function validateChainIdentity(
  chain: Chain,
  name: string,
  keyId: string,
  now?: number,
) {
  try {
    const certificates = [chain.leaf, ...chain.intermediates].map((pem) =>
      new X509Certificate(pem)
    );
    const [leaf] = certificates;
    if (
      leaf.ca || leaf.subjectAltName !== `DNS:${name}` ||
      sha256(leaf.publicKey.export({ type: 'spki', format: 'der' })) !==
        keyId ||
      (now !== undefined &&
        !(Date.parse(leaf.validFrom) <= now && now < Date.parse(leaf.validTo)))
    ) throw tlsError('bad');
    if (
      new Set(certificates.map((cert) => cert.fingerprint256)).size !==
        certificates.length
    ) throw tlsError('bad');
    for (let i = 1; i < certificates.length; i++) {
      const [child, parent] = [certificates[i - 1], certificates[i]];
      if (
        !parent.ca || child.issuer !== parent.subject ||
        !child.verify(parent.publicKey) ||
        (now !== undefined &&
          !(Date.parse(parent.validFrom) <= now &&
            now < Date.parse(parent.validTo)))
      ) throw tlsError('bad');
    }
    const starts = Math.max(
      ...certificates.map((cert) => Date.parse(cert.validFrom)),
    );
    const expires = Math.min(
      ...certificates.map((cert) => Date.parse(cert.validTo)),
    );
    return (time = Date.now()) => {
      if (!(starts <= time && time < expires)) throw tlsError('bad');
    };
  } catch {
    throw tlsError('bad');
  }
}

type Kind = 'key' | 'chain';
export const materialFile = (kind: Kind, digest: string) =>
  `${kind}-${digestOf(digest)}`;

export class TlsFiles {
  readonly path: string;
  constructor(private readonly storeDir: string) {
    this.path = join(storeDir, 'managed-tls');
  }

  private async directory() {
    const before = await Deno.lstat(this.path);
    if (
      !before.isDirectory || before.isSymlink || before.uid !== Deno.uid() ||
      (before.mode! & 0o7777) !== 0o700
    ) throw tlsError('storage');
    const dir = await Deno.open(this.path, { read: true });
    try {
      const bound = await dir.stat();
      if (
        !bound.isDirectory || bound.dev !== before.dev ||
        bound.ino !== before.ino || bound.uid !== before.uid ||
        bound.mode !== before.mode
      ) throw tlsError('storage');
      return dir;
    } catch (error) {
      dir.close();
      throw error;
    }
  }

  async check(create = false): Promise<boolean> {
    try {
      if (create) {
        try {
          await Deno.mkdir(this.path, { mode: 0o700 });
        } catch (error) {
          if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
        }
        // Persist creation before a DB reference can commit, even after a
        // prior attempt failed between mkdir and its parent fsync.
        using parent = await Deno.open(this.storeDir, { read: true });
        await parent.sync();
      }
      using _dir = await this.directory();
      return true;
    } catch (error) {
      if (!create && error instanceof Deno.errors.NotFound) return false;
      throw tlsError('storage');
    }
  }

  private async read(kind: Kind, digest: string): Promise<Uint8Array> {
    try {
      using _dir = await this.directory();
      const bytes = await readProtectedBytes(
        join(this.path, materialFile(kind, digest)),
        kind === 'key' ? KEY_BYTES : TLS_BODY_BYTES,
      );
      if (sha256(bytes) !== digest) throw tlsError('storage');
      return bytes;
    } catch {
      throw tlsError('storage');
    }
  }

  async key(receipt: KeyReceipt): Promise<KeyOffer> {
    const bytes = await this.read('key', receipt.digest);
    try {
      if (servingKey(bytes).keyId !== receipt.keyId) throw tlsError('storage');
      return { ...receipt, pkcs8: Buffer.from(bytes).toString('base64') };
    } catch {
      throw tlsError('storage');
    }
  }

  async chain(digest: string): Promise<Chain> {
    try {
      return chainOf(
        JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(
            await this.read('chain', digest),
          ),
        ),
      );
    } catch {
      throw tlsError('storage');
    }
  }

  async stage(kind: Kind, digest: string, bytes: Uint8Array): Promise<void> {
    await this.check(true);
    const leaf = materialFile(kind, digest);
    const temporary = join(this.path, `.stage-${crypto.randomUUID()}`);
    try {
      using dir = await this.directory();
      await writeProtectedBytes(temporary, bytes);
      try {
        // Hard-link a synced inode with no replacement of any existing path.
        await Deno.link(temporary, join(this.path, leaf));
      } catch (error) {
        if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
        await this.read(kind, digest);
      } finally {
        await Deno.remove(temporary);
      }
      await dir.sync();
    } catch {
      await Deno.remove(temporary).catch(() => {});
      throw tlsError('storage');
    }
  }

  async account(environment: TlsProfile['environment'], expected?: string) {
    await this.check(true);
    using dir = await this.directory();
    const path = join(this.path, `acme-${environment}.pk8`);
    const read = () => readProtectedBytes(path, KEY_BYTES);
    let bytes: Uint8Array;
    try {
      bytes = await read();
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound) || expected) {
        throw tlsError('storage');
      }
      const temporary = join(this.path, `.account-${crypto.randomUUID()}`);
      try {
        await writeProtectedBytes(temporary, await generateServingKey());
        try {
          await Deno.link(temporary, path);
        } catch (error) {
          if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
        }
      } finally {
        await Deno.remove(temporary).catch(() => {});
      }
      bytes = await read();
    }
    await dir.sync();
    const { digest } = servingKey(bytes);
    if (expected && digest !== expected) throw tlsError('storage');
    return { digest, bytes: Uint8Array.from(bytes) };
  }

  async sweep(referenced: ReadonlySet<string>): Promise<void> {
    if (!await this.check()) return;
    try {
      using dir = await this.directory();
      let changed = false;
      for await (const item of Deno.readDir(this.path)) {
        if (
          /^(?:(?:key|chain)-[a-f0-9]{64}|\.stage-[a-f0-9-]{36})$/.test(
            item.name,
          ) && !referenced.has(item.name)
        ) {
          if (!item.isFile || item.isSymlink) throw tlsError('storage');
          await Deno.remove(join(this.path, item.name));
          changed = true;
        }
      }
      if (changed) await dir.sync();
    } catch {
      throw tlsError('storage');
    }
  }
}

export const chainBytes = (chain: Chain) =>
  new TextEncoder().encode(canonicalJson(chain));
