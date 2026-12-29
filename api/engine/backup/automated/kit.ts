import * as age from '@age/age-encryption';
import { canonicalJson } from '#engine/canonical.ts';
import { Buffer } from 'node:buffer';

export type BackupRole = 'home' | 'facade';

export type WriterKeyPair = {
  keyId: string;
  publicKeyB64: string;
  privateKeyPkcs8B64: string;
};

export type RecoveryKit = {
  format: 1;
  installationId: string;
  role: BackupRole;
  recipient: string;
  recipientFingerprint: string;
  writerKeyId: string;
  writerPublicKeyB64: string;
  identity: string;
  createdAt: string;
};

export type RecoveryChecklist = Omit<RecoveryKit, 'identity'>;

export type EncryptedChallenge = {
  nonce: string;
  ciphertextB64: string;
  recipient: string;
};

export type PublicCommitPayload = {
  format: 1;
  repositoryId: string;
  role: BackupRole;
  writerKeyId: string;
  sequence: number;
  cutAt: string;
  recipient: string;
  manifestObjectId: string;
  manifestSha256: string;
  inventoryRootId: string;
  inventoryRootSha256: string;
  referencedObjectIds: string[];
};

export type SignedCommitRecord = {
  kind: 'commit';
  payload: PublicCommitPayload;
  signatureB64: string;
};

export type RetentionDecisionPayload = {
  format: 1;
  repositoryId: string;
  writerKeyId: string;
  action: 'pin' | 'unpin' | 'retire';
  pointId: string;
  issuedAt: string;
};

export type SignedRetentionRecord = {
  kind: 'retention';
  payload: RetentionDecisionPayload;
  signatureB64: string;
};

const encoder = new TextEncoder();
const recoveryKitKeys = [
  'createdAt',
  'format',
  'identity',
  'installationId',
  'recipient',
  'recipientFingerprint',
  'role',
  'writerKeyId',
  'writerPublicKeyB64',
];

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function base64ToBytes(
  encoded: string,
  expectedLength?: number,
): Uint8Array<ArrayBuffer> {
  if (typeof encoded !== 'string') throw new Error('base64 value required');
  const bytes = Buffer.from(encoded, 'base64');
  if (
    bytes.toString('base64') !== encoded ||
    (expectedLength !== undefined && bytes.length !== expectedLength)
  ) {
    throw new Error('invalid base64 value');
  }
  const out = new Uint8Array(new ArrayBuffer(bytes.length));
  out.set(bytes);
  return out;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', bytes as BufferSource),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

function randomHex(size: number): string {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('recovery kit requires ' + field);
  }
  return value;
}

function parseKitObject(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('recovery kit must be a JSON object');
  }
  const record = value as Record<string, unknown>;
  const actualKeys = Object.keys(record).sort();
  if (canonicalJson(actualKeys) !== canonicalJson(recoveryKitKeys)) {
    throw new Error('recovery kit has missing or unknown fields');
  }
  return record;
}

async function importWriterPublicKey(
  writerPublicKeyB64: string,
): Promise<CryptoKey> {
  return await crypto.subtle.importKey(
    'raw',
    base64ToBytes(writerPublicKeyB64, 32),
    'Ed25519',
    false,
    ['verify'],
  );
}

async function signPayload(
  kind: 'commit' | 'retention',
  payload: unknown,
  writerPrivateKeyPkcs8B64: string,
): Promise<string> {
  const privateKey = await crypto.subtle.importKey(
    'pkcs8',
    base64ToBytes(writerPrivateKeyPkcs8B64),
    'Ed25519',
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign(
    'Ed25519',
    privateKey,
    encoder.encode(canonicalJson({ kind, payload })),
  );
  return bytesToBase64(new Uint8Array(signature));
}

async function verifyPayload(
  kind: 'commit' | 'retention',
  payload: unknown,
  signatureB64: string,
  writerPublicKeyB64: string,
): Promise<boolean> {
  try {
    return await crypto.subtle.verify(
      'Ed25519',
      await importWriterPublicKey(writerPublicKeyB64),
      base64ToBytes(signatureB64, 64),
      encoder.encode(canonicalJson({ kind, payload })),
    );
  } catch {
    return false;
  }
}

export async function generateWriterKeyPair(): Promise<WriterKeyPair> {
  const pair = await crypto.subtle.generateKey('Ed25519', true, [
    'sign',
    'verify',
  ]);
  if (!('privateKey' in pair)) throw new Error('Ed25519 key pair required');
  const publicKey = new Uint8Array(
    await crypto.subtle.exportKey('raw', pair.publicKey),
  );
  const privateKey = new Uint8Array(
    await crypto.subtle.exportKey('pkcs8', pair.privateKey),
  );
  return {
    keyId: (await sha256Hex(publicKey)).slice(0, 16),
    publicKeyB64: bytesToBase64(publicKey),
    privateKeyPkcs8B64: bytesToBase64(privateKey),
  };
}

export async function recipientFingerprint(recipient: string): Promise<string> {
  return await sha256Hex(encoder.encode(recipient));
}

export async function generateRecoveryKit(input: {
  installationId: string;
  role: BackupRole;
  writerKeyId: string;
  writerPublicKeyB64: string;
  createdAt?: string;
}): Promise<RecoveryKit> {
  const identity = await age.generateX25519Identity();
  const recipient = await age.identityToRecipient(identity);
  return {
    format: 1,
    installationId: input.installationId,
    role: input.role,
    recipient,
    recipientFingerprint: await recipientFingerprint(recipient),
    writerKeyId: input.writerKeyId,
    writerPublicKeyB64: input.writerPublicKeyB64,
    identity,
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

export function extractRecoveryChecklist(kit: RecoveryKit): RecoveryChecklist {
  return {
    format: kit.format,
    installationId: kit.installationId,
    role: kit.role,
    recipient: kit.recipient,
    recipientFingerprint: kit.recipientFingerprint,
    writerKeyId: kit.writerKeyId,
    writerPublicKeyB64: kit.writerPublicKeyB64,
    createdAt: kit.createdAt,
  };
}

export function formatRecoveryKit(kit: RecoveryKit): string {
  return JSON.stringify(kit, null, 2) + '\n';
}

export async function parseRecoveryKit(text: string): Promise<RecoveryKit> {
  const value = parseKitObject(text);
  if (value.format !== 1) throw new Error('unsupported recovery kit format');
  if (value.role !== 'home' && value.role !== 'facade') {
    throw new Error('recovery kit has an invalid role');
  }
  const kit: RecoveryKit = {
    format: 1,
    installationId: requiredString(value.installationId, 'installationId'),
    role: value.role,
    recipient: requiredString(value.recipient, 'recipient'),
    recipientFingerprint: requiredString(
      value.recipientFingerprint,
      'recipientFingerprint',
    ),
    writerKeyId: requiredString(value.writerKeyId, 'writerKeyId'),
    writerPublicKeyB64: requiredString(
      value.writerPublicKeyB64,
      'writerPublicKeyB64',
    ),
    identity: requiredString(value.identity, 'identity'),
    createdAt: requiredString(value.createdAt, 'createdAt'),
  };
  await importWriterPublicKey(kit.writerPublicKeyB64);
  let derivedRecipient: string;
  try {
    derivedRecipient = await age.identityToRecipient(kit.identity);
  } catch (error) {
    throw new Error('recovery kit identity is invalid', { cause: error });
  }
  if (derivedRecipient !== kit.recipient) {
    throw new Error('recovery kit recipient does not match its identity');
  }
  if (await recipientFingerprint(kit.recipient) !== kit.recipientFingerprint) {
    throw new Error('recovery kit recipient fingerprint does not match');
  }
  return kit;
}

export async function encryptBackupBytes(
  plaintext: Uint8Array,
  recipient: string,
): Promise<Uint8Array> {
  const encrypter = new age.Encrypter();
  encrypter.addRecipient(recipient);
  return await encrypter.encrypt(plaintext);
}

export async function decryptBackupBytes(
  ciphertext: Uint8Array,
  identity: string,
): Promise<Uint8Array> {
  const decrypter = new age.Decrypter();
  decrypter.addIdentity(identity);
  return await decrypter.decrypt(ciphertext);
}

export async function encryptBackupStream(
  stream: ReadableStream<Uint8Array>,
  recipient: string,
): Promise<ReadableStream<Uint8Array>> {
  const encrypter = new age.Encrypter();
  encrypter.addRecipient(recipient);
  return await encrypter.encrypt(stream);
}

export async function decryptBackupStream(
  stream: ReadableStream<Uint8Array>,
  identity: string,
): Promise<ReadableStream<Uint8Array>> {
  const decrypter = new age.Decrypter();
  decrypter.addIdentity(identity);
  return await decrypter.decrypt(stream);
}

export async function createKitChallenge(
  recipient: string,
): Promise<{ expectedToken: string; challenge: EncryptedChallenge }> {
  const expectedToken = randomHex(32);
  const ciphertext = await encryptBackupBytes(
    encoder.encode(expectedToken),
    recipient,
  );
  return {
    expectedToken,
    challenge: {
      nonce: crypto.randomUUID(),
      ciphertextB64: bytesToBase64(ciphertext),
      recipient,
    },
  };
}

export async function answerKitChallenge(
  challenge: EncryptedChallenge,
  identity: string,
): Promise<string> {
  if (await age.identityToRecipient(identity) !== challenge.recipient) {
    throw new Error('challenge recipient does not match the recovery kit');
  }
  const plaintext = await decryptBackupBytes(
    base64ToBytes(challenge.ciphertextB64),
    identity,
  );
  return new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
}

export function verifyKitChallenge(
  expectedToken: string,
  answeredToken: string,
): boolean {
  const expected = encoder.encode(expectedToken);
  const answered = encoder.encode(answeredToken);
  let difference = expected.length ^ answered.length;
  const length = Math.max(expected.length, answered.length);
  for (let index = 0; index < length; index++) {
    difference |= (expected[index] ?? 0) ^ (answered[index] ?? 0);
  }
  return difference === 0;
}

export async function signCommitRecord(
  payload: PublicCommitPayload,
  writerPrivateKeyPkcs8B64: string,
): Promise<SignedCommitRecord> {
  return {
    kind: 'commit',
    payload,
    signatureB64: await signPayload(
      'commit',
      payload,
      writerPrivateKeyPkcs8B64,
    ),
  };
}

export async function verifyCommitRecord(
  record: SignedCommitRecord,
  writerPublicKeyB64: string,
): Promise<boolean> {
  try {
    if (record.kind !== 'commit') return false;
    return await verifyPayload(
      'commit',
      record.payload,
      record.signatureB64,
      writerPublicKeyB64,
    );
  } catch {
    return false;
  }
}

export async function signRetentionRecord(
  payload: RetentionDecisionPayload,
  writerPrivateKeyPkcs8B64: string,
): Promise<SignedRetentionRecord> {
  return {
    kind: 'retention',
    payload,
    signatureB64: await signPayload(
      'retention',
      payload,
      writerPrivateKeyPkcs8B64,
    ),
  };
}

export async function verifyRetentionRecord(
  record: SignedRetentionRecord,
  writerPublicKeyB64: string,
): Promise<boolean> {
  try {
    if (record.kind !== 'retention') return false;
    return await verifyPayload(
      'retention',
      record.payload,
      record.signatureB64,
      writerPublicKeyB64,
    );
  } catch {
    return false;
  }
}
