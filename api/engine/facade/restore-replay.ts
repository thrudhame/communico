import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { join } from '@std/path';
import { MatrixError } from '#engine/matrix-error.ts';
import {
  readArchivedIngress,
  readArchivedMembership,
} from '#engine/server/restore-work.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { roomSchema } from '#engine/room/schema.ts';
import { readArchivedRoomInput } from '#engine/room/restore-work.ts';
import type { Database } from '#engine/store/db.ts';
import { removeOwned } from '#engine/store/files.ts';
import type { SnapshotFile, StoreConfig } from '#engine/store/index.ts';
import { type CapturedQuery, inspectSnapshot } from '#engine/store/inspect.ts';
import { keyFor } from '#engine/store/layout.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import {
  readArchivedToDevice,
  toDeviceEntryId,
} from '#engine/tenant/restore-work.ts';
import {
  keyConsumptionEntryId,
  readArchivedKeyConsumption,
} from '#engine/tenant/key-consumption-replay.ts';
import {
  credentialEntryId,
  type CredentialInput,
  readArchivedCredential,
} from '#engine/tenant/credential-replay.ts';
import {
  copyVerifiedArchiveDb,
  restoreArchiveRoot,
} from '#engine/store/restore-archive.ts';
import { transactionRooms } from '#engine/federation/transactions.ts';
import { verifyIngressRequest } from './mailbox.ts';
import { appendRecord } from './journal.ts';
import { domainAccount, domainStream, serverDomainKind } from './domain.ts';
import { readArchivedRegisterOperation } from './registers.ts';
import {
  archivedFacadeBinding,
  type Grant,
  type SelectedBinding,
} from './pairing.ts';
import {
  type Capability,
  LinkError,
  RETAINED_CREDENTIAL_CAPABILITY,
  RETAINED_DEVICE_CAPABILITY,
  RETAINED_DOMAIN_CAPABILITY,
  RETAINED_INGRESS_CAPABILITY,
  RETAINED_MEMBERSHIP_CAPABILITY,
  RETAINED_ROOM_CAPABILITY,
  RETAINED_TO_DEVICE_CAPABILITY,
} from './protocol.ts';
import {
  loadArchiveFile,
  type LogIdentity,
  nextReplayBatch,
  RESTORE_OPERATION_PREFIX,
  restoredReplayEntries,
  restoreLogIdentity,
  type StoredReplayEntry,
} from './restore-log.ts';

type ReplayApp = {
  store: StoreConfig;
  directory: string;
  requireScope(scope: string, allowAbsent: boolean): Promise<void>;
  changed(): void;
  blocked(entry: StoredReplayEntry, error: unknown): void;
};

const serverFile: SnapshotFile = {
  kind: 'server',
  id: null,
  path: 'server/data.db',
};

async function readSourceServerArchive<T>(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
  read: (owner: CapturedQuery, grant: Grant) => Promise<T>,
) {
  return await readSourceArchiveOwner(
    db,
    app,
    identity,
    entry,
    binding,
    serverFile,
    read,
  );
}

async function readSourceArchiveOwner<T>(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
  file: SnapshotFile,
  read: (owner: CapturedQuery, grant: Grant) => Promise<T>,
) {
  const path = 'store/' + file.path;
  if (
    entry.locator.archive !== identity.archiveDigest ||
    entry.locator.owner !== path
  ) {
    throw new Error('retained server locator differs');
  }
  const workspace = await Deno.makeTempDir({
    dir: app.directory,
    prefix: '.replay-',
  });
  try {
    const files = file.kind === 'server' ? [serverFile] : [serverFile, file];
    for (const { path } of files) {
      const archived = 'store/' + path;
      await loadArchiveFile(
        db,
        restoreArchiveRoot(app.directory),
        entry,
        archived,
        (fd) => copyVerifiedArchiveDb(fd, join(workspace, archived)),
      );
    }
    return await inspectSnapshot(
      app.store,
      join(workspace, 'store'),
      files,
      workspace,
      { server: serverSchema, tenant: tenantSchema },
      async function readSourceOwner(snapshot) {
        const original = await snapshot.read(
          snapshot.files[0],
          (owner) => archivedFacadeBinding(owner, binding.server),
        );
        const { context } = original.grant.body.transcript.body;
        if (
          original.fingerprint !== identity.oldBinding ||
          context.id === binding.id || context.node !== binding.node
        ) {
          throw new Error('retained server lineage differs');
        }
        return {
          claim: {
            archive: entry.locator.archive,
            retired: context.id,
            oldBinding: original.fingerprint,
          },
          original: await snapshot.read(
            snapshot.files.at(-1)!,
            (owner) => read(owner, original.grant),
          ),
        };
      },
    );
  } finally {
    await removeOwned(workspace);
  }
}

async function publishCredential(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
  stillNegotiated: () => boolean,
) {
  const [table, key, localpart] = entry.locator.key;
  const suffix = '@' + localpart + ':' + binding.server;
  if (
    (table !== 'authority_facts' && table !== 'session_authority') ||
    entry.locator.key.length !== 3 ||
    entry.resource !== 'authority:' + suffix ||
    entry.id !== credentialEntryId({ table, key })
  ) throw new Error('retained credential locator differs');
  await app.requireScope('auth:' + suffix, false);
  const file: SnapshotFile = {
    kind: 'tenants',
    id: binding.server,
    path: 'tenants/' + await keyFor(binding.server) + '/data.db',
  };
  const { claim, original } = await readSourceArchiveOwner(
    db,
    app,
    identity,
    entry,
    binding,
    file,
    function readCredential(db, grant) {
      const { context, incarnation } = grant.body.transcript.body;
      return readArchivedCredential(
        db,
        context.node,
        incarnation,
        table,
        key,
        localpart,
      );
    },
  );
  if (
    !original ||
    createHash('sha256').update(original.bytes).digest('hex') !== entry.digest
  ) {
    throw new Error('retained credential bytes differ');
  }
  const input: CredentialInput = {
    table,
    key,
    localpart,
    bytes: original.bytes,
  };
  return await placeRetained(db, binding, stillNegotiated, {
    stream: entry.resource,
    operationId: RESTORE_OPERATION_PREFIX + entry.id,
    payload: {
      kind: 'retained-credential',
      restore: { id: entry.id, digest: entry.digest },
      claim,
      input,
    },
    ...RETAINED_CREDENTIAL_CAPABILITY,
  });
}

async function publishDomain(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
  stillNegotiated: () => boolean,
) {
  const [owner, id] = entry.locator.key;
  const server = entry.locator.owner === 'store/' + serverFile.path;
  if (
    owner !== 'domain-operation' || entry.locator.key.length !== 2 ||
    entry.id !== id
  ) {
    throw new Error('retained domain locator differs');
  }
  const { claim, original } = await readSourceArchiveOwner(
    db,
    app,
    identity,
    entry,
    binding,
    server ? serverFile : {
      kind: 'tenants',
      id: binding.server,
      path: 'tenants/' + await keyFor(binding.server) + '/data.db',
    },
    function readDomain(db, grant) {
      const { context, incarnation } = grant.body.transcript.body;
      return readArchivedRegisterOperation(db, context.node, incarnation, id);
    },
  );
  if (
    !original || original.stream !== entry.resource ||
    serverDomainKind(original.kind) !== server ||
    createHash('sha256').update(canonicalJson(original)).digest('hex') !==
      entry.digest
  ) throw new Error('retained domain bytes differ');
  const stream = domainStream(
    domainAccount(original, binding.server),
    binding.server,
  );
  try {
    await app.requireScope(stream, false);
  } catch (error) {
    // An independent domain bootstrap may not have a stream at all yet.
    if (error instanceof MatrixError && error.status === 404) return false;
    throw error;
  }
  return await placeRetained(db, binding, stillNegotiated, {
    stream,
    operationId: RESTORE_OPERATION_PREFIX + id,
    payload: {
      kind: 'retained-domain',
      restore: { id, digest: entry.digest },
      claim,
      operation: original,
    },
    ...RETAINED_DOMAIN_CAPABILITY,
  });
}

async function publishKeyConsumption(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
  stillNegotiated: () => boolean,
) {
  const key = entry.locator.key;
  if (key[0] !== 'key_consumptions') return false;
  const suffix = '@' + key[1] + ':' + binding.server;
  if (
    key.length !== 6 || entry.id !== keyConsumptionEntryId(binding.server, key)
  ) {
    throw new Error('retained key consumption locator differs');
  }
  await app.requireScope('auth:' + suffix, false);
  const { claim, original } = await readSourceArchiveOwner(
    db,
    app,
    identity,
    entry,
    binding,
    {
      kind: 'tenants',
      id: binding.server,
      path: 'tenants/' + await keyFor(binding.server) + '/data.db',
    },
    function readConsumption(owner, grant) {
      const { context, incarnation } = grant.body.transcript.body;
      return readArchivedKeyConsumption(
        owner,
        binding.server,
        context.node,
        incarnation,
        key,
      );
    },
  );
  if (
    !original ||
    createHash('sha256').update(original.bytes).digest('hex') !== entry.digest
  ) {
    throw new Error('retained key consumption bytes differ');
  }
  return await placeRetained(db, binding, stillNegotiated, {
    stream: 'devices:' + suffix,
    operationId: RESTORE_OPERATION_PREFIX + entry.id,
    payload: {
      kind: 'retained-key-consumption',
      restore: { id: entry.id, digest: entry.digest },
      claim,
      input: original,
    },
    ...RETAINED_DEVICE_CAPABILITY,
  });
}

async function publishToDevice(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
  stillNegotiated: () => boolean,
) {
  const locator = entry.locator.key;
  if (
    locator.length !== 2 || entry.id !== toDeviceEntryId(locator[0], locator[1])
  ) {
    throw new Error('retained to-device locator differs');
  }
  const { claim, original } = await readSourceArchiveOwner(
    db,
    app,
    identity,
    entry,
    binding,
    {
      kind: 'tenants',
      id: binding.server,
      path: 'tenants/' + await keyFor(binding.server) + '/data.db',
    },
    function readToDevice(owner, grant) {
      const { context, incarnation } = grant.body.transcript.body;
      return readArchivedToDevice(owner, context.node, incarnation, locator);
    },
  );
  if (
    !original ||
    createHash('sha256').update(original.bytes).digest('hex') !== entry.digest
  ) {
    throw new Error('retained to-device bytes differ');
  }
  const suffix = '@' + original.localpart + ':' + binding.server;
  await app.requireScope('auth:' + suffix, false);
  return await placeRetained(db, binding, stillNegotiated, {
    stream: 'to-device:' + suffix,
    operationId: RESTORE_OPERATION_PREFIX + entry.id,
    payload: {
      kind: 'retained-to-device',
      claim,
      restore: { id: entry.id, digest: entry.digest },
      locator,
      bytes: original.bytes,
    },
    ...RETAINED_TO_DEVICE_CAPABILITY,
  });
}

async function publishMembership(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
  stillNegotiated: () => boolean,
) {
  const [owner, operation] = entry.locator.key;
  const stream = entry.resource;
  await app.requireScope(stream, false);
  const kind = owner === 'membership_operations'
    ? 'retained-invite'
    : 'retained-lifecycle';
  if (
    (owner !== 'membership_operations' && owner !== 'domain-operation') ||
    entry.locator.key.length !== 2 ||
    entry.id !==
      (kind === 'retained-invite'
        ? 'membership-invite:' + operation
        : operation)
  ) {
    throw new Error('retained membership locator differs');
  }
  const { claim, original } = await readSourceServerArchive(
    db,
    app,
    identity,
    entry,
    binding,
    function readMembership(owner, grant) {
      return readArchivedMembership(owner, grant, kind, operation);
    },
  );
  if (
    original?.stream !== stream ||
    createHash('sha256').update(original.bytes).digest('hex') !== entry.digest
  ) {
    throw new Error('retained membership bytes differ');
  }
  return await placeRetained(db, binding, stillNegotiated, {
    stream,
    operationId: RESTORE_OPERATION_PREFIX + entry.id,
    payload: {
      kind,
      restore: { id: entry.id, digest: entry.digest },
      claim,
      bytes: original.bytes,
    },
    ...RETAINED_MEMBERSHIP_CAPABILITY,
  });
}

async function readIngressInput(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
) {
  const [owner, origin, txnId] = entry.locator.key;
  const path = 'store/' + serverFile.path;
  if (
    entry.locator.archive !== identity.archiveDigest ||
    entry.locator.owner !== path || owner !== 'facade_ingress' ||
    entry.locator.key.length !== 3 || entry.resource !== origin
  ) throw new Error('retained ingress locator differs');
  const workspace = await Deno.makeTempDir({
    dir: app.directory,
    prefix: '.replay-',
  });
  try {
    await loadArchiveFile(
      db,
      restoreArchiveRoot(app.directory),
      entry,
      path,
      (fd) => copyVerifiedArchiveDb(fd, join(workspace, path)),
    );
    return await inspectSnapshot(
      app.store,
      join(workspace, 'store'),
      [serverFile],
      workspace,
      { server: serverSchema },
      (snapshot) =>
        snapshot.read(
          snapshot.files[0],
          async function readIngressOwner(archive) {
            const original = await archivedFacadeBinding(
              archive,
              binding.server,
            );
            const { context } = original.grant.body.transcript.body;
            if (
              original.fingerprint !== identity.oldBinding ||
              context.id === binding.id || context.node !== binding.node
            ) throw new Error('retained ingress lineage differs');
            const bytes = await readArchivedIngress(
              archive,
              original.grant,
              origin,
              txnId,
            );
            if (
              bytes === null ||
              createHash('sha256').update(bytes).digest('hex') !== entry.digest
            ) throw new Error('retained ingress bytes differ');
            return {
              kind: 'retained-ingress',
              restore: { id: entry.id, digest: entry.digest },
              claim: {
                archive: entry.locator.archive,
                retired: context.id,
                oldBinding: original.fingerprint,
              },
              origin,
              txnId,
              bytes,
            };
          },
        ),
    );
  } finally {
    await removeOwned(workspace);
  }
}

async function publishIngress(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  entry: StoredReplayEntry,
  binding: SelectedBinding,
  stillNegotiated: () => boolean,
): Promise<boolean> {
  const payload = await readIngressInput(db, app, identity, entry, binding);
  const row = JSON.parse(payload.bytes);
  const { transaction } = await verifyIngressRequest(
    payload.txnId,
    JSON.parse(row.evidence_json),
    binding.server,
  );
  for (const room of transactionRooms(transaction.pdus).keys()) {
    await app.requireScope('room:' + room, true);
  }
  return await placeRetained(db, binding, stillNegotiated, {
    stream: 'ingress:' + payload.origin,
    operationId: RESTORE_OPERATION_PREFIX + entry.id,
    payload,
    ...RETAINED_INGRESS_CAPABILITY,
  });
}

async function placeRetained(
  db: Database,
  binding: SelectedBinding,
  stillNegotiated: () => boolean,
  record: Capability & {
    stream: string;
    operationId: string;
    payload: unknown;
  },
): Promise<boolean> {
  return await db.tx(async function placeRetainedRecord(conn) {
    if (!stillNegotiated() || !await binding.matches(conn, 'exact')) {
      return false;
    }
    const [held] = await conn.query(
      "SELECT 1 FROM facade_records WHERE peer='home' AND direction='out' AND source=? AND incarnation=? AND operation_id=?",
      [binding.node, binding.nodeIncarnation, record.operationId],
    );
    await appendRecord(conn, 'home', {
      ...record,
      source: binding.node,
      incarnation: binding.nodeIncarnation,
    });
    return !held;
  });
}

async function publishRoom(
  db: Database,
  app: ReplayApp,
  identity: LogIdentity,
  unit: readonly StoredReplayEntry[],
  binding: SelectedBinding,
  stillNegotiated: () => boolean,
): Promise<boolean> {
  const [entry] = unit;
  const roomId = entry.resource, stream = 'room:' + roomId;
  await app.requireScope(stream, true);
  const roomFile: SnapshotFile = {
    kind: 'rooms',
    id: roomId,
    path: 'rooms/' + await keyFor(roomId) + '/data.db',
  };
  if (
    !unit.every((member) =>
      member.resource === roomId &&
      member.locator.archive === identity.archiveDigest &&
      member.locator.owner === 'store/' + roomFile.path &&
      member.locator.key.length === 1 &&
      member.id === stream + ':' + member.locator.key[0]
    )
  ) throw new Error('retained room locator differs');
  const workspace = await Deno.makeTempDir({
    dir: app.directory,
    prefix: '.replay-',
  });
  try {
    const files = [serverFile, roomFile];
    for (const file of files) {
      const path = 'store/' + file.path;
      await loadArchiveFile(
        db,
        restoreArchiveRoot(app.directory),
        entry,
        path,
        (fd) => copyVerifiedArchiveDb(fd, join(workspace, path)),
      );
    }
    const payload = await inspectSnapshot(
      app.store,
      join(workspace, 'store'),
      files,
      workspace,
      { server: serverSchema, room: roomSchema },
      async function loadRoomEvidence(snapshot) {
        const original = await snapshot.read(
          snapshot.files[0],
          (archive) => archivedFacadeBinding(archive, binding.server),
        );
        const { context, key } = original.grant.body.transcript.body;
        if (
          original.fingerprint !== identity.oldBinding ||
          context.id === binding.id || context.node !== binding.node
        ) throw new Error('retained room lineage differs');
        const input = await snapshot.read(
          snapshot.files[1],
          (archive) =>
            readArchivedRoomInput(
              archive,
              unit.map((member) => member.locator.key[0]),
            ),
        );
        const members = unit.map(({ id, digest }) => ({ id, digest }));
        if (
          !input.bytes.every((bytes, index) =>
            createHash('sha256').update(bytes).digest('hex') ===
              members[index].digest &&
            typeof JSON.parse(bytes).signatures?.[binding.server]
                ?.[key.keyId] === 'string'
          )
        ) throw new Error('retained room bytes differ');
        return {
          kind: 'retained-room',
          roomId,
          restore: {
            ...members[0],
            ...(entry.locator.unit ? { members } : {}),
          },
          retired: context.id,
          oldBinding: original.fingerprint,
          ...input,
        };
      },
    );
    return await placeRetained(db, binding, stillNegotiated, {
      stream,
      operationId: RESTORE_OPERATION_PREFIX + entry.id,
      payload,
      ...RETAINED_ROOM_CAPABILITY,
    });
  } finally {
    await removeOwned(workspace);
  }
}

/** Opt-in composition. Authenticated hello selects the fresh pairing; the
 * same pump is woken by ordinary projection and durable source ACKs. */
export function startRestoreReplay(log: Database, app: ReplayApp) {
  let selected: SelectedBinding | null = null;
  let running: Promise<void> | undefined;
  let dirty = false;

  async function publishReady() {
    do {
      dirty = false;
      const binding = selected;
      if (!binding) return;
      const identity = await restoreLogIdentity(log);
      if (!identity) return;
      const entries = await restoredReplayEntries(log);
      const negotiated = () => selected?.fingerprint === binding.fingerprint;
      for (const [entry] of nextReplayBatch(entries, 'domain')) {
        try {
          if (
            await publishDomain(log, app, identity, entry, binding, negotiated)
          ) {
            app.changed();
          }
        } catch (error) {
          if (
            !(error instanceof MatrixError && error.status === 503) &&
            !(error instanceof LinkError && error.code === 'LINK_UNAVAILABLE')
          ) app.blocked(entry, error);
        }
      }
      for (const [entry] of nextReplayBatch(entries, 'device')) {
        try {
          if (
            await publishKeyConsumption(
              log,
              app,
              identity,
              entry,
              binding,
              negotiated,
            )
          ) {
            app.changed();
          }
        } catch (error) {
          if (
            !(error instanceof MatrixError && error.status === 503) &&
            !(error instanceof LinkError && error.code === 'LINK_UNAVAILABLE')
          ) app.blocked(entry, error);
        }
      }
      for (const [entry] of nextReplayBatch(entries, 'todevice')) {
        try {
          if (
            await publishToDevice(
              log,
              app,
              identity,
              entry,
              binding,
              negotiated,
            )
          ) app.changed();
        } catch (error) {
          if (
            !(error instanceof MatrixError && error.status === 503) &&
            !(error instanceof LinkError && error.code === 'LINK_UNAVAILABLE')
          ) app.blocked(entry, error);
        }
      }
      for (const [entry] of nextReplayBatch(entries, 'credential')) {
        try {
          if (
            await publishCredential(
              log,
              app,
              identity,
              entry,
              binding,
              negotiated,
            )
          ) app.changed();
        } catch (error) {
          if (
            !(error instanceof MatrixError && error.status === 503) &&
            !(error instanceof LinkError && error.code === 'LINK_UNAVAILABLE')
          ) app.blocked(entry, error);
        }
      }
      for (const [entry] of nextReplayBatch(entries, 'membership')) {
        try {
          if (
            await publishMembership(
              log,
              app,
              identity,
              entry,
              binding,
              negotiated,
            )
          ) app.changed();
        } catch (error) {
          if (
            !(error instanceof MatrixError && error.status === 503) &&
            !(error instanceof LinkError && error.code === 'LINK_UNAVAILABLE')
          ) app.blocked(entry, error);
        }
      }
      for (const [entry] of nextReplayBatch(entries, 'ingress')) {
        try {
          if (
            await publishIngress(
              log,
              app,
              identity,
              entry,
              binding,
              negotiated,
            )
          ) app.changed();
        } catch (error) {
          if (
            !(error instanceof MatrixError && error.status === 503) &&
            !(error instanceof LinkError && error.code === 'LINK_UNAVAILABLE')
          ) app.blocked(entry, error);
        }
      }
      for (const unit of nextReplayBatch(entries, 'room')) {
        try {
          if (
            await publishRoom(log, app, identity, unit, binding, negotiated)
          ) {
            app.changed();
          }
        } catch (error) {
          if (
            !(error instanceof MatrixError && error.status === 503) &&
            !(error instanceof LinkError && error.code === 'LINK_UNAVAILABLE')
          ) app.blocked(unit[0], error);
        }
      }
    } while (dirty);
  }

  function changed() {
    dirty = true;
    return running ??= publishReady().finally(function replayIdle() {
      running = undefined;
    });
  }

  function hello(binding: SelectedBinding, supported: boolean) {
    selected = supported ? binding : null;
    return changed();
  }

  return { hello, changed };
}
