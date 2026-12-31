// Local/public adapter composition stays outside engine domain owners.
import { adminSocket, allowLocalRestoreKeysQuery } from '#engine/config.ts';
import { facadeAuthRequest } from '#engine/facade/auth.ts';
import { openFacadeRuntime } from '#engine/facade/runtime.ts';
import { startLinkTransport } from '#engine/facade/transport.ts';
import { backupOperations } from './admin/backup.ts';
import { facadeOperations } from './admin/facade.ts';
import { tlsOperations } from './admin/facade-tls.ts';
import { reportOperations } from './admin/reports.ts';
import { operationHandler } from './admin/handler.ts';
import { AdminError } from './admin/protocol.ts';
import { startAdminHandler } from './admin/socket.ts';
import { reloadConfigOperation } from './admin/config.ts';
import type { ServerLifetime } from './server-lifetime.ts';
import { config, configuredTlsProfile } from '#engine/config.ts';
import { appPort, serverName } from '#engine/config.ts';
import { openLocalView } from '#engine/facade/local-view.ts';
import { localRestoreSealed } from '#engine/facade/restore-log.ts';
import { closeApp, openReplicaApp, prepareAppRecovery } from '#engine/app.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { LinkError } from '#engine/facade/protocol.ts';
import { pathfinder } from '@pathfinder/pathfinder';
import { resolveMatrixRoutesPath } from '#engine/runtime-paths.ts';
import {
  corsPreflightMethod,
  type Scope,
} from '#engine/facade/capabilities.ts';
import {
  facadeVersions,
  type MatrixDiscovery,
} from '#engine/facade/versions.ts';
import { federationPolicy } from '#engine/federation/policy.ts';
import { requestFailure } from '#engine/request-diagnostics.ts';
import { managedTlsPolicy } from '#engine/tls/certificates.ts';
import { type FacadeTlsFixture, startFacadeTls } from './facade-tls.ts';

export function localMatrixRouteAllowed(
  method: string,
  path: string,
  allowKeysQuery = false,
) {
  if (method === 'GET') {
    // Discovery depends only on running config/code; it does not assert that
    // a mutable cut is current or admit a new password login.
    return path === '/.well-known/matrix/server' ||
      path === '/.well-known/matrix/client' ||
      path === '/_matrix/federation/v1/version' ||
      path === '/_matrix/client/versions' ||
      path === '/_matrix/client/v3/login' ||
      path === '/_matrix/client/r0/login' ||
      path === '/_matrix/client/v3/sync' ||
      path === '/_matrix/client/v3/account/whoami' ||
      path === '/_matrix/client/v3/capabilities' ||
      path === '/_matrix/client/v3/voip/turnServer' ||
      /^\/_matrix\/client\/v3\/pushrules(?:\/?|\/global|\/global\/[^/]+\/[^/]+(?:\/(?:enabled|actions))?)$/
        .test(path) ||
      /^\/_matrix\/client\/v3\/profile\/[^/]+(?:\/[^/]+)?$/.test(path) ||
      /^\/_matrix\/client\/v3\/user\/[^/]+\/(?:filter\/[^/]+|(?:rooms\/[^/]+\/)?account_data\/[^/]+)$/
        .test(path) ||
      /^\/_matrix\/client\/v3\/rooms\/[^/]+\/event\/[^/]+$/.test(path) ||
      /^\/_matrix\/client\/v3\/rooms\/[^/]+\/(?:members|joined_members|messages|context\/[^/]+)$/
        .test(
          path,
        ) ||
      /^\/_matrix\/client\/v3\/rooms\/[^/]+\/state(?:\/[^/]+(?:\/[^/]+)?)?$/
        .test(path);
  }
  if (method === 'POST') {
    return (allowKeysQuery && path === '/_matrix/client/v3/keys/query') ||
      path ===
        '/_matrix/client/unstable/org.matrix.simplified_msc3575/sync' ||
      /^\/_matrix\/client\/v3\/user\/[^/]+\/filter$/.test(path) ||
      /^\/_matrix\/client\/v3\/rooms\/[^/]+\/receipt\/m\.read\/[^/]+$/
        .test(path);
  }
  return method === 'PUT' &&
    /^\/_matrix\/client\/v3\/rooms\/[^/]+\/(?:send\/[^/]+\/[^/]+|typing\/[^/]+)$/
      .test(path);
}

export function localMatrixRequestAllowed(
  request: Request,
  allowKeysQuery = false,
) {
  const method = corsPreflightMethod(request) ?? request.method;
  return localMatrixRouteAllowed(
    method,
    new URL(request.url).pathname,
    allowKeysQuery,
  );
}

function localMatrixUnavailable() {
  return Response.json({
    errcode: 'M_UNAVAILABLE',
    error: 'not available during local restore',
  }, { status: 503 });
}

/** Own the local handlers, not their HTTP transport. Both listeners keep
 * their sockets while the replica takes over the same public address. */
export function localMatrixDrain(
  sealed: () => Promise<boolean>,
  handler: Deno.ServeHandler<Deno.NetAddr>,
) {
  const active = new Set<Promise<void>>();
  let closing = false;
  return {
    async handle(request: Request, info: Deno.ServeHandlerInfo<Deno.NetAddr>) {
      if (closing) return localMatrixUnavailable();
      const done = Promise.withResolvers<void>();
      active.add(done.promise);
      try {
        if (await sealed() || closing) return localMatrixUnavailable();
        return await handler(request, info);
      } finally {
        active.delete(done.promise);
        done.resolve();
      }
    },
    async drain() {
      closing = true;
      await Promise.all(active);
    },
  };
}

export async function requireFacadeBackupReady(
  runtime: Pick<Awaited<ReturnType<typeof openFacadeRuntime>>, 'grantedTenant'>,
): Promise<void> {
  if (await runtime.grantedTenant() === null) {
    throw new AdminError(
      'UNAVAILABLE',
      'facade backup requires active enrollment',
      503,
    );
  }
}

export async function startFacade(
  lifetime: ServerLifetime,
  fail: (error: unknown) => void,
  fixture?: FacadeTlsFixture,
) {
  prepareAppRecovery();
  const profile = configuredTlsProfile();
  const runtime = await openFacadeRuntime(
    config().store,
    undefined,
    profile && managedTlsPolicy(profile, fixture),
  );
  let link: Awaited<ReturnType<typeof startLinkTransport>> | undefined;
  let managed: Awaited<ReturnType<typeof startFacadeTls>> | undefined;
  let matrixHandler: Deno.ServeHandler<Deno.NetAddr> | undefined;
  let localView: Awaited<ReturnType<typeof openLocalView>>;
  let localMatrix: ReturnType<typeof localMatrixDrain> | undefined;
  const servers: Deno.HttpServer[] = [];
  let composed = false;
  let appBound = false;
  let composing: Promise<void> | undefined;
  let compositionFailed = false;
  const status = async () => {
    const state = await runtime.status();
    return {
      ...state,
      matrix: localView !== undefined || composed && state.enrolled,
    };
  };
  async function mountMatrix() {
    servers.push(Deno.serve({
      port: appPort(),
      ...(profile && { hostname: '127.0.0.1' }),
      signal: lifetime.controller.signal,
    }, lifetime.wrap('cs', (request, info) => matrixHandler!(request, info))));
    if (!profile && config().federation.enabled) {
      const { port, cert, key } = config().federation;
      servers.push(Deno.serve(
        {
          port,
          cert: await Deno.readTextFile(cert),
          key: await Deno.readTextFile(key),
          signal: lifetime.controller.signal,
        },
        lifetime.wrap(
          'federation',
          (request, info) => matrixHandler!(request, info),
        ),
      ));
    }
  }
  const compose = (coldStart = false) =>
    composing ??= (async () => {
      if (composed) return;
      const tenant = await runtime.grantedTenant();
      if (!tenant) return;
      if (!appBound) {
        await localMatrix?.drain();
        await localView?.close();
        localView = undefined;
        await openReplicaApp(runtime.store, tenant, {
          rankedDirectoryPage: runtime.rankedDirectoryPage,
          requireReadScope: runtime.requireReadScope,
          prepareReadRoomScope: runtime.prepareReadRoomScope,
          requireScope: runtime.requireScope,
          withCurrentScopes: runtime.withCurrentScopes,
          prepareRoomScope: runtime.prepareRoomScope,
          keyDocument: runtime.keyDocument,
          publicRooms: runtime.publicRooms,
          passwordLogin: runtime.passwordLogin,
          keys: await runtime.verificationKeys(),
          signer: await runtime.requestSigner(),
          deviceLists: runtime.deviceLists,
          pushSender: runtime.pushSender,
          delayedEvents: runtime.delayedEvents,
          localMediaCache: runtime.localMediaCache,
          openLocalMedia: runtime.openLocalMedia,
          wantMedia: runtime.wantMedia,
          sender: runtime.sender,
          releaseServices: runtime.releaseServices,
          ingress: runtime.ingress,
          profileFanout: runtime.profileFanout,
        }, coldStart);
      }
      appBound = true;
      const discovery: MatrixDiscovery = {
        facadePasswordLogin: runtime.passwordLogin,
      };
      const matrix = await pathfinder({
        roots: [resolveMatrixRoutesPath(Deno.cwd())],
        app: discovery,
      });
      discovery.facadeVersions = await facadeVersions(
        runtime.capabilities,
        (method, path) => matrix.lookup(method, path).kind === 'match',
      );
      const handle = facadeAuthRequest<Deno.NetAddr>(async (request, info) => {
        let required: Scope | undefined;
        const blocked = runtime.capabilities.gate(request, (scope) => {
          required = scope;
          return true;
        });
        if (blocked) {
          return blocked;
        }
        try {
          if (!await runtime.grantedTenant()) {
            throw new MatrixError(
              503,
              'M_UNAVAILABLE',
              'facade is not enrolled',
            );
          }
          if (!composed) {
            throw new MatrixError(
              503,
              'M_UNAVAILABLE',
              'replica listener not ready',
            );
          }
          if (required === 'public' || required === 'rooms') {
            // Require the applied bootstrap only. Endpoint owners decide if
            // an admission also needs a particular current cut.
            await runtime.requireReadScope('directory');
          }
          if (
            required === 'public' || required === 'rooms' ||
            required === 'membership-send'
          ) {
            if (
              !(await federationPolicy(runtime.server)).enabled
            ) {
              throw new MatrixError(
                404,
                'M_UNRECOGNIZED',
                'federation disabled',
              );
            }
          }
          if (required === 'keys') {
            await runtime.keyDocument();
          }
          return await matrix(request, info);
        } catch (error) {
          if (error instanceof MatrixError || error instanceof LinkError) {
            if (!(error instanceof MatrixError) || error.status >= 500) {
              requestFailure(request, error);
            }
            return Response.json(
              error instanceof MatrixError ? error.responseBody() : {
                errcode: 'M_UNAVAILABLE',
                error: 'facade authority unavailable',
              },
              { status: error instanceof MatrixError ? error.status : 503 },
            );
          }
          throw error;
        }
      });
      if (!matrixHandler) {
        matrixHandler = handle;
        await mountMatrix();
      }
      composed = true;
      matrixHandler = handle;
    })().catch(async (error) => {
      // Composition is startup, even when enrollment triggers it later. A
      // configured listener failure must not become retryable link traffic.
      compositionFailed = true;
      if (link) {
        // The process owner aborts and closes the whole running facade. Do not
        // close a partial listener here first and leave its abort hook dangling.
        fail(error);
      } else {
        await Promise.all(servers.splice(0).map((server) => server.shutdown()));
      }
      throw error;
    }).finally(() => {
      if (!compositionFailed) composing = undefined;
    });
  try {
    await compose(true);
    if (!matrixHandler) {
      localView = await openLocalView(
        config().store,
        runtime.store,
        serverName(),
      );
      if (localView) {
        const allowKeysQuery = allowLocalRestoreKeysQuery();
        const discovery: typeof localView.app & MatrixDiscovery = localView.app;
        const matrix = await pathfinder({
          roots: [resolveMatrixRoutesPath(Deno.cwd())],
          app: discovery,
        });
        // Keep the ordinary facade's protocol negotiation across the cut;
        // availability during recovery is enforced by the local route gate.
        discovery.facadeVersions = await facadeVersions(
          runtime.capabilities,
          (method, path) => matrix.lookup(method, path).kind === 'match',
        );
        localMatrix = localMatrixDrain(
          function readLocalSeal() {
            return localRestoreSealed(runtime.server);
          },
          function handleLocalMatrix(request, info) {
            return localMatrixRequestAllowed(request, allowKeysQuery)
              ? matrix(request, info)
              : localMatrixUnavailable();
          },
        );
        matrixHandler = localMatrix.handle;
        await mountMatrix();
      }
    }
    if (profile) {
      managed = await startFacadeTls(
        runtime,
        profile,
        () => matrixHandler,
        fixture,
      );
    }
    link = await startLinkTransport({
      hostname: '0.0.0.0',
      port: config().facade.linkport,
      tls: runtime.tls,
      authorize: runtime.authorize,
      peers: runtime.mesh,
      handle: async (request, pin) => {
        const response = await runtime.handle(request, pin);
        await compose();
        return response;
      },
    });
    const admin = await startAdminHandler(
      operationHandler({
        ...tlsOperations(
          'facade',
          profile,
          managed?.status,
          undefined,
          config().federation.enabled,
          managed?.resume,
        ),
        ...reportOperations({ server: runtime.server }),
        ...backupOperations(
          { store: runtime.store },
          function checkEnrollment() {
            return requireFacadeBackupReady(runtime);
          },
        ),
        ...facadeOperations({
          role: 'facade',
          pairings: runtime.pairings,
          initialize: runtime.initialize,
          status,
          progress: runtime.progress,
          tenant: runtime.grantedTenant,
          changed: async () => {
            await runtime.changed();
            await compose();
          },
        }),
        '/v1/status': status,
        '/v1/config/reload': reloadConfigOperation,
      }),
      adminSocket(),
      lifetime,
    );
    let closed: Promise<void> | undefined;
    return {
      admin,
      runtime,
      drainManaged: () => managed?.close(),
      close() {
        return closed ??= (async () => {
          await Promise.all([
            managed?.close(),
            link!.close(),
            ...servers.map((server) => server.shutdown()),
          ]);
          await localView?.close();
          await runtime.close();
          if (appBound) await closeApp();
        })();
      },
    };
  } catch (error) {
    await Promise.all([
      managed?.close(),
      link?.close(),
      ...servers.map((server) => server.shutdown()),
    ]);
    await localView?.close();
    await runtime.close();
    if (appBound) await closeApp();
    throw error;
  }
}
