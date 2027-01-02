// api/engine/app.ts — the composition root: one store, the configured
// server's tenant, and (when federation is enabled) the federation
// services, held for the endpoint tree. main.ts opens the app before
// serving; the HTTP tests open one per file on a fresh store. Endpoints
// reach the tenant through theApp() the way the old code reached the
// lazily-provisioned tenant database (doltgres:api/engine/tenant.ts's
// ensureTenant). installServerHooks rides openApp once per process —
// the room projection and the startup roll-forward are part of every
// app store (4b), engine tests keep opening schema-less stores without
// it.
import { config, serverName } from '#engine/config.ts';
import { subscribeStoreConfigReload } from '#engine/dynamic-interval.ts';
import { assertRestoreReport } from '#engine/backup/report.ts';
import { bindRole } from '#engine/facade/role.ts';
import { homeVerificationKeys } from '#engine/facade/control.ts';
import { ReplicaCutPending } from '#engine/facade/readiness.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { DelayedEvents } from '#engine/delayed-events.ts';
import { startDeactivationWork } from '#engine/deactivation.ts';
import {
  type ProfileFanoutFailure,
  startProfileFanout,
} from '#engine/profile-fanout.ts';
import { drainResources } from '#engine/lifetime.ts';
import { MediaService } from '#engine/media/service.ts';
import type { MediaCache } from '#engine/media/cache.ts';
import { recoverLocalUploads } from '#engine/media.ts';
import { installRuleMigration } from '#engine/client/rule-migration.ts';
import {
  type EduQueues,
  eduQueues,
  type EduState,
  eduState,
} from '#engine/federation/edus.ts';
import { wireEphemeral } from '#engine/federation/ephemeral.ts';
import { transactionDependencies } from '#engine/federation/dependencies.ts';
import type {
  TransactionDeps,
  TransactionIngress,
} from '#engine/federation/transactions.ts';
import { registerToDevice } from '#engine/federation/todevice.ts';
import {
  type DeviceListService,
  deviceListService,
} from '#engine/federation/device-lists.ts';
import { projectTenant } from '#engine/server/project-tenant.ts';
import { startNotificationHistory } from '#engine/server/notification-history.ts';
import { type PushSender, startPushSender } from '#engine/push/sender.ts';
import {
  type InviteDeps,
  inviteIntentProvider,
} from '#engine/federation/invites.ts';
import { productionKeyResolver } from '#engine/federation/keyresolver.ts';
import { joinCleanupProvider } from '#engine/federation/join-cleanup.ts';
import { type KeyDoc, type KeyStore } from '#engine/federation/keys.ts';
import {
  type Sender,
  type SenderDeps,
  startSender,
} from '#engine/federation/sender.ts';
import { PendingContacts } from '#engine/federation/pending-contacts.ts';
import type { Dispatch } from '#engine/server/delivery.ts';
import type { ReplicaRoomAdmission } from '#engine/facade/directory.ts';
import { roomSchema } from '#engine/room/index.ts';
import {
  setMembershipAdmission,
  setRestrictedKnowledge,
} from '#engine/room/hooks.ts';
import { serverSchema } from '#engine/server/schema.ts';
import {
  installServerHooks,
  recoverRoomWaits,
  recoverServer,
} from '#engine/server/startup.ts';
import type { Database as Db } from '#engine/store/db.ts';
import { type Signer, withRoomAdmission } from '#engine/room/signer.ts';
import {
  openStore,
  type Store,
  type StoreConfig,
} from '#engine/store/index.ts';
import { openTenant, type Tenant, tenantSchema } from '#engine/tenant/index.ts';
import { homeSessionIngress } from '#engine/facade/auth.ts';

export type App = {
  readonly store: Store;
  readonly server: Db;
  // The tenant of the configured server name (one server, one tenant).
  readonly tenant: Tenant;
  readonly federationKeys: KeyStore;
  readonly federationContacts: PendingContacts;
  readonly federationEdus: EduState;
  readonly federationIngress?: TransactionIngress;
  readonly deviceLists: DeviceListService;
  // The delivery worker — null until startFederationServices (federation
  // disabled, or an endpoint-test app).
  sender: Sender | null;
  readonly pushSender: PushSender;
  readonly media: MediaService;
  delayedEvents: DelayedEvents;
  readonly profileFanout?: {
    drain(localpart?: string): Promise<ProfileFanoutFailure[]>;
  };
  readonly replica?: ReplicaAccess;
  close(): Promise<void>;
};

/** Granted read dependencies are supplied by the node composition root. The
 * endpoint tree never reconstructs a home identity or reaches into a link owner. */
export type ReplicaAccess = {
  withPublicKeyRead?: import('./e2ee.ts').PublicKeyRead;
  rankedDirectoryPage?(
    offset: number,
    limit: number,
    signal?: AbortSignal,
  ): Promise<import('./server/directory-rank.ts').RankedDirectoryPage>;
  withCurrentScopes?<T>(
    read: (requireScope: (scope: string) => Promise<void>) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T>;
  requireReadScope(scope: string, allowAbsent?: boolean): Promise<void>;
  prepareReadRoomScope(
    roomId: string,
    allowAbsent?: boolean,
  ): Promise<ReplicaRoomAdmission>;
  requireScope(
    scope: string,
    allowAbsent?: boolean,
    signal?: AbortSignal,
  ): Promise<void>;
  prepareRoomScope(
    roomId: string,
    allowAbsent?: boolean,
    localUser?: string,
    signal?: AbortSignal,
  ): Promise<ReplicaRoomAdmission>;
  keyDocument(): Promise<KeyDoc>;
  publicRooms(): Promise<boolean>;
  passwordLogin?(): Promise<boolean>;
  keys: KeyStore;
  signer: Signer;
  deviceLists?(edus: EduState): Promise<DeviceListService | undefined>;
  pushSender?(
    recovery: (work: () => Promise<void>) => Promise<void>,
  ): Promise<PushSender | undefined>;
  delayedEvents?(tenant: Tenant): Promise<DelayedEvents | undefined>;
  localMediaCache?: MediaCache;
  openLocalMedia?(
    id: string,
  ): Promise<import('./media/cache.ts').OriginalLease | null>;
  wantMedia?(id: string, signal: AbortSignal): Promise<void>;
  sender?(): Promise<Sender | undefined>;
  releaseServices?(): Promise<void>;
  ingress?(deps: TransactionDeps): Promise<TransactionIngress>;
  profileFanout?(localpart?: string): Promise<ProfileFanoutFailure[]>;
};

let hooksInstalled = false;
let current: App | null = null;

export function prepareAppRecovery(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  installServerHooks();
}

/** The running app; throws before openApp (an endpoint without one is a
 * programming error, never a runtime state). */
export function theApp(): App {
  if (current === null) throw new Error('theApp: no app open');
  return current;
}

/** Open the store (all three schema providers) and the configured
 * server's tenant; install the server hooks once per process. One app
 * per process — a second openApp before closeApp throws. */
export async function openApp(storeConfig?: StoreConfig): Promise<App> {
  if (current !== null) throw new Error('openApp: an app is already open');
  // A facade must enter through explicit enrolled-node composition. Never let
  // selecting the role fall through to home identity genesis or home workers.
  if (config().server.role === 'facade') {
    throw new Error('facade requires enrolled node composition');
  }
  prepareAppRecovery();
  const store = await openStore(storeConfig ?? config().store, {
    schemas: { room: roomSchema, server: serverSchema, tenant: tenantSchema },
    beforeStartup: (store) =>
      bindRole(store, { role: 'home', server: serverName(), node: '' }),
  });
  const services: (() => void | Promise<void>)[] = [];
  const stopServices = () => drainResources(services.splice(0).reverse());
  try {
    services.push(subscribeStoreConfigReload(store));
    await assertRestoreReport(store);
    const server = await store.server();
    const tenant = await openTenant(store, serverName(), {
      create: true,
      ingress: homeSessionIngress(server, serverName()),
    });
    await recoverRoomWaits(store, tenant.serverName);
    await tenant.tx((tx) => tx.slidingSync.prune());
    const federationContacts = new PendingContacts(server);
    services.push(() => federationContacts.close());
    const media = new MediaService(server, tenant, store.capacity);
    services.push(() => media.close());
    const stopRuleMigration = await installRuleMigration(store, tenant);
    services.push(stopRuleMigration);
    const stopNotificationHistory = await startNotificationHistory(server);
    services.push(stopNotificationHistory);
    const federationEdus = eduState(server, tenant.serverName, store);
    const deviceLists = deviceListService(server, tenant, federationEdus);
    services.push(() => deviceLists.stop());
    const pushSender = await startPushSender({ store, tenant });
    services.push(() => pushSender.stop());
    const delayedEvents = new DelayedEvents({ store, tenant });
    services.push(() => delayedEvents.stop());
    const profileFanout = startProfileFanout({
      store,
      tenant,
      pollseconds: () => config().facade.pollseconds,
      prepareSigner: () => Promise.resolve(tenant.signer()),
      failed: (error) => console.error('profile fanout pending:', error),
    });
    services.push(() => profileFanout.close());
    const app: App = {
      store,
      server,
      tenant,
      federationKeys: homeVerificationKeys(
        server,
        tenant.signer(),
        tenant.publicB64,
      ),
      federationContacts,
      federationEdus,
      deviceLists,
      sender: null,
      pushSender,
      media,
      delayedEvents,
      profileFanout,
      close: async () => {
        const sender = app.sender;
        app.sender = null;
        await drainResources([
          () => store.drain(),
          () => sender?.stop(),
          stopServices,
          () => store.close(),
        ]);
      },
    };
    registerToDevice(app.federationEdus, tenant);
    const deactivation = startDeactivationWork({
      store,
      tenant,
      pollseconds: () => config().facade.pollseconds,
      prepareSigner: () => Promise.resolve(tenant.signer()),
      wake: (destination) => app.sender?.wake(destination),
      failed: (error) => console.error('account deactivation pending:', error),
    });
    services.push(() => deactivation.close());
    current = app;
    app.delayedEvents.wake();
    return app;
  } catch (error) {
    await drainResources([stopServices, () => store.close()], [error]);
    throw error;
  }
}

/** Bind already-enrolled tenant/store capabilities to the ordinary endpoint tree.
 * Only explicitly granted services are borrowed from the node lifecycle owner.
 * Others refuse even if an adapter accidentally bypasses route gates.
 */
export async function openReplicaApp(
  store: Store,
  tenant: Tenant,
  replica: ReplicaAccess,
  coldStart = false,
): Promise<App> {
  if (current !== null) {
    throw new Error('openReplicaApp: an app is already open');
  }
  if (config().server.role !== 'facade' || tenant.serverName !== serverName()) {
    throw new MatrixError(
      503,
      'M_UNAVAILABLE',
      'replica composition requires the granted facade tenant',
    );
  }
  const server = await store.server();
  // The node owner has provisioned this exact signer. Never manufacture or
  // automatically adopt a tenant identity at the public composition boundary.
  const [node] = await server.query(
    'SELECT server_name,key_id,public_key FROM facade_node WHERE singleton=1',
  );
  if (
    node?.server_name !== tenant.serverName || node.key_id !== tenant.keyId ||
    node.public_key !== tenant.publicB64
  ) {
    throw new MatrixError(
      503,
      'M_UNAVAILABLE',
      'replica signer does not match its node',
    );
  }
  // A replica's missing local room is incomplete knowledge, not evidence that
  // a logical-local user is not joined. Its directory owns readiness; the room
  // core receives only the knowledge contract, never the application singleton.
  setMembershipAdmission(
    store,
    (roomId, userId, allowAbsent) =>
      replica.prepareRoomScope(roomId, allowAbsent, userId),
  );
  setRestrictedKnowledge(store, async (roomId) => {
    try {
      // Allowed-room knowledge is scope authority, not authority over the
      // joining account: remote users can qualify through this evidence too.
      const scope = await replica.prepareRoomScope(roomId);
      return {
        knowledge: 'partial' as const,
        checkCurrent: scope.checkCurrent,
      };
    } catch (error) {
      if (error instanceof ReplicaCutPending) {
        return {
          knowledge: 'unavailable' as const,
          waitForReady: async (signal: AbortSignal) => {
            await replica.prepareRoomScope(roomId, false, undefined, signal);
          },
        };
      }
      if (
        error instanceof MatrixError &&
        (error.status === 404 || error.status === 503)
      ) return 'unavailable';
      throw error;
    }
  });
  prepareAppRecovery();
  const recovery = <T>(work: () => Promise<T>) =>
    coldStart && store.capacity ? store.capacity.duringStartup(work) : work();
  await recovery(() => recoverServer(store));
  const unavailable = (name: string): never => {
    throw new MatrixError(
      503,
      'M_UNAVAILABLE',
      name + ' service unavailable at this ingress',
    );
  };
  const federationContacts = new PendingContacts(server);
  let stopRuleMigration: (() => void) | undefined;
  let media: MediaService | undefined;
  try {
    const federationEdus = eduState(server, tenant.serverName, store);
    const deviceLists = await replica.deviceLists?.(federationEdus);
    const pushSender = await replica.pushSender?.(recovery);
    const grantedTenant: Tenant = {
      ...tenant,
      signer: (author) =>
        withRoomAdmission(
          replica.signer,
          tenant.signer(author).recordRoomAdmission,
        ),
    };
    if (replica.localMediaCache) {
      await recoverLocalUploads(grantedTenant, store.capacity);
      media = new MediaService(
        server,
        grantedTenant,
        store.capacity,
        replica.localMediaCache,
      );
    }
    stopRuleMigration = await recovery(() =>
      installRuleMigration(store, grantedTenant)
    );
    const delayedEvents = await replica.delayedEvents?.(grantedTenant);
    const app: App = {
      store,
      server,
      // Public clients may not recover the provisioned raw key by reaching
      // through the tenant. Link coordinators keep their own node identity.
      tenant: grantedTenant,
      federationKeys: replica.keys,
      federationContacts,
      federationEdus,
      get federationIngress() {
        return ingress;
      },
      sender: null,
      replica,
      profileFanout: replica.profileFanout
        ? { drain: replica.profileFanout }
        : undefined,
      get deviceLists() {
        return deviceLists ?? unavailable('device-lists');
      },
      get pushSender() {
        return pushSender ?? unavailable('push');
      },
      get media() {
        return media ?? unavailable('media');
      },
      get delayedEvents() {
        return delayedEvents ?? unavailable('delayed');
      },
      close: () =>
        drainResources([
          () => federationContacts.close(),
          () => media?.close(),
          () => stopRuleMigration?.(),
          () => store.close(),
        ]),
    };
    const ingress = await replica.ingress?.(transactionDependencies(app));
    app.sender = await replica.sender?.() ?? null;
    current = app;
    delayedEvents?.wake();
    return app;
  } catch (error) {
    await drainResources([
      () => stopRuleMigration?.(),
      () => federationContacts.close(),
      () => media?.close(),
      async () => {
        await replica.releaseServices?.();
      },
    ], [error]);
    throw error;
  }
}

/** The federation services of doltgres:main.ts's startSender() block:
 * the per-destination delivery worker on the outbox, fed by the EDU
 * queues and the reject-invite intent provider. Endpoints (5b) are not
 * part of this — no federation routes exist yet. */
export function startFederationServices(
  app: App,
  dispatch?: Dispatch,
  selectEdus?: SenderDeps['selectEdus'],
  recovery?: SenderDeps['recovery'],
  settlement?: SenderDeps['settlement'],
  transactionBytes?: SenderDeps['transactionBytes'],
): void {
  if (app.replica) {
    throw new MatrixError(
      503,
      'M_UNAVAILABLE',
      'home federation producers unavailable at this ingress',
    );
  }
  if (config().facade.nodes.length && !dispatch) {
    throw new Error(
      'enrolled federation requires its destination egress coordinator',
    );
  }
  app.deviceLists.start();
  const name = serverName();
  const signer = app.tenant.signer();
  let senderRef: Sender | null = null;
  const queues: EduQueues = eduQueues(
    (userId) => userId.endsWith(':' + name),
    (destination) => senderRef?.wake(destination),
  );
  const sender = startSender({
    store: app.store,
    signer,
    drainEdus: queues.drain,
    onDelivered: () => projectTenant(app.store, app.tenant.serverName),
    dispatch,
    selectEdus,
    recovery,
    settlement,
    transactionBytes,
  });
  senderRef = sender;
  const inviteDeps: InviteDeps = {
    store: app.store,
    server: app.server,
    signer,
    keys: productionKeyResolver(app.federationKeys),
    self: name,
    wake: (destination) => sender.wake(destination),
  };
  const intents = joinCleanupProvider(
    inviteDeps,
    inviteIntentProvider(inviteDeps),
  );
  sender.setIntentProvider(intents);
  void intents.review().then((rows) => {
    for (const row of rows) sender.wake(row.destination);
  }).catch((error) => console.error('intent startup scan:', error));
  const unwire = wireEphemeral(app.server, name, queues);
  app.sender = {
    ...sender,
    stop: async () => {
      await drainResources([unwire, () => sender.stop()]);
    },
  };
}

/** Close the running app (sender stopped, store closed) and forget it. */
export async function closeApp(): Promise<void> {
  const app = current;
  current = null;
  if (app !== null) await app.close();
}
