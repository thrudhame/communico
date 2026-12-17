import { type Conn, operations } from '#engine/store/db.ts';
import type { Store } from '#engine/store/index.ts';
import type { Tenant } from '#engine/tenant/index.ts';

/** Observe even idempotent append attempts, which leave no new SQL rows. */
export function observeFacadeExport(
  store: Store,
  tenant: Tenant,
  beforeSign?: () => Promise<void>,
) {
  const calls = { signed: 0, appends: 0, writes: [] as string[] };
  const openServer = store.server;
  store.server = async () => {
    const db = await openServer.call(store);
    return operations((fn, options) =>
      db.tx((conn) =>
        fn(
          new Proxy(conn, {
            get(target, key) {
              if (key === 'query' || key === 'execute') {
                return (sql: string, values?: Parameters<Conn['query']>[1]) => {
                  if (
                    sql.includes('SELECT p.record_json FROM facade_records') &&
                    sql.includes('r.operation_id=?')
                  ) calls.appends++;
                  if (/^(INSERT|UPDATE|DELETE) /.test(sql)) {
                    calls.writes.push(sql);
                  }
                  return target[key](sql, values);
                };
              }
              const value = Reflect.get(target, key);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          }),
        ), options), db.path);
  };
  const tenantSigner = tenant.signer;
  tenant.signer = (...args) => {
    const signer = tenantSigner.apply(tenant, args);
    return {
      ...signer,
      async sign(bytes) {
        calls.signed++;
        await beforeSign?.();
        return await signer.sign(bytes);
      },
    };
  };
  return {
    calls,
    restore() {
      store.server = openServer;
      tenant.signer = tenantSigner;
    },
  };
}
