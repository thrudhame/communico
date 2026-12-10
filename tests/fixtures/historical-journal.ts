import {
  FACADE_LEGACY_RECORDS_SQL,
  FACADE_PENDING_STATUS_SQL,
  FACADE_RECORD_PAYLOADS_SQL,
} from '#engine/server/facade-schema.ts';
import type { Store } from '#engine/store/index.ts';

/** Seed through today's producers while all non-journal tables are historical. */
export async function openHistoricalJournalForSeed(store: Store) {
  await (await store.server()).tx(
    async (conn) => {
      await conn.exec(FACADE_RECORD_PAYLOADS_SQL);
      await conn.exec(FACADE_PENDING_STATUS_SQL);
    },
    {
      mode: 'deferred',
    },
  );
}

/** Restore the genuine legacy journal shape before reopening for migration. */
export async function sealHistoricalJournalSeed(store: Store) {
  await (await store.server()).tx((conn) =>
    conn.exec(`
    ALTER TABLE facade_records RENAME TO facade_records_seed;
    ${FACADE_LEGACY_RECORDS_SQL}
    INSERT INTO facade_records(rowid,peer,direction,source,incarnation,stream,sequence,operation_id,hash,bytes,record_json,result_json)
      SELECT r.id,r.peer,r.direction,r.source,r.incarnation,r.stream,r.sequence,r.operation_id,r.hash,r.bytes,p.record_json,p.result_json
      FROM facade_records_seed r JOIN facade_record_payloads p ON p.id=r.id;
    DROP TABLE facade_records_seed;
    DROP TABLE facade_record_payloads;
  `), { mode: 'deferred' });
}
