import { dirname, join } from '@std/path';
import { appPort, config, ConfigError, loadedConfig } from '#engine/config.ts';
import { startConfigWatcher } from '#engine/config-watch.ts';
import { subscribeConfigReload } from '#engine/config-reload.ts';
import {
  type App,
  closeApp,
  openApp,
  startFederationServices,
} from '#engine/app.ts';
import {
  listBlocks,
  listPeers,
  listPending,
} from '#engine/federation/peers.ts';
import { pathfinder } from '@pathfinder/pathfinder';
import { resolveMatrixRoutesPath } from '#engine/runtime-paths.ts';
import { mediaRoot } from '#engine/media.ts';
import { startAdmin } from '#root/api/admin/index.ts';
import { startAdminHttp } from '#root/api/admin-http/listener.ts';
import metadata from '#root/deno.json' with { type: 'json' };
import { ServerLifetime } from '#root/api/server-lifetime.ts';
import { startFacade } from '#root/api/facade.ts';
import {
  formatBrowserUrl,
  needsInitialSetup,
  runSetupMode,
} from '#root/api/setup/index.ts';
import { startHomeLinks } from '#engine/facade/home.ts';
import { boundIngressReaders } from '#engine/backup/home-archive.ts';
import {
  AutomatedBackupRuntime,
  type CaptureItem,
  type CaptureSource,
} from '#engine/backup/automated/runtime.ts';
import { BackupStateStore } from '#engine/backup/automated/state.ts';
import { LiveLogArchiveSession } from '#engine/backup/automated/log-archive.ts';
import {
  captureManagedHttps,
  mergeManagedHttpsCaptures,
} from '#engine/backup/automated/managed-https.ts';
import {
  observeHomeLanTls,
  startHomeLanHttps,
} from '#root/api/home-lan-https.ts';

const CAPTURE_CHUNK_BYTES = 4 * 1024 * 1024;

async function readCaptureChunk(
  path: string,
  offset: number,
  length: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  signal.throwIfAborted();
  if (length === 0) return new Uint8Array();
  const file = await Deno.open(path, { read: true });
  try {
    await file.seek(offset, Deno.SeekMode.Start);
    const bytes = new Uint8Array(length);
    let read = 0;
    while (read < length) {
      signal.throwIfAborted();
      const count = await file.read(bytes.subarray(read));
      if (count === null) {
        throw new Error('capture file ended before its snapshotted size');
      }
      read += count;
    }
    signal.throwIfAborted();
    return bytes;
  } finally {
    file.close();
  }
}

function storeCapture(
  app: App,
  stateDir: string,
  liveArchive: LiveLogArchiveSession | null,
): CaptureSource {
  if (liveArchive !== null) {
    return liveArchive.createCaptureSource(app.store, { stateDir });
  }
  return async function capture({ signal, cutAt, includeManagedHttpsKeys }) {
    signal.throwIfAborted();
    const stage = await Deno.makeTempDir({
      dir: stateDir,
      prefix: '.capture-',
    });
    let retained = false;
    try {
      const managedStageDir = join(stage, 'managed-https');
      // Capture canonical managed-tls material across both sides of the store
      // snapshot cut so keys rotated during capture are never missing from the
      // backup point that references them.
      const managedBefore = await captureManagedHttps({
        storeDir: app.store.directory,
        includeManagedHttpsKeys,
        signal,
        stageDir: managedStageDir,
      });
      const snapshotRoot = join(stage, 'store');
      const snapshot = await app.store.snapshot(snapshotRoot);
      const items: CaptureItem[] = [];
      for (const file of snapshot.files) {
        signal.throwIfAborted();
        const sourcePath = join(snapshotRoot, file.path);
        const size = (await Deno.stat(sourcePath)).size;
        const chunkCount = Math.max(
          1,
          Math.ceil(size / CAPTURE_CHUNK_BYTES),
        );
        const scope = file.id === null ? file.kind : `${file.kind}/${file.id}`;
        for (let chunk = 0; chunk < chunkCount; chunk++) {
          const offset = chunk * CAPTURE_CHUNK_BYTES;
          const length = Math.min(CAPTURE_CHUNK_BYTES, size - offset);
          // Ordered fragments keep every manifest path unique for large files.
          const suffix = chunkCount === 1 ? '' : `#chunk=${chunk}`;
          items.push({
            path: `store/${file.path}${suffix}`,
            scope,
            readPlaintext: () =>
              readCaptureChunk(sourcePath, offset, length, signal),
          });
        }
      }
      const managedAfter = await captureManagedHttps({
        storeDir: app.store.directory,
        includeManagedHttpsKeys,
        signal,
        stageDir: managedStageDir,
      });
      const managedHttps = mergeManagedHttpsCaptures(
        managedBefore,
        managedAfter,
      );
      items.push(...managedHttps.items);
      signal.throwIfAborted();
      retained = true;
      return {
        cutAt,
        items,
        counts: {
          rooms: snapshot.files.filter((file) => file.kind === 'rooms').length,
          accounts: snapshot.files.filter((file) => file.kind === 'tenants')
            .length,
          media: 0,
        },
        configCategories: ['store', ...managedHttps.configCategories],
        cleanup: async () => {
          await Deno.remove(stage, { recursive: true });
        },
      };
    } finally {
      if (!retained) await Deno.remove(stage, { recursive: true });
    }
  };
}

const lifetime = new ServerLifetime();
let adminHttp: ReturnType<typeof startAdminHttp> = null;
let fatal = false;
let closing: Promise<void> | undefined;
let stopRuntime: () => Promise<void> = closeApp;
let liveArchive: LiveLogArchiveSession | null = null;
let cancelBackupRuns: () => Promise<void> = () => Promise.resolve();
let stopConfigWatcher: (() => void) | undefined;
function closeConfigWatcher(): void {
  stopConfigWatcher?.();
  stopConfigWatcher = undefined;
}
function closeStore(): Promise<void> {
  return closing ??= (async () => {
    try {
      await stopRuntime();
    } finally {
      const archive = liveArchive;
      liveArchive = null;
      await archive?.close();
    }
  })();
}

function fail(reason: unknown, context: string) {
  if (fatal) Deno.exit(1);
  fatal = true;
  adminHttp?.logs.record('serverFatal');
  closeConfigWatcher();
  // Defer Deno's immediate fatal default only for bounded cleanup. Continuing
  // to serve, recovering from the rejection or exiting successfully is forbidden.
  console.error('fatal: ' + context);
  console.error(reason instanceof Error ? reason : new Error(String(reason)));
  const backupsCancelled = cancelBackupRuns();
  lifetime.abort();
  const timer = setTimeout(() => Deno.exit(1), 2000);
  void backupsCancelled.then(() => lifetime.settled()).then(closeStore).then(
    () => {
      adminHttp?.logs.record('serverStopped');
      console.error('fatal: store closed');
      clearTimeout(timer);
      Deno.exit(1);
    },
    (error) => {
      console.error('fatal: store close failed', error);
      clearTimeout(timer);
      Deno.exit(1);
    },
  );
}

globalThis.addEventListener('unhandledrejection', (event) => {
  event.preventDefault();
  fail(event.reason, 'unhandled rejection');
});

let setupApp: App | undefined;
try {
  const env = Deno.env.toObject();
  const setup = needsInitialSetup(Deno.cwd(), env);
  if (setup) {
    const result = await runSetupMode(setup, lifetime, env);
    if (result.role === 'home') setupApp = result.app;
  }
  const loaded = loadedConfig();
  const absDefaults = Deno.realPathSync(loaded.defaultsPath);
  const absConfig = loaded.configPath === null
    ? 'none'
    : Deno.realPathSync(loaded.configPath);
  const envOverrides = Object.entries(loaded.sources)
    .filter(([, src]) => src === 'env')
    .map(([node]) => node);
  console.log(
    `config: defaults=${absDefaults} config=${absConfig} env-overrides: ${
      envOverrides.join(', ')
    }`,
  );
  if (
    loaded.config.preview.enabled &&
    loaded.config.preview.blocklist.length === 0
  ) {
    console.log(
      'preview: enabled with an empty blocklist — every address is reachable',
    );
  }
  const fed = loaded.config.federation;
  for (const alias of ['media', 'push'] as const) {
    if (loaded.config[alias].allowlist.length > 0) {
      console.warn(
        `config: ${alias}.allowlist is a legacy alias for egress.allowlist and applies to ALL server-to-server traffic`,
      );
    }
  }
  if (fed.enabled && loaded.config.server.role === 'home') {
    // existence checked here, not at config load (tests and the demo load
    // config without a certificate)
    try {
      await Deno.lstat(fed.cert);
      await Deno.lstat(fed.key);
    } catch {
      console.error(
        `federation.cert (COMMUNICO_FEDERATION_CERT): file not found: ${fed.cert} — provide a certificate or set federation.enabled = false`,
      );
      Deno.exit(1);
    }
  }
} catch (e) {
  if (e instanceof ConfigError) {
    for (const problem of e.problems) console.error(problem);
    Deno.exit(1);
  }
  throw e;
}

let admin: { shutdown(): Promise<void> };
let drainManaged: (() => Promise<void> | undefined) | undefined;
const servers: Deno.HttpServer[] = [];
if (config().server.role === 'facade') {
  const facade = await startFacade(
    lifetime,
    (error) => fail(error, 'facade composition failed'),
  );
  admin = facade.admin;
  drainManaged = facade.drainManaged;
  stopRuntime = facade.close;
  console.log(
    'facade: link/local admin ready; Matrix exposure follows enrollment and replica cuts',
  );
} else {
  await Deno.mkdir(mediaRoot(), { recursive: true });
  const backupStateDir = join(
    dirname(config().store.dir),
    'automated-backups',
  );
  if (setupApp === undefined) {
    liveArchive = await LiveLogArchiveSession.open({
      storeDir: config().store.dir,
      spoolDir: join(backupStateDir, 'lml2-spool'),
      libraryPath: config().store.library,
    });
  }
  let app: App;
  try {
    app = setupApp ?? await openApp();
  } catch (error) {
    await liveArchive?.close();
    liveArchive = null;
    throw error;
  }
  const matrix = await pathfinder({
    roots: [resolveMatrixRoutesPath(Deno.cwd())],
    app: { sessionIngress: app },
  });
  let links: Awaited<ReturnType<typeof startHomeLinks>>;
  let unsubscribeConfigEvents: (() => void) | undefined;
  try {
    const backupStore = await BackupStateStore.open(backupStateDir);
    const backups = await AutomatedBackupRuntime.open({
      store: backupStore,
      capture: storeCapture(app, backupStateDir, liveArchive),
      protectedRoots: [app.store.directory, mediaRoot()],
      onDestinationRemoved: (id) => liveArchive?.forgetDestination(id),
      notificationSinks: {
        admin: () => adminHttp?.events.emit('backups'),
      },
    });
    cancelBackupRuns = () => backups.cancelAll();
    links = await startHomeLinks(
      app,
      undefined,
      undefined,
      config().facade.phase === 'f2'
        ? function restoreIngress(pairing) {
          return boundIngressReaders(
            config().store,
            app.store,
            app.tenant.serverName,
            pairing,
          );
        }
        : undefined,
      undefined,
      () => adminHttp?.events.emit('facade'),
    );
    const lan = startHomeLanHttps(links, matrix);
    drainManaged = lan?.close;
    stopRuntime = async () => {
      unsubscribeConfigEvents?.();
      unsubscribeConfigEvents = undefined;
      await backups.stop();
      await adminHttp?.close();
      await lan?.close();
      await links.close();
      try {
        await adminHttp?.revocations.drain();
      } finally {
        await closeApp();
      }
    };
    const tls = {
      ...links,
      tlsStatus() {
        return observeHomeLanTls(links, lan);
      },
    };
    adminHttp = startAdminHttp(app, lifetime, {
      version: metadata.version,
      tls,
      backups,
    });
    backups.start();
    if (adminHttp) {
      const { events, revocations, warnings, logs } = adminHttp;
      unsubscribeConfigEvents = subscribeConfigReload(
        function refreshAdmin(result) {
          logs.record(
            result.ok ? 'configReloaded' : 'configRejected',
            result.atMs,
          );
          for (const user of result.removedAdminUsers) {
            revocations.schedule(user, result.atMs);
          }
          if (result.ok) warnings.update(config());
          events.emit('config');
          events.emit('warnings');
        },
      );
    }
    admin = await startAdmin(app, undefined, lifetime, tls);
  } catch (error) {
    await closeStore();
    throw error;
  }

  if (config().federation.enabled) {
    const fed = config().federation;
    const absCert = Deno.realPathSync(fed.cert);
    // the store is provisioned synchronously at openApp, so the runtime
    // counts always read (the old '?' fallback answered the app's
    // first-boot-before-db-init dance, which no longer exists)
    const peers = (await listPeers(app.server)).length;
    const blocks = (await listBlocks(app.server)).length;
    const pending = (await listPending(app.server)).length;
    console.log(
      `federation: enabled port=${fed.port} mode=${fed.mode} cert=${absCert} cacerts=${fed.cacerts.length} peers=${peers} blocks=${blocks} pending=${pending}`,
    );
    startFederationServices(
      app,
      links.dispatch,
      links.selectEdus,
      links.recovery,
    );
  } else {
    console.log('federation: disabled');
  }

  servers.push(
    Deno.serve(
      { port: appPort(), signal: lifetime.controller.signal },
      lifetime.wrap('cs', matrix),
    ),
  );

  if (config().federation.enabled) {
    const { cert, key, port } = config().federation;
    // the same app on both listeners (Synapse's single-listener shape;
    // Complement probes /_matrix/federation/* and /_matrix/key/* on 8008)
    servers.push(
      Deno.serve({
        port,
        cert: await Deno.readTextFile(cert),
        key: await Deno.readTextFile(key),
        signal: lifetime.controller.signal,
      }, lifetime.wrap('federation', matrix)),
    );
  }
  adminHttp?.logs.record('serverReady');
  if (adminHttp) {
    const { bind, port } = adminHttp.address();
    console.log(
      `Admin UI: open ${formatBrowserUrl(bind, port)} in your browser`,
    );
  }
}

// Stop admission first; keep transports readable until admitted work drains.
// The store lock is released only after every listener (including admin) ends.
let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  closeConfigWatcher();
  adminHttp?.logs.record('serverDraining');
  console.log('shutdown: draining');
  const backupsCancelled = cancelBackupRuns();
  const managed = drainManaged?.();
  const draining = lifetime.drain(config().server.shutdowngraceseconds);
  await backupsCancelled;
  const remaining = await draining;
  const forced = Object.keys(remaining).length !== 0;
  if (forced) {
    adminHttp?.logs.record('serverForced');
    console.error('shutdown: forced aborts', JSON.stringify(remaining));
  }
  await lifetime.close();
  await Promise.all([
    ...servers.map((server) => server.shutdown()),
    admin.shutdown(),
    adminHttp?.close(),
    managed,
  ]);
  await lifetime.settled();
  if (fatal) return;
  await closeStore();
  if (fatal) return;
  adminHttp?.logs.record('serverStopped');
  console.log('shutdown: store closed');
  Deno.exit(0);
}
Deno.addSignalListener('SIGINT', () => void shutdown());
Deno.addSignalListener('SIGTERM', () => void shutdown());
stopConfigWatcher = startConfigWatcher();
