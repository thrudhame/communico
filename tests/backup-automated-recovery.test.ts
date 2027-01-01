import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
} from '@std/assert';
import { basename, dirname, fromFileUrl, join } from '@std/path';
import {
  answerKitChallenge,
  generateRecoveryKit,
  generateWriterKeyPair,
  type RecoveryKit,
  type RetentionDecisionPayload,
  signCommitRecord,
  signRetentionRecord,
  type WriterKeyPair,
} from '#engine/backup/automated/kit.ts';
import {
  inspectBackupDestination,
  runPracticeRestore,
  runReplacementRestore,
} from '#engine/backup/automated/recovery.ts';
import { managedHttpsRestorePath } from '#engine/backup/automated/managed-https.ts';
import { createRecoveryHttpHandler } from '#engine/backup/automated/recovery-http.ts';
import { TlsFiles } from '#engine/tls/files.ts';
import { keyFor } from '#engine/store/layout.ts';
import {
  type BackupDestinationAdapter,
  LocalBackupAdapter,
  sweepUnreachableObjects,
} from '#engine/backup/automated/repository.ts';
import { AutomatedBackupRuntime } from '#engine/backup/automated/runtime.ts';
import { BackupStateStore } from '#engine/backup/automated/state.ts';
import { publishEncryptedPoint } from '#engine/backup/automated/verify.ts';
import { DiagnosticCommand } from '#tests/helpers/child-diagnostics.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const firstCut = '2026-12-28T12:00:00.000Z';
const secondCut = '2026-12-28T12:15:00.000Z';
const thirdCut = '2026-12-28T12:30:00.000Z';
const inspectionTime = Date.parse('2026-12-28T13:00:00.000Z');
const projectRoot = fromFileUrl(new URL('../', import.meta.url));

type TestItem = { path: string; scope: string; plaintext: Uint8Array };

async function withTempRoot(
  fn: (root: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: 'backup-recovery-' });
  try {
    await fn(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

async function makeWriterAndKit(role: 'home' | 'facade' = 'home') {
  const writer = await generateWriterKeyPair();
  const kit = await generateRecoveryKit({
    installationId: 'installation-recovery-test',
    role,
    writerKeyId: writer.keyId,
    writerPublicKeyB64: writer.publicKeyB64,
    createdAt: firstCut,
  });
  return { writer, kit };
}

async function directoryEntryCount(path: string): Promise<number> {
  let count = 0;
  for await (const _entry of Deno.readDir(path)) count++;
  return count;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

async function waitForPath(path: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!await pathExists(path)) {
    if (Date.now() >= deadline) {
      throw new Error('deadline waiting for test path: ' + path);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function holdRecoveryLock(root: string, targetDir: string) {
  const lockPath = join(
    dirname(targetDir),
    '.' + basename(targetDir) + '.recovery.lock',
  );
  const readyPath = join(root, 'lock-ready');
  const releasePath = join(root, 'lock-release');
  const script = `
    const [lockPath, readyPath, releasePath] = Deno.args;
    const file = await Deno.open(lockPath, {
      create: true,
      read: true,
      write: true,
      mode: 0o600,
    });
    await file.lock(true);
    await Deno.writeTextFile(readyPath, 'locked');
    for (;;) {
      try {
        await Deno.lstat(releasePath);
        break;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await file.unlock();
    file.close();
  `;
  const child = new DiagnosticCommand(Deno.execPath(), {
    args: [
      'eval',
      '--allow-read',
      '--allow-write',
      script,
      lockPath,
      readyPath,
      releasePath,
    ],
    cwd: root,
    stdout: 'piped',
    stderr: 'piped',
  }).spawn();
  return {
    readyPath,
    output: child.output(),
    release: () => Deno.writeTextFile(releasePath, 'release'),
  };
}

async function runRecoveryCliRestore(
  root: string,
  repository: string,
  kitPath: string,
  targetDir: string,
  pointId: string,
  restoreManagedHttpsKeys = false,
): Promise<Deno.CommandOutput> {
  return await new DiagnosticCommand(Deno.execPath(), {
    args: [
      'run',
      '--config',
      join(projectRoot, 'deno.json'),
      '--allow-all',
      join(projectRoot, 'tools/backup-recover.ts'),
      'restore',
      '--destination',
      repository,
      '--kit',
      kitPath,
      '--target',
      targetDir,
      '--retention-dir',
      join(root, 'retained'),
      '--point',
      pointId,
      '--replace',
      '--fenced',
      ...(restoreManagedHttpsKeys ? ['--restore-managed-https-keys'] : []),
    ],
    cwd: root,
    stdout: 'piped',
    stderr: 'piped',
  }).output();
}

function loopbackInfo(
  hostname = '127.0.0.1',
): Deno.ServeHandlerInfo<Deno.NetAddr> {
  return {
    remoteAddr: { transport: 'tcp', hostname, port: 12345 },
  } as Deno.ServeHandlerInfo<Deno.NetAddr>;
}

async function recoverySession(
  handler: ReturnType<typeof createRecoveryHttpHandler>,
): Promise<string> {
  const response = await handler(
    new Request('http://127.0.0.1/bootstrap', {
      method: 'POST',
      headers: { 'x-recovery-bootstrap-code': handler.bootstrapCode },
    }),
    loopbackInfo(),
  );
  assertEquals(response.status, 200);
  return (await response.json()).sessionToken as string;
}

function managedHttpsItems(): TestItem[] {
  return [
    {
      path: 'managed-https/key-' + 'd'.repeat(64),
      scope: 'managed-https:key-' + 'd'.repeat(64),
      plaintext: encoder.encode('managed serving private key'),
    },
    {
      path: 'managed-https/chain-' + 'e'.repeat(64),
      scope: 'managed-https:chain-' + 'e'.repeat(64),
      plaintext: encoder.encode('managed certificate chain'),
    },
    {
      path: 'managed-https/acme-production.pk8',
      scope: 'managed-https:acme-production.pk8',
      plaintext: encoder.encode('managed ACME account key'),
    },
  ];
}

function recoveryItems(): TestItem[] {
  return [
    {
      path: 'rooms/room-one/events',
      scope: 'room:room-one',
      plaintext: encoder.encode('room history'),
    },
    {
      path: 'accounts/alice/profile',
      scope: 'account:alice',
      plaintext: encoder.encode('account profile'),
    },
    {
      path: 'media/media-one',
      scope: 'media:media-one',
      plaintext: encoder.encode('media bytes'),
    },
    {
      path: 'config/server/settings.json',
      scope: 'config:server',
      plaintext: encoder.encode('{"server":true}'),
    },
    {
      path: 'external/federation-dns',
      scope: 'external:federation-dns',
      plaintext: encoder.encode('external dependency inventory'),
    },
  ];
}

async function publishPoint(input: {
  adapter: BackupDestinationAdapter;
  writer: WriterKeyPair;
  kit: RecoveryKit;
  pointId: string;
  sequence: number;
  cutAt?: string;
  items?: TestItem[];
}) {
  return await publishEncryptedPoint({
    adapter: input.adapter,
    repositoryId: 'repository-recovery-test',
    role: input.kit.role,
    pointId: input.pointId,
    sequence: input.sequence,
    cutAt: input.cutAt ?? firstCut,
    recipient: input.kit.recipient,
    writerKeyId: input.writer.keyId,
    writerPrivateKeyPkcs8B64: input.writer.privateKeyPkcs8B64,
    items: input.items ?? recoveryItems(),
  });
}

function retentionRecord(
  writer: WriterKeyPair,
  pointId: string,
  overrides: Partial<RetentionDecisionPayload> = {},
) {
  return signRetentionRecord({
    format: 1,
    repositoryId: 'repository-recovery-test',
    writerKeyId: writer.keyId,
    action: 'retire',
    pointId,
    issuedAt: thirdCut,
    ...overrides,
  }, writer.privateKeyPkcs8B64);
}

function readOnlyAdapter(
  adapter: LocalBackupAdapter,
): BackupDestinationAdapter {
  const forbidden = (name: string) => () =>
    Promise.reject(new Error('forbidden recovery destination call: ' + name));
  return {
    id: adapter.id,
    testReadOnly: () => adapter.testReadOnly(),
    listCommits: () => adapter.listCommits(),
    readCommit: (pointId) => adapter.readCommit(pointId),
    getObject: (id) => adapter.getObject(id),
    putObject: forbidden('putObject'),
    hasObject: forbidden('hasObject'),
    listObjects: forbidden('listObjects'),
    deleteObject: forbidden('deleteObject'),
    publishCommit: forbidden('publishCommit'),
    publishRetirement: forbidden('publishRetirement'),
    listRetirements: () => adapter.listRetirements(),
    acquireHold: forbidden('acquireHold'),
    releaseHold: forbidden('releaseHold'),
    listHolds: forbidden('listHolds'),
    testWriter: forbidden('testWriter'),
  };
}

Deno.test('guided recovery: blank local state recovers the newest retained point with location and kit only', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-one',
      sequence: 1,
      cutAt: firstCut,
    });
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-two',
      sequence: 2,
      cutAt: secondCut,
    });
    const newest = await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-three',
      sequence: 3,
      cutAt: thirdCut,
    });
    for (const id of ['point-one', 'point-two']) {
      await adapter.publishRetirement(
        `retire-${id}`,
        await retentionRecord(writer, id),
      );
    }
    const sweep = await sweepUnreachableObjects(adapter, writer.publicKeyB64);
    assertEquals(sweep.protectedPointIds, ['point-three']);
    assert(sweep.deletedObjectIds.length > 0);

    const preview = await inspectBackupDestination({
      adapter: readOnlyAdapter(adapter),
      kit,
      now: () => inspectionTime,
    });
    assertEquals(preview.pointId, 'point-three');
    assertEquals(preview.role, 'home');
    assertEquals(preview.cutAt, thirdCut);
    assertEquals(preview.lossWindowMs, 30 * 60 * 1000);
    assertEquals(preview.itemCount, newest.manifest.objects.length);
    assertEquals(
      preview.totalBytes,
      recoveryItems().reduce((sum, item) => sum + item.plaintext.length, 0),
    );
    assertEquals(preview.counts, { rooms: 1, accounts: 1, media: 1 });
    assertEquals(preview.configCategories, ['server']);
    assertEquals(preview.externalDependencies, ['federation-dns']);
    assertFalse(preview.includesManagedHttpsKeys);
    assertFalse('availablePoints' in preview);
  });
});

Deno.test('guided recovery: a hold protects retired bytes but only retained points are selectable', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    const input = { adapter, writer, kit };
    await publishPoint({ ...input, pointId: 'older', sequence: 1 });
    const newest = await publishPoint({
      ...input,
      pointId: 'newer',
      sequence: 2,
      cutAt: secondCut,
    });
    const options = { adapter: readOnlyAdapter(adapter), kit };
    for (const action of ['pin', 'unpin'] as const) {
      await adapter.publishRetirement(
        action,
        await retentionRecord(writer, 'newer', { action }),
      );
      assertEquals((await inspectBackupDestination(options)).pointId, 'newer');
    }
    await adapter.acquireHold({
      holdId: 'in-flight',
      pointIds: ['newer'],
      createdAt: secondCut,
    });
    await adapter.publishRetirement(
      'retire-newer',
      await retentionRecord(writer, 'newer'),
    );
    const sweep = await sweepUnreachableObjects(adapter, [writer]);
    assertEquals(sweep.protectedPointIds, ['newer', 'older']);
    assert(await adapter.hasObject(newest.commit.payload.manifestObjectId));
    assertEquals((await inspectBackupDestination(options)).pointId, 'older');

    let reads = 0;
    options.adapter.getObject = (id) => {
      reads++;
      return adapter.getObject(id);
    };
    const stale = { ...options, pointId: 'newer' };
    await assertRejects(
      () => inspectBackupDestination(stale),
      Error,
      'unknown backup recovery point',
    );
    const candidateDir = join(root, 'candidate');
    await assertRejects(
      () => runPracticeRestore({ ...stale, candidateDir }),
      Error,
      'unknown backup recovery point',
    );
    assertFalse(await pathExists(candidateDir));
    const targetDir = join(root, 'live');
    const retentionDir = join(root, 'previous');
    await Deno.mkdir(targetDir);
    await Deno.writeTextFile(join(targetDir, 'original'), 'keep');
    await assertRejects(
      () =>
        runReplacementRestore({
          ...stale,
          targetDir,
          retentionDir,
          replace: true,
          oldServerFenced: true,
        }),
      Error,
      'unknown backup recovery point',
    );
    assertFalse(await pathExists(retentionDir));
    assertEquals(await Deno.readTextFile(join(targetDir, 'original')), 'keep');
    assertEquals(await directoryEntryCount(targetDir), 1);
    await adapter.publishRetirement(
      'retire-older',
      await retentionRecord(writer, 'older'),
    );
    await assertRejects(
      () => inspectBackupDestination(options),
      Error,
      'no retained recovery points',
    );
    assertEquals(reads, 0);
  });
});

Deno.test('guided recovery: retention signatures respect pinned and historical writer identities', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    const old = await generateWriterKeyPair();
    const input = { adapter, writer, kit };
    await publishPoint({ ...input, pointId: 'older', sequence: 1 });
    await publishPoint({ ...input, pointId: 'newer', sequence: 2 });
    await adapter.publishRetirement(
      'retire-newer',
      await retentionRecord(old, 'newer'),
    );
    const options = { adapter: readOnlyAdapter(adapter), kit };
    const epoch = {
      writerKeyId: old.keyId,
      writerPublicKeyB64: old.publicKeyB64,
    };
    await assertRejects(
      () => inspectBackupDestination(options),
      Error,
      'retention signature verification failed',
    );
    await assertRejects(
      () =>
        inspectBackupDestination({
          ...options,
          retiredEpochs: [{ ...epoch, writerKeyId: writer.keyId }],
        }),
      Error,
      'retention signature verification failed',
    );
    for (
      const trust of [
        { retiredEpochs: [epoch] },
        { retiredWriterPublicKeys: [old.publicKeyB64] },
      ]
    ) {
      const result = await inspectBackupDestination({ ...options, ...trust });
      assertEquals(result.pointId, 'older');
    }
  });
});

Deno.test('guided recovery: invalid retention history blocks reads and sweep', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    await publishPoint({ adapter, writer, kit, pointId: 'live', sequence: 1 });
    await adapter.putObject('orphan', encoder.encode('orphan'));
    const tampered = await retentionRecord(writer, 'live');
    tampered.payload.action = 'pin';
    const records = [
      tampered,
      await retentionRecord(writer, 'live', { repositoryId: 'other' }),
      await retentionRecord(writer, '../invalid'),
      await retentionRecord(writer, 'live', { action: 'invalid' as 'pin' }),
      await retentionRecord(writer, 'live', { issuedAt: 'invalid' }),
    ];
    const reader = readOnlyAdapter(adapter);
    let reads = 0;
    reader.getObject = (id) => {
      reads++;
      return adapter.getObject(id);
    };
    for (const record of records) {
      await adapter.publishRetirement('decision', record);
      await assertRejects(() =>
        inspectBackupDestination({ adapter: reader, kit })
      );
      const sweep = await sweepUnreachableObjects(adapter, [writer]);
      assert(sweep.skippedReason);
      assertEquals(sweep.deletedObjectIds, []);
      await Deno.remove(join(adapter.root, 'retirements', 'decision.json'));
    }
    reader.listRetirements = () =>
      Promise.reject(new Deno.errors.NotFound('listed record disappeared'));
    await assertRejects(
      () => inspectBackupDestination({ adapter: reader, kit }),
      Deno.errors.NotFound,
      'listed record disappeared',
    );
    assertEquals(reads, 0);
  });
});

Deno.test('guided recovery: only a missing local history directory is empty for read-only copies', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    await publishPoint({ adapter, writer, kit, pointId: 'live', sequence: 1 });
    await adapter.putObject('orphan', encoder.encode('keep'));
    const history = join(adapter.root, 'retirements');
    await Deno.remove(history);
    const result = await inspectBackupDestination({ adapter, kit });
    assertEquals(result.pointId, 'live');
    assertFalse(await pathExists(history));
    const sweep = await sweepUnreachableObjects(adapter, [writer]);
    assert(sweep.skippedReason);
    assertEquals(sweep.deletedObjectIds, []);
    await Deno.mkdir(history);
    await Deno.writeTextFile(join(history, 'torn.json'), '{');
    await assertRejects(() => inspectBackupDestination({ adapter, kit }));
  });
});

Deno.test('guided recovery: ambiguous commits and invalid cuts fail even when retired', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    const { commit } = await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'live',
      sequence: 1,
    });
    const duplicate = readOnlyAdapter(adapter);
    duplicate.listCommits = () => Promise.resolve(['live', 'live']);
    await assertRejects(
      () => inspectBackupDestination({ adapter: duplicate, kit }),
      Error,
      'unambiguous',
    );
    await adapter.publishCommit(
      'bad-cut',
      await signCommitRecord({
        ...commit.payload,
        cutAt: 'invalid',
      }, writer.privateKeyPkcs8B64),
    );
    await adapter.publishRetirement(
      'retire-bad-cut',
      await retentionRecord(writer, 'bad-cut'),
    );
    await assertRejects(
      () => inspectBackupDestination({ adapter, kit }),
      Error,
      'invalid recovery cut',
    );
  });
});

Deno.test('guided recovery: wrong writer or recipient kit is rejected', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-one',
      sequence: 1,
    });
    const wrongWriter = await makeWriterAndKit();
    await assertRejects(
      () => inspectBackupDestination({ adapter, kit: wrongWriter.kit }),
      Error,
      'signature verification failed',
    );

    const wrongRecipient = await generateRecoveryKit({
      installationId: kit.installationId,
      role: kit.role,
      writerKeyId: writer.keyId,
      writerPublicKeyB64: writer.publicKeyB64,
    });
    await assertRejects(
      () => inspectBackupDestination({ adapter, kit: wrongRecipient }),
      Error,
      'recipient does not match',
    );
  });
});

Deno.test('guided recovery: retired writer epochs remain inspectable without weakening writer checks', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const first = await makeWriterAndKit();
    const nextWriter = await generateWriterKeyPair();
    const nextKit: RecoveryKit = {
      ...first.kit,
      writerKeyId: nextWriter.keyId,
      writerPublicKeyB64: nextWriter.publicKeyB64,
    };
    await publishPoint({
      adapter,
      writer: first.writer,
      kit: first.kit,
      pointId: 'point-old',
      sequence: 1,
      cutAt: firstCut,
    });
    await publishPoint({
      adapter,
      writer: nextWriter,
      kit: nextKit,
      pointId: 'point-new',
      sequence: 2,
      cutAt: secondCut,
    });
    await assertRejects(
      () => inspectBackupDestination({ adapter, kit: nextKit }),
      Error,
      'signature verification failed',
    );
    const preview = await inspectBackupDestination({
      adapter,
      kit: nextKit,
      retiredEpochs: [{
        writerKeyId: first.writer.keyId,
        writerPublicKeyB64: first.writer.publicKeyB64,
      }],
    });
    assertEquals(preview.pointId, 'point-new');
    const oldPreview = await inspectBackupDestination({
      adapter,
      kit: nextKit,
      pointId: 'point-old',
      retiredWriterPublicKeys: [first.writer.publicKeyB64],
    });
    assertEquals(oldPreview.pointId, 'point-old');
  });
});

Deno.test('guided recovery: tampered ciphertext is rejected before candidate creation', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    await publishPoint({ adapter, writer, kit, pointId: 'older', sequence: 0 });
    const published = await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-one',
      sequence: 1,
    });
    const objectId = published.manifest.objects[0].objectId;
    const damaged = (await adapter.getObject(objectId)).slice();
    damaged[damaged.length - 1] ^= 1;
    await Deno.writeFile(join(adapter.root, 'objects', objectId), damaged);
    const candidateDir = join(root, 'candidate');
    await assertRejects(
      () => runPracticeRestore({ adapter, kit, candidateDir }),
      Error,
      'storage verification',
    );
    await assertRejects(() => Deno.lstat(candidateDir), Deno.errors.NotFound);
  });
});

Deno.test('guided recovery: practice restore is private, complete and isolated from live roots', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const liveRoot = join(root, 'live');
    await Deno.mkdir(liveRoot);
    await Deno.writeTextFile(join(liveRoot, 'keep.txt'), 'unchanged');
    const { writer, kit } = await makeWriterAndKit();
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-one',
      sequence: 1,
    });
    const report = await runPracticeRestore({
      adapter: readOnlyAdapter(adapter),
      kit,
      candidateDir: join(root, 'candidate'),
      now: () => inspectionTime,
    });
    assertFalse(report.activated);
    assertEquals(
      report.candidateDir,
      await Deno.realPath(join(root, 'candidate')),
    );
    assertEquals((await Deno.stat(report.candidateDir)).mode! & 0o777, 0o700);
    for (const item of recoveryItems()) {
      const restored = await Deno.readFile(
        join(report.candidateDir, item.path),
      );
      assertEquals(restored, item.plaintext);
      assertEquals(
        (await Deno.stat(join(report.candidateDir, item.path))).mode! & 0o777,
        0o600,
      );
    }
    assertEquals(
      await Deno.readTextFile(join(liveRoot, 'keep.txt')),
      'unchanged',
    );
    assertEquals(await directoryEntryCount(liveRoot), 1);
  });
});

Deno.test('guided recovery: snapshot inventory counts a chunked tenant database once', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    const tenant = 'example.test';
    const room = '!room:example.test';
    const tenantPath = `store/tenants/${await keyFor(tenant)}/data.db`;
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'snapshot',
      sequence: 1,
      items: [
        {
          path: 'store/server/data.db',
          scope: 'server',
          plaintext: encoder.encode('server'),
        },
        {
          path: `store/rooms/${await keyFor(room)}/data.db`,
          scope: `rooms/${room}`,
          plaintext: encoder.encode('room'),
        },
        ...[1, 0].map((chunk) => ({
          path: `${tenantPath}#chunk=${chunk}`,
          scope: `tenants/${tenant}`,
          plaintext: encoder.encode(`tenant part ${chunk}`),
        })),
        {
          path: `store/tenants/${await keyFor('other.test')}/data.db`,
          scope: 'tenants/other.test',
          plaintext: encoder.encode('other'),
        },
      ],
    });
    const preview = await inspectBackupDestination({
      adapter: readOnlyAdapter(adapter),
      kit,
    });
    assertEquals(preview.itemCount, 4);
    assertEquals(preview.counts, { rooms: 1, accounts: 2, media: 0 });
    assertEquals(preview.configCategories, ['store']);
  });
});

Deno.test('guided recovery: contiguous chunks restore one logical file in index order', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    const parts = [
      encoder.encode('first chunk;'),
      encoder.encode('second chunk;'),
      encoder.encode('third chunk'),
    ];
    const basePath = 'store/rooms/room-one/data.db';
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-one',
      sequence: 1,
      items: [1, 0, 2].map((chunk) => ({
        path: `${basePath}#chunk=${chunk}`,
        scope: 'rooms/room-one',
        plaintext: parts[chunk],
      })),
    });
    const preview = await inspectBackupDestination({ adapter, kit });
    assertEquals(preview.itemCount, 1);
    assertEquals(
      preview.totalBytes,
      parts.reduce((sum, part) => sum + part.length, 0),
    );
    const restored = await runPracticeRestore({
      adapter,
      kit,
      candidateDir: join(root, 'candidate'),
    });
    assertEquals(
      await Deno.readFile(join(restored.candidateDir, basePath)),
      encoder.encode('first chunk;second chunk;third chunk'),
    );
    assertEquals(
      await directoryEntryCount(join(
        restored.candidateDir,
        'store/rooms/room-one',
      )),
      1,
    );
  });
});

Deno.test('guided recovery: malformed, duplicate, gapped, mixed and managed chunks are rejected', async () => {
  await withTempRoot(async (root) => {
    const basePath = 'store/rooms/room-one/data.db';
    const managed = managedHttpsItems()[0];
    const cases: { name: string; items: TestItem[]; error: string }[] = [
      {
        name: 'gap',
        items: [0, 2].map((chunk) => ({
          path: `${basePath}#chunk=${chunk}`,
          scope: 'rooms/room-one',
          plaintext: encoder.encode(String(chunk)),
        })),
        error: 'not contiguous',
      },
      {
        name: 'missing zero',
        items: [{
          path: `${basePath}#chunk=1`,
          scope: 'rooms/room-one',
          plaintext: encoder.encode('one'),
        }],
        error: 'not contiguous',
      },
      {
        name: 'duplicate',
        items: [0, 0].map((chunk) => ({
          path: `${basePath}#chunk=${chunk}`,
          scope: 'rooms/room-one',
          plaintext: encoder.encode(String(chunk)),
        })),
        error: 'duplicate',
      },
      {
        name: 'mixed',
        items: [
          {
            path: basePath,
            scope: 'rooms/room-one',
            plaintext: encoder.encode('whole'),
          },
          {
            path: `${basePath}#chunk=0`,
            scope: 'rooms/room-one',
            plaintext: encoder.encode('part'),
          },
        ],
        error: 'mixes chunked and unchunked',
      },
      {
        name: 'malformed',
        items: [{
          path: `${basePath}#chunk=abc`,
          scope: 'rooms/room-one',
          plaintext: encoder.encode('bad'),
        }],
        error: 'malformed chunk suffix',
      },
      {
        name: 'managed https',
        items: [{
          path: managed.path + '#chunk=0',
          scope: managed.scope,
          plaintext: managed.plaintext,
        }],
        error: 'must not be chunked',
      },
    ];
    for (const [index, testCase] of cases.entries()) {
      const caseRoot = join(root, String(index));
      await Deno.mkdir(caseRoot);
      const adapter = new LocalBackupAdapter(join(caseRoot, 'repository'));
      const { writer, kit } = await makeWriterAndKit();
      await publishPoint({
        adapter,
        writer,
        kit,
        pointId: 'point-one',
        sequence: 1,
        items: testCase.items,
      });
      await assertRejects(
        () =>
          runPracticeRestore({
            adapter,
            kit,
            candidateDir: join(caseRoot, 'candidate'),
            restoreManagedHttpsKeys: true,
          }),
        Error,
        testCase.error,
        testCase.name,
      );
      assertFalse(await pathExists(join(caseRoot, 'candidate')), testCase.name);
    }
  });
});

Deno.test('guided recovery: store-prefixed managed HTTPS material lands in the TlsFiles directory', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-one',
      sequence: 1,
      items: [
        {
          path: 'store/server/data.db#chunk=0',
          scope: 'server',
          plaintext: encoder.encode('server database'),
        },
        ...managedHttpsItems(),
      ],
    });
    const restored = await runPracticeRestore({
      adapter,
      kit,
      candidateDir: join(root, 'candidate'),
      restoreManagedHttpsKeys: true,
    });
    const storeDir = join(restored.candidateDir, 'store');
    for (const item of managedHttpsItems()) {
      const target = managedHttpsRestorePath(item.path, item.scope, true)!;
      assertEquals(target, 'store/managed-tls/' + basename(item.path));
      assertEquals(
        await Deno.readFile(join(restored.candidateDir, target)),
        item.plaintext,
      );
      assertEquals(
        (await Deno.stat(join(restored.candidateDir, target))).mode! & 0o777,
        0o600,
      );
    }
    assertEquals(
      (await Deno.stat(join(storeDir, 'managed-tls'))).mode! & 0o777,
      0o700,
    );
    assertEquals(await new TlsFiles(storeDir).check(), true);
  });
});

Deno.test('guided recovery: managed HTTPS keys are inspectable but restored only by explicit opt-in', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    const items = [...recoveryItems(), ...managedHttpsItems()];
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-one',
      sequence: 1,
      items,
    });

    const preview = await inspectBackupDestination({ adapter, kit });
    assertEquals(preview.includesManagedHttpsKeys, true);
    assert(preview.configCategories.includes('managed-https'));
    const defaultCandidate = join(root, 'candidate-default');
    await assertRejects(
      () =>
        runPracticeRestore({
          adapter,
          kit,
          candidateDir: defaultCandidate,
        }),
      Error,
      'restoreManagedHttpsKeys: true',
    );
    assertFalse(await pathExists(defaultCandidate));

    const practiced = await runPracticeRestore({
      adapter,
      kit,
      candidateDir: join(root, 'candidate-opted-in'),
      restoreManagedHttpsKeys: true,
    });
    assertEquals(practiced.includesManagedHttpsKeys, true);
    assertEquals(practiced.restoredManagedHttpsKeys, true);
    for (const item of managedHttpsItems()) {
      const target = managedHttpsRestorePath(item.path, item.scope)!;
      const path = join(practiced.candidateDir, target);
      assertEquals(await Deno.readFile(path), item.plaintext);
      assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
    }
    assertEquals(
      (await Deno.stat(join(practiced.candidateDir, 'managed-tls'))).mode! &
        0o777,
      0o700,
    );
    assertFalse(
      await pathExists(join(practiced.candidateDir, 'managed-https')),
    );
    assertEquals(await new TlsFiles(practiced.candidateDir).check(), true);

    const targetDir = join(root, 'target');
    await Deno.mkdir(targetDir);
    await Deno.writeTextFile(join(targetDir, 'old.txt'), 'preserve on refusal');
    const replacement = {
      adapter,
      kit,
      targetDir,
      retentionDir: join(root, 'retained'),
      replace: true,
      oldServerFenced: true,
    };
    await assertRejects(
      () => runReplacementRestore(replacement),
      Error,
      '--restore-managed-https-keys',
    );
    assertEquals(
      await Deno.readTextFile(join(targetDir, 'old.txt')),
      'preserve on refusal',
    );

    const restored = await runReplacementRestore({
      ...replacement,
      restoreManagedHttpsKeys: true,
    });
    assertEquals(restored.restoredManagedHttpsKeys, true);
    assertEquals(
      JSON.parse(await Deno.readTextFile(restored.reportPath))
        .restoredManagedHttpsKeys,
      true,
    );
    for (const item of managedHttpsItems()) {
      const target = managedHttpsRestorePath(item.path, item.scope)!;
      const path = join(targetDir, target);
      assertEquals(await Deno.readFile(path), item.plaintext);
      assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
    }
    assertEquals(
      (await Deno.stat(join(targetDir, 'managed-tls'))).mode! & 0o777,
      0o700,
    );
    assertFalse(await pathExists(join(targetDir, 'managed-https')));
    assertEquals(await new TlsFiles(targetDir).check(), true);
  });
});

Deno.test('guided recovery: traversal, absolute, NUL and managed HTTPS key items are refused', async () => {
  await withTempRoot(async (root) => {
    const badPaths = [
      '../escape',
      '/absolute-path',
      'safe/../../escape',
      'safe\0name',
      'config/managed-https/private-key.pem',
      'managed-tls/key-' + 'a'.repeat(64),
    ];
    for (const [index, badPath] of badPaths.entries()) {
      const caseRoot = join(root, String(index));
      await Deno.mkdir(caseRoot);
      const adapter = new LocalBackupAdapter(join(caseRoot, 'repository'));
      const { writer, kit } = await makeWriterAndKit();
      await publishPoint({
        adapter,
        writer,
        kit,
        pointId: 'point-one',
        sequence: 1,
        items: [{
          path: badPath,
          scope: badPath.includes('managed-https')
            ? 'managed-https:private-key'
            : badPath.startsWith('managed-tls/')
            ? 'managed-tls:key'
            : 'test',
          plaintext: encoder.encode('must not escape'),
        }],
      });
      await assertRejects(() =>
        runPracticeRestore({
          adapter,
          kit,
          candidateDir: join(caseRoot, 'candidate'),
          restoreManagedHttpsKeys: true,
        })
      );
      if (
        badPath === 'config/managed-https/private-key.pem' ||
        badPath.startsWith('managed-tls/')
      ) {
        await assertRejects(
          () =>
            runReplacementRestore({
              adapter,
              kit,
              targetDir: join(caseRoot, 'target'),
              replace: true,
              oldServerFenced: true,
              restoreManagedHttpsKeys: true,
            }),
          Error,
          'never eligible',
        );
      }
      await assertRejects(
        () => Deno.lstat(join(caseRoot, 'escape')),
        Deno.errors.NotFound,
      );
    }
  });
});

Deno.test('guided recovery: an existing candidate symlink is never followed', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-one',
      sequence: 1,
    });
    const outside = join(root, 'outside');
    const candidate = join(root, 'candidate');
    await Deno.mkdir(outside);
    await Deno.mkdir(candidate);
    await Deno.symlink(outside, join(candidate, 'rooms'));
    await assertRejects(
      () => runPracticeRestore({ adapter, kit, candidateDir: candidate }),
      Error,
      'must be empty',
    );
    assertEquals(await directoryEntryCount(outside), 0);
  });
});

Deno.test('guided recovery: a symlink alias into the repository is rejected before candidate creation', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-one',
      sequence: 1,
    });
    const alias = join(root, 'alias');
    await Deno.symlink(adapter.root, alias);
    const candidateDir = join(alias, 'candidate');
    await assertRejects(
      () => runPracticeRestore({ adapter, kit, candidateDir }),
      Error,
      'must not overlap the backup repository',
    );
    assertFalse(await pathExists(join(adapter.root, 'candidate')));
  });
});

Deno.test('guided recovery: rejecting a nonempty candidate preserves its permissions and contents', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-one',
      sequence: 1,
    });
    const candidateDir = join(root, 'candidate');
    await Deno.mkdir(candidateDir, { mode: 0o755 });
    await Deno.chmod(candidateDir, 0o755);
    await Deno.writeTextFile(join(candidateDir, 'keep.txt'), 'unchanged');
    await assertRejects(
      () => runPracticeRestore({ adapter, kit, candidateDir }),
      Error,
      'must be empty',
    );
    assertEquals((await Deno.stat(candidateDir)).mode! & 0o777, 0o755);
    assertEquals(
      await Deno.readTextFile(join(candidateDir, 'keep.txt')),
      'unchanged',
    );
  });
});

async function activeState(stateDir: string) {
  const store = await BackupStateStore.open(stateDir);
  const runtime = await AutomatedBackupRuntime.open({
    store,
    capture: () => Promise.reject(new Error('not used')),
  });
  const setup = await runtime.beginKitSetup({
    installationId: 'installation-recovery-test',
    role: 'home',
  });
  assert(setup.kit !== null);
  await runtime.confirmKitChallenge(
    setup.challengeId,
    await answerKitChallenge(setup.challenge, setup.kit.identity),
  );
  const anchor = store.state.anchor!;
  const writer: WriterKeyPair = {
    keyId: anchor.writerKeyId,
    publicKeyB64: anchor.writerPublicKeyB64,
    privateKeyPkcs8B64: anchor.writerPrivateKeyPkcs8B64,
  };
  return { store, runtime, kit: setup.kit, writer };
}

Deno.test('guided recovery: fenced replacement retains old data, writes a durable report and marks protection state', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { store, kit, writer } = await activeState(join(root, 'state'));
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-one',
      sequence: 1,
      cutAt: thirdCut,
    });
    const targetDir = join(root, 'target');
    await Deno.mkdir(targetDir);
    await Deno.writeTextFile(join(targetDir, 'old.txt'), 'old live data');
    const common = {
      adapter,
      kit,
      targetDir,
      retentionDir: join(root, 'retained'),
      stateDir: store.stateDir,
      replace: true,
      now: () => inspectionTime,
    };
    await assertRejects(
      () => runReplacementRestore({ ...common, oldServerFenced: false }),
      Error,
      'fencing confirmation',
    );
    assertEquals(
      await Deno.readTextFile(join(targetDir, 'old.txt')),
      'old live data',
    );

    const report = await runReplacementRestore({
      ...common,
      oldServerFenced: true,
    });
    assertEquals(report.automatedBackupState, 'not_protected_after_restore');
    assert(report.previousTargetDir !== null);
    assertEquals(
      await Deno.readTextFile(join(report.previousTargetDir, 'old.txt')),
      'old live data',
    );
    await assertRejects(
      () => Deno.lstat(join(targetDir, 'old.txt')),
      Deno.errors.NotFound,
    );
    for (const item of recoveryItems()) {
      assertEquals(
        await Deno.readFile(join(targetDir, item.path)),
        item.plaintext,
      );
    }
    const durable = JSON.parse(await Deno.readTextFile(report.reportPath));
    assertEquals(durable, JSON.parse(JSON.stringify(report)));
    assertFalse(JSON.stringify(durable).includes(kit.identity));
    const persisted = JSON.parse(
      await Deno.readTextFile(join(store.stateDir, 'state.json')),
    ) as { anchor: { status: string; challengeVerifiedAt: string | null } };
    assertEquals(persisted.anchor.status, 'not_protected_after_restore');
    assertEquals(persisted.anchor.challengeVerifiedAt, null);
  });
});

Deno.test('guided recovery: concurrent replacements of one canonical target serialize and preserve the first committed restore', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-one',
      sequence: 1,
      cutAt: firstCut,
    });
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-two',
      sequence: 2,
      cutAt: secondCut,
    });
    const targetDir = join(root, 'target');
    await Deno.mkdir(targetDir);
    await Deno.writeTextFile(join(targetDir, 'old.txt'), 'old live data');
    const alias = join(root, 'alias');
    await Deno.symlink(root, alias);
    const common = {
      adapter,
      kit,
      retentionDir: join(root, 'retained'),
      replace: true,
      oldServerFenced: true,
    };
    const [first, second] = await Promise.all([
      runReplacementRestore({ ...common, targetDir, pointId: 'point-one' }),
      runReplacementRestore({
        ...common,
        targetDir: join(alias, 'target'),
        pointId: 'point-two',
      }),
    ]);

    const firstIsActive = await pathExists(first.reportPath);
    const secondIsActive = await pathExists(second.reportPath);
    assert(firstIsActive !== secondIsActive);
    const active = firstIsActive ? first : second;
    const previous = firstIsActive ? second : first;
    assert(active.previousTargetDir !== null);
    const retainedReport = JSON.parse(
      await Deno.readTextFile(join(
        active.previousTargetDir,
        'recovery-reports',
        previous.id + '.json',
      )),
    );
    assertEquals(retainedReport.id, previous.id);
    assertEquals(
      JSON.parse(await Deno.readTextFile(active.reportPath)).id,
      active.id,
    );
  });
});

Deno.test('guided recovery: a child process holding the recovery lock blocks staging and promotion until release', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-one',
      sequence: 1,
    });
    const targetDir = join(root, 'target');
    await Deno.mkdir(targetDir);
    await Deno.writeTextFile(join(targetDir, 'old.txt'), 'old live data');
    const holder = holdRecoveryLock(root, targetDir);
    try {
      await waitForPath(holder.readyPath);
      let settled = false;
      const restoring = runReplacementRestore({
        adapter,
        kit,
        targetDir,
        retentionDir: join(root, 'retained'),
        replace: true,
        oldServerFenced: true,
      }).then(
        (report) => {
          settled = true;
          return report;
        },
        (error) => {
          settled = true;
          throw error;
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      const settledWhileLocked = settled;
      const oldDataPath = join(targetDir, 'old.txt');
      const oldDataWhileLocked = await pathExists(oldDataPath)
        ? await Deno.readTextFile(oldDataPath)
        : null;
      const stagingWhileLocked: string[] = [];
      for await (const entry of Deno.readDir(root)) {
        if (
          entry.name.startsWith('.target.recovery-') &&
          entry.name.endsWith('.new')
        ) {
          stagingWhileLocked.push(entry.name);
        }
      }

      await holder.release();
      const report = await restoring;
      assertFalse(
        settledWhileLocked,
        'replacement restore completed while another process held the lock',
      );
      assertEquals(oldDataWhileLocked, 'old live data');
      assertEquals(stagingWhileLocked, []);
      assertEquals(
        JSON.parse(await Deno.readTextFile(report.reportPath)).id,
        report.id,
      );
      await assertRejects(
        () => Deno.lstat(join(targetDir, 'old.txt')),
        Deno.errors.NotFound,
      );
    } finally {
      await holder.release();
      const output = await holder.output;
      assertEquals(output.code, 0, decoder.decode(output.stderr));
    }
  });
});

Deno.test('guided recovery: concurrent CLI processes serialize replacement restores without clobbering either report', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-one',
      sequence: 1,
      cutAt: firstCut,
    });
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-two',
      sequence: 2,
      cutAt: secondCut,
    });
    const targetDir = join(root, 'target');
    await Deno.mkdir(targetDir);
    await Deno.writeTextFile(join(targetDir, 'old.txt'), 'old live data');
    const kitPath = join(root, 'recovery-kit.json');
    await Deno.writeTextFile(kitPath, JSON.stringify(kit));

    const [firstOutput, secondOutput] = await Promise.all([
      runRecoveryCliRestore(
        root,
        adapter.root,
        kitPath,
        targetDir,
        'point-one',
      ),
      runRecoveryCliRestore(
        root,
        adapter.root,
        kitPath,
        targetDir,
        'point-two',
      ),
    ]);
    assertEquals(firstOutput.code, 0, decoder.decode(firstOutput.stderr));
    assertEquals(secondOutput.code, 0, decoder.decode(secondOutput.stderr));
    const first = JSON.parse(decoder.decode(firstOutput.stdout));
    const second = JSON.parse(decoder.decode(secondOutput.stdout));
    const firstIsActive = await pathExists(first.reportPath);
    const secondIsActive = await pathExists(second.reportPath);
    assert(firstIsActive !== secondIsActive);
    const active = firstIsActive ? first : second;
    const previous = firstIsActive ? second : first;
    assert(active.previousTargetDir !== null);
    const retainedReport = JSON.parse(
      await Deno.readTextFile(join(
        active.previousTargetDir,
        'recovery-reports',
        previous.id + '.json',
      )),
    );
    assertEquals(retainedReport.id, previous.id);
    assertEquals(
      JSON.parse(await Deno.readTextFile(active.reportPath)).id,
      active.id,
    );
    assertEquals(
      (await Deno.stat(join(root, '.target.recovery.lock'))).mode! & 0o777,
      0o600,
    );
  });
});

Deno.test('guided recovery CLI: a value option accepts a kit filename beginning with dashes', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-one',
      sequence: 1,
    });
    await Deno.writeTextFile(
      join(root, '--recovery-kit.json'),
      JSON.stringify(kit),
    );
    const output = await new DiagnosticCommand(Deno.execPath(), {
      args: [
        'run',
        '--config',
        join(projectRoot, 'deno.json'),
        '--allow-all',
        join(projectRoot, 'tools/backup-recover.ts'),
        'inspect',
        '--destination',
        adapter.root,
        '--kit',
        '--recovery-kit.json',
      ],
      cwd: root,
      stdout: 'piped',
      stderr: 'piped',
    }).output();
    assertEquals(
      output.code,
      0,
      decoder.decode(output.stderr),
    );
    const preview = JSON.parse(decoder.decode(output.stdout));
    assertEquals(preview.pointId, 'point-one');
  });
});

Deno.test('guided recovery CLI: managed HTTPS practice and replacement restores require the explicit flag', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { writer, kit } = await makeWriterAndKit();
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-one',
      sequence: 1,
      items: [...recoveryItems(), ...managedHttpsItems()],
    });
    const kitPath = join(root, 'recovery-kit.json');
    await Deno.writeTextFile(kitPath, JSON.stringify(kit));
    const practice = (candidateDir: string, optIn: boolean) =>
      new DiagnosticCommand(Deno.execPath(), {
        args: [
          'run',
          '--config',
          join(projectRoot, 'deno.json'),
          '--allow-all',
          join(projectRoot, 'tools/backup-recover.ts'),
          'practice',
          '--destination',
          adapter.root,
          '--kit',
          kitPath,
          '--candidate',
          candidateDir,
          ...(optIn ? ['--restore-managed-https-keys'] : []),
        ],
        cwd: root,
        stdout: 'piped',
        stderr: 'piped',
      }).output();

    const refusedPractice = await practice(join(root, 'refused'), false);
    assert(refusedPractice.code !== 0);
    assertStringIncludes(
      decoder.decode(refusedPractice.stderr),
      '--restore-managed-https-keys',
    );
    const practiced = await practice(join(root, 'practiced'), true);
    assertEquals(practiced.code, 0, decoder.decode(practiced.stderr));
    const practiceReport = JSON.parse(decoder.decode(practiced.stdout));
    assertEquals(practiceReport.restoredManagedHttpsKeys, true);

    const targetDir = join(root, 'target');
    const refused = await runRecoveryCliRestore(
      root,
      adapter.root,
      kitPath,
      targetDir,
      'point-one',
    );
    assert(refused.code !== 0);
    assertStringIncludes(
      decoder.decode(refused.stderr),
      '--restore-managed-https-keys',
    );
    const restored = await runRecoveryCliRestore(
      root,
      adapter.root,
      kitPath,
      targetDir,
      'point-one',
      true,
    );
    assertEquals(restored.code, 0, decoder.decode(restored.stderr));
    const report = JSON.parse(decoder.decode(restored.stdout));
    assertEquals(report.restoredManagedHttpsKeys, true);
    const firstManaged = managedHttpsItems()[0];
    assertEquals(
      (await Deno.stat(
        join(
          targetDir,
          managedHttpsRestorePath(firstManaged.path, firstManaged.scope)!,
        ),
      )).mode! &
        0o777,
      0o600,
    );
    assertEquals(await new TlsFiles(targetDir).check(), true);
  });
});

Deno.test('guided recovery HTTP: one-use loopback bootstrap gates inspect, practice and restore without exposing kit secrets', async () => {
  await withTempRoot(async (root) => {
    const adapter = new LocalBackupAdapter(join(root, 'repository'));
    const { store, kit, writer } = await activeState(join(root, 'state'));
    await publishPoint({
      adapter,
      writer,
      kit,
      pointId: 'point-one',
      sequence: 1,
      items: [...recoveryItems(), ...managedHttpsItems()],
    });
    let printedCode = '';
    const handler = createRecoveryHttpHandler({
      adapter,
      practiceRoot: join(root, 'http-practice'),
      targetDir: join(root, 'http-target'),
      retentionDir: join(root, 'http-retained'),
      stateDir: store.stateDir,
      onBootstrapCode: (code) => printedCode = code,
    });
    assertEquals(handler.hostname, '127.0.0.1');
    assertEquals(printedCode, handler.bootstrapCode);
    assert(handler.bootstrapCode.length >= 32);
    const info = {
      remoteAddr: { transport: 'tcp', hostname: '127.0.0.1', port: 12345 },
    } as Deno.ServeHandlerInfo<Deno.NetAddr>;
    const bootstrap = (code: string) =>
      handler(
        new Request('http://127.0.0.1/bootstrap', {
          method: 'POST',
          headers: { 'x-recovery-bootstrap-code': code },
        }),
        info,
      );
    assertEquals((await bootstrap('wrong-code')).status, 401);
    const bootstrapped = await bootstrap(handler.bootstrapCode);
    assertEquals(bootstrapped.status, 200);
    const session = (await bootstrapped.json()).sessionToken as string;
    assert(session.length >= 32);
    assertEquals((await bootstrap(handler.bootstrapCode)).status, 401);

    const post = (
      path: string,
      body: unknown,
      headers: Record<string, string> = {},
    ) =>
      handler(
        new Request('http://127.0.0.1' + path, {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + session,
            'content-type': 'application/json',
            origin: 'http://127.0.0.1',
            ...headers,
          },
          body: JSON.stringify(body),
        }),
        info,
      );
    assertEquals(
      (await post('/inspect', { kit }, { authorization: '' })).status,
      401,
    );
    const inspected = await post('/inspect', { kit });
    assertEquals(inspected.status, 200);
    const preview = await inspected.json();
    assertEquals(preview.pointId, 'point-one');
    assertEquals(preview.includesManagedHttpsKeys, true);
    assertFalse(JSON.stringify(preview).includes(kit.identity));
    assertEquals(
      (await post('/inspect', { kit }, { origin: 'https://evil.example' }))
        .status,
      403,
    );
    const refusedPractice = await post('/practice', { kit });
    assertEquals(refusedPractice.status, 400);
    assertStringIncludes(
      await refusedPractice.text(),
      'restoreManagedHttpsKeys: true',
    );
    const invalidOptIn = await post('/practice', {
      kit,
      restoreManagedHttpsKeys: 'true',
    });
    assertEquals(invalidOptIn.status, 400);
    assertStringIncludes(await invalidOptIn.text(), 'must be a boolean');
    const practiced = await post('/practice', {
      kit,
      restoreManagedHttpsKeys: true,
    });
    assertEquals(practiced.status, 200);
    const practice = await practiced.json();
    assertFalse(practice.activated);
    assertEquals(practice.restoredManagedHttpsKeys, true);
    assertEquals(
      decoder.decode(
        await Deno.readFile(
          join(practice.candidateDir, 'rooms/room-one/events'),
        ),
      ),
      'room history',
    );
    const refused = await post('/restore', {
      kit,
      replace: true,
      oldServerFenced: false,
    });
    assertEquals(refused.status, 400);
    assertStringIncludes(await refused.text(), 'fencing confirmation');
    const refusedKeys = await post('/restore', {
      kit,
      replace: true,
      oldServerFenced: true,
    });
    assertEquals(refusedKeys.status, 400);
    assertStringIncludes(
      await refusedKeys.text(),
      'restoreManagedHttpsKeys: true',
    );
    const restored = await post('/restore', {
      kit,
      replace: true,
      oldServerFenced: true,
      restoreManagedHttpsKeys: true,
    });
    assertEquals(restored.status, 200);
    const replacement = await restored.json();
    assertEquals(replacement.restoredManagedHttpsKeys, true);
    assertFalse(JSON.stringify(replacement).includes(kit.identity));
    const persisted = JSON.parse(
      await Deno.readTextFile(join(store.stateDir, 'state.json')),
    ) as { anchor: { status: string } };
    assertEquals(persisted.anchor.status, 'not_protected_after_restore');
  });
});

Deno.test('guided recovery HTTP: missing peer metadata and non-loopback peers are rejected with 403', async () => {
  await withTempRoot(async (root) => {
    const handler = createRecoveryHttpHandler({
      adapter: new LocalBackupAdapter(join(root, 'repository')),
      practiceRoot: join(root, 'practice'),
    });
    const request = () =>
      new Request('http://127.0.0.1/bootstrap', {
        method: 'POST',
        headers: { 'x-recovery-bootstrap-code': handler.bootstrapCode },
      });
    assertEquals((await handler(request())).status, 403);
    assertEquals(
      (await handler(request(), loopbackInfo('192.0.2.10'))).status,
      403,
    );
    const accepted = await handler(request(), loopbackInfo());
    assertEquals(accepted.status, 200);
    assert(typeof (await accepted.json()).sessionToken === 'string');
  });
});

Deno.test('guided recovery HTTP: a chunked body over 64 KiB is cancelled and rejected with 413', async () => {
  await withTempRoot(async (root) => {
    const handler = createRecoveryHttpHandler({
      adapter: new LocalBackupAdapter(join(root, 'repository')),
      practiceRoot: join(root, 'practice'),
    });
    const session = await recoverySession(handler);
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(32 * 1024));
        controller.enqueue(new Uint8Array(32 * 1024));
        controller.enqueue(new Uint8Array(1));
      },
      pull(controller) {
        controller.error(new Error('recovery body was read beyond its limit'));
      },
      cancel() {
        cancelled = true;
      },
    }, { highWaterMark: 0 });
    const request = new Request('http://127.0.0.1/inspect', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + session,
        'content-type': 'application/json',
      },
      body,
    });
    assertEquals(request.headers.get('content-length'), null);
    const response = await handler(request, loopbackInfo());
    assertEquals(response.status, 413);
    assert(cancelled);
  });
});
