import type { Conn, Database } from '#engine/store/db.ts';

type Publication = { epoch: number; pending: number };
const publications = new Map<string, WeakRef<Publication>>();
const enlisted = new WeakMap<Conn, Set<Publication>>();
const collected = new FinalizationRegistry<string>(
  function forgetPublication(path) {
    if (!publications.get(path)?.deref()) publications.delete(path);
  },
);

// Independent capabilities for the same server file share its epoch.
export function authorityPublication(server: Database): Publication {
  let state = publications.get(server.path)?.deref();
  if (!state) {
    state = { epoch: 0, pending: 0 };
    publications.set(server.path, new WeakRef(state));
    collected.register(state, server.path);
  }
  return state;
}

export function stableAuthorityEpoch(state: Readonly<Publication>) {
  return state.pending === 0 ? state.epoch : undefined;
}

/** Enlist only writes that change the committed facade authority. */
export function publishAuthorityAtCommit(server: Database, conn: Conn): void {
  const state = authorityPublication(server);
  let states = enlisted.get(conn);
  if (!states) enlisted.set(conn, states = new Set());
  if (states.has(state)) return;
  conn.admit(Object.assign(function checkAuthorityPublication() {}, {
    permits: [{
      async run<T>(commit: () => Promise<T>): Promise<T> {
        state.pending++;
        try {
          return await commit();
        } finally {
          // This permit cannot distinguish a rejected acknowledgement from a
          // confirmed rollback; conservatively invalidate either outcome.
          state.epoch++;
          state.pending--;
        }
      },
    }],
  }));
  states.add(state);
}
