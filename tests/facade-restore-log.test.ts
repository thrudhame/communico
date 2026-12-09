import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { createBackup } from '#engine/backup/bundle.ts';
import { prepareFacadeLogRestore } from '#engine/backup/facade-archive.ts';
import { describePayload, readManifest } from '#engine/backup/manifest.ts';
import { restoreArchiveRoot } from '#engine/store/restore-archive.ts';
import { assertRestoreReport } from '#engine/backup/report.ts';
import { type LoadedConfig, loadedConfig } from '#engine/config.ts';
import { enrolledTenant, initializeNode } from '#engine/facade/identity.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import { LINK_CAPABILITIES } from '#engine/facade/protocol.ts';
import {
  loadArchiveFile,
  nextReplayBatch,
  recordRestoreResult,
  type ReplayEntry,
  restoredReplayEntries,
  restoreLogIdentity,
  retainedArchiveFiles,
} from '#engine/facade/restore-log.ts';
import { createRoom } from '#engine/room/create.ts';
import { roomSchema } from '#engine/room/schema.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { openStore } from '#engine/store/index.ts';
import { inspectSnapshot } from '#engine/store/inspect.ts';
import { openTenant } from '#engine/tenant/index.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';

async function enrollArchiveFixture(
  home: Pairings,
  facade: Pairings,
  node: string,
) {
  const homePin = 'a'.repeat(64), edgePin = 'b'.repeat(64);
  const input = await home.create({
    node,
    url: 'https://edge.test',
    facadePin: edgePin,
    expires: Date.now() + 60000,
    required: [...LINK_CAPABILITIES],
  });
  await facade.accept(input);
  await home.confirm(
    input.id,
    await facade.complete(
      input.id,
      await home.grant(
        input.id,
        await facade.challenge(input.id, input.secret, homePin),
      ),
      homePin,
    ),
  );
  return input.id;
}

Deno.test('restore log: scratch archive inspection is query-only', async () => {
  const root = await Deno.makeTempDir({ prefix: 'restore-log-' });
  const archive = join(root, 'archive');
  const settings = {
    dir: join(root, 'live'),
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  const schemas = { server: serverSchema };
  try {
    const store = await openStore(settings, { schemas });
    let cut;
    try {
      await store.server();
      cut = await store.snapshot(archive);
    } finally {
      await store.close();
    }
    const path = 'server/data.db';
    const before = await describePayload(archive, path);
    await inspectSnapshot(
      settings,
      archive,
      cut.files,
      root,
      schemas,
      async (captured) => {
        const [server] = captured.files;
        await assertRejects(
          () =>
            captured.read(server, (db) =>
              db.query(
                "INSERT INTO meta(k,v) VALUES('not-archive-evidence','write') RETURNING k",
              )),
          TypeError,
          'read-only transaction cannot write',
          'archive inspection must refuse writes to the migrated scratch image',
        );
        assertEquals(
          await captured.read(
            server,
            (db) =>
              db.query("SELECT k FROM meta WHERE k='not-archive-evidence'"),
          ),
          [],
        );
      },
    );
    assertEquals(await describePayload(archive, path), before);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('restore log: archive intake does not promote the old pairing or roots', async () => {
  const root = await Deno.makeTempDir({ prefix: 'restore-log-' });
  const base = loadedConfig();
  const serverName = 'restore-log.test';
  const nodeId = 'restore_edge';
  const schemas = {
    room: roomSchema,
    tenant: tenantSchema,
    server: serverSchema,
  };
  const settings: LoadedConfig = {
    ...base,
    configPath: null,
    config: {
      ...base.config,
      server: { ...base.config.server, name: serverName, role: 'facade' },
      facade: {
        ...base.config.facade,
        nodeid: nodeId,
        linkcert: '',
        linkkey: '',
        linkcacerts: [],
        pairfile: '',
      },
      federation: {
        ...base.config.federation,
        enabled: false,
        cert: '',
        key: '',
      },
      store: { ...base.config.store, dir: join(root, 'edge') },
      media: { ...base.config.media, root: join(root, 'source-media') },
    },
  };
  const bundle = join(root, 'backup');
  const homePin = 'a'.repeat(64), edgePin = 'b'.repeat(64);
  let ownRoom: string;
  let oldPairing: string;
  try {
    const home = await openStore({
      ...settings.config.store,
      dir: join(root, 'home'),
    }, { schemas });
    try {
      const edge = await openStore(settings.config.store, { schemas });
      try {
        const homeTenant = await openTenant(home, serverName, { create: true });
        const node = await initializeNode(
          await edge.server(),
          serverName,
          nodeId,
        );
        const hp = new Pairings(
          await home.server(),
          homeTenant.signer(),
          homeTenant.publicB64,
          homePin,
        );
        const fp = new Pairings(
          await edge.server(),
          node.signer(),
          node.publicKey,
          edgePin,
          node,
        );
        oldPairing = await enrollArchiveFixture(hp, fp, nodeId);
        const facadeTenant = await enrolledTenant(edge, fp, serverName, nodeId);
        const creator = '@alice:' + serverName;
        ownRoom = (await createRoom(
          edge,
          { creator, preset: 'private_chat' },
          facadeTenant.signer(),
        )).roomId;
        await createRoom(
          edge,
          { creator, preset: 'private_chat' },
          homeTenant.signer(),
        );
        await createBackup(edge, bundle, settings);
      } finally {
        await edge.close();
      }
    } finally {
      await home.close();
    }
    const before = await describePayload(bundle, 'manifest.json');
    const target = {
      ...settings,
      config: {
        ...settings.config,
        store: { ...settings.config.store, dir: join(root, 'target') },
        media: { ...settings.config.media, root: join(root, 'target-media') },
      },
    };
    const { report } = await prepareFacadeLogRestore(bundle, target);
    const restored = await openStore(target.config.store, { schemas });
    const secondBundle = join(root, 'second-backup');
    let originalRoomBytes: Uint8Array;
    let entriesBefore;
    try {
      assertEquals(
        await (await restored.server()).query('SELECT id FROM facade_pairings'),
        [],
        'facade log intake must not promote the old pairing registry',
      );
      assertEquals(await restored.tenants(), []);
      assertEquals(await restored.rooms(), []);
      assertEquals(
        await (await restored.server()).query(
          "SELECT name FROM sqlite_schema WHERE type='table' AND name='facade_restore_archive_chunks'",
        ),
        [],
        'archive payload bytes must not live in the new server database',
      );
      assertEquals(
        await restoreLogIdentity(await restored.server()),
        report.facadeLog,
      );
      const entries = await restoredReplayEntries(await restored.server());
      assertEquals(
        new Set(entries.map((entry) => entry.resource)),
        new Set([ownRoom]),
      );
      assertEquals(nextReplayBatch(entries, 'room').length, 1);
      const archiveDB = await restored.server();
      const inventory = await retainedArchiveFiles(archiveDB);
      const [firstEntry] = entries;
      assertEquals(
        inventory.map((file) => file.path).sort(),
        [firstEntry.locator.owner, 'store/server/data.db'].sort(),
      );
      const archiveRoot = restoreArchiveRoot(restored.directory);
      assertEquals((await Deno.stat(archiveRoot)).mode! & 0o777, 0o500);
      const contents: string[] = [];
      for await (const member of Deno.readDir(archiveRoot)) {
        contents.push(member.name);
      }
      assertEquals(
        contents.sort(),
        inventory.map((file) => file.sha256).sort(),
      );
      const path = firstEntry.locator.owner;
      originalRoomBytes = await Deno.readFile(join(bundle, path));
      assertEquals(
        new Uint8Array(
          await loadArchiveFile(
            await restored.server(),
            archiveRoot,
            firstEntry,
            path,
            (file) => file.readFile(),
          ),
        ),
        originalRoomBytes,
      );
      const blob = join(
        archiveRoot,
        inventory.find((item) => item.path === path)!.sha256,
      );
      await Deno.chmod(blob, 0o600);
      try {
        const changed = new Uint8Array(originalRoomBytes);
        changed[0] ^= 1;
        await Deno.writeFile(blob, changed);
        let called = false;
        await assertRejects(
          () =>
            loadArchiveFile(
              archiveDB,
              archiveRoot,
              firstEntry,
              path,
              () => {
                called = true;
                return Promise.resolve();
              },
            ),
          Error,
          'restore archive payload digest mismatch',
        );
        assertEquals(
          called,
          false,
          'a corrupt retained file must not yield bytes to replay',
        );
      } finally {
        await Deno.writeFile(blob, originalRoomBytes);
        await Deno.chmod(blob, 0o400);
      }
      await assertRestoreReport(restored);
      const server = await restored.server();
      const [first] = entries;
      const result = {
        disposition: 'known',
        receipt: { id: first.id },
      } as const;
      await server.tx((conn) => recordRestoreResult(conn, first, result));
      await server.tx((conn) => recordRestoreResult(conn, first, result));
      await assertRejects(
        () =>
          server.tx((conn) =>
            recordRestoreResult(conn, first, {
              ...result,
              disposition: 'applied',
            })
          ),
        Error,
        'restore result conflicts with the durable receipt',
      );
      entriesBefore = await restoredReplayEntries(server);
      const home = await openStore({
        ...settings.config.store,
        dir: join(root, 'home'),
      }, { schemas });
      try {
        const ht = await openTenant(home, serverName);
        const hp = new Pairings(
          await home.server(),
          ht.signer(),
          ht.publicB64,
          homePin,
        );
        await hp.revoke(oldPairing);
        const node = await initializeNode(server, serverName, nodeId);
        const fp = new Pairings(
          server,
          node.signer(),
          node.publicKey,
          edgePin,
          node,
        );
        await enrollArchiveFixture(hp, fp, nodeId);
        await enrolledTenant(restored, fp, serverName, nodeId);
        await createBackup(restored, secondBundle, target);
        assertEquals(
          (await readManifest(secondBundle)).archive,
          inventory.map((file) => 'archive/' + file.sha256).sort(),
        );
      } finally {
        await home.close();
      }
    } finally {
      await restored.close();
    }
    assertEquals(await describePayload(bundle, 'manifest.json'), before);
    await Deno.rename(bundle, join(root, 'archive-no-longer-at-original-path'));
    const next = {
      ...target,
      config: {
        ...target.config,
        store: { ...target.config.store, dir: join(root, 'next') },
        media: { ...target.config.media, root: join(root, 'next-media') },
      },
    };
    await prepareFacadeLogRestore(secondBundle, next);
    const repeated = await openStore(next.config.store, { schemas });
    try {
      const server = await repeated.server();
      assertEquals(await restoredReplayEntries(server), entriesBefore);
      const [first] = entriesBefore;
      const bytes = await loadArchiveFile(
        server,
        restoreArchiveRoot(repeated.directory),
        first,
        first.locator.owner,
        (file) => file.readFile(),
      );
      assertEquals(new Uint8Array(bytes), originalRoomBytes);
    } finally {
      await repeated.close();
    }
  } finally {
    await unlockFixtureArchiveRoots(root);
    await Deno.remove(root, { recursive: true });
  }
});

async function unlockFixtureArchiveRoots(root: string) {
  for (const store of ['target', 'next']) {
    try {
      await Deno.chmod(restoreArchiveRoot(join(root, store)), 0o700);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
}

Deno.test('restore log: pending causal predecessors block only their resources', () => {
  const entry = (
    id: string,
    resource: string,
    dependencies: string[] = [],
    family: ReplayEntry['family'] = 'egress',
  ): ReplayEntry => ({ id, resource, dependencies, family, result: null });
  const first = entry('old-transaction', 'peer-a');
  const later = entry('later-transaction', 'peer-a');
  const related = entry('related-transaction', 'peer-b', [first.id]);
  const independent = entry('other-transaction', 'peer-c');
  const room = entry('other-family', 'peer-a', [], 'room');
  const log = [first, later, related, independent, room];
  assertEquals(
    nextReplayBatch(log, 'egress').map((e) => e.id),
    [first.id, independent.id],
    'the oldest unresolved transaction must not fence an independent peer',
  );
  first.result = { disposition: 'waiting', receipt: null };
  assertEquals(nextReplayBatch(log, 'egress').map((e) => e.id), [
    first.id,
    independent.id,
  ]);
  assertEquals(nextReplayBatch(log, 'room').map((e) => e.id), [room.id]);
  first.result = { disposition: 'known', receipt: { txn: first.id } };
  assertEquals(nextReplayBatch(log, 'egress').map((e) => e.id), [
    later.id,
    related.id,
    independent.id,
  ]);
});
