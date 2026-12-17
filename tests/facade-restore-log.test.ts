import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { basename, dirname, join } from '@std/path';
import { createBackup } from '#engine/backup/bundle.ts';
import { restoreBackup, verifyRestoreBundle } from '#engine/backup/restore.ts';
import {
  prepareFacadeLogRestore,
  restoreArchivePaths,
} from '#engine/backup/facade-archive.ts';
import { createHash } from 'node:crypto';
import {
  localMatrixRequestAllowed,
  localMatrixRouteAllowed,
  startFacade,
} from '#root/api/facade.ts';
import { ServerLifetime } from '#root/api/server-lifetime.ts';
import { typingIn } from '#engine/typing.ts';
import { issueToken } from '#engine/tenant/auth.ts';
import {
  bindReplacementArchive,
  readBoundArchiveOwner,
  readBoundCredential,
  readBoundDevice,
  readBoundDomain,
  readBoundIngressRouting,
  readBoundMembership,
  readBoundToDevice,
} from '#engine/backup/home-archive.ts';
import { describePayload, readManifest } from '#engine/backup/manifest.ts';
import { restoreArchiveRoot } from '#engine/store/restore-archive.ts';
import { assertRestoreReport } from '#engine/backup/report.ts';
import { canonicalJson } from '#engine/canonical.ts';
import { eventIdFor } from '#engine/eventid.ts';
import { encodeEnvelope } from '#engine/federation-envelope.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { requireSlidingDomain } from '#engine/client/positions.ts';
import {
  encodeStreamToken,
  formatPosition,
  parseStreamToken,
} from '#engine/client/tokens.ts';
import { publicationIdentity } from '#engine/facade/ownership.ts';
import { eventStreamMax } from '#engine/server/stream.ts';
import {
  config,
  type LoadedConfig,
  loadedConfig,
  setConfigForTests,
} from '#engine/config.ts';
import { enrolledTenant, initializeNode } from '#engine/facade/identity.ts';
import { archivedFacadeBinding, Pairings } from '#engine/facade/pairing.ts';
import {
  exportKeyRoster,
  FacadeKeys,
  homeVerificationKeys,
  publishKeyDocument,
} from '#engine/facade/control.ts';
import { Mailbox } from '#engine/facade/mailbox.ts';
import { HomeIngress } from '#engine/facade/drain.ts';
import { EgressOwner } from '#engine/facade/egress.ts';
import {
  archivedHeldDestinations,
  custodyCut,
  custodyFact,
  publishCustodyCut,
  publishCustodySettlement,
} from '#engine/facade/egress-custody.ts';
import { HomeEgress } from '#engine/facade/home-egress.ts';
import { appendRecord, Journal } from '#engine/facade/journal.ts';
import { deferredResultTransition } from '#engine/facade/deferred-results.ts';
import { DomainOperations } from '#engine/facade/domain.ts';
import { DeviceOperations, isKeyStream } from '#engine/facade/devices.ts';
import { DomainHistoryProof } from '#engine/facade/domain-control.ts';
import {
  type RegisterOperation,
  registerOperations,
} from '#engine/facade/registers.ts';
import {
  DirectoryReplicas,
  exportDirectoryReplica,
} from '#engine/facade/directory.ts';
import { exportRoomReplica, RoomReplicas } from '#engine/facade/replication.ts';
import { readArchivedRoomInput } from '#engine/room/restore-work.ts';
import { setRoomHooks } from '#engine/room/hooks.ts';
import { serverRoomHooks } from '#engine/server/startup.ts';
import {
  receiptOperation,
  receiptOperationMark,
  receiptOperations,
  recordReceiptOperation,
} from '#engine/server/receipt-operations.ts';

Deno.test('restore log: receipt intent observes the exact slot and recovery incarnation', function restoreReceiptIntent() {
  const mark = {
    roomId: '!room:example.org',
    userId: '@alice:example.org',
    receiptType: 'm.read' as const,
    threadId: null,
    eventIds: ['$root'],
    ts: 1,
    admission: { membershipEvent: '$join' },
  };
  const old = receiptOperation(mark, {
    source: 'edge',
    incarnation: 'old',
    sequence: 10,
  }, []);
  const other = receiptOperation({ ...mark, threadId: 'main' }, {
    source: 'edge',
    incarnation: 'old',
    sequence: 11,
  }, []);
  const nextMark = { ...mark, eventIds: ['$reply'], ts: 2 };
  const next = receiptOperation(nextMark, {
    source: 'edge',
    incarnation: 'restore-log',
    sequence: 1,
  }, [old, other]);
  assertEquals(receiptOperationMark(next), nextMark);
  assertEquals(next.context, [{
    source: 'edge',
    incarnation: 'old',
    sequence: 10,
  }]);
  assert(next.operationId !== old.operationId);
});
import {
  MembershipOperations,
  startMembershipExports,
} from '#engine/facade/membership.ts';
import {
  archiveBlobStatKey,
  MAX_MOUNTED_ROOMS,
  retainedMediaPage,
  RetainedSelection,
  startRestoreReplay,
} from '#engine/facade/restore-replay.ts';
import { retainedMembershipOf } from '#engine/facade/membership-replay.ts';
import { enrollLink, linkHandler } from '#engine/facade/link.ts';
import { proveRetainedMedia } from '#engine/backup/home-archive.ts';
import {
  reconcileRetainedMedia,
  retainedMediaOf,
} from '#engine/facade/media-replay.ts';
import {
  FacadeMediaExports,
  fingerprint,
  HomeMediaCopies,
  type Manifest,
  type MediaPull,
  sha256,
} from '#engine/facade/media-copy.ts';
import { reserveMedia, uploadMedia } from '#engine/media.ts';
import { archivedMediaDependencies } from '#engine/room/restore-work.ts';
import { MediaCache } from '#engine/media/cache.ts';
import { openJournalClient } from '#engine/facade/client.ts';
import { NoticeHub } from '#engine/facade/notices.ts';
import { ReplicaReadiness } from '#engine/facade/readiness.ts';
import { openFacadeRuntime } from '#engine/facade/runtime.ts';
import { startLinkTransport } from '#engine/facade/transport.ts';
import { JournalReconciler } from '#engine/facade/worker.ts';
import { facadeTls } from './support/facade-tls.ts';
import {
  AccountSnapshots,
  exportAccountAuth,
  exportSessionAuthority,
} from '#engine/facade/accounts.ts';
import {
  exportOwnerControl,
  type OwnerControl,
  OwnerControls,
} from '#engine/facade/ownership.ts';
import { bindRole } from '#engine/facade/role.ts';
import { ToDeviceOperations } from '#engine/facade/todevice.ts';
import {
  hashToken,
  lookupToken,
  revokeAllTokens,
} from '#engine/tenant/auth.ts';
import { keyStore } from '#engine/federation/keys.ts';
import { receiveInvite } from '#engine/federation/invites.ts';
import { productionKeyResolver } from '#engine/federation/keyresolver.ts';
import { resetCaCertsForTests } from '#engine/federation/resolve.ts';
import { dispatchBatch, startSender } from '#engine/federation/sender.ts';
import { watchdog } from './support/ordering.ts';
import { eduEnvelope } from '#engine/federation/peer-json.ts';
import { captureRequestEvidence } from '#engine/federation/request-evidence.ts';
import { requestCanonical } from '#engine/federation/request-signature.ts';
import { readArchivedIngress } from '#engine/server/restore-work.ts';
import { reliableIdentity } from '#engine/server/restore-edu-coverage.ts';
import {
  b64encodeStd,
  exportPublicKeyRaw,
  generateSigningKeypair,
  importPublicKeyFromRaw,
  matrixBase64,
  signJson,
} from '#engine/signing-primitives.js';
import { directOnly, makeDoc } from './federation/doc-helper.ts';
import { startFakeServer } from './federation/fake-server.ts';
import {
  fakeFetcher,
  fakeKeyResolver,
  makeRemoteServer,
  remoteEvent,
} from './fixtures/remote.ts';
import {
  LINK_CAPABILITIES,
  LINK_SUPPORTED,
  LINK_VERSION,
  LinkError,
  type LinkRecord,
  object,
  RESTORE_SEAL_CAPABILITY,
  RETAINED_DEVICE_CAPABILITY,
  RETAINED_DOMAIN_CAPABILITY,
  RETAINED_REPLAY_READERS,
  RETAINED_ROOM_CAPABILITY,
  RETAINED_TO_DEVICE_CAPABILITY,
  type Stream,
} from '#engine/facade/protocol.ts';
import {
  appendLocalReceipt,
  appendLocalRoomEvent,
  type ArchiveClaim,
  archiveInput,
  finishLocalCustody,
  loadArchiveFile,
  nextReplayBatch,
  readRestoreCut,
  recordRestoreResult,
  type ReplayEntry,
  type ReplayResult,
  reserveLocalCustody,
  RESTORE_OPERATION_PREFIX,
  restoredReplayEntries,
  restoreLogIdentity,
  retainedArchiveFiles,
  type StoredReplayEntry,
  writeArchivePrefix,
} from '#engine/facade/restore-log.ts';
import { createRoom } from '#engine/room/create.ts';
import { sendLocal } from '#engine/room/ingest.ts';
import { openRoom } from '#engine/room/index.ts';
import { buildInTx, roomCreateId, roomVersionOf } from '#engine/room/build.ts';
import { verify } from '#engine/room/verify.ts';
import { invite, join as joinRoom, leave } from '#engine/room/membership.ts';
import { dropOperatorRoom } from '#engine/room/operator.ts';
import { exportReplicaRoom } from '#engine/room/replica-export.ts';
import { importReplicaRoom } from '#engine/room/replica-import.ts';
import { roomSchema } from '#engine/room/schema.ts';
import { verifySnapshot } from '#engine/room/snapshot.ts';
import { stageSnapshotEvidence } from '#engine/room/snapshot-install.ts';
import { project } from '#engine/server/project.ts';
import { receiptRows } from '#engine/server/ephemeral.ts';
import { membershipOf } from '#engine/server/read.ts';
import { serverSchema } from '#engine/server/schema.ts';
import {
  completeBatch,
  enqueueEdu,
  enqueueRoomDelivery,
  freezeBatch,
  frozenBatch,
  pendingEdus,
} from '#engine/server/delivery.ts';
import {
  fanoutSigningChange,
  reconcileDeviceSubscriptions,
} from '#engine/server/device-federation.ts';
import {
  coversPdu,
  settleLocalPduDelivery,
  uncoveredPduDestinations,
} from '#engine/server/restore-pdu-coverage.ts';
import {
  acceptDeviceDelta,
  acceptSigningUpdate,
  cachedDeviceKeys,
  installDeviceSnapshot,
  recoveryCut,
  withRemoteSigningState,
} from '#engine/server/remote-devices.ts';
import { deviceDelta, remoteDeviceSnapshot } from '#engine/e2ee-remote.ts';
import { publicSigning } from '#engine/e2ee-public-signing.ts';
import { signingUpload } from '#engine/e2ee-signing.ts';
import { openStore, type Store } from '#engine/store/index.ts';
import { Conn, Db } from '#engine/store/db.ts';
import { inspectSnapshot } from '#engine/store/inspect.ts';
import { keyFor } from '#engine/store/layout.ts';
import { openTenant, type Tenant } from '#engine/tenant/index.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import {
  deleteDevices,
  updateDeviceName,
  upsertDevice,
} from '#engine/tenant/devices.ts';
import {
  allocateDeviceWire,
  retainDeviceWire,
} from '#engine/tenant/device-stream.ts';
import {
  archivedDeviceEntryId,
  readArchivedDevice,
} from '#engine/tenant/device-replay.ts';
import { archivedDeviceView } from '#engine/tenant/restore-work.ts';
import { captureSignatureOperations } from '#engine/tenant/signature-operations.ts';
import { validateUpload } from '#engine/tenant/e2ee.ts';
import {
  keyConsumptionArchiveFact,
  retainKeyConsumption,
} from '#engine/tenant/key-consumption-replay.ts';
import { deviceIdentity } from '#engine/tenant/txns.ts';
import { activateTenantAuthority } from '#engine/tenant/session-authority.ts';
import { withholdRestoredFallbacks } from '#engine/tenant/fallback-publications.ts';
import { wireKey } from './fixtures/e2ee-wire.ts';

async function enrollArchiveFixture(
  home: Pairings,
  facade: Pairings,
  node: string,
  homePin = 'a'.repeat(64),
) {
  const edgePin = 'b'.repeat(64);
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

async function withArchiveBindingFixture(
  run: (fixture: {
    bundle: string;
    home: Store;
    hp: Pairings;
    homeSettings: LoadedConfig;
    target: LoadedConfig;
    retired: string;
    replacement: string;
  }) => Promise<void>,
  beforeBackup?: (
    tenant: Tenant,
    pairing: string,
    source: LoadedConfig,
    store: Store,
  ) => Promise<void>,
) {
  const root = await Deno.makeTempDir({ prefix: 'archive-binding-' });
  const base = loadedConfig();
  const self = 'archive-binding.test', slot = 'edge';
  const schemas = {
    server: serverSchema,
    tenant: tenantSchema,
    room: roomSchema,
  };
  function settings(role: 'home' | 'facade', dir: string): LoadedConfig {
    return {
      ...base,
      configPath: null,
      config: {
        ...base.config,
        server: { ...base.config.server, role, name: self },
        facade: {
          ...base.config.facade,
          nodeid: slot,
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
        store: { ...base.config.store, dir: join(root, dir) },
        media: { ...base.config.media, root: join(root, dir + '-media') },
      },
    };
  }
  const homeSettings = settings('home', 'home');
  const source = settings('facade', 'source');
  const bundle = join(root, 'backup');
  const home = await openStore(homeSettings.config.store, { schemas });
  try {
    const tenant = await openTenant(home, self, { create: true });
    const hp = new Pairings(
      await home.server(),
      tenant.signer(),
      tenant.publicB64,
      'a'.repeat(64),
    );
    const old = await openStore(source.config.store, { schemas });
    let retired: string;
    try {
      const db = await old.server();
      const node = await initializeNode(db, self, slot);
      const fp = new Pairings(
        db,
        node.signer(),
        node.publicKey,
        'b'.repeat(64),
        node,
      );
      retired = await enrollArchiveFixture(hp, fp, slot);
      const tenant = await enrolledTenant(old, fp, self, slot);
      await beforeBackup?.(tenant, retired, source, old);
      await createBackup(old, bundle, source);
    } finally {
      await old.close();
    }
    await hp.revoke(retired);
    const fresh = await openStore(settings('facade', 'fresh').config.store, {
      schemas,
    });
    let replacement: string;
    try {
      const db = await fresh.server();
      const node = await initializeNode(db, self, slot);
      replacement = await enrollArchiveFixture(
        hp,
        new Pairings(db, node.signer(), node.publicKey, 'b'.repeat(64), node),
        slot,
      );
    } finally {
      await fresh.close();
    }
    await run({
      bundle,
      home,
      hp,
      homeSettings,
      target: settings('facade', 'target'),
      retired,
      replacement,
    });
  } finally {
    await home.close();
    await unlockFixtureArchiveRoots(root);
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test('restore log: archive blob stat key identifies an exact file version', function archiveStatKey() {
  const stat = { dev: 1, ino: 2, size: 3, mtime: new Date(4) };
  const key = archiveBlobStatKey(stat);
  assertEquals(archiveBlobStatKey({ ...stat, mtime: new Date(4) }), key);
  for (
    const change of [{ dev: 5 }, { ino: 5 }, { size: 5 }, {
      mtime: new Date(5),
    }, { mtime: null }]
  ) {
    assert(archiveBlobStatKey({ ...stat, ...change }) !== key);
  }
});

Deno.test('restore log: replay archive defaults to sixteen mounted rooms per archive', function mountedRoomBudget() {
  assertEquals(MAX_MOUNTED_ROOMS, 16);
});

for (
  const scenario of [
    'settle',
    'tamper',
    'close',
    'prune',
    'lru',
    'unselected',
  ] as const
) {
  Deno.test(`restore log: replay archive cache (${scenario})`, async function replayArchiveCache() {
    await withArchiveBindingFixture(async function replayFixture(f) {
      await prepareFacadeLogRestore(f.bundle, f.target);
      const { store: config, server: { name }, facade: { nodeid } } =
        f.target.config;
      const store = await openStore(config, {
        schemas: {
          server: serverSchema,
          tenant: tenantSchema,
          room: roomSchema,
        },
      });
      try {
        const db = await store.server();
        const node = await initializeNode(db, name, nodeid);
        const pairings = new Pairings(
          db,
          node.signer(),
          node.publicKey,
          'b'.repeat(64),
          node,
        );
        await f.hp.revoke(f.replacement);
        await enrollArchiveFixture(f.hp, pairings, nodeid);
        const binding = await pairings.captureReplicaBinding();
        const entries = await restoredReplayEntries(db);
        assert(entries.some((entry) => entry.family === 'domain'));
        assert(entries.some((entry) => entry.family === 'device'));
        const rooms = entries.filter((entry) => entry.family === 'room');
        const roomOwners = [
          ...new Set(rooms.map((entry) => entry.locator.owner)),
        ];
        const [firstRoom, secondRoom, thirdRoom] = [
          ...new Set(rooms.map((entry) => entry.resource)),
        ];
        assert(
          rooms.length > 2,
          'room genesis and subsequent entries are needed',
        );
        const errors: unknown[] = [];
        let allowThirdRoom = false;
        const replayOptions = scenario === 'lru' ? { maxMountedRooms: 2 } : {};
        const replay = startRestoreReplay(db, {
          store: config,
          directory: store.directory,
          requireScope(scope) {
            if (
              scenario === 'lru' && scope === `room:${thirdRoom}` &&
              !allowThirdRoom
            ) throw new MatrixError(503, 'M_UNAVAILABLE', 'scope pending');
            return Promise.resolve();
          },
          changed() {},
          blocked(_entry, error) {
            errors.push(error);
          },
        }, replayOptions);
        const copies = new Map<string, number>();
        const closedBeforeCopy = new Map<string, string[]>();
        let integrityChecks = 0;
        let bindingReads = 0;
        const open = Deno.open, query = Db.prototype.query;
        const connQuery = Conn.prototype.query, close = Db.prototype.close;
        const closedRooms: string[] = [];
        Db.prototype.close = async function observeRoomClose() {
          const room = this.path.match(
            /\/\.replay-[^/]+\/\.inspect-[^/]+\/(rooms\/[^/]+\/data\.db)$/,
          );
          await close.call(this);
          if (room) closedRooms.push('store/' + room[1]);
        };
        Deno.open = function countCopies(path, options) {
          const match = String(path).match(
            /\/\.replay-[^/]+\/store\/(.+\/data\.db)$/,
          );
          if (options?.createNew && match) {
            copies.set(match[1], (copies.get(match[1]) ?? 0) + 1);
            closedBeforeCopy.set('store/' + match[1], [...closedRooms]);
          }
          return open(path, options);
        };
        Db.prototype.query = function countIntegrityChecks(sql, ...args) {
          if (sql === 'PRAGMA integrity_check') integrityChecks++;
          return query.call(this, sql, ...args);
        };
        Conn.prototype.query = function countBindingReads(sql, ...args) {
          if (
            sql ===
              "SELECT * FROM facade_pairings WHERE side='facade' AND state='paired'"
          ) {
            bindingReads++;
          }
          return connQuery.call(this, sql, ...args);
        };
        const replayDirectories = function replayDirectories() {
          return [...Deno.readDirSync(store.directory)].filter((entry) =>
            entry.name.startsWith('.replay-')
          ).map((entry) => entry.name);
        };
        const mountedArchives = async function mountedArchives(
          owners: string[],
        ) {
          const [workspace] = replayDirectories();
          assert(workspace);
          const directory = join(store.directory, workspace);
          const [inspect] = [...Deno.readDirSync(directory)].filter((entry) =>
            entry.name.startsWith('.inspect-')
          );
          assert(inspect);
          const mounted = [];
          for (const owner of owners) {
            const path = join(
              directory,
              inspect.name,
              owner.slice('store/'.length),
            );
            try {
              if ((await Deno.stat(path)).isFile) mounted.push(owner);
            } catch (error) {
              if (!(error instanceof Deno.errors.NotFound)) throw error;
            }
          }
          return mounted;
        };
        const recordKnown = async function recordKnown(
          entries: StoredReplayEntry[],
        ) {
          await db.tx(async function recordResults(conn) {
            for (const entry of entries) {
              await recordRestoreResult(conn, entry, {
                disposition: 'known',
                receipt: { id: entry.id },
              });
            }
          });
        };
        const settlePublished = async function settlePublished(
          pending: StoredReplayEntry[],
        ) {
          const placed = new Set((await db.query(
            "SELECT operation_id FROM facade_records WHERE peer='home' AND direction='out'",
          )).map(({ operation_id }) => operation_id));
          const ready = pending.filter(({ id, unit }) =>
            placed.has(RESTORE_OPERATION_PREFIX + (unit ?? id))
          );
          await recordKnown(ready);
          return pending.filter((entry) => !ready.includes(entry));
        };
        try {
          await replay.hello(binding, true);
          assertEquals(errors, []);
          const toSettle = scenario === 'lru'
            ? entries.filter((entry) => entry.resource === firstRoom)
            : entries;
          let pending = await settlePublished(toSettle);
          assert(pending.some((entry) => entry.family === 'room'));
          assert(pending.length < toSettle.length);
          if (scenario === 'prune') {
            const [first, second] = roomOwners;
            const owners = ['store/server/data.db', first, second];
            assertEquals(await mountedArchives(owners), owners);
            await recordKnown(
              pending.filter((entry) => entry.locator.owner === first),
            );
            await replay.changed();
            assertEquals(errors, []);
            assertEquals(await mountedArchives(owners), [owners[0], second]);
            assertEquals(closedRooms, [first]);
            assert(
              (await restoredReplayEntries(db)).some((entry) =>
                entry.locator.owner === second && entry.result === null
              ),
            );
          } else if (scenario === 'lru') {
            const first = rooms.find((entry) =>
              entry.resource === firstRoom
            )!.locator.owner;
            const second = rooms.find((entry) =>
              entry.resource === secondRoom
            )!.locator.owner;
            const third = rooms.find((entry) =>
              entry.resource === thirdRoom
            )!.locator.owner;
            const owners = ['store/server/data.db', first, second, third];
            assertEquals(await mountedArchives(owners), owners.slice(0, 3));
            allowThirdRoom = true;
            // Room one's next unit hits the cache; room two's placed head is skipped.
            await replay.changed();
            assertEquals(errors, []);
            assertEquals(await mountedArchives(owners), [
              owners[0],
              first,
              third,
            ]);
            assertEquals(closedRooms, [second]);
            assertEquals(closedBeforeCopy.get(third), [second]);
            assertEquals(copies.get(first.slice('store/'.length)), 1);
          } else if (scenario === 'unselected') {
            assertEquals(replayDirectories().length, 1);
            await replay.hello(binding, false);
            assertEquals(replayDirectories().length, 1);
            await recordKnown(pending);
            await replay.changed();
            assertEquals(replayDirectories(), []);
          } else if (scenario === 'settle') {
            for (
              let scan = 0;
              pending.length && scan < entries.length;
              scan++
            ) {
              await replay.changed();
              assertEquals(errors, []);
              pending = await settlePublished(pending);
            }
            assertEquals(pending, []);
            await replay.changed();
            assertEquals(copies.get('server/data.db'), 1);
            const roomPaths = new Set(
              rooms.map((entry) => entry.locator.owner),
            );
            assertEquals(roomPaths.size, 2);
            for (const path of roomPaths) {
              assertEquals(copies.get(path.slice('store/'.length)), 1);
            }
            assertEquals(integrityChecks, 2 * copies.size);
            assertEquals(bindingReads, 1);
            assertEquals(replayDirectories(), []);
          } else if (scenario === 'tamper') {
            const owner = rooms[0].locator.owner;
            const inventory = await retainedArchiveFiles(db);
            const file = inventory.find((file) => file.path === owner)!;
            const blob = join(
              restoreArchiveRoot(store.directory),
              file.sha256,
            );
            const affected = (entries: StoredReplayEntry[]) =>
              entries.filter((entry) => entry.locator.owner === owner);
            const original = await Deno.readFile(blob);
            const changed = original.slice();
            changed[0] ^= 1;
            await Deno.chmod(blob, 0o600);
            await Deno.writeFile(blob, changed);
            await Deno.utime(blob, 0, 0);
            errors.length = 0;
            await replay.changed();
            assert(
              errors.some((error) =>
                String(error).includes(
                  'restore archive payload digest mismatch',
                )
              ),
            );
            assertEquals(
              affected(await settlePublished(pending)),
              affected(pending),
              'a changed archive must not publish the room suffix from the cached copy',
            );
            await Deno.writeFile(blob, original);
            await Deno.chmod(blob, 0o400);
            errors.length = 0;
            await replay.changed();
            assertEquals(errors, []);
            assert(
              affected(await settlePublished(pending)).length <
                affected(pending).length,
              'a verified replacement of the original blob can resume the room suffix',
            );
          } else {
            assertEquals(replayDirectories().length, 1);
          }
        } finally {
          Deno.open = open;
          Db.prototype.query = query;
          Db.prototype.close = close;
          Conn.prototype.query = connQuery;
          await replay.close();
        }
        assertEquals(replayDirectories(), []);
      } finally {
        await store.close();
      }
    }, async function seedReplayArchive(tenant, _pairing, source, store) {
      const { name } = source.config.server;
      const node = source.config.facade.nodeid;
      const server = await store.server();
      const { incarnation } = await initializeNode(server, name, node);
      await tenant.tx((tx) => tx.users.insert('alice', 'Alice'));
      await (await store.tenant(name)).tx((conn) =>
        activateTenantAuthority(conn, {
          node,
          incarnation,
          homeIncarnation: 'home-fixture',
          edgeNode: node,
          edgeIncarnation: incarnation,
        })
      );
      await tenant.tx(async (tx) => {
        await tx.accountData.put(
          'alice',
          '',
          'org.communico.cache',
          '{}',
          await tx.counters.nextStream(),
        );
      });
      await upsertDevice(tenant, 'alice', 'REPLAY');
      await updateDeviceName(tenant, 'alice', 'REPLAY', 'Archive device');
      const sender = '@alice:' + name;
      const roomNames = ['First archive room', 'Second archive room'];
      if (scenario === 'lru') roomNames.push('Third archive room');
      for (const name of roomNames) {
        const { roomId } = await createRoom(store, {
          creator: sender,
          preset: 'private_chat',
          name,
        }, tenant.signer());
        const room = await openRoom(store, roomId);
        await sendLocal(room, {
          type: 'm.room.message',
          sender,
          content: { msgtype: 'm.text', body: 'Archived room suffix' },
        }, tenant.signer());
      }
    });
  });
}

Deno.test('restore log: runtime releases its store when restore replay close fails', async function restoreReplayCloseFailure() {
  await withArchiveBindingFixture(async function runtimeCloseFixture(f) {
    await prepareFacadeLogRestore(f.bundle, f.target);
    const tls = await facadeTls();
    const prior = loadedConfig();
    const onApplied = ReplicaReadiness.prototype.onApplied;
    const failure = new Error('restore replay cleanup failed');
    try {
      setConfigForTests({
        ...f.target.config,
        facade: {
          ...f.target.config.facade,
          phase: 'f2',
          linkcert: join(tls.dir, 'facade.crt'),
          linkkey: join(tls.dir, 'facade.key'),
          linkcacerts: [join(tls.dir, 'ca.crt')],
        },
      });
      ReplicaReadiness.prototype.onApplied = function faultReplayCleanup(wake) {
        const unwatch = onApplied.call(this, wake);
        return function failReplayUnwatch() {
          unwatch();
          throw failure;
        };
      };
      const runtime = await openFacadeRuntime();
      try {
        assertEquals(
          await assertRejects(() => runtime.close(), Error, failure.message),
          failure,
        );
        const reopened = await openStore(f.target.config.store, {
          schemas: {
            server: serverSchema,
            tenant: tenantSchema,
            room: roomSchema,
          },
        });
        await reopened.close();
      } finally {
        await runtime.store.close();
      }
    } finally {
      ReplicaReadiness.prototype.onApplied = onApplied;
      setConfigForTests(prior.config);
      await tls.close();
    }
  });
});

for (
  const proof of [
    'media_backing',
    'media_export_confirmations',
    'media_backing and prior-pairing confirmation',
  ] as const
) {
  const name =
    `restore log: backup and restore omit evicted media with ${proof}`;
  Deno.test(name, async function restoreEvictedMedia(t) {
    const id = 'evicted-original';
    const priorPairingOriginal = 'prior-pairing-original';
    const bytes = 'abc';
    await withArchiveBindingFixture(async function restoreArchive(f) {
      const verified = await verifyRestoreBundle(f.bundle, f.target);
      assertEquals(verified.manifest.media, [{
        tenant: f.target.config.server.name,
        id: priorPairingOriginal,
        path: 'media/' + priorPairingOriginal,
      }]);
      await assertRejects(
        () => Deno.lstat(join(f.bundle, 'media', id)),
        Deno.errors.NotFound,
      );
      await t.step('facade restore queues only unbacked media', async () => {
        const { report } = await prepareFacadeLogRestore(f.bundle, f.target);
        assert(Array.isArray(report.pendingWork));
        assertEquals(
          report.pendingWork.filter((entry) => entry.family === 'media').map((
            entry,
          ) => entry.id),
          ['media:upload:' + priorPairingOriginal],
        );
      });
      await t.step('home binds the verified archive', async () => {
        assertEquals(
          (await bindReplacementArchive(
            f.bundle,
            f.homeSettings,
            f.home,
            f.hp,
            f.retired,
            f.replacement,
          )).digest,
          verified.descriptor.sha256,
        );
      });
      const offline = await restoreBackup(f.bundle, {}, {
        ...f.target,
        config: {
          ...f.target.config,
          store: {
            ...f.target.config.store,
            dir: f.target.config.store.dir + '-offline',
          },
          media: {
            ...f.target.config.media,
            root: f.target.config.media.root + '-offline',
          },
        },
      });
      assertEquals(
        await Deno.readTextFile(join(offline.media, priorPairingOriginal)),
        bytes,
      );
      await assertRejects(
        () => Deno.lstat(join(offline.media, id)),
        Deno.errors.NotFound,
      );
    }, async function seedMedia(tenant, pairing, source) {
      const root = source.config.media.root;
      await Deno.mkdir(root);
      await Deno.writeTextFile(join(root, id), bytes);
      await Deno.writeTextFile(join(root, priorPairingOriginal), bytes);
      const digest = sha256(bytes);
      await tenant.tx(async (tx) => {
        await tx.users.insert('alice', 'Alice');
        for (const mediaId of [id, priorPairingOriginal]) {
          await tx.media.insert('alice', mediaId, 'uploaded', {
            size_bytes: bytes.length,
          });
        }
        await tx.media.recordExport(
          priorPairingOriginal,
          source.config.facade.nodeid,
          digest,
        );
        assert(
          await tx.media.confirmExport(
            priorPairingOriginal,
            'prior-pairing',
            digest,
          ),
        );
        if (proof !== 'media_export_confirmations') {
          await tx.media.recordBacking(id, pairing, digest);
        }
        if (proof !== 'media_backing') {
          await tx.media.recordExport(id, source.config.facade.nodeid, digest);
          const confirmationPairing = proof === 'media_export_confirmations'
            ? pairing
            : 'prior-pairing';
          assert(await tx.media.confirmExport(id, confirmationPairing, digest));
        }
      });
      await Deno.remove(join(root, id));
    });
  });
}

Deno.test('restore log: backup refuses an evicted unbacked facade original', async function refuseEvictedOriginal() {
  const id = 'unbacked-original';
  await assertRejects(
    () =>
      withArchiveBindingFixture(
        () => {
          throw new Error('backup must fail before binding the archive');
        },
        async function seedUnbackedOriginal(tenant, _pairing, source) {
          await Deno.mkdir(source.config.media.root);
          await tenant.tx(async (tx) => {
            await tx.users.insert('alice', 'Alice');
            await tx.media.insert('alice', id, 'uploaded', { size_bytes: 3 });
          });
        },
      ),
    Deno.errors.NotFound,
    id,
  );
});

for (const proof of ['media_backing', 'media_export_confirmations'] as const) {
  Deno.test(`restore log: backup refuses missing facade media with only prior-pairing ${proof}`, async function refusePriorPairingMedia() {
    const id = 'prior-pairing-original';
    let published = false;
    try {
      await withArchiveBindingFixture(async function checkUnexpectedBundle(f) {
        published = true;
        assertEquals((await readManifest(f.bundle)).media, []);
        await prepareFacadeLogRestore(f.bundle, f.target);
      }, async function seedPriorPairingMedia(tenant, _pairing, source) {
        await Deno.mkdir(source.config.media.root);
        const digest = sha256('abc');
        await tenant.tx(async (tx) => {
          await tx.users.insert('alice', 'Alice');
          await tx.media.insert('alice', id, 'uploaded', { size_bytes: 3 });
          await tx.media.recordExport(id, source.config.facade.nodeid, digest);
          if (proof === 'media_backing') {
            await tx.media.recordBacking(id, 'prior-pairing', digest);
          } else {
            assert(await tx.media.confirmExport(id, 'prior-pairing', digest));
          }
        });
      });
    } catch (error) {
      if (published || !(error instanceof Deno.errors.NotFound)) throw error;
      assert(error.message.includes(id), error.message);
      return;
    }
    throw new Error('backup published without the replay payload');
  });
}

async function afterManifestParse(bundle: string, run: () => Promise<void>) {
  const readDir = Deno.readDir;
  let observed = false;
  Deno.readDir = async function* replaceFixtureManifest(path) {
    if (path === bundle && !observed) {
      observed = true;
      const manifest = join(bundle, 'manifest.json');
      await Deno.writeTextFile(manifest, '\n', { append: true });
    }
    yield* readDir(path);
  };
  try {
    await run();
    assert(observed, 'inventory must run after the manifest bytes are read');
  } finally {
    Deno.readDir = readDir;
  }
}

Deno.test('restore log: verified manifest bytes name the home binding', async function boundManifestBytes() {
  await withArchiveBindingFixture(async function checkHome(f) {
    const original = await describePayload(f.bundle, 'manifest.json');
    await afterManifestParse(f.bundle, async function bindArchive() {
      await bindReplacementArchive(
        f.bundle,
        f.homeSettings,
        f.home,
        f.hp,
        f.retired,
        f.replacement,
      );
    });
    assertEquals(
      await (await f.home.server()).query(
        'SELECT archive FROM facade_restore_bindings WHERE replacement=?',
        [f.replacement],
      ),
      [{ archive: original.sha256 }],
    );
  });
});

Deno.test('restore log: verified manifest bytes name the successor archive', async function successorManifestBytes() {
  await withArchiveBindingFixture(async function checkSuccessor(f) {
    const original = await describePayload(f.bundle, 'manifest.json');
    await afterManifestParse(f.bundle, async function restoreArchive() {
      const { report } = await prepareFacadeLogRestore(f.bundle, f.target);
      assertEquals(report.facadeLog?.archiveDigest, original.sha256);
    });
    const archive = restoreArchiveRoot(f.target.config.store.dir);
    assertEquals(
      (await describePayload(archive, original.sha256)).sha256,
      original.sha256,
    );
  });
});

Deno.test('restore log: binding commit survives a reported scratch cleanup failure', async function boundScratchCleanup() {
  await withArchiveBindingFixture(async function checkCleanup(f) {
    const original = await describePayload(f.bundle, 'manifest.json');
    const remove = Deno.remove;
    const failure = new Deno.errors.PermissionDenied('fixture scratch cleanup');
    let workspace: string | undefined;
    Deno.remove = async function failProofCleanup(path, options) {
      if (
        typeof path === 'string' && dirname(path) === f.home.directory &&
        basename(path).startsWith('.proof-')
      ) {
        assertEquals(
          await (await f.home.server()).query(
            'SELECT archive FROM facade_restore_bindings WHERE replacement=?',
            [f.replacement],
          ),
          [{ archive: original.sha256 }],
        );
        workspace = path;
        throw failure;
      }
      await remove(path, options);
    };
    try {
      const result = await bindReplacementArchive(
        f.bundle,
        f.homeSettings,
        f.home,
        f.hp,
        f.retired,
        f.replacement,
      );
      assert(workspace);
      assertEquals(result, {
        digest: original.sha256,
        cleanupWarning: { path: workspace, error: failure },
      });
    } finally {
      Deno.remove = remove;
    }
    await Deno.writeTextFile(join(f.bundle, 'manifest.json'), '\n', {
      append: true,
    });
    await assertRejects(
      function bindDifferentArchive() {
        return bindReplacementArchive(
          f.bundle,
          f.homeSettings,
          f.home,
          f.hp,
          f.retired,
          f.replacement,
        );
      },
      Error,
      'replacement already has a bound archive',
    );
  });
});

Deno.test('restore log: hello orders retained commits and exact reservation retry', async function retainedCommitOrder() {
  const root = await Deno.makeTempDir({ prefix: 'retained-selection-' });
  const settings = loadedConfig().config.store;
  const schemas = { server: serverSchema, tenant: tenantSchema };
  const self = 'selection.test', slot = 'edge';
  const home = await openStore({ ...settings, dir: join(root, 'home') }, {
    schemas,
  });
  try {
    const edge = await openStore({ ...settings, dir: join(root, 'edge') }, {
      schemas,
    });
    try {
      const tenant = await openTenant(home, self, { create: true });
      const log = await edge.server();
      const node = await initializeNode(log, self, slot);
      const hp = new Pairings(
        await home.server(),
        tenant.signer(),
        tenant.publicB64,
        'a'.repeat(64),
      );
      const fp = new Pairings(
        log,
        node.signer(),
        node.publicKey,
        'b'.repeat(64),
        node,
      );
      await enrollArchiveFixture(hp, fp, slot);
      const binding = await fp.captureReplicaBinding();
      const selection = new RetainedSelection();
      await selection.select(binding);
      const append = selection.placement(binding);
      const order: string[] = [];
      let appendedThenCleared: Promise<void> | undefined;
      assert(
        await append(async function commitAppend() {
          appendedThenCleared = selection.select(null).then(
            function observeCleared() {
              order.push('ordinary hello');
            },
          );
          await Promise.resolve();
          order.push('append committed');
          return true;
        }),
      );
      await appendedThenCleared;
      assertEquals(order, ['append committed', 'ordinary hello']);
      assertEquals(
        await append(function unexpectedAppend() {
          throw new Error('ordinary hello admitted a retained append');
        }),
        false,
      );

      const cache = new MediaCache(log, join(root, 'media'));
      try {
        const facade = await enrolledTenant(edge, fp, self, slot);
        await facade.tx((tx) => tx.users.insert('alice', 'Alice'));
        const exports = new FacadeMediaExports(
          facade,
          slot,
          { maxBytes: 1024, maxItems: 1 },
          cache,
        );
        const archive = sha256('archive');
        const id = 'reservation';
        const entry = archiveInput(archive, 'store/server/data.db', {
          id: `media:reservation:${id}`,
          family: 'media',
          resource: id,
          key: [id],
          bytes: 'reservation',
        });
        await log.tx((conn) =>
          writeArchivePrefix(conn, {
            id: 'log',
            archiveDigest: archive,
            oldBinding: sha256('retired binding'),
          }, [entry])
        );
        const waiting: ReplayResult = {
          disposition: 'waiting',
          receipt: { mxc: `mxc://${self}/${id}` },
        };
        const readResult = async function readResult() {
          const [row] = await log.query(
            'SELECT result_json FROM facade_restore_entries WHERE id=?',
            [entry.id],
          );
          return row.result_json;
        };
        await selection.select(binding);
        await assertRejects(
          () =>
            selection.confirmMedia(
              binding,
              log,
              entry,
              waiting,
              async function interruptAfterReservation() {
                await exports.acceptReservation(id, 'alice', 1);
                throw new Error('interrupted after reservation');
              },
            ),
          Error,
          'interrupted after reservation',
        );
        const reserved = await facade.tx((tx) => tx.media.byId(id));
        assertEquals(reserved?.state, 'pending');
        assertEquals(await readResult(), null);
        let downgraded: Promise<void> | undefined;
        const seenAtDowngrade: unknown[] = [];
        try {
          await selection.confirmMedia(
            binding,
            log,
            entry,
            waiting,
            async function retryExactReservation() {
              await exports.acceptReservation(id, 'alice', 1);
              downgraded = selection.select(null).then(
                async function observeCommittedResult() {
                  seenAtDowngrade.push(await readResult());
                },
              );
            },
          );
        } finally {
          await downgraded;
        }
        assertEquals(seenAtDowngrade, [canonicalJson(waiting)]);
        assertEquals(await facade.tx((tx) => tx.media.byId(id)), reserved);
        const unavailable = await assertRejects(
          () =>
            selection.confirmMedia(
              binding,
              log,
              entry,
              waiting,
              function unexpectedReservation() {
                throw new Error('ordinary hello admitted a reservation');
              },
            ),
          LinkError,
        );
        assertEquals(unavailable.code, 'LINK_UNAVAILABLE');
      } finally {
        await cache.close();
      }
    } finally {
      await edge.close();
    }
  } finally {
    await home.close();
    await Deno.remove(root, { recursive: true });
  }
});

async function archiveOnlyCustody(
  outcome:
    | 'saved'
    | 'uncertain'
    | 'uncertain-delta'
    | 'refusal-wait'
    | 'retired-refusal'
    | 'pdu'
    | 'missing-body'
    | 'frozen-body'
    | 'proposal-body'
    | 'saved-body'
    | 'unreadable'
    | 'restart-cut'
    | 'late-bind'
    | 'unknown-signing'
    | 'proved-signing'
    | 'unknown-reset'
    | 'unknown-delta'
    | 'proved-delta',
) {
  const root = await Deno.makeTempDir({ prefix: 'restore-saved-egress-' });
  const base = loadedConfig();
  const self = 'custody.test', slot = 'custody_edge';
  const homePin = 'a'.repeat(64), edgePin = 'b'.repeat(64);
  const schemas = {
    room: roomSchema,
    tenant: tenantSchema,
    server: serverSchema,
  };
  const stores: Store[] = [];
  const cacerts = config().federation.cacerts;
  let peer: Awaited<ReturnType<typeof startFakeServer>> | undefined;
  let independent: Awaited<ReturnType<typeof startFakeServer>> | undefined;
  let sender: ReturnType<typeof startSender> | undefined;
  async function openFixture(role: 'home' | 'facade', name: string) {
    const settings: LoadedConfig = {
      ...base,
      configPath: null,
      config: {
        ...base.config,
        server: { ...base.config.server, name: self, role },
        facade: { ...base.config.facade, nodeid: slot, pairfile: '' },
        federation: {
          ...base.config.federation,
          enabled: false,
          cert: '',
          key: '',
        },
        store: { ...base.config.store, dir: join(root, name) },
        media: { ...base.config.media, root: join(root, name + '-media') },
      },
    };
    const store = await openStore(settings.config.store, { schemas });
    stores.push(store);
    await bindRole(store, {
      role,
      server: self,
      node: role === 'home' ? '' : slot,
    });
    return { settings, store, db: await store.server() };
  }
  async function facadePairings(db: Awaited<ReturnType<Store['server']>>) {
    const node = await initializeNode(db, self, slot);
    return new Pairings(db, node.signer(), node.publicKey, edgePin, node);
  }
  try {
    const home = await openFixture('home', 'home');
    const old = await openFixture('facade', 'old');
    const tenant = await openTenant(home.store, self, { create: true });
    const hp = new Pairings(
      home.db,
      tenant.signer(),
      tenant.publicB64,
      homePin,
    );
    const op = await facadePairings(old.db);
    const retired = await enrollArchiveFixture(hp, op, slot);
    const oldTenant = await enrolledTenant(old.store, op, self, slot);
    const signer = oldTenant.signer();
    const signingUser = '@alice:' + self;
    const masterKey = function masterKey(key: string) {
      return {
        user_id: signingUser,
        usage: ['master'],
        keys: { ['ed25519:' + key]: key },
      };
    };
    const oldKeys = { master_key: masterKey(oldTenant.publicB64) };
    const currentKeys = { master_key: masterKey(tenant.publicB64) };
    const oldSigningEdu = { ...oldKeys, user_id: signingUser };
    const signing = outcome === 'unknown-signing' ||
      outcome === 'proved-signing';
    const refusalWait = outcome === 'refusal-wait';
    const retiredRefusal = outcome === 'retired-refusal';
    const uncertainDelta = outcome === 'uncertain-delta' || refusalWait;
    const devices = retiredRefusal || uncertainDelta ||
      outcome === 'unknown-reset' ||
      outcome === 'unknown-delta' ||
      outcome === 'proved-delta';
    const remote = signing || (devices && !retiredRefusal)
      ? (await openFixture('home', 'peer')).db
      : null;
    const limits = config().e2ee;
    const deviceKey = function deviceKey(id: string) {
      return {
        user_id: signingUser,
        device_id: id,
        algorithms: [],
        keys: { ['ed25519:' + id]: wireKey(id) },
        signatures: {},
      };
    };
    const oldDeviceEdu = {
      user_id: signingUser,
      device_id: 'OLD',
      stream_id: 200,
      prev_id: outcome === 'unknown-reset' ? [] : [199],
      keys: deviceKey('OLD'),
    };
    const oldDeviceSnapshot = remoteDeviceSnapshot(
      {
        user_id: signingUser,
        stream_id: 199,
        devices: [{ device_id: 'OLD', keys: deviceKey('OLD') }],
      },
      signingUser,
      limits,
    );
    const recoveredBody = outcome === 'frozen-body' ||
      outcome === 'proposal-body';
    const uncertain = outcome === 'uncertain' || uncertainDelta ||
      recoveredBody ||
      outcome === 'missing-body' || outcome === 'unreadable' ||
      outcome === 'restart-cut';
    let body = signing
      ? encodeEnvelope(self, 1, [], [{
        edu_type: 'm.signing_key_update',
        content: oldSigningEdu,
      }])
      : devices
      ? encodeEnvelope(self, 1, [], [{
        edu_type: 'm.device_list_update',
        content: oldDeviceEdu,
      }])
      : `{ "origin": "${self}", "origin_server_ts": 1, "pdus": [] }`;
    const verdict = { pdus: {} };
    const wire: { path: string; body: string }[] = [];
    const effects = new Set<string>();
    setConfigForTests({
      federation: { cacerts: ['tests/fixtures/tls/ca.crt'] },
    });
    resetCaCertsForTests();
    peer = await startFakeServer({
      ourKeyDoc: () =>
        Promise.resolve({
          server_name: self,
          verify_keys: { [signer.keyId]: { key: oldTenant.publicB64 } },
        }),
      handlers: function acceptArchiveOnlySend(req) {
        if (!req.path.startsWith('/_matrix/federation/v1/send/')) return null;
        assert(req.verified && req.body);
        const bytes = new TextDecoder().decode(req.body);
        wire.push({ path: req.path, body: bytes });
        effects.add(canonicalJson([req.origin, req.path]));
        if (!remote) return Response.json(verdict);
        return (async function applyPeerReliableEdus() {
          for (const raw of JSON.parse(bytes).edus ?? []) {
            const edu = eduEnvelope(raw);
            if (edu.type === 'm.device_list_update') {
              await acceptDeviceDelta(
                remote,
                deviceDelta(edu.content, limits),
                limits,
                peer!.name,
              );
              continue;
            }
            if (edu.type !== 'm.signing_key_update') continue;
            assert(peer);
            await acceptSigningUpdate(
              remote,
              signingUser,
              publicSigning(edu.content, signingUser, config().e2ee),
              config().e2ee,
              peer.name,
            );
          }
          return Response.json(verdict);
        })();
      },
    });
    const destination = peer.name;
    const oldOwner = new EgressOwner(
      old.db,
      op,
      async function sendOldEnvelope(envelope) {
        const response = await dispatchBatch(old.db, signer, envelope);
        if (uncertain) throw new Error('old response lost');
        return response;
      },
      () => Promise.resolve(true),
    );
    let candidate = {
      destination,
      txnId: 'archive-only',
      body,
    };
    const originalBinding = outcome === 'pdu'
      ? await archivedFacadeBinding(old.db, self)
      : undefined;
    const roomKeys = productionKeyResolver({
      async getVerifyKey() {
        return await importPublicKeyFromRaw(
          matrixBase64(oldTenant.publicB64, 32),
        );
      },
    });
    const preparePduCoverage = async function preparePduCoverage() {
      await tenant.tx((tx) => tx.users.insert('alice', 'Alice'));
      const { roomId } = await createRoom(
        old.store,
        { creator: signingUser, preset: 'private_chat' },
        signer,
      );
      const room = await openRoom(old.store, roomId);
      function invite(localpart: string) {
        return sendLocal(room, {
          type: 'm.room.member',
          sender: signingUser,
          state_key: '@' + localpart + ':' + destination,
          content: { membership: 'invite' },
        }, signer);
      }
      const known = await invite('already_delivered');
      await project(old.store, roomId);
      const delivered = Promise.withResolvers<void>();
      const original = startSender({
        store: old.store,
        signer,
        async dispatch(envelope) {
          candidate = envelope;
          body = envelope.body;
          return await oldOwner.dispatchLocal(envelope);
        },
        onDelivered() {
          delivered.resolve();
          return Promise.resolve();
        },
      });
      try {
        original.wake(destination);
        await watchdog(delivered.promise, 'original PDU delivery');
      } finally {
        await original.stop();
      }
      const prefix = await exportReplicaRoom(room, self, 0, false);
      await importReplicaRoom(home.store, prefix, { self, keys: roomKeys });
      assertEquals((await openRoom(home.store, roomId)).id, roomId);
      const [wirePdu] = JSON.parse(body).pdus;
      assertEquals(
        await eventIdFor(wirePdu, prefix.roomVersion),
        known.eventId,
      );
      const pending = await invite('not_yet_dispatched');
      await project(old.store, roomId);
      const suffix = await exportReplicaRoom(room, self, 0, false);
      const events = suffix.events.filter((event) =>
        event.event_id === known.eventId || event.event_id === pending.eventId
      );
      assertEquals(
        events.map(({ event_id }) => event_id).sort(),
        [known.eventId, pending.eventId].sort(),
      );
      return {
        roomId,
        roomVersion: prefix.roomVersion,
        createId: prefix.stays[0].opening.createId,
        events,
        known: known.eventId,
        pending: pending.eventId,
      };
    };
    const pdus = outcome === 'pdu' ? await preparePduCoverage() : undefined;
    if (remote) {
      await remote.execute(
        "INSERT INTO device_tracking VALUES(?,?,'keys',1,NULL)",
        ['@observer:' + destination, signingUser],
      );
    }
    if (retiredRefusal) {
      assert(
        await freezeBatch(home.db, destination, {
          ...candidate,
          rows: [],
          sources: [],
        }),
      );
      const hj = new Journal(home.db, LINK_SUPPORTED);
      const ej = new Journal(old.db, LINK_SUPPORTED);
      const ho = new HomeEgress(
        home.db,
        hp,
        hj,
        [slot],
        'facade',
        function noOldDispatch() {
          throw new Error('the old facade never granted this send');
        },
        () => {},
        () => true,
      );
      await assertRejects(() => ho.dispatch(candidate), LinkError, 'awaits');
      const stream = {
        source: 'home',
        incarnation: retired,
        stream: 'egress:' + destination,
      };
      const limits = { maxItems: 10, maxBytes: 100_000 };
      await ej.receive(
        'home',
        (await hj.page(slot, 'out', stream, 0, limits)).records,
      );
      const blocked = new EgressOwner(old.db, op, function noOldSend() {
        throw new Error('the old facade never granted this send');
      }, () => Promise.resolve(false));
      const { applied } = await ej.heads('home', 'in', stream);
      while (await blocked.apply(ej, stream)) continue;
      const ack = await ej.acknowledgement('home', stream, applied, limits);
      assertEquals(ack.results[0].result, {
        kind: 'never-granted',
        subjects: [signingUser],
      });
      await hj.ack(slot, stream, ack.received, ack.applied, ack.results);
    } else if (remote && devices) {
      await acceptDeviceDelta(
        remote,
        deviceDelta({ ...oldDeviceEdu, stream_id: 198, prev_id: [] }, limits),
        limits,
        destination,
      );
      const initialCut = await recoveryCut(remote, signingUser);
      assert(initialCut);
      assert(
        await installDeviceSnapshot(
          remote,
          initialCut,
          oldDeviceSnapshot,
          limits,
        ),
      );
      if (uncertainDelta) {
        const source = 'old-device-delta';
        await old.db.tx(function queueUncertainDelta(tx) {
          return enqueueEdu(
            tx,
            source,
            destination,
            'm.device_list_update',
            oldDeviceEdu,
          );
        });
        assert(
          await freezeBatch(old.db, destination, {
            ...candidate,
            rows: [],
            sources: [source],
          }),
        );
        await assertRejects(
          () => oldOwner.dispatchLocal(candidate),
          Error,
          'old response lost',
        );
      } else await oldOwner.dispatchLocal(candidate);
      if (outcome === 'proved-delta') {
        // The archived facade received the peer response, but the surviving
        // home sender still owns the exact frozen source and pending delivery.
        await home.db.tx(function queueHomeDeviceDelta(tx) {
          return enqueueEdu(
            tx,
            'old-device-delta',
            destination,
            'm.device_list_update',
            oldDeviceEdu,
          );
        });
        assert(
          await freezeBatch(home.db, destination, {
            ...candidate,
            rows: [],
            sources: ['old-device-delta'],
          }),
        );
      }
    } else if (remote) {
      // A legacy signing-reset and signing-change can carry exactly the same
      // state. Successful batch completion removes the source mapping.
      await old.db.tx(async function queueLegacySigning(tx) {
        await tx.execute(
          'INSERT INTO device_subscriptions VALUES(?,?,1,1,0,NULL)',
          [
            signingUser,
            destination,
          ],
        );
        await fanoutSigningChange(tx, signingUser, 1, oldKeys);
      });
      const [queued] = await pendingEdus(old.db, destination, 1);
      assertEquals(queued.content, oldSigningEdu);
      const batch = { ...candidate, rows: [], sources: [queued.source] };
      assert(await freezeBatch(old.db, destination, batch));
      await oldOwner.dispatchLocal(candidate);
      if (outcome === 'unknown-signing') {
        await old.db.tx(function completeLegacySigning(tx) {
          return completeBatch(tx, destination, batch);
        });
        const observer = '@observer:' + destination;
        await old.db.tx(async function reopenLegacySigningSubscription(tx) {
          await reconcileDeviceSubscriptions(tx, [signingUser], [self]);
          await tx.execute(
            "INSERT INTO device_changes VALUES(1,'legacy-signing',1,?,'device',1,0,?)",
            [signingUser, '{"wirePending":true}'],
          );
          await tx.execute(
            "INSERT INTO counters VALUES('devices',1) ON CONFLICT(name) DO UPDATE SET value=MAX(value,1)",
          );
          await tx.execute(
            "INSERT INTO device_tracking VALUES(?,?,'keys',1,NULL)",
            [observer, signingUser],
          );
          await reconcileDeviceSubscriptions(tx, [signingUser], [self]);
        });
        const [reset] = await pendingEdus(old.db, destination, 1);
        assert(queued.source.startsWith('signing-change:'));
        assert(reset.source.startsWith('signing-reset:'));
        assertEquals(reset.content, queued.content);
        const ambiguous = {
          ...batch,
          txnId: 'archive-signing-reset',
          sources: [reset.source],
        };
        assert(await freezeBatch(old.db, destination, ambiguous));
        await oldOwner.dispatchLocal({ ...ambiguous, destination });
        await old.db.tx(function completeLegacyReset(tx) {
          return completeBatch(tx, destination, ambiguous);
        });
        assertEquals(await frozenBatch(old.db, destination, true), null);
        assertEquals(await pendingEdus(old.db, destination, 10), []);
      } else {
        // The destination persisted its verdict, but the sender has not
        // consumed the exact batch's source mapping yet.
        assertEquals(await frozenBatch(old.db, destination, true), {
          txnId: batch.txnId,
          body,
          rows: [],
          sources: batch.sources,
        });
      }
      await home.db.tx(function initialHomeSigning(tx) {
        return fanoutSigningChange(tx, signingUser, 1, oldKeys);
      });
    } else if (pdus) {
      // The old native sender has already delivered the first PDU.
      assertEquals(wire.length, 1);
    } else if (uncertain) {
      await assertRejects(
        () => oldOwner.dispatchLocal(candidate),
        Error,
        'old response lost',
      );
    } else await oldOwner.dispatchLocal(candidate);
    const [saved] = await old.db.query(
      'SELECT body,mode,pairing,fence,result_json FROM facade_egress WHERE destination=? AND txn_id=?',
      [destination, candidate.txnId],
    );
    if (retiredRefusal) assertEquals(saved, undefined);
    else {assertEquals(
        saved.result_json,
        uncertain ? null : canonicalJson(verdict),
      );}
    assertEquals(
      wire,
      [
        {
          path: '/_matrix/federation/v1/send/' + candidate.txnId,
          body,
        },
        ...(outcome === 'unknown-signing'
          ? [{
            path: '/_matrix/federation/v1/send/archive-signing-reset',
            body,
          }]
          : []),
      ].slice(retiredRefusal ? 1 : 0),
    );
    const oldWire = wire.slice();
    if (outcome !== 'proved-delta' && !retiredRefusal) {
      assertEquals(await frozenBatch(home.db, destination, true), null);
    }
    if (!retiredRefusal) {
      assertEquals(
        await home.db.query('SELECT * FROM facade_egress_routes'),
        [],
      );
    }
    if (
      outcome === 'missing-body' || recoveredBody || outcome === 'saved-body'
    ) {
      // Model a surviving archived fence whose original bytes are absent there.
      assertEquals(
        await old.db.execute(
          "UPDATE facade_egress SET body='' WHERE destination=? AND txn_id=? AND fence=?",
          [destination, candidate.txnId, saved.fence],
        ),
        1,
      );
    }
    if (outcome === 'frozen-body' || outcome === 'saved-body') {
      assert(
        await freezeBatch(home.db, destination, {
          ...candidate,
          rows: [],
          sources: [],
        }),
      );
    }
    if (outcome === 'proposal-body') {
      const owner = new HomeEgress(
        home.db,
        hp,
        new Journal(home.db, LINK_SUPPORTED),
        [slot],
        'facade',
        function unexpectedRetiredDispatch() {
          throw new Error('the proposal must not dispatch yet');
        },
        () => {},
      );
      await assertRejects(() => owner.dispatch(candidate), LinkError, 'awaits');
    }
    const backup = join(root, 'backup');
    await createBackup(old.store, backup, old.settings);
    await old.store.close();
    await Deno.rename(old.settings.config.store.dir, join(root, 'offline'));
    await hp.revoke(retired);
    const fresh = await openFixture('facade', 'fresh');
    const fp = await facadePairings(fresh.db);
    const replacement = await enrollArchiveFixture(
      hp,
      fp,
      slot,
    );
    if (outcome === 'late-bind') {
      await exportOwnerControl(home.store, tenant, hp, replacement);
      await assertRejects(
        function bindAfterOwnerControl() {
          return bindReplacementArchive(
            backup,
            home.settings,
            home.store,
            hp,
            retired,
            replacement,
          );
        },
        Error,
        'owner-control already published',
      );
      return;
    }
    await bindReplacementArchive(
      backup,
      home.settings,
      home.store,
      hp,
      retired,
      replacement,
    );
    const readers = [...LINK_SUPPORTED, ...RETAINED_REPLAY_READERS];
    const homeJournal = new Journal(home.db, readers);
    const owner = new HomeEgress(
      home.db,
      hp,
      homeJournal,
      [slot],
      'direct',
      function unexpectedConnection(envelope) {
        if (
          (outcome === 'uncertain' || devices || recoveredBody) &&
          envelope.txnId !== candidate.txnId
        ) {
          return dispatchBatch(home.db, tenant.signer(), envelope);
        }
        throw new Error(
          'home must not dial for the archived facade transaction',
        );
      },
      () => {},
      () => refusalWait,
    );
    if (outcome === 'unreadable') {
      const { sha256 } = await describePayload(backup, 'store/server/data.db');
      const blob = join(restoreArchiveRoot(home.store.directory), sha256);
      await Deno.rename(blob, blob + '.offline');
      try {
        await exportOwnerControl(home.store, tenant, hp, replacement);
        await owner.exportCustodyCut(slot, replacement);
        const controls = {
          source: 'home',
          incarnation: replacement,
          stream: 'owner-control',
        };
        const page = await homeJournal.page(slot, 'out', controls, 0, {
          maxItems: 10,
          maxBytes: 100_000,
        });
        assertEquals(page.records.at(-1)?.payload, {
          kind: 'custody-cut',
          retired,
          destinations: [destination],
        });
      } finally {
        await Deno.rename(blob + '.offline', blob);
      }
      return;
    }
    await exportOwnerControl(home.store, tenant, hp, replacement);
    let cutError: unknown;
    try {
      await owner.exportCustodyCut(slot, replacement);
    } catch (error) {
      if (outcome !== 'missing-body') throw error;
      cutError = error;
    }
    if (outcome === 'restart-cut') {
      const controls = {
        source: 'home',
        incarnation: replacement,
        stream: 'owner-control',
      };
      const limits = { maxItems: 1, maxBytes: 100_000 };
      const first = await homeJournal.page(slot, 'out', controls, 0, limits);
      const receive = async function receiveControl(
        fixture: typeof fresh,
        pairings: Pairings,
        page: typeof first,
        { sequence, hash }: { sequence: number; hash: string },
      ) {
        const node = await initializeNode(fixture.db, self, slot);
        const journal = new Journal(fixture.db, readers);
        const handle = linkHandler({
          server: self,
          node: slot,
          incarnation: node.incarnation,
          pairings: () => Promise.resolve(pairings),
          journal,
          limits,
        });
        const response = await handle(
          new Request(
            'https://edge.test/_communico/link/v1/records',
            {
              method: 'POST',
              body: JSON.stringify({
                ...controls,
                protocol: LINK_VERSION,
                server: self,
                required: LINK_CAPABILITIES,
                supported: readers,
                pairing: replacement,
                records: page.records,
                head: page.head,
                after: { sequence, hash },
                stream: controls,
              }),
            },
          ),
          homePin,
        );
        assertEquals(response.status, 200, await response.text());
        assert(
          await new OwnerControls(
            fixture.db,
            await fixture.store.tenant(self),
            pairings,
            node,
          ).apply(journal, controls),
        );
      };
      assertEquals(first.records.map((record) => record.type), [
        'owner-control',
      ]);
      assertEquals(first.head.sequence, 2);
      await enrolledTenant(fresh.store, fp, self, slot);
      await receive(fresh, fp, first, { sequence: 0, hash: '' });
      await fresh.store.close();
      const reopened = await openFixture('facade', 'fresh');
      const reopenedPairings = await facadePairings(reopened.db);
      assertEquals(await restoredReplayEntries(reopened.db), []);
      const sent: string[] = [];
      const local = new EgressOwner(
        reopened.db,
        reopenedPairings,
        function recordSend(envelope) {
          sent.push(envelope.destination);
          return Promise.resolve({ pdus: {} });
        },
        () => Promise.resolve(true),
      );
      const unrelated = {
        ...candidate,
        txnId: 'new',
        destination: 'other.test',
      };
      await assertRejects(
        function sendBeforeSuffix() {
          return local.dispatchLocal(unrelated);
        },
        LinkError,
        'retired destination custody',
      );
      assertEquals(sent, []);
      const second = await homeJournal.page(slot, 'out', controls, 1, limits);
      await receive(reopened, reopenedPairings, second, first.records[0]);
      await local.dispatchLocal(unrelated);
      await assertRejects(
        function sendToHeldDestination() {
          return local.dispatchLocal({ ...candidate, txnId: 'new' });
        },
        LinkError,
        'retired destination custody',
      );
      assertEquals(sent, ['other.test']);
      return;
    }
    if (pdus) {
      assert(originalBinding);
      await exportAccountAuth(
        home.store,
        tenant,
        hp,
        replacement,
        'alice',
        false,
      );
      const receiver = new RoomReplicas(
        home.store,
        hp,
        self,
        roomKeys,
        () => home.settings.config.store,
      );
      const outgoing = new Journal(fresh.db, readers);
      const stream = {
        source: slot,
        incarnation: (await initializeNode(fresh.db, self, slot)).incarnation,
        stream: 'room:' + pdus.roomId,
      };
      const room = await openRoom(home.store, pdus.roomId);
      assertEquals(
        (await room.tx((tx) => tx.events.getStatus(pdus.known)))?.standing,
        'accepted',
      );
      assertEquals(await room.tx((tx) => tx.events.get(pdus.pending)), null);
      for (const event of pdus.events) {
        const bytes = canonicalJson(event);
        const id = stream.stream + ':' + event.event_id;
        const record = await outgoing.append('home', {
          ...stream,
          ...RETAINED_ROOM_CAPABILITY,
          operationId: RESTORE_OPERATION_PREFIX + id,
          payload: {
            kind: 'retained-room',
            roomId: pdus.roomId,
            roomVersion: pdus.roomVersion,
            createId: pdus.createId,
            restore: {
              id,
              digest: createHash('sha256').update(bytes).digest('hex'),
            },
            retired,
            oldBinding: originalBinding.fingerprint,
            evidence: [],
            bytes: [bytes],
          },
        });
        await homeJournal.receive(slot, [record]);
        assert(await receiver.apply(homeJournal, stream, replacement));
        const result = await homeJournal.result(slot, 'in', stream, record);
        assertEquals(
          (result?.result as { disposition: string }).disposition,
          event.event_id === pdus.known ? 'known' : 'applied',
        );
      }
      const homeSigner = tenant.signer();
      await peer.trustOurKey(homeSigner.keyId, tenant.publicB64);
      await home.db.tx((tx) =>
        enqueueEdu(tx, 'after-pdu-coverage', destination, 'm.test', {})
      );
      const delivered = Promise.withResolvers<void>();
      sender = startSender({
        store: home.store,
        signer: homeSigner,
        ...owner.delivery(home.settings.config.store, home.store, self),
        onDelivered() {
          delivered.resolve();
          return Promise.resolve();
        },
      });
      sender.wake(destination);
      await watchdog(delivered.promise, 'successor after exact PDU coverage');
      const sent = await Promise.all(
        wire.slice(1).flatMap(({ body }) =>
          (JSON.parse(body).pdus as Record<string, unknown>[]).map((pdu) =>
            eventIdFor(pdu, pdus.roomVersion)
          )
        ),
      );
      assertEquals(
        sent,
        [pdus.pending],
        'exact PDU coverage suppresses only the proved destination obligation',
      );
      return;
    }
    if (remote && devices && !uncertainDelta) {
      const observer = '@observer:' + destination;
      const homeKeys = function homeDeviceKeys() {
        return tenant.tx((tx) =>
          tx.e2ee.query('alice', [], observer, signingUser, limits.maxkeys)
        );
      };
      if (outcome === 'unknown-reset') {
        // First revalidation completed under the previous device view. Home
        // changes after the archive cut and is authoritative during replay.
        const oldCut = await recoveryCut(remote, signingUser);
        assert(oldCut);
        assert(
          await installDeviceSnapshot(
            remote,
            oldCut,
            oldDeviceSnapshot,
            limits,
          ),
        );
        await tenant.tx((tx) => tx.users.insert('alice', 'Alice'));
        await upsertDevice(tenant, 'alice', 'CURRENT');
        await tenant.tx(async function publishCurrentDevice(tx) {
          const device = await tx.devices.byId('CURRENT', 'alice');
          assert(device);
          await tx.e2ee.upload(
            {
              localpart: 'alice',
              deviceId: 'CURRENT',
              generation: device.generation,
            },
            validateUpload(
              { device_keys: deviceKey('CURRENT') },
              signingUser,
              'CURRENT',
              limits,
            ),
          );
        });
      }
      const before = await cachedDeviceKeys(remote, signingUser, [], observer);
      assertEquals(Object.keys(before ?? {}), ['OLD']);
      const homeSigner = tenant.signer();
      await peer.trustOurKey(homeSigner.keyId, tenant.publicB64);
      await home.db.tx(function queueDeviceBarrier(tx) {
        return enqueueEdu(
          tx,
          'after-device-coverage',
          destination,
          'm.test',
          {},
        );
      });
      const complete = Promise.withResolvers<void>();
      sender = startSender({
        store: home.store,
        signer: homeSigner,
        ...owner.delivery(home.settings.config.store, home.store, self),
        dispatch: function dispatchAfterRetainedDevice(envelope) {
          return envelope.txnId === candidate.txnId
            ? owner.dispatch(envelope)
            : dispatchBatch(home.db, homeSigner, envelope);
        },
        onDelivered() {
          if (
            wire.slice(1).some(({ body }) =>
              JSON.parse(body).edus.some(
                (edu: { edu_type: string }) => edu.edu_type === 'm.test',
              )
            )
          ) complete.resolve();
          return Promise.resolve();
        },
      });
      const coverage = await home.db.query(
        'SELECT identity,coverage FROM facade_restore_edu_coverage WHERE replacement=? AND destination=?',
        [replacement, destination],
      );
      assertEquals(coverage, [{
        identity: '200',
        coverage: outcome === 'proved-delta' ? 'proved' : 'unknown',
      }], 'surviving exact home batch must prove device EDU coverage');
      sender.wake(destination);
      await watchdog(
        complete.promise,
        'ordinary delivery after retained device coverage',
      );
      assertEquals(wire.slice(1).flatMap(({ body }) => JSON.parse(body).edus), [
        ...(outcome === 'proved-delta'
          ? []
          : [{ edu_type: 'm.device_list_update', content: oldDeviceEdu }]),
        { edu_type: 'm.test', content: {} },
      ]);
      assert(wire.slice(1).every(({ path }) => path !== wire[0].path));
      if (outcome === 'unknown-reset') {
        assertEquals(
          await cachedDeviceKeys(remote, signingUser, [], observer),
          null,
        );
        const cut = await recoveryCut(remote, signingUser);
        assert(
          cut,
          'an unproved reset must re-open ordinary peer revalidation',
        );
        const snapshot = await tenant.tx((tx) =>
          tx.e2ee.snapshot('alice', signingUser, limits)
        );
        assert(
          await installDeviceSnapshot(
            remote,
            cut,
            remoteDeviceSnapshot(snapshot, signingUser, limits),
            limits,
          ),
        );
        const refreshed = await cachedDeviceKeys(
          remote,
          signingUser,
          [],
          observer,
        );
        assertEquals(Object.keys(refreshed ?? {}), ['CURRENT']);
        assertEquals(refreshed, await homeKeys());
      } else {
        assertEquals(await recoveryCut(remote, signingUser), null);
        assertEquals(
          await cachedDeviceKeys(remote, signingUser, [], observer),
          before,
        );
      }
      return;
    }
    if (remote && signing) {
      // The ordinary owner must read home authority at send time, even if
      // the earlier coverage comparison saw the same keys as the archive.
      await home.db.tx(async function rotateHomeSigning(tx) {
        if (outcome === 'unknown-signing') {
          // An immutable signing publication queued behind the restore marker
          // must still go first, without changing either body's meaning.
          await enqueueEdu(
            tx,
            'signing-change:queued-before-rotation',
            destination,
            'm.signing_key_update',
            oldSigningEdu,
          );
        }
        await fanoutSigningChange(tx, signingUser, 2, currentKeys);
      });
      await acceptSigningUpdate(
        remote,
        signingUser,
        publicSigning(currentKeys, signingUser, config().e2ee),
        config().e2ee,
        destination,
      );
      const homeSigner = tenant.signer();
      await peer.trustOurKey(homeSigner.keyId, tenant.publicB64);
      const ownPeerState = async function readPeerSigning() {
        const [row] = await remote.query(
          'SELECT revision,payload FROM remote_signing_keys WHERE user_id=?',
          [signingUser],
        );
        return row;
      };
      const newer = await ownPeerState();
      assertEquals(
        JSON.parse(String(newer.payload)).master_key.keys,
        currentKeys.master_key.keys,
      );
      await home.db.tx(function queueSigningBarrier(tx) {
        return enqueueEdu(tx, 'after-signing', destination, 'm.test', {});
      });
      const complete = Promise.withResolvers<void>();
      sender = startSender({
        store: home.store,
        signer: homeSigner,
        ...owner.delivery(home.settings.config.store, home.store, self),
        async onDelivered() {
          if (
            wire.slice(oldWire.length).some(({ body }) =>
              JSON.parse(body).edus.some(
                (edu: { edu_type: string }) => edu.edu_type === 'm.test',
              )
            ) && (await pendingEdus(home.db, destination, 1)).length === 0
          ) complete.resolve();
        },
      });
      sender.wake(destination);
      await watchdog(
        complete.promise,
        'ordinary delivery after signing reconciliation',
      );
      const signingUpdates = wire.slice(oldWire.length).flatMap((
        { path, body },
      ) =>
        (JSON.parse(body).edus as { edu_type: string; content: unknown }[])
          .filter(({ edu_type }) => edu_type === 'm.signing_key_update')
          .map(({ content }) => ({ path, content }))
      );
      assertEquals(
        signingUpdates.map(({ content }) => content),
        outcome === 'unknown-signing'
          ? [oldSigningEdu, { ...currentKeys, user_id: signingUser }]
          : [],
        'unknown coverage sends current keys once, after immutable work; proved coverage sends nothing',
      );
      assert(
        signingUpdates.every(({ path }) =>
          oldWire.every((old) => path !== old.path)
        ),
      );
      assertEquals((await ownPeerState()).payload, newer.payload);
      assertEquals(
        await home.db.query(
          'SELECT txn_id,ordinal,edu_type,subject,coverage FROM facade_restore_edu_coverage WHERE replacement=? AND destination=? ORDER BY txn_id',
          [replacement, destination],
        ),
        (outcome === 'unknown-signing'
          ? [candidate.txnId, 'archive-signing-reset']
          : [candidate.txnId]).map((txnId) => ({
            txn_id: txnId,
            ordinal: 0,
            edu_type: 'm.signing_key_update',
            subject: signingUser,
            coverage: outcome === 'unknown-signing' ? 'unknown' : 'proved',
          })),
        'the ambiguous change and reset each remain unknown in the coverage report',
      );
      return;
    }
    if (outcome === 'missing-body') {
      assertEquals(
        (await custodyCut(home.db, replacement))?.destinations,
        [destination],
        `a known fence without exact bytes must publish only its destination hold: ${cutError}`,
      );
      assertEquals(cutError, undefined);
      const { recovery } = owner.delivery(
        home.settings.config.store,
        home.store,
        self,
      );
      assert(recovery);
      const selected = Promise.withResolvers<unknown>();
      const delivered = Promise.withResolvers<void>();
      const otherWire: unknown[] = [];
      const homeSigner = tenant.signer();
      independent = await startFakeServer({
        ourKeyDoc: () =>
          Promise.resolve({
            server_name: self,
            verify_keys: { [homeSigner.keyId]: { key: tenant.publicB64 } },
          }),
        handlers: function observeIndependentSend(req) {
          if (!req.path.startsWith('/_matrix/federation/v1/send/')) return null;
          assert(req.verified && req.body);
          otherWire.push(JSON.parse(new TextDecoder().decode(req.body)).edus);
          return Response.json(verdict);
        },
      });
      const independentName = independent.name;
      await home.db.tx(async function queueTwoDestinations(tx) {
        await enqueueEdu(tx, 'held-next', destination, 'm.test', {
          sequence: 2,
        });
        await enqueueEdu(tx, 'free-next', independentName, 'm.test', {
          sequence: 3,
        });
      });
      sender = startSender({
        store: home.store,
        signer: homeSigner,
        recovery: {
          destinations: recovery.destinations,
          async select(peer) {
            const job = await recovery.select(peer);
            if (peer === destination) selected.resolve(job);
            return job;
          },
        },
        onDelivered() {
          delivered.resolve();
          return Promise.resolve();
        },
      });
      assertEquals(
        await watchdog(selected.promise, 'missing-body destination selection'),
        'held',
      );
      await watchdog(delivered.promise, 'independent peer delivery');
      assertEquals(otherWire, [[{
        edu_type: 'm.test',
        content: { sequence: 3 },
      }]]);
      assertEquals(wire, [{
        path: '/_matrix/federation/v1/send/archive-only',
        body,
      }]);
      assertEquals(await frozenBatch(home.db, destination, true), null);
      assertEquals(
        (await custodyCut(home.db, replacement))?.destinations,
        [destination],
      );
      return;
    }
    if (outcome === 'saved-body') {
      const { recovery } = owner.delivery(
        home.settings.config.store,
        home.store,
        self,
      );
      const job = await recovery?.select(destination);
      assert(
        job && job !== 'held',
        'select the saved verdict using the surviving bytes',
      );
      assertEquals(await job.run(), undefined);
      assertEquals(await owner.dispatch(candidate), verdict);
      assertEquals(
        await custodyCut(home.db, replacement).then((cut) => cut?.destinations),
        [],
      );
      assertEquals(wire, oldWire, 'a saved verdict must not send again');
      const stream = {
        source: 'home',
        incarnation: replacement,
        stream: 'egress:' + destination,
      };
      assertEquals(
        (await homeJournal.page(slot, 'out', stream, 0, {
          maxItems: 10,
          maxBytes: 100_000,
        })).records,
        [],
        'a saved verdict must not allocate a replacement fence',
      );
      assertEquals(
        await home.db.query(
          'SELECT pairing,fence,result_json FROM facade_egress WHERE destination=? AND txn_id=?',
          [destination, candidate.txnId],
        ),
        [{
          pairing: retired,
          fence: saved.fence,
          result_json: canonicalJson(verdict),
        }],
      );
      return;
    }
    if (
      outcome === 'uncertain' || uncertainDelta || recoveredBody ||
      retiredRefusal
    ) {
      const freshTenant = await enrolledTenant(fresh.store, fp, self, slot);
      const freshSigner = freshTenant.signer();
      await peer.trustOurKey(freshSigner.keyId, freshTenant.publicB64);
      await peer.trustOurKey(tenant.signer().keyId, tenant.publicB64);
      const journal = new Journal(fresh.db, readers);
      const stream = {
        source: 'home',
        incarnation: replacement,
        stream: 'egress:' + destination,
      };
      const controls = { ...stream, stream: 'owner-control' };
      const limits = { maxItems: 10, maxBytes: 100_000 };
      const controlOwner = new OwnerControls(
        fresh.db,
        await fresh.store.tenant(self),
        fp,
        await initializeNode(fresh.db, self, slot),
      );
      await journal.receive(
        'home',
        (await homeJournal.page(slot, 'out', controls, 0, limits)).records,
      );
      while (await controlOwner.apply(journal, controls)) continue;
      let ready = !refusalWait;
      const freshOwner = new EgressOwner(
        fresh.db,
        fp,
        (envelope) => dispatchBatch(fresh.db, freshSigner, envelope),
        () => Promise.resolve(ready),
      );
      const applyProposals = async function applyProposals() {
        const head = await journal.heads('home', 'in', stream);
        const { records } = await homeJournal.page(
          slot,
          'out',
          stream,
          head.received.sequence,
          limits,
        );
        if (!records.length) return false;
        await journal.receive('home', records);
        while (await freshOwner.apply(journal, stream)) continue;
        const ack = await journal.acknowledgement(
          'home',
          stream,
          head.applied,
          limits,
        );
        await homeJournal.ack(
          slot,
          stream,
          ack.received,
          ack.applied,
          ack.results,
        );
        return true;
      };
      const { recovery } = owner.delivery(
        home.settings.config.store,
        home.store,
        self,
      );
      assert(recovery);
      if (retiredRefusal) {
        const batch = await frozenBatch(home.db, destination, true);
        assert(batch);
        assertEquals((await custodyCut(home.db, replacement))?.destinations, [
          destination,
        ]);
        await assertRejects(
          () => owner.dispatch(candidate),
          LinkError,
          'awaits its destination owner',
        );
        assertEquals(await frozenBatch(home.db, destination, true), batch);
        assertEquals(wire, []);
        assert(await applyProposals());
        assertEquals(await owner.dispatch(candidate), verdict);
        assertEquals(await frozenBatch(home.db, destination, true), batch);
        assertEquals(
          (await custodyCut(home.db, replacement))?.destinations,
          [],
        );
        assertEquals(wire, [{
          path: '/_matrix/federation/v1/send/' + candidate.txnId,
          body,
        }]);
        return;
      }
      if (recoveredBody || refusalWait) {
        const job = await recovery.select(destination);
        assert(
          job && job !== 'held',
          'select exact custody before holding a bodyless archive row',
        );
        assertEquals(job.id, candidate.txnId);
        assertEquals(
          await job.run(),
          false,
          'reissue waits for the fresh grant',
        );
        if (refusalWait) {
          await assertRejects(
            applyProposals,
            LinkError,
            'awaits its public device snapshot',
          );
          assertEquals(wire, oldWire, 'the retained retry waits for readiness');
          ready = true;
          const head = await journal.heads('home', 'in', stream);
          assert(await freshOwner.apply(journal, stream));
          const ack = await journal.acknowledgement(
            'home',
            stream,
            head.applied,
            limits,
          );
          await homeJournal.ack(
            slot,
            stream,
            ack.received,
            ack.applied,
            ack.results,
          );
          assertEquals(wire.slice(0, 2), [oldWire[0], oldWire[0]]);
        }
      }
      const observed = Promise.withResolvers<void>();
      await home.db.tx(function queueSuccessor(tx) {
        return enqueueEdu(tx, 'after-archive-only', destination, 'm.test', {
          sequence: 2,
        });
      });
      sender = startSender({
        store: home.store,
        signer: tenant.signer(),
        recovery: {
          destinations: recovery.destinations,
          async select(destination) {
            const job = await recovery.select(destination);
            if (!job || job === 'held') return job;
            return {
              ...job,
              async run() {
                for (;;) {
                  const result = await job.run();
                  if (result !== false || !await applyProposals()) {
                    return result;
                  }
                }
              },
            };
          },
        },
        async dispatch(envelope) {
          for (;;) {
            try {
              return await owner.dispatch(envelope);
            } catch (error) {
              if (
                !(error instanceof LinkError) ||
                error.code !== 'LINK_UNAVAILABLE' || !await applyProposals()
              ) throw error;
            }
          }
        },
        onDelivered() {
          if (wire.length === 3) observed.resolve();
          return Promise.resolve();
        },
      });
      sender.wake(destination);
      await watchdog(observed.promise, 'archive-only custody and successor');
      assertEquals(
        wire.slice(0, 2),
        [wire[0], wire[0]],
        'the archived uncertain transaction must retry byte-identically before the successor',
      );
      assertEquals(wire.length, 3);
      assertEquals(effects.size, 2);
      if (uncertainDelta) {
        assertEquals(JSON.parse(wire[2].body).edus, [{
          edu_type: 'm.test',
          content: { sequence: 2 },
        }]);
        assertEquals(
          await home.db.query(
            'SELECT txn_id,identity,coverage FROM facade_restore_edu_coverage WHERE replacement=? AND destination=?',
            [replacement, destination],
          ),
          [{ txn_id: candidate.txnId, identity: '200', coverage: 'proved' }],
          'settling the exact uncertain envelope proves its mapped device delta before the successor',
        );
      }
      assertEquals(
        await home.db.query(
          'SELECT body,mode,pairing,fence,result_json FROM facade_egress WHERE destination=? AND txn_id=?',
          [destination, candidate.txnId],
        ),
        [{ ...saved, body, result_json: canonicalJson(verdict) }],
      );
      return;
    }
    assertEquals(
      await home.db.query(
        'SELECT body,mode,pairing,fence,result_json FROM facade_egress WHERE destination=? AND txn_id=?',
        [destination, candidate.txnId],
      ),
      [saved],
      'archive-only saved verdict must settle before replacement readiness',
    );
    const controls = {
      source: 'home',
      incarnation: replacement,
      stream: 'owner-control',
    };
    const cut = (await homeJournal.page(slot, 'out', controls, 0, {
      maxItems: 10,
      maxBytes: 100_000,
    })).records.at(-1);
    assertEquals(cut?.payload, {
      kind: 'custody-cut',
      retired,
      destinations: [],
    });
  } finally {
    await sender?.stop();
    await independent?.close();
    await peer?.close();
    for (const store of stores.reverse()) await store.close();
    setConfigForTests({ federation: { cacerts } });
    resetCaCertsForTests();
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test('restore log: exact custody on replacement settles an archive-only saved verdict before readiness', async function restoreSavedFacadeVerdict() {
  await archiveOnlyCustody('saved');
});

Deno.test('restore log: exact custody retries archive-only uncertain send before successor', async function restoreUncertainFacadeSend() {
  await archiveOnlyCustody('uncertain');
});

Deno.test('restore log: exact PDU coverage with a home-known event', async function restorePduCoverage() {
  const previous = setRoomHooks(serverRoomHooks);
  try {
    await archiveOnlyCustody('pdu');
  } finally {
    setRoomHooks(previous);
  }
});

Deno.test('restore log: frozen PDU coverage requires the original wire reference and origin', async function frozenPduIdentity() {
  const origin = 'coverage.test';
  const pdu = {
    type: 'm.room.message',
    sender: '@alice:' + origin,
    content: { body: 'retained' },
  };
  const event = await eventIdFor(pdu, '11');
  const body = encodeEnvelope(origin, 1, [pdu], []);
  assert(await coversPdu(body, origin, event, '11'));
  assert(!await coversPdu(body, 'other.test', event, '11'));
  assert(!await coversPdu(body, origin, '$unrelated', '11'));
  assert(!await coversPdu('', origin, event, '11'));
});

Deno.test('restore log: exact custody holds only the destination missing its body', async function restoreMissingCustodyBody() {
  await archiveOnlyCustody('missing-body');
});

Deno.test('restore log: exact custody uses the surviving frozen body', async function recoverFrozenCustodyBody() {
  await archiveOnlyCustody('frozen-body');
});

Deno.test('restore log: exact custody uses the surviving proposal body', async function recoverProposalCustodyBody() {
  await archiveOnlyCustody('proposal-body');
});

Deno.test('restore log: exact custody settles a saved verdict with surviving bytes', async function settleSavedVerdictWithoutResend() {
  await archiveOnlyCustody('saved-body');
});

Deno.test('restore log: exact custody waits for readiness without refusing its archive-only ID', async function waitWithoutRefusingRetainedId() {
  await archiveOnlyCustody('refusal-wait');
});

Deno.test('restore log: exact custody preserves the frozen batch after a retired refusal', async function resumeFrozenBatchAfterRefusal() {
  await archiveOnlyCustody('retired-refusal');
});

Deno.test('restore log: first custody control does not reopen the bound archive', async function publishCutWithoutArchive() {
  await archiveOnlyCustody('unreadable');
});

Deno.test('restore log: first custody control seals the pairing against later archive binding', async function rejectBindingAfterOwnerControl() {
  await archiveOnlyCustody('late-bind');
});

Deno.test('restore log: first custody control holds new sends across a facade restart before the suffix', async function waitForCustodyAfterRestart() {
  await archiveOnlyCustody('restart-cut');
});

Deno.test('restore log: missing custody bytes have no digest to match', function missingCustodyDigest() {
  const identity = { destination: 'peer.test', txnId: 'old', mode: 'direct' };
  assertEquals(custodyFact({ ...identity, body: null }), {
    ...identity,
    digest: null,
  });
  assert(typeof custodyFact({ ...identity, body: '{}' }).digest === 'string');
});

Deno.test('restore log: unknown signing coverage publishes current keys once', async function restoreUnknownSigningCoverage() {
  await archiveOnlyCustody('unknown-signing');
});

Deno.test('restore log: exact signing source mapping suppresses publication', async function restoreProvedSigningCoverage() {
  await archiveOnlyCustody('proved-signing');
});

Deno.test('restore log: unknown device reset revalidates current keys', async function restoreUnknownDeviceReset() {
  await archiveOnlyCustody('unknown-reset');
});

Deno.test('restore log: unknown device delta resends without another peer effect', async function restoreUnknownDeviceDelta() {
  await archiveOnlyCustody('unknown-delta');
});

Deno.test('restore log: exact home batch suppresses a proved device delta', async function restoreProvedDeviceDelta() {
  await archiveOnlyCustody('proved-delta');
});

Deno.test('restore log: egress coverage after exact uncertain EDU settlement', async function restoreSettledUncertainEdu() {
  await archiveOnlyCustody('uncertain-delta');
});

Deno.test('restore log: reliable EDU identity is scoped to the original origin', function reliableEduIdentityIsScoped() {
  const user = '@alice:home.test';
  const origin = 'home.test';
  const device = {
    edu_type: 'm.device_list_update',
    content: { user_id: user, stream_id: 42, prev_id: [] },
  };
  assertEquals(reliableIdentity(device, origin)?.identity, '42');
  assertEquals(reliableIdentity(device, 'other.test'), null);
  assertEquals(
    reliableIdentity({
      edu_type: 'm.direct_to_device',
      content: { sender: user, message_id: 'original-message' },
    }, origin)?.identity,
    'original-message',
  );
  assertEquals(
    reliableIdentity({
      edu_type: 'm.signing_key_update',
      content: { user_id: user },
    }, origin)?.identity,
    '',
  );
  assertEquals(
    reliableIdentity(
      { edu_type: 'm.typing', content: { user_id: user } },
      origin,
    ),
    null,
  );
});

Deno.test('restore log: only a successful exact local PDU receipt covers the outbox', async function coverExactLocalPdu() {
  const root = await Deno.makeTempDir({ prefix: 'restore-local-coverage-' });
  try {
    const store = await openStore({
      dir: root,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 8,
      idleseconds: 300,
    }, { schemas: { server: serverSchema } });
    try {
      const db = await store.server();
      const journal = new Journal(db, [
        ...LINK_SUPPORTED,
        ...RETAINED_REPLAY_READERS,
      ]);
      const origin = 'home.test', room = '!room:home.test';
      const peer = 'edge', incarnation = 'replacement';
      const pdu = {
        room_id: room,
        sender: '@alice:home.test',
        type: 'm.room.message',
        content: { body: 'local' },
      };
      const event = await eventIdFor(pdu, '11');
      const exact = encodeEnvelope(origin, 1, [pdu], []);
      const roomRecord = await journal.append('home', {
        ...RETAINED_ROOM_CAPABILITY,
        source: peer,
        incarnation,
        stream: 'room:' + room,
        operationId: `${RESTORE_OPERATION_PREFIX}room:${room}:${event}`,
        payload: {
          restore: { local: {} },
          bytes: [JSON.stringify({ ...pdu, event_id: event })],
        },
      });
      const verdicts = [
        { destination: 'delivered.test', body: exact, pdus: { [event]: {} } },
        {
          destination: 'failed.test',
          body: exact,
          pdus: { [event]: { error: 'refused' } },
        },
        {
          destination: 'different.test',
          body: encodeEnvelope(origin, 1, [], []),
          pdus: { [event]: {} },
        },
        { destination: 'late.test', body: exact, pdus: { [event]: {} } },
      ];
      await journal.receive(peer, [roomRecord]);
      for (const [index, { destination, body, pdus }] of verdicts.entries()) {
        const record = await journal.append('home', {
          type: 'egress',
          version: 1,
          source: peer,
          incarnation,
          stream: 'retained-egress:' + destination,
          operationId: 'coverage:' + destination,
          payload: { custody: { body } },
        });
        await journal.receive(peer, [record]);
        const result = {
          disposition: 'applied',
          receipt: { status: 200, pdus },
        };
        if (index === 3) {
          await db.tx(async function projectBeforeReceipt(conn) {
            const uncovered = await uncoveredPduDestinations(
              conn,
              room,
              event,
              ['late.test', 'never.test'],
              { origin, peer, incarnation, roomVersion: '11' },
            );
            assertEquals(uncovered, ['late.test', 'never.test']);
            await enqueueRoomDelivery(conn, room, 1, event, uncovered, 1);
          });
          await journal.applyServerRecord(
            db,
            peer,
            record,
            async function settleLateReceipt(conn) {
              await settleLocalPduDelivery(conn, peer, incarnation, {
                destination,
                txnId: 'local',
                body,
              }, pdus);
              return { result };
            },
          );
        } else {await journal.applyServerRecord(
            db,
            peer,
            record,
            function saveReceipt() {
              return Promise.resolve({ result });
            },
          );}
      }
      assertEquals(
        await db.tx(function projectAfterReceipts(conn) {
          return uncoveredPduDestinations(conn, room, event, [
            'delivered.test',
            'failed.test',
            'different.test',
          ], { origin, peer, incarnation, roomVersion: '11' });
        }),
        ['failed.test', 'different.test'],
      );
      assertEquals(
        (await db.query('SELECT state FROM outbox ORDER BY destination')).map((
          { state },
        ) => state),
        ['sent', 'pending'],
      );
    } finally {
      await store.close();
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('restore log: custody settlement removes only the exact archive fact', async function settleExactArchiveCustody() {
  const root = await Deno.makeTempDir({ prefix: 'restore-custody-cut-' });
  try {
    const store = await openStore({
      dir: root,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 8,
      idleseconds: 300,
    }, { schemas: { server: serverSchema } });
    try {
      const db = await store.server();
      const envelope = {
        destination: 'peer.test',
        txnId: 'original',
        body: '{ }',
        mode: 'facade',
      };
      await db.tx(function publishCut(conn) {
        return publishCustodyCut(conn, 'edge', 'replacement', 'retired', [], [
          envelope,
        ]);
      });
      await db.tx(async function settleOnlyExact(conn) {
        assertEquals(
          await publishCustodySettlement(
            conn,
            'edge',
            'replacement',
            'retired',
            { ...envelope, body: '{}' },
          ),
          { settled: false },
        );
        assertEquals((await custodyCut(conn, 'replacement'))?.destinations, [
          'peer.test',
        ]);
        const settlement = await publishCustodySettlement(
          conn,
          'edge',
          'replacement',
          'retired',
          envelope,
        );
        assertEquals(settlement.settled, true);
        assertEquals(settlement.record?.stream, 'owner-control');
        assertEquals(settlement.record?.incarnation, 'replacement');
        assertEquals(settlement.record?.payload, {
          kind: 'custody-settled',
          retired: 'retired',
          destination: 'peer.test',
        });
        assertEquals((await custodyCut(conn, 'replacement'))?.destinations, []);
      });
    } finally {
      await store.close();
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('restore log: exact custody on replacement when a facade fence postdates the backup', async function recoverFacadeFence() {
  const root = await Deno.makeTempDir({ prefix: 'restore-egress-' });
  const base = loadedConfig();
  const self = 'custody.test', slot = 'custody_edge';
  const homePin = 'a'.repeat(64), edgePin = 'b'.repeat(64);
  const schemas = {
    room: roomSchema,
    tenant: tenantSchema,
    server: serverSchema,
  };
  function settings(role: 'home' | 'facade', name: string): LoadedConfig {
    return {
      ...base,
      configPath: null,
      config: {
        ...base.config,
        server: { ...base.config.server, name: self, role },
        facade: {
          ...base.config.facade,
          nodeid: slot,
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
        store: { ...base.config.store, dir: join(root, name) },
        media: { ...base.config.media, root: join(root, name + '-media') },
      },
    };
  }
  const homeSettings = settings('home', 'home');
  const oldSettings = settings('facade', 'old');
  const freshSettings = settings('facade', 'fresh');
  const backup = join(root, 'backup');
  const stores: Store[] = [];
  async function openFixture(settings: LoadedConfig) {
    const store = await openStore(settings.config.store, { schemas });
    stores.push(store);
    return store;
  }
  async function facadePairings(store: Store) {
    const db = await store.server();
    const node = await initializeNode(db, self, slot);
    return new Pairings(db, node.signer(), node.publicKey, edgePin, node);
  }
  const cacerts = config().federation.cacerts;
  let peer: Awaited<ReturnType<typeof startFakeServer>> | undefined;
  let unaffected: Awaited<ReturnType<typeof startFakeServer>> | undefined;
  let sender: ReturnType<typeof startSender> | undefined;
  let localSender: ReturnType<typeof startSender> | undefined;
  const retryEntered = Promise.withResolvers<void>();
  const releaseRetry = Promise.withResolvers<void>();
  try {
    const home = await openFixture(homeSettings);
    const old = await openFixture(oldSettings);
    await bindRole(home, { role: 'home', server: self, node: '' });
    await bindRole(old, { role: 'facade', server: self, node: slot });
    const tenant = await openTenant(home, self, { create: true });
    const homeDB = await home.server(), oldDB = await old.server();
    const hp = new Pairings(homeDB, tenant.signer(), tenant.publicB64, homePin);
    const op = await facadePairings(old);
    const retired = await enrollArchiveFixture(hp, op, slot);
    const oldTenant = await enrolledTenant(old, op, self, slot);
    const signer = oldTenant.signer();
    const homeSigner = tenant.signer();
    const wire: { origin: string; path: string; body: string }[] = [];
    const effects = new Map<string, { pdus: Record<string, unknown> }>();
    setConfigForTests({
      federation: { cacerts: ['tests/fixtures/tls/ca.crt'] },
    });
    resetCaCertsForTests();
    peer = await startFakeServer({
      ourKeyDoc: () =>
        Promise.resolve({
          server_name: self,
          verify_keys: { [signer.keyId]: { key: oldTenant.publicB64 } },
        }),
      handlers: function acceptCustodyProbe(req) {
        if (!req.path.startsWith('/_matrix/federation/v1/send/')) return null;
        assert(req.verified && req.origin && req.body);
        wire.push({
          origin: req.origin,
          path: req.path,
          body: new TextDecoder().decode(req.body),
        });
        const id = canonicalJson([req.origin, req.path]);
        if (!effects.has(id)) effects.set(id, { pdus: {} });
        if (wire.length === 2 && req.path.endsWith('/send/oldest')) {
          retryEntered.resolve();
          return releaseRetry.promise.then(() =>
            Response.json(effects.get(id))
          );
        }
        return Response.json(effects.get(id));
      },
    });
    const destination = peer.name;
    const delta = {
      user_id: '@alice:' + self,
      device_id: 'RETIRED',
      stream_id: 200,
      prev_id: [199],
      deleted: true,
    };
    const source = 'home-only-device-delta';
    await homeDB.tx(function queueRetiredDelta(tx) {
      return enqueueEdu(tx, source, destination, 'm.device_list_update', delta);
    });
    const body = encodeEnvelope(self, 1, [], [
      { edu_type: 'm.device_list_update', content: delta },
    ]);
    const batch = { txnId: 'oldest', body, rows: [], sources: [source] };
    const candidate = { destination, txnId: batch.txnId, body };
    assert(await freezeBatch(homeDB, destination, batch));
    const readers = [...LINK_SUPPORTED, ...RETAINED_REPLAY_READERS];
    const homeJournal = new Journal(homeDB, readers);
    const homeOwner = new HomeEgress(
      homeDB,
      hp,
      homeJournal,
      [slot],
      'facade',
      function rejectDirectDial() {
        throw new Error('the old mode is facade dispatch');
      },
      () => {},
    );
    await assertRejects(
      () => homeOwner.dispatch(candidate),
      LinkError,
      'awaits',
    );
    const stream = {
      source: 'home',
      incarnation: retired,
      stream: 'egress:' + destination,
    };
    const [proposal] = (await homeJournal.page(slot, 'out', stream, 0, {
      maxItems: 1,
      maxBytes: 100_000,
    })).records;
    const oldJournal = new Journal(oldDB, LINK_SUPPORTED);
    await oldJournal.receive('home', [proposal]);
    await createBackup(old, backup, oldSettings);
    const owner = new EgressOwner(
      oldDB,
      op,
      async function loseVerdict(envelope) {
        await dispatchBatch(oldDB, signer, envelope);
        throw new Error('definitive verdict lost before owner commit');
      },
      () => Promise.resolve(true),
    );
    await assertRejects(
      () => owner.apply(oldJournal, stream),
      Error,
      'definitive verdict lost',
    );
    assertEquals(wire, [{
      origin: self,
      path: '/_matrix/federation/v1/send/oldest',
      body,
    }]);
    const [grant] = await oldDB.query(
      'SELECT pairing,mode,body,fence,result_json FROM facade_egress WHERE destination=? AND txn_id=?',
      [destination, batch.txnId],
    );
    assertEquals(grant, {
      pairing: retired,
      mode: 'facade',
      body,
      fence: grant.fence,
      result_json: null,
    });
    assert(typeof grant.fence === 'string' && grant.fence.length > 0);
    await old.close();
    await Deno.rename(oldSettings.config.store.dir, join(root, 'offline'));
    await hp.revoke(retired);
    await prepareFacadeLogRestore(backup, freshSettings);
    const fresh = await openFixture(freshSettings);
    const fp = await facadePairings(fresh);
    const replacement = await enrollArchiveFixture(hp, fp, slot);
    await bindReplacementArchive(
      backup,
      homeSettings,
      home,
      hp,
      retired,
      replacement,
    );
    const freshDB = await fresh.server();
    const freshTenant = await enrolledTenant(fresh, fp, self, slot);
    const freshSigner = freshTenant.signer();
    await peer.trustOurKey(freshSigner.keyId, freshTenant.publicB64);
    assertEquals(
      (await restoredReplayEntries(freshDB)).filter((entry) =>
        entry.family === 'egress'
      ),
      [],
    );
    assertEquals(await frozenBatch(homeDB, destination, true), batch);
    assertEquals(
      await homeJournal.result(slot, 'out', proposal, proposal),
      null,
    );
    const settled = Promise.withResolvers<void>();
    let deliveries = 0;
    let homeDials = 0;
    const freshJournal = new Journal(freshDB, readers);
    const freshStream = { ...stream, incarnation: replacement };
    const control = { ...freshStream, stream: 'owner-control' };
    const ordinary = await exportOwnerControl(home, tenant, hp, replacement);
    await homeOwner.exportCustodyCut(slot, replacement);
    const controls = new OwnerControls(
      freshDB,
      await fresh.tenant(self),
      fp,
      await initializeNode(freshDB, self, slot),
    );
    const controlLimits = { maxItems: 10, maxBytes: 100_000 };
    assertEquals(
      (await homeJournal.page(slot, 'out', control, 0, controlLimits, false))
        .records.map(canonicalJson),
      [canonicalJson(ordinary)],
    );
    const applyControls = async function applyControls() {
      const head = await freshJournal.heads('home', 'in', control);
      const page = await homeJournal.page(
        slot,
        'out',
        control,
        head.received.sequence,
        controlLimits,
      );
      if (page.records.length) await freshJournal.receive('home', page.records);
      while (await controls.apply(freshJournal, control)) continue;
    };
    const freshOwner = new EgressOwner(
      freshDB,
      fp,
      (envelope) => dispatchBatch(freshDB, freshSigner, envelope),
      () => Promise.resolve(true),
      undefined,
      true,
    );
    const localDelivery = freshOwner.localDelivery();
    const localAttempt = Promise.withResolvers<void>();
    const localSettled = Promise.withResolvers<void>();
    await assertRejects(
      () => freshOwner.dispatchLocal({ ...candidate, txnId: 'without-cut' }),
      LinkError,
      'retired destination custody',
    );
    await applyControls();
    const otherWire: string[] = [];
    unaffected = await startFakeServer({
      ourKeyDoc: () =>
        Promise.resolve({
          server_name: self,
          verify_keys: { [freshSigner.keyId]: { key: freshTenant.publicB64 } },
        }),
      handlers(req) {
        if (!req.path.startsWith('/_matrix/federation/v1/send/')) return null;
        assert(req.verified && req.body);
        otherWire.push(req.path);
        return Response.json({ pdus: {} });
      },
    });
    await freshOwner.dispatchLocal({
      ...candidate,
      destination: unaffected.name,
      txnId: 'independent',
    });
    assertEquals(otherWire, ['/_matrix/federation/v1/send/independent']);
    await freshDB.tx(function queueLocalSuccessor(tx) {
      return enqueueEdu(tx, 'local-successor', destination, 'm.test', {
        sequence: 3,
      });
    });
    localSender = startSender({
      store: fresh,
      signer: freshSigner,
      ...localDelivery,
      async dispatch(envelope) {
        try {
          return await localDelivery.dispatch(envelope);
        } finally {
          localAttempt.resolve();
        }
      },
      onDelivered() {
        localSettled.resolve();
        return Promise.resolve();
      },
    });
    localSender.wake(destination);
    await watchdog(localAttempt.promise, 'replacement local dispatch attempt');
    assertEquals(
      wire.map(({ path }) => path),
      ['/_matrix/federation/v1/send/oldest'],
      "the replacement facade's local sender must not overtake retired custody",
    );
    const applyFreshProposals = async function applyFreshProposals() {
      const head = await freshJournal.heads('home', 'in', freshStream);
      const page = await homeJournal.page(
        slot,
        'out',
        freshStream,
        head.received.sequence,
        {
          maxItems: 1,
          maxBytes: 100_000,
        },
      );
      if (!page.records.length) return false;
      await freshJournal.receive('home', page.records);
      assert(await freshOwner.apply(freshJournal, freshStream));
      const ack = await freshJournal.acknowledgement(
        'home',
        freshStream,
        head.applied,
        {
          maxItems: 1,
          maxBytes: 100_000,
        },
      );
      await homeJournal.ack(
        slot,
        freshStream,
        ack.received,
        ack.applied,
        ack.results,
      );
      return true;
    };
    const resumed = new HomeEgress(
      homeDB,
      hp,
      homeJournal,
      [slot],
      'facade',
      function rejectHomeDial() {
        homeDials++;
        throw new Error('home must not connect to a peer in facade mode');
      },
      () => {},
    );
    sender = startSender({
      store: home,
      signer: homeSigner,
      async dispatch(envelope) {
        try {
          try {
            return await resumed.dispatch(envelope);
          } catch (error) {
            if (
              !(error instanceof LinkError) ||
              error.code !== 'LINK_UNAVAILABLE' || !await applyFreshProposals()
            ) {
              throw error;
            }
            return await resumed.dispatch(envelope);
          }
        } catch (cause) {
          settled.reject(
            new Error(
              'the destination sender must retry the exact retired facade transaction',
              { cause },
            ),
          );
          throw cause;
        }
      },
      onDelivered() {
        if (++deliveries === 2) settled.resolve();
        return Promise.resolve();
      },
    });
    sender.wake(destination);
    await watchdog(
      Promise.race([retryEntered.promise, settled.promise]),
      'replacement dispatch entered',
    );
    assertEquals(wire, [wire[0], wire[0]]);
    const retiredReceipt = {
      sequence: proposal.sequence,
      hash: proposal.hash,
      result: {
        fence: grant.fence,
        response: { pdus: { '$different-late-verdict': {} } },
      },
    };
    // Simulate an old response already in flight at retirement. Even if the
    // link worker durably lands it in that journal, it cannot settle the retry.
    await homeJournal.ack(slot, stream, retiredReceipt, retiredReceipt, [
      retiredReceipt,
    ]);
    await homeDB.tx(function queueSuccessor(tx) {
      return enqueueEdu(tx, 'replacement-successor', destination, 'm.test', {
        sequence: 2,
      });
    });
    sender.wake(destination);
    assertEquals(await frozenBatch(homeDB, destination, true), batch);
    assertEquals(
      await homeDB.query(
        'SELECT pairing FROM facade_egress_routes WHERE destination=?',
        [destination],
      ),
      [{ pairing: retired }],
    );
    releaseRetry.resolve();
    await watchdog(settled.promise, 'retired custody settlement');
    assertEquals(homeDials, 0);
    assertEquals(wire.slice(0, 2), [wire[0], wire[0]]);
    assertEquals(wire.length, 3);
    assertEquals(JSON.parse(wire[2].body).edus, [{
      edu_type: 'm.test',
      content: { sequence: 2 },
    }]);
    assertEquals(effects.size, 2);
    assertEquals(
      await homeDB.query(
        'SELECT txn_id,identity,coverage FROM facade_restore_edu_coverage WHERE replacement=? AND destination=?',
        [replacement, destination],
      ),
      [{ txn_id: batch.txnId, identity: '200', coverage: 'proved' }],
      'settlement preserves the exact EDU mapping from the surviving home batch',
    );
    assertEquals(
      await homeDB.query(
        'SELECT pairing FROM facade_egress_routes WHERE destination=?',
        [destination],
      ),
      [{ pairing: replacement }],
    );
    assertEquals(await frozenBatch(homeDB, destination, true), null);
    assertEquals(
      await homeDB.query(
        'SELECT pairing,mode,fence,body,result_json FROM facade_egress WHERE destination=? AND txn_id=?',
        [destination, batch.txnId],
      ),
      [{
        pairing: retired,
        mode: 'facade',
        fence: 'retired-unrecoverable',
        body,
        result_json: '{"pdus":{}}',
      }],
    );
    const [reissued] = await freshDB.query(
      'SELECT pairing,mode,fence,body,result_json FROM facade_egress WHERE destination=? AND txn_id=?',
      [destination, batch.txnId],
    );
    assertEquals(reissued, {
      pairing: replacement,
      mode: 'facade',
      fence: reissued.fence,
      body,
      result_json: '{"pdus":{}}',
    });
    assert(
      typeof reissued.fence === 'string' && reissued.fence !== grant.fence &&
        reissued.fence !== 'retired-unrecoverable',
    );
    await applyControls();
    localSender.wakePending();
    await watchdog(
      localSettled.promise,
      'replacement local delivery after applied settlement',
    );
    assertEquals(wire.length, 4);
    assertEquals(JSON.parse(wire[3].body).edus, [{
      edu_type: 'm.test',
      content: { sequence: 3 },
    }]);
    assertEquals(effects.size, 3);
  } finally {
    releaseRetry.resolve();
    await sender?.stop();
    await localSender?.stop();
    await unaffected?.close();
    await peer?.close();
    setConfigForTests({ federation: { cacerts } });
    resetCaCertsForTests();
    for (const store of stores.reverse()) await store.close();
    await unlockFixtureArchiveRoots(root, ['fresh']);
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('restore log: surviving home binds one verified archive to its replacement (live receipt for delivery)', function boundDeliveryHistory() {
  return boundArchiveReplay(false);
});

Deno.test('restore log: surviving home binds one verified archive to its replacement (live receipt for cancellation)', function boundCancellationHistory() {
  return boundArchiveReplay(true);
});

async function seedReceiptProbe(
  journal: Journal,
  stream: Pick<LinkRecord, 'source' | 'incarnation' | 'stream'>,
  capability: Pick<LinkRecord, 'type' | 'version'>,
  prefixSize: number,
) {
  // Independent test journals do not have independent tenant receipts. Move
  // their synthetic inputs past the positions used by real replay records.
  const prefix = [];
  for (let i = 0; i < prefixSize; i++) {
    prefix.push(
      await journal.append('home', {
        ...stream,
        ...capability,
        operationId: 'probe-prefix:' + canonicalJson([stream.stream, i]),
        payload: null,
      }),
    );
  }
  if (!prefix.length) return;
  await journal.receive(stream.source, prefix);
  assert(
    await journal.apply(stream.source, stream, function skipProbePrefix() {
      return Promise.resolve(null);
    }, prefix.at(-1)),
  );
}

async function boundArchiveReplay(swappedReceipt: boolean) {
  const root = await Deno.makeTempDir({ prefix: 'restore-log-' });
  const tls = await facadeTls();
  const base = loadedConfig();
  const self = 'retained-archive.test', slot = 'retained_edge';
  const schemas = {
    room: roomSchema,
    tenant: tenantSchema,
    server: serverSchema,
  };
  function settings(role: 'home' | 'facade', name: string): LoadedConfig {
    return {
      ...base,
      configPath: null,
      config: {
        ...base.config,
        server: { ...base.config.server, name: self, role },
        facade: {
          ...base.config.facade,
          nodeid: slot,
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
        store: { ...base.config.store, dir: join(root, name) },
        media: { ...base.config.media, root: join(root, name + '-media') },
      },
    };
  }
  const homeSettings = settings('home', 'home');
  const edgeSettings = settings('facade', 'edge');
  const freshSettings = settings('facade', 'fresh');
  const bundle = join(root, 'backup');
  const otherBundle = join(root, 'other-backup');
  const stores: Store[] = [];
  let transport: Awaited<ReturnType<typeof startLinkTransport>> | undefined;
  let replayWorker: ReturnType<typeof startRestoreReplay> | undefined;
  async function fixtureStore(config: LoadedConfig) {
    const store = await openStore(config.config.store, { schemas });
    stores.push(store);
    return store;
  }
  try {
    const home = await fixtureStore(homeSettings);
    const edge = await fixtureStore(edgeSettings);
    await bindRole(home, { role: 'home', server: self, node: '' });
    await bindRole(edge, { role: 'facade', server: self, node: slot });
    const tenant = await openTenant(home, self, { create: true });
    await tenant.tx(async (tx) => {
      await tx.users.insert('alice', 'Alice');
      await tx.users.insert('bob', 'Bob');
      await tx.users.insert('logout', 'Logout');
      await tx.users.insert('known-logout', 'Known logout');
      await tx.users.insert('domain', 'Domain');
      await tx.users.insert('domain-controls', 'Domain verification');
      await tx.users.insert('key-case', 'Key verification');
    });
    for (const id of ['KEEP', 'DELETE', 'RECREATE']) {
      await upsertDevice(tenant, 'alice', id);
    }
    const hp = new Pairings(
      await home.server(),
      tenant.signer(),
      tenant.publicB64,
      tls.homePin,
    );
    const oldNode = await initializeNode(await edge.server(), self, slot);
    const fp = new Pairings(
      await edge.server(),
      oldNode.signer(),
      oldNode.publicKey,
      'b'.repeat(64),
      oldNode,
    );
    const retired = await enrollArchiveFixture(hp, fp, slot, tls.homePin);
    const oldTenant = await enrolledTenant(edge, fp, self, slot);
    const oldJournal = new Journal(await edge.server(), LINK_SUPPORTED);
    const owners = new OwnerControls(
      await edge.server(),
      await edge.tenant(self),
      fp,
      oldNode,
    );
    const control = await exportOwnerControl(home, tenant, hp, retired);
    await oldJournal.receive('home', [control]);
    await owners.apply(oldJournal, control);
    const logout = 'original-unforwarded-logout';
    const oldGrantToken = 'unforwarded-legacy-grant';
    const logoutHash = await hashToken(logout);
    const grantHash = await hashToken(oldGrantToken);
    await tenant.tx(async function insertHomeSession(tx) {
      await tx.tokens.insert(logoutHash, 'logout', null, null);
    });
    const oldAccounts = new AccountSnapshots(edge, oldTenant, fp, owners);
    const logoutAuth = await exportAccountAuth(
      home,
      tenant,
      hp,
      retired,
      'logout',
      false,
    );
    await oldJournal.receive('home', [logoutAuth]);
    assert(await oldAccounts.apply(oldJournal, logoutAuth));
    await revokeAllTokens(oldTenant, 'logout');
    await oldTenant.tx((tx) =>
      tx.tokens.insert(grantHash, 'logout', null, null)
    );
    assertEquals((await lookupToken(tenant, logout))?.localpart, 'logout');
    const knownSession = 'ordinary-forwarded-logout';
    const knownHash = await hashToken(knownSession);
    await tenant.tx(async function insertKnownSession(tx) {
      await tx.tokens.insert(knownHash, 'known-logout', null, null);
    });
    const knownAuth = await exportAccountAuth(
      home,
      tenant,
      hp,
      retired,
      'known-logout',
      false,
    );
    await oldJournal.receive('home', [knownAuth]);
    assert(await oldAccounts.apply(oldJournal, knownAuth));
    await revokeAllTokens(oldTenant, 'known-logout');
    const ordinaryAuthority = await exportSessionAuthority(
      edge,
      oldTenant,
      fp,
      owners,
      oldNode,
      'known-logout',
    );
    const oldAuthorityJournal = new Journal(
      await home.server(),
      LINK_SUPPORTED,
    );
    const ordinaryBody = {
      kind: 'session-authority',
      server: self,
      pairing: retired,
      grantRevision: (await fp.active()).body.revision,
      ownerRevision: (await owners.ready()).revision,
      localpart: 'known-logout',
      source: oldNode.node,
      incarnation: oldNode.incarnation,
      authority: {
        facts: (await (await edge.tenant(self)).query(
          'SELECT payload FROM authority_facts WHERE node=? AND incarnation=? AND localpart=? ORDER BY seq',
          [oldNode.node, oldNode.incarnation, 'known-logout'],
        )).map(({ payload }) => JSON.parse(String(payload))),
        sessions: [],
      },
    };
    assertEquals(ordinaryAuthority.version, 1);
    assertEquals(
      canonicalJson(ordinaryAuthority.payload),
      canonicalJson({
        body: ordinaryBody,
        signature: await oldNode.signer().sign(canonicalJson(ordinaryBody)),
      }),
      'the ordinary authority reader keeps exactly the ordinary signed bytes',
    );
    await oldAuthorityJournal.receive(slot, [ordinaryAuthority]);
    assert(
      await new AccountSnapshots(home, tenant, hp).applyFromFacade(
        oldAuthorityJournal,
        retired,
        ordinaryAuthority,
      ),
    );
    await assertRejects(
      () => lookupToken(tenant, knownSession),
      MatrixError,
      'session authority revoked',
    );
    const auth = await exportAccountAuth(
      home,
      tenant,
      hp,
      retired,
      'alice',
      false,
    );
    await oldJournal.receive('home', [auth]);
    await oldAccounts.apply(
      oldJournal,
      auth,
    );
    const cohortCases = [
      { deviceId: 'OTK-AB-C', groups: ['ab', 'c'] },
      { deviceId: 'OTK-A-BC', groups: ['a', 'bc'] },
    ];
    const spareDevice = 'HOME-SPARE', spareAlgorithm = 'signed_curve25519';
    const spareUser = '@key-case:' + self;
    await upsertDevice(tenant, 'key-case', spareDevice);
    const homeSpareIdentity = await deviceIdentity(
      tenant,
      'key-case',
      spareDevice,
    );
    const signer = await crypto.subtle.generateKey('Ed25519', true, [
      'sign',
      'verify',
    ]);
    assert('privateKey' in signer);
    const signingKey = 'ed25519:' + spareDevice;
    const spareName = spareAlgorithm + ':archive-spare';
    const spare = { key: wireKey('home-spare'), fallback: true };
    await signJson(spare, spareUser, signingKey, signer.privateKey);
    const sparePublicKey = b64encodeStd(
      await exportPublicKeyRaw(signer.publicKey),
    );
    const homeDeviceKey = {
      user_id: spareUser,
      device_id: spareDevice,
      algorithms: [],
      signatures: {},
      keys: { [signingKey]: sparePublicKey },
    };
    await tenant.tx(function uploadHomeSpare(tx) {
      return tx.e2ee.upload(
        homeSpareIdentity,
        validateUpload(
          {
            device_keys: homeDeviceKey,
            fallback_keys: { [spareName]: spare },
          },
          spareUser,
          spareDevice,
          config().e2ee,
        ),
      );
    });
    const selfSigner = await crypto.subtle.generateKey('Ed25519', true, [
      'sign',
      'verify',
    ]);
    assert('privateKey' in selfSigner);
    const selfKey = b64encodeStd(
      await exportPublicKeyRaw(selfSigner.publicKey),
    );
    const overlaySigner = 'ed25519:' + selfKey;
    const master = {
      user_id: spareUser,
      usage: ['master'],
      keys: { ['ed25519:' + sparePublicKey]: sparePublicKey },
    };
    const selfSigning = {
      user_id: spareUser,
      usage: ['self_signing'],
      keys: { [overlaySigner]: selfKey },
    };
    await signJson(
      selfSigning,
      spareUser,
      'ed25519:' + sparePublicKey,
      signer.privateKey,
    );
    await tenant.tx(function installHomeSigningBasis(tx) {
      return tx.crossSigning.upload(
        'key-case',
        spareUser,
        signingUpload(
          { master_key: master, self_signing_key: selfSigning },
          spareUser,
          config().e2ee,
        ),
        '{}',
        false,
      );
    });
    const keyAccount = await exportAccountAuth(
      home,
      tenant,
      hp,
      retired,
      'key-case',
      false,
    );
    await oldJournal.receive('home', [keyAccount]);
    assert(await oldAccounts.apply(oldJournal, keyAccount));
    const keyExports = new DeviceOperations(home, tenant, hp);
    const oldKeys = new DeviceOperations(edge, oldTenant, fp, oldNode);
    for (const record of await keyExports.bootstrap('key-case', retired)) {
      await oldJournal.receive('home', [record]);
      assert(await oldKeys.apply(oldJournal, record));
    }
    const [oldSpare] =
      (await keyExports.exportChanges('key-case', retired, true))
        .filter(({ type }) => type === 'device-fallback');
    assert(
      oldSpare,
      'the home owner must produce a signed fallback publication',
    );
    // The ordinary v1 fallback reader receives the signed publication; the
    // restore owner then withholds its claim authority without erasing it.
    const fallbackJournal = new Journal(await edge.server(), [
      ...LINK_SUPPORTED,
      { type: 'device-fallback', version: 1 },
    ]);
    await fallbackJournal.receive('home', [oldSpare]);
    assert(await oldKeys.apply(fallbackJournal, oldSpare));
    const oldKeyDB = await edge.tenant(self);
    const signedHomeKey = structuredClone(homeDeviceKey);
    await signJson(
      signedHomeKey,
      spareUser,
      overlaySigner,
      selfSigner.privateKey,
    );
    assertEquals(
      await oldTenant.tx(function uploadFacadeOverlay(tx) {
        return tx.keySignatures.upload('key-case', spareUser, [{
          user: spareUser,
          id: spareDevice,
          json: signedHomeKey,
        }]);
      }),
      { failures: {} },
    );
    const [originalOverlay] = await oldKeyDB.tx(
      function readFacadeOverlay(conn) {
        return captureSignatureOperations(conn, 'key-case');
      },
    );
    assert(
      originalOverlay,
      'the facade natively retained the verified signature',
    );
    const knownOverlayExports: string[] = [];
    if (swappedReceipt) {
      const nativeKeyJournal = new Journal(await home.server(), LINK_SUPPORTED);
      for (const record of await oldKeys.exportSignatures('key-case')) {
        await nativeKeyJournal.receive(slot, [record]);
        assert(await keyExports.apply(nativeKeyJournal, record, retired));
        knownOverlayExports.push(record.operationId);
      }
    }
    // A home rename invalidates the facade's frozen signature-bearing delta.
    // Ordinary import creates the reset; its exact old bytes are replay evidence.
    await updateDeviceName(tenant, 'key-case', spareDevice, 'Home renamed');
    for (
      const record
        of (await keyExports.exportChanges('key-case', retired, false))
          .filter(({ type }) => type === 'device-operation')
    ) {
      await oldJournal.receive('home', [record]);
      await oldKeys.apply(oldJournal, record);
    }
    const [originalReset] = await oldKeyDB.query(
      "SELECT json_extract(payload,'$.wire.streamId') AS stream_id,payload FROM e2ee_changes WHERE localpart=? AND json_extract(payload,'$.kind')='semantic_reset' ORDER BY pos DESC LIMIT 1",
      ['key-case'],
    );
    assert(
      originalReset && typeof originalReset.stream_id === 'number',
      'ordinary reconciliation must freeze a reset',
    );
    const archivedSpare = () =>
      oldKeyDB.query(
        'SELECT confirmed,spare_json FROM fallback_publications WHERE localpart=? AND device_id=?',
        ['key-case', spareDevice],
      );
    const [confirmedSpare] = await archivedSpare();
    assertEquals(confirmedSpare.confirmed, 1);
    assertEquals(JSON.parse(String(confirmedSpare.spare_json)).key, spare);
    assertEquals(
      await oldTenant.tx(function claimConfirmedHomeSpare(tx) {
        return tx.e2ee.claim('key-case', spareDevice, spareAlgorithm);
      }),
      { [spareName]: spare },
    );
    if (swappedReceipt) {
      assertEquals(
        await tenant.tx(function claimAtHomeBeforeReplay(tx) {
          return tx.e2ee.claim('key-case', spareDevice, spareAlgorithm);
        }),
        { [spareName]: spare },
      );
    }
    await oldKeyDB.tx(withholdRestoredFallbacks);
    assertEquals(await archivedSpare(), [{ ...confirmedSpare, confirmed: 0 }]);
    const resetDevice = 'RESET-DEVICE';
    await upsertDevice(oldTenant, 'key-case', resetDevice);
    await deleteDevices(oldTenant, 'key-case', [resetDevice]);
    await upsertDevice(tenant, 'key-case', resetDevice);
    const resetIdentity = await deviceIdentity(tenant, 'key-case', resetDevice);
    const resetKeys = {
      ...homeDeviceKey,
      device_id: resetDevice,
      keys: { ['ed25519:' + resetDevice]: sparePublicKey },
    };
    await tenant.tx(function uploadReplacementResetTarget(tx) {
      return tx.e2ee.upload(
        resetIdentity,
        validateUpload(
          { device_keys: resetKeys },
          spareUser,
          resetDevice,
          config().e2ee,
        ),
      );
    });
    // A new home creation becomes public under the original display ID. The
    // old facade's frozen tombstone is now stale, so ordinary key import must
    // keep it and freeze a reset instead of changing its original bytes.
    const resetAuth = await exportAccountAuth(
      home,
      tenant,
      hp,
      retired,
      'key-case',
      false,
    );
    await oldJournal.receive('home', [resetAuth]);
    assert(await oldAccounts.apply(oldJournal, resetAuth));
    for (
      const record
        of (await keyExports.exportChanges('key-case', retired, false)).filter((
          { type },
        ) => type === 'device-operation')
    ) {
      await oldJournal.receive('home', [record]);
      await oldKeys.apply(oldJournal, record);
    }
    const [tombstoneReset] = await oldKeyDB.query(
      "SELECT json_extract(payload,'$.wire.streamId') AS stream_id,payload FROM e2ee_changes WHERE localpart=? AND json_extract(payload,'$.kind')='semantic_reset' ORDER BY pos DESC LIMIT 1",
      ['key-case'],
    );
    assert(
      tombstoneReset && typeof tombstoneReset.stream_id === 'number',
      'ordinary reconciliation must freeze a reset',
    );
    const legacyDevice = 'LEGACY-SPARE';
    await upsertDevice(oldTenant, 'key-case', legacyDevice);
    const legacyIdentity = await deviceIdentity(
      oldTenant,
      'key-case',
      legacyDevice,
    );
    const legacyKeys = ['first', 'second', 'last'];
    for (const id of legacyKeys) {
      await oldTenant.tx(function rotateLegacySpare(tx) {
        return tx.e2ee.upload(
          legacyIdentity,
          validateUpload(
            { fallback_keys: { ['curve25519:' + id]: wireKey(id) } },
            spareUser,
            legacyDevice,
            config().e2ee,
          ),
        );
      });
      if (id === legacyKeys[swappedReceipt ? 1 : 0]) {
        assertEquals(
          await oldTenant.tx(function useLegacySpare(tx) {
            return tx.e2ee.claim('key-case', legacyDevice, 'curve25519');
          }),
          { ['curve25519:' + id]: wireKey(id) },
        );
      }
    }
    const [legacyCreation] = await oldKeyDB.query(
      "SELECT id FROM authority_facts WHERE localpart=? AND kind='device' AND json_extract(payload,'$.deviceId')=?",
      ['key-case', legacyDevice],
    );
    assert(
      legacyCreation,
      'the legacy spare is scoped to its original device creation',
    );
    for (const { deviceId, groups } of cohortCases) {
      await upsertDevice(oldTenant, 'key-case', deviceId);
      await updateDeviceName(oldTenant, 'key-case', deviceId, 'Retained name');
      const device = await deviceIdentity(oldTenant, 'key-case', deviceId);
      for (const group of [...groups, 'd']) {
        await oldTenant.tx((tx) =>
          tx.e2ee.upload(
            device,
            validateUpload(
              {
                one_time_keys: Object.fromEntries([...group].map((id) => [
                  'curve25519:' + id,
                  'archive-key-' + id,
                ])),
              },
              '@key-case:' + self,
              deviceId,
              config().e2ee,
            ),
          )
        );
      }
      await oldTenant.tx(function saveArchivedSpare(tx) {
        return tx.e2ee.upload(
          device,
          validateUpload(
            {
              fallback_keys: { 'curve25519:spare': 'archive-spare' },
            },
            '@key-case:' + self,
            deviceId,
            config().e2ee,
          ),
        );
      });
      for (const id of 'abc') {
        assertEquals(
          await oldTenant.tx((tx) =>
            tx.e2ee.claim('key-case', deviceId, 'curve25519')
          ),
          { ['curve25519:' + id]: 'archive-key-' + id },
        );
      }
    }
    const reused = 'REUSED-DEVICE';
    await upsertDevice(oldTenant, 'key-case', reused);
    const reusedIdentity = await deviceIdentity(oldTenant, 'key-case', reused);
    const oldDeviceKey = {
      user_id: spareUser,
      device_id: reused,
      algorithms: [],
      keys: { ['ed25519:' + reused]: sparePublicKey },
      signatures: {},
    };
    await oldTenant.tx(function retainOriginalPublicDeviceKey(tx) {
      return tx.e2ee.upload(
        reusedIdentity,
        validateUpload(
          { device_keys: oldDeviceKey },
          spareUser,
          reused,
          config().e2ee,
        ),
      );
    });
    for (const name of ['A', 'B', 'A']) {
      await updateDeviceName(oldTenant, 'key-case', reused, name);
    }
    const oldSnapshot = function snapshotAtOldOwner() {
      return oldTenant.tx(function snapshotOriginalPublicDeviceView(tx) {
        return tx.e2ee.snapshot('key-case', spareUser, config().e2ee);
      });
    };
    const frozenSnapshot = await oldSnapshot();
    assertEquals(await oldSnapshot(), frozenSnapshot);
    const [archivedCheckpoint] = await oldKeyDB.query(
      "SELECT stream_id,frontier_json,snapshot_json FROM device_stream_checkpoints WHERE localpart='key-case' AND stream_id=?",
      [Number(frozenSnapshot.stream_id)],
    );
    assert(
      archivedCheckpoint,
      'the original owner freezes a complete checkpoint',
    );
    await deleteDevices(oldTenant, 'key-case', [reused]);
    const archivedDeviceChanges = await oldKeyDB.query(
      "SELECT payload FROM e2ee_changes WHERE localpart=? AND device_id=? AND json_type(payload,'$.operation')='object' ORDER BY pos",
      ['key-case', reused],
    );
    assertEquals(
      archivedDeviceChanges.map(({ payload }) => {
        const { operation } = JSON.parse(String(payload));
        return operation.value === null
          ? 'deleted'
          : operation.value.displayName;
      }),
      [null, null, 'A', 'B', 'A', 'deleted'],
    );
    const originalDeviceWire = archivedDeviceChanges.map(({ payload }) => ({
      stream_id: Number(JSON.parse(String(payload)).wire.streamId),
      payload,
    }));
    assertEquals(
      new Set(originalDeviceWire.map(({ stream_id }) => stream_id)).size,
      originalDeviceWire.length,
    );
    const metadataOnlyStream = await oldKeyDB.tx(
      async function retainLegacyPublicationMetadata(conn) {
        // The ordinary public-history exchange can retain a valid frontier edge
        // without the original checkpoint or delta body.
        const wire = await allocateDeviceWire(
          conn,
          'key-case',
          originalDeviceWire.at(-1)!.stream_id,
        );
        assert(wire && wire !== 'held');
        await retainDeviceWire(
          conn,
          'key-case',
          canonicalJson([
            'device-checkpoint',
            slot,
            oldNode.incarnation,
            'key-case',
            wire.streamId,
          ]),
          slot,
          oldNode.incarnation,
          wire,
        );
        return wire.streamId;
      },
    );
    const equalValueType = 'org.communico.restore.equal-value';
    const equalValueKey = JSON.stringify([
      'account-data',
      'domain',
      '',
      equalValueType,
    ]);
    const domainAuth = await exportAccountAuth(
      home,
      tenant,
      hp,
      retired,
      'domain',
      false,
    );
    await oldJournal.receive('home', [domainAuth]);
    assert(await oldAccounts.apply(oldJournal, domainAuth));
    const writeEqualValue = async function writeEqualValue(
      owner: typeof tenant,
    ) {
      await owner.tx(async function admitEqualValue(tx) {
        const sequence = await tx.counters.nextStream();
        await tx.accountData.put(
          'domain',
          '',
          equalValueType,
          '{"same":true}',
          sequence,
        );
      });
    };
    await writeEqualValue(tenant);
    await writeEqualValue(oldTenant);
    const [originalValue] = await (await edge.tenant(self)).tx((conn) =>
      registerOperations(conn, equalValueKey)
    );
    assertEquals(originalValue.source, slot);
    const [homeValue] = await (await home.tenant(self)).tx((conn) =>
      registerOperations(conn, equalValueKey)
    );
    assertEquals(originalValue.payloadHash, homeValue.payloadHash);
    assert(originalValue.operationId !== homeValue.operationId);
    const domainControls = 'domain-controls';
    const domainControlTypes = [
      'no-bound-archive',
      'bytes',
      'binding',
      'race',
      'inactive',
    ];
    const controlAuth = await exportAccountAuth(
      home,
      tenant,
      hp,
      retired,
      domainControls,
      false,
    );
    await oldJournal.receive('home', [controlAuth]);
    assert(await oldAccounts.apply(oldJournal, controlAuth));
    const domainControlFacts = new Map<string, RegisterOperation>();
    const writeArchivedDomain = async function writeArchivedDomain(
      type: string,
    ) {
      await oldTenant.tx(async function admitDomainControl(tx) {
        await tx.accountData.put(
          domainControls,
          '',
          'org.communico.restore.' + type,
          '{"original":true}',
          await tx.counters.nextStream(),
        );
      });
      const [fact] = await (await edge.tenant(self)).tx((conn) =>
        registerOperations(
          conn,
          JSON.stringify([
            'account-data',
            domainControls,
            '',
            'org.communico.restore.' + type,
          ]),
        )
      );
      assert(fact);
      return fact;
    };
    for (const type of domainControlTypes) {
      domainControlFacts.set(type, await writeArchivedDomain(type));
    }
    const archivedRoom = await createRoom(
      edge,
      { creator: '@alice:' + self, preset: 'private_chat' },
      oldTenant.signer(),
    );
    const origin = await makeRemoteServer('original.test');
    const txnId = 'admitted-not-exported';
    const edgeDB = await edge.server();
    const inviteRoom = '!retained-invite:' + origin.name;
    const inviteTarget = '@alice:' + self;
    const invite = await remoteEvent(inviteRoom, origin, '11', {
      type: 'm.room.member',
      sender: '@sender:' + origin.name,
      state_key: inviteTarget,
      content: { membership: 'invite' },
      prev_events: [],
      auth_events: [],
    });
    const inviteId = String(invite.event_id);
    const { event_id: _inviteId, ...wireInvite } = invite;
    const inviteBody = {
      room_version: '11',
      event: wireInvite,
      invite_room_state: [],
    };
    const archivedInvite = await receiveInvite(
      inviteRoom,
      inviteId,
      inviteBody,
      origin.name,
      {
        store: edge,
        server: edgeDB,
        signer: oldTenant.signer(),
        keys: fakeKeyResolver(origin),
        self,
        wake() {},
      },
    );
    const inviteOperation = canonicalJson([
      origin.name,
      'invite',
      inviteRoom,
      inviteId,
    ]);
    assertEquals(
      await edgeDB.query(
        'SELECT result_json FROM membership_operations WHERE operation=?',
        [inviteOperation],
      ),
      [{ result_json: canonicalJson(archivedInvite) }],
    );
    const oldPublicKey = await importPublicKeyFromRaw(
      matrixBase64(oldNode.publicKey, 32),
    );
    const homeRoomKeys = keyStore(await home.server(), {
      signer: tenant.signer(),
    });
    const oldRoomKeys = productionKeyResolver({
      getVerifyKey: async function fixtureRoomKey(
        server,
        keyId,
        floor,
        purpose,
        options,
      ) {
        if (server !== self || keyId !== oldNode.keyId) {
          return await homeRoomKeys.getVerifyKey(
            server,
            keyId,
            floor,
            purpose,
            options,
          );
        }
        return oldPublicKey;
      },
    });
    const archiveRoomAlsoKnownAtHome =
      async function archiveRoomAlsoKnownAtHome() {
        const { roomId } = await createRoom(
          edge,
          { creator: '@alice:' + self, preset: 'private_chat' },
          oldTenant.signer(),
        );
        const manifest = await exportReplicaRoom(
          await openRoom(edge, roomId),
          self,
          0,
          false,
        );
        await importReplicaRoom(home, manifest, { self, keys: oldRoomKeys });
        return roomId;
      };
    const knownRoomId = await archiveRoomAlsoKnownAtHome();
    const droppedRoomId = await archiveRoomAlsoKnownAtHome();
    const receiptUser = '@domain:' + self;
    const { roomId: receiptRoomId } = await createRoom(edge, {
      creator: receiptUser,
      preset: 'private_chat',
    }, oldTenant.signer());
    const receiptRoom = await openRoom(edge, receiptRoomId);
    const receiptPrefix = await exportReplicaRoom(receiptRoom, self, 0, false);
    await importReplicaRoom(home, receiptPrefix, { self, keys: oldRoomKeys });
    const receiptJoin = receiptPrefix.events.find((event) =>
      event.type === 'm.room.member' && event.state_key === receiptUser
    )!;
    for (const body of ['first delayed target', 'second delayed target']) {
      const target = await sendLocal(receiptRoom, {
        type: 'm.room.message',
        sender: receiptUser,
        content: { msgtype: 'm.text', body },
      }, tenant.signer());
      await edgeDB.tx((conn) =>
        recordReceiptOperation(conn, {
          roomId: receiptRoomId,
          userId: receiptUser,
          receiptType: 'm.read.private',
          threadId: null,
          eventIds: [target.eventId],
          ts: 1,
          admission: { membershipEvent: String(receiptJoin.event_id) },
        })
      );
    }
    const [firstReceipt, secondReceipt] = await edgeDB.tx((conn) =>
      receiptOperations(conn, receiptUser)
    );
    const receiptSuffix = await exportReplicaRoom(
      receiptRoom,
      self,
      receiptPrefix.cut,
      false,
    );
    const receiptHomeSigningKey = await importPublicKeyFromRaw(
      matrixBase64(tenant.publicB64, 32),
    );
    const receiptRoomKeys = productionKeyResolver({
      getVerifyKey(server, keyId, floor, purpose, options) {
        return server === self && keyId === tenant.signer().keyId
          ? Promise.resolve(receiptHomeSigningKey)
          : server === self && keyId === oldNode.keyId
          ? Promise.resolve(oldPublicKey)
          : homeRoomKeys.getVerifyKey(server, keyId, floor, purpose, options);
      },
    });
    const originalKnownRoom = await openRoom(edge, knownRoomId);
    const alice = '@alice:' + self;
    const closureParent = await sendLocal(originalKnownRoom, {
      type: 'm.room.topic',
      state_key: '',
      sender: alice,
      content: { topic: 'retained history only' },
    }, tenant.signer());
    const evidenceChild = await sendLocal(originalKnownRoom, {
      type: 'm.room.message',
      sender: alice,
      content: { msgtype: 'm.text', body: 'retained live child' },
    }, oldTenant.signer());
    const closureManifest = await exportReplicaRoom(
      originalKnownRoom,
      self,
      0,
      false,
    );
    const opening = closureManifest.stays[0].opening.createId;
    const verifiedChild = await verifySnapshot({
      self,
      resident: self,
      keys: oldRoomKeys,
      roomId: knownRoomId,
      roomVersion: closureManifest.roomVersion,
      state: closureManifest.events.filter((event) =>
        event.event_id === opening
      ),
      authChain: closureManifest.events.filter((event) =>
        event.event_id !== opening && event.event_id !== closureParent.eventId
      ),
    });
    const evidenceHome = await openRoom(home, knownRoomId);
    await evidenceHome.tx((tx) =>
      stageSnapshotEvidence(tx, verifiedChild, opening)
    );
    assertEquals(
      await evidenceHome.tx((tx) => tx.events.get(closureParent.eventId)),
      null,
    );
    assertEquals(
      (await evidenceHome.tx((tx) =>
        tx.events.getStatus(evidenceChild.eventId)
      ))?.grounding,
      'evidence',
    );
    const signedEvidence = async function signedEvidence(
      id: string,
      edus: unknown[],
      peer = origin,
    ) {
      const keys = keyStore(edgeDB, { deps: directOnly(await makeDoc(peer)) });
      const request = {
        method: 'PUT',
        uri: '/_matrix/federation/v1/send/' + id,
        authorization: '',
        body: new TextEncoder().encode(JSON.stringify({
          origin: peer.name,
          origin_server_ts: 1,
          pdus: [],
          edus,
        })),
      };
      const signed = JSON.parse(requestCanonical(self, request, peer.name));
      await signJson(signed, peer.name, peer.keyId, peer.kp.privateKey);
      request.authorization =
        `X-Matrix origin="${peer.name}",destination="${self}",key="${peer.keyId}",sig="${
          signed.signatures[peer.name][peer.keyId]
        }"`;
      return await captureRequestEvidence(keys, self, request, {
        origin: peer.name,
        keyId: peer.keyId,
        publicKey: await keys.getVerifyKey(
          peer.name,
          peer.keyId,
          Date.now(),
          'request',
        ),
      });
    };
    const mailbox = new Mailbox(edgeDB, {
      self,
      node: oldNode,
      pairings: fp,
      phase: 'f2',
      transaction: {
        self,
        store: edge,
        keys: fakeKeyResolver(origin),
        fetcher: fakeFetcher({}).fetcher,
        edus: { dispatch: () => Promise.resolve() },
      },
      scopeState: () => Promise.resolve('ready'),
      acceptEdu: () =>
        Promise.reject(new Error('an admission must not dispatch a child')),
      changed() {},
    });
    await mailbox.stage(
      txnId,
      await signedEvidence(txnId, [{
        edu_type: 'm.test',
        content: { retained: true },
      }]),
    );
    const linkTxn = 'z-archive-link';
    const nextLinkTxn = 'a-archive-link';
    const linkOrigin = await makeRemoteServer('archive-link.test');
    const linkMailbox = new Mailbox(edgeDB, {
      self,
      node: oldNode,
      pairings: fp,
      phase: 'f2',
      transaction: {
        self,
        store: edge,
        keys: fakeKeyResolver(linkOrigin),
        fetcher: fakeFetcher({}).fetcher,
        edus: { dispatch: () => Promise.resolve() },
      },
      scopeState: () => Promise.resolve('ready'),
      acceptEdu: () =>
        Promise.reject(new Error('an admission must not dispatch a child')),
      changed() {},
    });
    const linkEnvelope = await signedEvidence(linkTxn, [{
      edu_type: 'm.archive_link',
      content: {},
    }], linkOrigin);
    await linkMailbox.stage(linkTxn, linkEnvelope);
    await linkMailbox.stage(
      nextLinkTxn,
      await signedEvidence(nextLinkTxn, [{
        edu_type: 'm.archive_link_next',
        content: {},
      }], linkOrigin),
    );
    const wildcard = function wildcard(id: string, user: string) {
      return {
        edu_type: 'm.direct_to_device',
        content: {
          sender: '@peer:' + origin.name,
          type: 'm.room.encrypted',
          message_id: id,
          messages: { ['@' + user + ':' + self]: { '*': { ciphertext: id } } },
        },
      };
    };
    for (
      const [id, user] of [['first-wildcard', 'alice'], ['no-view', 'bob'], [
        'next-wildcard',
        'alice',
      ]]
    ) {
      await mailbox.stage(id, await signedEvidence(id, [wildcard(id, user)]));
    }
    const lostChildId = 'tenant-committed-child-lost';
    const lostChildEdu = wildcard(lostChildId, 'alice');
    await mailbox.stage(
      lostChildId,
      await signedEvidence(lostChildId, [lostChildEdu]),
    );
    // Same tenant commit that Mailbox.process uses before its server child.
    const savedTenantReceipt = await new ToDeviceOperations(
      edge,
      oldTenant,
      fp,
      oldNode,
    )
      .ingress(origin.name, lostChildEdu.content);
    assertEquals(savedTenantReceipt.routes.length, 2);
    assertEquals(savedTenantReceipt.routes.map((route) => route.creations), [
      undefined,
      undefined,
    ]);
    const oldTenantDB = await edge.tenant(self);
    const [homeRoute] = savedTenantReceipt.routes.filter((route) =>
      route.owner === 'home'
    );
    const [edgeRoute] = savedTenantReceipt.routes.filter((route) =>
      route.owner === slot
    );
    assertEquals(
      await oldTenantDB.query(
        'SELECT expanded FROM to_device_routes WHERE route_id=?',
        [homeRoute.routeId],
      ),
      [{ expanded: 0 }],
    );
    assertEquals(
      await oldTenantDB.query(
        "SELECT json_extract(payload_json,'$.value.targets') AS targets FROM to_device_operations WHERE kind='expansion' AND json_extract(payload_json,'$.value.routeId')=?",
        [edgeRoute.routeId],
      ),
      [{ targets: '[]' }],
    );
    assertEquals(
      await edgeDB.query(
        'SELECT kind FROM facade_ingress_children WHERE txn_id=?',
        [lostChildId],
      ),
      [],
    );
    const old = await archivedFacadeBinding(edgeDB, self);
    await upsertDevice(oldTenant, 'alice', 'ARCHIVE-SENDER');
    const archivedSender = await deviceIdentity(
      oldTenant,
      'alice',
      'ARCHIVE-SENDER',
    );
    const clientTxn = 'archive-client-txn';
    const originalMessage = '64d45d61-b258-416a-87a1-6a97bb6c2489';
    const cancelledMessage = '141c3744-f649-4e28-a3b6-460a71721160';
    const collisionMessage = '70f66acc-9268-4273-acf7-774bab331e9f';
    const removedTxn = 'removed-client-txn';
    await upsertDevice(oldTenant, 'alice', 'ARCHIVE-GONE');
    const retiredSender = await deviceIdentity(
      oldTenant,
      'alice',
      'ARCHIVE-GONE',
    );
    const requestForLive = swappedReceipt ? cancelledMessage : originalMessage;
    // The two histories perform the same native route writes in the same
    // order. Only which body was submitted on the surviving client key varies.
    await oldTenant.tx(async function sendLegacyHistory(tx) {
      for (
        const [source, device] of [[cancelledMessage, 'ARCHIVE-GONE'], [
          originalMessage,
          'KEEP',
        ]]
      ) {
        const live = source === requestForLive;
        await tx.toDevice.send(
          live ? archivedSender : retiredSender,
          self,
          'm.room.encrypted',
          live ? clientTxn : removedTxn,
          source,
          [{
            user: '@alice:' + self,
            id: device,
            content: { ciphertext: source },
          }],
          config().e2ee,
          { enabled: true, maxBytes: 1048576 },
        );
      }
    });
    await deleteDevices(oldTenant, 'alice', ['ARCHIVE-GONE']);
    assertEquals(
      await oldTenantDB.query(
        'SELECT txn_id FROM to_device_transactions WHERE txn_id IN (?,?)',
        [clientTxn, removedTxn],
      ),
      [{ txn_id: clientTxn }],
    );
    await oldTenant.tx(function archivedCollisionCandidate(tx) {
      return tx.toDevice.send(
        archivedSender,
        self,
        'm.room.encrypted',
        'collision-candidate',
        collisionMessage,
        [{
          user: '@alice:' + self,
          id: 'ABSENT',
          content: { ciphertext: collisionMessage },
        }],
        config().e2ee,
        { enabled: true, maxBytes: 1048576 },
      );
    });
    const changedMessage = '21e33f48-9257-4b46-8579-33a5b8688ba8';
    await upsertDevice(oldTenant, domainControls, 'INBOX-PROBE');
    const probeSender = await deviceIdentity(
      oldTenant,
      domainControls,
      'INBOX-PROBE',
    );
    await oldTenant.tx(function archivedByteControl(tx) {
      return tx.toDevice.send(
        probeSender,
        self,
        'm.room.encrypted',
        'changed-candidate',
        changedMessage,
        [{
          user: '@' + domainControls + ':' + self,
          id: 'ABSENT',
          content: { ciphertext: changedMessage },
        }],
        config().e2ee,
        { enabled: true, maxBytes: 1048576 },
      );
    });
    const clientRouteIds = async function clientRouteIds(
      db: typeof oldTenantDB,
      source = originalMessage,
    ) {
      return (await db.query(
        "SELECT route_id FROM to_device_routes WHERE json_extract(payload_json,'$.origin.id')=? ORDER BY route_id",
        [source],
      )).map(({ route_id }) => String(route_id));
    };
    const clientRoutes = await clientRouteIds(oldTenantDB);
    assertEquals(clientRoutes.length, 2);
    const collidingRoutes = await clientRouteIds(oldTenantDB, collisionMessage);
    const original = await readArchivedIngress(
      edgeDB,
      old.grant,
      origin.name,
      txnId,
    );
    assert(original !== null);
    assertEquals(
      await edgeDB.query(
        "SELECT operation_id FROM facade_records WHERE direction='out' ORDER BY operation_id",
      ),
      [ordinaryAuthority.operationId, ...knownOverlayExports].sort().map(
        (operation_id) => ({ operation_id }),
      ),
    );
    const mediaBody = 'original facade upload bytes';
    await Deno.mkdir(edgeSettings.config.media.root, { mode: 0o700 });
    const { mediaId, knownMedia, reservation } =
      await (async function acceptArchivedMedia() {
        setConfigForTests(edgeSettings.config);
        try {
          const { mediaId: knownMedia } = await uploadMedia(
            oldTenant,
            'alice',
            new Blob(['already home']).stream(),
            { content_type: 'text/plain' },
          );
          const oldLimits = { maxItems: 16, maxBytes: 65536 };
          const oldCache = new MediaCache(
            edgeDB,
            edgeSettings.config.media.root,
          );
          try {
            const oldExports = new FacadeMediaExports(
              oldTenant,
              slot,
              oldLimits,
              oldCache,
            );
            const oldCopy = new HomeMediaCopies(
              tenant,
              homeSettings.config.media.root,
            );
            await oldCopy.reconcile(
              slot,
              function pullKnownMedia(route, fields) {
                return oldExports.exchange(
                  route,
                  'ordinary-before-backup',
                  fields,
                );
              },
              oldLimits,
              function rejectCopy(error) {
                throw error;
              },
            );
          } finally {
            await oldCache.close();
          }
          const { mediaId } = await uploadMedia(
            oldTenant,
            'alice',
            new Blob([mediaBody]).stream(),
            { content_type: 'text/plain', filename: 'original.txt' },
          );
          const reservation = await reserveMedia(oldTenant, 'alice');
          return { mediaId, knownMedia, reservation };
        } finally {
          setConfigForTests(base.config);
        }
      })();
    const mediaRoom = await openRoom(edge, archivedRoom.roomId);
    const attachment = await sendLocal(mediaRoom, {
      type: 'm.room.message',
      sender: '@alice:' + self,
      content: {
        msgtype: 'm.file',
        body: 'upload and reserved thumbnail',
        url: `mxc://${self}/${mediaId}`,
        info: { thumbnail_url: `mxc://${self}/${reservation.mediaId}` },
      },
    }, oldTenant.signer());
    // All eligible archived events have now been authored. Only this negative
    // control is deliberately signed outside the historical key's validity.
    const retirementCut = Date.now();
    const afterRetirement = await sendLocal(originalKnownRoom, {
      type: 'm.room.message',
      sender: alice,
      origin_server_ts: retirementCut + 1,
      content: { msgtype: 'm.text', body: 'outside original key validity' },
    }, oldTenant.signer());
    await createBackup(edge, bundle, edgeSettings);
    await createBackup(edge, otherBundle, edgeSettings);
    const afterCutDomain = await writeArchivedDomain('after-cut');
    await dropOperatorRoom({
      store: home,
      server: await home.server(),
      tenant,
      sender: null,
    }, droppedRoomId);
    await prepareFacadeLogRestore(bundle, freshSettings);
    const fresh = await fixtureStore(freshSettings);
    await bindRole(fresh, { role: 'facade', server: self, node: slot });
    await hp.revoke(retired, retirementCut);
    await deleteDevices(tenant, 'alice', ['DELETE', 'RECREATE']);
    await upsertDevice(tenant, 'alice', 'RECREATE');
    await upsertDevice(tenant, 'alice', 'POSTBACKUP');
    for (const { deviceId } of cohortCases) {
      await upsertDevice(tenant, 'key-case', deviceId);
    }
    await upsertDevice(tenant, 'key-case', reused);
    await updateDeviceName(tenant, 'key-case', reused, 'Replacement');
    const homeKeyDB = await home.tenant(self);
    const replacementDevice = await deviceIdentity(tenant, 'key-case', reused);
    const node = await initializeNode(await fresh.server(), self, slot);
    const replacement = new Pairings(
      await fresh.server(),
      node.signer(),
      node.publicKey,
      tls.facadePin,
      node,
    );
    const readers = [...LINK_SUPPORTED, ...RETAINED_REPLAY_READERS];
    const restored = await fresh.server();
    const archivedDeviceEntries = (await restoredReplayEntries(restored))
      .filter(({ family }) => family === 'device');
    assert(archivedDeviceEntries.length > 0);
    const sender = new Journal(restored, readers);
    const limits = { maxBytes: 1024 * 1024, maxItems: 32 };
    const scopes = new DirectoryReplicas(restored, replacement, self, 'f2');
    const replayErrors: { id: string; resource: string; error: unknown }[] = [];
    const freshMediaRoot = freshSettings.config.media.root;
    const freshCache = new MediaCache(restored, freshMediaRoot);
    const media: { exports?: FacadeMediaExports } = {};
    const notices = new NoticeHub();
    const replay = replayWorker = startRestoreReplay(restored, {
      store: freshSettings.config.store,
      directory: fresh.directory,
      requireScope: (scope, absent) => scopes.requireScope(scope, absent),
      changed() {
        notices.changed();
      },
      blocked(entry, error) {
        replayErrors.push({ id: entry.id, resource: entry.resource, error });
      },
    });
    transport = await startLinkTransport({
      hostname: '127.0.0.1',
      port: 0,
      tls: tls.facade,
      authorize: (pin) => replacement.allowsHome(pin),
      handle: linkHandler({
        server: self,
        node: slot,
        incarnation: node.incarnation,
        pairings: () => Promise.resolve(replacement),
        journal: sender,
        limits,
        notices,
        restoreReplay: replay,
        mediaExports: () => media.exports,
      }),
    });
    const enrollment = await hp.create({
      node: slot,
      url: transport.url,
      facadePin: tls.facadePin,
      expires: Date.now() + 60000,
      required: [...LINK_CAPABILITIES],
    });
    const freshPairing = enrollment.id;
    await replacement.accept(enrollment);
    await enrollLink(hp, freshPairing, tls.home, enrollment.secret);
    const freshTenant = await enrolledTenant(fresh, replacement, self, slot);
    media.exports = new FacadeMediaExports(
      freshTenant,
      slot,
      limits,
      freshCache,
    );
    const freshOwners = new OwnerControls(
      restored,
      await fresh.tenant(self),
      replacement,
      node,
    );
    const freshAccounts = new AccountSnapshots(
      fresh,
      freshTenant,
      replacement,
      freshOwners,
    );
    const tenantPath = `tenants/${await keyFor(self)}/data.db`;
    const toDevice = new ToDeviceOperations(home, tenant, hp);
    const db = await home.server();
    const journal = new Journal(db, readers);
    const domainOwner = new DomainOperations(home, tenant, hp);
    const deviceOwner = new DeviceOperations(home, tenant, hp);
    // Exercise the home reader on a separate journal: these probes include a
    // deliberately changed archive digest, which the real recovery log must
    // not accept as a result for its immutable original entry.
    const probeStore = await fixtureStore(settings('facade', 'domain-probe'));
    const domainProbe = new Journal(await probeStore.server(), readers);
    const domainControlStream = {
      source: slot,
      incarnation: node.incarnation,
      stream: 'domain:@' + domainControls + ':' + self,
    };
    // These probes run before replay (one before the archive is bound), so
    // reserve past the entire backup's potential retained record count.
    const replayRecordCount = (await restoredReplayEntries(restored)).length;
    await seedReceiptProbe(
      domainProbe,
      domainControlStream,
      RETAINED_DOMAIN_CAPABILITY,
      replayRecordCount,
    );
    const archiveClaim: ArchiveClaim = {
      archive: (await describePayload(bundle, 'manifest.json')).sha256,
      retired,
      oldBinding: old.fingerprint,
    };
    const requireRefusedDeviceInput = async function applyChangedDeviceControl(
      locator: string[],
      alter: (
        original: NonNullable<Awaited<ReturnType<typeof readArchivedDevice>>>,
      ) => unknown,
    ) {
      const original = await readBoundDevice(
        homeSettings.config.store,
        home,
        freshPairing,
        self,
        archiveClaim,
        locator,
      );
      assert(original && 'localpart' in original);
      const stream = {
        source: slot,
        incarnation: node.incarnation,
        stream: 'devices:@' + original.localpart + ':' + self,
      };
      const id = archivedDeviceEntryId(self, locator);
      const record = await domainProbe.append('home', {
        ...stream,
        ...RETAINED_DEVICE_CAPABILITY,
        operationId: RESTORE_OPERATION_PREFIX + id,
        payload: {
          kind: 'retained-device-fact',
          restore: {
            id,
            digest: createHash('sha256').update(original.bytes).digest('hex'),
          },
          claim: archiveClaim,
          input: alter(original),
        },
      });
      await domainProbe.receive(slot, [record]);
      assert(
        await deviceOwner.apply(
          domainProbe,
          stream,
          freshPairing,
          function readOriginalDevice(claim, key) {
            return readBoundDevice(
              homeSettings.config.store,
              home,
              freshPairing,
              self,
              claim,
              key,
            );
          },
        ),
      );
      assertEquals(
        (await domainProbe.result(slot, 'in', stream, record))?.result,
        {
          disposition: 'refused',
          receipt: { reason: 'archive device fact not proved' },
        },
      );
    };
    const domainCheck = async function applyDomainControl(
      operation: RegisterOperation,
      claim: ArchiveClaim,
      onRead?: (original: RegisterOperation) => Promise<void>,
    ) {
      const record = await domainProbe.append('home', {
        ...domainControlStream,
        ...RETAINED_DOMAIN_CAPABILITY,
        operationId: RESTORE_OPERATION_PREFIX + operation.operationId,
        payload: {
          kind: 'retained-domain',
          restore: {
            id: operation.operationId,
            digest: createHash('sha256').update(canonicalJson(operation))
              .digest('hex'),
          },
          claim,
          operation,
        },
      });
      await domainProbe.receive(slot, [record]);
      assert(
        await domainOwner.apply(
          domainProbe,
          domainControlStream,
          freshPairing,
          async function readArchiveControl(claim, operation) {
            const original = await readBoundDomain(
              homeSettings.config.store,
              home,
              freshPairing,
              self,
              claim,
              operation,
            );
            if (original && onRead) await onRead(original);
            return original;
          },
        ),
      );
      return (await domainProbe.result(slot, 'in', domainControlStream, record))
        ?.result;
    };
    const refusedArchiveDomain = {
      disposition: 'refused',
      receipt: { reason: 'domain archive fact differs' },
    };
    assertEquals(
      await readBoundDomain(
        homeSettings.config.store,
        home,
        freshPairing,
        self,
        archiveClaim,
        domainControlFacts.get('no-bound-archive')!,
      ),
      null,
      'without a binding, verified replacement enrollment grants no archived domain authority',
    );
    const { digest } = await bindReplacementArchive(
      bundle,
      homeSettings,
      home,
      hp,
      retired,
      freshPairing,
    );
    const freshControl = await exportOwnerControl(
      home,
      tenant,
      hp,
      freshPairing,
    );
    await exportAccountAuth(home, tenant, hp, freshPairing, 'bob', false);
    await sender.receive('home', [freshControl]);
    assert(await freshOwners.apply(sender, freshControl));
    for (
      const user of [
        'alice',
        'domain',
        'logout',
        'known-logout',
        'key-case',
        domainControls,
      ]
    ) {
      const freshAuth = await exportAccountAuth(
        home,
        tenant,
        hp,
        freshPairing,
        user,
        false,
      );
      await sender.receive('home', [freshAuth]);
      assert(await freshAccounts.apply(sender, freshAuth));
    }
    assertEquals(
      digest,
      (await describePayload(bundle, 'manifest.json')).sha256,
      'surviving home must bind the verified facade archive without replacing its live roots',
    );
    const readRetiredInbox = async function readRetiredInbox(
      claim: ArchiveClaim,
      locator: readonly string[],
    ) {
      return await readBoundToDevice(
        homeSettings.config.store,
        home,
        freshPairing,
        self,
        claim,
        locator,
      );
    };
    const probeStream = {
      ...domainControlStream,
      stream: 'to-device:@' + domainControls + ':' + self,
    };
    await seedReceiptProbe(
      domainProbe,
      probeStream,
      RETAINED_TO_DEVICE_CAPABILITY,
      replayRecordCount,
    );
    const probeRoutes = await clientRouteIds(oldTenantDB, changedMessage);
    const originalRoute = (await restoredReplayEntries(restored)).find((
      { resource, locator },
    ) =>
      probeRoutes.some((id) => resource.includes(id)) &&
      locator.key[0] === 'to_device_operations'
    );
    assert(originalRoute);
    const exactRoute = await readRetiredInbox(
      archiveClaim,
      originalRoute.locator.key,
    );
    assert(exactRoute?.operation?.kind === 'route');
    const changedBytes = canonicalJson({
      ...exactRoute.operation,
      value: { ...exactRoute.operation.value, type: 'm.changed' },
    });
    const changedRoute = await domainProbe.append('home', {
      ...probeStream,
      ...RETAINED_TO_DEVICE_CAPABILITY,
      operationId: RESTORE_OPERATION_PREFIX + originalRoute.id,
      payload: {
        kind: 'retained-to-device',
        restore: {
          id: originalRoute.id,
          digest: createHash('sha256').update(changedBytes).digest('hex'),
        },
        claim: archiveClaim,
        locator: originalRoute.locator.key,
        bytes: changedBytes,
      },
    });
    await domainProbe.receive(slot, [changedRoute]);
    assert(
      await toDevice.apply(
        domainProbe,
        probeStream,
        freshPairing,
        readRetiredInbox,
      ),
    );
    assertEquals(
      (await domainProbe.result(slot, 'in', probeStream, changedRoute))?.result,
      {
        disposition: 'refused',
        receipt: { reason: 'archive to-device bytes not proved' },
      },
    );
    assertEquals(
      await clientRouteIds(await home.tenant(self), changedMessage),
      [],
      'a changed archival operation must not place its route',
    );
    await assertRejects(
      () =>
        bindReplacementArchive(
          otherBundle,
          homeSettings,
          home,
          hp,
          retired,
          freshPairing,
        ),
      Error,
      'replacement already has a bound archive',
    );
    const changedDomain = domainControlFacts.get('bytes')!;
    const alteredPayload = '{"original":false}';
    assertEquals(
      await domainCheck({
        ...changedDomain,
        payload: alteredPayload,
        payloadHash: createHash('sha256').update(alteredPayload).digest('hex'),
      }, archiveClaim),
      refusedArchiveDomain,
      'identical domain identity with changed bytes must not be imported',
    );
    assertEquals(
      await domainCheck(domainControlFacts.get('binding')!, {
        ...archiveClaim,
        oldBinding: 'c'.repeat(64),
      }),
      refusedArchiveDomain,
      'the correct archive digest does not substitute for the old binding',
    );
    const race = domainControlFacts.get('race')!;
    const domainDB = await home.tenant(self);
    const raceFacts = () =>
      domainDB.tx((conn) => registerOperations(conn, race.semanticKey));
    assertEquals(await raceFacts(), []);
    assertEquals(
      await domainCheck(
        race,
        archiveClaim,
        async function commitRace(original) {
          assertEquals(original, race);
          const view = {
            kind: 'domain-history' as const,
            server: self,
            pairing: freshPairing,
            grantRevision: (await replacement.active()).body.revision,
            ownerRevision: 0,
            localpart: domainControls,
            source: slot,
            incarnation: node.incarnation,
            operation: original,
          };
          const permit = await DomainHistoryProof.verifyArchive(
            view,
            view,
            () => Promise.resolve(original),
          );
          assert(permit);
          await tenant.tx((tx) => tx.accountData.import(original, permit));
          assertEquals(await raceFacts(), [race]);
        },
      ),
      {
        disposition: 'known',
        receipt: {
          operationId: race.operationId,
          payloadHash: race.payloadHash,
        },
      },
      'an exact home commit after archive comparison must be known at native apply',
    );
    assertEquals(await raceFacts(), [race]);
    assertEquals(
      await domainCheck(afterCutDomain, archiveClaim),
      refusedArchiveDomain,
      'a real old-node dot after the backup is not in the bound archive',
    );
    await tenant.tx((tx) => tx.users.deactivate(domainControls, self));
    await exportAccountAuth(
      home,
      tenant,
      hp,
      freshPairing,
      domainControls,
      false,
    );
    const inactive = domainControlFacts.get('inactive')!;
    assertEquals(
      await domainCheck(inactive, archiveClaim),
      { disposition: 'terminal', receipt: { reason: 'account inactive' } },
      'a formerly selected account cannot recover data after home deactivation',
    );
    assertEquals(
      await domainDB.query(
        'SELECT operation_id FROM domain_operations WHERE operation_id IN (?,?,?,?,?)',
        [
          ...domainControlTypes.slice(0, 3).map((type) =>
            domainControlFacts.get(type)!.operationId
          ),
          afterCutDomain.operationId,
          inactive.operationId,
        ],
      ),
      [],
    );
    assertEquals(
      await db.query(
        'SELECT replacement,archive,retired FROM facade_restore_bindings',
      ),
      [{ replacement: freshPairing, archive: digest, retired }],
    );
    const [held] = await retainedArchiveFiles(db);
    const copy = await describePayload(
      restoreArchiveRoot(home.directory),
      held.sha256,
    );
    assertEquals(copy.sha256, held.sha256);
    assertEquals(
      (await Deno.stat(join(restoreArchiveRoot(home.directory), held.sha256)))
        .mode! & 0o777,
      0o400,
    );
    assert((await hp.connection(freshPairing)).state === 'paired');
    const claim: ArchiveClaim = {
      archive: digest,
      retired,
      oldBinding: old.fingerprint,
    };
    const readProof = function readProof(pairing: string, txnId: string) {
      return readBoundArchiveOwner(
        homeSettings.config.store,
        home,
        pairing,
        self,
        claim,
        { kind: 'server', id: null, path: 'server/data.db' },
        (db, grant) => readArchivedIngress(db, grant, origin.name, txnId),
      );
    };
    assertEquals(await readProof(freshPairing, txnId), original);
    assertEquals(await readProof(freshPairing, 'absent-at-cut'), null);
    assertEquals(await readProof(retired, txnId), null);
    const delivered: string[] = [];
    let loseChildReceipt = false;
    const openDrain = function openDrain(bound: boolean) {
      return new HomeIngress(db, {
        peer: slot,
        pairing: freshPairing,
        pairings: hp,
        readRetainedIngress: bound
          ? (input, from, transaction) =>
            readBoundArchiveOwner(
              homeSettings.config.store,
              home,
              freshPairing,
              self,
              input,
              { kind: 'server', id: null, path: 'server/data.db' },
              (db, grant) => readArchivedIngress(db, grant, from, transaction),
            )
          : undefined,
        async readRetainedDeviceView(input, users) {
          return await readBoundArchiveOwner(
            homeSettings.config.store,
            home,
            freshPairing,
            self,
            input,
            { kind: 'tenants', id: self, path: tenantPath },
            async function readArchivedViews(db) {
              const views = new Map<string, string[] | null>();
              for (const user of users) {
                views.set(user, await archivedDeviceView(db, user));
              }
              return views;
            },
          ) ?? new Map();
        },
        readRetainedDeviceRouting: (input, from, raw) =>
          readBoundIngressRouting(
            homeSettings.config.store,
            home,
            freshPairing,
            self,
            input,
            from,
            raw,
          ),
        async routeRetainedDevice(origin, raw, view, routing) {
          const result = await toDevice.ingress(
            origin,
            raw,
            undefined,
            freshPairing,
            view,
            routing,
          );
          if (loseChildReceipt) {
            loseChildReceipt = false;
            throw new Error('retained ingress lost after tenant commit');
          }
          return result;
        },
        transaction: {
          self,
          store: home,
          keys: fakeKeyResolver(origin, linkOrigin),
          fetcher: fakeFetcher({}).fetcher,
          edus: {
            dispatch: (_origin, raw) => {
              delivered.push(eduEnvelope(raw).type);
              return Promise.resolve();
            },
          },
        },
      });
    };
    const present = async function present(
      operationId: string,
      transaction: string,
      bytes: string,
      bound = true,
    ) {
      const record = await sender.append('home', {
        source: slot,
        incarnation: node.incarnation,
        stream: 'ingress:' + origin.name,
        type: 'ingress',
        version: 4,
        operationId,
        payload: {
          kind: 'retained-ingress',
          claim,
          origin: origin.name,
          txnId: transaction,
          bytes,
        },
      });
      await journal.receive(slot, [record]);
      const drain = openDrain(bound);
      assertEquals(await drain.apply(journal, record), true);
      assertEquals(await drain.apply(journal, record), false);
      return (await journal.result(slot, 'in', record, record))?.result;
    };
    assertEquals(await present('not-bound', txnId, original, false), {
      disposition: 'refused',
      receipt: { reason: 'archive acceptance is not bound or is absent' },
    });
    assertEquals(await present('absent', 'absent-at-cut', original), {
      disposition: 'refused',
      receipt: { reason: 'archive acceptance is not bound or is absent' },
    });
    assertEquals(await present('changed', txnId, original + ' '), {
      disposition: 'refused',
      receipt: { reason: 'archive acceptance bytes differ' },
    });
    assertEquals(delivered, []);
    const receipt = {
      kind: 'ingress',
      origin: origin.name,
      txnId,
      rooms: [],
      edus: [{ index: 0, kind: 'processed', type: 'm.test' }],
    };
    assertEquals(await present('original', txnId, original), {
      disposition: 'applied',
      receipt,
    });
    assertEquals(await present('duplicate', txnId, original), {
      disposition: 'known',
      receipt,
    });
    assertEquals(delivered, ['m.test']);
    const presentWildcard = async function presentWildcard(id: string) {
      const bytes = await readArchivedIngress(
        edgeDB,
        old.grant,
        origin.name,
        id,
      );
      assert(bytes !== null);
      return await present(id, id, bytes).catch((error: unknown) => error);
    };
    loseChildReceipt = true;
    const lost = await presentWildcard('first-wildcard');
    assertEquals(
      (lost as Error).message,
      'retained ingress lost after tenant commit',
    );
    const homeTenant = await home.tenant(self);
    const initialInbox = await homeTenant.query(
      'SELECT device_id,source_id FROM to_device_inbox',
    );
    assertEquals(initialInbox.map((row) => row.device_id), ['KEEP']);
    const first = await presentWildcard('first-wildcard');
    assert(
      !(first instanceof Error),
      `retained wildcard must finish the owed routing to the archive/live intersection: ${first}`,
    );
    assertEquals(
      await homeTenant.query('SELECT device_id,source_id FROM to_device_inbox'),
      initialInbox,
    );
    const { receipt: { edus: [{ receipt: frozen }] } } = first as {
      receipt: { edus: [{ receipt: { routes: { creations?: string[] }[] } }] };
    };
    const [keep] = await homeTenant.query(
      "SELECT incarnation FROM authority_devices WHERE localpart='alice' AND device_id='KEEP'",
    );
    assert(typeof keep.incarnation === 'string');
    assertEquals(frozen.routes.map((route) => route.creations), [[
      keep.incarnation,
    ], [keep.incarnation]]);
    const terminal = await presentWildcard('no-view');
    assertEquals((terminal as { disposition: string }).disposition, 'terminal');
    assert(JSON.stringify(terminal).includes('no archived device view'));
    const next = await presentWildcard('next-wildcard');
    assertEquals((next as { disposition: string }).disposition, 'applied');
    assertEquals(
      await homeTenant.query(
        'SELECT device_id FROM to_device_inbox ORDER BY msg_pos',
      ),
      [{ device_id: 'KEEP' }, { device_id: 'KEEP' }],
    );
    assertEquals(
      await toDevice.export('alice', freshPairing),
      [],
      'ordinary device reader must never receive the retained creation cut',
    );
    const retainedRecords = await toDevice.export('alice', freshPairing, true);
    assert(retainedRecords.length > 0);
    for (const record of retainedRecords) {
      const payload = record.payload as {
        body: { operation: { kind: string; value: { creations?: string[] } } };
      };
      const operation = payload.body.operation;
      if (operation.kind === 'route') {
        assertEquals(record.version, 2);
        assertEquals(operation.value.creations, [keep.incarnation]);
      } else assertEquals(record.version, 1);
    }
    await assertRejects(
      () =>
        toDevice.ingress(
          origin.name,
          lostChildEdu.content,
          savedTenantReceipt,
          freshPairing,
        ),
      Error,
      'signed semantic routes',
    );
    loseChildReceipt = true;
    assertEquals(
      (await presentWildcard(lostChildId) as Error).message,
      'retained ingress lost after tenant commit',
    );
    const afterExpansion = await homeTenant.query(
      'SELECT device_id,source_id FROM to_device_inbox ORDER BY msg_pos',
    );
    assertEquals(afterExpansion.map((row) => row.device_id), [
      'KEEP',
      'KEEP',
      'KEEP',
    ]);
    const recoveredChild = await presentWildcard(lostChildId);
    assert(
      !(recoveredChild instanceof Error),
      `retained ingress must recover the committed tenant receipt: ${recoveredChild}`,
    );
    const recovered = (recoveredChild as {
      receipt: {
        edus: [{ receipt: Awaited<ReturnType<typeof toDevice.ingress>> }];
      };
    }).receipt.edus[0].receipt;
    assertEquals(
      recovered.routes,
      savedTenantReceipt.routes,
      'a committed historical wildcard selector must not be reclassified as never routed',
    );
    assertEquals(
      recovered.outcomes?.map((fact) =>
        fact.kind === 'expansion' &&
        [
          fact.value.routeId,
          fact.value.targets.map((target) => target.deviceId),
        ]
      ),
      savedTenantReceipt.routes.map((
        route,
      ) => [route.routeId, route.owner === 'home' ? ['KEEP'] : []]),
    );
    assertEquals(
      await homeTenant.query(
        'SELECT device_id,source_id FROM to_device_inbox ORDER BY msg_pos',
      ),
      afterExpansion,
    );
    await edge.close();
    await Deno.rename(edge.directory, join(root, 'retired-store'));
    const archivedBeforeReplay = await describePayload(bundle, 'manifest.json');
    const inboxEntries = (await restoredReplayEntries(restored)).filter((
      { family },
    ) => family === 'todevice');
    const currentSender = await deviceIdentity(tenant, 'alice', 'KEEP');
    await tenant.tx(function admitNativeInboxCollision(tx) {
      return tx.toDevice.send(
        currentSender,
        self,
        'm.room.encrypted',
        'home-collision',
        collisionMessage,
        [{
          user: '@alice:' + self,
          id: 'ABSENT',
          content: { ciphertext: 'native collision body' },
        }],
        config().e2ee,
        { enabled: true, maxBytes: 1048576 },
      );
    });
    const collisionAdmission = await homeTenant.query(
      "SELECT payload_hash FROM to_device_admissions WHERE kind='client' AND message_id=?",
      [collisionMessage],
    );
    assertEquals(collisionAdmission.length, 1);
    const collisionEntries = inboxEntries.filter(({ resource, locator }) =>
      locator.key[0] === 'to_device_operations' &&
      collidingRoutes.some((id) => resource.includes(id))
    );
    assertEquals(
      collisionEntries.length,
      3,
      'both colliding routes and the dependent expansion are inventoried',
    );
    const linkInputs = (await restoredReplayEntries(restored)).filter((entry) =>
      entry.family === 'ingress' && entry.resource === linkOrigin.name
    );
    const linkInput = linkInputs.find((entry) =>
      entry.locator.key[2] === linkTxn
    );
    assert(linkInput);
    await (await openJournalClient(hp, freshPairing, tls.home)).hello();
    assertEquals(
      (await restoredReplayEntries(restored)).find(({ id }) =>
        id === linkInput.id
      )?.result,
      null,
      'a legacy hello leaves the archived entry pending',
    );
    assertEquals(
      (await sender.streams('home', 'out')).some(({ stream }) =>
        stream === 'ingress:' + linkOrigin.name
      ),
      false,
      'no retained archive placement without negotiated support',
    );
    const client = await openJournalClient(hp, freshPairing, tls.home, readers);
    const sendDomainAck = client.ack.bind(client);
    const finalAcks: unknown[] = [];
    const lostDomainFinal = new Error(
      'home settled before the facade received the final result',
    );
    let loseDomainFinal = false;
    let loseInboxOwner = true;
    const lostInboxOwner = new Error(
      'replacement interrupted before the home inbox owner commit',
    );
    let loseInboxFinal = true;
    const lostInboxFinal = new Error(
      'home inbox committed before the facade saved the result',
    );
    const inboxAcks: unknown[] = [];
    client.ack = async function observeDomainAck(stream, ack, signal) {
      if (stream.stream === 'to-device:@alice:' + self) {
        const final = ack.results.find(({ result }) =>
          JSON.stringify(result).includes(originalMessage)
        );
        if (final) {
          inboxAcks.push(final);
          if (loseInboxFinal) throw lostInboxFinal;
        }
      }
      if (stream.stream === 'domain:' + receiptUser) {
        const final = ack.results.find(({ result }) => {
          const outcome = result as {
            disposition?: string;
            receipt?: { operationId?: string };
          };
          return outcome.disposition === 'applied' &&
            outcome.receipt?.operationId === firstReceipt.operationId;
        });
        if (final) {
          finalAcks.push(final);
          if (loseDomainFinal) throw lostDomainFinal;
        }
      }
      return await sendDomainAck(stream, ack, signal);
    };
    const drain = openDrain(true);
    const roomStream = 'room:' + archivedRoom.roomId;
    const knownStream = 'room:' + knownRoomId;
    const facadeKeys = new FacadeKeys(
      restored,
      node.signer(),
      node.publicKey,
      replacement,
    );
    await publishKeyDocument(
      db,
      tenant.signer(),
      tenant.publicB64,
      function cosignRoomKeys(_id, doc) {
        return facadeKeys.cosign(doc);
      },
    );
    const roomOwner = new RoomReplicas(
      home,
      hp,
      self,
      productionKeyResolver(
        homeVerificationKeys(db, tenant.signer(), tenant.publicB64),
      ),
    );
    const roomEntries = (await restoredReplayEntries(restored)).filter(
      (entry) =>
        entry.family === 'room' && entry.resource === archivedRoom.roomId,
    );
    assert(
      roomEntries.length > 0,
      'backup must inventory original room writes',
    );
    const publishedRoom = function publishedRoom(scope = roomStream) {
      return sender.streams('home', 'out').then((streams) =>
        streams.some(({ stream }) => stream === scope)
      );
    };
    await client.hello();
    await replay.changed();
    const checkRestoredMedia = async function checkRestoredMedia() {
      const homeMediaRoot = homeSettings.config.media.root;
      const mediaCopy = new HomeMediaCopies(tenant, homeMediaRoot);
      const mediaFailures: unknown[] = [];
      await mediaCopy.reconcile(
        slot,
        (route, fields, signal) => client.pullMedia(route, fields, signal),
        limits,
        (failure) => mediaFailures.push(failure),
      );
      const { grant: mediaGrant } = await hp.connection(freshPairing);
      assert(mediaGrant);
      const page = await client.pullMedia('media-manifests', {
        after: '',
        ...limits,
        retained: true,
      });
      assert(Array.isArray(page.manifests));
      const offers = page.manifests.map((raw) =>
        retainedMediaOf(raw, self, slot)
      );
      const archivedUpload = offers.find((offer) =>
        offer.manifest.id === mediaId
      );
      assert(archivedUpload?.kind === 'upload');
      assert(
        (await proveRetainedMedia(
          homeSettings.config.store,
          home,
          mediaGrant,
          archivedUpload,
        )).proved,
      );
      const alteredOffer = {
        ...archivedUpload,
        manifest: {
          ...archivedUpload.manifest,
          sha256: sha256('different bytes'),
        },
      };
      const alteredBinding = {
        ...archivedUpload,
        claim: {
          ...archivedUpload.claim,
          oldBinding: sha256('different binding'),
        },
      };
      for (const changed of [alteredOffer, alteredBinding]) {
        const outcomes: unknown[] = [];
        await reconcileRetainedMedia(
          mediaCopy,
          self,
          slot,
          freshPairing,
          (offer) =>
            proveRetainedMedia(
              homeSettings.config.store,
              home,
              mediaGrant,
              offer,
            ),
          function pullChangedMedia(route, fields) {
            if (route === 'media-manifests') {
              return Promise.resolve({
                manifests: fields.after ? [] : [changed],
              });
            }
            assertEquals(
              route,
              'media-applied',
              'unproved media must not reach the chunk transfer',
            );
            outcomes.push(fields.result);
            return Promise.resolve({ applied: fields });
          },
          limits,
          function rejectInvalidProof(error) {
            throw error;
          },
        );
        assertEquals(outcomes.length, 1);
        assertEquals((outcomes[0] as ReplayResult).disposition, 'refused');
        assertEquals(await tenant.tx((tx) => tx.media.byId(mediaId)), null);
      }
      let lost = true;
      const confirmationLost = new Error(
        'home published before the retained confirmation reached the facade',
      );
      const uploadConfirmations: unknown[] = [];
      const chunkIds: unknown[] = [];
      const pull: MediaPull = function observeMedia(route, fields, signal) {
        if (route === 'media-chunk') chunkIds.push(fields.id);
        if (route === 'media-applied' && fields.id === mediaId) {
          uploadConfirmations.push(fields.result);
          if (lost) {
            lost = false;
            return Promise.reject(confirmationLost);
          }
        }
        return client.pullMedia(route, fields, signal);
      };
      function copyRetained() {
        return reconcileRetainedMedia(
          mediaCopy,
          self,
          slot,
          freshPairing,
          (offer) =>
            proveRetainedMedia(
              homeSettings.config.store,
              home,
              mediaGrant!,
              offer,
            ),
          pull,
          limits,
          (failure) => mediaFailures.push(failure),
        );
      }
      async function resultFor(kind: string, id: string) {
        return (await restoredReplayEntries(restored)).find((entry) =>
          entry.id === `media:${kind}:${id}`
        )?.result;
      }
      await copyRetained();
      assertEquals(mediaFailures, [confirmationLost]);
      assertEquals(await resultFor('upload', mediaId), null);
      assertEquals(
        replayErrors.filter(({ id }) => id.startsWith('media:')),
        [],
      );
      assertEquals(await scopes.scopeState('auth:@alice:' + self), 'ready');
      assertEquals(
        (await tenant.tx((tx) => tx.media.byId(mediaId)))?.media_id,
        mediaId,
        'the bound archive upload must publish at home under its original MXC',
      );
      assertEquals(
        createHash('sha256').update(
          await Deno.readFile(join(homeMediaRoot, mediaId)),
        )
          .digest('hex'),
        createHash('sha256').update(mediaBody).digest('hex'),
      );
      assertEquals(
        (await tenant.tx((tx) => tx.media.byId(reservation.mediaId)))?.state,
        'pending',
        'the bound archive reservation must remain pending at home without a body',
      );
      assertEquals(
        (await resultFor('upload', knownMedia))?.disposition,
        'known',
      );
      assertEquals(
        (await resultFor('reservation', reservation.mediaId))?.disposition,
        'waiting',
        'an acknowledged reservation remains unresolved until its body is published',
      );
      const downloaded = [...chunkIds];
      assert(downloaded.length > 0 && downloaded.every((id) => id === mediaId));
      await copyRetained();
      assertEquals(mediaFailures, [confirmationLost]);
      assertEquals(
        chunkIds,
        downloaded,
        'a lost confirmation does not transfer a second body',
      );
      assertEquals(uploadConfirmations, [
        uploadConfirmations[0],
        uploadConfirmations[0],
      ]);
      assertEquals(await resultFor('upload', mediaId), uploadConfirmations[0]);
      assertEquals(
        (await resultFor('upload', mediaId))?.disposition,
        'applied',
      );
      const attachmentId = `${roomStream}:${attachment.eventId}`;
      const mediaAndAttachment = async function mediaAndAttachment() {
        return (await restoredReplayEntries(restored)).filter((
          { id, family },
        ) => id === attachmentId || family === 'media');
      };
      assertEquals(
        nextReplayBatch(await mediaAndAttachment(), 'room'),
        [],
        'the original attachment cannot be placed before its reserved thumbnail is published',
      );

      const completion = 'later ordinary completion';
      await Deno.mkdir(freshMediaRoot, { recursive: true, mode: 0o700 });
      setConfigForTests(freshSettings.config);
      try {
        await uploadMedia(
          freshTenant,
          'alice',
          new Blob([completion]).stream(),
          { content_type: 'text/plain' },
          { reservation: reservation.mediaId },
        );
      } finally {
        setConfigForTests(base.config);
      }
      const oldReader = await openJournalClient(hp, freshPairing, tls.home);
      assert(!(await oldReader.hello()).retainedReplay);
      let ordinaryConfirmation: string | undefined;
      await mediaCopy.reconcile(
        slot,
        async function ordinaryCompletion(route, fields, signal) {
          const reply = await oldReader.pullMedia(route, fields, signal);
          if (route === 'media-applied') {
            assertEquals(fields.id, reservation.mediaId);
            assertEquals(
              canonicalJson(fields),
              canonicalJson({ id: fields.id, fingerprint: fields.fingerprint }),
            );
            ordinaryConfirmation = canonicalJson(reply.applied);
            assertEquals(ordinaryConfirmation, canonicalJson(fields));
          }
          return reply;
        },
        limits,
        function rejectOrdinaryCompletion(error) {
          throw error;
        },
      );
      assert(ordinaryConfirmation);
      assertEquals(
        (await tenant.tx((tx) => tx.media.byId(reservation.mediaId)))?.state,
        'uploaded',
      );
      assertEquals(
        await Deno.readTextFile(join(homeMediaRoot, reservation.mediaId)),
        completion,
      );
      await client.hello();
      await replay.changed();
      await copyRetained();
      assertEquals(mediaFailures, [confirmationLost]);
      assertEquals(
        (await resultFor('reservation', reservation.mediaId))?.disposition,
        'applied',
      );
      assertEquals(
        nextReplayBatch(await mediaAndAttachment(), 'room').flat().map((
          { id },
        ) => id),
        [attachmentId],
      );
      await freshCache.close();
    };
    assertEquals(
      await publishedRoom(),
      false,
      'enrollment is not room readiness',
    );
    const memberships = new MembershipOperations(home, tenant, hp);
    const users = await tenant.tx((tx) => tx.publicReplica.users());
    const membershipScope = 'membership:' + inviteTarget;
    // The archived invite must stay absent at home until replay. Use a separate
    // ordinary home invite to exercise a newly appended membership stream.
    const wakeTarget = '@bob:' + self;
    const wakeRoom = '!wake-invite:' + origin.name;
    const { event_id: wakeId, ...wakeInvite } = await remoteEvent(
      wakeRoom,
      origin,
      '11',
      {
        type: 'm.room.member',
        sender: '@sender:' + origin.name,
        state_key: wakeTarget,
        content: { membership: 'invite' },
        prev_events: [],
        auth_events: [],
      },
    );
    await receiveInvite(
      wakeRoom,
      String(wakeId),
      {
        room_version: '11',
        event: wakeInvite,
        invite_room_state: [],
      },
      origin.name,
      {
        store: home,
        server: db,
        signer: tenant.signer(),
        keys: fakeKeyResolver(origin),
        self,
        wake() {},
      },
    );
    const bootstrapMemberships = async function bootstrapMemberships() {
      const declared = Promise.withResolvers<void>();
      const pending = new Set(users);
      const wakes: Stream[] = [];
      const membershipExports = startMembershipExports({
        store: home,
        server: db,
        tenant,
        pollseconds: 3600,
        users: () => Promise.resolve(users),
        async emit(localpart) {
          const records = await memberships.bootstrap(localpart, freshPairing);
          pending.delete(localpart);
          // Empty inventories still complete even though they do not wake the link.
          if (!pending.size) declared.resolve();
          return records;
        },
        changed(streams) {
          wakes.push(...streams);
        },
        failed: declared.reject,
      });
      try {
        await declared.promise;
      } finally {
        // Wait for the exporter to deliver notifications from admitted emits.
        await membershipExports.close();
      }
      return wakes;
    };
    assertEquals(
      await bootstrapMemberships(),
      [{
        source: 'home',
        incarnation: freshPairing,
        stream: 'membership:' + wakeTarget,
      }],
      'the newly appended membership stream wakes exactly once',
    );
    assertEquals(
      await bootstrapMemberships(),
      [],
      'idempotent membership bootstrap does not wake the link',
    );
    const knownHome = await openRoom(home, knownRoomId);
    const knownCut = await knownHome.tx((tx) => tx.changes.head());
    const knownBootstrap = await exportRoomReplica(
      home,
      knownHome,
      self,
      slot,
      freshPairing,
      2,
    );
    assert(knownBootstrap);
    const inventory = await exportDirectoryReplica(
      home,
      tenant,
      slot,
      freshPairing,
      2,
    );
    assert(inventory);
    const projectionLost = new Error(
      'retained genesis stopped before projection',
    );
    const roomFailures: { stream: string; error: unknown }[] = [];
    const membershipEffects: {
      kind: string;
      display: unknown;
      receipt: unknown;
    }[] = [];
    const inviteDisplay = async function inviteDisplay() {
      return await db.query(
        'SELECT * FROM prejoin_memberships WHERE room_id=?',
        [inviteRoom],
      );
    };
    const inviteReceiptRows = async function inviteReceiptRows() {
      return await db.query(
        'SELECT result_json FROM membership_operations WHERE operation=?',
        [inviteOperation],
      );
    };
    const reconciler = new JournalReconciler({
      client,
      journal,
      limits,
      async apply(stream) {
        if (stream.stream.startsWith('domain:')) {
          try {
            return await new DomainOperations(home, tenant, hp).apply(
              journal,
              stream,
              freshPairing,
              (claim, operation) =>
                readBoundDomain(
                  homeSettings.config.store,
                  home,
                  freshPairing,
                  self,
                  claim,
                  operation,
                ),
            );
          } catch (error) {
            if (
              error instanceof LinkError && error.code === 'LINK_UNAVAILABLE'
            ) return false;
            throw error;
          }
        }
        if (stream.stream.startsWith('authority:')) {
          return await new AccountSnapshots(home, tenant, hp).applyFromFacade(
            journal,
            freshPairing,
            stream,
            (claim, input) =>
              readBoundCredential(
                homeSettings.config.store,
                home,
                freshPairing,
                self,
                claim,
                input,
              ),
          );
        }
        if (isKeyStream(stream)) {
          return await deviceOwner.apply(
            journal,
            stream,
            freshPairing,
            function readOldConsumption(claim, locator) {
              return readBoundDevice(
                homeSettings.config.store,
                home,
                freshPairing,
                self,
                claim,
                locator,
              );
            },
          );
        }
        if (stream.stream.startsWith('to-device:')) {
          return await toDevice.apply(
            journal,
            stream,
            freshPairing,
            async function readInboxBeforeOwner(claim, locator) {
              const original = await readRetiredInbox(claim, locator);
              if (
                loseInboxOwner && original?.operation?.kind === 'route' &&
                original.operation.value.origin.id === originalMessage
              ) {
                throw lostInboxOwner;
              }
              return original;
            },
          );
        }
        if (stream.stream.startsWith('room:')) {
          return await roomOwner.apply(journal, stream, freshPairing);
        }
        if (stream.stream.startsWith('membership:')) {
          const record = await journal.next(slot, stream);
          const applied = await memberships.apply(
            journal,
            stream,
            fakeKeyResolver(origin),
            freshPairing,
            function readRetiredMembership(claim, kind, operation) {
              return readBoundMembership(
                homeSettings.config.store,
                home,
                freshPairing,
                self,
                claim,
                kind,
                operation,
              );
            },
          );
          if (
            applied && record && stream.stream === 'membership:' + inviteTarget
          ) {
            membershipEffects.push({
              kind: (record.payload as { kind: string }).kind,
              display: await inviteDisplay(),
              receipt: await inviteReceiptRows(),
            });
          }
          return applied;
        }
        const record = await journal.next(slot, stream);
        return record ? await drain.apply(journal, record) : false;
      },
      failed(error, stream) {
        if (
          error === lostDomainFinal || error === lostInboxFinal ||
          error === lostInboxOwner
        ) return;
        if (stream?.stream.startsWith('room:')) {
          roomFailures.push({ stream: stream.stream, error });
          return;
        }
        throw error;
      },
    });
    const replayPass = async function replayPass() {
      // This fixture has no running Home worker. Drain facade publication
      // before asking the next Home pass to discover its outgoing heads.
      await replay.changed();
      await reconciler.reconcile();
      await reconciler.drain();
    };
    const nextToDeviceEntries = async function nextToDeviceEntries() {
      return nextReplayBatch(await restoredReplayEntries(restored), 'todevice')
        .flat().map(({ id }) => id);
    };
    const linkStream = {
      source: slot,
      incarnation: node.incarnation,
      stream: 'ingress:' + linkOrigin.name,
    };
    const noticeAbort = new AbortController();
    const updates = client.notices('sse', noticeAbort.signal);
    const nextIngressNotice = async function nextIngressNotice() {
      for await (const { heads } of updates) {
        const head = heads.find(({ stream }) => stream === linkStream.stream);
        if (head?.head.sequence === 2) return head.head;
      }
      throw new Error('restore notice stream closed');
    };
    try {
      const initial = await watchdog(updates.next(), 'initial retained heads');
      assert(!initial.done);
      assertEquals(
        initial.value.heads.find(({ stream }) => stream === linkStream.stream)
          ?.head.sequence,
        1,
      );
      await reconciler.reconcile();
      await reconciler.drain();
      assertEquals(
        await watchdog(
          nextIngressNotice(),
          'final source ACK wakes the next retained ingress notice',
        ),
        (await sender.heads('home', 'out', linkStream)).received,
      );
    } finally {
      noticeAbort.abort();
      await updates.return(undefined).catch(() => {});
    }
    assertEquals(replayErrors, []);
    await replayPass();
    assertEquals(
      delivered.filter((type) => type.startsWith('m.archive_link')),
      ['m.archive_link', 'm.archive_link_next'],
      'an original mailbox admission must replay before a later admission from the same origin regardless of txn ID sort order',
    );
    assertEquals(
      (await restoredReplayEntries(restored)).find((entry) =>
        entry.id === linkInput.id
      )?.result,
      {
        disposition: 'applied',
        receipt: {
          kind: 'ingress',
          origin: linkOrigin.name,
          txnId: linkTxn,
          rooms: [],
          edus: [{ index: 0, kind: 'processed', type: 'm.archive_link' }],
        },
      },
      'a verified archive must publish its original ingress through the link and settle the exact HomeIngress result',
    );
    assertEquals(
      (await restoredReplayEntries(restored)).filter(({ id }) =>
        linkInputs.some((entry) => entry.id === id)
      ).map((entry) => entry.result?.disposition),
      ['applied', 'applied'],
    );
    assert(await sender.next('home', inventory));
    assertEquals(
      await publishedRoom(),
      false,
      'received directory is not applied readiness',
    );
    assert(await scopes.apply(sender, inventory));
    const inactiveDeviceScope = 'auth:@' + domainControls + ':' + self;
    const inactiveAuth = await sender.next('home', {
      source: 'home',
      incarnation: freshPairing,
      stream: inactiveDeviceScope,
    });
    assert(inactiveAuth, 'the ordinary pull must receive the deactivation');
    assert(await freshAccounts.apply(sender, inactiveAuth));
    assertEquals(await scopes.scopeState(inactiveDeviceScope), 'ready');
    assertEquals((await scopes.snapshot())?.cuts[membershipScope], 0);
    assertEquals(await scopes.scopeState(membershipScope), 'ready');
    assert(await sender.next('home', knownBootstrap));
    assertEquals(await scopes.scopeState(roomStream), 'absent');
    await replay.changed();
    const memberStream = {
      source: slot,
      incarnation: node.incarnation,
      stream: membershipScope,
    };
    const [firstMembership] = await restored.query(
      "SELECT operation_id FROM facade_records WHERE peer='home' AND direction='out' AND stream=? AND sequence=1",
      [memberStream.stream],
    );
    const originalLifecycle = (await restoredReplayEntries(restored)).find((
      { family, locator },
    ) => family === 'membership' && locator.key[0] === 'domain-operation');
    assert(originalLifecycle);
    assertEquals(
      firstMembership?.operation_id,
      RESTORE_OPERATION_PREFIX + originalLifecycle.id,
      'applied membership scope must place the original lifecycle dot before its invite receipt',
    );
    assertEquals(
      (await sender.heads('home', 'out', memberStream)).received.sequence,
      1,
    );
    assertEquals(replayErrors, []);
    assertEquals(
      await publishedRoom(),
      true,
      'applied directory absence releases the retained room stream',
    );
    assertEquals(
      await publishedRoom(knownStream),
      false,
      'received room suffix is not applied readiness',
    );
    const genesis = roomEntries.filter(({ unit }) =>
      unit === roomEntries[0].unit
    );
    assertEquals(genesis.length, 2);
    const previousHooks = setRoomHooks({
      ...serverRoomHooks,
      enroll(store, self, cut) {
        if (cut.roomId !== archivedRoom.roomId) {
          serverRoomHooks.enroll?.(store, self, cut);
        }
      },
      async completeExact(store, self, cut, signal) {
        if (cut.roomId === archivedRoom.roomId) throw projectionLost;
        await serverRoomHooks.completeExact?.(store, self, cut, signal);
      },
    });
    try {
      await replayPass();
      assertEquals(
        await clientRouteIds(homeTenant),
        [],
        'before the inbox owner commits there is no native route',
      );
      assertEquals(
        inboxAcks,
        [],
        'before the inbox owner commits there is no final ACK',
      );
      loseInboxOwner = false;
      await replayPass();
      const inboxAfterCommit = await homeTenant.query(
        "SELECT device_id,source_id FROM to_device_inbox WHERE json_extract(event_json,'$.content.ciphertext')=?",
        [originalMessage],
      );
      assertEquals(
        inboxAfterCommit.map(({ device_id }) => device_id),
        ['KEEP'],
        'a bound archived client route must complete its original home inbox obligation',
      );
      assert(
        inboxAcks.length > 0,
        'the home inbox receipt must survive before ACK',
      );
      const clientEntries = (await restoredReplayEntries(restored)).filter((
        { family },
      ) => family === 'todevice');
      const routesBeforeAck = clientEntries.filter(({ resource }) =>
        clientRoutes.some((id) => resource.includes(id))
      );
      assertEquals(
        routesBeforeAck.length,
        3,
        'the old edge route includes its explicit expansion',
      );
      assert(
        routesBeforeAck.some(({ result }) => result === null),
        'lost ACK leaves the exact inbox result unresolved',
      );
      loseInboxFinal = false;
      await replayPass();
      assertEquals(
        inboxAcks.at(-1),
        inboxAcks[0],
        'retry returns the same applied receipt',
      );
      // A retained ACK releases the next member of that resource on a later
      // publication pass. Drive those passes until no ready entries advance.
      let pendingInbox = await nextToDeviceEntries();
      while (pendingInbox.length > 0) {
        await replayPass();
        const next = await nextToDeviceEntries();
        if (canonicalJson(next) === canonicalJson(pendingInbox)) break;
        pendingInbox = next;
      }
      assertEquals(
        await clientRouteIds(homeTenant),
        clientRoutes,
        'retain both original route IDs',
      );
      assertEquals(
        await homeTenant.query(
          "SELECT device_id,source_id FROM to_device_inbox WHERE json_extract(event_json,'$.content.ciphertext')=?",
          [originalMessage],
        ),
        inboxAfterCommit,
        'retry does not enqueue the target again',
      );
      assertEquals(
        await homeTenant.query(
          "SELECT json_extract(payload_json,'$.value.targets') AS targets FROM to_device_operations WHERE source=? AND incarnation=? AND kind='expansion' AND json_extract(payload_json,'$.value.routeId') IN (?,?)",
          [slot, oldNode.incarnation, ...clientRoutes],
        ),
        [{ targets: '[]' }],
        'preserve the explicitly empty retired-facade disposition',
      );
      const cancelled = await homeTenant.query(
        "SELECT kind,payload_json FROM to_device_operations WHERE source=? AND incarnation=? AND json_extract(payload_json,'$.value.routeId') IN (SELECT route_id FROM to_device_routes WHERE json_extract(payload_json,'$.origin.id')=?) ORDER BY sequence",
        [slot, oldNode.incarnation, cancelledMessage],
      );
      const cancellation = cancelled.find(({ kind }) => kind === 'cancel');
      assert(
        cancellation,
        'retain a proved old target cancellation, not just its selector',
      );
      const expansion = cancelled.find(({ kind, payload_json }) =>
        kind === 'expansion' && String(payload_json).includes(cancelledMessage)
      );
      assert(expansion);
      assertEquals(
        JSON.parse(String(cancellation.payload_json)).value.targetIds,
        JSON.parse(String(expansion.payload_json)).value.targets.map((
          { targetId }: { targetId: string },
        ) => targetId),
      );
      assertEquals(
        await homeTenant.query(
          "SELECT device_id FROM to_device_inbox WHERE json_extract(event_json,'$.content.ciphertext')=?",
          [cancelledMessage],
        ),
        [],
        'a proved cancelled target must not be enqueued',
      );
      const legacy = (await restoredReplayEntries(restored)).find((
        { locator },
      ) =>
        locator.key[0] === 'to_device_transactions' &&
        locator.key[1].includes(clientTxn)
      );
      assertEquals(legacy?.result, {
        disposition: 'terminal',
        receipt: { link: 'unprovable' },
      });
      assertEquals(
        await homeTenant.query(
          'SELECT txn_id FROM to_device_transactions WHERE txn_id=?',
          [clientTxn],
        ),
        [],
      );
      const finishedInbox = await restoredReplayEntries(restored);
      for (const collision of collisionEntries) {
        assertEquals(
          finishedInbox.find(({ id }) => id === collision.id)?.result,
          {
            disposition: 'refused',
            receipt: {
              reason: 'M_BAD_JSON: to-device operation identity changed',
            },
          },
        );
      }
      assertEquals(
        await homeTenant.query(
          "SELECT payload_hash FROM to_device_admissions WHERE kind='client' AND message_id=?",
          [collisionMessage],
        ),
        collisionAdmission,
        'the live admission survives a retained same-ID collision',
      );
      const retriedMessage = '4d7f8270-ae24-456b-bdf7-81fc6166263f';
      const retryClientSend = async function retryClientSend(source: string) {
        await tenant.tx(function sendOnCurrentOwner(tx) {
          return tx.toDevice.send(
            currentSender,
            self,
            'm.room.encrypted',
            clientTxn,
            source,
            [{
              user: '@alice:' + self,
              id: 'KEEP',
              content: { ciphertext: retriedMessage },
            }],
            config().e2ee,
            { enabled: true, maxBytes: 1048576 },
          );
        });
      };
      await retryClientSend(retriedMessage);
      await retryClientSend(crypto.randomUUID());
      assertEquals(
        await homeTenant.query(
          "SELECT device_id FROM to_device_inbox WHERE json_extract(event_json,'$.content.ciphertext')=?",
          [retriedMessage],
        ),
        [{ device_id: 'KEEP' }],
        'the ordinary retry is a new send, then its new receipt deduplicates',
      );
      const [nativeRoute] = await homeTenant.query(
        "SELECT payload_json FROM to_device_operations WHERE source='home' AND kind='route' AND json_extract(payload_json,'$.value.origin.id')=? AND json_extract(payload_json,'$.value.owner')='home'",
        [retriedMessage],
      );
      const operation = JSON.parse(String(nativeRoute.payload_json));
      const ordinaryBody = {
        kind: 'to-device',
        server: self,
        pairing: freshPairing,
        grantRevision: (await replacement.active()).body.revision,
        ownerRevision:
          (freshControl.payload as { body: OwnerControl }).body.revision,
        localpart: 'alice',
        source: 'home',
        incarnation: operation.incarnation,
        operation,
      };
      const ordinaryId = 'to-device:' +
        createHash('sha256').update(canonicalJson([
          freshPairing,
          ordinaryBody.grantRevision,
          ordinaryBody.ownerRevision,
          operation.operationId,
        ])).digest('hex');
      const ordinary = (await toDevice.export('alice', freshPairing, true))
        .find(({ operationId }) => operationId === ordinaryId);
      assert(ordinary, 'native send must still publish the existing v1 route');
      assertEquals(
        canonicalJson({
          type: ordinary.type,
          version: ordinary.version,
          stream: ordinary.stream,
          source: ordinary.source,
          incarnation: ordinary.incarnation,
          operationId: ordinary.operationId,
          payload: ordinary.payload,
        }),
        canonicalJson({
          type: 'to-device',
          version: 1,
          stream: 'to-device:@alice:' + self,
          source: 'home',
          incarnation: freshPairing,
          operationId: ordinaryId,
          payload: {
            body: ordinaryBody,
            signature: await tenant.signer().sign(canonicalJson(ordinaryBody)),
          },
        }),
        'even with retained support an ordinary route keeps its signed v1 bytes',
      );
      const genesisFailures = roomFailures.filter(({ stream }) =>
        stream === roomStream
      );
      assert(
        genesisFailures.length > 0 &&
          genesisFailures.every(({ error }) => error === projectionLost),
        'retained genesis must commit before entering exact projection',
      );
      assertEquals(
        (await restoredReplayEntries(restored)).filter(({ id }) =>
          genesis.some((entry) => entry.id === id)
        ).map(({ result }) => result),
        [null, null],
        'neither genesis result can be acknowledged before projection',
      );
      const room = await openRoom(home, archivedRoom.roomId);
      for (const entry of genesis) {
        assertEquals(
          (await room.tx((tx) => tx.events.getStatus(entry.locator.key[0])))
            ?.grounding,
          'grounded',
        );
      }
      roomFailures.length = 0;
      setRoomHooks(serverRoomHooks);
      await replayPass();
      assertEquals(
        roomFailures.some(({ error }) => error === projectionLost),
        false,
      );
    } finally {
      setRoomHooks(previousHooks);
    }
    const firstRoomEntry = roomEntries[0];
    assertEquals(
      (await restoredReplayEntries(restored)).find(({ id }) =>
        id === firstRoomEntry.id
      )
        ?.result?.disposition,
      'applied',
      'an applied directory proving absence must release the original archived room creation through the link',
    );
    assertEquals(
      (await restoredReplayEntries(restored)).filter(({ id }) =>
        genesis.some((entry) => entry.id === id)
      ).map(({ result }) => result?.disposition),
      ['applied', 'applied'],
      'retry after native commit must preserve both applied receipts, not reclassify as known',
    );
    assert(
      await (await openRoom(home, archivedRoom.roomId)).tx((tx) =>
        tx.events.get(firstRoomEntry.locator.key[0])
      ),
    );
    // The ordinary createRoom also authored initial state after the native
    // genesis unit. Settle those exact predecessors before observing media.
    for (const predecessor of roomEntries) {
      if (predecessor.locator.key[0] === attachment.eventId) break;
      if (predecessor.unit !== undefined) continue;
      await replayPass();
      assertEquals(
        (await restoredReplayEntries(restored)).find(({ id }) =>
          id === predecessor.id
        )?.result?.disposition,
        'applied',
        'original initial state must settle before the attachment',
      );
    }
    const attachmentOperation =
      `${RESTORE_OPERATION_PREFIX}${roomStream}:${attachment.eventId}`;
    const attachmentPlacements = async function attachmentPlacements() {
      return (await restored.query(
        "SELECT operation_id FROM facade_records WHERE direction='out' AND operation_id=?",
        [attachmentOperation],
      )).length;
    };
    assertEquals(
      await attachmentPlacements(),
      0,
      'an unresolved upload holds the original attachment placement',
    );
    await checkRestoredMedia();
    assertEquals(
      await attachmentPlacements(),
      1,
      'the settled media and genesis must release exact attachment placement',
    );
    await replayPass();
    assertEquals(
      (await restoredReplayEntries(restored)).find(({ id }) =>
        RESTORE_OPERATION_PREFIX + id === attachmentOperation
      )?.result?.disposition,
      'applied',
      'the room owner acknowledges the original attachment after publication',
    );
    assertEquals(
      (await (await openRoom(home, archivedRoom.roomId)).tx((tx) =>
        tx.events.getStatus(attachment.eventId)
      ))?.grounding,
      'grounded',
      'publication releases the original attachment at the home room owner',
    );
    const droppedEntries = (await restoredReplayEntries(restored)).filter((
      entry,
    ) =>
      entry.family === 'room' && entry.resource === droppedRoomId &&
      entry.unit !== undefined
    );
    assertEquals(droppedEntries.length, 2);
    assertEquals(
      droppedEntries.map(({ result }) => result),
      droppedEntries.map(() => ({
        disposition: 'terminal' as const,
        receipt: {
          roomId: droppedRoomId,
          reason: 'room-dropped',
        },
      })),
      'a dropped genesis settles every member with the same terminal reason',
    );
    await assertRejects(
      () => openRoom(home, droppedRoomId),
      Deno.errors.NotFound,
    );
    const forward = new RoomReplicas(fresh, replacement, self, oldRoomKeys);
    assertEquals(knownBootstrap.version, 2);
    assertEquals(
      (knownBootstrap.payload as { kind: string }).kind,
      'room-replica',
    );
    assert(await forward.apply(sender, knownBootstrap));
    await replay.changed();
    assertEquals(
      await publishedRoom(knownStream),
      true,
      'ordinary applied room releases its retained inputs',
    );
    const knownEntries = (await restoredReplayEntries(restored)).filter((
      entry,
    ) => entry.family === 'room' && entry.resource === knownRoomId);
    assert(knownEntries.length > 2);
    for (const _entry of knownEntries) {
      await replayPass();
    }
    const knownResults = (await restoredReplayEntries(restored)).filter((
      { id },
    ) => knownEntries.some((entry) => entry.id === id));
    const knownOnly = knownResults.filter(({ locator }) =>
      locator.key[0] !== evidenceChild.eventId &&
      locator.key[0] !== afterRetirement.eventId
    );
    assertEquals(
      knownOnly.map(({ result }) => result?.disposition),
      knownOnly.map(() => 'known' as const),
      'grounded historical room events reconcile as known without another effect',
    );
    assertEquals(
      knownResults.find(({ locator }) =>
        locator.key[0] === evidenceChild.eventId
      )?.result?.disposition,
      'applied',
      'retained evidence-only event must ground through verified missing history',
    );
    assertEquals(
      (await knownHome.tx((tx) => tx.events.getStatus(evidenceChild.eventId)))
        ?.grounding,
      'grounded',
    );
    assertEquals(
      (await knownHome.tx((tx) => tx.events.getStatus(closureParent.eventId)))
        ?.grounding,
      'grounded',
    );
    assertEquals(
      knownResults.find(({ locator }) =>
        locator.key[0] === afterRetirement.eventId
      )?.result?.disposition,
      'refused',
      'an original signature beyond the retired key validity floor must not replay',
    );
    const roomChanges = await knownHome.tx(async (tx) =>
      tx.changes.after(knownCut, await tx.changes.head() - knownCut)
    );
    assertEquals(
      roomChanges.map(({ kind, event }) => [kind, event]),
      [
        ['history', closureParent.eventId],
        ['transition', evidenceChild.eventId],
      ],
      'history must precede the one live candidate effect, with no new delivery intent',
    );
    assertEquals(
      await describePayload(bundle, 'manifest.json'),
      archivedBeforeReplay,
    );
    await replayPass();
    const inviteReceipts = await inviteReceiptRows();
    assertEquals(
      inviteReceipts.map(({ result_json }) => JSON.parse(String(result_json))),
      [archivedInvite],
      'a facade-only countersignature must settle at home as the exact native invite result',
    );
    assertEquals(membershipEffects.map(({ kind }) => kind), [
      'retained-lifecycle',
      'retained-invite',
    ]);
    const display = await inviteDisplay();
    assertEquals(display.map(({ event_id, status }) => [event_id, status]), [[
      inviteId,
      'pending',
    ]]);
    assertEquals(membershipEffects.map((effect) => effect.display), [
      display,
      display,
    ]);
    assertEquals(membershipEffects.map((effect) => effect.receipt), [
      [],
      inviteReceipts,
    ]);
    assertEquals(
      (await restoredReplayEntries(restored)).filter(({ family }) =>
        family === 'membership'
      ).map(({ result }) => result?.disposition),
      ['applied', 'applied'],
    );
    const retryDeps = {
      store: home,
      server: db,
      signer: {
        serverName: self,
        keyId: tenant.signer().keyId,
        prepare() {
          throw new Error('an exact invite retry must not prepare a signer');
        },
        sign() {
          throw new Error('an exact invite retry must not sign');
        },
      },
      keys: fakeKeyResolver(origin),
      self,
      wake() {},
    };
    assertEquals(
      await receiveInvite(
        inviteRoom,
        inviteId,
        inviteBody,
        origin.name,
        retryDeps,
      ),
      archivedInvite,
      'the ordinary public retry must return the committed signature without signing anew',
    );
    const changedInvite = structuredClone(inviteBody);
    changedInvite.event.content = {
      ...changedInvite.event.content,
      reason: 'a different input',
    };
    const error = await assertRejects(
      () =>
        receiveInvite(
          inviteRoom,
          inviteId,
          changedInvite,
          origin.name,
          retryDeps,
        ),
      MatrixError,
      'membership operation material changed',
    );
    assertEquals([error.status, error.errcode], [400, 'M_BAD_JSON']);
    assertEquals(
      await inviteDisplay(),
      display,
      'receipt replay and ordinary retries cannot change the lifecycle display',
    );
    // This fixture drives hello explicitly. An ACK publishes the next entry
    // on the same resource, but drain only joins work from the current pass.
    let completedDeviceFacts = await restoredReplayEntries(restored);
    for (const _entry of archivedDeviceEntries) {
      if (!nextReplayBatch(completedDeviceFacts, 'device').length) break;
      await replayPass();
      completedDeviceFacts = await restoredReplayEntries(restored);
    }
    const overlayResults = completedDeviceFacts.filter(({ locator }) =>
      locator.key[0] === 'signature_operations' &&
      locator.key[1] === originalOverlay.operationId
    );
    assertEquals(overlayResults.map(({ result }) => result), [{
      disposition: swappedReceipt ? 'known' : 'applied',
      receipt: { operationId: originalOverlay.operationId },
    }], 'the original verified overlay must settle exactly once');
    assertEquals(
      await homeKeyDB.query(
        'SELECT payload_json FROM signature_operations WHERE operation_id=?',
        [originalOverlay.operationId],
      ),
      [{ payload_json: canonicalJson(originalOverlay) }],
    );
    const homePublicView = await tenant.tx(function queryRetainedOverlay(tx) {
      return tx.e2ee.query(
        'key-case',
        [spareDevice],
        spareUser,
        spareUser,
        config().e2ee.maxkeys,
      );
    });
    assertEquals(homePublicView[spareDevice], {
      ...signedHomeKey,
      unsigned: { device_display_name: 'Home renamed' },
    });
    assertEquals(
      await homeKeyDB.query(
        'SELECT stream_id,payload FROM retained_device_deltas WHERE localpart=? AND stream_id=?',
        ['key-case', Number(originalReset.stream_id)],
      ),
      [originalReset],
      'the original overlay reset keeps its ID and body',
    );
    const archivedDeviceDots = archivedDeviceChanges.map(({ payload }) =>
      JSON.parse(String(payload)).operation.operationId as string
    );
    assertEquals(
      completedDeviceFacts.filter(({ locator }) =>
        locator.key[0] === 'device_operations' &&
        archivedDeviceDots.includes(locator.key[1])
      ).map(({ locator, result }) => [locator.key[1], result?.disposition]),
      archivedDeviceDots.map((dot) => [dot, 'applied']),
      'the original creation, revisions and tombstone must settle in native order',
    );
    const [retainedDeviceKey] = await homeKeyDB.query(
      'SELECT payload_json FROM device_operations WHERE operation_id=?',
      [archivedDeviceDots[1]],
    );
    assertEquals(
      JSON.parse(String(retainedDeviceKey.payload_json)).value.keys,
      oldDeviceKey,
    );
    const originalWireIds = originalDeviceWire.map(({ stream_id }) =>
      stream_id
    );
    assertEquals(
      completedDeviceFacts.filter(({ locator }) =>
        locator.key[0] === 'device_stream_publications' &&
        originalWireIds.includes(Number(locator.key[2]))
      ).map((
        { locator, result },
      ) => [Number(locator.key[2]), result?.disposition]),
      originalWireIds.map((wire) => [wire, 'applied' as const]),
      'each original device wire identity must settle in native order',
    );
    assertEquals(
      (await homeKeyDB.query(
        "SELECT stream_id,payload FROM retained_device_deltas WHERE localpart='key-case' ORDER BY stream_id",
      )).filter(({ stream_id }) => originalWireIds.includes(Number(stream_id))),
      originalDeviceWire,
      'retained A -> B -> A and tombstone wire batches keep their exact IDs and bytes',
    );
    assertEquals(
      await homeKeyDB.query(
        'SELECT stream_id,payload FROM retained_device_deltas WHERE localpart=? AND stream_id=?',
        ['key-case', Number(tombstoneReset.stream_id)],
      ),
      [tombstoneReset],
      'the original reset must keep its stream ID and exact body',
    );
    assertEquals(
      await homeKeyDB.query(
        "SELECT stream_id,frontier_json,snapshot_json FROM device_stream_checkpoints WHERE localpart='key-case' AND stream_id=?",
        [Number(frozenSnapshot.stream_id)],
      ),
      [archivedCheckpoint],
      'an unchanged checkpoint keeps its original ID and complete response bytes',
    );
    const metadataResults = completedDeviceFacts.filter(({ locator }) =>
      locator.key[0] === 'device_stream_publications' &&
      Number(locator.key[2]) === metadataOnlyStream
    );
    assertEquals(metadataResults.map(({ result }) => result), [{
      disposition: 'terminal',
      receipt: { wire: 'unprovable', streamId: metadataOnlyStream },
    }], 'metadata alone cannot manufacture an exact old body');
    assertEquals(
      await homeKeyDB.query(
        'SELECT stream_id FROM device_stream_checkpoints WHERE localpart=? AND stream_id=?',
        ['key-case', metadataOnlyStream],
      ),
      [],
    );
    assertEquals(
      await deviceIdentity(tenant, 'key-case', reused),
      replacementDevice,
      'the archived tombstone cannot delete the replacement creation',
    );
    assertEquals(
      await homeKeyDB.query(
        'SELECT display_name FROM devices WHERE localpart=? AND device_id=?',
        ['key-case', reused],
      ),
      [{ display_name: 'Replacement' }],
    );
    const fallbackUses = completedDeviceFacts.filter(({ locator }) =>
      locator.key[0] === 'fallback_use_intents'
    );
    assertEquals(
      completedDeviceFacts.filter(({ family }) => family === 'device')
        .map(({ id }) => id),
      archivedDeviceEntries.map(({ id }) => id),
      'replay must preserve every inventoried device entry',
    );
    assertEquals(
      completedDeviceFacts.filter(({ family, result }) =>
        family === 'device' && (!result || result.disposition === 'waiting')
      ),
      [],
      'all retained device entries must have a final result',
    );
    const inactiveDeviceResults = completedDeviceFacts.filter((
      { family, resource },
    ) =>
      family === 'device' && resource === canonicalJson([self, domainControls])
    );
    assert(inactiveDeviceResults.length > 0);
    for (const { result } of inactiveDeviceResults) {
      assertEquals(result, {
        disposition: 'terminal',
        receipt: { reason: 'account inactive' },
      });
    }
    const deviceProbeStream = {
      source: slot,
      incarnation: node.incarnation,
      stream: 'devices:@key-case:' + self,
    };
    const { received: deviceCut } = await journal.heads(
      slot,
      'in',
      deviceProbeStream,
    );
    await seedReceiptProbe(
      domainProbe,
      deviceProbeStream,
      RETAINED_DEVICE_CAPABILITY,
      deviceCut.sequence,
    );
    await requireRefusedDeviceInput([
      'device_operations',
      archivedDeviceDots[1],
    ], function changeOriginalPublicKeyBytes(original) {
      return { ...original, bytes: original.bytes + ' ' };
    });
    await requireRefusedDeviceInput([
      'signature_operations',
      originalOverlay.operationId,
    ], function changeOriginalOverlayBytes(original) {
      return { ...original, bytes: original.bytes + ' ' };
    });
    await requireRefusedDeviceInput([
      'device_operations',
      archivedDeviceDots[0],
    ], function changeOriginalCreation(original) {
      assert(original.kind === 'device-operation' && original.creation);
      return {
        ...original,
        creation: { ...original.creation, id: legacyCreation.id },
      };
    });
    assertEquals(fallbackUses.length, 1, 'the backup retains the original use');
    assertEquals(
      fallbackUses[0].result?.disposition,
      swappedReceipt ? 'known' : 'applied',
      'the home owner must settle the retained fallback use exactly',
    );
    assertEquals(
      completedDeviceFacts.filter(({ locator }) =>
        locator.key[0] === 'fallback-history' &&
        locator.key[1] === legacyCreation.id
      ).map(({ result }) => result),
      [{
        disposition: 'terminal',
        receipt: { fallbackUse: 'unprovable' },
      }],
      'different legacy local claims both settle as unprovable',
    );
    const fallbackHistory = completedDeviceFacts.filter((
      { locator, resource },
    ) =>
      locator.key[0] === 'fallback-history' &&
      resource === canonicalJson([self, 'key-case'])
    );
    assertEquals(
      fallbackHistory.map(({ result }) => result),
      fallbackHistory.map(() => ({
        disposition: 'terminal' as const,
        receipt: { fallbackUse: 'unprovable' },
      })),
      'all legacy fallback histories for the active account are unprovable',
    );
    await upsertDevice(tenant, 'key-case', legacyDevice);
    assertEquals(
      await tenant.tx(function claimWithoutArchivedLegacySpare(tx) {
        return tx.e2ee.claim('key-case', legacyDevice, 'curve25519');
      }),
      null,
      'replay cannot make a legacy fallback key claimable',
    );
    assertEquals(
      await (await home.tenant(self)).query(
        'SELECT used FROM fallback_keys WHERE localpart=? AND device_id=? AND algorithm=?',
        ['key-case', spareDevice, spareAlgorithm],
      ),
      [{ used: 1 }],
    );
    assertEquals(
      await (await fresh.tenant(self)).query(
        'SELECT spare_json FROM fallback_publications WHERE localpart=? AND device_id=?',
        ['key-case', spareDevice],
      ),
      [],
      'the replacement must not activate the archived home spare',
    );
    await assertRejects(
      () =>
        freshTenant.tx((tx) =>
          tx.e2ee.claim('key-case', spareDevice, spareAlgorithm)
        ),
      MatrixError,
      'operation owner unavailable at this ingress',
    );
    const consumedAtHome = await (await home.tenant(self)).query(
      "SELECT device_id,algorithm,key_id,material_hash FROM retained_key_consumptions WHERE localpart='key-case' ORDER BY device_id,key_id",
    );
    assertEquals(consumedAtHome.length, 6);
    assertEquals(
      consumedAtHome.slice(0, 3).map(({ device_id: _, ...row }) => row),
      consumedAtHome.slice(3).map(({ device_id: _, ...row }) => row),
      'different upload groupings retain the same exact consumption state',
    );
    for (const { deviceId } of cohortCases) {
      const effects = completedDeviceFacts.filter(({ locator }) =>
        locator.key[0] === 'key_consumptions' && locator.key[2] === deviceId
      );
      assertEquals(effects.length, 3, 'each group retains its three claims');
      assertEquals(
        effects.map(({ result }) => ({
          disposition: result?.disposition,
          cohort: (result?.receipt as { cohort?: string } | undefined)?.cohort,
        })),
        Array.from({ length: 3 }, () => ({
          disposition: 'applied' as const,
          cohort: 'unavailable',
        })),
        'retained consumption must not infer the original one-time key cohort',
      );
      assertEquals(
        await tenant.tx((tx) =>
          tx.e2ee.claim('key-case', deviceId, 'curve25519')
        ),
        null,
        'ordinary home claim must not serve an archived one-time key or spare',
      );
    }
    const logoutStream = 'authority:@logout:' + self;
    const resultsFor = async function credentialResults(stream: string) {
      return (await restoredReplayEntries(restored)).filter((entry) =>
        entry.resource === stream
      ).map(({ result }) => result);
    };
    await replay.changed();
    for (const expected of ['applied', 'refused']) {
      await replayPass();
      assert(
        (await resultsFor(logoutStream)).some((result) =>
          result?.disposition === expected
        ),
        'verified legacy revocations apply, while an unprovable grant is refused: ' +
          expected,
      );
    }
    assertEquals(
      (await resultsFor(logoutStream)).find((result) =>
        result?.disposition === 'refused'
      )?.receipt,
      { reason: 'revision not provable' },
    );
    assertEquals(
      (await resultsFor(ordinaryAuthority.stream)).map((result) =>
        result?.disposition
      ),
      ['known'],
    );
    await assertRejects(
      () => lookupToken(tenant, logout),
      MatrixError,
      'session authority revoked',
    );
    assertEquals(await lookupToken(tenant, oldGrantToken), null);
    assertEquals(
      await (await home.tenant(self)).query(
        'SELECT hash FROM session_authority WHERE hash=?',
        [grantHash],
      ),
      [],
    );
    const homeDomains = new DomainOperations(home, tenant, hp);
    const freshDomains = new DomainOperations(
      fresh,
      freshTenant,
      replacement,
      node,
    );
    const domainStream = {
      source: 'home',
      incarnation: freshPairing,
      stream: 'domain:@domain:' + self,
    };
    await homeDomains.bootstrap('domain', freshPairing, 3);
    for (
      const record of (await journal.page(slot, 'out', domainStream, 0, limits))
        .records
    ) {
      await sender.receive('home', [record]);
      assert(await freshDomains.apply(sender, domainStream));
    }
    await replay.changed();
    const unrelatedType = 'org.communico.restore.unrelated';
    await freshTenant.tx(async function writeUnrelatedDomain(tx) {
      await tx.accountData.put(
        'domain',
        '',
        unrelatedType,
        '{"value":1}',
        await tx.counters.nextStream(),
      );
    });
    const ordinaryDomain = (await freshDomains.export('domain')).find(
      (record) => record.type === 'domain-operation' && record.version === 1,
    );
    assert(ordinaryDomain);
    const [ordinaryFact] = await (await fresh.tenant(self)).tx((conn) =>
      registerOperations(
        conn,
        JSON.stringify([
          'account-data',
          'domain',
          '',
          unrelatedType,
        ]),
      )
    );
    const ordinaryDomainBody = {
      kind: 'domain-operation',
      server: self,
      pairing: freshPairing,
      grantRevision: (await replacement.active()).body.revision,
      ownerRevision:
        (freshControl.payload as { body: OwnerControl }).body.revision,
      localpart: 'domain',
      source: slot,
      incarnation: node.incarnation,
      operation: ordinaryFact,
    };
    assertEquals(
      canonicalJson(ordinaryDomain.payload),
      canonicalJson({
        body: ordinaryDomainBody,
        signature: await node.signer().sign(canonicalJson(ordinaryDomainBody)),
      }),
      'ordinary domain operations retain the v1 signed bytes',
    );
    await replayPass();
    const domainKey = JSON.stringify([
      'account-data',
      'domain',
      '',
      unrelatedType,
    ]);
    assertEquals(
      (await (await home.tenant(self)).tx((conn) =>
        registerOperations(conn, domainKey)
      )).length,
      1,
      'a waiting archived receipt must not block a later unrelated account-data write on the same domain stream',
    );
    const waitingReceipts = async function archivedReceiptResults() {
      const entries = await restoredReplayEntries(restored);
      return [firstReceipt, secondReceipt].map((receipt) =>
        entries.find(({ id }) => id === receipt.operationId)?.result
      );
    };
    assertEquals(
      (await waitingReceipts()).map((result) => result?.disposition),
      ['waiting', undefined],
    );
    const heldReceipt = await db.query(
      'SELECT applied FROM domain_operations WHERE operation_id=?',
      [firstReceipt.operationId],
    );
    assertEquals(heldReceipt, [{ applied: 0 }]);
    const previousReceiptHooks = setRoomHooks(serverRoomHooks);
    try {
      await importReplicaRoom(home, receiptSuffix, {
        self,
        keys: receiptRoomKeys,
      });
    } finally {
      setRoomHooks(previousReceiptHooks);
    }
    assertEquals((await waitingReceipts())[0]?.disposition, 'waiting');
    loseDomainFinal = true;
    await replayPass();
    assertEquals(finalAcks.length, 1);
    assertEquals((await waitingReceipts())[0]?.disposition, 'waiting');
    assertEquals(
      await db.query(
        'SELECT applied FROM domain_operations WHERE operation_id=?',
        [firstReceipt.operationId],
      ),
      [{ applied: 1 }],
    );
    loseDomainFinal = false;
    await replayPass();
    await replayPass();
    assertEquals(
      (await waitingReceipts()).map((result) => result?.disposition),
      ['applied', 'applied'],
    );
    assertEquals(
      finalAcks,
      [finalAcks[0], finalAcks[0]],
      'the same saved final must survive a crash before the facade log write',
    );
    assertEquals(
      (await (await home.tenant(self)).tx((conn) =>
        registerOperations(conn, equalValueKey)
      ))
        .find((operation) =>
          operation.operationId === originalValue.operationId
        ),
      originalValue,
      'equal current account data must not deduplicate a different archived dot',
    );
  } finally {
    await transport?.close();
    await replayWorker?.close();
    await Promise.all(stores.map((store) => store.close()));
    await tls.close();
    await unlockFixtureArchiveRoots(root, ['home', 'fresh']);
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test('restore log: media owner is checked again after staging and before publish', async function checkMediaOwnerAtPublish() {
  const dir = await Deno.makeTempDir({ prefix: 'restore-media-owner-' });
  const store = await openStore({
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  }, { schemas: { server: serverSchema, tenant: tenantSchema } });
  try {
    const origin = 'copy.test', owner = 'alice';
    await bindRole(store, { role: 'home', server: origin, node: '' });
    const tenant = await openTenant(store, origin, { create: true });
    await tenant.tx((tx) => tx.users.insert(owner, 'Alice'));
    const root = join(dir, 'media');
    const copies = new HomeMediaCopies(tenant, root);
    const body = 'hello';
    const manifest: Manifest = {
      origin,
      owner,
      id: 'original-media',
      access: 'origin-media-v1',
      contentType: 'text/plain',
      filename: null,
      size: body.length,
      sha256: sha256(body),
      created: 1,
      uploaded: 2,
    };
    const mark = fingerprint(manifest);
    const retained = {
      pairing: 'replacement',
      mark,
      admit: function admitCopy() {},
      outcome: function mediaResult(
        disposition: ReplayResult['disposition'],
        reason?: string,
      ): ReplayResult {
        return {
          disposition,
          receipt: { mark, ...(reason === undefined ? {} : { reason }) },
        };
      },
    };
    const limits = { maxItems: 1, maxBytes: 4096 };
    const offered = { kind: 'upload' as const, manifest };
    assertEquals(
      await copies.compareRetained(offered, retained, true),
      null,
    );
    const result = await copies.copy(
      manifest,
      mark,
      async function deactivateDuringChunk(route, fields) {
        assertEquals(route, 'media-chunk');
        assertEquals(await tenant.tx((tx) => tx.media.byId(manifest.id)), null);
        await tenant.tx((tx) => tx.users.deactivate(owner, origin));
        return {
          chunk: {
            id: manifest.id,
            fingerprint: fields.fingerprint,
            offset: 0,
            sha256: manifest.sha256,
            base64: btoa(body),
          },
        };
      },
      limits,
      undefined,
      retained,
    );
    assertEquals(
      result?.disposition,
      'terminal',
      'an owner deactivated during transfer cannot publish retained media',
    );
    assertEquals(await tenant.tx((tx) => tx.media.byId(manifest.id)), null);
    await assertRejects(
      function readTerminalCopy() {
        return Deno.stat(join(root, manifest.id));
      },
      Deno.errors.NotFound,
    );
    assertEquals(
      await copies.compareRetained(offered, retained, true),
      result,
    );

    const live = 'bob';
    await tenant.tx((tx) => tx.users.insert(live, 'Bob'));
    const expired = {
      origin,
      id: 'expired-reservation',
      owner: live,
      created: 1,
    };
    const expiredOffer = { kind: 'reservation' as const, manifest: expired };
    const expiredOwner = { ...retained, mark: expired.id };
    const terminal = await copies.compareRetained(
      expiredOffer,
      expiredOwner,
      true,
    );
    assertEquals(terminal?.disposition, 'terminal');
    assertEquals(await tenant.tx((tx) => tx.media.byId(expired.id)), null);
    assertEquals(
      await copies.compareRetained(expiredOffer, expiredOwner, true),
      terminal,
    );

    const active = {
      ...manifest,
      id: 'live-media',
      owner: live,
      created: Date.now(),
    };
    const ownerMark = fingerprint(active);
    const activeOffer = { kind: 'upload' as const, manifest: active };
    const interrupted = new Error('interruption before the media owner commit');
    let stop = false;
    const liveOwner = {
      ...retained,
      mark: ownerMark,
      admit: function admitFinalCopy() {
        if (stop) throw interrupted;
      },
    };
    assertEquals(
      await copies.compareRetained(activeOffer, liveOwner, true),
      null,
    );
    const pullThenInterrupt = async function pullThenInterrupt(route: string) {
      assertEquals(route, 'media-chunk');
      assertEquals(await tenant.tx((tx) => tx.media.byId(active.id)), null);
      stop = true;
      return {
        chunk: {
          id: active.id,
          fingerprint: ownerMark,
          offset: 0,
          sha256: active.sha256,
          base64: btoa(body),
        },
      };
    };
    await assertRejects(
      () =>
        copies.copy(
          active,
          ownerMark,
          pullThenInterrupt,
          limits,
          undefined,
          liveOwner,
        ),
      Error,
      interrupted.message,
    );
    assertEquals(await tenant.tx((tx) => tx.media.byId(active.id)), null);
    stop = false;
    assertEquals(
      await copies.compareRetained(activeOffer, liveOwner, true),
      null,
    );
    const unexpectedMediaTransfer = function unexpectedMediaTransfer(): never {
      throw new Error('the verified body should already be staged');
    };
    const published = await copies.copy(
      active,
      ownerMark,
      unexpectedMediaTransfer,
      limits,
      undefined,
      liveOwner,
    );
    assertEquals(published?.disposition, 'applied');
    assertEquals(await Deno.readTextFile(join(root, active.id)), body);
    assertEquals(
      await copies.compareRetained(activeOffer, liveOwner, true),
      published,
    );
    const collision = { ...active, sha256: sha256('other bytes') };
    const collisionMark = fingerprint(collision);
    assertEquals(
      (await copies.copy(
        collision,
        collisionMark,
        unexpectedMediaTransfer,
        limits,
        undefined,
        { ...liveOwner, mark: collisionMark },
      ))?.disposition,
      'refused',
    );
    assertEquals(await Deno.readTextFile(join(root, active.id)), body);

    const interruptedCopy = { ...active, id: 'interrupted-media' };
    const interruptedMark = fingerprint(interruptedCopy);
    const interruptedOffer = {
      kind: 'upload' as const,
      manifest: interruptedCopy,
    };
    const interruptedOwner = { ...liveOwner, mark: interruptedMark };
    await assertRejects(
      function interruptPublication() {
        return copies.copy(
          interruptedCopy,
          interruptedMark,
          function pullBeforeInterrupt(route, fields) {
            assertEquals(route, 'media-chunk');
            stop = true;
            return Promise.resolve({
              chunk: {
                id: interruptedCopy.id,
                fingerprint: fields.fingerprint,
                offset: 0,
                sha256: interruptedCopy.sha256,
                base64: btoa(body),
              },
            });
          },
          limits,
          undefined,
          interruptedOwner,
        );
      },
      Error,
      interrupted.message,
    );
    assertEquals(await Deno.readTextFile(join(root, interruptedCopy.id)), body);
    stop = false;
    await tenant.tx((tx) => tx.users.deactivate(live, origin));
    const restarted = new HomeMediaCopies(tenant, root);
    const discarded = await restarted.compareRetained(
      interruptedOffer,
      interruptedOwner,
      true,
    );
    assertEquals(discarded?.disposition, 'terminal');
    await assertRejects(
      function readInterruptedCopy() {
        return Deno.stat(join(root, interruptedCopy.id));
      },
      Deno.errors.NotFound,
    );
    assertEquals(
      await restarted.compareRetained(interruptedOffer, interruptedOwner, true),
      discarded,
    );
    const laterOffer = { ...liveOwner, mark: 'later-upload-offer' };
    assertEquals(
      (await copies.compareRetained(activeOffer, laterOffer, true))
        ?.disposition,
      'terminal',
    );
    assertEquals(await Deno.readTextFile(join(root, active.id)), body);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('restore log: native key consumption is known and an exact available key is burned', async function checkNativeConsumption() {
  const dir = await Deno.makeTempDir({ prefix: 'restore-consumption-' });
  const store = await openStore({
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  }, { schemas: { server: serverSchema, tenant: tenantSchema } });
  const server = 'keys.test', localpart = 'alice', deviceId = 'KEYS';
  try {
    await bindRole(store, { role: 'home', server, node: '' });
    const tenant = await openTenant(store, server, { create: true });
    await tenant.tx((tx) => tx.users.insert(localpart, 'Alice'));
    const db = await store.tenant(server);
    await db.tx(function activateKeyTestAuthority(conn) {
      return activateTenantAuthority(conn, {
        node: 'home',
        incarnation: 'home-key-test',
        homeIncarnation: 'home-key-test',
        edgeNode: 'edge',
        edgeIncarnation: 'edge-key-test',
      });
    });
    await upsertDevice(tenant, localpart, deviceId);
    const device = await deviceIdentity(tenant, localpart, deviceId);
    const input = validateUpload(
      {
        one_time_keys: {
          'curve25519:first': 'key',
          'curve25519:second': 'key',
        },
      },
      '@alice:' + server,
      deviceId,
      config().e2ee,
    );
    await tenant.tx((tx) => tx.e2ee.upload(device, input));
    const claim = () =>
      tenant.tx((tx) => tx.e2ee.claim(localpart, deviceId, 'curve25519'));
    assertEquals(await claim(), { 'curve25519:first': 'key' });
    const [row] = await db.query('SELECT * FROM key_consumptions');
    const [mapping] = await db.query(
      'SELECT incarnation FROM authority_devices WHERE localpart=? AND device_id=?',
      [localpart, deviceId],
    );
    const creation = String(mapping.incarnation);
    const applyConsumption = async function applyConsumption(keyId: string) {
      const fact = keyConsumptionArchiveFact(server, { ...row, key_id: keyId });
      return await db.tx((conn) =>
        retainKeyConsumption(conn, {
          creation,
          locator: [...fact.key],
          bytes: fact.bytes,
        })
      );
    };
    const known = await applyConsumption('first');
    assertEquals(known.result.disposition, 'known');
    assertEquals(known.changed, false);
    const burned = await applyConsumption('second');
    assertEquals(burned.result.disposition, 'applied');
    assertEquals(burned.changed, true);
    assertEquals(await claim(), null);
    await tenant.tx((tx) => tx.e2ee.upload(device, input));
    assertEquals(await claim(), null, 'an exact reupload cannot undo a burn');
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('restore log: only a waiting receipt allows one final transition', function checkDeferredReceiptTransition() {
  const waiting = canonicalJson({
    disposition: 'waiting',
    receipt: 'original',
  });
  for (const disposition of ['applied', 'terminal', 'refused']) {
    const final = { disposition, receipt: 'original' };
    assert(deferredResultTransition(waiting, final));
    assert(!deferredResultTransition(canonicalJson(final), final));
  }
  assert(!deferredResultTransition(waiting, { disposition: 'waiting' }));
  assert(!deferredResultTransition(waiting, { disposition: 'known' }));
  assert(!deferredResultTransition(waiting, null));
});

Deno.test('restore log: an invite receipt retains its opaque hash and exact scope', function checkRetainedMembershipCarrier() {
  const roomId = '!invited:peer.test';
  const userId = '@alice:local.test';
  const operation = canonicalJson([
    'peer.test',
    'invite',
    roomId,
    '$reference',
  ]);
  const inputHash = 'a'.repeat(64);
  const receipt = {
    operation,
    roomId,
    inputHash,
    bytes: canonicalJson({
      event: {
        type: 'm.room.member',
        room_id: roomId,
        sender: '@bob:peer.test',
        state_key: userId,
        content: { membership: 'invite' },
      },
    }),
  };
  const bytes = canonicalJson(receipt);
  const id = 'membership-invite:' + operation;
  const digest = createHash('sha256').update(bytes).digest('hex');
  const record: LinkRecord = {
    source: 'edge',
    incarnation: 'new',
    stream: 'membership:' + userId,
    type: 'membership-operation',
    version: 2,
    sequence: 1,
    previous: '',
    hash: '',
    operationId: RESTORE_OPERATION_PREFIX + id,
    payload: {
      kind: 'retained-invite',
      bytes,
      restore: { id, digest },
      claim: {
        archive: 'archive',
        retired: 'old',
        oldBinding: 'binding',
      },
    },
  };
  const fact = retainedMembershipOf(record, 'local.test');
  assert(fact.kind === 'retained-invite');
  assertEquals(fact.receipt, receipt);
  assertThrows(
    () =>
      retainedMembershipOf(
        { ...record, stream: 'membership:@bob:local.test' },
        'local.test',
      ),
    LinkError,
    'retained membership differs',
  );
  for (
    const [kind, bytes] of [
      ['retained-invite', '{'],
      ['retained-invite', 'null'],
      ['retained-invite', canonicalJson({ ...receipt, operation: '[' })],
      ['retained-invite', canonicalJson({ ...receipt, bytes: '{' })],
      ['retained-lifecycle', '{'],
      ['retained-lifecycle', 'null'],
    ]
  ) {
    const malformed = {
      ...record,
      payload: {
        ...record.payload as object,
        kind,
        bytes,
        restore: {
          id,
          digest: createHash('sha256').update(bytes).digest('hex'),
        },
      },
    };
    const error = assertThrows(
      () => retainedMembershipOf(malformed, 'local.test'),
      LinkError,
    );
    assertEquals(error.code, 'LINK_BAD_RECORD');
    assertEquals(error.status, 400);
  }
});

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

Deno.test(
  'restore log: archive intake does not promote the old pairing or roots',
  archiveIntake,
);

Deno.test('restore log: the read cut is independent of replay ownership', function archivePathsForLocalMode() {
  const server = 'store/server/data.db';
  const room = 'store/rooms/room/data.db';
  const media = 'media/original';
  assertEquals(
    restoreArchivePaths(
      {
        databases: [{ path: server }, { path: room }],
        media: [{ path: media }],
      },
      'current',
      [
        { locator: { archive: 'current', files: [server] } },
        { locator: { archive: 'previous', files: [server, room] } },
      ],
    ),
    new Map([
      ['current', new Set(['manifest.json', server, room, media])],
      ['previous', new Set(['manifest.json', server, room])],
    ]),
  );
});

async function archiveIntake(t: Deno.TestContext) {
  await exerciseArchiveIntake(t);
}

Deno.test(
  'restore log: sealed archive-labelled room replay needs the bound bytes',
  async function sealedArchiveRoom(t) {
    await exerciseArchiveIntake(
      t,
      false,
      false,
      false,
      false,
      false,
      false,
      true,
    );
  },
);

Deno.test(
  'restore log: a restored client reads archived history before enrollment',
  async function localArchiveHistory(t) {
    await exerciseArchiveIntake(t, true);
  },
);

Deno.test(
  'restore log: Bob sees Alice send before enrollment',
  async function localArchivedSend(t) {
    await exerciseArchiveIntake(t, true, true);
  },
);

Deno.test(
  'restore log: a live Matrix write loses the enrollment seal race',
  async function liveMatrixSealRace(t) {
    await exerciseArchiveIntake(
      t,
      true,
      true,
      false,
      false,
      false,
      false,
      false,
      true,
    );
  },
);

Deno.test(
  'restore log: a late peer response does not complete sealed custody',
  async function lateLocalCustody(t) {
    await exerciseArchiveIntake(
      t,
      true,
      true,
      false,
      false,
      true,
      false,
      false,
      'late-ok',
    );
  },
);

Deno.test(
  'restore log: a late peer refusal does not change sealed custody',
  async function lateLocalRefusal(t) {
    await exerciseArchiveIntake(
      t,
      true,
      true,
      false,
      false,
      true,
      false,
      false,
      'late-refusal',
    );
  },
);

Deno.test(
  'restore log: sealed egress resumes over a reconnected TLS link',
  async function reconnectedLocalCustody(t) {
    await exerciseArchiveIntake(
      t,
      true,
      true,
      false,
      false,
      true,
      false,
      false,
      'reconnect',
    );
  },
);

Deno.test('restore log: waits for home', async function waitsForHome(t) {
  await exerciseArchiveIntake(t, true, false, true);
});

Deno.test(
  'restore log: delivers to a clear TLS lane without reusing the lost sender namespace',
  async function localClearLane(t) {
    await exerciseArchiveIntake(t, true, true, false, false, true);
  },
);

Deno.test(
  'restore log: fresh typing, presence and receipts on a clear TLS lane',
  async function localPeerActivity(t) {
    await exerciseArchiveIntake(t, true, true, false, false, true, true);
  },
);

type CustodyScenario = 'late-ok' | 'late-refusal' | 'reconnect';

async function restorePeerFixture(self: string) {
  const custody = {
    response: null as Response | null,
    entered: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
    wire: [] as { path: string; body: string }[],
    other: Promise.withResolvers<unknown>(),
  };
  const received = Promise.withResolvers<
    { path: string; body: string; pdu: Record<string, unknown> }
  >();
  const seen = new Set<string>();
  const typing = Promise.withResolvers<{
    path: string;
    content: Record<string, unknown>;
  }>();
  const presence = Promise.withResolvers<{
    path: string;
    content: Record<string, unknown>;
  }>();
  const receipts = [
    Promise.withResolvers<{
      path: string;
      content: Record<string, unknown>;
    }>(),
    Promise.withResolvers<{
      path: string;
      content: Record<string, unknown>;
    }>(),
  ];
  let receiptCount = 0;
  const clear = await startFakeServer({
    ourKeyDoc: () => Promise.resolve({ server_name: self, verify_keys: {} }),
    handlers: function receiveLocalSend(req) {
      if (!req.path.startsWith('/_matrix/federation/v1/send/')) return null;
      assert(req.verified && req.body);
      const body = new TextDecoder().decode(req.body);
      custody.wire.push({ path: req.path, body });
      const prior = seen.has(req.path);
      seen.add(req.path);
      const { pdus, edus: incoming } = req.json() as {
        pdus: Record<string, unknown>[];
        edus?: { edu_type: string; content: Record<string, unknown> }[];
      };
      if (!prior && pdus.length) {
        received.resolve({
          path: req.path,
          body,
          pdu: pdus[0],
        });
        const response = custody.response;
        if (
          response &&
          pdus.some((pdu) =>
            (pdu.content as { body?: string }).body === 'in-flight at seal'
          )
        ) {
          custody.entered.resolve();
          return custody.release.promise.then(function answerLate() {
            return response;
          });
        }
      }
      for (const edu of incoming ?? []) {
        if (edu.edu_type === 'm.typing') {
          typing.resolve({ path: req.path, content: edu.content });
        }
        if (edu.edu_type === 'm.presence') {
          presence.resolve({ path: req.path, content: edu.content });
        }
        if (!prior && edu.edu_type === 'm.receipt') {
          receipts[receiptCount++]?.resolve({
            path: req.path,
            content: edu.content,
          });
        }
      }
      return Response.json({ pdus: {} });
    },
  });
  try {
    const held = await startFakeServer({
      ourKeyDoc: () => Promise.resolve({ server_name: self, verify_keys: {} }),
    });
    try {
      const unrelated = await startFakeServer({
        ourKeyDoc: () =>
          Promise.resolve({ server_name: self, verify_keys: {} }),
        handlers: function observeIndependentSend(req) {
          if (!req.path.startsWith('/_matrix/federation/v1/send/')) return null;
          assert(req.verified);
          custody.other.resolve(req.json());
          return Response.json({ pdus: {} });
        },
      });
      return {
        clear,
        held,
        unrelated,
        received,
        seen,
        typing,
        presence,
        receipts,
        custody,
      };
    } catch (error) {
      await held.close();
      throw error;
    }
  } catch (error) {
    await clear.close();
    throw error;
  }
}

async function assertLocalPeerSend(
  origin: string,
  room: string,
  token: string,
  local: NonNullable<Parameters<typeof assertLocalArchiveHistory>[5]>,
  runtime: Awaited<ReturnType<typeof startFacade>>['runtime'],
  peers: Awaited<ReturnType<typeof restorePeerFixture>>,
) {
  const response = await fetch(
    `${origin}/_matrix/client/v3/rooms/${
      encodeURIComponent(room)
    }/send/m.room.message/peer`,
    {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ msgtype: 'm.text', body: 'fresh at the peer' }),
    },
  );
  const answer = await response.json();
  assertEquals(response.status, 200, JSON.stringify(answer));
  const obligations = await runtime.server.query(
    'SELECT destination FROM outbox WHERE event=?',
    [answer.event_id],
  );
  assertEquals(obligations.map((row) => row.destination), [peers.clear.name]);
  const signal = AbortSignal.timeout(5000);
  const event = await Promise.race([
    peers.received.promise,
    new Promise<never>((_, reject) =>
      signal.addEventListener(
        'abort',
        () =>
          reject(new Error('the clear peer did not receive the committed PDU')),
        { once: true },
      )
    ),
  ]);
  const log = (await restoreLogIdentity(runtime.server))!;
  assert(
    event.path.startsWith(`/_matrix/federation/v1/send/restore-${log.id}-`),
  );
  assertEquals(
    await eventIdFor(event.pdu, local.signing.version),
    answer.event_id,
  );
  assertEquals(event.pdu.content, {
    msgtype: 'm.text',
    body: 'fresh at the peer',
  });
  const custody = (await restoredReplayEntries(runtime.server)).filter(
    function isLocalCustody(entry) {
      return entry.provenance === 'local' && entry.family === 'egress';
    },
  );
  const clear = custody.find(function delivered(entry) {
    return entry.resource === peers.clear.name;
  });
  assert(clear, 'wire send has durable local custody');
  assertEquals(clear.locator.key, [event.path.split('/').at(-1)!]);
  assertEquals(clear.custody.body, event.body);
  const held = custody.find(function deferred(entry) {
    return entry.resource === peers.held.name;
  });
  assert(held, 'held peer must have pending durable local custody');
  assertEquals(held.custody.verdict, null);
  assertEquals(JSON.parse(held.custody.body).pdus, [event.pdu]);
  assertEquals(custody.length, 2);
  assertEquals(peers.seen.size, 2);
  return answer.event_id as string;
}

async function assertFreshLocalTyping(
  origin: string,
  room: string,
  user: string,
  token: string,
  runtime: Awaited<ReturnType<typeof startFacade>>['runtime'],
  peers: Awaited<ReturnType<typeof restorePeerFixture>>,
) {
  const response = await fetch(
    `${origin}/_matrix/client/v3/rooms/${encodeURIComponent(room)}/typing/${
      encodeURIComponent(user)
    }`,
    {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ typing: true, timeout: 30_000 }),
    },
  );
  assertEquals(response.status, 200, await response.text());
  const signal = AbortSignal.timeout(10_000);
  const edu = await Promise.race([
    peers.typing.promise,
    new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(new Error('no m.typing')), {
        once: true,
      })
    ),
  ]);
  const log = (await restoreLogIdentity(runtime.server))!;
  assert(edu.path.startsWith(`/_matrix/federation/v1/send/restore-${log.id}-`));
  assertEquals(edu.content, { room_id: room, user_id: user, typing: true });
}

async function assertFreshLocalPresence(
  origin: string,
  user: string,
  token: string,
  runtime: Awaited<ReturnType<typeof startFacade>>['runtime'],
  peers: Awaited<ReturnType<typeof restorePeerFixture>>,
) {
  const entries = await restoreMutationCut(runtime.server);
  const response = await fetch(
    `${origin}/_matrix/client/v3/sync?set_presence=unavailable`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  assertEquals(response.status, 200, await response.text());
  const edu = await Promise.race([
    peers.presence.promise,
    new Promise<never>((_, reject) => {
      AbortSignal.timeout(10_000).addEventListener(
        'abort',
        () => reject(new Error('no m.presence')),
      );
    }),
  ]);
  const log = (await restoreLogIdentity(runtime.server))!;
  assert(edu.path.startsWith(`/_matrix/federation/v1/send/restore-${log.id}-`));
  const push = edu.content.push as Record<string, unknown>[];
  assertEquals(push.length, 1);
  assertEquals(push[0].user_id, user);
  assertEquals(push[0].presence, 'unavailable');
  assertEquals(push[0].currently_active, false);
  assert(!Object.hasOwn(push[0], 'status_msg'));
  assertEquals(await restoreMutationCut(runtime.server), entries);
}

async function restoreMutationCut(db: Parameters<typeof readRestoreCut>[0]) {
  const { entries } = await readRestoreCut(db, 'all');
  return entries.filter(function isMutation({ entry }) {
    return entry.provenance !== 'local' || entry.family !== 'egress';
  });
}

async function assertFreshLocalReceipts(
  origin: string,
  room: string,
  user: string,
  token: string,
  archived: string,
  root: string,
  runtime: Awaited<ReturnType<typeof startFacade>>['runtime'],
  peers: Awaited<ReturnType<typeof restorePeerFixture>>,
) {
  const base = `${origin}/_matrix/client/v3/rooms/${encodeURIComponent(room)}`;
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };
  async function postReceipt(event: string, thread?: string, type = 'm.read') {
    const response = await fetch(
      `${base}/receipt/${type}/${encodeURIComponent(event)}`,
      { method: 'POST', headers, body: JSON.stringify({ thread_id: thread }) },
    );
    return { status: response.status, body: await response.json() };
  }
  const log = (await restoreLogIdentity(runtime.server))!;
  const before = await restoreMutationCut(runtime.server);
  assertEquals(await postReceipt(archived), { status: 200, body: {} });
  async function assertPeerReceipt(
    index: number,
    event: string,
    thread?: string,
  ) {
    const edu = await Promise.race([
      peers.receipts[index].promise,
      new Promise<never>((_, reject) => {
        AbortSignal.timeout(10_000).addEventListener(
          'abort',
          () => reject(new Error('no m.receipt')),
        );
      }),
    ]);
    assert(
      edu.path.startsWith(`/_matrix/federation/v1/send/restore-${log.id}-`),
    );
    const row = (edu.content[room] as {
      'm.read': Record<string, { event_ids: string[]; data: { ts: number } }>;
    })['m.read'][user];
    assertEquals(row.event_ids, [event]);
    assertEquals(row.data, {
      ts: row.data.ts,
      ...(thread ? { thread_id: thread } : {}),
    });
    assert(Number.isSafeInteger(row.data.ts));
  }
  await assertPeerReceipt(0, archived);
  const sent = await fetch(`${base}/send/m.room.message/receipt-thread`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      msgtype: 'm.text',
      body: 'Local thread reply',
      'm.relates_to': { rel_type: 'm.thread', event_id: root },
    }),
  });
  const { event_id: reply } = await sent.json();
  assertEquals(sent.status, 200);
  const beforeRejections = await restoreMutationCut(runtime.server);
  assertEquals((await postReceipt('$not-held')).status, 404);
  assertEquals((await postReceipt(reply, 'main')).status, 400);
  assertEquals((await postReceipt(reply, root, 'm.read.private')).status, 503);
  assertEquals(await restoreMutationCut(runtime.server), beforeRejections);
  assertEquals(await postReceipt(reply, root), { status: 200, body: {} });
  await assertPeerReceipt(1, reply, root);
  const mutations = (await restoreMutationCut(runtime.server)).slice(
    before.length,
  );
  const suffix = mutations.map(function mutationEntry({ entry }) {
    return entry;
  });
  assertEquals(suffix.map(({ family, provenance }) => [family, provenance]), [
    ['domain', 'local'],
    ['room', 'local'],
    ['domain', 'local'],
  ]);
  assert(suffix[2].dependencies.includes(`room:${room}:${reply}`));
  for (
    const [index, event, thread] of [[0, archived, null], [
      2,
      reply,
      root,
    ]] as const
  ) {
    const entry = suffix[index];
    assert(entry.provenance === 'local' && entry.family === 'domain');
    const mark = receiptOperationMark(entry.receipt);
    assertEquals(mark.userId, user);
    assertEquals(mark.eventIds, [event]);
    assertEquals(mark.threadId, thread);
    assertEquals(entry.receipt.incarnation, 'restore-' + log.id);
    assertEquals(entry.receipt.sequence, mutations[index].ordinal);
    assert(
      entry.dependencies.includes(
        `room:${room}:${mark.admission.membershipEvent}`,
      ),
    );
  }
}

Deno.test(
  'restore log: the TLS peer gets only proved reads before enrollment',
  async function localPeerReads(t) {
    await exerciseArchiveIntake(t, true, false, false, true);
  },
);

Deno.test('restore log: the peer route gate uses exact read methods and paths', function localPeerRouteGate() {
  for (
    const path of [
      '/.well-known/matrix/server',
      '/_matrix/federation/v1/version',
    ]
  ) {
    assert(localMatrixRouteAllowed('GET', path));
    assertEquals(localMatrixRouteAllowed('PUT', path), false);
    assertEquals(localMatrixRouteAllowed('GET', `${path}/other`), false);
  }
  assertEquals(localMatrixRouteAllowed('GET', '/_matrix/key/v2/server'), false);
});

Deno.test('restore log: local sliding sync opens only its exact POST route', function localSlidingRouteGate() {
  const route = '/_matrix/client/unstable/org.matrix.simplified_msc3575/sync';
  assert(localMatrixRouteAllowed('POST', route));
  assertEquals(localMatrixRouteAllowed('GET', route), false);
  assertEquals(localMatrixRouteAllowed('POST', `${route}/other`), false);
});

Deno.test('restore log: only the exact client key query and its preflight follow the toggle', function localKeysQueryGate() {
  const route = '/_matrix/client/v3/keys/query';
  for (const enabled of [true, false]) {
    assertEquals(localMatrixRouteAllowed('POST', route, enabled), enabled);
    const preflight = new Request(`https://edge.test${route}`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://client.test',
        'access-control-request-method': 'POST',
      },
    });
    assertEquals(localMatrixRequestAllowed(preflight, enabled), enabled);
    assert(!localMatrixRouteAllowed('GET', route, enabled));
    for (
      const denied of [
        `${route}/other`,
        '/_matrix/client/v3/login',
        '/_matrix/client/v3/keys/claim',
        '/_matrix/client/v3/keys/upload',
        '/_matrix/federation/v1/user/keys/query',
      ]
    ) assert(!localMatrixRouteAllowed('POST', denied, enabled));
  }
});

Deno.test('restore log: local preflights use the same route admission as the requested method', function localPreflightRouteGate() {
  const url = 'https://edge.test/_matrix/client/v3/sync?timeout=0';
  assert(localMatrixRequestAllowed(
    new Request(url, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://client.test',
        'access-control-request-method': 'GET',
      },
    }),
  ));
  assert(!localMatrixRequestAllowed(new Request(url, { method: 'OPTIONS' })));
  assert(
    !localMatrixRequestAllowed(
      new Request(url, {
        method: 'OPTIONS',
        headers: { origin: 'https://client.test' },
      }),
    ),
  );
});

Deno.test('restore log: local filter IDs belong to one restore and device generation', async function localFilterOwner() {
  const { isLocalFilter, loadLocalFilter, storeLocalFilter } = await import(
    '#engine/facade/local-filters.ts'
  );
  const root = await Deno.makeTempDir({ prefix: 'restore-filters-' });
  try {
    const store = await openStore({
      dir: root,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 8,
      idleseconds: 300,
    }, { schemas: { server: serverSchema } });
    try {
      const db = await store.server();
      const device = { localpart: 'bob', deviceId: 'BOB', generation: 1 };
      const doc = { room: { timeline: { limit: 1 } } };
      const id = await db.tx(function save(conn) {
        return storeLocalFilter(conn, 'first', device, doc);
      });
      assert(isLocalFilter(id));
      assert(!isLocalFilter('0'));
      await db.tx(async function read(conn) {
        assertEquals(await loadLocalFilter(conn, 'first', device, id), doc);
        assertEquals(await loadLocalFilter(conn, 'other', device, id), null);
        assertEquals(
          await loadLocalFilter(
            conn,
            'first',
            { ...device, generation: 2 },
            id,
          ),
          null,
        );
        assertEquals(
          await loadLocalFilter(
            conn,
            'first',
            { ...device, deviceId: 'OTHER' },
            id,
          ),
          null,
        );
      }, { readOnly: true });
    } finally {
      await store.close();
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

async function assertLocalPeerReads(
  origin: string,
  client: Deno.HttpClient,
  self: string,
  roomId: string,
  runtime: Awaited<ReturnType<typeof startFacade>>['runtime'],
) {
  const peer = await startFakeServer({
    ourKeyDoc: () => Promise.resolve({ server_name: self, verify_keys: {} }),
  });
  try {
    const before = await restoredReplayEntries(runtime.server);
    const prefix = '/_matrix/federation/v1/';
    for (
      const [method, uri, body] of [
        ['PUT', prefix + 'send/held', encodeEnvelope(peer.name, 1, [], [])],
        [
          'GET',
          prefix +
          `query/profile?user_id=${encodeURIComponent('@alice:' + self)}`,
          undefined,
        ],
        [
          'GET',
          prefix + `state/${encodeURIComponent(roomId)}?event_id=%24unknown`,
          undefined,
        ],
        ['GET', prefix + 'media/download/unknown', undefined],
        [
          'POST',
          prefix + 'user/keys/query',
          JSON.stringify({ device_keys: {} }),
        ],
        ['GET', prefix + 'version', undefined],
      ] as const
    ) {
      const signed = await peer.sign(JSON.parse(requestCanonical(self, {
        method,
        uri,
        authorization: '',
        body: new TextEncoder().encode(body),
      }, peer.name)));
      const signatures = signed.signatures as Record<
        string,
        Record<string, string>
      >;
      const sig = signatures[peer.name][peer.keyId];
      const response = await fetch(origin + uri, {
        client,
        method,
        headers: {
          authorization:
            `X-Matrix origin="${peer.name}",destination="${self}",key="${peer.keyId}",sig="${sig}"`,
          ...(body !== undefined && { 'content-type': 'application/json' }),
        },
        body,
      });
      const answer = await response.json();
      if (uri === prefix + 'version') {
        assertEquals(response.status, 200, uri);
        assertEquals(answer.server.name, 'communico');
      } else {
        assertEquals(response.status, 503, uri);
        assertEquals(answer.errcode, 'M_UNAVAILABLE');
      }
    }
    assertEquals((await runtime.status()).streams, []);
    assertEquals(await restoredReplayEntries(runtime.server), before);
  } finally {
    await peer.close();
  }
}

async function assertWaitsForHome(
  origin: string,
  roomId: string,
  userId: string,
  token: string,
  runtime: Awaited<ReturnType<typeof startFacade>>['runtime'],
  oldHomePin: string,
) {
  const room = encodeURIComponent(roomId);
  const client = '/_matrix/client/v3/';
  const before = await restoredReplayEntries(runtime.server);
  for (
    const [method, path, body] of [
      ['POST', client + `join/${room}`, {}],
      ['POST', client + `rooms/${room}/leave`, {}],
      ['POST', client + `knock/${room}`, {}],
      ['POST', client + `rooms/${room}/invite`, { user_id: userId }],
      ['POST', client + 'keys/upload', {
        one_time_keys: { 'curve25519:new': 'new-key' },
      }],
      ['POST', client + 'login', { type: 'm.login.password' }],
      ['POST', client + 'keys/device_signing/upload', {}],
      ['POST', client + 'pushers/set', {
        app_id: 'test',
        pushkey: 'test-key',
        kind: null,
      }],
      ['POST', client + 'keys/claim', {
        one_time_keys: { [userId]: { LOCAL: 'curve25519' } },
      }],
      ['POST', '/_matrix/federation/v1/user/keys/claim', {
        one_time_keys: { [userId]: { LOCAL: 'curve25519' } },
      }],
      ['POST', '/_matrix/federation/v1/user/keys/query', {
        device_keys: { [userId]: [] },
      }],
      ['PUT', client + `rooms/${room}/send/m.room.member/held`, {
        membership: 'leave',
      }],
      // The family requires home before any archived room lookup.
      ['PUT', client + 'rooms/!absent:test/send/m.room.member/held', {
        membership: 'leave',
      }],
    ] as const
  ) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const answer = await response.json();
    assertEquals(response.status, 503, `${path}: ${JSON.stringify(answer)}`);
    assertEquals(answer.errcode, 'M_UNAVAILABLE', path);
    assertEquals(answer.one_time_keys, undefined, path);
  }
  assertEquals(await runtime.authorize(oldHomePin, '127.0.0.1'), false);
  assertEquals((await runtime.status()).streams, []);
  assertEquals(await restoredReplayEntries(runtime.server), before);
}

async function archiveKeyFixture(
  store: Store,
  tenant: Tenant,
  remote: Awaited<ReturnType<typeof startFakeServer>>,
) {
  const alice = '@alice:' + tenant.serverName;
  const carol = '@carol:' + tenant.serverName;
  const cachedUser = '@cached:' + remote.name;
  const staleSignatureUser = '@stale-signature:' + remote.name;
  const limits = config().e2ee;
  function deviceKey(user: string, publicKey: string) {
    return {
      user_id: user,
      device_id: 'LOCAL',
      algorithms: ['m.olm.v1.curve25519-aes-sha2'],
      keys: { 'ed25519:LOCAL': publicKey },
      signatures: {},
    };
  }
  async function signingKeys(user: string) {
    const masterPair = await generateSigningKeypair() as CryptoKeyPair;
    const masterPub = b64encodeStd(
      await exportPublicKeyRaw(masterPair.publicKey),
    );
    const masterId = 'ed25519:' + masterPub;
    const master = {
      user_id: user,
      usage: ['master'],
      keys: { [masterId]: masterPub },
      signatures: {},
    };
    async function subordinate(usage: string, pair: CryptoKeyPair) {
      const pub = b64encodeStd(await exportPublicKeyRaw(pair.publicKey));
      const key = {
        user_id: user,
        usage: [usage],
        keys: { ['ed25519:' + pub]: pub },
      };
      return await signJson(key, user, masterId, masterPair.privateKey);
    }
    const userSigner = await generateSigningKeypair() as CryptoKeyPair;
    return {
      keys: {
        master_key: master,
        self_signing_key: await subordinate(
          'self_signing',
          await generateSigningKeypair() as CryptoKeyPair,
        ),
        user_signing_key: await subordinate('user_signing', userSigner),
      },
      userSigner,
    };
  }
  const device = deviceKey(alice, tenant.publicB64);
  const { keys: localSigning, userSigner } = await signingKeys(alice);
  const { keys: otherSigning } = await signingKeys(carol);
  const owner = await deviceIdentity(tenant, 'alice', 'LOCAL');
  await tenant.tx(async function seedLocalKeys(tx) {
    await tx.e2ee.upload(
      owner,
      validateUpload(
        {
          device_keys: device,
          one_time_keys: { 'curve25519:archived': 'archived-key' },
        },
        alice,
        'LOCAL',
        limits,
      ),
    );
    assertEquals((await tx.e2ee.status(owner)).counts.curve25519, 1);
    await tx.crossSigning.upload(
      'alice',
      alice,
      signingUpload(localSigning, alice, limits),
      '{}',
      false,
    );
    await tx.crossSigning.upload(
      'carol',
      carol,
      signingUpload(otherSigning, carol, limits),
      '{}',
      false,
    );
  });
  const server = await store.server();
  async function cacheSignedRemoteKeys(user: string) {
    const cached = deviceKey(user, remote.publicB64);
    const { keys: { master_key, self_signing_key } } = await signingKeys(user);
    const hint = {
      user_id: user,
      stream_id: 1,
      prev_id: [],
      device_id: 'LOCAL',
      keys: cached,
    };
    await acceptDeviceDelta(server, deviceDelta(hint, limits), limits);
    const cut = await recoveryCut(server, user);
    assert(cut);
    assert(
      await installDeviceSnapshot(
        server,
        cut,
        remoteDeviceSnapshot(
          {
            user_id: user,
            stream_id: 1,
            devices: [{ device_id: 'LOCAL', keys: cached }],
            master_key,
            self_signing_key,
          },
          user,
          limits,
        ),
        limits,
      ),
    );
    const signedMaster = await signJson(
      structuredClone(master_key),
      alice,
      Object.keys(localSigning.user_signing_key.keys)[0],
      userSigner.privateKey,
    );
    const revision = await withRemoteSigningState(
      server,
      user,
      async (state) =>
        await tenant.tx(async (tx) => {
          const signers = await tx.keySignatures.basis('alice');
          assertEquals(
            await tx.keySignatures.upload('alice', alice, [{
              user,
              id: Object.values(master_key.keys)[0],
              json: signedMaster,
              remote: { json: master_key, revision: state.revision, signers },
            }]),
            { failures: {} },
          );
          return state.revision;
        }),
    );
    return { cached, master_key, self_signing_key, signedMaster, revision };
  }
  const cached = await cacheSignedRemoteKeys(cachedUser);
  const staleSignature = await cacheSignedRemoteKeys(staleSignatureUser);
  // Keep the same master key bytes so only the revision invalidates the signature.
  await server.tx((tx) =>
    tx.execute(
      'UPDATE remote_signing_keys SET revision=? WHERE user_id=?',
      [staleSignature.revision + 1, staleSignatureUser],
    )
  );
  return {
    alice,
    carol,
    cachedUser,
    device,
    cached,
    staleSignatureUser,
    staleSignature,
    localSigning,
    otherSigning,
  };
}

async function assertArchivedKeysHttp(
  origin: string,
  target: LoadedConfig,
  server: Awaited<ReturnType<typeof startFacade>>['runtime']['server'],
  token: string,
  outsiderToken: string,
  fixture: Awaited<ReturnType<typeof archiveKeyFixture>>,
  cachedPeer: Awaited<ReturnType<typeof startFakeServer>>,
  uncachedPeer: Awaited<ReturnType<typeof startFakeServer>>,
) {
  const {
    alice,
    carol,
    cachedUser,
    staleSignatureUser,
    localSigning,
    otherSigning,
  } = fixture;
  const route = origin + '/_matrix/client/v3/keys/query';
  const enabled = target.config.facade.allowlocalrestorekeysquery;
  const archiveRoot = restoreArchiveRoot(target.config.store.dir);
  const files = (await retainedArchiveFiles(server)).filter(({ path }) =>
    path.startsWith('store/server/') || path.startsWith('store/tenants/')
  );
  assertEquals(files.length, 2);
  const preflight = await fetch(route, {
    method: 'OPTIONS',
    headers: {
      origin: 'https://client.test',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization',
    },
  });
  if (enabled) {
    assert(preflight.ok);
    assertEquals(preflight.headers.get('access-control-allow-origin'), '*');
    await preflight.body?.cancel();
  } else {
    assertEquals(preflight.status, 503);
    assertEquals((await preflight.json()).errcode, 'M_UNAVAILABLE');
  }
  const query = await fetch(route, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      device_keys: {
        [alice]: [],
        [carol]: [],
        [cachedUser]: ['LOCAL'],
        [staleSignatureUser]: [],
        ['@missing:' + uncachedPeer.name]: [],
      },
    }),
  });
  const answer = await query.json();
  assertEquals(query.status, enabled ? 200 : 503, JSON.stringify(answer));
  if (enabled) {
    const anonymous = await fetch(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device_keys: { [alice]: [] } }),
    });
    assertEquals(anonymous.status, 401);
    assertEquals((await anonymous.json()).errcode, 'M_MISSING_TOKEN');
    const { unsigned: _unsigned, ...device } = answer.device_keys[alice].LOCAL;
    assertEquals(device, fixture.device);
    assertEquals(answer.device_keys[cachedUser], {
      LOCAL: { ...fixture.cached.cached, unsigned: {} },
    });
    assertEquals(
      answer.master_keys[cachedUser],
      fixture.cached.signedMaster,
      'Alice sees her stored signature on the cached remote master key',
    );
    assertEquals(answer.master_keys, {
      [alice]: localSigning.master_key,
      [carol]: otherSigning.master_key,
      [cachedUser]: fixture.cached.signedMaster,
      [staleSignatureUser]: fixture.staleSignature.master_key,
    });
    assertEquals(answer.self_signing_keys, {
      [alice]: localSigning.self_signing_key,
      [carol]: otherSigning.self_signing_key,
      [cachedUser]: fixture.cached.self_signing_key,
      [staleSignatureUser]: fixture.staleSignature.self_signing_key,
    });
    assertEquals(answer.user_signing_keys, {
      [alice]: localSigning.user_signing_key,
    });
    assertEquals(answer.failures, {
      [uncachedPeer.name]: {
        errcode: 'M_UNAVAILABLE',
        error: 'remote keys unavailable',
      },
    });
    assertEquals(answer.one_time_keys, undefined);
    const outsider = await fetch(route, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${outsiderToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ device_keys: { [cachedUser]: ['LOCAL'] } }),
    });
    const otherAnswer = await outsider.json();
    assertEquals(outsider.status, 200, JSON.stringify(otherAnswer));
    assertEquals(otherAnswer.master_keys, {
      [cachedUser]: fixture.cached.master_key,
    });
  } else assertEquals(answer.errcode, 'M_UNAVAILABLE');
  assertEquals(cachedPeer.requests, []);
  assertEquals(uncachedPeer.requests, []);
  for (const { sha256 } of files) {
    assertEquals((await describePayload(archiveRoot, sha256)).sha256, sha256);
  }
}

async function assertLocalStartup(
  base: string,
  roomId: string,
  bob: string,
  carol: string,
  t: Deno.TestContext,
) {
  await t.step(
    'local preflight reaches the CORS middleware only for admitted methods',
    async function localPreflight() {
      function preflight(path: string, requestedMethod: string) {
        return fetch(base + path, {
          method: 'OPTIONS',
          headers: {
            origin: 'https://client.test',
            'access-control-request-method': requestedMethod,
            'access-control-request-headers': 'authorization',
          },
        });
      }
      const allowed = await preflight('/sync', 'GET');
      assert(allowed.ok, `${allowed.status}: ${await allowed.text()}`);
      assertEquals(allowed.headers.get('access-control-allow-origin'), '*');
      assert(
        allowed.headers.get('access-control-allow-headers')?.toLowerCase()
          .includes('authorization'),
      );
      for (
        const [path, method] of [['/sync', 'PUT'], ['/createRoom', 'POST']]
      ) {
        const denied = await preflight(path, method);
        assertEquals(denied.status, 503);
        assertEquals((await denied.json()).errcode, 'M_UNAVAILABLE');
      }
    },
  );
  const user = encodeURIComponent(`@bob:${config().server.name}`);
  const other = encodeURIComponent(`@carol:${config().server.name}`);
  const filterPath = `/user/${user}/filter`;
  const roomData = `/rooms/${encodeURIComponent(roomId)}`;
  const accountData = '/account_data/org.communico.restore';
  async function request(
    path: string,
    status: number,
    token: string | null = bob,
    method = 'GET',
    body?: unknown,
  ) {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const answer = await response.json();
    assertEquals(response.status, status, `${path}: ${JSON.stringify(answer)}`);
    return answer;
  }
  const master = '/pushrules/global/override/.m.rule.master';
  for (
    const [path, prove] of [
      ['/capabilities', function checkCapabilities(answer) {
        assertEquals(answer.capabilities['m.room_versions'].default, '11');
      }],
      ['/pushrules/', function checkRulesets(answer) {
        assertEquals(answer.global.override[0].rule_id, '.m.rule.master');
      }],
      ['/pushrules/global', function checkGlobalRules(answer) {
        assertEquals(answer.override[0].rule_id, '.m.rule.master');
      }],
      [master, function checkRule(answer) {
        assertEquals(answer.rule_id, '.m.rule.master');
      }],
      [master + '/enabled', function checkRuleEnabled(answer) {
        assertEquals(answer, { enabled: false });
      }],
      [master + '/actions', function checkRuleActions(answer) {
        assertEquals(answer, { actions: [] });
      }],
      [`/profile/${user}`, function checkProfile(answer) {
        assertEquals(answer.displayname, 'Bob');
      }],
      [`/profile/${user}/displayname`, function checkName(answer) {
        assertEquals(answer, { displayname: 'Bob' });
      }],
      [`/profile/${user}/avatar_url`, function checkAvatar(answer) {
        assertEquals(answer, {});
      }],
      [
        `/profile/${user}/org.communico.restore`,
        function checkProfileField(answer) {
          assertEquals(answer, { 'org.communico.restore': 'archived profile' });
        },
      ],
      [`/user/${user}${accountData}`, function checkAccountData(answer) {
        assertEquals(answer, { cut: 'archive' });
      }],
      [
        `/user/${user}${roomData}${accountData}`,
        function checkRoomAccountData(answer) {
          assertEquals(answer, { cut: 'archived room' });
        },
      ],
      ['/voip/turnServer', function checkTurn(answer) {
        assertEquals(answer, {});
      }],
    ] satisfies [
      string,
      (answer: Awaited<ReturnType<typeof request>>) => void,
    ][]
  ) {
    await t.step(
      `local authenticated GET ${path}`,
      async function startupRead() {
        prove(await request(path, 200));
        assertEquals(
          (await request(path, 401, null)).errcode,
          'M_MISSING_TOKEN',
        );
      },
    );
  }
  let filterId: string | undefined;
  const filter = { room: { timeline: { types: [] } } };
  await t.step(
    'local filter create is authenticated and self-only',
    async function localFilterCreate() {
      assertEquals(
        (await request(filterPath, 401, null, 'POST', filter)).errcode,
        'M_MISSING_TOKEN',
      );
      assertEquals(
        (await request(filterPath, 403, carol, 'POST', filter)).errcode,
        'M_FORBIDDEN',
      );
      assertEquals(
        (await request(filterPath, 400, bob, 'POST', [])).errcode,
        'M_BAD_JSON',
      );
      filterId =
        (await request(filterPath, 200, bob, 'POST', filter)).filter_id;
      assert(typeof filterId === 'string');
    },
  );
  await t.step(
    'local filter read is authenticated and sync uses the stored document',
    async function localFilterRead() {
      const path = `${filterPath}/${filterId ?? 'absent'}`;
      assertEquals((await request(path, 401, null)).errcode, 'M_MISSING_TOKEN');
      assertEquals((await request(path, 403, carol)).errcode, 'M_FORBIDDEN');
      assertEquals(await request(path, 200), filter);
      assertEquals(
        (await request(`/user/${other}/filter/${filterId}`, 404, carol))
          .errcode,
        'M_NOT_FOUND',
      );
      assert(
        (await request('/sync', 200)).rooms.join[roomId].timeline.events
          .length > 0,
      );
      const filtered = await request(`/sync?filter=${filterId}`, 200);
      assertEquals(filtered.rooms.join[roomId].timeline.events, []);
    },
  );
  await t.step(
    'local profile and account data remain private and writes wait for home',
    async function privateStartupReads() {
      for (
        const path of [
          `/profile/${user}`,
          `/user/${user}${accountData}`,
          `/user/${user}${roomData}${accountData}`,
        ]
      ) {
        assertEquals((await request(path, 403, carol)).errcode, 'M_FORBIDDEN');
      }
      for (
        const path of [
          `/profile/${user}/displayname`,
          `/user/${user}${accountData}`,
          master + '/enabled',
        ]
      ) {
        assertEquals(
          (await request(path, 503, bob, 'PUT', {})).errcode,
          'M_UNAVAILABLE',
        );
      }
    },
  );
}

async function assertLocalRoomReads(
  base: string,
  roomId: string,
  bob: string,
  carol: string,
  nextBatch: string,
  t: Deno.TestContext,
) {
  const room = `/rooms/${encodeURIComponent(roomId)}`;
  const aliceId = '@alice:' + config().server.name;
  const bobId = '@bob:' + config().server.name;
  const at = '?not_membership=leave&at=' + encodeURIComponent(nextBatch);
  const expected = [[aliceId, 'join'], [bobId, 'join']];
  type StateEvent = {
    type: string;
    state_key: string;
    content: Record<string, unknown>;
  };
  type MemberChunk = { chunk: StateEvent[] };
  function memberships({ chunk }: MemberChunk) {
    return chunk.map((
      { state_key, content },
    ) => [state_key, content.membership])
      .sort();
  }
  async function read(
    path: string,
    status: number,
    token: string | null = bob,
  ) {
    const response = await fetch(base + path, {
      headers: token === null ? {} : { authorization: `Bearer ${token}` },
    });
    const body = await response.json();
    assertEquals(response.status, status, `${path}: ${JSON.stringify(body)}`);
    return body;
  }
  await t.step('local restore GET /whoami', async function whoami() {
    assertEquals(await read('/account/whoami', 200), {
      user_id: bobId,
      device_id: 'LOCAL',
    });
    assertEquals(
      (await read('/account/whoami', 401, null)).errcode,
      'M_MISSING_TOKEN',
    );
  });
  await t.step('local restore GET /members', async function members() {
    assertEquals(
      memberships(await read(`${room}/members${at}`, 200)),
      expected,
    );
    assertEquals(
      memberships(await read(`${room}/members?membership=join`, 200)),
      expected,
    );
    assertEquals(
      (await read(`${room}/members?not_membership=join`, 200)).chunk,
      [],
    );
    const token = parseStreamToken(nextBatch)!;
    const foreign = encodeStreamToken({
      ...token,
      domain: crypto.randomUUID(),
    });
    assertEquals(
      memberships(
        await read(
          `${room}/members?at=${encodeURIComponent(foreign)}`,
          200,
        ),
      ),
      expected,
    );
    assertEquals(
      (await read(`${room}/members?at=not-a-token`, 400)).errcode,
      'M_INVALID_PARAM',
    );
  });
  await t.step('local restore GET /joined_members', async function joined() {
    const { joined } = await read(`${room}/joined_members`, 200);
    assertEquals(Object.keys(joined).sort(), [aliceId, bobId]);
    assertEquals(joined[bobId], { display_name: null, avatar_url: null });
  });
  await t.step('local restore GET /state', async function roomState() {
    const state = await read(`${room}/state`, 200) as StateEvent[];
    assertEquals(
      state.find((event) => event.type === 'm.room.name')?.content,
      { name: 'Original room on home' },
    );
    assertEquals(
      memberships({
        chunk: state.filter((event) => event.type === 'm.room.member'),
      }),
      expected,
    );
  });
  await t.step(
    'local room reads require membership and auth',
    async function visibility() {
      for (const path of [`members${at}`, 'joined_members', 'state']) {
        assertEquals(
          (await read(`${room}/${path}`, 403, carol)).errcode,
          'M_FORBIDDEN',
        );
        assertEquals(
          (await read(`${room}/${path}`, 401, null)).errcode,
          'M_MISSING_TOKEN',
        );
      }
    },
  );
}

async function assertLocalSend(
  base: string,
  roomId: string,
  alice: string,
  bob: string,
  carol: string,
  server: import('#engine/store/inspect.ts').CapturedQuery,
  signing: {
    keyId: string;
    publicKey: string;
    parents: string[];
    version: string;
    archivePosition?: { domain: string; events: number };
  },
  t: Deno.TestContext,
) {
  async function send(txn: string, body: string) {
    const sent = await fetch(
      `${base}/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txn}`,
      {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${alice}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ msgtype: 'm.text', body }),
      },
    );
    assertEquals(sent.status, 200, await sent.clone().text());
    const result = await sent.json();
    return result.event_id as string;
  }
  async function readSync(token: string, since?: string) {
    const sync = await fetch(
      `${base}/sync${
        since === undefined ? '' : '?since=' + encodeURIComponent(since)
      }`,
      {
        headers: { authorization: `Bearer ${token}` },
      },
    );
    assertEquals(sync.status, 200, await sync.clone().text());
    return await sync.json();
  }
  const event_id = await send('local-1', 'Local recovery work');
  assert(typeof event_id === 'string' && event_id.startsWith('$'));
  await assertLocalStartup(base, roomId, bob, carol, t);
  const snapshot = await readSync(bob);
  await assertLocalRoomReads(base, roomId, bob, carol, snapshot.next_batch, t);
  const joined = snapshot.rooms.join[roomId];
  const delivered = joined.timeline.events.filter(
    (event: { event_id: string }) => event.event_id === event_id,
  );
  assertEquals(delivered.length, 1);
  assertEquals(delivered[0].content.body, 'Local recovery work');
  assertEquals((await readSync(carol)).rooms.join[roomId], undefined);
  if (signing.archivePosition) {
    const { domain, events } = signing.archivePosition;
    const oldSince = function archiveSince(eSeq: number) {
      return encodeStreamToken({
        domain,
        eSeq,
        pSeq: 0,
        tSeq: 0,
        rSeq: 0,
        aSeq: 0,
        dSeq: 0,
        mSeq: 0,
        kSeq: 0,
      });
    };
    await t.step(
      'classic sync resumes an archived facade cut exactly',
      async function resumeArchivedCut() {
        const resumed = await readSync(bob, oldSince(events));
        assertEquals(resumed.rooms.join[roomId].timeline.limited, false);
        assertEquals(
          resumed.rooms.join[roomId].timeline.events.map(restoredEventId),
          [event_id],
        );
        assertEquals(resumed.to_device.events, []);
      },
    );
    await t.step('classic sync gaps a facade cut past the backup', async () => {
      // A later old-facade cut must not alias the first local log event.
      const lost = oldSince(events + 1);
      const gapped = await readSync(bob, lost);
      const room = gapped.rooms.join[roomId];
      assertEquals(room.timeline.limited, true);
      assert(room.timeline.events.map(restoredEventId).includes(event_id));
      assertEquals(
        room.state.events.map(restoredEventId),
        joined.state.events.map(restoredEventId),
      );
      assertEquals(
        parseStreamToken(gapped.next_batch)?.domain,
        parseStreamToken(snapshot.next_batch)?.domain,
      );
      assert(gapped.next_batch !== lost);
      assertEquals((await readSync(carol, lost)).rooms.join[roomId], undefined);
    });
  }
  let slidingPos: string | undefined;
  await t.step(
    'sliding sync lists archived and local events only for the member',
    async function restoredSlidingSync() {
      const response = await readRestoredSliding(base, roomId, bob);
      assertEquals(response.lists.rooms.ops[0].room_ids, [roomId]);
      assertEquals(
        response.rooms[roomId].timeline.slice(-2).map(restoredEventId),
        [signing.parents[0], event_id],
      );
      const denied = await readRestoredSliding(base, roomId, carol);
      assertEquals(denied.lists.rooms.count, 0);
      assertEquals(denied.rooms, {});
      slidingPos = response.pos as string;
    },
  );
  await assertLocalEventReads(
    base,
    roomId,
    bob,
    carol,
    signing.parents[0],
    event_id,
  );
  assertEquals(await send('local-1', 'Retry with different body'), event_id);
  const successor = await send('local-2', 'Successor');
  if (slidingPos !== undefined) {
    await t.step(
      'sliding sync advances past the local event once despite a saved inbox cursor',
      async function restoredSlidingIncrement() {
        const oldInbox = formatPosition(
          signing.archivePosition?.domain ?? crypto.randomUUID(),
          'saved-inbox',
        );
        const next = await readRestoredSliding(
          base,
          roomId,
          bob,
          slidingPos,
          oldInbox,
        );
        assertEquals(next.rooms[roomId].timeline.map(restoredEventId), [
          successor,
        ]);
        assertEquals(next.rooms[roomId].num_live, 1);
        assertEquals(next.extensions.to_device, {
          next_batch: next.pos,
          events: [],
        });
        assertEquals(next.extensions.e2ee.device_unused_fallback_key_types, []);
        assertEquals(
          (await readRestoredSliding(base, roomId, bob, next.pos)).rooms,
          {},
        );
      },
    );
  }
  const incremental = await readSync(bob, snapshot.next_batch);
  assertEquals(
    incremental.rooms.join[roomId].timeline.events.map((
      e: { event_id: string },
    ) => e.event_id),
    [successor],
  );
  await t.step(
    'messages cross the archive and local log in either direction',
    async function restoredMessages() {
      await assertLocalMessages(
        `${base}/rooms/${encodeURIComponent(roomId)}/messages`,
        bob,
        carol,
        signing.parents[0],
        event_id,
        successor,
        incremental.next_batch,
      );
    },
  );
  await t.step(
    'context uses the archive and the local log around the same pivot',
    async function restoredContext() {
      await assertLocalContext(
        `${base}/rooms/${encodeURIComponent(roomId)}/context/${
          encodeURIComponent(event_id)
        }`,
        bob,
        carol,
        signing.parents[0],
        event_id,
        successor,
      );
    },
  );
  assertEquals(
    (await readSync(bob, incremental.next_batch)).rooms.join[roomId],
    undefined,
  );
  const local = (await restoredReplayEntries(server)).filter((entry) =>
    entry.provenance === 'local' && entry.family === 'room'
  );
  assertEquals(local.map(({ room }) => room.pdu.event_id), [
    event_id,
    successor,
  ]);
  assertEquals(local[0].room.pdu.prev_events, signing.parents);
  assertEquals(local[1].room.pdu.prev_events, [event_id]);
  for (const { room: { pdu } } of local) {
    const verified = await verify(
      pdu,
      signing.version,
      productionKeyResolver({
        async getVerifyKey(server, keyId) {
          assertEquals(server, pdu.origin);
          assertEquals(keyId, signing.keyId);
          return await importPublicKeyFromRaw(matrixBase64(signing.publicKey)!);
        },
      }),
    );
    assertEquals(verified.eventId, pdu.event_id);
  }
}

function restoredEventId(event: { event_id: string }) {
  return event.event_id;
}

async function readRestoredSliding(
  base: string,
  roomId: string,
  token: string,
  pos?: string,
  toDeviceSince?: string,
) {
  const url = new URL(
    '../unstable/org.matrix.simplified_msc3575/sync',
    `${base}/`,
  );
  url.searchParams.set('timeout', '0');
  if (pos !== undefined) url.searchParams.set('pos', pos);
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      lists: {
        rooms: { ranges: [[0, 9]], timeline_limit: 10, required_state: [] },
      },
      room_subscriptions: {
        [roomId]: { timeline_limit: 10, required_state: [] },
      },
      ...(toDeviceSince === undefined ? {} : {
        extensions: {
          to_device: { enabled: true, since: toDeviceSince },
          e2ee: { enabled: true },
        },
      }),
    }),
  });
  assertEquals(response.status, 200, await response.clone().text());
  return await response.json();
}

async function assertLocalMessages(
  url: string,
  bob: string,
  carol: string,
  archived: string,
  local: string,
  successor: string,
  since: string,
) {
  async function page(
    query: Record<string, string>,
    ids: string[],
    terminal = false,
  ) {
    const response = await fetch(url + '?' + new URLSearchParams(query), {
      headers: { authorization: `Bearer ${bob}` },
    });
    const body = await response.json();
    assertEquals(response.status, 200, JSON.stringify(body));
    assertEquals(body.chunk.map((e: { event_id: string }) => e.event_id), ids);
    assertEquals(body.start, query.from ?? '');
    if (query.filter !== undefined) {
      assertEquals(body.state.map((e: { state_key: string }) => e.state_key), [
        body.chunk[0].sender,
      ]);
    }
    if (terminal) assertEquals(body.end, undefined);
    else assert(typeof body.end === 'string');
    return body.end as string;
  }
  const tip = await page({
    dir: 'b',
    limit: '1',
    filter: '{"lazy_load_members":true}',
  }, [successor]);
  const middle = await page({ dir: 'b', from: tip, limit: '1' }, [local]);
  const seam = await page({ dir: 'b', from: tip, limit: '2' }, [
    local,
    archived,
  ]);
  await page({ dir: 'b', from: since, to: seam, limit: '10' }, [
    successor,
    local,
  ]);
  await page({ dir: 'f', from: seam, to: middle, limit: '10' }, [local]);
  await page(
    { dir: 'f', from: middle, to: tip, limit: '10' },
    [successor],
    true,
  );
  const hidden = await fetch(url + '?dir=b', {
    headers: { authorization: `Bearer ${carol}` },
  });
  assertEquals(hidden.status, 403, await hidden.text());
}

async function assertLocalContext(
  url: string,
  bob: string,
  carol: string,
  archived: string,
  local: string,
  successor: string,
) {
  const visible = await fetch(url + '?limit=2', {
    headers: { authorization: `Bearer ${bob}` },
  });
  const body = await visible.json();
  assertEquals(visible.status, 200, JSON.stringify(body));
  assertEquals(body.event.event_id, local);
  assertEquals(
    body.events_before.map((e: { event_id: string }) => e.event_id),
    [archived],
  );
  assertEquals(body.events_after.map((e: { event_id: string }) => e.event_id), [
    successor,
  ]);
  assert(body.state.some((e: { type: string }) => e.type === 'm.room.create'));
  assert(typeof body.start === 'string' && typeof body.end === 'string');
  const hidden = await fetch(url, {
    headers: { authorization: `Bearer ${carol}` },
  });
  assertEquals(hidden.status, 404, await hidden.text());
}

async function assertLocalEventReads(
  base: string,
  room: string,
  bob: string,
  carol: string,
  archived: string,
  local: string,
) {
  for (const event of [archived, local]) {
    assert(event?.startsWith('$'));
    const url = `${base}/rooms/${encodeURIComponent(room)}/event/${
      encodeURIComponent(event)
    }`;
    const visible = await fetch(url, {
      headers: { authorization: `Bearer ${bob}` },
    });
    const body = await visible.json();
    assertEquals(visible.status, 200, JSON.stringify(body));
    assertEquals(body.event_id, event);
    if (event === local) assertEquals(body.content.body, 'Local recovery work');
    const hidden = await fetch(url, {
      headers: { authorization: `Bearer ${carol}` },
    });
    assertEquals(hidden.status, 404, await hidden.text());
  }
}

type SealRaceSource = {
  archive: string;
  home: string;
  retired: string;
  departedRoom: string;
};

function sealRaceRequest() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: release.resolve,
    wrap(request: Request) {
      if (!new URL(request.url).pathname.endsWith('/seal-race')) return request;
      return new Request(request, {
        body: new ReadableStream<Uint8Array>({
          async pull(controller) {
            entered.resolve();
            await release.promise;
            controller.enqueue(new Uint8Array(await request.arrayBuffer()));
            controller.close();
          },
        }, { highWaterMark: 0 }),
      });
    },
  };
}

async function assertMatrixSealRace(
  base: string,
  room: string,
  token: string,
  target: LoadedConfig,
  source: SealRaceSource,
  race: ReturnType<typeof sealRaceRequest>,
  runtime: Awaited<ReturnType<typeof startFacade>>['runtime'],
  tls: Awaited<ReturnType<typeof facadeTls>>,
) {
  const homeConfig = { ...target.config.store, dir: source.home };
  const home = await openStore(homeConfig, {
    schemas: { server: serverSchema, tenant: tenantSchema, room: roomSchema },
  });
  async function immutablePayloads() {
    const { payloads } = await readManifest(source.archive);
    return await Promise.all(
      ['manifest.json', ...payloads.map(({ path }) => path)]
        .map((path) => describePayload(source.archive, path)),
    );
  }
  function send(txn: string) {
    return fetch(
      `${base}/_matrix/client/v3/rooms/${
        encodeURIComponent(room)
      }/send/m.room.message/${txn}`,
      {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ msgtype: 'm.text', body: txn }),
      },
    );
  }
  try {
    const before = await immutablePayloads();
    const tenant = await openTenant(home, target.config.server.name);
    const hp = new Pairings(
      await home.server(),
      tenant.signer(),
      tenant.publicB64,
      tls.homePin,
    );
    await hp.revokeForRestore(source.retired);
    const pending = await hp.create({
      node: target.config.facade.nodeid,
      url: 'https://127.0.0.1',
      facadePin: tls.facadePin,
      expires: Date.now() + 60_000,
      required: [...LINK_CAPABILITIES, RESTORE_SEAL_CAPABILITY],
    });
    await bindReplacementArchive(
      source.archive,
      {
        ...target,
        config: {
          ...target.config,
          server: { ...target.config.server, role: 'home' },
          store: homeConfig,
        },
      },
      home,
      hp,
      source.retired,
      pending.id,
    );
    for (const id of [room, source.departedRoom]) {
      const path = `store/rooms/${await keyFor(id)}/data.db`;
      assert(before.some((payload) => payload.path === path));
      assertEquals(
        await (await home.server()).query(
          'SELECT path FROM facade_restore_archive_files WHERE path=?',
          [path],
        ),
        id === room ? [{ path }] : [],
        `bound proof payload for ${id === room ? 'joined' : 'departed'} room`,
      );
    }
    await runtime.initialize();
    const fp = await runtime.pairings();
    await fp.accept(pending);
    const grant = await hp.grant(
      pending.id,
      await fp.challenge(pending.id, pending.secret, tls.homePin),
    );
    const accepted = await send('before-seal');
    assertEquals(accepted.status, 200, await accepted.clone().text());
    const eventId = (await accepted.json()).event_id;
    assert(typeof eventId === 'string');
    const localPosition = (await readRestoredSliding(
      `${base}/_matrix/client/v3`,
      room,
      token,
    )).pos as string;
    const [committed] = (await restoredReplayEntries(runtime.server)).filter(
      ({ provenance }) => provenance === 'local',
    );
    assert(committed?.provenance === 'local' && committed.family === 'room');
    assertEquals(committed.room.pdu.event_id, eventId);
    const waiting = send('seal-race');
    try {
      await Promise.race([
        race.entered,
        waiting.then(function requireAdmitted(response) {
          throw new Error(
            `request did not reach its body barrier: ${response.status}`,
          );
        }),
      ]);
      const receipt = await fp.complete(pending.id, grant, tls.homePin);
      assertEquals(receipt.body.seal?.manifest, [
        { family: 'room', id: committed.id, digest: committed.digest },
      ]);
      await hp.confirm(pending.id, receipt);
      const reset = await assertRejects(
        function resumeLocalPositionOnReplacement() {
          return requireSlidingDomain(runtime.server, localPosition);
        },
        MatrixError,
        'unknown sliding sync position',
      );
      assertEquals(reset.status, 400);
      assertEquals(reset.errcode, 'M_UNKNOWN_POS');
      race.release();
      const unavailable = await waiting;
      assertEquals(unavailable.status, 503, await unavailable.clone().text());
      assertEquals((await unavailable.json()).errcode, 'M_UNAVAILABLE');
      const later = await send('after-seal');
      assertEquals(later.status, 503, await later.clone().text());
      assertEquals((await later.json()).errcode, 'M_UNAVAILABLE');
      assertEquals(
        (await restoredReplayEntries(runtime.server)).filter(({ provenance }) =>
          provenance === 'local'
        ),
        [committed],
      );
      assertEquals(await immutablePayloads(), before);
    } finally {
      race.release();
      await waiting.catch(function preserveRaceFailure() {});
    }
  } finally {
    await home.close();
  }
}

async function assertReconnectedCustody(f: {
  client: Awaited<ReturnType<typeof openJournalClient>>;
  custody: Extract<StoredReplayEntry, { family: 'egress' }>;
  definitive: string;
  home: Store;
  tenant: Awaited<ReturnType<typeof openTenant>>;
  hp: Pairings;
  fp: Pairings;
  node: Awaited<ReturnType<typeof initializeNode>>;
  store: Store;
  db: Awaited<ReturnType<Store['server']>>;
  journal: Journal;
  replay: ReturnType<typeof startRestoreReplay>;
  limits: { maxItems: number; maxBytes: number };
  readers: typeof LINK_SUPPORTED;
  peers: Awaited<ReturnType<typeof restorePeerFixture>>;
}) {
  const { client, custody, home, tenant, hp, fp, node, store, db, journal } = f;
  const { node: slot, pairing, incarnation } = client.peer;
  const self = tenant.serverName;
  const homeDB = await home.server();
  const homeJournal = new Journal(homeDB, f.readers);
  const destination = custody.resource;
  const independent = f.peers.unrelated.name;
  const replica = await enrolledTenant(store, fp, self, slot);
  const signer = replica.signer();
  await f.peers.clear.trustOurKey(signer.keyId, replica.publicB64);
  await f.peers.unrelated.trustOurKey(signer.keyId, replica.publicB64);
  const controls = new OwnerControls(db, await store.tenant(self), fp, node);
  const dispatcher = new EgressOwner(
    db,
    fp,
    function sendFromFacade(envelope) {
      return dispatchBatch(db, signer, envelope);
    },
    function readyDevice() {
      return Promise.resolve(true);
    },
    undefined,
    true,
  );
  const homeOwner = new HomeEgress(
    homeDB,
    hp,
    homeJournal,
    [slot],
    'facade',
    function rejectHomeDial() {
      throw new Error('retained local custody must dispatch at the facade');
    },
    function deferWakeToNextPass() {},
  );
  const retained = {
    source: slot,
    incarnation,
    stream: 'retained-egress:' + destination,
  };
  const control = {
    source: 'home',
    incarnation: pairing,
    stream: 'owner-control',
  };
  const proposal = { ...control, stream: 'egress:' + destination };
  const failures: unknown[] = [];
  const reconciler = new JournalReconciler({
    client,
    journal: homeJournal,
    limits: f.limits,
    async apply(stream) {
      try {
        return await homeOwner.applyLocalCustody(
          homeJournal,
          stream,
          slot,
          pairing,
        );
      } catch (error) {
        if (
          error instanceof LinkError && error.code === 'LINK_UNAVAILABLE' &&
          error.message === 'egress awaits its destination owner'
        ) return false;
        throw error;
      }
    },
    failed(error) {
      failures.push(error);
    },
  });
  async function pass(stream: Stream) {
    const hello = await reconciler.reconcile(undefined, [stream]);
    assert(hello.retainedReplay);
    await reconciler.drain();
    if (failures.length) throw failures[0];
  }

  await exportOwnerControl(home, tenant, hp, pairing);
  await homeOwner.exportCustodyCut(slot, pairing);
  await pass(control);
  while (await controls.apply(journal, control)) continue;
  await pass(control);
  assert(
    (await custodyCut(homeDB, pairing))?.destinations.includes(destination),
  );
  await f.replay.changed();
  const retainedHead = (await client.hello()).outgoing.find(
    function retainedDestination(stream) {
      return stream.stream === retained.stream;
    },
  );
  assertEquals(
    retainedHead?.received.sequence,
    2,
    'a known local receipt and the next pending send must be placed without an intervening ACK',
  );
  const delivery = dispatcher.localDelivery();
  const wire = f.peers.custody.wire;
  const original = {
    path: '/_matrix/federation/v1/send/' + custody.custody.txnId,
    body: custody.custody.body,
  };
  assertEquals(wire.slice(-1), [original]);
  const beforeRetry = wire.slice();
  const cut = await custodyCut(homeDB, pairing);
  assert(cut);
  // The old home may hold an exact send newer than the facade backup.
  // Model its already-dispatched envelope with the response still outstanding.
  const oldTransaction = 'retired-home-pending';
  await homeDB.execute(
    'INSERT INTO facade_egress(destination,txn_id,body,mode,pairing,fence) VALUES(?,?,?,?,?,?)',
    [
      destination,
      oldTransaction,
      encodeEnvelope(self, 1, [], []),
      'direct',
      cut.retired,
      'retired-home-fence',
    ],
  );
  await db.tx(async function queueBothLanes(tx) {
    await enqueueEdu(tx, 'after-retained', destination, 'm.test', {
      sequence: 2,
    });
    await enqueueEdu(tx, 'independent', independent, 'm.test', { sequence: 3 });
  });
  const delivered = Promise.withResolvers<void>();
  const sender = startSender({
    store,
    signer,
    ...delivery,
    onDelivered() {
      if (wire.length === beforeRetry.length + 2) delivered.resolve();
      return Promise.resolve();
    },
  });
  try {
    sender.wake(destination);
    sender.wake(independent);
    const unrelated = await watchdog(
      f.peers.custody.other.promise,
      'unrelated lane before retained retry',
    );
    assertEquals((unrelated as { edus: unknown }).edus, [{
      edu_type: 'm.test',
      content: { sequence: 3 },
    }]);
    assertEquals(wire, beforeRetry);
    assertEquals(await delivery.recovery.select(destination), 'held');
    // The stream places both immutable entries together. Home settles the
    // saved verdict first and cannot propose the uncertain send past old work.
    await pass(retained);
    assertEquals(
      (await restoredReplayEntries(db)).find(({ id }) => id === f.definitive)
        ?.result,
      { disposition: 'known', receipt: { status: 200, pdus: {} } },
    );
    assertEquals(wire, beforeRetry);
    await pass(retained);
    assertEquals(
      (await homeJournal.page(slot, 'out', proposal, 0, f.limits)).records,
      [],
      'retained local custody must not propose ahead of old home custody',
    );
    assertEquals(wire, beforeRetry);
    assertEquals(
      await homeDB.execute(
        'UPDATE facade_egress SET result_json=? WHERE pairing=? AND destination=? AND txn_id=? AND result_json IS NULL',
        ['{"pdus":{}}', cut.retired, destination, oldTransaction],
      ),
      1,
    );
    await pass(retained);
    await pass(proposal);
    assert(await dispatcher.apply(journal, proposal));
    assertEquals(wire, [...beforeRetry, original]);
    await pass(proposal);

    const ack = client.ack.bind(client);
    let observedSettlement = false;
    client.ack = async function verifyCustodyUntilApplicationAck(
      stream,
      cut,
      signal,
    ) {
      if (
        stream.stream === retained.stream && cut.applied.sequence === 2 &&
        !observedSettlement
      ) {
        assert(
          !(await custodyCut(homeDB, pairing))?.destinations.includes(
            destination,
          ),
        );
        assertEquals(await delivery.recovery.select(destination), 'held');
        assertEquals(wire, [...beforeRetry, original]);
        observedSettlement = true;
      }
      return await ack(stream, cut, signal);
    };
    try {
      await pass(retained);
    } finally {
      client.ack = ack;
    }
    assert(observedSettlement, 'home applied custody before the source ACK');
    assertEquals(await frozenBatch(db, destination, true), null);
    await pass(control);
    while (await controls.apply(journal, control)) continue;
    await pass(control);
    sender.wake(destination);
    await watchdog(
      delivered.promise,
      'ordinary successor after retained retry',
    );
    await pass(retained);
    assertEquals(wire.slice(0, -1), [...beforeRetry, original]);
    const successor = wire.at(-1)!;
    assert(successor.path !== original.path);
    assertEquals(JSON.parse(successor.body).edus, [{
      edu_type: 'm.test',
      content: { sequence: 2 },
    }]);
    const entries = await restoredReplayEntries(db);
    assertEquals(entries.find(({ id }) => id === custody.id)?.result, {
      disposition: 'applied',
      receipt: { status: 200, pdus: {} },
    });
  } finally {
    await sender.stop();
  }
}

async function assertLateLocalCustody(
  base: string,
  room: string,
  token: string,
  target: LoadedConfig,
  source: SealRaceSource,
  facade: Awaited<ReturnType<typeof startFacade>>,
  lifetime: ServerLifetime,
  tls: Awaited<ReturnType<typeof facadeTls>>,
  peers: Awaited<ReturnType<typeof restorePeerFixture>>,
  late: CustodyScenario,
) {
  const homeConfig = { ...target.config.store, dir: source.home };
  const schemas = {
    server: serverSchema,
    tenant: tenantSchema,
    room: roomSchema,
  };
  const home = await openStore(homeConfig, { schemas });
  const { runtime } = facade;
  peers.custody.response = late !== 'late-refusal'
    ? Response.json({ pdus: {} })
    : Response.json({ errcode: 'M_FORBIDDEN', error: 'late refusal' }, {
      status: 403,
    });
  let link: Awaited<ReturnType<typeof startLinkTransport>> | undefined;
  let replayWorker: ReturnType<typeof startRestoreReplay> | undefined;
  try {
    const tenant = await openTenant(home, target.config.server.name);
    const hp = new Pairings(
      await home.server(),
      tenant.signer(),
      tenant.publicB64,
      tls.homePin,
    );
    await hp.revokeForRestore(source.retired);
    await runtime.initialize();
    const fp = await runtime.pairings();
    const self = target.config.server.name;
    const slot = target.config.facade.nodeid;
    const node = await initializeNode(runtime.server, self, slot);
    const readers = [...LINK_SUPPORTED, ...RETAINED_REPLAY_READERS];
    const journal = new Journal(runtime.server, readers);
    const limits = { maxItems: 10, maxBytes: 1024 * 1024 };
    const replay = replayWorker = startRestoreReplay(runtime.server, {
      store: target.config.store,
      directory: runtime.store.directory,
      async requireScope() {},
      changed() {},
      blocked(entry, error) {
        if (entry.family === 'egress') throw error;
      },
    });
    const listen = async function listenForHome(port: number) {
      return await startLinkTransport({
        hostname: '127.0.0.1',
        port,
        tls: tls.facade,
        authorize: (pin) => fp.allowsHome(pin),
        handle: linkHandler({
          server: self,
          node: slot,
          incarnation: node.incarnation,
          pairings: () => Promise.resolve(fp),
          journal,
          limits,
          restoreReplay: replay,
        }),
      });
    };
    if (late === 'reconnect') link = await listen(0);
    const pending = await hp.create({
      node: target.config.facade.nodeid,
      url: link?.url ?? 'https://127.0.0.1',
      facadePin: tls.facadePin,
      expires: Date.now() + 60_000,
      required: [...LINK_CAPABILITIES, RESTORE_SEAL_CAPABILITY],
    });
    await bindReplacementArchive(
      source.archive,
      {
        ...target,
        config: {
          ...target.config,
          server: { ...target.config.server, role: 'home' },
          store: homeConfig,
        },
      },
      home,
      hp,
      source.retired,
      pending.id,
    );
    await fp.accept(pending);
    const grant = link ? undefined : await hp.grant(
      pending.id,
      await fp.challenge(pending.id, pending.secret, tls.homePin),
    );
    const send = async function sendLocalCustody(
      txn: string,
      body = 'in-flight at seal',
    ) {
      return await fetch(
        `${base}/_matrix/client/v3/rooms/${
          encodeURIComponent(room)
        }/send/m.room.message/${txn}`,
        {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ msgtype: 'm.text', body }),
        },
      );
    };
    if (link) {
      const accepted = await send(
        'acknowledged',
        'acknowledged before seal',
      );
      assertEquals(accepted.status, 200, await accepted.text());
      await watchdog(
        peers.received.promise,
        'first local send enters the peer',
      );
    }
    const response = await send('custody');
    assertEquals(response.status, 200, await response.clone().text());
    const { event_id } = await response.json();
    await watchdog(
      peers.custody.entered.promise,
      'the peer holds the local send response',
    );
    const destination = peers.clear.name;
    const frozen = await frozenBatch(runtime.server, destination, true);
    assert(frozen);
    assertEquals(
      peers.unrelated.requests.filter(({ method }) => method === 'PUT'),
      [],
    );
    const peerStatus = 'SELECT * FROM peer_status WHERE destination=?';
    const before = await runtime.server.query(peerStatus, [destination]);
    if (grant) {
      const completion = await fp.complete(pending.id, grant, tls.homePin);
      await hp.confirm(pending.id, completion);
    } else await enrollLink(hp, pending.id, tls.home, pending.secret);
    const sealed = await restoredReplayEntries(runtime.server);
    const [custody] = sealed.filter((entry) =>
      entry.provenance === 'local' && entry.family === 'egress' &&
      entry.custody.txnId === frozen.txnId
    );
    assert(custody?.provenance === 'local' && custody.family === 'egress');
    assertEquals(custody.custody.verdict, null);
    assertEquals(custody.custody.body, frozen.body);
    peers.custody.release.resolve();
    if (link) {
      const definitive = sealed.find((entry) =>
        entry.provenance === 'local' && entry.family === 'egress' &&
        entry.custody.verdict?.status === 200
      );
      assert(
        definitive,
        'the first local response was recorded before the seal',
      );
      const client = await openJournalClient(hp, pending.id, tls.home, readers);
      const port = Number(new URL(link.url).port);
      await link.close();
      link = undefined;
      await assertRejects(() => client.hello());
      const offline = await send('after-disconnect');
      assertEquals(offline.status, 503, await offline.clone().text());
      assertEquals((await offline.json()).errcode, 'M_UNAVAILABLE');
      assertEquals(await restoredReplayEntries(runtime.server), sealed);
      link = await listen(port);
      await assertReconnectedCustody({
        client,
        custody,
        definitive: definitive.id,
        home,
        tenant,
        hp,
        fp,
        node,
        store: runtime.store,
        db: runtime.server,
        journal,
        replay,
        limits,
        readers,
        peers,
      });
      return;
    }
    lifetime.abort();
    await facade.close();
    const recovered = await openStore(target.config.store, { schemas });
    try {
      const db = await recovered.server();
      assertEquals(await restoredReplayEntries(db), sealed);
      assertEquals(
        await frozenBatch(db, destination, true),
        frozen,
        'only retained application can complete the sealed batch',
      );
      assertEquals(await db.query(peerStatus, [destination]), before);
      assertEquals(
        await db.query('SELECT state FROM outbox WHERE event=?', [event_id]),
        [{ state: 'pending' }],
      );
    } finally {
      await recovered.close();
    }
  } finally {
    peers.custody.release.resolve();
    await link?.close();
    await replayWorker?.close();
    await home.close();
  }
}

async function assertLocalArchiveHistory(
  t: Deno.TestContext,
  target: LoadedConfig,
  roomId: string,
  token: string,
  outsiderToken: string,
  local?: { bobToken: string; signing: Parameters<typeof assertLocalSend>[6] },
  held?: {
    userId: string;
    oldHomePin: string;
    keys: Awaited<ReturnType<typeof archiveKeyFixture>>;
    keyPeers: [
      Awaited<ReturnType<typeof startFakeServer>>,
      Awaited<ReturnType<typeof startFakeServer>>,
    ];
  },
  peerReads = false,
  peers?: Awaited<ReturnType<typeof restorePeerFixture>>,
  peerTyping = false,
  sealRace?: SealRaceSource,
  lateCustody?: CustodyScenario,
) {
  const tls = await facadeTls();
  const prior = loadedConfig();
  const lifetime = new ServerLifetime();
  const serve = Deno.serve;
  const race = sealRace && !lateCustody && sealRaceRequest();
  let port: number | undefined;
  let federationPort: number | undefined;
  let facade: Awaited<ReturnType<typeof startFacade>> | undefined;
  try {
    setConfigForTests({
      ...target.config,
      server: { ...target.config.server, port: 0 },
      admin: { ...target.config.admin, socket: join(tls.dir, 'a.sock') },
      federation: peerReads || peers || held
        ? {
          ...target.config.federation,
          enabled: true,
          port: 0,
          cert: join(tls.dir, 'facade.crt'),
          key: join(tls.dir, 'facade.key'),
          cacerts: ['tests/fixtures/tls/ca.crt'],
        }
        : target.config.federation,
      facade: {
        ...target.config.facade,
        phase: 'f2',
        url: 'https://127.0.0.1:0',
        linkport: 0,
        linkcert: join(tls.dir, 'facade.crt'),
        linkkey: join(tls.dir, 'facade.key'),
        linkcacerts: [join(tls.dir, 'ca.crt')],
      },
    });
    Deno.serve = new Proxy(serve, {
      apply(serve, self, args) {
        if (race && typeof args[1] === 'function') {
          const handler = args[1] as Deno.ServeHandler<Deno.NetAddr>;
          args[1] = function admitRacingRequest(
            request: Request,
            info: Deno.ServeHandlerInfo<Deno.NetAddr>,
          ) {
            return handler(race.wrap(request), info);
          };
        }
        const server = Reflect.apply(serve, self, args) as Deno.HttpServer;
        if (server.addr.transport === 'tcp') {
          if (args[0]?.cert) federationPort = server.addr.port;
          else port = server.addr.port;
        }
        return server;
      },
    });
    facade = await startFacade(lifetime, (error) => {
      throw error;
    });
    assert(port, 'the restored facade serves Matrix clients before enrollment');
    const url = `http://127.0.0.1:${port}/_matrix/client/v3/rooms/${
      encodeURIComponent(roomId)
    }/state/m.room.name`;
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
    });
    assertEquals(response.status, 200, await response.clone().text());
    assertEquals(await response.json(), { name: 'Original room on home' });
    const outsider = await fetch(url, {
      headers: { authorization: `Bearer ${outsiderToken}` },
    });
    assertEquals(outsider.status, 403, await outsider.clone().text());
    assertEquals((await outsider.json()).errcode, 'M_FORBIDDEN');
    const anonymous = await fetch(url);
    assertEquals(anonymous.status, 401, await anonymous.clone().text());
    assertEquals((await anonymous.json()).errcode, 'M_MISSING_TOKEN');
    if (peerReads) {
      assert(federationPort, 'the restored facade listens for a TLS peer');
      using client = Deno.createHttpClient({ caCerts: tls.facade.ca });
      await assertLocalPeerReads(
        `https://127.0.0.1:${federationPort}`,
        client,
        target.config.server.name,
        roomId,
        facade.runtime,
      );
    }
    if (held !== undefined) {
      await assertArchivedKeysHttp(
        `http://127.0.0.1:${port}`,
        target,
        facade.runtime.server,
        token,
        outsiderToken,
        held.keys,
        ...held.keyPeers,
      );
      await assertWaitsForHome(
        `http://127.0.0.1:${port}`,
        roomId,
        held.userId,
        token,
        facade.runtime,
        held.oldHomePin,
      );
    }
    if (sealRace && peers && lateCustody) {
      await assertLateLocalCustody(
        `http://127.0.0.1:${port}`,
        roomId,
        token,
        target,
        sealRace,
        facade,
        lifetime,
        tls,
        peers,
        lateCustody,
      );
    } else if (sealRace && race) {
      await assertMatrixSealRace(
        `http://127.0.0.1:${port}`,
        roomId,
        token,
        target,
        sealRace,
        race,
        facade.runtime,
        tls,
      );
    } else if (peers !== undefined) {
      const event = await assertLocalPeerSend(
        `http://127.0.0.1:${port}`,
        roomId,
        token,
        local!,
        facade.runtime,
        peers,
      );
      if (peerTyping) {
        await assertFreshLocalTyping(
          `http://127.0.0.1:${port}`,
          roomId,
          '@alice:' + target.config.server.name,
          token,
          facade.runtime,
          peers,
        );
        await assertFreshLocalPresence(
          `http://127.0.0.1:${port}`,
          '@alice:' + target.config.server.name,
          token,
          facade.runtime,
          peers,
        );
        await assertFreshLocalReceipts(
          `http://127.0.0.1:${port}`,
          roomId,
          '@alice:' + target.config.server.name,
          token,
          local!.signing.parents[0],
          event,
          facade.runtime,
          peers,
        );
      }
    } else if (local !== undefined) {
      await assertLocalSend(
        `http://127.0.0.1:${port}/_matrix/client/v3`,
        roomId,
        token,
        local.bobToken,
        outsiderToken,
        facade.runtime.server,
        local.signing,
        t,
      );
    }
  } finally {
    Deno.serve = serve;
    try {
      lifetime.abort();
      await facade?.close();
      if (peerTyping) assertEquals(typingIn(roomId).userIds, []);
      if (peers) {
        const silent = lateCustody === 'reconnect'
          ? [peers.held]
          : [peers.held, peers.unrelated];
        for (const peer of silent) {
          assertEquals(peer.requests.filter((req) => req.method === 'PUT'), []);
        }
      }
    } finally {
      setConfigForTests(prior.config);
      await tls.close();
    }
  }
}

async function inheritedLocalKeys(
  home: Store,
  tenant: Awaited<ReturnType<typeof openTenant>>,
) {
  const signer = tenant.signer();
  const pub = await importPublicKeyFromRaw(matrixBase64(tenant.publicB64, 32));
  const remote = keyStore(await home.server(), { signer });
  return productionKeyResolver({
    getVerifyKey(server, keyId, floor, purpose, options) {
      return server === signer.serverName && keyId === signer.keyId
        ? Promise.resolve(pub)
        : remote.getVerifyKey(server, keyId, floor, purpose, options);
    },
  });
}

async function buildInheritedLocalFixture(
  home: Store,
  edge: Store,
  roomId: string,
  sender: string,
  homeTenant: Awaited<ReturnType<typeof openTenant>>,
  facadeTenant: Awaited<ReturnType<typeof enrolledTenant>>,
) {
  const room = await openRoom(edge, roomId);
  const prefix = await exportReplicaRoom(room, homeTenant.serverName, 0, false);
  await importReplicaRoom(home, prefix, {
    self: homeTenant.serverName,
    keys: await inheritedLocalKeys(home, homeTenant),
  });
  await project(home, roomId);
  const membership = await membershipOf(await home.server(), roomId, sender);
  assert(membership?.membership === 'join');
  return await room.tx(async function buildInheritedEvent(tx) {
    const stay = await tx.segments.openStay();
    assert(stay);
    const createId = await roomCreateId(tx, stay.id);
    assert(createId);
    const pdu = await buildInTx(tx, roomId, {
      type: 'm.room.message',
      sender,
      content: { msgtype: 'm.text', body: 'still pending across replacement' },
    }, facadeTenant.signer());
    return {
      pdu,
      stay: stay.id,
      createId,
      membershipEvent: membership.eventId,
      owner: `store/rooms/${await keyFor(roomId)}/data.db`,
    };
  });
}

async function exerciseArchiveIntake(
  t: Deno.TestContext,
  localRead = false,
  localWrite = false,
  held = false,
  peerReads = false,
  peerSend = false,
  peerTyping = false,
  sealedArchive = false,
  liveSealRace: boolean | CustodyScenario = false,
) {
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
  async function freezeFixtureCustody(
    store: Store,
    pairing: string,
    destination: string,
  ) {
    await (await store.server()).tx((conn) =>
      conn.execute(
        'INSERT INTO facade_egress(destination,txn_id,body,mode,pairing,fence) VALUES(?,?,?,?,?,?)',
        [
          destination,
          'frozen',
          encodeEnvelope(serverName, 1, [], []),
          'facade',
          pairing,
          'fixture-fence',
        ],
      )
    );
  }
  let ownRoom: string;
  let historyRoom: string;
  let archivedTokens: { member: string; outsider: string } | undefined;
  let local: Parameters<typeof assertLocalArchiveHistory>[5];
  let heldKeys: Parameters<typeof assertLocalArchiveHistory>[6];
  const keyPeers: Awaited<ReturnType<typeof startFakeServer>>[] = [];
  let oldPairing: string;
  let departedRoom = '';
  let peers: Awaited<ReturnType<typeof restorePeerFixture>> | undefined;
  let laterRoom: {
    id: string;
    input: Awaited<ReturnType<typeof readArchivedRoomInput>>;
  } | undefined;
  let localInput:
    | Awaited<ReturnType<typeof buildInheritedLocalFixture>>
    | undefined;
  try {
    const home = await openStore({
      ...settings.config.store,
      dir: join(root, 'home'),
    }, { schemas });
    try {
      const edge = await openStore(settings.config.store, { schemas });
      try {
        const homeTenant = await openTenant(home, serverName, {
          create: true,
        });
        await homeTenant.tx((tx) => tx.users.insert('alice', 'Alice'));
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
        await freezeFixtureCustody(edge, oldPairing, 'ancestor.test');
        const facadeTenant = await enrolledTenant(
          edge,
          fp,
          serverName,
          nodeId,
        );
        const creator = '@alice:' + serverName;
        ownRoom = (await createRoom(
          edge,
          { creator, preset: 'private_chat' },
          facadeTenant.signer(),
        )).roomId;
        historyRoom = (await createRoom(
          edge,
          { creator, preset: 'private_chat', name: 'Original room on home' },
          homeTenant.signer(),
        )).roomId;
        if (localRead) {
          await facadeTenant.tx(async (tx) => {
            await tx.users.insert('alice', 'Alice');
            await tx.users.insert('carol', 'Carol');
          });
          archivedTokens = {
            member: await issueToken(facadeTenant, 'alice', 'LOCAL'),
            outsider: await issueToken(facadeTenant, 'carol', 'LOCAL'),
          };
          if (held) {
            const fakePeer = () =>
              startFakeServer({
                ourKeyDoc: () =>
                  Promise.resolve({ server_name: serverName, verify_keys: {} }),
              });
            const cached = await fakePeer();
            keyPeers.push(cached);
            const uncached = await fakePeer();
            keyPeers.push(uncached);
            heldKeys = {
              userId: creator,
              oldHomePin: homePin,
              keys: await archiveKeyFixture(edge, facadeTenant, cached),
              keyPeers: [cached, uncached],
            };
          }
          if (localWrite) {
            await facadeTenant.tx(async function archiveBobStartupState(tx) {
              await tx.users.insert('bob', 'Bob');
              await tx.profiles.set(
                'bob',
                'org.communico.restore',
                'archived profile',
              );
              await tx.accountData.put(
                'bob',
                '',
                'org.communico.restore',
                '{"cut":"archive"}',
                await tx.counters.nextStream(),
              );
              await tx.accountData.put(
                'bob',
                historyRoom,
                'org.communico.restore',
                '{"cut":"archived room"}',
                await tx.counters.nextStream(),
              );
            });
            const bobToken = await issueToken(facadeTenant, 'bob', 'LOCAL');
            const room = await openRoom(edge, historyRoom);
            const bob = '@bob:' + serverName;
            await invite(room, creator, bob, homeTenant.signer());
            await joinRoom(room, bob, homeTenant.signer());
            if (peerSend) {
              peers = await restorePeerFixture(serverName);
              await freezeFixtureCustody(edge, oldPairing, peers.held.name);
              for (const peer of [peers.clear, peers.held]) {
                const user = '@remote:' + peer.name;
                await invite(room, creator, user, homeTenant.signer());
                await joinRoom(room, user, {
                  serverName: peer.name,
                  keyId: peer.keyId,
                  async sign(bytes) {
                    return b64encodeStd(
                      new Uint8Array(
                        await crypto.subtle.sign(
                          'Ed25519',
                          peer.kp.privateKey,
                          new TextEncoder().encode(bytes),
                        ),
                      ),
                    );
                  },
                });
              }
            }
            const keys = new FacadeKeys(
              await edge.server(),
              node.signer(),
              node.publicKey,
              fp,
            );
            const roster = await exportKeyRoster(
              home,
              homeTenant,
              nodeId,
              oldPairing,
              (_pairing, doc) => keys.cosign(doc),
            );
            const journal = new Journal(await edge.server(), LINK_CAPABILITIES);
            await journal.receive('home', [roster]);
            assert(await keys.apply(journal, roster));
            assertEquals((await keys.document()).verify_keys[node.keyId], {
              key: node.publicKey,
            });
            await peers?.clear.trustOurKey(node.keyId, node.publicKey);
            const signing = await room.tx(async function archiveHeads(tx) {
              const stay = (await tx.segments.openStay())!.id;
              return {
                keyId: node.keyId,
                publicKey: node.publicKey,
                parents: await tx.extremities.parents(stay),
                version: await roomVersionOf(tx, stay),
              };
            });
            local = { bobToken, signing };
          }
          await project(edge, historyRoom);
          const server = await edge.server();
          if (local !== undefined && !peers && !liveSealRace) {
            local.signing.archivePosition = {
              domain: (await publicationIdentity(server, nodeId)).domain,
              events: await eventStreamMax(server),
            };
          }
          if (peers) {
            const destinations = [peers.clear.name, peers.held.name];
            // Seed delivered setup work. Only the held peer's distinct
            // frozen transaction has no verdict in the archive.
            await server.tx(async function settleFixtureSetup(conn) {
              await conn.execute(
                "UPDATE outbox SET state='sent' WHERE room=?",
                [historyRoom],
              );
              await conn.execute(
                "UPDATE edu_outbox SET state='sent' WHERE destination IN (?,?)",
                destinations,
              );
            });
            assertEquals(
              (await membershipOf(
                server,
                historyRoom,
                '@remote:' + peers.clear.name,
              ))?.membership,
              'join',
            );
            assertEquals(
              await server.query(
                "SELECT source,state FROM edu_outbox WHERE destination=? AND state!='sent'",
                [peers.clear.name],
              ),
              [],
            );
          }
          assertEquals(
            (await membershipOf(server, historyRoom, creator))?.membership,
            'join',
            'the archive must contain projected membership for the reader',
          );
          assertEquals(
            await membershipOf(server, historyRoom, '@carol:' + serverName),
            null,
          );
        }
        if (sealedArchive) {
          localInput = await buildInheritedLocalFixture(
            home,
            edge,
            historyRoom,
            creator,
            homeTenant,
            facadeTenant,
          );
        }
        if (liveSealRace) {
          const signer = homeTenant.signer();
          const { roomId } = await createRoom(
            edge,
            { creator, preset: 'private_chat' },
            signer,
          );
          departedRoom = roomId;
          await leave(await openRoom(edge, roomId), creator, signer);
          await project(edge, roomId);
          assertEquals(
            (await membershipOf(await edge.server(), roomId, creator))
              ?.membership,
            'leave',
          );
        }
        await createBackup(edge, bundle, settings);
        if (sealedArchive) {
          const { roomId } = await createRoom(
            edge,
            { creator, preset: 'private_chat' },
            facadeTenant.signer(),
          );
          const db = await edge.room(roomId);
          const rows = await db.query(
            "SELECT event FROM changes WHERE kind='event' ORDER BY pos LIMIT 2",
          );
          laterRoom = {
            id: roomId,
            input: await readArchivedRoomInput(
              db,
              rows.map((row) => String(row.event)),
            ),
          };
        }
        if (peers) {
          setConfigForTests({
            federation: { cacerts: ['tests/fixtures/tls/ca.crt'] },
          });
          resetCaCertsForTests();
          try {
            await dispatchBatch(await edge.server(), facadeTenant.signer(), {
              destination: peers.clear.name,
              txnId: crypto.randomUUID(),
              body: encodeEnvelope(serverName, 1, [], []),
            });
            assertEquals(peers.seen.size, 1);
          } finally {
            setConfigForTests(base.config);
            resetCaCertsForTests();
          }
        }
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
    if (localRead) {
      await assertLocalArchiveHistory(
        t,
        target,
        historyRoom,
        archivedTokens!.member,
        archivedTokens!.outsider,
        local,
        heldKeys,
        peerReads,
        peers,
        peerTyping,
        liveSealRace
          ? {
            archive: bundle,
            home: join(root, 'home'),
            retired: oldPairing,
            departedRoom,
          }
          : undefined,
        typeof liveSealRace === 'string' ? liveSealRace : undefined,
      );
      if (heldKeys) {
        await assertLocalArchiveHistory(
          t,
          {
            ...target,
            config: {
              ...target.config,
              facade: {
                ...target.config.facade,
                allowlocalrestorekeysquery: false,
              },
            },
          },
          historyRoom,
          archivedTokens!.member,
          archivedTokens!.outsider,
          undefined,
          heldKeys,
        );
      }
      return;
    }
    const restored = await openStore(target.config.store, { schemas });
    const secondBundle = join(root, 'second-backup');
    const mismatchedBundle = join(root, 'mismatched-backup');
    let originalRoomBytes: Uint8Array;
    let entriesBefore: Awaited<ReturnType<typeof restoredReplayEntries>>;
    let intermediatePairing: string;
    try {
      assertEquals(
        await (await restored.server()).query(
          'SELECT id FROM facade_pairings',
        ),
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
      const entries = (await restoredReplayEntries(await restored.server()))
        .filter((entry) => entry.family === 'room');
      assertEquals(
        new Set(entries.map((entry) => entry.resource)),
        new Set([ownRoom]),
      );
      assertEquals(nextReplayBatch(entries, 'room'), [entries.slice(0, 2)]);
      const archiveDB = await restored.server();
      const inventory = await retainedArchiveFiles(archiveDB);
      const [firstEntry] = entries;
      assertEquals(
        inventory.map((file) => file.path).sort(),
        [
          'manifest.json',
          ...(await readManifest(bundle)).databases.map((file) => file.path),
        ].sort(),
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
      const [egress] = (await restoredReplayEntries(server)).filter((entry) =>
        entry.family === 'egress'
      );
      const result = {
        disposition: 'known',
        receipt: { id: egress.id },
      } as const;
      await server.tx((conn) => recordRestoreResult(conn, egress, result));
      await server.tx((conn) => recordRestoreResult(conn, egress, result));
      await assertRejects(
        () =>
          server.tx((conn) =>
            recordRestoreResult(conn, egress, {
              ...result,
              disposition: 'applied',
            })
          ),
        Error,
        'restore result conflicts with the durable receipt',
      );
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
        if (sealedArchive) await hp.revokeForRestore(oldPairing);
        else await hp.revoke(oldPairing);
        const node = await initializeNode(server, serverName, nodeId);
        const fp = new Pairings(
          server,
          node.signer(),
          node.publicKey,
          edgePin,
          node,
        );
        if (sealedArchive) {
          const identity = await restoreLogIdentity(server);
          assert(identity && localInput);
          const { pdu, stay, createId, membershipEvent, owner } = localInput;
          await server.tx(async function appendOriginalLocalWork(conn) {
            await appendLocalRoomEvent(
              conn,
              identity,
              owner,
              historyRoom,
              pdu.event_id!,
              { pdu, stay, createId },
              function admitFixture() {},
            );
            await appendLocalReceipt(conn, identity, nodeId, {
              roomId: historyRoom,
              userId: pdu.sender,
              receiptType: 'm.read',
              threadId: null,
              eventIds: [pdu.event_id!],
              ts: pdu.origin_server_ts,
              admission: { membershipEvent },
            }, []);
            const uncertain = {
              destination: 'inherited-local.test',
              txnId: `restore-${identity.id}-uncertain`,
              body: canonicalJson({
                origin: serverName,
                origin_server_ts: pdu.origin_server_ts,
                pdus: [pdu],
                edus: [],
              }),
            };
            const definitive = {
              ...uncertain,
              destination: 'inherited-delivered.test',
            };
            await reserveLocalCustody(conn, identity, uncertain);
            await reserveLocalCustody(conn, identity, definitive);
            await finishLocalCustody(conn, identity, definitive, {
              status: 200,
              pdus: {},
            });
          });
          const pending = await hp.create({
            node: nodeId,
            url: 'https://edge.test',
            facadePin: edgePin,
            expires: Date.now() + 60_000,
            required: [...LINK_CAPABILITIES, RESTORE_SEAL_CAPABILITY],
          });
          await bindReplacementArchive(
            bundle,
            {
              ...settings,
              config: {
                ...settings.config,
                server: { ...settings.config.server, role: 'home' },
                store: { ...settings.config.store, dir: home.directory },
              },
            },
            home,
            hp,
            oldPairing,
            pending.id,
          );
          await fp.accept(pending);
          const grant = await hp.grant(
            pending.id,
            await fp.challenge(pending.id, pending.secret, homePin),
          );
          const receipt = await fp.complete(pending.id, grant, homePin);
          assertEquals(receipt.body.seal?.manifest.length, 4);
          await hp.confirm(pending.id, receipt);
          intermediatePairing = pending.id;
        } else {
          intermediatePairing = await enrollArchiveFixture(hp, fp, nodeId);
        }
        entriesBefore = await restoredReplayEntries(server);
        await enrolledTenant(restored, fp, serverName, nodeId);
        await freezeFixtureCustody(
          restored,
          intermediatePairing,
          'immediate.test',
        );
        if (sealedArchive) {
          const held = await server.tx(
            function readRepeatLocalLanes(conn) {
              return archivedHeldDestinations(conn, intermediatePairing);
            },
            { readOnly: true },
          );
          assert(held.has('immediate.test'));
          assert(held.has('inherited-local.test'), 'unsettled local custody');
          assert(!held.has('inherited-delivered.test'), 'stored peer verdict');
          assert(!held.has('unrelated.test'));
        }
        await createBackup(restored, secondBundle, target);
        if (sealedArchive) {
          const binding = await fp.captureReplicaBinding();
          let serverCopies = 0;
          const publishedAfterCopies: number[] = [];
          const publisher = startRestoreReplay(server, {
            store: target.config.store,
            directory: restored.directory,
            async requireScope() {},
            changed() {
              publishedAfterCopies.push(serverCopies);
            },
            blocked(entry, error) {
              if (entry.family === 'egress') throw error;
            },
          });
          const journal = new Journal(server, RETAINED_REPLAY_READERS);
          const local = entriesBefore.filter((entry) =>
            entry.provenance === 'local' && entry.family === 'egress'
          );
          const assertPublication = async function assertPublishedCustody(
            enabled: boolean,
          ) {
            for (const entry of local) {
              const published = await journal.outgoing('home', {
                source: binding.node,
                incarnation: binding.nodeIncarnation,
                stream: 'retained-egress:' + entry.resource,
              }, RESTORE_OPERATION_PREFIX + entry.id);
              if (!enabled) {
                assertEquals(published, null);
                continue;
              }
              assert(published, 'sealed local custody must be published');
              assertEquals(published.record.type, 'egress');
              assertEquals(published.record.version, 2);
              assertEquals(published.record.payload, {
                restore: { id: entry.id, digest: entry.digest },
                source: {
                  archive: entry.locator.archive,
                  retired: oldPairing,
                  oldBinding: receiptArchiveBinding,
                  log: entry.custody.logId,
                },
                custody: entry.custody,
              });
            }
          };
          const receiptArchiveBinding = (await restoreLogIdentity(server))!
            .oldBinding;
          assertEquals(local.length, 2);
          await publisher.hello(binding, false);
          await assertPublication(false);
          const open = Deno.open;
          Deno.open = function countServerCopies(path, options) {
            if (
              String(path).includes('/.replay-') &&
              String(path).endsWith('/store/server/data.db')
            ) serverCopies++;
            return open(path, options);
          };
          try {
            await publisher.hello(binding, true);
          } finally {
            Deno.open = open;
            await publisher.close();
          }
          await assertPublication(true);
          assertEquals(
            publishedAfterCopies.slice(0, 2),
            [1, 1],
            'the first two custody lanes must share one archive server copy',
          );
        }
        assertEquals(
          (await readManifest(secondBundle)).archive,
          inventory.map((file) => 'archive/' + file.sha256).sort(),
        );
        const wrong = 'f'.repeat(64);
        await server.tx(async function changeInheritedDigest(conn) {
          await conn.execute(
            'UPDATE facade_restore_archive_files SET archive=?',
            [wrong],
          );
          await conn.execute(
            "UPDATE facade_restore_entries SET locator_json=json_set(locator_json,'$.archive',?)",
            [wrong],
          );
        });
        await createBackup(restored, mismatchedBundle, target);
      } finally {
        await home.close();
      }
    } finally {
      await restored.close();
    }
    assertEquals(await describePayload(bundle, 'manifest.json'), before);
    await Deno.rename(
      bundle,
      join(root, 'archive-no-longer-at-original-path'),
    );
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
    let inheritedReplay: ReturnType<typeof startRestoreReplay> | undefined;
    try {
      const server = await repeated.server();
      const repeatedEntries = await restoredReplayEntries(server);
      assertEquals(
        repeatedEntries.slice(0, entriesBefore.length),
        entriesBefore,
      );
      assertEquals(
        repeatedEntries.slice(entriesBefore.length).map((entry) =>
          entry.resource
        ),
        ['immediate.test'],
      );
      const roomEntries = entriesBefore.filter((entry) =>
        entry.family === 'room' && entry.resource === ownRoom
      );
      const [first] = roomEntries;
      const bytes = await loadArchiveFile(
        server,
        restoreArchiveRoot(repeated.directory),
        first,
        first.locator.owner,
        (file) => file.readFile(),
      );
      assertEquals(new Uint8Array(bytes), originalRoomBytes);
      const homeSettings: LoadedConfig = {
        ...settings,
        config: {
          ...settings.config,
          server: { ...settings.config.server, role: 'home' },
          store: { ...settings.config.store, dir: join(root, 'home') },
        },
      };
      const home = await openStore(homeSettings.config.store, { schemas });
      try {
        const ht = await openTenant(home, serverName);
        const hp = new Pairings(
          await home.server(),
          ht.signer(),
          ht.publicB64,
          homePin,
        );
        if (sealedArchive) await hp.revokeForRestore(intermediatePairing);
        else await hp.revoke(intermediatePairing);
        const node = await initializeNode(server, serverName, nodeId);
        const fp = new Pairings(
          server,
          node.signer(),
          node.publicKey,
          edgePin,
          node,
        );
        const pending = sealedArchive
          ? await hp.create({
            node: nodeId,
            url: 'https://edge.test',
            facadePin: edgePin,
            expires: Date.now() + 60_000,
            required: [...LINK_CAPABILITIES, RESTORE_SEAL_CAPABILITY],
          })
          : undefined;
        const replacement = pending?.id ??
          await enrollArchiveFixture(hp, fp, nodeId);
        const homeDB = await home.server();
        await t.step(
          'bind refuses a different inherited digest before installing custody',
          async function inheritedDigestMismatch() {
            await assertRejects(
              () =>
                bindReplacementArchive(
                  mismatchedBundle,
                  homeSettings,
                  home,
                  hp,
                  intermediatePairing,
                  replacement,
                ),
              Error,
              'inherited archive manifest digest differs',
            );
            assertEquals(await custodyCut(homeDB, replacement), null);
          },
        );
        await bindReplacementArchive(
          secondBundle,
          homeSettings,
          home,
          hp,
          intermediatePairing,
          replacement,
        );
        if (pending) {
          await fp.accept(pending);
          const grant = await hp.grant(
            pending.id,
            await fp.challenge(pending.id, pending.secret, homePin),
          );
          const receipt = await fp.complete(pending.id, grant, homePin);
          assertEquals(receipt.body.seal?.manifest, []);
          await hp.confirm(pending.id, receipt);
        }
        await enrolledTenant(repeated, fp, serverName, nodeId);
        const cut = await custodyCut(homeDB, replacement);
        assertEquals(cut?.retired, intermediatePairing);
        assertEquals(
          cut?.destinations,
          sealedArchive
            ? [
              'immediate.test',
              'inherited-delivered.test',
              'inherited-local.test',
            ]
            : ['immediate.test'],
        );
        const inheritedCustody = entriesBefore.flatMap(function localMember(e) {
          return e.family === 'egress' && e.provenance === 'local'
            ? [{
              family: e.family,
              id: e.id,
              digest: e.digest,
              destination: e.custody.destination,
              unsettled: e.custody.verdict === null,
            }]
            : [];
        });
        assertEquals(cut?.local, inheritedCustody);
        assertEquals(cut?.archive.map((fact) => fact.destination), [
          'immediate.test',
        ]);
        await t.step(
          'inherited pending work replays at home',
          async function inheritedGenesisReplay() {
            const errors: string[] = [];
            const replay = inheritedReplay = startRestoreReplay(server, {
              store: next.config.store,
              directory: repeated.directory,
              requireScope: () => Promise.resolve(),
              changed() {},
              blocked(_entry, error) {
                errors.push(String(error));
              },
            });
            await replay.hello(await fp.captureReplicaBinding(), true);
            assertEquals(errors, []);
            const readers = [...LINK_SUPPORTED, ...RETAINED_REPLAY_READERS];
            const stream = {
              source: nodeId,
              incarnation: node.incarnation,
              stream: 'room:' + ownRoom,
            };
            const out = new Journal(server, readers);
            const incoming = new Journal(homeDB, readers);
            if (sealedArchive) {
              const known = 'inherited-delivered.test';
              const custody = { ...stream, stream: 'retained-egress:' + known };
              const limits = { maxBytes: 100_000, maxItems: 10 };
              const homeOwner = new HomeEgress(
                homeDB,
                hp,
                incoming,
                [nodeId],
                'facade',
                function rejectWireAttempt() {
                  throw new Error('known inherited receipt does not send');
                },
                function noWake() {},
              );
              await exportOwnerControl(home, ht, hp, replacement);
              await homeOwner.exportCustodyCut(nodeId, replacement);
              const { records } = await out.page(
                'home',
                'out',
                custody,
                0,
                limits,
              );
              assertEquals(records.length, 1);
              await incoming.receive(nodeId, records);
              assert(
                await homeOwner.applyLocalCustody(
                  incoming,
                  custody,
                  nodeId,
                  replacement,
                ),
              );
              assertEquals(
                (await incoming.result(nodeId, 'in', custody, records[0]))
                  ?.result,
                {
                  disposition: 'known',
                  receipt: { status: 200, pdus: {} },
                },
              );
              assert(
                !(await custodyCut(homeDB, replacement))?.destinations.includes(
                  known,
                ),
              );
              const proposals = await incoming.page(
                nodeId,
                'out',
                {
                  source: 'home',
                  incarnation: replacement,
                  stream: 'egress:' + known,
                },
                0,
                limits,
              );
              assertEquals(proposals.records, []);
            }
            const { records } = await out.page('home', 'out', stream, 0, {
              maxBytes: 100_000,
              maxItems: 10,
            });
            assertEquals(records.map((record) => record.operationId), [
              RESTORE_OPERATION_PREFIX + first.id,
            ]);
            await exportOwnerControl(home, ht, hp, replacement);
            await exportAccountAuth(
              home,
              ht,
              hp,
              replacement,
              'alice',
              false,
            );
            const receiver = new RoomReplicas(
              home,
              hp,
              serverName,
              sealedArchive
                ? await inheritedLocalKeys(home, ht)
                : productionKeyResolver(
                  homeVerificationKeys(homeDB, ht.signer(), ht.publicB64),
                ),
              sealedArchive ? () => homeSettings.config.store : undefined,
            );
            await incoming.receive(nodeId, records);
            assert(await receiver.apply(incoming, stream, replacement));
            const result = await incoming.result(
              nodeId,
              'in',
              stream,
              records[0],
            );
            assertEquals(
              (result?.result as ReplayResult)?.disposition,
              'applied',
            );
            const room = await openRoom(home, ownRoom);
            assertEquals(
              (await room.tx((tx) => tx.events.getStatus(first.locator.key[0])))
                ?.standing,
              'accepted',
            );
            if (sealedArchive) {
              const [pdu, receipt] = entriesBefore.filter((entry) =>
                entry.provenance === 'local'
              );
              assert(pdu.provenance === 'local' && pdu.family === 'room');
              assert(
                receipt.provenance === 'local' && receipt.family === 'domain',
              );
              const limits = { maxBytes: 100_000, maxItems: 10 };
              const rs = { ...stream, stream: 'room:' + pdu.resource };
              const ds = { ...stream, stream: 'domain:' + pdu.room.pdu.sender };
              const [event] =
                (await out.page('home', 'out', rs, 0, limits)).records;
              assert(event, 'pending local PDU must be published');
              const payload = object(event.payload);
              assertEquals(payload.bytes, [canonicalJson(pdu.room.pdu)]);
              assertEquals(payload.restore, {
                id: pdu.id,
                digest: pdu.digest,
                local: { archive: pdu.locator.archive, log: pdu.room.logId },
              });
              assertEquals(payload.retired, oldPairing);
              assertEquals(payload.oldBinding, report.facadeLog?.oldBinding);
              await incoming.receive(nodeId, [event]);
              assert(await receiver.apply(incoming, rs, replacement));
              const eventResult =
                (await incoming.result(nodeId, 'in', rs, event))
                  ?.result as ReplayResult;
              assertEquals(eventResult?.disposition, 'applied');
              await incoming.receive(nodeId, [event]);
              assertEquals(
                await receiver.apply(incoming, rs, replacement),
                false,
              );
              const eventId = pdu.room.pdu.event_id!;
              const installed = await openRoom(home, pdu.resource);
              assertEquals(
                (await installed.tx(function inheritedStanding(tx) {
                  return tx.events.getStatus(eventId);
                }))?.standing,
                'accepted',
              );
              assertEquals(
                await (await home.room(pdu.resource)).query(
                  "SELECT event FROM changes WHERE kind='event' AND event=?",
                  [eventId],
                ),
                [{ event: eventId }],
              );
              await project(home, pdu.resource);
              await server.tx(function acceptInheritedEvent(conn) {
                return recordRestoreResult(conn, pdu, eventResult);
              });
              await replay.hello(await fp.captureReplicaBinding(), true);
              assertEquals(errors, []);
              const [record] =
                (await out.page('home', 'out', ds, 0, limits)).records;
              assert(record, 'pending local receipt must be published');
              assertEquals(record.payload, {
                kind: 'retained-domain',
                restore: {
                  id: receipt.id,
                  digest: receipt.digest,
                  local: pdu.room.logId,
                },
                claim: {
                  archive: receipt.locator.archive,
                  retired: oldPairing,
                  oldBinding: report.facadeLog?.oldBinding,
                },
                operation: receipt.receipt,
              });
              const domains = new DomainOperations(home, ht, hp);
              const noArchiveReceipt = function noArchiveReceipt(): never {
                throw new Error(
                  'inherited local receipt must use its manifest',
                );
              };
              await incoming.receive(nodeId, [record]);
              assert(
                await domains.apply(
                  incoming,
                  record,
                  replacement,
                  noArchiveReceipt,
                ),
              );
              const applied = await incoming.result(nodeId, 'in', ds, record);
              assertEquals(
                (applied?.result as ReplayResult)?.disposition,
                'applied',
              );
              await incoming.receive(nodeId, [record]);
              assertEquals(
                await domains.apply(
                  incoming,
                  record,
                  replacement,
                  noArchiveReceipt,
                ),
                false,
              );
              assertEquals(
                await receiptOperations(homeDB, pdu.room.pdu.sender),
                [receipt.receipt],
              );
              assertEquals(
                (await receiptRows(homeDB, pdu.resource)).map((row) =>
                  row.eventIds
                ),
                [[eventId]],
              );
            }
            if (laterRoom) {
              const sameSource = object(records[0].payload);
              const laterStream = { ...stream, stream: 'room:' + laterRoom.id };
              const members = laterRoom.input.bytes.map((bytes) => ({
                id: laterStream.stream + ':' + JSON.parse(bytes).event_id,
                digest: createHash('sha256').update(bytes).digest('hex'),
              }));
              const record = await server.tx((conn) =>
                appendRecord(conn, 'home', {
                  ...laterStream,
                  ...RETAINED_ROOM_CAPABILITY,
                  operationId: RESTORE_OPERATION_PREFIX + members[0].id,
                  payload: {
                    kind: 'retained-room',
                    roomId: laterRoom!.id,
                    retired: sameSource.retired,
                    oldBinding: sameSource.oldBinding,
                    restore: { ...members[0], members },
                    ...laterRoom!.input,
                  },
                })
              );
              await incoming.receive(nodeId, [record]);
              assert(await receiver.apply(incoming, laterStream, replacement));
              const refusal = await incoming.result(
                nodeId,
                'in',
                laterStream,
                record,
              );
              assertEquals(
                (refusal?.result as ReplayResult)?.disposition,
                'refused',
              );
              assert(!(await home.rooms()).includes(laterRoom.id));
              const unlisted = members[1];
              const localLabel = await server.tx(
                function publishUnlistedFixture(conn) {
                  return appendRecord(conn, 'home', {
                    ...laterStream,
                    ...RETAINED_ROOM_CAPABILITY,
                    operationId: RESTORE_OPERATION_PREFIX + unlisted.id,
                    payload: {
                      ...laterRoom!.input,
                      kind: 'retained-room',
                      roomId: laterRoom!.id,
                      retired: sameSource.retired,
                      oldBinding: sameSource.oldBinding,
                      bytes: [laterRoom!.input.bytes[1]],
                      restore: {
                        ...unlisted,
                        local: {
                          archive: first.locator.archive,
                          log: report.facadeLog!.id,
                        },
                      },
                    },
                  });
                },
              );
              await incoming.receive(nodeId, [localLabel]);
              assert(await receiver.apply(incoming, laterStream, replacement));
              const saved = await new Journal(homeDB, readers).result(
                nodeId,
                'in',
                laterStream,
                localLabel,
              );
              assertEquals(saved?.result, {
                disposition: 'refused',
                receipt: {
                  roomId: laterRoom.id,
                  reason:
                    'retained local room event is absent from the confirmed manifest',
                },
              });
              await incoming.receive(nodeId, [localLabel]);
              assertEquals(
                await receiver.apply(incoming, laterStream, replacement),
                false,
              );
              assertEquals(
                await incoming.result(nodeId, 'in', laterStream, localLabel),
                saved,
              );
              assert(!(await home.rooms()).includes(laterRoom.id));
            }
          },
        );
        await t.step(
          'home can read proof from the inherited archive',
          async function inheritedArchiveProof() {
            assert(report.facadeLog);
            const original = await readBoundArchiveOwner(
              homeSettings.config.store,
              home,
              replacement,
              serverName,
              {
                archive: first.locator.archive,
                retired: oldPairing,
                oldBinding: report.facadeLog.oldBinding,
              },
              {
                kind: 'rooms',
                id: ownRoom,
                path: first.locator.owner.slice(6),
              },
              (db) =>
                readArchivedRoomInput(
                  db,
                  roomEntries.map((entry) => entry.locator.key[0]),
                ),
            );
            assertEquals(
              original?.bytes.map((bytes) =>
                createHash('sha256').update(bytes).digest('hex')
              ),
              roomEntries.map((entry) => entry.digest),
            );
          },
        );
      } finally {
        await home.close();
      }
    } finally {
      await inheritedReplay?.close();
      await repeated.close();
    }
  } finally {
    await Promise.all(keyPeers.map((peer) => peer.close()));
    if (peers) {
      await Promise.all(
        [peers.clear, peers.held, peers.unrelated].map((peer) => peer.close()),
      );
    }
    await unlockFixtureArchiveRoots(root);
    await Deno.remove(root, { recursive: true });
  }
}

async function unlockFixtureArchiveRoots(
  root: string,
  stores = ['target', 'next'],
) {
  for (const store of stores) {
    try {
      await Deno.chmod(restoreArchiveRoot(join(root, store)), 0o700);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
}

Deno.test('restore log: a native genesis is one replay unit', () => {
  const create = {
    id: 'original-create',
    family: 'room' as const,
    resource: 'room-a',
    unit: 'original-create',
    dependencies: [],
    result: null,
  };
  const join = { ...create, id: 'creator-join', dependencies: [create.id] };
  const later = { ...create, id: 'later-state', unit: undefined };
  assertEquals<unknown>(
    nextReplayBatch([create, join, later], 'room'),
    [[create, join]],
    'the native genesis must release together without admitting later state',
  );
});

Deno.test('restore log: media dependencies are cleartext, typed and source-qualified', function cleartextMediaDependencies() {
  const server = 'home.test', node = 'old';
  const id = `n1_${sha256(node)}_${'a'.repeat(24)}`;
  const url = `mxc://${server}/${id}`;
  const expected = [`media:upload:${id}`, `media:reservation:${id}`];
  assertEquals(
    archivedMediaDependencies(
      { type: 'm.room.avatar', content: { url } },
      server,
      node,
    ),
    expected,
  );
  assertEquals(
    archivedMediaDependencies(
      {
        type: 'm.room.message',
        content: {
          msgtype: 'm.image',
          file: { url },
          info: { thumbnail_url: url },
        },
      },
      server,
      node,
    ),
    expected,
  );
  for (
    const event of [
      {
        type: 'm.room.encrypted',
        content: {
          algorithm: 'm.megolm.v1.aes-sha2',
          ciphertext: 'opaque',
          url,
        },
      },
      { type: 'm.room.message', content: { msgtype: 'm.text', body: url } },
      { type: 'm.room.avatar', content: { url: `mxc://peer.test/${id}` } },
      { type: 'm.room.avatar', content: { url: url + '?not-the-original' } },
    ]
  ) assertEquals(archivedMediaDependencies(event, server, node), []);
});

Deno.test('restore log: a rejected media offer leaves room for later offers', async function retainedMediaPageBudget() {
  const mark = 'a'.repeat(64);
  const offers = ['a', 'b', 'c', 'd', 'e'].map(function reservation(id) {
    return {
      kind: 'reservation' as const,
      manifest: {
        origin: 'home.test',
        id,
        owner: id === 'a' ? 'x'.repeat(4096) : 'alice',
        created: 1,
      },
      claim: { archive: mark, retired: 'old', oldBinding: mark },
      restore: { id: `media:reservation:${id}`, digest: mark },
    };
  });
  const batch = offers.map(function entry(offer) {
    return {
      id: offer.restore.id,
      family: 'media' as const,
      resource: offer.manifest.id,
      dependencies: [],
      result: null,
      digest: mark,
      locator: {
        archive: mark,
        owner: 'home.test',
        key: ['reservation', offer.manifest.id],
        files: [],
      },
    };
  });
  const maxBytes = new TextEncoder().encode(canonicalJson(offers.slice(1, 3)))
    .length;
  const read: string[] = [];
  const blocked: string[] = [];
  const page = await retainedMediaPage(
    batch,
    { maxBytes, maxItems: 5 },
    function readOffer(entry) {
      read.push(entry.resource);
      const offer = offers.find((offer) => offer.restore.id === entry.id);
      assert(offer);
      return Promise.resolve(offer);
    },
    function reportBlocked(entry, error) {
      assert(error instanceof Error);
      assertEquals(
        error.message,
        'retained media manifest exceeds link page budget',
      );
      blocked.push(entry.resource);
    },
  );
  assertEquals(
    page,
    offers.slice(1, 3),
    'both valid offers fit after the rejection',
  );
  assertEquals(blocked, ['a']);
  assertEquals(
    read,
    ['a', 'b', 'c', 'd'],
    'an ordinary page break does not skip ahead',
  );
});

Deno.test('restore log: media dependencies wait for exact body publication', function mediaDependencyOrder() {
  const result = (disposition: ReplayResult['disposition']): ReplayResult => ({
    disposition,
    receipt: null,
  });
  const reservation: ReplayEntry = {
    id: 'media:reservation:pending',
    family: 'media',
    resource: 'pending',
    dependencies: [],
    result: result('waiting'),
  };
  const upload: ReplayEntry = {
    ...reservation,
    id: 'media:upload:body',
    resource: 'body',
    result: null,
  };
  const attachment: ReplayEntry = {
    id: 'attachment',
    family: 'room',
    resource: 'room-a',
    dependencies: [upload.id],
    result: null,
  };
  const later: ReplayEntry = { ...attachment, id: 'later', dependencies: [] };
  const independent: ReplayEntry = {
    ...later,
    id: 'other',
    resource: 'room-b',
  };
  const reservedAttachment: ReplayEntry = {
    ...attachment,
    id: 'reserved-attachment',
    resource: 'room-c',
    dependencies: [reservation.id],
  };
  const log = [
    attachment,
    later,
    independent,
    reservedAttachment,
    reservation,
    upload,
  ];
  assertEquals(
    nextReplayBatch(log, 'room'),
    [[independent]],
    'an unresolved upload and an acknowledged reservation hold their dependents',
  );
  for (const final of ['known', 'applied', 'terminal', 'refused'] as const) {
    upload.result = result(final);
    assertEquals(nextReplayBatch(log, 'room'), [[attachment], [independent]]);
  }
  reservation.result = result('applied');
  assertEquals(nextReplayBatch(log, 'room'), [[attachment], [independent], [
    reservedAttachment,
  ]]);
});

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
    nextReplayBatch(log, 'egress').flat().map((e) => e.id),
    [first.id, independent.id],
    'the oldest unresolved transaction must not fence an independent peer',
  );
  first.result = { disposition: 'waiting', receipt: null };
  assertEquals(nextReplayBatch(log, 'egress').flat().map((e) => e.id), [
    first.id,
    independent.id,
  ]);
  assertEquals(nextReplayBatch(log, 'room').flat().map((e) => e.id), [room.id]);
  first.result = { disposition: 'known', receipt: { txn: first.id } };
  assertEquals(nextReplayBatch(log, 'egress').flat().map((e) => e.id), [
    later.id,
    related.id,
    independent.id,
  ]);
});
