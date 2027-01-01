// Independent node composition: no application singleton, home tenant genesis,
// public Matrix listener, or home-only worker is needed for local enrollment.
import { config, serverName } from '#engine/config.ts';
import { subscribeConfigReload } from '#engine/config-reload.ts';
import {
  livePageLimits,
  storageBudgetFor,
  subscribeStoreConfigReload,
} from '#engine/dynamic-interval.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { splitId } from '#engine/ids.ts';
import { drainResources } from '#engine/lifetime.ts';
import { MediaCache } from '#engine/media/cache.ts';
import { mediaIssuedBy } from '#engine/media.ts';
import { HomeAddresses } from './home-addresses.ts';
import { ContactObservations } from '#engine/federation/pending-contacts.ts';
import { inboxFailure, workerFailure } from '#engine/request-diagnostics.ts';
import { productionKeyResolver } from '#engine/federation/keyresolver.ts';
import { openRoom, roomSchema } from '#engine/room/index.ts';
import { serverSchema } from '#engine/server/schema.ts';
import {
  openStore,
  type Store,
  type StoreConfig,
} from '#engine/store/index.ts';
import { Capacity } from '#engine/store/capacity.ts';
import {
  isStoragePressure,
  StoragePressureError,
} from '#engine/store/pressure.ts';
import { type Tenant, tenantSchema } from '#engine/tenant/index.ts';
import { backedMedia } from '#engine/tenant/media.ts';
import { capabilities } from './capabilities.ts';
import { FacadeKeys } from './control.ts';
import {
  certificatePin,
  enrolledTenant,
  initializeNode,
  loadNode,
  type NodeIdentity,
  readProtectedFile,
} from './identity.ts';
import { Journal } from './journal.ts';
import { linkHandler } from './link.ts';
import { facadeTelemetry } from './telemetry.ts';
import {
  assertNoSnapshotRollback,
  readAuthorityGeneration,
  readObservedWireRanges,
} from './restore-fence.ts';
import { restoreLogIdentity } from './restore-log.ts';
import { startRestoreReplay } from './restore-replay.ts';
import { admitHomeBackedOriginal, FacadeMediaExports } from './media-copy.ts';
import { FacadeMediaWants } from './media-wants.ts';
import { ActivityExchange } from './activity.ts';
import { NoticeHub } from './notices.ts';
import { Pairings, pairingStatus } from './pairing.ts';
import { RoomReplicas, startRoomExports } from './replication.ts';
import { replicationProgress } from './progress.ts';
import { PublicReplicas } from './public.ts';
import { DirectoryReplicas } from './directory.ts';
import { ReplicaCutPending, ReplicaReadiness } from './readiness.ts';
import { KeyBootstrapPending } from '#engine/tenant/key-bootstrap.ts';
import {
  isRoamingStream,
  LINK_SUPPORTED,
  LinkError,
  RETAINED_REPLAY_READERS,
  ROAMING_CAPABILITY,
} from './protocol.ts';
import { RoamingCuts } from './roaming.ts';
import { dispatchRoamingWake, RoamingRuntime } from './roaming-runtime.ts';
import { OwnerControls } from './ownership.ts';
import { bindRole } from './role.ts';
import { loadLinkTls } from './transport.ts';
import { startInboxWorker } from './worker.ts';
import { ManagedTls, type ManagedTlsPolicy } from '#engine/tls/custody.ts';
import { Mailbox } from './mailbox.ts';
import { acceptIngressEdu } from './ingress-edus.ts';
import type { TransactionDeps } from '#engine/federation/transactions.ts';
import type { Stream } from './protocol.ts';
import { EgressOwner } from './egress.ts';
import { dispatchBatch, startSender } from '#engine/federation/sender.ts';
import { projectTenant } from '#engine/server/project-tenant.ts';
import { startNotificationHistory } from '#engine/server/notification-history.ts';
import { type PushSender, startPushSender } from '#engine/push/sender.ts';
import { DelayedEvents } from '#engine/delayed-events.ts';
import {
  AccountSnapshots,
  exportSessionAuthority,
  startAccountExports,
} from './accounts.ts';
import { AuthLinkHealth, FacadeAuth } from './auth.ts';
import { startDeactivationWork } from '#engine/deactivation.ts';
import { startProfileFanout } from '#engine/profile-fanout.ts';
import { DomainOperations } from './domain.ts';
import { DeviceOperations, isKeyStream } from './devices.ts';
import { isToDeviceStream, ToDeviceOperations } from './todevice.ts';
import { MembershipOperations, startMembershipExports } from './membership.ts';
import {
  type InviteDeps,
  inviteIntentProvider,
} from '#engine/federation/invites.ts';
import { joinCleanupProvider } from '#engine/federation/join-cleanup.ts';
import type { EduState } from '#engine/federation/edus.ts';
import {
  type DeviceListService,
  deviceListService,
} from '#engine/federation/device-lists.ts';

import { startPeerMesh } from './peer-mesh.ts';

async function restoreMediaOriginals(
  store: Store,
  cache: MediaCache,
  server: string,
  node: string,
  pairing: string,
  running = () => true,
) {
  const db = await store.tenant(server);
  const originals = await db.tx((conn) => backedMedia(conn, pairing, node));
  if (!running()) return;
  cache.bindOriginals(pairing);
  for (const { row, mark } of originals) {
    if (!running()) return;
    await admitHomeBackedOriginal(cache, row, server, pairing, mark);
  }
}

export async function openFacadeRuntime(
  storeConfig: StoreConfig = config().store,
  apply: (journal: Journal, stream: Stream) => Promise<boolean> = () =>
    Promise.resolve(false),
  managedTlsPolicy?: ManagedTlsPolicy,
  retainedReplay = false,
) {
  const settings = config().facade;
  const caps = capabilities(config().server.role, settings.phase);
  const authHealth = new AuthLinkHealth({
    notify: settings.notify,
    get pollseconds() {
      return config().facade.pollseconds;
    },
  });
  const readiness = new ReplicaReadiness(authHealth);
  if (!caps.service('link-server')) {
    throw new LinkError(
      'LINK_IDENTITY_MISMATCH',
      'home cannot run a facade listener',
      403,
    );
  }
  const tls = await loadLinkTls(settings);
  const pin = certificatePin(tls.cert);
  const identity = {
    role: 'facade' as const,
    server: serverName(),
    node: settings.nodeid,
  };
  const mediaRoot = config().media.root;
  const capacity = new Capacity(
    [storeConfig.dir, mediaRoot],
    storageBudgetFor(settings.storagebudgetbytes),
  );
  // openStore runs this after the server schema check and before recovery. Even
  // a facade with no media routes owns its verified, reclaimable cache.
  let prepared!: {
    binding: Awaited<ReturnType<typeof bindRole>>;
    server: Awaited<ReturnType<Store['server']>>;
    mediaCache: MediaCache;
    homeAddresses: HomeAddresses;
  };
  const open = () =>
    openStore(storeConfig, {
      schemas: { server: serverSchema, tenant: tenantSchema, room: roomSchema },
      beforeStartup: async (store) => {
        const binding = await bindRole(store, identity);
        const server = await store.server();
        const mediaCache = new MediaCache(
          server,
          mediaRoot,
          () => config().media.maxvariants,
          capacity,
        );
        const homeAddresses = new HomeAddresses(server);
        prepared = { binding, server, mediaCache, homeAddresses };
        await homeAddresses.load();
        await mediaCache.start({ inventoryOnly: true });
        if (!caps.service('media') || !binding.initialized) return;
        const node = await loadNode(server, identity.server, identity.node);
        const pairings = new Pairings(
          server,
          node.signer(),
          node.publicKey,
          pin,
          node,
        );
        const grant = await pairings.active().catch((error) => {
          if (error instanceof LinkError && error.code === 'LINK_UNPAIRED') {
            return;
          }
          throw error;
        });
        if (
          !grant || grant.body.transcript.body.context.url !== settings.url ||
          !(await store.tenants()).includes(identity.server)
        ) return;
        const pairing = grant.body.transcript.body.context.id;
        await restoreMediaOriginals(
          store,
          mediaCache,
          identity.server,
          node.node,
          pairing,
        );
      },
      capacityOwner: capacity,
    });
  const store = await capacity.duringStartup(open).catch(
    async (error: unknown) => {
      // Inventory-only cache teardown unregisters entries without using the DB,
      // which openStore has already closed if a recovery hook failed.
      await prepared?.mediaCache.close();
      if (isStoragePressure(error)) {
        throw new StoragePressureError(
          error,
          'Facade startup blocked by storage pressure. Cache reclamation requires a readable database and verified identity and cache index. Free filesystem space or increase the configured storage budget as appropriate, then retry.',
        );
      }
      throw error;
    },
  );
  const { binding, server, mediaCache, homeAddresses } = prepared;
  const restoring = settings.phase === 'f2' &&
    await restoreLogIdentity(server) !== null;
  retainedReplay ||= restoring;
  const journal = new Journal(
    server,
    [...LINK_SUPPORTED, ...(retainedReplay ? RETAINED_REPLAY_READERS : [])]
      .filter((entry) =>
        settings.phase === 'f2' || entry.type !== ROAMING_CAPABILITY.type
      ),
    (peer, stream) =>
      peer === 'home' && stream.source === 'home'
        ? readiness.receiving(stream.incarnation, stream.stream)
        : undefined,
  );
  const notices = new NoticeHub();
  let node: NodeIdentity | undefined;
  let managedTls: ManagedTls | undefined;
  let tenant: Tenant | undefined;
  let tenantPairing: string | undefined;
  let roamingPublication: Promise<void> | undefined;
  let pendingRoamingPairing: string | undefined;
  let liveRoaming: RoamingRuntime | undefined;
  let mediaWants: FacadeMediaWants | undefined;
  const requireReadScope = async (scope: string, allowAbsent?: boolean) =>
    await new DirectoryReplicas(
      server,
      await pairings(),
      identity.server,
    ).requireReadScope(scope, allowAbsent);
  const restoreReplay = restoring
    ? startRestoreReplay(server, {
      store: storeConfig,
      directory: store.directory,
      requireScope: requireReadScope,
      watchReadiness(publish) {
        return readiness.onApplied(function wakeRestoreReplay() {
          void publish().catch(function replayScanFailed(error) {
            workerFailure({
              owner: 'facade restore replay',
              server: identity.server,
              node: identity.node,
            }, error);
          });
        });
      },
      changed() {
        notices.changed();
      },
      blocked(entry, error) {
        workerFailure({
          owner: 'facade restore replay',
          server: identity.server,
          node: identity.node,
          scope: entry.id,
        }, error);
      },
    })
    : undefined;
  const devicePublished = async (user: string, id: number) => {
    const { localpart, server } = splitId(user);
    if (!user.startsWith('@') || !localpart || server !== identity.server) {
      return false;
    }
    try {
      // The wire receipt has to be backed by the same applied scope that
      // /user/devices can serve, not a received-but-unpublished suffix.
      await requireReadScope('public:' + user);
      return await tenant?.tx((tx) =>
        tx.e2ee.coversDevicePublication(localpart, user, id)
      ) ?? false;
    } catch (error) {
      if (error instanceof MatrixError && [404, 503].includes(error.status)) {
        return false;
      }
      throw error;
    }
  };
  let initializing: Promise<NodeIdentity> | undefined;
  let handleLink: ReturnType<typeof linkHandler> | undefined;
  let inbox: ReturnType<typeof startInboxWorker> | undefined;
  let mailbox: Mailbox | undefined;
  let authExports: ReturnType<typeof startAccountExports> | undefined;
  let keyExports: ReturnType<typeof startAccountExports> | undefined;
  let toDeviceExports: ReturnType<typeof startAccountExports> | undefined;
  let membershipExports: ReturnType<typeof startAccountExports> | undefined;
  let deactivation: ReturnType<typeof startDeactivationWork> | undefined;
  let profileFanout: ReturnType<typeof startProfileFanout> | undefined;
  let deviceLists: DeviceListService | undefined;
  let deviceEdus: EduState | undefined;
  let sender: ReturnType<typeof startSender> | undefined;
  let egressLoss: { pairing: string; dispose(): void } | undefined;
  const watchEgressLoss = (pairing: string) => {
    if (!sender || egressLoss?.pairing === pairing) return;
    egressLoss?.dispose();
    egressLoss = {
      pairing,
      dispose: authHealth.onDeliveryLoss(pairing, () => sender?.wakePending()),
    };
    sender.wakePending();
  };
  let pushSender: Promise<PushSender> | undefined;
  let delayedEvents: DelayedEvents | undefined;
  let closed: Promise<void> | undefined;
  let refreshing = Promise.resolve();
  const pendingOriginals = new Map<string, symbol>();
  const bindingWork = (work: () => Promise<void>) => {
    const run = refreshing.then(work);
    refreshing = run.then(() => undefined, () => undefined);
    return run;
  };
  let roomExports: ReturnType<typeof startRoomExports> | undefined;
  let roomBinding: string | undefined;
  const releaseRoomExports = async () => {
    await roomExports?.close();
    roomExports = undefined;
    roomBinding = undefined;
  };
  function pairings() {
    if (!node) {
      throw new LinkError(
        'LINK_UNPAIRED',
        'facade node has not been initialized',
        503,
      );
    }
    return Promise.resolve(
      new Pairings(
        server,
        node.signer(),
        node.publicKey,
        pin,
        node,
        LINK_SUPPORTED,
        (pairing) => {
          const finish = mediaCache.retireOriginals(pairing);
          pendingOriginals.delete(pairing);
          return async (revoked) => {
            if (revoked) await managedTls?.retired();
            if (
              !finish(revoked) || closed || !caps.service('media') || !tenant
            ) return;
            const token = Symbol();
            pendingOriginals.set(pairing, token);
            await bindingWork(() => restoreRolledBackOriginals(pairing, token));
          };
        },
      ),
    );
  }
  let openingTls: Promise<ManagedTls> | undefined;
  const openManagedTls = async () => {
    if (managedTlsPolicy && node) {
      managedTls ??= await (openingTls ??= (async () =>
        await ManagedTls.open({
          ...managedTlsPolicy,
          role: 'facade',
          db: server,
          storeDir: storeConfig.dir,
          pairings: await pairings(),
        }))().finally(() => openingTls = undefined));
    }
  };
  async function restoreRolledBackOriginals(pairing: string, token: symbol) {
    // Serialize scans with rebinding. A newer retirement invalidates this
    // attempt synchronously and the cache fence detaches in-flight admission.
    const current = () => !closed && pendingOriginals.get(pairing) === token;
    if (!current()) return;
    const grant = await (await pairings()).active().catch((error) => {
      if (error instanceof LinkError && error.code === 'LINK_UNPAIRED') return;
      throw error;
    });
    if (!current()) return;
    const context = grant?.body.transcript.body.context;
    if (context?.id === pairing && context.url === settings.url) {
      await restoreMediaOriginals(
        store,
        mediaCache,
        identity.server,
        identity.node,
        pairing,
        current,
      );
    }
    // A failed scan keeps its token so the next real binding refresh retries.
    if (current()) pendingOriginals.delete(pairing);
  }
  const keyOwner = async () => {
    const owner = await pairings();
    return new FacadeKeys(server, node!.signer(), node!.publicKey, owner);
  };
  // Contact time is operator diagnostics, never authority or a link ACK barrier.
  // Share the existing observation writer across all lightweight key owners.
  // Abrupt crashes may lose queued/uncommitted times; orderly close drains them.
  const contacts = new ContactObservations<number>(
    async (_key, latest) => await (await keyOwner()).contact(latest),
    Math.max,
    (error) => console.error('facade contact diagnostics:', error),
  );
  const roomOwner = async () =>
    new RoomReplicas(
      store,
      await pairings(),
      identity.server,
      productionKeyResolver(
        (await keyOwner()).verificationKeys(),
      ),
    );
  const ownerControls = async () =>
    new OwnerControls(
      server,
      await store.tenant(identity.server),
      await pairings(),
      node!,
    );
  function scheduleRoamingPublication(pairing: string) {
    if (!tenant || !node || closed || pairing !== tenantPairing) return;
    pendingRoamingPairing = pairing;
    roamingPublication ??= Promise.resolve().then(
      async function publishRoaming() {
        try {
          while (pendingRoamingPairing !== undefined && !closed) {
            const current = pendingRoamingPairing;
            pendingRoamingPairing = undefined;
            if (current !== tenantPairing || !tenant || !node) continue;
            const wake = notices.changed.bind(notices);
            try {
              if (liveRoaming?.pairing === current) {
                await liveRoaming.publish(wake);
              } else {
                await new RoamingCuts(store, tenant, await pairings(), node)
                  .publish(current, wake);
              }
            } catch (error) {
              inbox?.failed(error);
            }
          }
        } finally {
          roamingPublication = undefined;
        }
      },
    );
  }
  const refreshBinding = async (startup = false) => {
    if (closed) return;
    readiness.bindingChanged();
    notices.changed();
    inbox?.wake();
    if (!node) return;
    const owner = await pairings();
    let grant;
    try {
      grant = await owner.active();
    } catch (error) {
      if (error instanceof LinkError && error.code === 'LINK_UNPAIRED') {
        liveRoaming?.close();
        liveRoaming = undefined;
        tenantPairing = undefined;
        egressLoss?.dispose();
        egressLoss = undefined;
        mediaCache.bindOriginals(undefined);
        await releaseRoomExports();
        return;
      }
      throw error;
    }
    if (grant.body.transcript.body.context.url !== settings.url) {
      throw new LinkError(
        'LINK_IDENTITY_MISMATCH',
        'facade URL does not match the accepted home binding',
        403,
      );
    }
    const roamingPairing = grant.body.transcript.body.context.id;
    // Enrollment completion is replayable. Keep the request owner already
    // captured by the Matrix listener while its binding is unchanged.
    if (!tenant || tenantPairing !== roamingPairing) {
      const ingress = settings.phase === 'f2'
        ? new FacadeAuth(server, owner, node, authHealth, {
          get replicatecredentials() {
            return config().facade.replicatecredentials;
          },
          get allowstaleauth() {
            return config().facade.allowstaleauth;
          },
          get authmaxstalehours() {
            return config().facade.authmaxstalehours;
          },
        })
        : undefined;
      const recoverTenant = () =>
        enrolledTenant(
          store,
          owner,
          identity.server,
          identity.node,
          ingress,
        );
      tenant = startup
        ? await capacity.duringStartup(recoverTenant)
        : await recoverTenant();
      tenantPairing = roamingPairing;
    }
    if (closed) return;
    if (
      settings.phase === 'f2' &&
      liveRoaming?.pairing !== roamingPairing
    ) {
      liveRoaming?.close();
      liveRoaming = new RoamingRuntime(
        store,
        tenant,
        owner,
        roamingPairing,
        'home',
        {
          journal,
          readiness,
          connected: () => authHealth.canDeliver(roamingPairing),
          wake: (streams) =>
            dispatchRoamingWake(
              streams,
              () => scheduleRoamingPublication(roamingPairing),
              (pending) => {
                notices.changed(pending);
                inbox?.wake(pending);
              },
              identity.node,
            ),
          failed: (error, stream) => inbox?.failed(error, stream),
          schedulePublication: () => scheduleRoamingPublication(roamingPairing),
          peerReceiptHead: (stream, received) =>
            Promise.resolve(
              authHealth.roamingHead(roamingPairing, stream.stream) ?? received,
            ),
        },
        node,
      );
      await liveRoaming.refresh();
    }
    watchEgressLoss(grant.body.transcript.body.context.id);
    if (caps.service('media')) {
      const pairing = grant.body.transcript.body.context.id;
      mediaCache.bindOriginals(pairing);
      const pending = pendingOriginals.get(pairing);
      if (pending) await restoreRolledBackOriginals(pairing, pending);
      const limits = livePageLimits();
      mediaWants ??= new FacadeMediaWants(
        tenant,
        mediaRoot,
        identity.node,
        limits,
        capacity,
        readiness,
        function remoteMediaTimeout() {
          return config().media.timeoutms;
        },
        mediaCache,
      );
    }
    if (caps.service('deactivation') && !deactivation) {
      deactivation = startDeactivationWork({
        store,
        tenant,
        pollseconds: () => config().facade.pollseconds,
        prepareSigner: async () => (await keyOwner()).prepareSigner(),
        wake: (destination) => {
          sender?.wake(destination);
          notices.changed();
        },
        failed: (error) =>
          workerFailure({
            owner: 'facade deactivation',
            server: identity.server,
            node: identity.node,
          }, error),
      });
    }
    if (settings.phase === 'f2' && !profileFanout) {
      profileFanout = startProfileFanout({
        store,
        tenant,
        pollseconds: () => config().facade.pollseconds,
        room: async (roomId) => {
          await new DirectoryReplicas(server, owner, identity.server)
            .requireScope('room:' + roomId);
          return await openRoom(store, roomId);
        },
        prepareSigner: async (work) => {
          await new DirectoryReplicas(server, await pairings(), identity.server)
            .requireScope('domain:@' + work.localpart + ':' + identity.server);
          return await (await keyOwner()).prepareSigner();
        },
        failed: (error) =>
          workerFailure({
            owner: 'facade profile fanout',
            server: identity.server,
            node: identity.node,
          }, error),
      });
    }
    if (settings.phase === 'f2' && !authExports) {
      authExports = startAccountExports({
        store,
        tenant,
        pollseconds: () => config().facade.pollseconds,
        users: async () =>
          (await (await store.tenant(identity.server)).query(
            'SELECT localpart FROM account_auth_snapshots ORDER BY localpart',
          )).map((row) => String(row.localpart)),
        emit: async (localpart) => {
          const owner = await pairings();
          const authority = await exportSessionAuthority(
            store,
            tenant!,
            owner,
            await ownerControls(),
            node!,
            localpart,
          );
          return [
            authority,
            ...await new DomainOperations(store, tenant!, owner, node!).export(
              localpart,
            ),
          ];
        },
        changed: (streams) => notices.changed(streams),
        failed: (error) =>
          workerFailure({
            owner: 'facade auth export',
            server: identity.server,
            node: identity.node,
            peer: 'home',
          }, error),
      });
    }
    if (settings.phase === 'f2' && !keyExports) {
      keyExports = startAccountExports({
        store,
        tenant,
        pollseconds: () => config().facade.pollseconds,
        users: async () =>
          (await (await store.tenant(identity.server)).query(
            'SELECT localpart FROM account_auth_snapshots ORDER BY localpart',
          )).map((row) => String(row.localpart)),
        emit: async (localpart) =>
          await new DeviceOperations(store, tenant!, await pairings(), node!)
            .exportChanges(localpart),
        changed: (streams) => notices.changed(streams),
        failed: (error) =>
          workerFailure({
            owner: 'facade key export',
            server: identity.server,
            node: identity.node,
            peer: 'home',
          }, error),
      });
    }
    if (settings.phase === 'f2' && !toDeviceExports) {
      toDeviceExports = startAccountExports({
        store,
        tenant,
        pollseconds: () => config().facade.pollseconds,
        users: async () =>
          (await (await store.tenant(identity.server)).query(
            'SELECT localpart FROM account_auth_snapshots ORDER BY localpart',
          )).map((row) => String(row.localpart)),
        emit: async (localpart) =>
          await new ToDeviceOperations(store, tenant!, await pairings(), node!)
            .export(localpart),
        changed: (streams) => notices.changed(streams),
        failed: (error) =>
          workerFailure({
            owner: 'facade to-device export',
            server: identity.server,
            node: identity.node,
            peer: 'home',
          }, error),
      });
    }
    if (settings.phase === 'f2' && !membershipExports) {
      membershipExports = startMembershipExports({
        store,
        server,
        tenant,
        pollseconds: () => config().facade.pollseconds,
        users: async () =>
          (await (await store.tenant(identity.server)).query(
            'SELECT localpart FROM account_auth_snapshots ORDER BY localpart',
          )).map((row) => String(row.localpart)),
        emit: async (localpart) =>
          await new MembershipOperations(
            store,
            tenant!,
            await pairings(),
            node!,
          )
            .export(localpart),
        changed: (streams) => notices.changed(streams),
        failed: (error) =>
          console.error(
            'facade membership export:',
            error instanceof LinkError ? error.code : 'LINK_UNAVAILABLE',
          ),
      });
    }
    if (settings.phase === 'f2') {
      const binding = grant.body.transcript.body.context.id;
      if (roomBinding !== binding) {
        await releaseRoomExports();
        roomExports = startRoomExports({
          store,
          self: identity.server,
          peer: 'home',
          pairing: binding,
          version: 2,
          changed: (streams) => notices.changed(streams),
          failed: (error) =>
            workerFailure({
              owner: 'facade room export',
              server: identity.server,
              node: identity.node,
              peer: 'home',
            }, error),
        });
        roomBinding = binding;
      }
      roomExports?.wake();
    }
  };
  const refresh = () => bindingWork(refreshBinding);
  const acceptConfigured = async () => {
    // A file bootstraps a binding, not a second live registry. Restart never
    // requires its old plaintext secret; later re-enrollment uses local accept.
    if (
      node && settings.pairfile && (await pairingStatus(server)).length === 0
    ) {
      await (await pairings()).accept(
        JSON.parse(await readProtectedFile(settings.pairfile)),
      );
    }
  };
  try {
    if (binding.initialized) {
      node = await loadNode(server, identity.server, identity.node);
    }
    await acceptConfigured();
    await bindingWork(() => refreshBinding(true));
  } catch (error) {
    await drainResources([() => mediaCache.close(), () => store.close()]);
    throw error;
  }
  async function applyAccountSnapshot(stream: Stream) {
    const applied = await new AccountSnapshots(
      store,
      tenant!,
      await pairings(),
      await ownerControls(),
    ).apply(journal, stream);
    if (applied && liveRoaming?.pairing === stream.incarnation) {
      await liveRoaming.refresh().catch((error) =>
        inbox?.failed(error, stream)
      );
    }
    return applied;
  }
  if (caps.service('link-inbox')) {
    inbox = startInboxWorker({
      journal,
      peer: 'home',
      pollseconds: () => config().facade.pollseconds,
      apply: async (stream) =>
        stream.stream === 'control'
          ? await (await keyOwner()).apply(journal, stream)
          : stream.stream === 'owner-control'
          ? await (await ownerControls()).apply(journal, stream)
          : settings.phase === 'f2' && stream.stream.startsWith('auth:')
          ? await applyAccountSnapshot(stream)
          : settings.phase === 'f2' && stream.stream.startsWith('domain:')
          ? await new DomainOperations(store, tenant!, await pairings(), node!)
            .apply(journal, stream)
          : settings.phase === 'f2' && isKeyStream(stream)
          ? await new DeviceOperations(store, tenant!, await pairings(), node!)
            .apply(journal, stream)
          : settings.phase === 'f2' && isRoamingStream(stream)
          ? await (liveRoaming?.apply(stream) ??
            new RoamingCuts(store, tenant!, await pairings(), node!)
              .apply(journal, stream, stream.incarnation))
          : settings.phase === 'f2' && isToDeviceStream(stream)
          ? await new ToDeviceOperations(
            store,
            tenant!,
            await pairings(),
            node!,
          )
            .apply(journal, stream)
          : settings.phase === 'f2' && stream.stream.startsWith('membership:')
          ? await new MembershipOperations(
            store,
            tenant!,
            await pairings(),
            node!,
          )
            .apply(
              journal,
              stream,
              productionKeyResolver(
                (await keyOwner()).verificationKeys(),
              ),
            )
          : stream.stream === 'directory'
          ? await new DirectoryReplicas(
            server,
            await pairings(),
            identity.server,
          ).apply(journal, stream)
          : stream.stream.startsWith('room:')
          ? await (await roomOwner()).apply(journal, stream)
          : stream.stream.startsWith('public:')
          ? await new PublicReplicas(store, tenant!, await pairings()).apply(
            journal,
            stream,
          )
          : stream.stream.startsWith('egress:')
          ? await new EgressOwner(
            server,
            await pairings(),
            async (envelope) =>
              dispatchBatch(
                server,
                await (await keyOwner()).requestSigner(),
                envelope,
              ),
            devicePublished,
          ).apply(journal, stream)
          : await apply(journal, stream),
      changed: (stream) => {
        readiness.applied(stream.incarnation, stream.stream);
        notices.changed([stream]);
        if (stream.stream.startsWith('egress:')) {
          sender?.wake(stream.stream.slice('egress:'.length));
        } else if (
          stream.stream === 'directory' || stream.stream === 'owner-control' ||
          stream.stream.startsWith('public:') ||
          stream.stream.startsWith('auth:') || isKeyStream(stream)
        ) sender?.wakePending();
      },
      failed: (error, stream, after) => {
        if (
          stream && after !== undefined && error instanceof LinkError &&
          (['LINK_BAD_RECORD', 'LINK_CAPABILITY_MISMATCH'].includes(
            error.code,
          ) ||
            ((isKeyStream(stream) || stream.stream === 'owner-control') &&
              ['LINK_DIVERGED', 'LINK_IDENTITY_MISMATCH'].includes(error.code)))
        ) {
          readiness.refused(stream.incarnation, stream.stream, after);
        }
        inboxFailure(
          {
            server: identity.server,
            node: identity.node,
            peer: 'home',
            initialized: !!node,
            tenantAvailable: !!tenant,
            phase: settings.phase,
          },
          error,
          stream,
          after,
        );
      },
    });
  }
  const releaseServices = async () => {
    await drainResources([
      async () => {
        const service = delayedEvents;
        delayedEvents = undefined;
        await service?.stop();
      },
      async () => {
        const pending = pushSender;
        pushSender = undefined;
        await (await pending)?.stop();
      },
      async () => {
        const service = sender;
        sender = undefined;
        egressLoss?.dispose();
        egressLoss = undefined;
        await service?.stop();
      },
      async () => {
        const service = deviceLists;
        deviceLists = undefined;
        deviceEdus = undefined;
        await service?.stop();
      },
    ]);
  };
  const mesh = startPeerMesh({
    store,
    db: server,
    tls,
    limits: livePageLimits(),
    interval: 1000,
    active: async () => {
      if (!node || !tenant || closed) return;
      try {
        return await (await pairings()).active();
      } catch (e) {
        if (!(e instanceof LinkError && e.code === 'LINK_UNPAIRED')) throw e;
      }
    },
    tenant: () => tenant,
    media: () =>
      mediaWants && tenant
        ? {
          wants: mediaWants,
          exports: new FacadeMediaExports(
            tenant,
            identity.node,
            livePageLimits(),
            mediaCache,
          ),
        }
        : undefined,
    keys: async () =>
      productionKeyResolver((await keyOwner()).verificationKeys()),
    failed: (peer, error) =>
      workerFailure({
        owner: 'facade peer',
        server: identity.server,
        node: identity.node,
        peer,
      }, error),
  });
  const stopStoreReload = subscribeStoreConfigReload(store);
  const stopBudgetReload = subscribeConfigReload(
    function onFacadeBudgetReload(result) {
      if (
        !result.ok || !result.changedLive.includes('facade.storagebudgetbytes')
      ) return;
      capacity.setBudget(storageBudgetFor(config().facade.storagebudgetbytes));
    },
  );
  return {
    store,
    server,
    journal,
    tls,
    mesh,
    notices,
    capabilities: caps,
    localMediaCache: caps.service('media') ? mediaCache : undefined,
    openLocalMedia: (id: string) => mediaWants!.open(id),
    async wantMedia(id: string, signal: AbortSignal) {
      if (!mediaWants) {
        throw new MatrixError(503, 'M_UNAVAILABLE', 'Media unavailable');
      }
      const grant = await (await pairings()).active();
      const peer = mesh.status().some((p) =>
        p.connected && mediaIssuedBy(id, p.node)
      );
      await mediaWants.read(
        id,
        grant.body.transcript.body.context.id,
        signal,
        peer,
      );
    },
    pairings,
    verificationKeys: async () => (await keyOwner()).verificationKeys(),
    requestSigner: async () => (await keyOwner()).requestSigner(),
    prepareSigner: async () => (await keyOwner()).prepareSigner(),
    releaseServices,
    async delayedEvents(granted: Tenant) {
      if (!caps.service('delayed')) return undefined;
      await (await pairings()).active();
      if (closed || !tenant) {
        throw new MatrixError(
          503,
          'M_UNAVAILABLE',
          'delayed service requires enrollment',
        );
      }
      return delayedEvents ??= new DelayedEvents({ store, tenant: granted }, {
        admitRoom: async (roomId) => {
          await new DirectoryReplicas(server, await pairings(), identity.server)
            .requireScope('room:' + roomId);
        },
      });
    },
    async pushSender(recovery?: (work: () => Promise<void>) => Promise<void>) {
      if (!caps.service('push')) return undefined;
      if (closed || !tenant) {
        throw new MatrixError(
          503,
          'M_UNAVAILABLE',
          'push service requires enrollment',
        );
      }
      if (pushSender) return await pushSender;
      const granted = tenant;
      const starting = (async () => {
        const stopHistory = await startNotificationHistory(server, recovery);
        try {
          const service = await startPushSender({ store, tenant: granted });
          return {
            tick: () => service.tick(),
            stop: () => drainResources([() => service.stop(), stopHistory]),
          };
        } catch (error) {
          await drainResources([stopHistory], [error]);
          throw error;
        }
      })();
      pushSender = starting;
      try {
        return await starting;
      } catch (error) {
        if (pushSender === starting) pushSender = undefined;
        throw error;
      }
    },
    async sender() {
      if (!caps.service('federation-sender') || !config().federation.enabled) {
        return undefined;
      }
      const authority = await keyOwner();
      const signer = authority.requestSigner();
      const binding = await pairings();
      const grant = await binding.active();
      if (closed || !tenant) {
        throw new MatrixError(
          503,
          'M_UNAVAILABLE',
          'facade sender requires active enrollment',
        );
      }
      if (sender) return sender;
      const owner = new EgressOwner(
        server,
        binding,
        (envelope) => dispatchBatch(server, signer, envelope),
        devicePublished,
        (pairing) => !authHealth.canDeliver(pairing),
        retainedReplay,
      );
      sender = startSender({
        store,
        signer,
        ...owner.localDelivery(),
        onDelivered: () => projectTenant(store, identity.server),
      });
      const performingSender = sender;
      watchEgressLoss(grant.body.transcript.body.context.id);
      const inviteDeps: InviteDeps = {
        store,
        server,
        signer,
        keys: productionKeyResolver(authority.verificationKeys()),
        self: identity.server,
        wake: (destination) => performingSender.wake(destination),
      };
      const intents = joinCleanupProvider(
        inviteDeps,
        inviteIntentProvider(inviteDeps),
      );
      performingSender.setIntentProvider(intents);
      void intents.review().then((rows) => {
        for (const row of rows) performingSender.wake(row.destination);
      }).catch((error) => console.error('intent startup scan:', error));
      return sender;
    },
    async deviceLists(edus: EduState) {
      if (!caps.service('device-lists')) return undefined;
      const signer = (await keyOwner()).requestSigner();
      if (closed) {
        throw new MatrixError(503, 'M_UNAVAILABLE', 'facade is closing');
      }
      if (deviceLists) {
        if (deviceEdus !== edus) {
          throw new Error(
            'facade device service already bound to another EDU state',
          );
        }
        return deviceLists;
      }
      const granted = tenant;
      if (!granted) {
        throw new MatrixError(
          503,
          'M_UNAVAILABLE',
          'device service requires enrollment',
        );
      }
      // No await after the binding check: one runtime owns one service and its
      // dispatcher, including recovery flights which must stop before the store.
      deviceLists = deviceListService(server, granted, edus, signer);
      deviceEdus = edus;
      deviceLists.start();
      return deviceLists;
    },
    async profileFanout(localpart?: string) {
      if (!profileFanout) {
        throw new MatrixError(
          503,
          'M_UNAVAILABLE',
          'profile fanout unavailable',
        );
      }
      return await profileFanout.drain(localpart);
    },
    async ingress(transaction: TransactionDeps) {
      if (mailbox) return mailbox;
      const owner = await pairings();
      await owner.active();
      const directory = new DirectoryReplicas(
        server,
        owner,
        identity.server,
        settings.phase as 'f1' | 'f2',
        readiness,
      );
      mailbox = new Mailbox(server, {
        self: identity.server,
        node: node!,
        pairings: owner,
        transaction,
        phase: settings.phase as 'f1' | 'f2',
        scopeState: (scope, signal) => directory.scopeState(scope, signal),
        acceptEdu: (origin, raw, phase, receivedMs) =>
          acceptIngressEdu(
            origin,
            identity.server,
            raw,
            transaction.edus,
            phase,
            async (origin, raw) => {
              if (!tenant) {
                throw new LinkError(
                  'LINK_UNAVAILABLE',
                  'to-device owner unavailable',
                  503,
                );
              }
              return await new ToDeviceOperations(store, tenant, owner, node!)
                .ingress(origin, raw);
            },
            receivedMs,
          ),
        changed: function wakeIngress(streams) {
          notices.changed(streams);
        },
      });
      return mailbox;
    },
    async grantedTenant() {
      if (!node) return null;
      try {
        await (await pairings()).active();
        return tenant ?? null;
      } catch (error) {
        if (error instanceof LinkError && error.code === 'LINK_UNPAIRED') {
          return null;
        }
        throw error;
      }
    },
    async passwordLogin() {
      if (
        !tenant || settings.phase !== 'f2' ||
        !config().facade.replicatecredentials
      ) return false;
      await (await pairings()).active();
      const rows = await (await store.tenant(identity.server)).query(
        'SELECT 1 FROM account_auth_snapshots a JOIN credentials c ON c.localpart=a.localpart JOIN users u ON u.localpart=a.localpart WHERE a.credentials=1 AND u.deactivated=0 LIMIT 1',
      );
      return rows.length !== 0;
    },
    requireReadScope,
    async withPublicKeyRead<T>(
      read: () => Promise<T>,
      signal: AbortSignal,
    ): Promise<T> {
      const asPending = async (
        error: unknown,
        observe: (pairing: string, stream: string) => void,
      ): Promise<ReplicaCutPending> => {
        if (error instanceof ReplicaCutPending) return error;
        if (
          !(error instanceof KeyBootstrapPending) || settings.phase !== 'f2'
        ) {
          throw error;
        }
        try {
          return await new DeviceOperations(
            store,
            tenant!,
            await pairings(),
            node!,
          )
            .bootstrapCut(journal, error.localpart, error.pairing, observe);
        } catch (dependency) {
          // An invalid or superseded declaration cannot authorize a wait.
          if (dependency instanceof LinkError) throw error;
          throw dependency;
        }
      };
      signal.throwIfAborted();
      try {
        // A complete applied view need not wait for a newer journal suffix.
        return await read();
      } catch (first) {
        if (
          !(first instanceof ReplicaCutPending ||
            first instanceof KeyBootstrapPending)
        ) throw first;
        return await readiness.wait(async (observe) => {
          let failure: unknown = first;
          const watched = new Set<string>();
          for (;;) {
            const pending = await asPending(failure, observe);
            const name = JSON.stringify([pending.pairing, pending.stream]);
            if (watched.has(name)) throw pending;
            watched.add(name);
            observe(pending.pairing, pending.stream);
            try {
              return await read();
            } catch (error) {
              failure = error;
            }
          }
        }, signal);
      }
    },
    async rankedDirectoryPage(
      offset: number,
      limit: number,
      signal?: AbortSignal,
    ) {
      return await new DirectoryReplicas(
        server,
        await pairings(),
        identity.server,
        settings.phase as 'f1' | 'f2',
        readiness,
      ).rankedDirectoryPage(offset, limit, signal);
    },
    async prepareReadRoomScope(roomId: string, allowAbsent?: boolean) {
      return await new DirectoryReplicas(
        server,
        await pairings(),
        identity.server,
      ).prepareReadRoomScope(roomId, allowAbsent);
    },
    async withCurrentScopes<T>(
      read: (requireScope: (scope: string) => Promise<void>) => Promise<T>,
      signal: AbortSignal,
    ): Promise<T> {
      return await new DirectoryReplicas(
        server,
        await pairings(),
        identity.server,
        settings.phase as 'f1' | 'f2',
        readiness,
      ).withCurrentScopes(read, signal);
    },
    async requireScope(
      scope: string,
      allowAbsent?: boolean,
      signal?: AbortSignal,
    ) {
      return await new DirectoryReplicas(
        server,
        await pairings(),
        identity.server,
        settings.phase as 'f1' | 'f2',
        readiness,
      ).requireScope(scope, allowAbsent, signal);
    },
    async prepareRoomScope(
      roomId: string,
      allowAbsent?: boolean,
      localUser?: string,
      signal?: AbortSignal,
    ) {
      return await new DirectoryReplicas(
        server,
        await pairings(),
        identity.server,
        settings.phase as 'f1' | 'f2',
        readiness,
      ).prepareRoomScope(roomId, allowAbsent, localUser, signal);
    },
    async publicRooms() {
      return await new DirectoryReplicas(
        server,
        await pairings(),
        identity.server,
      ).appliedPublicRooms();
    },
    async initialize() {
      const pending = initializing ??= initializeNode(
        server,
        identity.server,
        identity.node,
      );
      let initialized: NodeIdentity;
      try {
        initialized = await pending;
      } finally {
        if (initializing === pending) initializing = undefined;
      }
      node = initialized;
      await acceptConfigured();
      await refresh();
      return {
        server: node.server,
        node: node.node,
        incarnation: node.incarnation,
        keyId: node.keyId,
        publicKey: node.publicKey,
      };
    },
    progress: (scopes?: readonly string[]) =>
      replicationProgress(store, identity.server, 'facade', scopes),
    async status() {
      // Introspection reports one durable pairing cut, not a cached enrollment
      // flag followed by another active-authority lookup racing revocation.
      const bindings = await pairingStatus(server);
      const active = node
        ? bindings.find((binding) => binding.state === 'paired')
        : undefined;
      return {
        role: caps.role,
        server: identity.server,
        node: identity.node,
        initialized: !!node,
        enrolled: !!active,
        incarnation: node?.incarnation ?? null,
        keyId: node?.keyId ?? null,
        matrix: false,
        capacity: {
          ...await store.capacityStatus(),
          coldStartReclamation: 'after-identity-and-cache-index' as const,
        },
        scopes: active ? await (await roomOwner()).scopes(active.id) : [],
        streams: active ? await journal.streams('home', 'in') : [],
        keyRoster: active
          ? await (await keyOwner()).status()
          : { ready: false, revision: 0, lastHome: null },
        pairings: bindings,
        peers: mesh.status(),
      };
    },
    async authorize(peerPin: string, address: string | undefined) {
      if (
        !node || address === undefined ||
        !await (await pairings()).allowsHome(peerPin)
      ) {
        return false;
      }
      await homeAddresses.observe(address);
      return true;
    },
    async handle(request: Request, peerPin: string): Promise<Response> {
      if (!node) {
        throw new LinkError(
          'LINK_UNPAIRED',
          'facade node has not been initialized',
          503,
        );
      }
      // An initialized node can already answer peer admission. Do not cache
      // an off-mode handler while its configured TLS owner is still opening.
      await openManagedTls();
      // Challenges belong to this runtime lifetime, not one HTTP request.
      handleLink ??= linkHandler({
        server: identity.server,
        node: node.node,
        incarnation: node.incarnation,
        pairings,
        journal,
        restoreReplay,
        managedTlsProfile: managedTlsPolicy?.profile,
        managedTls: async () => {
          await openManagedTls();
          return managedTls!;
        },
        authorityGeneration: () => readAuthorityGeneration(server),
        telemetry: facadeTelemetry(
          store.directory,
          () => config().facade.pollseconds * 1000,
        ),
        peerStatus: async (raw) => {
          await mesh.refresh(raw);
          return mesh.status();
        },
        checkAuthorityGeneration: (observed) =>
          server.tx((conn) => assertNoSnapshotRollback(conn, observed)),
        wireRanges: async () =>
          tenant
            ? await readObservedWireRanges(
              await store.tenant(tenant.serverName),
            )
            : undefined,
        limits: livePageLimits(),
        mediaExports: settings.phase === 'f2'
          ? () =>
            tenant && new FacadeMediaExports(
              tenant,
              identity.node,
              livePageLimits(),
              mediaCache,
            )
          : undefined,
        mediaWants: () => mediaWants,
        notices,
        changed: refresh,
        received: function wakeReceived(stream) {
          notices.changed([stream]);
          inbox?.wake([stream]);
        },
        reconciled: (pairing) => authHealth.reconciled(pairing),
        roamingAcknowledged: (pairing, stream) =>
          readiness.applied(pairing, stream.stream),
        roamingReconciled: (pairing, compatible) => {
          if (liveRoaming?.pairing === pairing) liveRoaming.hello(compatible);
          scheduleRoamingPublication(pairing);
        },
        roamingDeviceSelection: (pairing, revision, stream) =>
          liveRoaming?.pairing === pairing
            ? liveRoaming.deviceSelection(stream, revision)
            : false,
        contacted: () => contacts.observe(server.path, Date.now()),
        reconciling: () => authHealth.reconciliation(),
        connected: (pairing, signal) => authHealth.connected(pairing, signal),
        signKeyDocument: async (raw) => await (await keyOwner()).cosign(raw),
        activity: settings.phase === 'f2'
          ? {
            capture: async (pairing, relayPresence) => {
              if (!tenant) {
                throw new LinkError(
                  'LINK_UNAVAILABLE',
                  'live tenant unavailable',
                  503,
                );
              }
              return await new ActivityExchange(
                store,
                tenant,
                await pairings(),
                node,
              ).capture(pairing, relayPresence);
            },
            apply: async (pairing, snapshot, elapsed) => {
              if (!tenant) {
                throw new LinkError(
                  'LINK_UNAVAILABLE',
                  'live tenant unavailable',
                  503,
                );
              }
              await new ActivityExchange(store, tenant, await pairings(), node)
                .apply(pairing, snapshot, elapsed);
            },
          }
          : undefined,
      });
      return await handleLink(request, peerPin);
    },
    changed: refresh,
    async currentTls() {
      if (!node || !managedTlsPolicy) return;
      const owner = await pairings();
      const grant = await owner.active().catch((error) => {
        if (!(error instanceof LinkError && error.code === 'LINK_UNPAIRED')) {
          throw error;
        }
      });
      if (!grant) return;
      await openManagedTls();
      return { grant, pairings: owner, custody: managedTls! };
    },
    keyDocument: async () => await (await keyOwner()).document(),
    close: () =>
      closed ??= drainResources([
        stopStoreReload,
        stopBudgetReload,
        () => mesh.close(),
        () => readiness.close(),
        () => mediaCache.bindOriginals(undefined),
        () => refreshing,
        releaseRoomExports,
        () => authExports?.close(),
        () => keyExports?.close(),
        () => toDeviceExports?.close(),
        () => membershipExports?.close(),
        () => inbox?.close(),
        () => restoreReplay?.close(),
        () => roamingPublication,
        () => liveRoaming?.close(),
        () => deactivation?.close(),
        () => profileFanout?.close(),
        releaseServices,
        () => contacts.close(),
        () => mediaCache.close(),
        () => store.close(),
      ]),
  };
}
