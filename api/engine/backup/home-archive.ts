import { join } from '@std/path';
import type { LoadedConfig } from '#engine/config.ts';
import { decodeToDevice } from '#engine/federation/todevice.ts';
import { serverDomainKind } from '#engine/facade/domain.ts';
import {
  captureBoundCustody,
  readArchivedCustody,
} from '#engine/facade/egress-custody.ts';
import {
  readArchivedRegisterOperation,
  type RegisterOperation,
} from '#engine/facade/registers.ts';
import {
  archivedFacadeBinding,
  type Grant,
  type Pairings,
} from '#engine/facade/pairing.ts';
import {
  type ArchiveClaim,
  type ArchiveFile,
  loadArchiveFile,
  recordRetainedArchiveFile,
  restoredReplayEntries,
} from '#engine/facade/restore-log.ts';
import { roomSchema } from '#engine/room/schema.ts';
import { readArchivedRoomBytes } from '#engine/room/restore-work.ts';
import {
  archivedEduCoverage,
  reconcileEduCoverage,
} from '#engine/server/restore-edu-coverage.ts';
import { coversPdu } from '#engine/server/restore-pdu-coverage.ts';
import { serverSchema } from '#engine/server/schema.ts';
import {
  archivedDeviceView,
  readArchivedToDevice,
} from '#engine/tenant/restore-work.ts';
import {
  readArchivedMedia,
  type RetainedMedia,
} from '#engine/facade/media-replay.ts';
import { canonicalJson } from '#engine/canonical.ts';
import { requireAccountExport } from '#engine/facade/domain-control.ts';
import { signingFence } from '#engine/facade/signing-authority.ts';
import { LinkError } from '#engine/facade/protocol.ts';
import { splitId } from '#engine/ids.ts';
import {
  readArchivedIngress,
  readArchivedMembership,
} from '#engine/server/restore-work.ts';
import { removeOwned } from '#engine/store/files.ts';
import type { SnapshotFile, Store, StoreConfig } from '#engine/store/index.ts';
import { type CapturedQuery, inspectSnapshot } from '#engine/store/inspect.ts';
import {
  copyVerifiedArchiveDb,
  installArchiveBlob,
  restoreArchiveRoot,
  withVerifiedArchiveFile,
} from '#engine/store/restore-archive.ts';
import { keyFor } from '#engine/store/layout.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import {
  type CredentialInput,
  readArchivedCredential,
} from '#engine/tenant/credential-replay.ts';
import { archivedIngressRouting } from '#engine/tenant/todevice-routing.ts';
import { readArchivedKeyConsumption } from '#engine/tenant/key-consumption-replay.ts';
import { readArchivedDevice } from '#engine/tenant/device-replay.ts';
import {
  auditFacadeArchive,
  readFacadeArchiveBinding,
} from './facade-archive.ts';
import type { Manifest } from './manifest.ts';
import { verifyRestoreBundle } from './restore.ts';
import { inventoryArchivePrefix } from './work.ts';

const schemas = {
  room: roomSchema,
  server: serverSchema,
  tenant: tenantSchema,
};
const archiveServer: SnapshotFile = {
  kind: 'server',
  id: null,
  path: 'server/data.db',
};

export function boundIngressReaders(
  config: StoreConfig,
  store: Store,
  server: string,
  pairing: string,
): Pick<
  ConstructorParameters<
    typeof import('#engine/facade/drain.ts').HomeIngress
  >[1],
  'readRetainedIngress' | 'readRetainedDeviceView' | 'readRetainedDeviceRouting'
> {
  return {
    readRetainedIngress(claim, from, txn) {
      return readBoundArchiveOwner(
        config,
        store,
        pairing,
        server,
        claim,
        archiveServer,
        function readTransaction(db, grant) {
          return readArchivedIngress(db, grant, from, txn);
        },
      );
    },
    async readRetainedDeviceView(claim, users) {
      const tenant: SnapshotFile = {
        kind: 'tenants',
        id: server,
        path: `tenants/${await keyFor(server)}/data.db`,
      };
      return await readBoundArchiveOwner(
        config,
        store,
        pairing,
        server,
        claim,
        tenant,
        async function readViews(db) {
          const views = new Map<string, string[] | null>();
          for (const user of users) {
            views.set(user, await archivedDeviceView(db, user));
          }
          return views;
        },
      ) ?? new Map();
    },
    readRetainedDeviceRouting(claim, from, raw) {
      return readBoundIngressRouting(
        config,
        store,
        pairing,
        server,
        claim,
        from,
        raw,
      );
    },
  };
}

export async function readBoundEgress(
  config: StoreConfig,
  store: Store,
  replacement: string,
  server: string,
  includeCoverage: boolean | {
    destination: string;
    txnId: string;
    body: string;
  } = false,
) {
  const db = await store.server();
  const [row] = await db.query(
    'SELECT archive,retired,old_binding FROM facade_restore_bindings WHERE replacement=?',
    [replacement],
  );
  if (!row) return null;
  const claim = {
    archive: String(row.archive),
    retired: String(row.retired),
    oldBinding: String(row.old_binding),
  };
  const custody = await readBoundArchiveOwner(
    config,
    store,
    replacement,
    server,
    claim,
    archiveServer,
    async function readRetiredEgress(db, grant) {
      const retired = grant.body.transcript.body.context.id;
      const custody = await readArchivedCustody(db, retired);
      const coverage = includeCoverage
        ? await archivedEduCoverage(
          db,
          retired,
          server,
          includeCoverage === true ? undefined : includeCoverage,
        )
        : [];
      return { custody, coverage };
    },
  );
  if (!custody) throw new Error('bound archive egress evidence missing');
  return { ...claim, ...custody };
}

/** The retired room's native delivery change supplies the recipients. The
 * old egress envelope owns any covered recipients, including exact retries
 * still owed through the replacement's custody lane. */
export async function readBoundPduDelivery(
  config: StoreConfig,
  store: Store,
  replacement: string,
  server: string,
  fact: {
    retired: string;
    oldBinding: string;
    roomId: string;
    roomVersion: string;
  },
  event: string,
): Promise<string[]> {
  const bound = await readBoundEgress(config, store, replacement, server);
  if (
    !bound || bound.retired !== fact.retired ||
    bound.oldBinding !== fact.oldBinding
  ) return [];
  const destinations = await readBoundArchiveOwner<Set<string>>(
    config,
    store,
    replacement,
    server,
    bound,
    {
      kind: 'rooms',
      id: fact.roomId,
      path: `rooms/${await keyFor(fact.roomId)}/data.db`,
    },
    async function readDeliveryIntent(db) {
      const rows = await db.query(
        "SELECT data FROM changes WHERE kind='delivery' AND event=?",
        [event],
      );
      return new Set<string>(
        rows.flatMap((row) => JSON.parse(String(row.data)).destinations),
      );
    },
  );
  if (!destinations) return [];
  for (const row of bound.custody) {
    const destination = String(row.destination);
    if (
      destinations.has(destination) &&
      await coversPdu(String(row.body), server, event, fact.roomVersion)
    ) destinations.delete(destination);
  }
  return [...destinations].sort();
}

export async function readBoundMembership(
  config: StoreConfig,
  store: Store,
  replacement: string,
  server: string,
  claim: ArchiveClaim,
  kind: Parameters<typeof readArchivedMembership>[2],
  operation: string,
) {
  return await readBoundArchiveOwner(
    config,
    store,
    replacement,
    server,
    claim,
    archiveServer,
    function readMembershipFact(db, grant) {
      return readArchivedMembership(db, grant, kind, operation);
    },
  );
}

export async function readBoundCredential(
  config: StoreConfig,
  store: Store,
  replacement: string,
  server: string,
  claim: ArchiveClaim,
  input: CredentialInput,
) {
  return await readBoundArchiveOwner(
    config,
    store,
    replacement,
    server,
    claim,
    {
      kind: 'tenants',
      id: server,
      path: 'tenants/' + await keyFor(server) + '/data.db',
    },
    function readCredential(db, grant) {
      const { context, incarnation } = grant.body.transcript.body;
      return readArchivedCredential(
        db,
        context.node,
        incarnation,
        input.table,
        input.key,
        input.localpart,
      );
    },
  );
}

export async function readBoundDomain(
  config: StoreConfig,
  store: Store,
  replacement: string,
  server: string,
  claim: ArchiveClaim,
  operation: RegisterOperation,
) {
  return await readBoundArchiveOwner(
    config,
    store,
    replacement,
    server,
    claim,
    serverDomainKind(operation.kind) ? archiveServer : {
      kind: 'tenants',
      id: server,
      path: 'tenants/' + await keyFor(server) + '/data.db',
    },
    function readDomain(db, grant) {
      const { context, incarnation } = grant.body.transcript.body;
      return readArchivedRegisterOperation(
        db,
        context.node,
        incarnation,
        operation.operationId,
        operation.kind,
      );
    },
  );
}

export async function readBoundDevice(
  config: StoreConfig,
  store: Store,
  replacement: string,
  server: string,
  claim: ArchiveClaim,
  locator: string[],
) {
  return await readBoundArchiveOwner(
    config,
    store,
    replacement,
    server,
    claim,
    {
      kind: 'tenants',
      id: server,
      path: 'tenants/' + await keyFor(server) + '/data.db',
    },
    async function readDevice(db, grant) {
      const { context, incarnation } = grant.body.transcript.body;
      return await (locator[0] === 'key_consumptions'
        ? readArchivedKeyConsumption(
          db,
          server,
          context.node,
          incarnation,
          locator,
        )
        : readArchivedDevice(db, context.node, incarnation, locator));
    },
  );
}

export async function readBoundToDevice(
  config: StoreConfig,
  store: Store,
  replacement: string,
  server: string,
  claim: ArchiveClaim,
  locator: readonly string[],
) {
  return await readBoundArchiveOwner(
    config,
    store,
    replacement,
    server,
    claim,
    {
      kind: 'tenants',
      id: server,
      path: 'tenants/' + await keyFor(server) + '/data.db',
    },
    function readToDevice(owner, grant) {
      const { context, incarnation } = grant.body.transcript.body;
      return readArchivedToDevice(owner, context.node, incarnation, locator);
    },
  );
}

export async function readBoundIngressRouting(
  config: StoreConfig,
  store: Store,
  replacement: string,
  server: string,
  claim: ArchiveClaim,
  origin: string,
  raw: unknown,
) {
  const input = decodeToDevice(origin, server, raw);
  return await readBoundArchiveOwner(
    config,
    store,
    replacement,
    server,
    claim,
    {
      kind: 'tenants',
      id: server,
      path: `tenants/${await keyFor(server)}/data.db`,
    },
    function readOriginalRouting(db, grant) {
      const transcript = grant.body.transcript.body;
      return archivedIngressRouting(
        db,
        {
          node: transcript.context.node,
          incarnation: transcript.incarnation,
        },
        origin,
        input.id,
        input.sender,
        input.type,
        server,
        input.messages,
      );
    },
  );
}

/** Open only the owner named by the verifier, never a file path supplied by
 * a replacement. A native row read is not a grant or a live Store. */
export async function proveRetainedMedia(
  config: StoreConfig,
  store: Store,
  grant: Grant,
  offer: RetainedMedia,
) {
  const { context } = grant.body.transcript.body;
  const { id: replacement, server, node } = context;
  const db = await store.server(), admit = signingFence(db);
  await db.tx(async function requireMediaScope(conn) {
    conn.admit(admit);
    const [row] = await conn.query(
      "SELECT state,grant_json FROM facade_pairings WHERE id=? AND side='home'",
      [replacement],
    );
    if (row?.state !== 'paired' || row.grant_json !== canonicalJson(grant)) {
      throw new LinkError('LINK_IDENTITY_MISMATCH', 'media grant changed', 403);
    }
    await requireAccountExport(conn, {
      peer: node,
      pairing: replacement,
      server,
      localpart: offer.manifest.owner,
    });
  });
  const original = await readBoundArchiveOwner(
    config,
    store,
    replacement,
    server,
    offer.claim,
    {
      kind: 'tenants',
      id: server,
      path: `tenants/${await keyFor(server)}/data.db`,
    },
    function readOriginalMedia(owner, grant) {
      const source = grant.body.transcript.body.context.node;
      return readArchivedMedia(owner, server, source, [
        offer.kind,
        offer.manifest.id,
      ]);
    },
  );
  return {
    admit,
    proved: original !== null && original.digest === offer.restore.digest &&
      canonicalJson(original.fact.manifest) === canonicalJson(offer.manifest),
  };
}

export async function readBoundArchiveOwner<T>(
  config: StoreConfig,
  store: Store,
  replacement: string,
  server: string,
  claim: ArchiveClaim,
  owner: SnapshotFile,
  read: (db: CapturedQuery, grant: Grant) => Promise<T>,
): Promise<T | null> {
  const db = await store.server();
  const [binding] = await db.query(
    `SELECT 1 FROM facade_restore_bindings WHERE replacement=?1 AND archive=?2 AND retired=?3 AND old_binding=?4
     UNION ALL
     SELECT 1 FROM facade_restore_inherited_bindings WHERE replacement=?1 AND archive=?2 AND retired=?3 AND old_binding=?4`,
    [replacement, claim.archive, claim.retired, claim.oldBinding],
  );
  if (!binding) return null;
  const files = owner.kind === 'server'
    ? [archiveServer]
    : [archiveServer, owner];
  const paths = files.map(({ path }) => 'store/' + path);
  const workspace = await Deno.makeTempDir({
    dir: store.directory,
    prefix: '.proof-',
  });
  try {
    const locator = {
      archive: claim.archive,
      owner: 'store/' + owner.path,
      key: [],
      files: paths,
    };
    for (const path of paths) {
      const [file] = await db.query(
        'SELECT 1 FROM facade_restore_archive_files WHERE archive=? AND path=?',
        [claim.archive, path],
      );
      if (!file) return null;
      await loadArchiveFile(
        db,
        restoreArchiveRoot(store.directory),
        { locator },
        path,
        (fd) => copyVerifiedArchiveDb(fd, join(workspace, path)),
      );
    }
    return await inspectSnapshot(
      config,
      join(workspace, 'store'),
      files,
      workspace,
      schemas,
      async function verifyProofOwner(snapshot) {
        const original = await snapshot.read(
          snapshot.files[0],
          (db) => archivedFacadeBinding(db, server),
        );
        if (
          original.fingerprint !== claim.oldBinding ||
          original.grant.body.transcript.body.context.id !== claim.retired
        ) {
          throw new Error('bound archive grant does not match its owner');
        }
        return await snapshot.read(
          snapshot.files.at(-1)!,
          (db) => read(db, original.grant),
        );
      },
    );
  } finally {
    await removeOwned(workspace);
  }
}

/** The binding selects the trusted copy, not a room path from the wire. */
export async function provesBoundRoomBytes(
  config: StoreConfig,
  store: Store,
  replacement: string,
  server: string,
  claim: Omit<ArchiveClaim, 'archive'>,
  roomId: string,
  facts: readonly { id: string; bytes: string }[],
) {
  const db = await store.server();
  const archives = await db.query(
    `SELECT archive FROM facade_restore_bindings WHERE replacement=?1 AND retired=?2 AND old_binding=?3
     UNION SELECT archive FROM facade_restore_inherited_bindings WHERE replacement=?1 AND retired=?2 AND old_binding=?3`,
    [replacement, claim.retired, claim.oldBinding],
  );
  const owner: SnapshotFile = {
    kind: 'rooms',
    id: roomId,
    path: `rooms/${await keyFor(roomId)}/data.db`,
  };
  for (const { archive } of archives) {
    const proved = await readBoundArchiveOwner(
      config,
      store,
      replacement,
      server,
      { ...claim, archive: String(archive) },
      owner,
      async function checkExactRoomBytes(owner) {
        for (const fact of facts) {
          if (await readArchivedRoomBytes(owner, fact.id) !== fact.bytes) {
            return false;
          }
        }
        return true;
      },
    );
    if (proved) return true;
  }
  return false;
}

/** A local send requires an archived join of a user on this logical server.
 * Its archived ancestors can be needed even with no pending room replay. */
async function localSendRoomIds(db: CapturedQuery, server: string) {
  const members = await db.query(
    "SELECT room,user FROM memberships WHERE membership='join'",
  );
  return new Set(members.flatMap(({ room, user }) => {
    const id = String(user);
    return id.startsWith('@') && splitId(id).server === server
      ? [String(room)]
      : [];
  }));
}

type InheritedArchives = ReadonlyMap<string, {
  manifest: Manifest;
  files: ReadonlyMap<string, ArchiveFile>;
}>;

async function readInheritedGrants(
  config: StoreConfig,
  workspace: string,
  immediate: Grant,
  inherited: InheritedArchives,
) {
  const server = immediate.body.transcript.body.context.server;
  const grants = new Map<string, Grant>();
  const retired = new Set<string>();
  for (const [archive, { manifest, files }] of inherited) {
    const source = files.get('store/' + archiveServer.path)!;
    const scratch = await Deno.makeTempDir({ dir: workspace });
    await withVerifiedArchiveFile(
      join(workspace, 'archive', source.sha256),
      source,
      function stageInheritedServer(file) {
        return copyVerifiedArchiveDb(file, join(scratch, archiveServer.path));
      },
    );
    const { grant } = await inspectSnapshot(
      config,
      scratch,
      [archiveServer],
      workspace,
      schemas,
      (snapshot) =>
        readFacadeArchiveBinding(snapshot, server, manifest.tenants),
    );
    await removeOwned(scratch);
    const id = grant.body.transcript.body.context.id;
    if (grant.body.revision >= immediate.body.revision || retired.has(id)) {
      throw new Error('inherited archive is not a distinct earlier grant');
    }
    retired.add(id);
    grants.set(archive, grant);
  }
  return grants;
}

/** Internal operator-side composition, not a link or public route. A copied
 * grant authorizes nothing until the surviving home checks its retirement and
 * binds the operator's own verified bundle to one exact successor. */
export async function bindReplacementArchive(
  bundle: string,
  settings: LoadedConfig,
  store: Store,
  pairings: Pairings,
  retired: string,
  replacement: string,
): Promise<
  { digest: string; cleanupWarning?: { path: string; error: unknown } }
> {
  if (settings.config.server.role !== 'home') {
    throw new Error('replacement archive must be installed at home');
  }
  const source = await verifyRestoreBundle(bundle, settings, true);
  if (source.manifest.serverName !== settings.config.server.name) {
    throw new Error('replacement archive belongs to another server');
  }
  const digest = source.descriptor.sha256;
  const workspace = await Deno.makeTempDir({
    dir: store.directory,
    prefix: '.proof-',
  });
  try {
    const { audit, files, archivedStore, inherited } = await auditFacadeArchive(
      source,
      settings,
      workspace,
    );
    const { binding, paths, custody, coverage } = await inspectSnapshot(
      settings.config.store,
      archivedStore,
      files,
      workspace,
      schemas,
      async function captureProofInventory(snapshot) {
        const binding = await readFacadeArchiveBinding(
          snapshot,
          settings.config.server.name,
          audit.tenants,
        );
        if (binding.grant.body.transcript.body.context.id !== retired) {
          throw new Error(
            'replacement archive does not match the retired grant',
          );
        }
        const paths = new Set(['store/server/data.db']);
        for (
          const fact of await inventoryArchivePrefix(
            snapshot,
            digest,
            binding.grant,
          )
        ) {
          for (const path of fact.locator.files) paths.add(path);
        }
        const owner = snapshot.files.find((file) => file.kind === 'server');
        if (!owner) throw new Error('replacement archive server is missing');
        const localRooms = await snapshot.read(
          owner,
          (db) => localSendRoomIds(db, settings.config.server.name),
        );
        for (const file of snapshot.files) {
          if (file.kind === 'rooms' && localRooms.has(file.id!)) {
            paths.add('store/' + file.path);
          }
        }
        for (
          const { locator } of await snapshot.read(owner, restoredReplayEntries)
        ) {
          const original = inherited.get(locator.archive);
          if (
            !original ||
            !locator.files.every((path) => original.files.has(path))
          ) {
            throw new Error(
              'inherited entry references a missing archive payload',
            );
          }
        }
        const { custody, coverage } = await snapshot.read(
          owner,
          async function captureEgress(db) {
            return {
              custody: await readArchivedCustody(db, retired),
              coverage: await archivedEduCoverage(
                db,
                retired,
                settings.config.server.name,
              ),
            };
          },
        );
        return { binding, paths, custody, coverage };
      },
    );
    const inheritedGrants = await readInheritedGrants(
      settings.config.store,
      workspace,
      binding.grant,
      inherited,
    );
    const db = await store.server();
    const checkUnbound = async function checkUnbound(
      conn: Pick<typeof db, 'query'>,
    ) {
      if (
        (await conn.query(
          'SELECT 1 FROM facade_restore_bindings WHERE replacement=?',
          [replacement],
        )).length
      ) throw new Error('replacement already has a bound archive');
      if (
        (await conn.query(
          'SELECT 1 FROM facade_owner_activation WHERE pairing=?',
          [replacement],
        )).length
      ) throw new Error('replacement owner-control already published');
    };
    await db.tx(async function checkArchiveBinding(conn) {
      await checkUnbound(conn);
      await pairings.checkArchiveReplacement(
        conn,
        binding.grant,
        replacement,
        true,
      );
      for (const grant of inheritedGrants.values()) {
        await pairings.checkArchiveReplacement(conn, grant, replacement, true);
      }
    });
    const payloads = new Map(
      source.manifest.payloads.map((file) => [file.path, file]),
    );
    const retained: (ArchiveFile & { archive: string })[] = [];
    for (const path of paths) {
      const file = payloads.get(path);
      if (!file) {
        throw new Error('replacement archive proof payload is missing');
      }
      await installArchiveBlob(join(workspace, path), store.directory, file);
      retained.push({ ...file, archive: digest });
    }
    for (const [archive, { files }] of inherited) {
      for (const file of files.values()) {
        await installArchiveBlob(
          join(workspace, 'archive', file.sha256),
          store.directory,
          file,
        );
        retained.push({ ...file, archive });
      }
    }
    await db.tx(async function commitArchiveBinding(conn) {
      await checkUnbound(conn);
      const proof = await pairings.checkArchiveReplacement(
        conn,
        binding.grant,
        replacement,
        true,
      );
      for (const file of retained) {
        const [prior] = await conn.query(
          'SELECT size,digest FROM facade_restore_archive_files WHERE archive=? AND path=?',
          [file.archive, file.path],
        );
        if (!prior) await recordRetainedArchiveFile(conn, file.archive, file);
        else if (prior.size !== file.size || prior.digest !== file.sha256) {
          throw new Error('replacement archive inventory differs');
        }
      }
      await conn.execute(
        'INSERT INTO facade_restore_bindings(replacement,archive,retired,old_binding) VALUES(?,?,?,?)',
        [proof.replacement, digest, proof.retired, proof.fingerprint],
      );
      for (const [archive, grant] of inheritedGrants) {
        const original = await pairings.checkArchiveReplacement(
          conn,
          grant,
          replacement,
          true,
        );
        await conn.execute(
          'INSERT INTO facade_restore_inherited_bindings(replacement,archive,retired,old_binding) VALUES(?,?,?,?)',
          [replacement, archive, original.retired, original.fingerprint],
        );
      }
      await captureBoundCustody(conn, replacement, retired, custody);
      await reconcileEduCoverage(
        conn,
        replacement,
        retired,
        settings.config.server.name,
        coverage,
      );
    });
  } catch (error) {
    try {
      await removeOwned(workspace);
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        'replacement archive binding and scratch cleanup failed',
      );
    }
    throw error;
  }
  try {
    await removeOwned(workspace);
  } catch (error) {
    return { digest, cleanupWarning: { path: workspace, error } };
  }
  return { digest };
}
