import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertThrows,
} from '@std/assert';
import { join } from '@std/path';
import {
  generateWriterKeyPair,
  signCommitRecord,
  signRetentionRecord,
  type WriterKeyPair,
} from '#engine/backup/automated/kit.ts';
import {
  assertDisjointBackupRoot,
  BackupDeleteSyncError,
  LocalBackupAdapter,
  sweepUnreachableObjects,
  verifyMountDevice,
} from '#engine/backup/automated/repository.ts';

function testBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = (index * 17 + 23) % 256;
  }
  return bytes;
}

async function makeCommit(
  writer: WriterKeyPair,
  pointId: string,
  referencedObjectIds: string[],
  sequence = 1,
) {
  return await signCommitRecord({
    format: 1,
    repositoryId: 'repository-test',
    role: 'home',
    writerKeyId: writer.keyId,
    sequence,
    cutAt: '2026-12-28T12:00:00.000Z',
    recipient: 'age1testrecipient',
    manifestObjectId: pointId + '-manifest',
    manifestSha256: 'a'.repeat(64),
    inventoryRootId: pointId + '-inventory',
    inventoryRootSha256: 'b'.repeat(64),
    referencedObjectIds,
  }, writer.privateKeyPkcs8B64);
}

async function makeRetirement(
  writer: WriterKeyPair,
  pointId: string,
) {
  return await signRetentionRecord({
    format: 1,
    repositoryId: 'repository-test',
    writerKeyId: writer.keyId,
    action: 'retire',
    pointId,
    issuedAt: '2026-12-28T12:05:00.000Z',
  }, writer.privateKeyPkcs8B64);
}

async function putObjects(
  adapter: LocalBackupAdapter,
  objectIds: string[],
) {
  for (const objectId of objectIds) {
    await adapter.putObject(objectId, testBytes(128));
  }
}

async function withTempRoot(
  fn: (root: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({
    prefix: 'backup-automated-repository-',
  });
  try {
    await fn(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test('backup repository: destination roots cannot overlap protected data', async () => {
  assertThrows(
    () => assertDisjointBackupRoot('/srv/store', ['/srv/store']),
    Error,
    'overlaps',
  );
  assertThrows(
    () => assertDisjointBackupRoot('/srv/store/backups', ['/srv/store']),
    Error,
    'overlaps',
  );
  assertThrows(
    () => assertDisjointBackupRoot('/srv', ['/srv/store']),
    Error,
    'overlaps',
  );
  assertDisjointBackupRoot('/srv/backups', ['/srv/store', '/srv/media']);
  assertDisjointBackupRoot('/srv/store-other', ['/srv/store']);

  await withTempRoot(async (workspace) => {
    const store = join(workspace, 'store');
    const alias = join(workspace, 'store-alias');
    await Deno.mkdir(store);
    await Deno.symlink(store, alias);
    assertThrows(
      () => assertDisjointBackupRoot(alias, [store]),
      Error,
      'overlaps',
    );
    assertThrows(
      () => assertDisjointBackupRoot(join(alias, 'backups'), [store]),
      Error,
      'overlaps',
    );
    assertThrows(
      () =>
        assertDisjointBackupRoot(
          join(workspace, 'store', 'media', 'backups'),
          [join(alias, 'media')],
        ),
      Error,
      'overlaps',
    );
  });

  await withTempRoot(async (root) => {
    const stat = await Deno.stat(root);
    await verifyMountDevice(root, null);
    await verifyMountDevice(root, stat.dev);
    const wrongDev = stat.dev === null ? 1 : stat.dev + 1;
    await assertRejects(
      () => verifyMountDevice(root, wrongDev),
      Error,
      'expected mount device',
    );
  });
});

Deno.test('backup repository: objects and commits are write-once with exact read-back', async () => {
  await withTempRoot(async (workspace) => {
    const root = join(workspace, 'repository');
    const adapter = new LocalBackupAdapter(root);
    const writer = await generateWriterKeyPair();
    const bytes = testBytes(200000);
    const receipt = await adapter.putObject('object-a', bytes);
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-256', bytes as BufferSource),
    );
    const expectedDigest = Array.from(
      digest,
      (byte) => byte.toString(16).padStart(2, '0'),
    ).join('');
    assertEquals(receipt, {
      id: 'object-a',
      size: bytes.length,
      sha256: expectedDigest,
    });
    assertEquals(
      [...Deno.readDirSync(root)].map((entry) => entry.name).sort(),
      ['commits', 'holds', 'objects', 'probes', 'retirements', 'staging'],
    );
    assertEquals(await adapter.getObject('object-a'), bytes);
    assert(await adapter.hasObject('object-a'));
    assertFalse(await adapter.hasObject('missing'));
    assertEquals(await adapter.listObjects(), ['object-a']);
    assertEquals(
      (await Deno.stat(join(root, 'objects', 'object-a'))).mode! & 0o777,
      0o600,
    );
    await assertRejects(
      () => adapter.putObject('object-a', testBytes(1)),
      Deno.errors.AlreadyExists,
    );
    assertEquals(await adapter.getObject('object-a'), bytes);
    assertEquals([...Deno.readDirSync(join(root, 'staging'))], []);
    await assertRejects(
      () => adapter.putObject('../escape', bytes),
      Error,
      'invalid backup repository identifier',
    );

    const commit = await makeCommit(writer, 'point-a', ['object-a']);
    await adapter.publishCommit('point-a', commit);
    assertEquals(await adapter.readCommit('point-a'), commit);
    assertEquals(await adapter.listCommits(), ['point-a']);
    await assertRejects(
      () => adapter.publishCommit('point-a', commit),
      Deno.errors.AlreadyExists,
    );
    assertEquals(await adapter.readCommit('point-a'), commit);
    assertEquals([...Deno.readDirSync(join(root, 'staging'))], []);
  });
});

Deno.test('backup repository: symlinks cannot escape the canonical root', async () => {
  await withTempRoot(async (workspace) => {
    const root = join(workspace, 'repository');
    const objects = join(root, 'objects');
    const savedObjects = join(workspace, 'saved-objects');
    const external = join(workspace, 'external');
    const externalObject = join(external, 'victim');
    const externalBytes = testBytes(96);
    const adapter = new LocalBackupAdapter(root);
    await adapter.putObject('original', testBytes(64));
    await Deno.mkdir(external);
    await Deno.writeFile(externalObject, externalBytes);
    await Deno.rename(objects, savedObjects);
    await Deno.symlink(external, objects);

    for (
      const operation of [
        () => adapter.putObject('victim', testBytes(100)),
        () => adapter.listObjects(),
        () => adapter.getObject('victim'),
        () => adapter.deleteObject('victim'),
      ]
    ) {
      await assertRejects(operation, Error, 'layout');
    }
    assertEquals(await Deno.readFile(externalObject), externalBytes);
    assertEquals(
      [...Deno.readDirSync(external)].map((entry) => entry.name),
      ['victim'],
    );

    await Deno.remove(objects);
    await Deno.rename(savedObjects, objects);
    await Deno.symlink(externalObject, join(objects, 'alias'));
    for (
      const operation of [
        () => adapter.putObject('alias', testBytes(100)),
        () => adapter.getObject('alias'),
        () => adapter.hasObject('alias'),
        () => adapter.deleteObject('alias'),
      ]
    ) {
      await assertRejects(operation, Error, 'target');
    }
    assertEquals(await Deno.readFile(externalObject), externalBytes);
    await Deno.remove(join(objects, 'alias'));
    assertEquals(await adapter.listObjects(), ['original']);
    assertEquals([...Deno.readDirSync(join(root, 'staging'))], []);
  });
});

Deno.test('backup repository: read-only and writer capabilities are separate', async () => {
  await withTempRoot(async (workspace) => {
    const root = join(workspace, 'repository');
    const adapter = new LocalBackupAdapter(root);
    const writer = await generateWriterKeyPair();
    await adapter.putObject('object-a', testBytes(64));
    await adapter.publishCommit(
      'point-a',
      await makeCommit(writer, 'point-a', ['object-a']),
    );
    const objectBefore = await adapter.getObject('object-a');
    const commitBefore = await Deno.readFile(
      join(root, 'commits', 'point-a.json'),
    );
    const readOnly = await adapter.testReadOnly();
    assertEquals(readOnly, {
      mode: 'read_only',
      ok: true,
      checks: {
        mount_device: true,
        directory_readable: true,
        commit_listing: true,
      },
    });
    assertEquals(await adapter.getObject('object-a'), objectBefore);
    assertEquals(
      await Deno.readFile(join(root, 'commits', 'point-a.json')),
      commitBefore,
    );
    assertEquals([...Deno.readDirSync(join(root, 'probes'))], []);

    const writerReport = await adapter.testWriter();
    assertEquals(writerReport.mode, 'writer');
    assert(writerReport.ok, writerReport.detail);
    assert(Object.values(writerReport.checks).every(Boolean));
    assertEquals([...Deno.readDirSync(join(root, 'probes'))], []);
    assertEquals([...Deno.readDirSync(join(root, 'staging'))], []);
    assertEquals(await adapter.getObject('object-a'), objectBefore);
    assertEquals(await adapter.listCommits(), ['point-a']);

    const stat = await Deno.stat(root);
    const wrongDev = stat.dev === null ? 1 : stat.dev + 1;
    const wrongMount = new LocalBackupAdapter(root, wrongDev);
    const failedRead = await wrongMount.testReadOnly();
    assertFalse(failedRead.ok);
    assertFalse(failedRead.checks.mount_device);
    const failedWrite = await wrongMount.testWriter();
    assertFalse(failedWrite.ok);
    assertFalse(failedWrite.checks.mount_device);
    assertEquals([...Deno.readDirSync(join(root, 'probes'))], []);
  });
});

Deno.test('backup repository: mount mismatches reject before deletion', async () => {
  await withTempRoot(async (workspace) => {
    const root = join(workspace, 'repository');
    const adapter = new LocalBackupAdapter(root);
    const writer = await generateWriterKeyPair();
    await putObjects(adapter, ['object-a', 'object-b']);
    const stat = await Deno.stat(root);
    const wrongDev = stat.dev === null ? 1 : stat.dev + 1;
    const wrongMount = new LocalBackupAdapter(root, wrongDev);

    await assertRejects(
      () => wrongMount.deleteObject('object-a'),
      Error,
      'expected mount device',
    );
    await assertRejects(
      () => sweepUnreachableObjects(wrongMount, writer.publicKeyB64),
      Error,
      'expected mount device',
    );
    assertEquals(await adapter.listObjects(), ['object-a', 'object-b']);
    assertEquals(await adapter.getObject('object-a'), testBytes(128));
    assertEquals(await adapter.getObject('object-b'), testBytes(128));
  });
});

Deno.test('backup repository: torn or untrusted policy records fail closed', async () => {
  await withTempRoot(async (workspace) => {
    const root = join(workspace, 'repository');
    const adapter = new LocalBackupAdapter(root);
    const writer = await generateWriterKeyPair();
    await adapter.putObject('orphan', testBytes(64));
    const commit = await makeCommit(writer, 'point-a', []);
    await adapter.publishCommit('point-a', commit);
    const commitPath = join(root, 'commits', 'point-a.json');

    await Deno.writeTextFile(commitPath, '{"kind":');
    const torn = await sweepUnreachableObjects(adapter, writer.publicKeyB64);
    assert(torn.skippedReason);
    assertEquals(torn.deletedObjectIds, []);
    assertEquals(torn.keptObjectIds, ['orphan']);
    assert(await adapter.hasObject('orphan'));

    const badSignature = structuredClone(commit);
    badSignature.payload.sequence = 99;
    await Deno.writeTextFile(commitPath, JSON.stringify(badSignature));
    const corrupt = await sweepUnreachableObjects(adapter, writer.publicKeyB64);
    assert(corrupt.skippedReason);
    assertEquals(corrupt.deletedObjectIds, []);
    assert(await adapter.hasObject('orphan'));

    await Deno.writeTextFile(commitPath, JSON.stringify(commit));
    const retirement = await makeRetirement(writer, 'point-old');
    await adapter.publishRetirement('retire-old', retirement);
    const retirementPath = join(root, 'retirements', 'retire-old.json');
    await Deno.writeTextFile(retirementPath, 'not json');
    const badRetirement = await sweepUnreachableObjects(
      adapter,
      writer.publicKeyB64,
    );
    assert(badRetirement.skippedReason);
    assertEquals(badRetirement.deletedObjectIds, []);
    assert(await adapter.hasObject('orphan'));

    await Deno.remove(retirementPath);
    const valid = await sweepUnreachableObjects(adapter, writer.publicKeyB64);
    assertEquals(valid.skippedReason, undefined);
    assertEquals(valid.deletedObjectIds, ['orphan']);
    assertFalse(await adapter.hasObject('orphan'));
  });
});

Deno.test('backup repository: holds protect retired points and orphans are swept', async () => {
  await withTempRoot(async (workspace) => {
    const adapter = new LocalBackupAdapter(join(workspace, 'repository'));
    const writer = await generateWriterKeyPair();
    const liveObjects = [
      'point-live-manifest',
      'point-live-inventory',
      'live-chunk',
    ];
    const retiredObjects = [
      'point-retired-manifest',
      'point-retired-inventory',
      'retired-chunk',
    ];
    const heldObjects = [
      'point-held-manifest',
      'point-held-inventory',
      'held-chunk',
    ];
    await putObjects(adapter, [
      ...liveObjects,
      ...retiredObjects,
      ...heldObjects,
      'orphan',
    ]);
    await adapter.publishCommit(
      'point-live',
      await makeCommit(writer, 'point-live', ['live-chunk'], 1),
    );
    await adapter.publishCommit(
      'point-retired',
      await makeCommit(writer, 'point-retired', ['retired-chunk'], 2),
    );
    await adapter.publishCommit(
      'point-held',
      await makeCommit(writer, 'point-held', ['held-chunk'], 3),
    );
    await adapter.publishRetirement(
      'retire-retired',
      await makeRetirement(writer, 'point-retired'),
    );
    await adapter.publishRetirement(
      'retire-held',
      await makeRetirement(writer, 'point-held'),
    );
    const hold = {
      holdId: 'restore-hold',
      pointIds: ['point-held'],
      createdAt: '2026-12-28T12:10:00.000Z',
    };
    await adapter.acquireHold(hold);
    assertEquals(await adapter.listHolds(), [hold]);
    await assertRejects(
      () => adapter.acquireHold(hold),
      Deno.errors.AlreadyExists,
    );

    const swept = await sweepUnreachableObjects(adapter, writer.publicKeyB64);
    assertEquals(swept.skippedReason, undefined);
    assertEquals(
      swept.deletedObjectIds,
      [...retiredObjects, 'orphan'].sort(),
    );
    assertEquals(
      swept.keptObjectIds,
      [...liveObjects, ...heldObjects].sort(),
    );
    assertEquals(swept.protectedPointIds, ['point-held', 'point-live']);
    for (const objectId of [...liveObjects, ...heldObjects]) {
      assert(await adapter.hasObject(objectId), objectId);
    }
    for (const objectId of [...retiredObjects, 'orphan']) {
      assertFalse(await adapter.hasObject(objectId), objectId);
    }

    await adapter.releaseHold(hold.holdId);
    assertEquals(await adapter.listHolds(), []);
    const released = await sweepUnreachableObjects(
      adapter,
      writer.publicKeyB64,
    );
    assertEquals(released.deletedObjectIds, heldObjects.sort());
    assertEquals(released.keptObjectIds, liveObjects.sort());
    assertEquals(released.protectedPointIds, ['point-live']);
    for (const objectId of liveObjects) {
      assert(await adapter.hasObject(objectId), objectId);
    }
  });
});

Deno.test('backup repository: sweep excludes coordinated writes', async () => {
  await withTempRoot(async (workspace) => {
    const adapter = new LocalBackupAdapter(join(workspace, 'repository'));
    const writer = await generateWriterKeyPair();
    const objectIds = [
      'point-a-manifest',
      'point-a-inventory',
      'object-a',
    ];
    await adapter.putObject('orphan', testBytes(64));
    const writesPaused = Promise.withResolvers<void>();
    const resumeWrites = Promise.withResolvers<void>();
    const listObjects = adapter.listObjects.bind(adapter);
    let sweepListings = 0;
    adapter.listObjects = async () => {
      sweepListings++;
      return await listObjects();
    };

    const writing = adapter.runExclusive(async () => {
      await putObjects(adapter, objectIds);
      writesPaused.resolve();
      await resumeWrites.promise;
      await adapter.publishCommit(
        'point-a',
        await makeCommit(writer, 'point-a', ['object-a']),
      );
    });
    await writesPaused.promise;
    const sweeping = sweepUnreachableObjects(adapter, writer.publicKeyB64);
    const listingsWhileWritePaused = sweepListings;
    resumeWrites.resolve();
    const [, swept] = await Promise.all([writing, sweeping]);

    assertEquals(listingsWhileWritePaused, 0);
    assertEquals(swept.skippedReason, undefined);
    assertEquals(swept.deletedObjectIds, ['orphan']);
    assertEquals(swept.keptObjectIds, [...objectIds].sort());
    assertEquals(swept.protectedPointIds, ['point-a']);
    for (const objectId of objectIds) {
      assertEquals(await adapter.getObject(objectId), testBytes(128));
    }
    assertFalse(await adapter.hasObject('orphan'));
  });
});

Deno.test('backup repository: checked canonical root resists symlink retargeting', async () => {
  await withTempRoot(async (workspace) => {
    const store = join(workspace, 'store');
    const safeTarget = join(workspace, 'safe-backups');
    const alias = join(workspace, 'backup-alias');
    await Deno.mkdir(store);
    await Deno.mkdir(safeTarget);
    await Deno.symlink(safeTarget, alias);

    const checkedRoot = assertDisjointBackupRoot(alias, [store]);
    const adapter = new LocalBackupAdapter(checkedRoot);
    assertEquals(adapter.root, await Deno.realPath(safeTarget));

    // Retarget the original alias at the protected store after validation.
    await Deno.remove(alias);
    await Deno.symlink(store, alias);

    await adapter.putObject('pinned-root', testBytes(64));
    assert(await adapter.hasObject('pinned-root'));
    await assertRejects(
      () => Deno.stat(join(store, 'objects', 'pinned-root')),
      Deno.errors.NotFound,
    );
    const stat = await Deno.stat(join(safeTarget, 'objects', 'pinned-root'));
    assert(stat.isFile);
  });
});

Deno.test('backup repository: sweep reports removed object when directory sync fails', async () => {
  await withTempRoot(async (workspace) => {
    const adapter = new LocalBackupAdapter(join(workspace, 'repository'));
    const writer = await generateWriterKeyPair();
    await adapter.putObject('orphan-sync', testBytes(64));
    const originalDelete = adapter.deleteObject.bind(adapter);
    adapter.deleteObject = async (id: string) => {
      await originalDelete(id);
      throw new BackupDeleteSyncError(new Error('fsync failed'));
    };

    const result = await sweepUnreachableObjects(adapter, writer.publicKeyB64);
    assertEquals(result.deletedObjectIds, ['orphan-sync']);
    assertEquals(result.keptObjectIds, []);
    assert(result.skippedReason?.includes('fsync failed'));
    assertFalse(await adapter.hasObject('orphan-sync'));
  });
});
