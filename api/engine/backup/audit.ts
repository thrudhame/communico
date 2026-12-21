// Compose domain audits over private store-owned inspection copies. Neither
// archived files nor a live app are opened, rolled forward or served here.
import { type CapturedQuery, inspectSnapshot } from '#engine/store/inspect.ts';
import type { SnapshotFile, StoreConfig } from '#engine/store/index.ts';
import { roomSchema } from '#engine/room/schema.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { auditRoom } from '#engine/room/backup-audit.ts';
import { auditTenant } from '#engine/tenant/backup-audit.ts';
import { auditServer } from '#engine/server/backup-audit.ts';
import { auditFailure } from './checks.ts';
import type { Manifest } from './manifest.ts';
import { auditTables } from './contracts.ts';
import { retainedArchiveFiles } from '#engine/facade/restore-log.ts';

type MediaLocation = Manifest['media'][number];
type AuditedMedia = MediaLocation & { size: number; backed: boolean };

export async function activeFacadePairing(
  db: CapturedQuery,
): Promise<string | null> {
  const [row] = await db.query(
    "SELECT id FROM facade_pairings WHERE side='facade' AND state='paired' LIMIT 1",
  );
  return row ? String(row.id) : null;
}

export function verifyBackupMediaInventory(
  auditMedia: readonly AuditedMedia[],
  manifestMedia: readonly MediaLocation[],
  payloadSizes: ReadonlyMap<string, number>,
): void {
  function identity({ tenant, id, path }: MediaLocation): string {
    return JSON.stringify([tenant, id, path]);
  }
  const remaining = new Map(auditMedia.map((item) => [identity(item), item]));
  const mismatch = 'restore uploaded media inventory mismatch';
  for (const item of manifestMedia) {
    const key = identity(item);
    const audited = remaining.get(key);
    if (!audited || payloadSizes.get(item.path) !== audited.size) {
      throw new Error(mismatch);
    }
    remaining.delete(key);
  }
  for (const item of remaining.values()) {
    if (!item.backed) throw new Error(mismatch);
  }
}

export async function auditSnapshot(
  config:
    & Pick<StoreConfig, 'library' | 'checkpointlogbytes'>
    & Partial<Pick<StoreConfig, 'dir'>>,
  root: string,
  files: readonly SnapshotFile[],
  serverName: string,
  workspace: string,
) {
  return await inspectSnapshot(config, root, files, workspace, {
    room: roomSchema,
    tenant: tenantSchema,
    server: serverSchema,
  }, async (snapshot) => {
    const databases: Manifest['databases'] = [];
    const tenants: Manifest['tenants'] = [];
    const media: AuditedMedia[] = [];
    const server = snapshot.files.find((f) => f.kind === 'server')!;
    const activePairing = await snapshot.read(server, async (db) => {
      await auditTables(db, server.kind);
      return await activeFacadePairing(db);
    });
    for (const file of snapshot.files) {
      if (file.kind === 'server') continue;
      await snapshot.read(file, (db) => auditTables(db, file.kind));
      let heads: Record<string, number>;
      if (file.kind === 'rooms') {
        heads = await snapshot.read(file, (db) => auditRoom(db, file.id!));
      } else {
        const result = await snapshot.read(
          file,
          (db) => auditTenant(db, file.id!, activePairing),
        );
        tenants.push(result.identity);
        media.push(...result.media);
        heads = result.heads;
      }
      databases.push({ ...file, path: 'store/' + file.path, heads });
    }
    if (!tenants.some((t) => t.id === serverName)) {
      auditFailure('configured server identity missing');
    }
    const result = await auditServer(snapshot, server, databases);
    databases.unshift({
      ...server,
      path: 'store/' + server.path,
      heads: result.heads,
    });
    return {
      databases,
      tenants,
      media,
      archive: await snapshot.read(server, retainedArchiveFiles),
      historicalUnheldReceipts: result.historicalUnheldReceipts,
    };
  });
}
