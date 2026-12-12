import { join } from '@std/path';
import { ARCHIVE_MANIFEST } from '#engine/backup/archive-payloads.ts';
import { decodeManifest } from '#engine/backup/manifest.ts';
import type { ClientAuthView } from '#engine/auth-context.ts';
import type { StateView } from '#engine/client/state.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { capturedRoom, type RoomRead, roomSchema } from '#engine/room/index.ts';
import { serverSchema } from '#engine/server/schema.ts';
import type { StoreConfig } from '#engine/store/index.ts';
import type { CapturedQuery } from '#engine/store/inspect.ts';
import { inspectSnapshot } from '#engine/store/inspect.ts';
import { removeOwned } from '#engine/store/files.ts';
import {
  copyVerifiedArchiveDb,
  restoreArchiveRoot,
} from '#engine/store/restore-archive.ts';
import { lookupArchivedToken } from '#engine/tenant/auth.ts';
import { capturedTenant } from '#engine/tenant/index.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import type { Signer } from '#engine/room/signer.ts';
import { prepareArchivedSigner } from './control.ts';
import {
  loadArchiveFile,
  type LogIdentity,
  restoreLogIdentity,
} from './restore-log.ts';

type LocalView = {
  clientAuthView: ClientAuthView;
  stateView: StateView;
  prepareRoomSigner(): Promise<Signer>;
};

/** Only the inspection owner opens database files. The app receives scoped
 * readers, never a replica identity, write transaction or archived worker. */
export async function openLocalView(
  config: StoreConfig,
  db: CapturedQuery,
  serverName: string,
) {
  const identity = await restoreLogIdentity(db);
  if (identity === null) return;
  const ready = Promise.withResolvers<LocalView>();
  const release = Promise.withResolvers<void>();
  const finished = inspectLocalView(
    config,
    db,
    serverName,
    identity,
    ready.resolve,
    release.promise,
  );
  void finished.catch(ready.reject);
  const app = await ready.promise;
  return {
    app,
    close: function closeLocalView() {
      release.resolve();
      return finished;
    },
  };
}

async function inspectLocalView(
  config: StoreConfig,
  db: CapturedQuery,
  serverName: string,
  identity: LogIdentity,
  ready: (app: LocalView) => void,
  release: Promise<void>,
) {
  const archive = identity.archiveDigest;
  const root = restoreArchiveRoot(config.dir);
  const manifest = await loadArchiveFile(
    db,
    root,
    {
      locator: {
        archive,
        owner: ARCHIVE_MANIFEST,
        key: [],
        files: [ARCHIVE_MANIFEST],
      },
    },
    ARCHIVE_MANIFEST,
    async function readLocalManifest(fd) {
      return decodeManifest(JSON.parse(await fd.readFile('utf8')));
    },
  );
  if (manifest.serverName !== serverName) {
    throw new Error('restore view server identity differs');
  }
  const workspace = await Deno.makeTempDir({
    dir: config.dir,
    prefix: '.local-view-',
  });
  try {
    const files = [];
    for (const { kind, id, path } of manifest.databases) {
      await loadArchiveFile(
        db,
        root,
        { locator: { archive, owner: path, key: [], files: [path] } },
        path,
        (fd) => copyVerifiedArchiveDb(fd, join(workspace, path)),
      );
      files.push({ kind, id, path: path.slice('store/'.length) });
    }
    await inspectSnapshot(config, join(workspace, 'store'), files, workspace, {
      server: serverSchema,
      tenant: tenantSchema,
      room: roomSchema,
    }, async function serveLocalCut(snapshot) {
      const server = snapshot.owner(
        snapshot.files.find((file) => file.kind === 'server')!,
      );
      const tenants = new Map(
        snapshot.files.flatMap((file) =>
          file.kind === 'tenants'
            ? [[file.id!, snapshot.owner(file)] as const]
            : []
        ),
      );
      const rooms = new Map(
        snapshot.files.flatMap((file) =>
          file.kind === 'rooms'
            ? [[file.id!, snapshot.owner(file)] as const]
            : []
        ),
      );
      const selected = tenants.get(serverName);
      if (selected === undefined) {
        throw new Error('restore view tenant missing');
      }
      const tenant = capturedTenant(serverName, selected);
      const read: RoomRead['store'] = {
        server: () =>
          Promise.resolve({ query: server.query, tx: server.readOnly }),
        tenants: () => Promise.resolve([...tenants.keys()]),
        tenant(id) {
          const owner = tenants.get(id);
          if (!owner) return Promise.reject(new Deno.errors.NotFound(id));
          return Promise.resolve({ tx: owner.readOnly });
        },
      };
      ready({
        prepareRoomSigner: function prepareRoomSigner() {
          return server.readOnly(function readSigningAuthority(conn) {
            return prepareArchivedSigner(conn, serverName, identity.oldBinding);
          });
        },
        clientAuthView: {
          lookup: (token) => lookupArchivedToken(tenant, selected, token),
        },
        stateView: {
          tenant,
          requireRoom(roomId) {
            const owner = rooms.get(roomId);
            if (!owner) {
              return Promise.reject(
                new MatrixError(
                  404,
                  'M_NOT_FOUND',
                  'room not found: ' + roomId,
                ),
              );
            }
            return Promise.resolve(capturedRoom(read, roomId, owner));
          },
        },
      });
      await release;
    });
  } finally {
    await removeOwned(workspace);
  }
}
