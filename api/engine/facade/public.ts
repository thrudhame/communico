// Per-user public replication shares the room owner's cross-file completion
// contract; private tenant state never enters these records.
import type { Store } from '#engine/store/index.ts';
import { onTenantStream } from '#engine/tenant/streams.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import {
  installPublicUser,
  publicUserOf,
} from '#engine/tenant/public-replica.ts';
import {
  commitLinkApplication,
  readLinkApplication,
} from '#engine/tenant/link-applications.ts';
import type { Conn } from '#engine/store/db.ts';
import { appendRecord, type Journal } from './journal.ts';
import { notifyExportChange } from './export-wakes.ts';
import { Pairings } from './pairing.ts';
import {
  integer,
  LinkError,
  type LinkRecord,
  object,
  type Stream,
} from './protocol.ts';
import { applyTenantPrefix, finishTenantPrefix } from './scopes.ts';

export async function exportPublicReplica(
  store: Store,
  tenant: Tenant,
  localpart: string,
  peer: string,
  pairing: string,
): Promise<LinkRecord | null> {
  const db = await store.server();
  const binding = await Pairings.captureHomeExportBinding(db, peer, pairing);
  const unchanged = binding.verificationCheck();
  const scope = 'public:@' + localpart + ':' + tenant.serverName;
  for (;;) {
    const [prior] = await db.query(
      'SELECT source_cut FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
      [peer, pairing, scope],
    );
    const after = prior ? Number(prior.source_cut) : 0;
    const view = await tenant.tx((tx) =>
      tx.publicReplica.export(localpart, tenant.serverName)
    );
    const record = await db.tx(async function finishPublicExport(conn) {
      conn.admit(unchanged);
      if (!await binding.matches(conn, 'exact')) {
        throw new LinkError(
          'LINK_UNAVAILABLE',
          'public export binding changed',
          503,
        );
      }
      const [current] = await conn.query(
        'SELECT source_cut FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
        [peer, pairing, scope],
      );
      if (
        !!prior !== !!current ||
        (current && Number(current.source_cut) !== after)
      ) return undefined;
      if (prior && view.cut === after) return null;
      if (view.cut < after) {
        throw new LinkError('LINK_DIVERGED', 'public source cut regressed');
      }
      const record = await appendRecord(conn, peer, {
        source: 'home',
        incarnation: pairing,
        stream: scope,
        type: 'public-replica',
        version: 1,
        operationId: `public:${pairing}:${view.userId}:${view.cut}`,
        payload: { kind: 'public-replica', after, view },
      });
      await conn.execute(
        'INSERT INTO facade_exports(peer,incarnation,scope,source_cut) VALUES(?,?,?,?) ON CONFLICT(peer,incarnation,scope) DO UPDATE SET source_cut=excluded.source_cut',
        [peer, pairing, scope, view.cut],
      );
      return record;
    });
    if (record !== undefined) return record;
  }
}

export class PublicReplicas {
  constructor(
    private readonly store: Store,
    private readonly tenant: Tenant,
    private readonly pairings: Pairings,
  ) {}

  async apply(journal: Journal, stream: Stream): Promise<boolean> {
    const next = await journal.next('home', stream);
    if (!next) return false;
    const record = next;
    if (record.type !== 'public-replica' || record.version !== 1) {
      throw new LinkError('LINK_CAPABILITY_MISMATCH', 'not a public replica');
    }
    const payload = object(record.payload);
    if (payload.kind !== 'public-replica') {
      throw new LinkError('LINK_BAD_RECORD', 'unknown public operation', 400);
    }
    const view = publicUserOf(payload.view, this.tenant.serverName);
    const after = integer(payload.after);
    if (view.cut < after) {
      throw new LinkError('LINK_DIVERGED', 'public source cut regressed');
    }
    const self = this.tenant.serverName;
    const scope = 'public:' + view.userId;
    if (record.source !== 'home' || record.stream !== scope) {
      throw new LinkError(
        'LINK_IDENTITY_MISMATCH',
        'public replica differs from scope',
        403,
      );
    }
    const db = await this.store.server();
    const tenant = await this.store.tenant(self);
    const result = { userId: view.userId, cut: view.cut };
    const stage = {
      db,
      journal,
      stream,
      tenant,
      after,
      cut: view.cut,
    };
    function validatePublicResult(application: { result: unknown }) {
      const saved = object(application.result);
      if (saved.userId !== result.userId || saved.cut !== result.cut) {
        throw new LinkError(
          'LINK_DIVERGED',
          'public receipt differs from source cut',
        );
      }
      return Promise.resolve();
    }
    const [pending] = await db.query(
      'SELECT pending_hash FROM facade_scopes WHERE incarnation=? AND scope=?',
      [record.incarnation, scope],
    );
    if (pending?.pending_hash === record.hash) {
      const receipt = await readLinkApplication(tenant, 'home', record);
      if (receipt) {
        return await finishTenantPrefix(
          {
            ...stage,
            peer: 'home',
            prefix: [record],
            async ready(conn: Conn) {
              const [current] = await conn.query(
                "SELECT 1 FROM facade_pairings WHERE id=? AND side='facade' AND state='paired'",
                [record.incarnation],
              );
              return current !== undefined;
            },
            result: function publicResult() {
              return result;
            },
          },
          receipt,
          validatePublicResult,
        );
      }
    }
    return await applyTenantPrefix(
      {
        ...stage,
        pairings: this.pairings,
        self,
        record,
        scope,
      },
      function applyPublicStage(admission) {
        return commitLinkApplication(
          tenant,
          'home',
          record,
          async function commitPublicSnapshot(conn) {
            await installPublicUser(conn, view, self);
            return { result, projectionRevision: 0 };
          },
          {
            admit: function admitPublicStage(conn) {
              conn.admit(admission.nativeCheck);
              return Promise.resolve();
            },
          },
        );
      },
      validatePublicResult,
      result,
    );
  }
}

export function startPublicExports(
  options: {
    store: Store;
    tenant: Tenant;
    peer: string;
    pairing: string;
    changed(streams: readonly Stream[]): void;
    failed(error: unknown, user?: string): void;
  },
) {
  let stopped = false;
  let scanning: Promise<void> | undefined;
  const running = new Map<string, Promise<void>>();
  const rerun = new Set<string>();
  let dirty = false;
  const wake = () => {
    if (stopped) return;
    dirty = true;
    scanning ??= (async () => {
      try {
        do {
          dirty = false;
          try {
            const users = await options.tenant.tx((tx) =>
              tx.publicReplica.users()
            );
            for (const user of users) {
              if (stopped) break;
              if (running.has(user)) {
                rerun.add(user);
                continue;
              }
              const work = (async () => {
                try {
                  do {
                    rerun.delete(user);
                    try {
                      const record = await exportPublicReplica(
                        options.store,
                        options.tenant,
                        user,
                        options.peer,
                        options.pairing,
                      );
                      notifyExportChange(record, options.changed);
                    } catch (error) {
                      options.failed(error, user);
                    }
                  } while (!stopped && rerun.delete(user));
                } finally {
                  running.delete(user);
                }
              })();
              running.set(user, work);
            }
          } catch (error) {
            options.failed(error);
          }
        } while (!stopped && dirty);
      } finally {
        scanning = undefined;
      }
    })();
  };
  const untenant = onTenantStream(
    (store, tenant, source, publicKeysChanged) => {
      if (
        (source === 'local' || publicKeysChanged) && store === options.store &&
        tenant === options.tenant.serverName
      ) wake();
    },
  );
  let closed: Promise<void> | undefined;
  return {
    wake,
    close: () =>
      closed ??= (async () => {
        stopped = true;
        untenant();
        await scanning;
        await Promise.all(running.values());
      })(),
  };
}
