import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import {
  answerKitChallenge,
  decryptBackupBytes,
  type RecoveryKit,
} from '#engine/backup/automated/kit.ts';
import {
  LiveLogArchiveSession,
  LML2_DESCRIPTOR_PATH,
  type Lml2ArchiveDescriptor,
} from '#engine/backup/automated/log-archive.ts';
import {
  runPracticeRestore,
  runReplacementRestore,
} from '#engine/backup/automated/recovery.ts';
import { LocalBackupAdapter } from '#engine/backup/automated/repository.ts';
import type { RetentionPolicy } from '#engine/backup/automated/retention-policy.ts';
import { AutomatedBackupRuntime } from '#engine/backup/automated/runtime.ts';
import type { DestinationSchedule } from '#engine/backup/automated/schedule.ts';
import { BackupStateStore } from '#engine/backup/automated/state.ts';
import { drillBackupPoint } from '#engine/backup/automated/verify.ts';
import { openStore, type Store } from '#engine/store/index.ts';

const LIBRARY = './.native/libturso_ffi.so';
const roomOne = '!room-one:archive.test';
const roomTwo = '!room-two:archive.test';

const schedule: DestinationSchedule = {
  rule: { kind: 'interval', intervalMinutes: 15 },
  timeZone: 'UTC',
  enabled: true,
};
const retention: RetentionPolicy = {
  recent: 10,
  hourly: 0,
  daily: 0,
  weekly: 0,
  monthly: 0,
  timeZone: 'UTC',
};

type HistoricalRows = {
  server: string[];
  rooms: Record<string, string[]>;
};

async function insertRows(
  store: Store,
  roomId: string | null,
  rows: readonly string[],
): Promise<void> {
  const database = roomId === null
    ? await store.server()
    : await store.room(roomId);
  for (const [index, row] of rows.entries()) {
    const current = await database.query(
      'SELECT count(*) AS count FROM traffic',
    );
    assertEquals(current.length, 1);
    await database.execute('INSERT INTO traffic(body) VALUES(?)', [row]);
    assertEquals(
      (await database.query('SELECT count(*) AS count FROM traffic'))[0].count,
      Number(current[0].count) + 1,
      `row ${index} did not commit`,
    );
  }
}

async function assertHistoricalRows(
  storeDir: string,
  expected: HistoricalRows,
): Promise<void> {
  const store = await openStore({
    dir: storeDir,
    library: LIBRARY,
    checkpointlogbytes: 1,
    maxopenfiles: 8,
    idleseconds: 3600,
  });
  try {
    const rooms = await store.rooms();
    assertEquals(rooms.sort(), Object.keys(expected.rooms).sort());
    const server = await store.server();
    assertEquals(
      (await server.query('SELECT body FROM traffic ORDER BY n')).map((row) =>
        row.body
      ),
      expected.server,
    );
    for (const [roomId, rows] of Object.entries(expected.rooms)) {
      const room = await store.room(roomId);
      assertEquals(
        (await room.query('SELECT body FROM traffic ORDER BY n')).map((row) =>
          row.body
        ),
        rows,
        `historical rows differ for ${roomId}`,
      );
    }
  } finally {
    await store.close();
  }
}

async function archivedDescriptor(
  adapter: LocalBackupAdapter,
  kit: RecoveryKit,
  pointId: string,
): Promise<Lml2ArchiveDescriptor> {
  const drill = await drillBackupPoint(adapter, pointId, kit);
  assert(drill.ok, JSON.stringify(drill.failures));
  assert(drill.manifest);
  const ref = drill.manifest.objects.find((object) =>
    object.path === LML2_DESCRIPTOR_PATH
  );
  assert(ref);
  const plaintext = await decryptBackupBytes(
    await adapter.getObject(ref.objectId),
    kit.identity,
  );
  return JSON.parse(
    new TextDecoder().decode(plaintext),
  ) as Lml2ArchiveDescriptor;
}

Deno.test('LML2 archive: incremental encrypted cuts replay offline at every historical point', async () => {
  const root = await Deno.makeTempDir({ prefix: 'backup-lml2-archive-' });
  const storeDir = join(root, 'store');
  const stateDir = join(root, 'state');
  const spoolDir = join(stateDir, 'lml2-spool');
  const repository = join(root, 'repository');
  let archive: LiveLogArchiveSession | null = null;
  let store: Store | undefined;
  let runtime: AutomatedBackupRuntime | undefined;
  try {
    archive = await LiveLogArchiveSession.open({
      storeDir,
      spoolDir,
      libraryPath: LIBRARY,
    });
    assert(archive, 'native library does not expose ffi_archive');
    store = await openStore({
      dir: storeDir,
      library: LIBRARY,
      checkpointlogbytes: 1,
      maxopenfiles: 8,
      idleseconds: 3600,
    });
    const server = await store.server();
    await server.exec(
      'CREATE TABLE traffic(n INTEGER PRIMARY KEY, body TEXT NOT NULL)',
    );
    for (const roomId of [roomOne, roomTwo]) {
      const room = await store.room(roomId, { create: true });
      await room.exec(
        'CREATE TABLE traffic(n INTEGER PRIMARY KEY, body TEXT NOT NULL)',
      );
    }
    await insertRows(store, null, ['server-point-1']);
    await insertRows(store, roomOne, ['room-1-point-1']);
    await insertRows(store, roomTwo, ['room-2-point-1']);
    const pointOneRows: HistoricalRows = {
      server: ['server-point-1'],
      rooms: {
        [roomOne]: ['room-1-point-1'],
        [roomTwo]: ['room-2-point-1'],
      },
    };

    const backupState = await BackupStateStore.open(stateDir);
    let clock = 0;
    runtime = await AutomatedBackupRuntime.open({
      store: backupState,
      capture: archive.createCaptureSource(store, { stateDir }),
      protectedRoots: [storeDir],
      now: () => Date.parse('2026-12-29T00:00:00.000Z') + clock++ * 60_000,
    });
    const setup = await runtime.beginKitSetup({
      installationId: 'installation-lml2-archive-test',
      role: 'home',
    });
    assert(setup.kit);
    const kit = setup.kit;
    await runtime.confirmKitChallenge(
      setup.challengeId,
      await answerKitChallenge(setup.challenge, kit.identity),
    );
    await runtime.addDestination({
      id: 'local',
      name: 'local',
      target: {
        kind: 'local',
        root: repository,
        expectedDev: null,
        sameMachineWarning: false,
      },
      schedule,
      retention,
    });

    const first = await runtime.runDestinationNow('local');
    assertEquals(
      first.phase,
      'published',
      first.lastError ?? 'first cut failed',
    );
    const pointId = (sequence: number): string => {
      const point = backupState.state.catalog.find((candidate) =>
        candidate.sequence === sequence
      );
      assert(point, `missing catalog point ${sequence}`);
      return point.pointId;
    };
    const adapter = new LocalBackupAdapter(repository);
    const firstDescriptor = await archivedDescriptor(adapter, kit, pointId(1));
    assertEquals(firstDescriptor.format, 2);
    assertEquals(firstDescriptor.files.length, 3);
    assert(firstDescriptor.files.every((file) => file.extents.length === 0));

    await insertRows(store, roomOne, ['room-1-point-2']);
    const pointTwoRows: HistoricalRows = {
      server: [...pointOneRows.server],
      rooms: {
        [roomOne]: [...pointOneRows.rooms[roomOne], 'room-1-point-2'],
        [roomTwo]: [...pointOneRows.rooms[roomTwo]],
      },
    };
    const second = await runtime.runDestinationNow('local');
    assertEquals(
      second.phase,
      'published',
      second.lastError ?? 'second cut failed',
    );
    assert(
      second.reusedObjects > 0,
      'second cut did not reuse unchanged base objects',
    );
    assert(
      second.bytesSent * 4 < first.bytesSent,
      `incremental upload was not small: ${second.bytesSent} vs ${first.bytesSent}`,
    );
    const secondDescriptor = await archivedDescriptor(adapter, kit, pointId(2));
    const secondRoomOne = secondDescriptor.files.find((file) =>
      file.id === roomOne
    );
    const secondRoomTwo = secondDescriptor.files.find((file) =>
      file.id === roomTwo
    );
    assert(secondRoomOne && secondRoomOne.extents.length > 0);
    assert(secondRoomTwo && secondRoomTwo.extents.length === 0);

    await insertRows(store, roomOne, ['room-1-point-3']);
    await insertRows(store, roomTwo, ['room-2-point-3-a', 'room-2-point-3-b']);
    const pointThreeRows: HistoricalRows = {
      server: [...pointTwoRows.server],
      rooms: {
        [roomOne]: [...pointTwoRows.rooms[roomOne], 'room-1-point-3'],
        [roomTwo]: [
          ...pointTwoRows.rooms[roomTwo],
          'room-2-point-3-a',
          'room-2-point-3-b',
        ],
      },
    };
    const third = await runtime.runDestinationNow('local');
    assertEquals(
      third.phase,
      'published',
      third.lastError ?? 'third cut failed',
    );
    assert(
      third.reusedObjects > 0,
      'rollover cut did not reuse immutable objects',
    );
    const thirdDescriptor = await archivedDescriptor(adapter, kit, pointId(3));
    assert(
      thirdDescriptor.files.some((file) =>
        file.extents.some((extent) => extent.generation > 0)
      ),
      'third cut did not cross an LML2 generation rollover',
    );

    await runtime.stop();
    runtime = undefined;
    await store.close();
    store = undefined;
    await archive.close();
    archive = null;
    await Deno.remove(storeDir, { recursive: true });
    await Deno.remove(spoolDir, { recursive: true });

    const pointIds = [1, 2, 3].map(pointId);
    for (const [index, pointId] of pointIds.entries()) {
      const expected = [pointOneRows, pointTwoRows, pointThreeRows][index];
      const practiced = await runPracticeRestore({
        adapter,
        kit,
        pointId,
        candidateDir: join(root, `practice-${index + 1}`),
        nativeLibraryPath: LIBRARY,
      });
      assertEquals(practiced.counts, { rooms: 2, accounts: 0, media: 0 });
      await assertHistoricalRows(
        join(practiced.candidateDir, 'store'),
        expected,
      );
      await assertRejectsMissing(join(practiced.candidateDir, 'store-lml2'));
    }

    const replacement = await runReplacementRestore({
      adapter,
      kit,
      pointId: pointIds[2],
      targetDir: join(root, 'replacement'),
      retentionDir: join(root, 'replacement-retained'),
      replace: true,
      oldServerFenced: true,
      nativeLibraryPath: LIBRARY,
    });
    assertEquals(replacement.counts, { rooms: 2, accounts: 0, media: 0 });
    await assertHistoricalRows(
      join(replacement.targetDir, 'store'),
      pointThreeRows,
    );
    await assertRejectsMissing(join(replacement.targetDir, 'store-lml2'));
  } finally {
    await runtime?.stop();
    if (store) await store.close();
    await archive?.close();
    await Deno.remove(root, { recursive: true });
  }
});

async function assertRejectsMissing(path: string): Promise<void> {
  let missing = false;
  try {
    await Deno.lstat(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    missing = true;
  }
  assert(missing, `${path} was not removed after native replay`);
}
