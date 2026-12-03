// Per-user public replication shares the room owner's cross-file completion
// contract; private tenant state never enters these records.
import type { Store } from '#engine/store/index.ts';
import { onTenantStream } from '#engine/tenant/streams.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import { publicUserOf } from '#engine/tenant/public-replica.ts';
import { appendHomeRecord, type Journal } from './journal.ts';
import { homeGeneration } from './restore-author.ts';
import type { Pairings } from './pairing.ts';
import {
  integer,
  LinkError,
  type LinkRecord,
  object,
  type Stream,
} from './protocol.ts';
import { applyReplicaScope } from './scopes.ts';

export async function exportPublicReplica(
  store: Store,
  tenant: Tenant,
  localpart: string,
  peer: string,
  pairing: string,
): Promise<LinkRecord | null> {
  const db = await store.server();
  const scope = 'public:@' + localpart + ':' + tenant.serverName;
  for (;;) {
    const generation = await homeGeneration(db, pairing);
    const [prior] = await db.query(
      'SELECT source_cut FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
      [peer, generation, scope],
    );
    const after = prior ? Number(prior.source_cut) : 0;
    const view = await tenant.tx((tx) =>
      tx.publicReplica.export(localpart, tenant.serverName)
    );
    if (prior && view.cut === after) return null;
    if (view.cut < after) {
      throw new LinkError('LINK_DIVERGED', 'public source cut regressed');
    }
    const record = await db.tx(async (conn) => {
      const [binding] = await conn.query(
        "SELECT node,state FROM facade_pairings WHERE id=? AND side='home'",
        [pairing],
      );
      if (binding?.node !== peer || binding.state !== 'paired') {
        throw new LinkError(
          'LINK_UNPAIRED',
          'public export requires active pairing',
          403,
        );
      }
      if (await homeGeneration(conn, pairing) !== generation) return null;
      const [current] = await conn.query(
        'SELECT source_cut FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
        [peer, generation, scope],
      );
      if ((current ? Number(current.source_cut) : 0) !== after) return null;
      const record = await appendHomeRecord(conn, peer, pairing, {
        source: 'home',
        stream: scope,
        type: 'public-replica',
        version: 1,
        operationId: `public:${pairing}:${view.userId}:${view.cut}`,
        payload: { kind: 'public-replica', after, view },
      });
      await conn.execute(
        'INSERT INTO facade_exports(peer,incarnation,scope,source_cut) VALUES(?,?,?,?) ON CONFLICT(peer,incarnation,scope) DO UPDATE SET source_cut=excluded.source_cut',
        [peer, generation, scope, view.cut],
      );
      return record;
    });
    if (record) return record;
  }
}

export class PublicReplicas {
  constructor(
    private readonly store: Store,
    private readonly tenant: Tenant,
    private readonly pairings: Pairings,
  ) {}

  async apply(journal: Journal, stream: Stream): Promise<boolean> {
    const record = await journal.next('home', stream);
    if (!record) return false;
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
    return await applyReplicaScope({
      db: await this.store.server(),
      pairings: this.pairings,
      self: this.tenant.serverName,
      journal,
      stream,
      record,
      scope: 'public:' + view.userId,
      after,
      cut: view.cut,
      apply: async () => {
        await this.tenant.tx((tx) =>
          tx.publicReplica.install(view, this.tenant.serverName)
        );
        return { userId: view.userId, cut: view.cut };
      },
    });
  }
}

export function startPublicExports(
  options: {
    store: Store;
    tenant: Tenant;
    peer: string;
    pairing: string;
    changed(): void;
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
                      if (record) options.changed();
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
