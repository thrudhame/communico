import type { Conn } from '#engine/store/db.ts';
import type { SigningUsage } from '#engine/e2ee-signing.ts';
import { nextCounter } from './accountdata.ts';

type SigningRow = {
  usage: SigningUsage;
  id: string;
  json: string;
  revision?: number;
};

/** Replace the active rows and cover their revisions in the same attempt.
 * Local writes allocate once; imports retain the source's row revisions. */
export async function storeSigningRevision(
  conn: Conn,
  localpart: string,
  write:
    | { kind: 'local'; rows: readonly SigningRow[] }
    | { kind: 'import'; rows: readonly Required<SigningRow>[] },
): Promise<void> {
  const localRevision = write.kind === 'local'
    ? await nextCounter(conn, 'cross_signing')
    : null;
  if (write.kind === 'import' && write.rows.length) {
    await conn.execute(
      `INSERT INTO counters(name,value) VALUES('cross_signing',?)
      ON CONFLICT(name) DO UPDATE SET value=excluded.value WHERE counters.value<excluded.value`,
      [Math.max(...write.rows.map((row) => row.revision))],
    );
  }
  await conn.execute('DELETE FROM cross_signing_keys WHERE localpart=?', [
    localpart,
  ]);
  for (const row of write.rows) {
    await conn.execute('INSERT INTO cross_signing_keys VALUES(?,?,?,?,?)', [
      localpart,
      row.usage,
      row.id,
      row.json,
      row.revision ?? localRevision,
    ]);
  }
}
