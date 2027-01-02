import { assertEquals } from '@std/assert';
import type { Database } from '#engine/store/db.ts';
import type { FrozenBatch } from '#engine/server/delivery.ts';

/** Seed the pre-Commons EDU-only ownership cut without current-schema owners. */
export async function freezeHistoricalEduBatch(
  server: Database,
  destination: string,
  batch: FrozenBatch,
): Promise<void> {
  assertEquals(batch.rows, []);
  await server.tx(async function freezeHistoricalBatch(tx) {
    for (const source of batch.sources) {
      assertEquals(
        (await tx.query(
          "SELECT 1 FROM edu_outbox WHERE source=? AND destination=? AND state='pending'",
          [source, destination],
        )).length,
        1,
      );
    }
    assertEquals(
      await tx.execute('INSERT INTO federation_batches VALUES(?,?,?,?,?)', [
        destination,
        batch.txnId,
        batch.body,
        JSON.stringify(batch.rows),
        JSON.stringify(batch.sources),
      ]),
      1,
    );
    await tx.execute(
      'INSERT INTO counters VALUES(?,1) ON CONFLICT(name) DO UPDATE SET value=value+1',
      ['delivery-turn:' + destination],
    );
  });
}
