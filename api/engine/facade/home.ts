// Home-only connection manager. Pairing registry owns peers, configuration only
// selects node IDs. A stalled peer never serializes another peer's enrollment.
import type { App } from '#engine/app.ts';
import { config, configuredTlsProfile } from '#engine/config.ts';
import { subscribeConfigReload } from '#engine/config-reload.ts';
import {
  livePageLimits,
  scheduleDynamicInterval,
} from '#engine/dynamic-interval.ts';
import {
  proveRetainedMedia,
  readBoundCredential,
  readBoundDevice,
  readBoundDomain,
  readBoundMembership,
  readBoundToDevice,
} from '#engine/backup/home-archive.ts';
import { workerFailure } from '#engine/request-diagnostics.ts';
import { capabilities } from './capabilities.ts';
import { exportKeyRoster, refreshRetiredKeyDocument } from './control.ts';
import { buildSignedPeerRoster, savedPeerRoster } from './peer-roster.ts';
import { registerFacadeWorker } from './fleet.ts';
import { productionKeyResolver } from '#engine/federation/keyresolver.ts';
import { type JournalClient, openJournalClient } from './client.ts';
import {
  certificatePin,
  readProtectedFile,
  wizardPairingPath,
} from './identity.ts';
import { Journal, wasAppended } from './journal.ts';
import { enrollLink } from './link.ts';
import { Pairings } from './pairing.ts';
import { RoomReplicas, startRoomExports } from './replication.ts';
import { startPublicExports } from './public.ts';
import { startDirectoryExports } from './directory.ts';
import { HomeIngress } from './drain.ts';
import { HomeEgress, prepareHomeDeviceReset } from './home-egress.ts';
import { dispatchBatch } from '#engine/federation/sender.ts';
import { transactionDependencies } from '#engine/federation/dependencies.ts';
import {
  isRoamingStream,
  LINK_SUPPORTED,
  LinkError,
  object,
  RETAINED_REPLAY_READERS,
  ROAMING_CAPABILITY,
  type Stream,
  text,
} from './protocol.ts';
import { loadLinkTls } from './transport.ts';
import { startHomeLinkWorker } from './worker.ts';
import {
  AccountSnapshots,
  exportAccountAuth,
  startAccountExports,
} from './accounts.ts';
import { exportOwnerControl } from './ownership.ts';
import { DomainOperations } from './domain.ts';
import { DeviceOperations, isKeyStream } from './devices.ts';
import { isToDeviceStream, ToDeviceOperations } from './todevice.ts';
import { MembershipOperations, startMembershipExports } from './membership.ts';
import { ActivityExchange } from './activity.ts';
import { HomeMediaCopies } from './media-copy.ts';
import {
  reconcileMediaCopies,
  reconcileRetainedMedia,
} from './media-replay.ts';
import { HomeMediaWants } from './media-wants.ts';
import { RoamingCuts } from './roaming.ts';
import {
  dispatchRoamingWake,
  HomeLinkHealth,
  RoamingRuntime,
} from './roaming-runtime.ts';
import { canActivateRoaming, type Hello } from './client.ts';
import { ReplicaReadiness } from './readiness.ts';
import { ROAMING_READY_CAPABILITY } from './protocol.ts';
import { ManagedTls, type ManagedTlsPolicy } from '#engine/tls/custody.ts';
import { managedTlsPolicy as policyFor } from '#engine/tls/certificates.ts';
import { distinctLanLink } from '#engine/tls/lan-policy.ts';
import { HomeAcme, type HomeAcmeTesting } from '#engine/tls/acme.ts';
import {
  homeRestoreReconcilePending,
  observeRestoredPeerHello,
  readConfirmedPeerGeneration,
  recordConfirmedPeerGeneration,
} from './restore-fence.ts';

/** Use the issuer's actual grant. Before a grant is ready for ACME, expose
 * an active pairing for key staging, never a retired slot as fleet owner. */
export function sharedTlsObservation<
  T extends { node: string; pairing?: { id: string; state: string } },
>(
  nodes: readonly T[],
  selected?: { node: string; pairingId: string },
): T | undefined {
  const active = nodes.find((item) =>
    item.pairing?.state === 'paired' &&
    (!selected ||
      (item.node === selected.node && item.pairing.id === selected.pairingId))
  );
  if (selected && !active) {
    throw new LinkError(
      'TLS_AUTHORITY_CHANGED',
      'managed TLS pairing changed during inspection',
      409,
    );
  }
  return active;
}

export async function startHomeLinks(
  app: App,
  apply: (peer: string, stream: Stream) => Promise<boolean> = () =>
    Promise.resolve(false),
  managedTlsPolicy?: ManagedTlsPolicy,
  restoreIngress?: (
    pairing: string,
  ) => Pick<
    ConstructorParameters<typeof HomeIngress>[1],
    | 'readRetainedIngress'
    | 'readRetainedDeviceView'
    | 'readRetainedDeviceRouting'
  >,
  managedAcmeTesting?: HomeAcmeTesting,
  fleetChanged?: () => void,
) {
  const settings = config().facade;
  const media = new HomeMediaCopies(app.tenant, config().media.root);
  const wants = new HomeMediaWants(app.tenant, config().media.root);
  const limits = livePageLimits();
  if (!capabilities(config().server.role).service('link-client')) {
    throw new LinkError(
      'LINK_IDENTITY_MISMATCH',
      'facade cannot initiate a link',
      403,
    );
  }
  await refreshRetiredKeyDocument(
    app.server,
    app.tenant.signer(),
    app.tenant.publicB64,
  );
  if (!settings.nodes.length) {
    if (
      (await app.server.query('SELECT 1 FROM facade_egress_routes LIMIT 1'))
        .length
    ) {
      throw new LinkError(
        'LINK_UNAVAILABLE',
        'retained destination egress ownership requires its configured link',
        503,
      );
    }
    return {
      dispatch: undefined,
      selectEdus: undefined,
      recovery: undefined,
      currentTls: undefined,
      close: () => Promise.resolve(),
    };
  }
  const tls = await loadLinkTls(settings);
  const pairings = new Pairings(
    app.server,
    app.tenant.signer(),
    app.tenant.publicB64,
    certificatePin(tls.cert),
  );
  const profile = configuredTlsProfile();
  const policy = managedTlsPolicy ?? (profile && policyFor(profile));
  const managedTls = policy && await ManagedTls.open({
    ...policy,
    role: 'home',
    configuredNodes: settings.nodes,
    db: app.server,
    pairings,
    storeDir: config().store.dir,
  });
  const optIn = settings.phase === 'f2' && settings.nodes.length === 1 &&
    !!config().lanhttps.bind;
  const readers = [
    ...LINK_SUPPORTED,
    ...(restoreIngress ? RETAINED_REPLAY_READERS : []),
  ].filter((entry) =>
    (settings.phase === 'f2' || entry.type !== ROAMING_CAPABILITY.type) &&
    (optIn || entry !== ROAMING_READY_CAPABILITY)
  );
  const journal = new Journal(app.server, readers);
  const controller = new AbortController();
  const exchanges = new Map<string, { at?: number; failed?: boolean }>();
  const workers = new Map<string, ReturnType<typeof startHomeLinkWorker>>();
  const exports = new Map<string, ReturnType<typeof startRoomExports>>();
  const publicExports = new Map<
    string,
    ReturnType<typeof startPublicExports>
  >();
  const jobs = new Map<string, Promise<void>>();
  const authExports = new Map<string, ReturnType<typeof startAccountExports>>();
  const keyExports = new Map<string, ReturnType<typeof startAccountExports>>();
  const toDeviceExports = new Map<
    string,
    ReturnType<typeof startAccountExports>
  >();
  const accounts = new AccountSnapshots(app.store, app.tenant, pairings);
  const membershipExports = new Map<
    string,
    ReturnType<typeof startAccountExports>
  >();
  const memberships = new MembershipOperations(app.store, app.tenant, pairings);
  const domains = new DomainOperations(app.store, app.tenant, pairings);
  const devices = new DeviceOperations(app.store, app.tenant, pairings);
  const roaming = new RoamingCuts(app.store, app.tenant, pairings);
  function wakeRoamingSettlement(streams: readonly Stream[]) {
    workers.get(streams[0].incarnation)?.wake(streams);
  }
  const roamingHealth = new HomeLinkHealth();
  const roamingReadiness = new ReplicaReadiness(roamingHealth);
  let liveRoaming: RoamingRuntime | undefined;
  async function closeWorker(id: string) {
    roamingHealth.setHealthy(id, false);
    await workers.get(id)?.close();
    workers.delete(id);
  }
  const toDevice = new ToDeviceOperations(app.store, app.tenant, pairings);
  const roomReplicas = new RoomReplicas(
    app.store,
    pairings,
    app.tenant.serverName,
    productionKeyResolver(app.federationKeys),
    restoreIngress
      ? function archiveConfig() {
        return config().store;
      }
      : undefined,
  );
  const collectKeySignature = async (
    keyId: string,
    document: import('#engine/federation/keys.ts').KeyDoc,
  ) => {
    for (const binding of await pairings.status()) {
      if (binding.state !== 'paired') continue;
      const connection = await pairings.connection(binding.id);
      if (connection.grant?.body.transcript.body.key.keyId !== keyId) continue;
      const client = await openJournalClient(
        pairings,
        binding.id,
        tls,
        readers,
      );
      return await client.signKeyDocument(document, controller.signal);
    }
    throw new LinkError(
      'LINK_UNAVAILABLE',
      'approved facade signing link unavailable',
      503,
    );
  };
  const directoryExports = new Map<
    string,
    ReturnType<typeof startDirectoryExports>
  >();
  const clients = new Map<string, JournalClient>();
  const multiTls = managedTls && settings.nodes.length >= 2
    ? managedTls
    : undefined;
  const onlineTls = () =>
    new Set(
      [...workers].filter(([, worker]) => worker.linkReady()).map(([id]) => id),
    );
  const selectHomeAcmeGrant = async () => {
    if (!multiTls || !sharedThumbprint) return;
    const rows = await pairings.status();
    for (const node of settings.nodes) {
      const row = rows.find((item) =>
        item.node === node && item.state === 'paired'
      );
      if (
        !row || !await multiTls.homeNodeReady(row.id, sharedThumbprint)
      ) continue;
      const { grant } = await pairings.connection(row.id);
      if (grant) return { node, pairingId: row.id, grant };
    }
  };
  const homeAcme = multiTls && profile
    ? await HomeAcme.open({
      db: app.server,
      storeDir: config().store.dir,
      profile,
      testing: managedAcmeTesting,
      authority: async () => {
        if (
          !sharedThumbprint ||
          !await multiTls.homeMultiReady(sharedThumbprint, onlineTls())
        ) return;
        const selected = await selectHomeAcmeGrant();
        if (selected) {
          return { custody: multiTls, grant: selected.grant, pairings };
        }
      },
    })
    : undefined;
  const sharedThumbprint: string | undefined = homeAcme &&
    await homeAcme.homeThumbprint();
  async function prepareDeviceReset(
    pairing: string,
    user: string,
    ids: readonly number[],
    destination: string,
  ) {
    if (settings.phase !== 'f2') return null;
    const reset = await prepareHomeDeviceReset(
      app.store,
      app.tenant,
      user,
      ids,
      destination,
    );
    if (reset) keyExports.get(pairing)?.wake();
    return reset;
  }
  const egress = new HomeEgress(
    app.server,
    pairings,
    journal,
    settings.nodes,
    () => config().facade.outbound as 'direct' | 'facade',
    (envelope) => dispatchBatch(app.server, app.tenant.signer(), envelope),
    function wakeEgress(_peer, streams) {
      // Both egress records are from the frozen route's one pairing.
      workers.get(streams[0].incarnation)?.wake(streams);
    },
    (pairing) => clients.get(pairing)?.egressNeverGranted === true,
    prepareDeviceReset,
    (destination) => app.sender?.wake(destination),
    (_node, pairing) => workers.get(pairing)?.linkReady() ?? false,
  );
  const failed = (node: string, error: unknown) => {
    if (!controller.signal.aborted) {
      workerFailure({
        owner: 'facade link',
        server: app.tenant.serverName,
        peer: node,
      }, error);
    }
  };
  async function reconcile(id: string, node: string) {
    const peer = await pairings.connection(id);
    if (peer.state === 'paired' && workers.has(id)) {
      if (settings.phase === 'f2') {
        await exportOwnerControl(app.store, app.tenant, pairings, id);
      }
      await exportKeyRoster(
        app.store,
        app.tenant,
        node,
        id,
        collectKeySignature,
        undefined,
        (error) => failed(node, error),
      );
      exports.get(id)?.wake();
      publicExports.get(id)?.wake();
      directoryExports.get(id)?.wake();
      authExports.get(id)?.wake();
      keyExports.get(id)?.wake();
      toDeviceExports.get(id)?.wake();
      membershipExports.get(id)?.wake();
      return;
    }
    await exports.get(id)?.close();
    exports.delete(id);
    await publicExports.get(id)?.close();
    publicExports.delete(id);
    await directoryExports.get(id)?.close();
    directoryExports.delete(id);
    await authExports.get(id)?.close();
    authExports.delete(id);
    await keyExports.get(id)?.close();
    keyExports.delete(id);
    await toDeviceExports.get(id)?.close();
    toDeviceExports.delete(id);
    await membershipExports.get(id)?.close();
    membershipExports.delete(id);
    await closeWorker(id);
    clients.delete(id);
    if (liveRoaming?.pairing === id) {
      liveRoaming.close();
      liveRoaming = undefined;
    }
    let secret: string | undefined;
    if (peer.state !== 'revoked' && !peer.grant && !peer.transcript) {
      secret = await enrollmentSecret(
        config().store.dir,
        settings.pairfile,
        id,
      );
    }
    await enrollLink(pairings, id, tls, secret, controller.signal);
    if (peer.state === 'revoked') await managedTls?.retired();
    if (peer.state === 'revoked' || controller.signal.aborted) return;
    await exportKeyRoster(
      app.store,
      app.tenant,
      node,
      id,
      collectKeySignature,
      undefined,
      (error) => failed(node, error),
    );
    const client = await openJournalClient(pairings, id, tls, readers, {
      roster: async () => {
        const [control] = await app.server.query(
          'SELECT revision FROM facade_control WHERE singleton=1',
        );
        const held = await savedPeerRoster(app.server);
        return held && held.revision === Number(control?.revision)
          ? held
          : await buildSignedPeerRoster(app.server, app.tenant.signer());
      },
      read: () => readConfirmedPeerGeneration(app.server, id),
      record: (generation) =>
        app.server.tx(async (conn) => {
          await recordConfirmedPeerGeneration(conn, id, generation);
        }),
    });
    if (controller.signal.aborted) return;
    if (settings.phase === 'f2') {
      await exportOwnerControl(app.store, app.tenant, pairings, id);
    }
    const ingress = new HomeIngress(app.server, {
      ...restoreIngress?.(id),
      peer: node,
      pairing: id,
      pairings,
      transaction: transactionDependencies(app),
      toDevice: (origin, raw, receipt) =>
        toDevice.ingress(origin, raw, receipt, id),
      routeRetainedDevice: restoreIngress &&
        ((origin, raw, view, routing) =>
          toDevice.ingress(origin, raw, undefined, id, view, routing)),
    });
    clients.set(id, client);
    const pairRoaming = optIn
      ? new RoamingRuntime(app.store, app.tenant, pairings, id, node, {
        journal,
        readiness: roamingReadiness,
        connected: () => roamingHealth.canDeliver(id),
        wake: (streams) =>
          dispatchRoamingWake(
            streams,
            () => workers.get(id)?.wakeRoaming(),
            (pending) => workers.get(id)?.wake(pending),
            'home',
          ),
        failed: (error) => failed(node, error),
        peerReceiptHead: async (stream, received) =>
          (await client.pull(stream, received.sequence)).head,
      })
      : undefined;
    liveRoaming = pairRoaming;
    if (!await homeRestoreReconcilePending(app.server)) {
      await pairRoaming?.refresh();
    }
    async function observeHello(hello: Hello) {
      const wasPending = await homeRestoreReconcilePending(app.server);
      if (wasPending) {
        await observeRestoredPeerHello(
          app.server,
          id,
          hello.revision,
          hello.authorityGeneration ?? 0,
          await app.store.tenant(app.tenant.serverName),
          hello.wireRanges,
        );
      }
      const stillPending = await homeRestoreReconcilePending(app.server);
      if (wasPending && !stillPending) {
        await pairRoaming?.refresh();
      }
      pairRoaming?.hello(!stillPending && canActivateRoaming(hello));
    }
    workers.set(
      id,
      startHomeLinkWorker({
        client,
        journal,
        tenantDeferredResults: restoreIngress && settings.phase === 'f2'
          ? await app.store.tenant(app.tenant.serverName)
          : undefined,
        prepareRetainedExports: restoreIngress && settings.phase === 'f2'
          ? function exportRetiredCustody() {
            return egress.exportCustodyCut(node, id);
          }
          : undefined,
        exchangeTls: managedTls &&
          (async (profile, signal) => {
            try {
              await managedTls.reconcile(
                client,
                profile,
                signal,
                sharedThumbprint,
              );
              exchanges.set(id, { at: Date.now() });
            } catch (error) {
              if (!signal.aborted) {
                exchanges.set(id, { at: exchanges.get(id)?.at, failed: true });
              }
              throw error;
            }
          }),
        activity: settings.phase === 'f2'
          ? new ActivityExchange(app.store, app.tenant, pairings)
          : undefined,
        limits,
        deliverMedia: settings.phase === 'f2'
          ? (signal) =>
            wants.reconcile(
              (route, fields, signal) =>
                client.pushMedia(route, fields, signal),
              limits,
              (error) => failed(node, error),
              signal,
            )
          : undefined,
        copyMedia: settings.phase === 'f2'
          ? function copyFacadeMedia(signal) {
            const pull = client.pullMedia.bind(client);
            const report = (error: unknown) => failed(node, error);
            return reconcileMediaCopies(
              function copyOrdinary() {
                return media.reconcile(node, pull, limits, report, signal);
              },
              async function copyRetained() {
                if (!restoreIngress || !client.retainedReplay) return;
                const { grant } = await pairings.connection(id);
                if (!grant) return;
                await reconcileRetainedMedia(
                  media,
                  app.tenant.serverName,
                  node,
                  id,
                  (offer) =>
                    proveRetainedMedia(config().store, app.store, grant, offer),
                  pull,
                  limits,
                  report,
                  signal,
                );
              },
              report,
              signal,
            );
          }
          : undefined,
        // The configuration owner already validates this enum at load.
        notify: settings.notify as 'websocket' | 'sse' | 'poll',
        pollseconds: () => config().facade.pollseconds,
        reconnectmaxseconds: () => config().facade.reconnectmaxseconds,
        observeHello,
        fleet: registerFacadeWorker(app.server, client.peer, fleetChanged),
        observeHealth: (healthy) => roamingHealth.setHealthy(id, healthy),
        verifyRoaming: settings.phase === 'f2'
          ? (records) => roaming.verify(id, records)
          : undefined,
        roamingDeviceSelection: pairRoaming &&
          ((stream) => pairRoaming.deviceSelection(stream)),
        publishRoaming: settings.phase === 'f2'
          ? (changed) =>
            pairRoaming?.publish(changed) ?? roaming.publish(id, changed)
          : undefined,
        apply: (stream) =>
          restoreIngress && settings.phase === 'f2' &&
            stream.stream.startsWith('retained-egress:')
            ? egress.applyLocalCustody(journal, stream, node, id)
            : stream.stream.startsWith('ingress:')
            ? ingress.apply(journal, stream)
            : settings.phase === 'f2' && stream.stream.startsWith('authority:')
            ? accounts.applyFromFacade(
              journal,
              id,
              stream,
              restoreIngress && function readRetiredCredential(claim, input) {
                return readBoundCredential(
                  config().store,
                  app.store,
                  id,
                  app.tenant.serverName,
                  claim,
                  input,
                );
              },
            )
            : settings.phase === 'f2' && stream.stream.startsWith('domain:')
            ? domains.apply(
              journal,
              stream,
              id,
              restoreIngress && function readRetiredDomain(claim, operation) {
                return readBoundDomain(
                  config().store,
                  app.store,
                  id,
                  app.tenant.serverName,
                  claim,
                  operation,
                );
              },
            )
            : settings.phase === 'f2' && isKeyStream(stream)
            ? devices.apply(
              journal,
              stream,
              id,
              restoreIngress &&
                function readRetiredDevice(claim, locator) {
                  return readBoundDevice(
                    config().store,
                    app.store,
                    id,
                    app.tenant.serverName,
                    claim,
                    locator,
                  );
                },
            )
            : settings.phase === 'f2' && isRoamingStream(stream)
            ? pairRoaming?.apply(stream) ??
              roaming.apply(journal, stream, id, wakeRoamingSettlement)
            : settings.phase === 'f2' && isToDeviceStream(stream)
            ? toDevice.apply(
              journal,
              stream,
              id,
              restoreIngress &&
                function readRetiredToDevice(claim, locator) {
                  return readBoundToDevice(
                    config().store,
                    app.store,
                    id,
                    app.tenant.serverName,
                    claim,
                    locator,
                  );
                },
            )
            : settings.phase === 'f2' && stream.stream.startsWith('membership:')
            ? memberships.apply(
              journal,
              stream,
              productionKeyResolver(app.federationKeys),
              id,
              restoreIngress &&
                function readRetiredMembership(claim, kind, operation) {
                  return readBoundMembership(
                    config().store,
                    app.store,
                    id,
                    app.tenant.serverName,
                    claim,
                    kind,
                    operation,
                  );
                },
            )
            : settings.phase === 'f2' && stream.stream.startsWith('room:')
            ? roomReplicas.apply(journal, stream, id)
            : apply(node, stream),
        failed: (error) => failed(node, error),
        acknowledged: (stream) => {
          if (pairRoaming?.needsAuthWake(stream.stream)) {
            workers.get(id)?.wakeRoaming();
          }
          if (isRoamingStream(stream)) {
            roamingReadiness.applied(id, stream.stream);
            workers.get(id)?.wake();
          }
          if (stream.stream.startsWith('egress:')) {
            const destination = stream.stream.slice('egress:'.length);
            app.sender?.wake(destination);
            if (restoreIngress && settings.phase === 'f2') {
              workers.get(id)?.wake([{
                source: node,
                incarnation: client.peer.incarnation,
                stream: 'retained-egress:' + destination,
              }]);
            }
          }
        },
      }),
    );
    const rooms = startRoomExports({
      store: app.store,
      self: app.tenant.serverName,
      peer: node,
      pairing: id,
      version: settings.phase === 'f2' ? 2 : 1,
      changed: (streams) => workers.get(id)?.wake(streams),
      failed: (error) => failed(node, error),
    });
    exports.set(id, rooms);
    rooms.wake();
    const users = startPublicExports({
      store: app.store,
      tenant: app.tenant,
      peer: node,
      pairing: id,
      changed: (streams) => workers.get(id)?.wake(streams),
      failed: (error) => failed(node, error),
    });
    publicExports.set(id, users);
    users.wake();
    const directory = startDirectoryExports({
      store: app.store,
      tenant: app.tenant,
      peer: node,
      pairing: id,
      version: settings.phase === 'f2' ? 2 : 1,
      changed: (streams) => workers.get(id)?.wake(streams),
      failed: (error) => failed(node, error),
    });
    directoryExports.set(id, directory);
    directory.wake();
    if (settings.phase === 'f2') {
      authExports.set(
        id,
        startAccountExports({
          store: app.store,
          tenant: app.tenant,
          pollseconds: () => config().facade.pollseconds,
          users: () => app.tenant.tx((tx) => tx.publicReplica.users()),
          emit: async (localpart) => {
            const live = config().facade;
            const refreshMs = live.authmaxstalehours > 0
              ? Math.max(1000, Math.floor(live.authmaxstalehours * 3600000 / 2))
              : Number.POSITIVE_INFINITY;
            const auth = await exportAccountAuth(
              app.store,
              app.tenant,
              pairings,
              id,
              localpart,
              live.replicatecredentials,
              undefined,
              refreshMs,
            );
            // Domain progress is independent of auth freshness and can become
            // available after hello or after a domain-only change.
            const reader = client.domainReaderVersion;
            const records = reader === undefined
              ? []
              : await domains.bootstrap(localpart, id, reader);
            if (auth) records.unshift(auth);
            return records;
          },
          changed: (streams) => workers.get(id)?.wake(streams),
          failed: (error) => failed(node, error),
        }),
      );
      // Keys and account-data/receipt recovery have independent progress. A
      // failed domain export cannot hold a verified key or revocation suffix.
      keyExports.set(
        id,
        startAccountExports({
          store: app.store,
          tenant: app.tenant,
          pollseconds: () => config().facade.pollseconds,
          users: () => app.tenant.tx((tx) => tx.publicReplica.users()),
          emit: async (localpart) => {
            const records = await devices.exportChanges(
              localpart,
              id,
              client.deviceFallback,
            );
            return [...records, ...await devices.bootstrap(localpart, id)];
          },
          changed: (streams) => workers.get(id)?.wake(streams),
          failed: (error) => failed(node, error),
        }),
      );
      toDeviceExports.set(
        id,
        startAccountExports({
          store: app.store,
          tenant: app.tenant,
          pollseconds: () => config().facade.pollseconds,
          users: () => app.tenant.tx((tx) => tx.publicReplica.users()),
          emit: (localpart) =>
            toDevice.export(localpart, id, client.retainedReplay),
          changed: (streams) => workers.get(id)?.wake(streams),
          failed: (error) => failed(node, error),
        }),
      );
      const bootstrapped = new Set<string>();
      membershipExports.set(
        id,
        startMembershipExports({
          store: app.store,
          server: app.server,
          tenant: app.tenant,
          pollseconds: () => config().facade.pollseconds,
          users: () => app.tenant.tx((tx) => tx.publicReplica.users()),
          emit: async function exportMembership(localpart) {
            const { records, updated } = await memberships
              .bootstrapWithCompletion(localpart, id);
            // Directory completeness also depends on the durable empty inventory.
            if (
              updated || !bootstrapped.has(localpart) ||
              records.some(wasAppended)
            ) {
              bootstrapped.add(localpart);
              directoryExports.get(id)?.wake();
            }
            return records;
          },
          changed: (streams) => workers.get(id)?.wake(streams),
          failed: (error) => failed(node, error),
        }),
      );
    }
  }
  let scanning: Promise<void> | undefined;
  const scan = () =>
    scanning ??= (async () => {
      try {
        await refreshRetiredKeyDocument(
          app.server,
          app.tenant.signer(),
          app.tenant.publicB64,
        );
        for (const peer of await pairings.status()) {
          if (controller.signal.aborted) break;
          if (!settings.nodes.includes(peer.node) || jobs.has(peer.id)) {
            continue;
          }
          const job = reconcile(peer.id, peer.node).catch((error) =>
            failed(peer.node, error)
          );
          jobs.set(peer.id, job);
          void job.finally(() => jobs.delete(peer.id));
        }
      } catch (error) {
        failed('registry', error);
      } finally {
        scanning = undefined;
      }
    })();
  const timer = scheduleDynamicInterval(
    () => void scan(),
    () => config().facade.pollseconds * 1000,
    { reloadOn: ['facade.pollseconds'] },
  );
  const stopReload = subscribeConfigReload(function onHomeLinkConfigReload(
    result,
  ) {
    if (!result.ok) return;
    if (
      result.changedLive.includes('facade.replicatecredentials') ||
      result.changedLive.includes('facade.authmaxstalehours')
    ) {
      for (const accounts of authExports.values()) accounts.wake();
    }
  });
  await scan();
  homeAcme?.start((status) => {
    if (status.state === 'published') {
      for (const worker of workers.values()) worker.wake();
    } else if (status.state === 'paused') {
      console.warn(`home ACME: issuance paused (${status.problem})`);
    }
  });
  let closed: Promise<void> | undefined;
  const selectedTlsPairing = async (node = settings.nodes[0]) => {
    const rows = (await pairings.status()).filter((row) => row.node === node);
    return rows.find(({ state }) => state === 'paired') ??
      rows.find(({ state }) => state !== 'revoked') ?? rows[0];
  };
  async function currentTls() {
    if (!managedTls || profile?.environment !== 'production') return;
    for (const node of settings.nodes) {
      const chosen = await selectedTlsPairing(node);
      if (chosen?.state !== 'paired') continue;
      const { grant } = await pairings.connection(chosen.id);
      if (
        !grant ||
        !distinctLanLink(grant.body.transcript.body.context.url, profile.name)
      ) continue;
      if (multiTls && !(await managedTls.inventory(grant)).leaf) continue;
      return { custody: managedTls, grant, pairings };
    }
  }
  async function observeTlsNode(node: string) {
    if (!managedTls) return { node };
    const chosen = await selectedTlsPairing(node);
    if (!chosen) return { node };
    const { id, state } = chosen;
    const pairing = { id, state };
    if (state !== 'paired') return { node, pairing };
    const exchange = exchanges.get(id);
    try {
      const { grant } = await pairings.connection(id);
      if (!grant) return { node };
      return {
        node,
        pairing,
        linkReady: workers.get(id)?.linkReady(),
        lastExchange: exchange?.at,
        error: exchange?.failed ? 'link' as const : undefined,
        inventory: await managedTls.inventory(grant),
      };
    } catch (error) {
      if (
        error instanceof LinkError && error.code === 'TLS_AUTHORITY_CHANGED'
      ) return { node };
      return { node, pairing, error: 'bindingOrStorage' as const };
    }
  }
  return {
    dispatch: egress.dispatch.bind(egress),
    selectEdus: egress.selectEdus.bind(egress),
    recovery: restoreIngress && settings.phase === 'f2'
      ? egress.delivery(config().store, app.store, app.tenant.serverName)
        .recovery
      : undefined,
    currentTls,
    rotateTls: managedTls && (async () => {
      let chosen = await selectedTlsPairing();
      if (multiTls && chosen?.state !== 'paired') {
        for (const node of settings.nodes.slice(1)) {
          const candidate = await selectedTlsPairing(node);
          if (candidate?.state === 'paired') {
            chosen = candidate;
            break;
          }
        }
      }
      if (chosen?.state !== 'paired') {
        throw new LinkError(
          'TLS_AUTHORITY_CHANGED',
          'managed TLS requires an active pairing',
          409,
        );
      }
      const intent = await managedTls.rotate(chosen.id, controller.signal);
      if (multiTls) { for (const worker of workers.values()) worker.wake(); }
      else workers.get(chosen.id)?.wake();
      return intent;
    }),
    tlsStatus: managedTls && (async () => {
      if (!multiTls) return await observeTlsNode(settings.nodes[0]);
      const nodes: Awaited<ReturnType<typeof observeTlsNode>>[] = [];
      for (const node of settings.nodes) nodes.push(await observeTlsNode(node));
      const selected = await selectHomeAcmeGrant();
      const observed = sharedTlsObservation(nodes, selected);
      const schedule = homeAcme && selected
        ? await homeAcme.operatorStatus(
          selected.grant,
          pairings,
          (observed && 'inventory' in observed
            ? observed.inventory?.leaf
            : undefined) ?? null,
        )
        : undefined;
      return { ...observed, nodes, schedule };
    }),
    close() {
      return closed ??= (async () => {
        stopReload();
        timer.close();
        controller.abort();
        liveRoaming?.close();
        roamingReadiness.close();
        await homeAcme?.close();
        await scanning;
        await Promise.all(jobs.values());
        await Promise.all(
          [...authExports.values()].map((accounts) => accounts.close()),
        );
        await Promise.all(
          [...keyExports.values()].map((keys) => keys.close()),
        );
        await Promise.all(
          [...toDeviceExports.values()].map((deliveries) => deliveries.close()),
        );
        await Promise.all(
          [...membershipExports.values()].map((memberships) =>
            memberships.close()
          ),
        );
        await Promise.all([...exports.values()].map((rooms) => rooms.close()));
        await Promise.all(
          [...publicExports.values()].map((users) => users.close()),
        );
        await Promise.all(
          [...directoryExports.values()].map((directory) => directory.close()),
        );
        await Promise.all([...workers.keys()].map(closeWorker));
      })();
    },
  };
}

async function enrollmentSecret(
  storeDir: string,
  configured: string,
  id: string,
) {
  // A Home can generate several codes before its first restart. The configured
  // file points to the latest; the registry ID selects the other wizard files.
  let data: string | undefined;
  if (/^[a-f0-9-]{36}$/.test(id)) {
    try {
      data = await readProtectedFile(wizardPairingPath(storeDir, id));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  if (data === undefined) {
    if (!configured) {
      throw new LinkError(
        'LINK_UNPAIRED',
        'pending enrollment needs its protected bundle',
        503,
      );
    }
    data = await readProtectedFile(configured);
  }
  const bundle = object(JSON.parse(data));
  if (bundle.id !== id) {
    throw new LinkError(
      'LINK_IDENTITY_MISMATCH',
      'configured bundle belongs to another pairing',
      403,
    );
  }
  return text(bundle.secret);
}
