import { DatabaseSync } from 'node:sqlite';
import type { SqlValue, Storage } from '#root/commons/runtime.ts';

/** Real SQLite, synchronous rollback, controllable platform alarm failures.
 * Runtime parity itself is tested separately with two independent celld roots. */
export function testStorage() {
  const db = new DatabaseSync(':memory:');
  const queries: { query: string; args: SqlValue[] }[] = [];
  let alarm: number | null = null;
  let failSql = '';
  let failAlarm = false;
  let onDelete: (() => Promise<void>) | null = null;
  const storage: Storage = {
    sql: {
      exec<T extends Record<string, SqlValue>>(
        query: string,
        ...args: SqlValue[]
      ) {
        queries.push({ query, args });
        if (failSql && query.includes(failSql)) {
          throw new Error('injected storage failure');
        }
        return db.prepare(query).all(
          ...args.map((arg) =>
            arg instanceof ArrayBuffer ? new Uint8Array(arg) : arg
          ),
        ) as T[];
      },
    },
    transactionSync<T>(run: () => T): T {
      db.exec('BEGIN');
      try {
        const result = run();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    getAlarm() {
      return Promise.resolve(alarm);
    },
    setAlarm(time) {
      if (failAlarm) return Promise.reject(new Error('injected alarm failure'));
      alarm = time;
      return Promise.resolve();
    },
    async deleteAlarm() {
      if (onDelete) await onDelete();
      alarm = null;
    },
  };
  return {
    storage,
    queries,
    fire() {
      alarm = null;
    },
    alarm: () => alarm,
    failSql(value: string) {
      failSql = value;
    },
    failAlarm(value: boolean) {
      failAlarm = value;
    },
    onDelete(value: (() => Promise<void>) | null) {
      onDelete = value;
    },
    close: () => db.close(),
  };
}
