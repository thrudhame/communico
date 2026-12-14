import { parse } from '@std/toml';
import { basename, join, resolve } from '@std/path';
import type { LoadedConfig } from '#engine/config.ts';
import { archivedFacadeBinding } from '#engine/facade/pairing.ts';
import {
  type LogIdentity,
  recordRetainedArchiveFile,
  restoredReplayEntries,
  writeArchivePrefix,
} from '#engine/facade/restore-log.ts';
import { roomSchema } from '#engine/room/schema.ts';
import { beginRecovery } from '#engine/server/recovery.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { withCandidateStore } from '#engine/store/candidate.ts';
import { removeOwned } from '#engine/store/files.ts';
import { openStore, type SnapshotFile } from '#engine/store/index.ts';
import { type CapturedStore, inspectSnapshot } from '#engine/store/inspect.ts';
import { withRestoreTarget } from '#engine/store/restore.ts';
import {
  archiveBlobName,
  stageArchiveBlob,
} from '#engine/store/restore-archive.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import {
  roamingInboxRestoreInventory,
  roamingKeyRestoreInventory,
} from '#engine/tenant/restore-work.ts';
import { auditSnapshot } from './audit.ts';
import type { Manifest } from './manifest.ts';
import { type RestoreReport, writeRestoreReport } from './report.ts';
import {
  type RestoreBundle,
  unpackRestoreBundle,
  verifyRestoreBundle,
} from './restore.ts';
import { inventoryArchivePrefix } from './work.ts';
import {
  ARCHIVE_MANIFEST,
  verifiedArchivePayloads,
  verifyInheritedArchiveFiles,
} from './archive-payloads.ts';

const schemas = {
  room: roomSchema,
  tenant: tenantSchema,
  server: serverSchema,
};
const emptyFiles: SnapshotFile[] = [{
  kind: 'server',
  id: null,
  path: 'server/data.db',
}];

/** The live roots begin empty. The archived signing identity is available
 * only to local mode's separate read-only view, never to the new replica. */
export async function prepareFacadeLogRestore(
  bundle: string,
  settings: LoadedConfig,
): Promise<{ path: string; media: string; report: RestoreReport }> {
  const source = await verifyRestoreBundle(bundle, settings, true);
  const { manifest, descriptor: manifestFile } = source;
  const { config } = settings;
  if (
    config.server.role !== 'facade' ||
    config.server.name !== manifest.serverName
  ) {
    throw new Error('restore requires the same logical facade server');
  }
  const archiveDigest = manifestFile.sha256;
  const path = resolve(config.store.dir), media = resolve(config.media.root);
  return await withRestoreTarget(
    config.store,
    media,
    { archive: true },
    async (target) => {
      const unpack = await Deno.makeTempDir({
        dir: target.store,
        prefix: '.archive-',
      });
      let report: RestoreReport;
      try {
        const { audit, files, archivedStore, inherited } =
          await auditFacadeArchive(
            source,
            settings,
            unpack,
          );
        await Deno.writeFile(join(unpack, ARCHIVE_MANIFEST), source.bytes, {
          createNew: true,
          mode: 0o600,
        });
        const {
          log,
          entries,
          denial,
          roamingKeysWithheld,
          roamingInboxWithheld,
        } = await inspectSnapshot(
          config.store,
          archivedStore,
          files,
          unpack,
          schemas,
          (snapshot) =>
            captureArchivePrefix(
              snapshot,
              archiveDigest,
              manifest.serverName,
              audit.tenants,
            ),
        );
        const byArchive = new Map(
          [...inherited].map(([archive, { files }]) => [archive, files]),
        );
        byArchive.set(
          archiveDigest,
          new Map(
            [...manifest.payloads, manifestFile].map((
              file,
            ) => [file.path, file]),
          ),
        );
        const retained = new Map<
          string,
          { archive: string; path: string; size: number; sha256: string }
        >();
        for (
          const [archive, paths] of restoreArchivePaths(
            manifest,
            archiveDigest,
            entries,
          )
        ) {
          for (const path of paths) {
            const file = byArchive.get(archive)?.get(path);
            if (!file) {
              throw new Error(
                'restore entry references a missing archive payload',
              );
            }
            const digest = archiveBlobName(file.sha256);
            const input = archive !== archiveDigest
              ? join(unpack, 'archive', digest)
              : join(unpack, path);
            await stageArchiveBlob(input, join(target.archive!, digest), file);
            retained.set(JSON.stringify([archive, path]), { ...file, archive });
          }
        }
        const store = await openStore({ ...config.store, dir: target.store }, {
          schemas,
        });
        await store.close();
        report = await withCandidateStore(
          config.store,
          target.store,
          emptyFiles,
          schemas,
          async (candidate) => {
            const [server] = candidate.files;
            const recovery = await candidate.tx(server, async (conn) => {
              for (
                const file of retained.values()
              ) await recordRetainedArchiveFile(conn, file.archive, file);
              await writeArchivePrefix(conn, log, entries);
              if (denial) {
                for (const row of denial.digests) {
                  await conn.execute(
                    'INSERT INTO facade_retired_session_digests(log,predecessor,digest,refresh) VALUES(?,?,?,?)',
                    [log.id, denial.predecessor, row.hash, row.refresh],
                  );
                }
              }
              return await beginRecovery(conn);
            });
            const report: RestoreReport = {
              format: 1,
              id: recovery.reportId,
              epoch: recovery.epoch,
              backupId: manifest.backupId,
              cut: {
                started: manifest.cut.startedAt,
                completed: manifest.cut.endedAt,
              },
              restoredAt: new Date().toISOString(),
              audits: {
                databases: audit.databases,
                historicalUnheldReceipts: audit.historicalUnheldReceipts,
              },
              migrations: audit.databases.map((f) => ({
                kind: f.kind,
                id: f.id,
                from: f.schemaVersion,
                to: f.kind === 'rooms'
                  ? roomSchema.version
                  : f.kind === 'tenants'
                  ? tenantSchema.version
                  : serverSchema.version,
              })),
              sanitation: {
                archivedCredentialsNotInstalled: true,
                archivedClaimableKeysNotInstalled: true,
                roamingKeysWithheld,
                roamingInboxWithheld,
              },
              pendingWork: entries.map(({ id, family, resource, digest }) => ({
                id,
                family,
                resource,
                digest,
              })),
              warnings: [
                'The archive cut is the recovery limit. Writes absent from both the archive and home cannot be recovered.',
              ],
              facadeLog: log,
            };
            await writeRestoreReport(candidate, target.store, report);
            return report;
          },
        );
      } finally {
        await removeOwned(unpack);
      }
      await target.promote();
      return { path, media, report };
    },
  );
}

/** Preserve the complete verified read cut, separately from replay eligibility.
 * Config and other deployment artifacts are not part of the runtime view. */
export function restoreArchivePaths(
  manifest: {
    readonly [K in 'databases' | 'media']: readonly Pick<
      Manifest[K][number],
      'path'
    >[];
  },
  archive: string,
  entries: readonly {
    locator: { archive: string; files: readonly string[] };
  }[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const paths = new Map([[
    archive,
    new Set([
      ARCHIVE_MANIFEST,
      ...manifest.databases.map((file) => file.path),
      ...manifest.media.map((file) => file.path),
    ]),
  ]]);
  for (const { locator } of entries) {
    let group = paths.get(locator.archive);
    if (!group) paths.set(locator.archive, group = new Set([ARCHIVE_MANIFEST]));
    for (const path of locator.files) group.add(path);
  }
  return paths;
}

/** Verify both archive consumers against the same physical identities, schema,
 * retention inventory and media cut before they admit any native facts. */
export async function auditFacadeArchive(
  source: RestoreBundle,
  settings: LoadedConfig,
  unpack: string,
) {
  const { manifest } = source;
  await unpackRestoreBundle(source, settings, unpack);
  const effective = manifest.deployment.find((f) =>
    f.node === 'config.effective'
  )!;
  const archived = parse(
    await Deno.readTextFile(
      join(unpack, 'deployment', basename(effective.path)),
    ),
  );
  if ((archived.server as { role?: unknown } | undefined)?.role !== 'facade') {
    throw new Error('restore source is not a facade archive');
  }
  const files = manifest.databases.map((file) => ({
    kind: file.kind,
    id: file.id,
    path: file.path.slice('store/'.length),
  }));
  const archivedStore = join(unpack, 'store');
  const audit = await auditSnapshot(
    settings.config.store,
    archivedStore,
    files,
    manifest.serverName,
    unpack,
  );
  const archivedSchemas = new Map(
    manifest.databases.map((f) => [f.path, f.schemaVersion]),
  );
  if (
    audit.databases.some((f) => archivedSchemas.get(f.path) !== f.schemaVersion)
  ) throw new Error('restore database schema does not match manifest');
  if (JSON.stringify(audit.tenants) !== JSON.stringify(manifest.tenants)) {
    throw new Error('restore signing identity does not match manifest');
  }
  const byMedia = new Set(
    manifest.media.map((m) => JSON.stringify([m.tenant, m.id, m.path])),
  );
  const sizes = new Map(manifest.payloads.map((p) => [p.path, p.size]));
  if (
    audit.media.length !== byMedia.size ||
    audit.media.some((m) =>
      !byMedia.has(JSON.stringify([m.tenant, m.id, m.path])) ||
      sizes.get(m.path) !== m.size
    )
  ) throw new Error('restore uploaded media inventory mismatch');
  verifiedArchivePayloads(manifest, audit.archive);
  const inherited = await verifyInheritedArchiveFiles(
    unpack,
    manifest.serverName,
    audit.archive,
  );
  return { audit, files, archivedStore, inherited };
}

export async function readFacadeArchiveBinding(
  snapshot: CapturedStore,
  serverName: string,
  tenants: readonly { id: string; keyId: string; publicKey: string }[],
) {
  const server = snapshot.files.find((file) => file.kind === 'server')!;
  const binding = await snapshot.read(
    server,
    (db) => archivedFacadeBinding(db, serverName),
  );
  const author = binding.grant.body.transcript.body;
  const identity = tenants.find((tenant) => tenant.id === serverName);
  if (
    !identity || identity.keyId !== author.key.keyId ||
    identity.publicKey !== author.key.publicKey
  ) {
    throw new Error(
      'restore facade signing identity does not match archived enrollment',
    );
  }
  return binding;
}

async function captureArchivePrefix(
  snapshot: CapturedStore,
  archiveDigest: string,
  serverName: string,
  tenants: readonly { id: string; keyId: string; publicKey: string }[],
) {
  const binding = await readFacadeArchiveBinding(snapshot, serverName, tenants);
  const server = snapshot.files.find((file) => file.kind === 'server')!;
  const log: LogIdentity = {
    id: crypto.randomUUID(),
    archiveDigest,
    oldBinding: binding.fingerprint,
  };
  const held = await snapshot.read(server, restoredReplayEntries);
  const byId = new Map(held.map((entry) => [entry.id, entry]));
  for (
    const entry of await inventoryArchivePrefix(
      snapshot,
      archiveDigest,
      binding.grant,
    )
  ) {
    const prior = byId.get(entry.id);
    if (!prior) {
      byId.set(entry.id, { ...entry, provenance: 'archive', result: null });
    } else if (prior.digest !== entry.digest) {
      throw new Error('restore archive changes an inherited work identity');
    }
  }
  const { context, incarnation } = binding.grant.body.transcript.body;
  const tenant = snapshot.files.find((file) =>
    file.kind === 'tenants' && file.id === serverName
  );
  // At archive installation we cannot know which access rows the surviving
  // home will later supply. Keep the predecessor's digest even if that row
  // eventually also has a tenant-side denial proof, never its credential.
  const denial = tenant && {
    predecessor: incarnation,
    digests: await snapshot.read(tenant, (db) =>
      db.query(
        'SELECT hash,refresh FROM session_authority WHERE node=? AND incarnation=? ORDER BY hash',
        [context.node, incarnation],
      )),
  };
  const roamingKeysWithheld = tenant &&
    await snapshot.read(tenant, roamingKeyRestoreInventory);
  const roamingInboxWithheld = tenant &&
    await snapshot.read(tenant, roamingInboxRestoreInventory);
  return {
    log,
    entries: [...byId.values()],
    denial,
    roamingKeysWithheld,
    roamingInboxWithheld,
  };
}
