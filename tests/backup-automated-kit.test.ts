import {
  assert,
  assertEquals,
  assertFalse,
  assertNotEquals,
  assertRejects,
} from '@std/assert';
import {
  answerKitChallenge,
  createKitChallenge,
  decryptBackupBytes,
  decryptBackupStream,
  encryptBackupBytes,
  encryptBackupStream,
  extractRecoveryChecklist,
  formatRecoveryKit,
  generateRecoveryKit,
  generateWriterKeyPair,
  parseRecoveryKit,
  recipientFingerprint,
  signCommitRecord,
  signRetentionRecord,
  verifyCommitRecord,
  verifyKitChallenge,
  verifyRetentionRecord,
} from '#engine/backup/automated/kit.ts';
import { Buffer } from 'node:buffer';

function testBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = (index * 31 + 17) % 256;
  }
  return bytes;
}

function byteStream(bytes: Uint8Array, chunkSize: number) {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === bytes.length) {
        controller.close();
        return;
      }
      const end = Math.min(offset + chunkSize, bytes.length);
      controller.enqueue(bytes.slice(offset, end));
      offset = end;
    },
  });
}

function tamperBase64(encoded: string): string {
  const bytes = Uint8Array.from(Buffer.from(encoded, 'base64'));
  bytes[bytes.length - 1] ^= 1;
  return Buffer.from(bytes).toString('base64');
}

async function collect(stream: ReadableStream<Uint8Array>) {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

Deno.test('backup kit: generation, strict parsing and checklist redaction', async () => {
  const writer = await generateWriterKeyPair();
  assert(/^[0-9a-f]{16}$/.test(writer.keyId));
  assertEquals(Buffer.from(writer.publicKeyB64, 'base64').length, 32);
  const kit = await generateRecoveryKit({
    installationId: 'installation-test',
    role: 'home',
    writerKeyId: writer.keyId,
    writerPublicKeyB64: writer.publicKeyB64,
    createdAt: '2026-12-28T12:00:00.000Z',
  });
  assert(kit.identity.startsWith('AGE-SECRET-KEY-1'));
  assert(kit.recipient.startsWith('age1'));
  assertFalse(kit.recipient.startsWith('age1pq1'));
  assertEquals(
    kit.recipientFingerprint,
    await recipientFingerprint(kit.recipient),
  );
  assert(/^[0-9a-f]{64}$/.test(kit.recipientFingerprint));

  const checklist = extractRecoveryChecklist(kit);
  assertFalse('identity' in checklist);
  assertFalse(JSON.stringify(checklist).includes(kit.identity));
  assertFalse(JSON.stringify(checklist).includes('AGE-SECRET-KEY'));
  assertEquals(checklist, {
    format: 1,
    installationId: kit.installationId,
    role: kit.role,
    recipient: kit.recipient,
    recipientFingerprint: kit.recipientFingerprint,
    writerKeyId: kit.writerKeyId,
    writerPublicKeyB64: kit.writerPublicKeyB64,
    createdAt: kit.createdAt,
  });
  assertEquals(await parseRecoveryKit(formatRecoveryKit(kit)), kit);

  await assertRejects(
    () =>
      parseRecoveryKit(JSON.stringify({
        ...kit,
        writerPublicKeyB64: '!',
      })),
    Error,
    'invalid base64',
  );
  await assertRejects(
    () =>
      parseRecoveryKit(JSON.stringify({
        ...kit,
        writerPublicKeyB64: 'AAAA',
      })),
    Error,
    'invalid base64',
  );
  await assertRejects(
    () =>
      parseRecoveryKit(JSON.stringify({
        ...kit,
        recipientFingerprint: '0'.repeat(64),
      })),
    Error,
    'fingerprint',
  );
  await assertRejects(
    () =>
      parseRecoveryKit(JSON.stringify({
        ...kit,
        recipient: kit.recipient.slice(0, -1) +
          (kit.recipient.endsWith('q') ? 'r' : 'q'),
      })),
    Error,
    'recipient',
  );
  await assertRejects(
    () => parseRecoveryKit(JSON.stringify({ ...kit, unexpected: true })),
    Error,
    'unknown fields',
  );
});

Deno.test('backup kit: challenge response rejects wrong kits and tampering', async () => {
  const writer = await generateWriterKeyPair();
  const input = {
    installationId: 'installation-test',
    role: 'facade' as const,
    writerKeyId: writer.keyId,
    writerPublicKeyB64: writer.publicKeyB64,
  };
  const kit = await generateRecoveryKit(input);
  const wrongKit = await generateRecoveryKit(input);
  const { expectedToken, challenge } = await createKitChallenge(kit.recipient);
  assert(/^[0-9a-f]{64}$/.test(expectedToken));
  assert(challenge.nonce.length > 0);
  assertEquals(challenge.recipient, kit.recipient);
  const answer = await answerKitChallenge(challenge, kit.identity);
  assertEquals(answer, expectedToken);
  assert(verifyKitChallenge(expectedToken, answer));
  assertFalse(verifyKitChallenge(expectedToken, answer + '0'));
  assertFalse(verifyKitChallenge(expectedToken, '0'.repeat(64)));

  const second = await createKitChallenge(kit.recipient);
  assertNotEquals(second.expectedToken, expectedToken);
  assertNotEquals(second.challenge.ciphertextB64, challenge.ciphertextB64);
  await assertRejects(
    () => answerKitChallenge(challenge, wrongKit.identity),
    Error,
    'recipient',
  );
  await assertRejects(
    () =>
      answerKitChallenge({
        ...challenge,
        ciphertextB64: tamperBase64(challenge.ciphertextB64),
      }, kit.identity),
  );
  await assertRejects(
    () =>
      answerKitChallenge({
        ...challenge,
        recipient: wrongKit.recipient,
      }, kit.identity),
    Error,
    'recipient',
  );
});

Deno.test('backup kit: X25519 buffered and streaming encryption use fresh randomness', async () => {
  const writer = await generateWriterKeyPair();
  const input = {
    installationId: 'installation-test',
    role: 'home' as const,
    writerKeyId: writer.keyId,
    writerPublicKeyB64: writer.publicKeyB64,
  };
  const kit = await generateRecoveryKit(input);
  const wrongKit = await generateRecoveryKit(input);
  const plaintext = testBytes(256 * 1024 + 17);
  const first = await encryptBackupBytes(plaintext, kit.recipient);
  const second = await encryptBackupBytes(plaintext, kit.recipient);
  assertNotEquals(first, second);
  assertEquals(await decryptBackupBytes(first, kit.identity), plaintext);
  assertEquals(await decryptBackupBytes(second, kit.identity), plaintext);
  await assertRejects(() => decryptBackupBytes(first, wrongKit.identity));
  const corrupted = first.slice();
  corrupted[corrupted.length - 1] ^= 1;
  await assertRejects(() => decryptBackupBytes(corrupted, kit.identity));

  const encryptedStream = await encryptBackupStream(
    byteStream(plaintext, 7777),
    kit.recipient,
  );
  const decryptedStream = await decryptBackupStream(
    encryptedStream,
    kit.identity,
  );
  assertEquals(await collect(decryptedStream), plaintext);
});

Deno.test('backup kit: Ed25519 commit and retention signatures reject tampering', async () => {
  const writer = await generateWriterKeyPair();
  const otherWriter = await generateWriterKeyPair();
  const kit = await generateRecoveryKit({
    installationId: 'installation-test',
    role: 'home',
    writerKeyId: writer.keyId,
    writerPublicKeyB64: writer.publicKeyB64,
  });
  const commit = await signCommitRecord({
    format: 1,
    repositoryId: 'repository-test',
    role: 'home',
    writerKeyId: writer.keyId,
    sequence: 7,
    cutAt: '2026-12-28T12:00:00.000Z',
    recipient: kit.recipient,
    manifestObjectId: 'manifest-object',
    manifestSha256: 'a'.repeat(64),
    inventoryRootId: 'inventory-root',
    inventoryRootSha256: 'b'.repeat(64),
    referencedObjectIds: ['object-a', 'object-b'],
  }, writer.privateKeyPkcs8B64);
  assert(await verifyCommitRecord(commit, writer.publicKeyB64));
  assertFalse(await verifyCommitRecord(commit, otherWriter.publicKeyB64));
  const changedCommit = structuredClone(commit);
  changedCommit.payload.sequence = 8;
  assertFalse(await verifyCommitRecord(changedCommit, writer.publicKeyB64));
  const badCommitSignature = structuredClone(commit);
  badCommitSignature.signatureB64 = tamperBase64(commit.signatureB64);
  assertFalse(
    await verifyCommitRecord(badCommitSignature, writer.publicKeyB64),
  );

  const retention = await signRetentionRecord({
    format: 1,
    repositoryId: 'repository-test',
    writerKeyId: writer.keyId,
    action: 'pin',
    pointId: 'point-7',
    issuedAt: '2026-12-28T12:05:00.000Z',
  }, writer.privateKeyPkcs8B64);
  assert(await verifyRetentionRecord(retention, writer.publicKeyB64));
  assertFalse(await verifyRetentionRecord(retention, otherWriter.publicKeyB64));
  const changedRetention = structuredClone(retention);
  changedRetention.payload.action = 'retire';
  assertFalse(
    await verifyRetentionRecord(changedRetention, writer.publicKeyB64),
  );
  const badRetentionSignature = structuredClone(retention);
  badRetentionSignature.signatureB64 = tamperBase64(retention.signatureB64);
  assertFalse(
    await verifyRetentionRecord(badRetentionSignature, writer.publicKeyB64),
  );
});
