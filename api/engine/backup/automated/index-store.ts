import { canonicalJson } from '#engine/canonical.ts';
import { Buffer } from 'node:buffer';

export type ObjectIndexKey = {
  scope: string;
  encoding: string;
  plaintextSha256: string;
  recipientFingerprint: string;
};

export type ObjectIndexEntry = ObjectIndexKey & {
  objectId: string;
  ciphertextSha256: string;
  ciphertextBytes: number;
  bindingMacB64: string;
};

type UnsignedObjectIndexEntry = Omit<ObjectIndexEntry, 'bindingMacB64'>;

const encoder = new TextEncoder();

function keyJson(key: ObjectIndexKey): string {
  return canonicalJson({
    scope: key.scope,
    encoding: key.encoding,
    plaintextSha256: key.plaintextSha256,
    recipientFingerprint: key.recipientFingerprint,
  });
}

function bindingJson(entry: UnsignedObjectIndexEntry): string {
  return canonicalJson({
    scope: entry.scope,
    encoding: entry.encoding,
    plaintextSha256: entry.plaintextSha256,
    objectId: entry.objectId,
    ciphertextSha256: entry.ciphertextSha256,
    ciphertextBytes: entry.ciphertextBytes,
    recipientFingerprint: entry.recipientFingerprint,
  });
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

function sameKey(entry: ObjectIndexEntry, key: ObjectIndexKey): boolean {
  return entry.scope === key.scope &&
    entry.encoding === key.encoding &&
    entry.plaintextSha256 === key.plaintextSha256 &&
    entry.recipientFingerprint === key.recipientFingerprint;
}

export function generateIndexKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

export class AuthenticatedObjectIndex {
  private readonly entries = new Map<string, ObjectIndexEntry>();
  private readonly hmacKey: Promise<CryptoKey>;

  constructor(secret: Uint8Array) {
    if (secret.length !== 32) {
      throw new Error('backup object index requires a 32-byte HMAC secret');
    }
    const secretCopy = secret.slice();
    this.hmacKey = crypto.subtle.importKey(
      'raw',
      secretCopy as BufferSource,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
  }

  private async bindingMac(entry: UnsignedObjectIndexEntry): Promise<string> {
    const signature = await crypto.subtle.sign(
      'HMAC',
      await this.hmacKey,
      encoder.encode(bindingJson(entry)) as BufferSource,
    );
    return Buffer.from(signature).toString('base64');
  }

  async record(entry: UnsignedObjectIndexEntry): Promise<ObjectIndexEntry> {
    const recorded = {
      ...entry,
      bindingMacB64: await this.bindingMac(entry),
    };
    this.entries.set(keyJson(recorded), recorded);
    return { ...recorded };
  }

  exportEntries(): ObjectIndexEntry[] {
    return Array.from(this.entries.values(), (entry) => ({ ...entry }));
  }

  importEntries(entries: readonly ObjectIndexEntry[]): void {
    this.entries.clear();
    for (const entry of entries) {
      const imported = { ...entry };
      this.entries.set(keyJson(imported), imported);
    }
  }

  async lookupReusable(
    key: ObjectIndexKey,
    verifyRemoteExists: (objectId: string) => Promise<boolean>,
  ): Promise<ObjectIndexEntry | null> {
    const entry = this.entries.get(keyJson(key));
    if (!entry || !sameKey(entry, key)) return null;

    try {
      const expectedMac = encoder.encode(await this.bindingMac(entry));
      const actualMac = encoder.encode(entry.bindingMacB64);
      if (!constantTimeEqual(expectedMac, actualMac)) return null;
      if (!await verifyRemoteExists(entry.objectId)) return null;
      return { ...entry };
    } catch {
      return null;
    }
  }
}
