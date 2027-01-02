import type { Database } from '#engine/store/db.ts';
import {
  COMMONS_JOB_STATES,
  CommonsDeliveryDivergence,
  commonsJobAttempts,
  commonsJobResult,
  commonsState,
  protectedDeliveryRows,
  recordCommonsDivergence,
  validateCommonsCompletion,
} from '#engine/server/delivery.ts';

/** Durable status also works from a CLI process without the live coordinator.
 * Never include signed jobs, Authorization, evidence or remote response bodies. */
export async function commonsDeliveryStatus(
  db: Database,
  destination: string | null,
) {
  if (!(await db.query('SELECT 1 FROM commons_binding')).length) return null;
  const destinations = await db.query(
    'SELECT destination FROM commons_destinations WHERE (? IS NULL OR destination=?) ORDER BY destination',
    [destination, destination],
  );
  return await Promise.all(
    destinations.map(async function destinationStatus(row) {
      const peer = String(row.destination);
      let retainedPdus: number | null = null;
      let divergence: string | null = null;
      try {
        retainedPdus = await db.tx(async (tx) =>
          (await protectedDeliveryRows(tx, peer)).length
        );
      } catch (error) {
        if (!(error instanceof CommonsDeliveryDivergence)) throw error;
        await recordCommonsDivergence(db, error);
        divergence = 'local-delivery-divergence';
      }
      const [counts] = await db.query(
        "SELECT (SELECT COUNT(*) FROM outbox WHERE destination=? AND state='pending') AS pdus,(SELECT COUNT(*) FROM edu_outbox WHERE destination=? AND state='pending') AS edus,(SELECT COUNT(*) FROM outbox WHERE destination=? AND state='pending' AND commons_missing_data=1) AS missing",
        [peer, peer, peer],
      );
      const jobs = await db.query(
        'SELECT txn_id,state,diagnostic,result,digest,refused_attempt,resume_attempt FROM commons_jobs WHERE destination=? ORDER BY txn_id',
        [peer],
      );
      const [capacity] = await db.query(
        'SELECT status FROM commons_delivery_status WHERE destination=?',
        [peer],
      );
      const held = retainedPdus === null ? [] : await db.query(
        "SELECT 1 FROM outbox o WHERE o.destination=? AND o.state='pending' AND o.capacity_bytes IS NOT NULL AND NOT EXISTS(SELECT 1 FROM federation_batches b,json_each(b.pdu_rows) r WHERE b.destination=o.destination AND json_extract(r.value,'$.room')=o.room AND json_extract(r.value,'$.pos')=o.pos AND json_extract(r.value,'$.event')=o.event AND json_extract(r.value,'$.addedMs')=o.added_ms AND json_extract(r.value,'$.incarnation')=o.commons_incarnation) LIMIT 1",
        [peer],
      );
      const jobStatuses = [];
      for (const job of jobs) {
        const state = commonsState(job.state, COMMONS_JOB_STATES);
        let result = null;
        let valid = false;
        let attempts = {
          refusedAttempt: null as number | null,
          resumeAttempt: null as number | null,
        };
        try {
          result = commonsJobResult(peer, job.state, job.result);
          attempts = commonsJobAttempts(
            peer,
            job.state,
            job.refused_attempt,
            job.resume_attempt,
          );
          if (
            job.state === 'settled-awaiting-ack' || job.state === 'acknowledged'
          ) {
            await validateCommonsCompletion(db, peer, String(job.txn_id));
          }
          valid = true;
        } catch (error) {
          if (!(error instanceof CommonsDeliveryDivergence)) throw error;
          await recordCommonsDivergence(db, error);
          divergence = 'local-delivery-divergence';
        }
        jobStatuses.push({
          txnId: String(job.txn_id),
          state: state === null ? 'divergent' : state,
          receipt: [
            'handed-off',
            'answered',
            'refused',
            'settled-awaiting-ack',
            'acknowledged',
          ].includes(String(job.state)),
          result: result !== null,
          pendingAck: job.state === 'settled-awaiting-ack' &&
            valid,
          refusal: job.state === 'refused',
          digest: valid && divergence === null && job.state === 'refused'
            ? String(job.digest)
            : null,
          attempt: valid && divergence === null && job.state === 'refused'
            ? attempts.refusedAttempt
            : null,
          resume: valid && divergence === null && job.state === 'refused'
            ? attempts.refusedAttempt === null
              ? 'unavailable'
              : attempts.resumeAttempt === null
              ? 'available'
              : 'queued'
            : null,
          eventErrors: result === null
            ? 0
            : Object.values(result.body.pdus).filter((value) =>
              value.error !== undefined
            ).length,
          diagnostic: [
              'transaction-capacity-mismatch',
              'private-link-unavailable',
              'remote-refused',
            ].includes(String(job.diagnostic))
            ? String(job.diagnostic)
            : null,
        });
      }
      return {
        destination: peer,
        pendingPdus: Number(counts.pdus),
        pendingReliableEdus: Number(counts.edus),
        missingData: Number(counts.missing) > 0 ? 'pdu-data-unavailable' : null,
        retainedPdus,
        divergence: divergence ??
          (capacity?.status === 'local-delivery-divergence'
            ? 'local-delivery-divergence'
            : null),
        capacity: held.length
          ? 'transaction-capacity-mismatch'
          : capacity?.status === 'transaction-capacity-mismatch'
          ? 'transaction-capacity-mismatch'
          : null,
        jobs: jobStatuses,
      };
    }),
  );
}
