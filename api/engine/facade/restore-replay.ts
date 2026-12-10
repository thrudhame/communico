import { createHash } from 'node:crypto';
import { join } from '@std/path';
import { MatrixError } from '#engine/matrix-error.ts';
import { readArchivedIngress } from '#engine/server/restore-work.ts';
import { serverSchema } from '#engine/server/schema.ts';
import type { Database } from '#engine/store/db.ts';
import { removeOwned } from '#engine/store/files.ts';
import type { SnapshotFile, StoreConfig } from '#engine/store/index.ts';
import { inspectSnapshot } from '#engine/store/inspect.ts';
import {
  copyVerifiedArchiveDb,
  restoreArchiveRoot,
} from '#engine/store/restore-archive.ts';
import { transactionRooms } from '#engine/federation/transactions.ts';
import { verifyIngressRequest } from './mailbox.ts';
import { appendRecord } from './journal.ts';
import { archivedFacadeBinding, type SelectedBinding } from './pairing.ts';
import { LinkError, RETAINED_INGRESS_CAPABILITY } from './protocol.ts';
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
  return await db.tx(async function placeRetainedIngress(conn) {
    if (!stillNegotiated() || !await binding.matches(conn, 'exact')) {
      return false;
    }
    const stream = 'ingress:' + payload.origin;
    const operationId = RESTORE_OPERATION_PREFIX + entry.id;
    const [held] = await conn.query(
      "SELECT 1 FROM facade_records WHERE peer='home' AND direction='out' AND source=? AND incarnation=? AND operation_id=?",
      [binding.node, binding.nodeIncarnation, operationId],
    );
    await appendRecord(conn, 'home', {
      source: binding.node,
      incarnation: binding.nodeIncarnation,
      stream,
      ...RETAINED_INGRESS_CAPABILITY,
      operationId,
      payload,
    });
    return !held;
  });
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
      const byId = new Map(entries.map((entry) => [entry.id, entry]));
      for (const candidate of nextReplayBatch(entries, 'ingress')) {
        const entry = byId.get(candidate.id)!;
        try {
          if (
            await publishIngress(
              log,
              app,
              identity,
              entry,
              binding,
              () => selected?.fingerprint === binding.fingerprint,
            )
          ) app.changed();
        } catch (error) {
          if (
            !(error instanceof MatrixError && error.status === 503) &&
            !(error instanceof LinkError && error.code === 'LINK_UNAVAILABLE')
          ) app.blocked(entry, error);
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
