import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertThrows,
} from '@std/assert';
import { join } from '@std/path';
import {
  AuthenticatedObjectIndex,
  generateIndexKey,
  type ObjectIndexKey,
} from '#engine/backup/automated/index-store.ts';
import {
  generateRecoveryKit,
  generateWriterKeyPair,
  signCommitRecord,
} from '#engine/backup/automated/kit.ts';
import {
  type BackupDestinationAdapter,
  LocalBackupAdapter,
  sweepUnreachableObjects,
} from '#engine/backup/automated/repository.ts';
import {
  drillBackupPoint,
  publishEncryptedPoint,
  scrubBackupPoint,
} from '#engine/backup/automated/verify.ts';

function testBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = (index * 29 + 11) % 256;
  }
  return bytes;
}

async function withTempRoot(
  fn: (root: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({
    prefix: 'backup-automated-verify-',
  });
  try {
    await fn(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

async function makeWriterAndKit() {
  const writer = await generateWriterKeyPair();
  const kit = await generateRecoveryKit({
    installationId: 'installation-test',
    role: 'home',
    writerKeyId: writer.keyId,
    writerPublicKeyB64: writer.publicKeyB64,
    createdAt: '2026-12-28T12:00:00.000Z',
  });
  return { writer, kit };
}

Deno.test('backup object index: authenticated hits and safe cache misses', async () => {
  assertThrows(
    () => new AuthenticatedObjectIndex(new Uint8Array(31)),
    Error,
    '32-byte',
  );
  const secret = generateIndexKey();
  assertEquals(secret.length, 32);
  const index = new AuthenticatedObjectIndex(secret);
  const key: ObjectIndexKey = {
    scope: 'room-history',
    encoding: 'age-x25519',
    plaintextSha256: 'a'.repeat(64),
    recipientFingerprint: 'b'.repeat(64),
  };
  const recorded = await index.record({
    ...key,
    objectId: 'object-one',
    ciphertextSha256: 'c'.repeat(64),
    ciphertextBytes: 1234,
  });
  assertEquals(recorded.bindingMacB64.length, 44);
  assertEquals(
    await index.lookupReusable(key, (objectId) => {
      assertEquals(objectId, 'object-one');
      return Promise.resolve(true);
    }),
    recorded,
  );
  assertEquals(
    await index.lookupReusable(key, () => Promise.resolve(false)),
    null,
  );
  assertEquals(
    await index.lookupReusable(
      { ...key, recipientFingerprint: 'd'.repeat(64) },
      () => Promise.resolve(true),
    ),
    null,
  );

  const snapshot = JSON.parse(JSON.stringify(index.exportEntries()));
  const restored = new AuthenticatedObjectIndex(secret);
  restored.importEntries(snapshot);
  assertEquals(
    await restored.lookupReusable(key, () => Promise.resolve(true)),
    recorded,
  );

  restored.importEntries([{ ...recorded, ciphertextBytes: 1235 }]);
  assertEquals(
    await restored.lookupReusable(key, () => Promise.resolve(true)),
    null,
  );
  restored.importEntries([{ ...recorded, ciphertextSha256: 'd'.repeat(64) }]);
  assertEquals(
    await restored.lookupReusable(key, () => Promise.resolve(true)),
    null,
  );
  restored.importEntries([
    { ...recorded, recipientFingerprint: 'd'.repeat(64) },
  ]);
  assertEquals(
    await restored.lookupReusable(
      { ...key, recipientFingerprint: 'd'.repeat(64) },
      () => Promise.resolve(true),
    ),
    null,
  );

  const wrongSecret = new AuthenticatedObjectIndex(generateIndexKey());
  wrongSecret.importEntries(snapshot);
  assertEquals(
    await wrongSecret.lookupReusable(key, () => Promise.resolve(true)),
    null,
  );
});

Deno.test('backup verification: publish, reuse, storage scrub and restore drill', async () => {
  await withTempRoot(async (workspace) => {
    const adapter = new LocalBackupAdapter(join(workspace, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    const index = new AuthenticatedObjectIndex(generateIndexKey());
    const items = [
      {
        path: 'rooms/one/events',
        scope: 'room-one',
        plaintext: testBytes(8193),
      },
      {
        path: 'rooms/two/state',
        scope: 'room-two',
        plaintext: testBytes(4097),
      },
    ];
    const input = {
      adapter,
      repositoryId: 'repository-test',
      role: 'home' as const,
      cutAt: '2026-12-28T12:00:00.000Z',
      recipient: kit.recipient,
      writerKeyId: writer.keyId,
      writerPrivateKeyPkcs8B64: writer.privateKeyPkcs8B64,
      items,
      index,
    };
    const published = await publishEncryptedPoint({
      ...input,
      pointId: 'point-one',
      sequence: 1,
    });
    assertEquals(published.uploadedObjects, 2);
    assertEquals(published.reusedObjects, 0);
    assertEquals(published.manifest.objects.length, 2);
    assertEquals(
      published.commit.payload.referencedObjectIds,
      published.manifest.objects.map((object) => object.objectId).sort(),
    );

    const scrub = await scrubBackupPoint(
      adapter,
      'point-one',
      writer.publicKeyB64,
    );
    assert(scrub.ok, JSON.stringify(scrub.failures));
    assertEquals(scrub.level, 'storage_checked');
    assertEquals(scrub.checkedObjects, 3);
    const inventoryBytes = await adapter.getObject(
      published.commit.payload.inventoryRootId,
    );
    const inventory = JSON.parse(new TextDecoder().decode(inventoryBytes)) as {
      id: string;
      size: number;
    }[];
    assertEquals(
      scrub.checkedBytes,
      inventory.reduce((total, entry) => total + entry.size, 0),
    );

    const drill = await drillBackupPoint(adapter, 'point-one', kit);
    assert(drill.ok, JSON.stringify(drill.failures));
    assertEquals(drill.level, 'restore_tested');
    assertEquals(drill.verifiedObjects, 2);
    assertEquals(
      drill.verifiedPlaintextBytes,
      items.reduce((total, item) => total + item.plaintext.length, 0),
    );
    assertEquals(drill.manifest, published.manifest);

    const reused = await publishEncryptedPoint({
      ...input,
      pointId: 'point-two',
      sequence: 2,
    });
    assertEquals(reused.uploadedObjects, 0);
    assertEquals(reused.reusedObjects, 2);
    assertEquals(
      reused.manifest.objects.map((object) => object.objectId),
      published.manifest.objects.map((object) => object.objectId),
    );
    const secondScrub = await scrubBackupPoint(
      adapter,
      'point-two',
      writer.publicKeyB64,
    );
    assert(secondScrub.ok, JSON.stringify(secondScrub.failures));
    const secondDrill = await drillBackupPoint(adapter, 'point-two', kit);
    assert(secondDrill.ok, JSON.stringify(secondDrill.failures));
  });
});

Deno.test('backup verification: known plaintext reuses without reads and verifies misses', async () => {
  await withTempRoot(async (workspace) => {
    const adapter = new LocalBackupAdapter(join(workspace, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    const index = new AuthenticatedObjectIndex(generateIndexKey());
    const plaintext = testBytes(16 * 1024 + 17);
    const common = {
      adapter,
      repositoryId: 'repository-test',
      role: 'home' as const,
      cutAt: '2026-12-28T12:00:00.000Z',
      recipient: kit.recipient,
      writerKeyId: writer.keyId,
      writerPrivateKeyPkcs8B64: writer.privateKeyPkcs8B64,
    };
    const seeded = await publishEncryptedPoint({
      ...common,
      pointId: 'point-known-seed',
      sequence: 1,
      items: [{
        path: 'store-lml2/base/chunk',
        scope: 'store-lml2:base',
        plaintext,
      }],
      index,
    });
    const knownPlaintext = {
      sha256: seeded.manifest.objects[0].plaintextSha256,
      bytes: plaintext.length,
    };
    let reads = 0;
    const reused = await publishEncryptedPoint({
      ...common,
      pointId: 'point-known-hit',
      sequence: 2,
      items: [{
        path: 'store-lml2/base/chunk',
        scope: 'store-lml2:base',
        knownPlaintext,
        readPlaintext: () => {
          reads++;
          return Promise.resolve(plaintext);
        },
      }],
      index,
    });
    assertEquals(reads, 0);
    assertEquals(reused.reusedObjects, 1);
    assertEquals(reused.uploadedObjects, 0);
    assertEquals(
      reused.manifest.objects[0].objectId,
      seeded.manifest.objects[0].objectId,
    );
    assertEquals(reused.manifest.objects[0].plaintextBytes, plaintext.length);
    assertEquals(
      reused.manifest.objects[0].plaintextSha256,
      knownPlaintext.sha256,
    );

    const missed = await publishEncryptedPoint({
      ...common,
      pointId: 'point-known-miss',
      sequence: 3,
      items: [{
        path: 'store-lml2/base/chunk',
        scope: 'store-lml2:base',
        knownPlaintext,
        readPlaintext: () => {
          reads++;
          return Promise.resolve(plaintext);
        },
      }],
      index: new AuthenticatedObjectIndex(generateIndexKey()),
    });
    assertEquals(reads, 1);
    assertEquals(missed.reusedObjects, 0);
    assertEquals(missed.uploadedObjects, 1);
    assertEquals(missed.manifest.objects[0].plaintextBytes, plaintext.length);
    assertEquals(
      missed.manifest.objects[0].plaintextSha256,
      knownPlaintext.sha256,
    );

    await assertRejects(
      () =>
        publishEncryptedPoint({
          ...common,
          pointId: 'point-known-mismatch',
          sequence: 4,
          items: [{
            path: 'store-lml2/base/chunk',
            scope: 'store-lml2:base',
            knownPlaintext: { ...knownPlaintext, sha256: '0'.repeat(64) },
            readPlaintext: () => {
              reads++;
              return Promise.resolve(plaintext);
            },
          }],
          index: new AuthenticatedObjectIndex(generateIndexKey()),
        }),
      Error,
      'known plaintext digest or byte length mismatch',
    );
    assertEquals(reads, 2);
  });
});

Deno.test('backup verification: scrub and drill name missing and corrupt objects', async () => {
  await withTempRoot(async (workspace) => {
    const root = join(workspace, 'repository');
    const adapter = new LocalBackupAdapter(root);
    const { writer, kit } = await makeWriterAndKit();
    const published = await publishEncryptedPoint({
      adapter,
      repositoryId: 'repository-test',
      role: 'home',
      pointId: 'point-damaged',
      sequence: 1,
      cutAt: '2026-12-28T12:00:00.000Z',
      recipient: kit.recipient,
      writerKeyId: writer.keyId,
      writerPrivateKeyPkcs8B64: writer.privateKeyPkcs8B64,
      items: [
        { path: 'one', scope: 'scope-one', plaintext: testBytes(1025) },
        { path: 'two', scope: 'scope-two', plaintext: testBytes(2049) },
      ],
    });
    const corruptId = published.manifest.objects[0].objectId;
    const missingId = published.manifest.objects[1].objectId;
    const corrupted = (await adapter.getObject(corruptId)).slice();
    corrupted[corrupted.length - 1] ^= 1;
    await Deno.writeFile(join(root, 'objects', corruptId), corrupted);
    await Deno.remove(join(root, 'objects', missingId));

    const scrub = await scrubBackupPoint(
      adapter,
      'point-damaged',
      writer.publicKeyB64,
    );
    assertFalse(scrub.ok);
    assertEquals(scrub.level, 'uploaded');
    assertEquals(
      scrub.failures.map((failure) => failure.objectId).sort(),
      [corruptId, missingId].sort(),
    );

    const drill = await drillBackupPoint(adapter, 'point-damaged', kit);
    assertFalse(drill.ok);
    assertEquals(drill.level, 'uploaded');
    assertEquals(
      drill.failures.map((failure) => failure.objectId).sort(),
      [corruptId, missingId].sort(),
    );
  });
});

Deno.test('backup verification: manifest and public closure must match exactly', async () => {
  await withTempRoot(async (workspace) => {
    const root = join(workspace, 'repository');
    const adapter = new LocalBackupAdapter(root);
    const { writer, kit } = await makeWriterAndKit();
    const published = await publishEncryptedPoint({
      adapter,
      repositoryId: 'repository-test',
      role: 'home',
      pointId: 'point-closure',
      sequence: 1,
      cutAt: '2026-12-28T12:00:00.000Z',
      recipient: kit.recipient,
      writerKeyId: writer.keyId,
      writerPrivateKeyPkcs8B64: writer.privateKeyPkcs8B64,
      items: [
        { path: 'one', scope: 'scope-one', plaintext: testBytes(513) },
        { path: 'two', scope: 'scope-two', plaintext: testBytes(769) },
      ],
    });
    const omittedId = published.commit.payload.referencedObjectIds[0];
    const changedCommit = await signCommitRecord({
      ...published.commit.payload,
      referencedObjectIds: published.commit.payload.referencedObjectIds.filter(
        (id) => id !== omittedId,
      ),
    }, writer.privateKeyPkcs8B64);
    await Deno.writeTextFile(
      join(root, 'commits', 'point-closure.json'),
      JSON.stringify(changedCommit),
    );

    const scrub = await scrubBackupPoint(
      adapter,
      'point-closure',
      writer.publicKeyB64,
    );
    assertFalse(scrub.ok);
    assert(
      scrub.failures.some((failure) => failure.objectId === omittedId),
    );
    const drill = await drillBackupPoint(adapter, 'point-closure', kit);
    assertFalse(drill.ok);
    assertEquals(drill.level, 'uploaded');
    assertEquals(drill.manifest, published.manifest);
    assert(
      drill.failures.some((failure) =>
        failure.objectId === omittedId &&
        failure.reason.includes('public closure')
      ),
    );
  });
});

Deno.test('backup verification: a wrong recovery kit cannot pass a drill', async () => {
  await withTempRoot(async (workspace) => {
    const adapter = new LocalBackupAdapter(join(workspace, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    const wrongKit = await generateRecoveryKit({
      installationId: 'installation-test',
      role: 'home',
      writerKeyId: writer.keyId,
      writerPublicKeyB64: writer.publicKeyB64,
    });
    await publishEncryptedPoint({
      adapter,
      repositoryId: 'repository-test',
      role: 'home',
      pointId: 'point-wrong-kit',
      sequence: 1,
      cutAt: '2026-12-28T12:00:00.000Z',
      recipient: kit.recipient,
      writerKeyId: writer.keyId,
      writerPrivateKeyPkcs8B64: writer.privateKeyPkcs8B64,
      items: [
        { path: 'one', scope: 'scope-one', plaintext: testBytes(1025) },
      ],
    });

    const drill = await drillBackupPoint(adapter, 'point-wrong-kit', wrongKit);
    assertFalse(drill.ok);
    assertEquals(drill.level, 'uploaded');
    assertEquals(drill.verifiedObjects, 0);
    assertEquals(drill.verifiedPlaintextBytes, 0);
    assertEquals(drill.manifest, undefined);
    assert(drill.failures[0].reason.includes('recovery kit'));
  });
});

Deno.test('backup verification: publish is exclusive with concurrent sweeps across adapter instances', async () => {
  await withTempRoot(async (workspace) => {
    const repoRoot = join(workspace, 'repository');
    const publishAdapter = new LocalBackupAdapter(repoRoot);
    const sweepAdapter = new LocalBackupAdapter(repoRoot);
    const { writer, kit } = await makeWriterAndKit();
    const uploadStarted = Promise.withResolvers<void>();
    const continueUpload = Promise.withResolvers<void>();
    const events: string[] = [];
    let blockedUpload = false;

    const originalPutObject = publishAdapter.putObject.bind(publishAdapter);
    const originalListObjects = sweepAdapter.listObjects.bind(sweepAdapter);
    const originalPublishCommit = publishAdapter.publishCommit.bind(
      publishAdapter,
    );
    publishAdapter.putObject = async (id, bytes) => {
      const receipt = await originalPutObject(id, bytes);
      if (!blockedUpload) {
        blockedUpload = true;
        uploadStarted.resolve();
        await continueUpload.promise;
      }
      return receipt;
    };
    sweepAdapter.listObjects = async () => {
      events.push('sweep');
      return await originalListObjects();
    };
    publishAdapter.publishCommit = async (pointId, record) => {
      await originalPublishCommit(pointId, record);
      events.push('commit');
    };

    const publishing = publishEncryptedPoint({
      adapter: publishAdapter,
      repositoryId: 'repository-test',
      role: 'home',
      pointId: 'point-exclusive',
      sequence: 1,
      cutAt: '2026-12-28T12:00:00.000Z',
      recipient: kit.recipient,
      writerKeyId: writer.keyId,
      writerPrivateKeyPkcs8B64: writer.privateKeyPkcs8B64,
      items: [
        { path: 'one', scope: 'scope-one', plaintext: testBytes(1025) },
      ],
    });
    await uploadStarted.promise;
    const sweeping = sweepUnreachableObjects(sweepAdapter, writer.publicKeyB64);
    const sweepStartedBeforeCommit = events.includes('sweep');
    if (sweepStartedBeforeCommit) await sweeping;
    continueUpload.resolve();
    const [published, swept] = await Promise.all([publishing, sweeping]);

    assertFalse(
      sweepStartedBeforeCommit,
      'sweep started while object publication was incomplete',
    );
    assertEquals(events, ['commit', 'sweep']);
    assertEquals(swept.deletedObjectIds, []);
    const newObjectIds = [
      ...published.commit.payload.referencedObjectIds,
      published.commit.payload.manifestObjectId,
      published.commit.payload.inventoryRootId,
    ];
    for (const objectId of newObjectIds) {
      assert(
        await sweepAdapter.hasObject(objectId),
        `sweep deleted ${objectId}`,
      );
    }

    // Adapters that do not expose runExclusive still coordinate by repository id.
    const rawUploadStarted = Promise.withResolvers<void>();
    const rawContinueUpload = Promise.withResolvers<void>();
    const rawEvents: string[] = [];
    let rawBlocked = false;
    const plain = new LocalBackupAdapter(join(workspace, 'plain-repo'));
    const withoutRunExclusive = (
      mode: 'publish' | 'sweep',
    ): BackupDestinationAdapter => ({
      id: plain.id,
      testReadOnly: () => plain.testReadOnly(),
      testWriter: () => plain.testWriter(),
      putObject: async (id, bytes) => {
        const receipt = await plain.putObject(id, bytes);
        if (mode === 'publish' && !rawBlocked) {
          rawBlocked = true;
          rawUploadStarted.resolve();
          await rawContinueUpload.promise;
        }
        return receipt;
      },
      getObject: (id) => plain.getObject(id),
      hasObject: (id) => plain.hasObject(id),
      listObjects: async () => {
        if (mode === 'sweep') rawEvents.push('sweep');
        return await plain.listObjects();
      },
      deleteObject: (id) => plain.deleteObject(id),
      publishCommit: async (pointId, record) => {
        await plain.publishCommit(pointId, record);
        if (mode === 'publish') rawEvents.push('commit');
      },
      readCommit: (pointId) => plain.readCommit(pointId),
      listCommits: () => plain.listCommits(),
      publishRetirement: (recordId, record) =>
        plain.publishRetirement(recordId, record),
      listRetirements: () => plain.listRetirements(),
      acquireHold: (hold) => plain.acquireHold(hold),
      releaseHold: (holdId) => plain.releaseHold(holdId),
      listHolds: () => plain.listHolds(),
    });
    const plainPublisher = withoutRunExclusive('publish');
    const plainSweeper = withoutRunExclusive('sweep');
    const rawPublishing = publishEncryptedPoint({
      adapter: plainPublisher,
      repositoryId: 'repository-plain',
      role: 'home',
      pointId: 'point-plain',
      sequence: 1,
      cutAt: '2026-12-28T12:05:00.000Z',
      recipient: kit.recipient,
      writerKeyId: writer.keyId,
      writerPrivateKeyPkcs8B64: writer.privateKeyPkcs8B64,
      items: [
        { path: 'two', scope: 'scope-two', plaintext: testBytes(513) },
      ],
    });
    await rawUploadStarted.promise;
    const rawSweeping = sweepUnreachableObjects(
      plainSweeper,
      writer.publicKeyB64,
    );
    const rawSweepBeforeCommit = rawEvents.includes('sweep');
    if (rawSweepBeforeCommit) await rawSweeping;
    rawContinueUpload.resolve();
    const [rawPublished, rawSwept] = await Promise.all([
      rawPublishing,
      rawSweeping,
    ]);
    assertFalse(rawSweepBeforeCommit);
    assertEquals(rawEvents, ['commit', 'sweep']);
    assertEquals(rawSwept.deletedObjectIds, []);
    for (
      const objectId of [
        ...rawPublished.commit.payload.referencedObjectIds,
        rawPublished.commit.payload.manifestObjectId,
        rawPublished.commit.payload.inventoryRootId,
      ]
    ) {
      assert(await plain.hasObject(objectId), `sweep deleted ${objectId}`);
    }
  });
});
