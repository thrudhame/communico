// Durable EDU work and frozen mixed envelopes are server-owned delivery truth.
import type { Conn, Database } from '#engine/store/db.ts';
import type { OutboxDueRow } from '#engine/server/read.ts';
import { canonicalJson } from '#engine/canonical.ts';
import { createHash } from 'node:crypto';
import { validateSignedJob } from '#engine/commons/job.ts';
import { type MatrixResult, matrixResult } from '#engine/commons/result.ts';

export async function enqueueRoomDelivery(
  tx: Pick<Conn, 'execute'>,
  room: string,
  pos: number,
  event: string,
  destinations: readonly string[],
  addedMs: number,
) {
  for (const destination of destinations) {
    await tx.execute(
      `INSERT INTO outbox(room,pos,destination,event,state,attempts,next_attempt_ms,added_ms)
       VALUES(?,?,?,?,'pending',0,0,?) ON CONFLICT DO NOTHING`,
      [room, pos, destination, event, addedMs],
    );
  }
}

export type ReliableEdu = {
  source: string;
  edu_type: string;
  content: Record<string, unknown>;
};
export type FrozenBatch = {
  txnId: string;
  body: string;
  rows: OutboxDueRow[];
  sources: string[];
};
export type DispatchEnvelope = Pick<FrozenBatch, 'txnId' | 'body'> & {
  destination: string;
};
export type Dispatch = (
  envelope: DispatchEnvelope,
  signal?: AbortSignal,
) => Promise<unknown>;

export type Settlement = (
  tx: Conn,
  envelope: DispatchEnvelope,
  response: unknown,
) => Promise<void>;

export async function commonsDestination(
  tx: Pick<Conn, 'query'>,
  destination: string,
): Promise<boolean> {
  return (await tx.query(
    'SELECT 1 FROM commons_destinations WHERE destination=? AND EXISTS(SELECT 1 FROM commons_binding)',
    [destination],
  )).length !== 0;
}

/** Local ownership failures are destination-scoped, never peer verdicts.
 * Messages are fixed symbols; no stored bytes or credentials escape here. */
export class CommonsDeliveryDivergence extends Error {
  constructor(readonly destination: string, readonly reason: string) {
    super('Commons ' + reason + ' diverged');
  }
}

/** Persist only a fixed local disposition, never damaged bytes or error text. */
export async function recordCommonsDivergence(
  db: Database,
  error: CommonsDeliveryDivergence,
): Promise<void> {
  await db.execute(
    "INSERT INTO commons_delivery_status VALUES(?,'local-delivery-divergence') ON CONFLICT(destination) DO UPDATE SET status=excluded.status",
    [error.destination],
  );
}

/** Transport budget failures park locally, never changing the peer ladder. */
export async function recordDeliveryCapacity(
  tx: Pick<Conn, 'execute'>,
  destination: string,
  mismatch: boolean,
): Promise<void> {
  if (mismatch) {
    await tx.execute(
      "INSERT INTO commons_delivery_status VALUES(?,'transaction-capacity-mismatch') ON CONFLICT(destination) DO UPDATE SET status=excluded.status WHERE commons_delivery_status.status!='local-delivery-divergence'",
      [destination],
    );
  } else {
    await tx.execute(
      "DELETE FROM commons_delivery_status WHERE destination=? AND status='transaction-capacity-mismatch'",
      [destination],
    );
  }
}

function deliveryHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function selectionDigest(
  destination: string,
  txnId: string,
  bodyDigest: string,
  rows: OutboxDueRow[],
  sources: string[],
): string {
  return deliveryHash(
    canonicalJson([destination, txnId, bodyDigest, rows, sources]),
  );
}

type CommonsSelection = {
  batch: FrozenBatch;
  digest: string;
  preparedDigest: string | null;
  jobState: typeof COMMONS_JOB_STATES[number] | null;
};

export const COMMONS_JOB_STATES = [
  'prepared',
  'handed-off',
  'answered',
  'refused',
  'settled-awaiting-ack',
  'acknowledged',
] as const;

/** JSON state names are literal protocol strings, never coercible values. */
export function commonsState<T extends string>(
  value: unknown,
  states: readonly T[],
): T | null {
  return typeof value === 'string' && states.includes(value as T)
    ? value as T
    : null;
}

export function positiveCommonsAttempt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Refusal history survives handoff and completion; permission never does. */
export function commonsJobAttempts(
  destination: string,
  state: unknown,
  refused: unknown,
  resume: unknown,
): { refusedAttempt: number | null; resumeAttempt: number | null } {
  if (
    commonsState(state, COMMONS_JOB_STATES) === null ||
    !(refused === null || positiveCommonsAttempt(refused)) ||
    !(resume === null || positiveCommonsAttempt(resume)) ||
    (state === 'prepared' && refused !== null) ||
    (state !== 'refused' && resume !== null) ||
    (resume !== null && (refused === null || resume !== refused))
  ) throw new CommonsDeliveryDivergence(destination, 'stored refusal');
  return { refusedAttempt: refused, resumeAttempt: resume };
}

/** Stored verdicts are local evidence only after the same Matrix validation as
 * the wire response. Never let damaged JSON become a peer failure or an ACK. */
export function commonsJobResult(
  destination: string,
  state: unknown,
  result: unknown,
): MatrixResult | null {
  try {
    const typed = commonsState(state, COMMONS_JOB_STATES);
    if (typed === null) throw new Error('state');
    if (
      ['answered', 'settled-awaiting-ack', 'acknowledged'].includes(
        typed,
      )
    ) {
      const raw = JSON.parse(String(result));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('result');
      }
      const validated = matrixResult(raw.status, raw.body);
      if (canonicalJson(validated) !== canonicalJson(raw)) {
        throw new Error('result');
      }
      return validated;
    }
    if (result !== null) throw new Error('result');
    return null;
  } catch {
    throw new CommonsDeliveryDivergence(destination, 'stored verdict');
  }
}

/** An ACK belongs to completed local work, not a job-state assertion alone.
 * A later selection for a different ID is independent of this receipt. */
export async function validateCommonsCompletion(
  tx: Pick<Conn, 'query'>,
  destination: string,
  txnId: string,
): Promise<void> {
  const residual = await tx.query(
    'SELECT 1 FROM commons_selections WHERE destination=? AND txn_id=? UNION ALL SELECT 1 FROM federation_batches WHERE destination=? AND txn_id=?',
    [destination, txnId, destination, txnId],
  );
  if (residual.length) {
    throw new CommonsDeliveryDivergence(destination, 'local completion');
  }
}

/** The one transaction-scoped delivery owner. The immutable receipt is proof;
 * the dispatch batch is only a projection. Never adopt or repair partial state. */
export async function commonsDeliveryOwner(
  tx: Pick<Conn, 'query'>,
  destination: string,
): Promise<CommonsSelection | null> {
  if (!await commonsDestination(tx, destination)) return null;
  function fail(reason: string): never {
    throw new CommonsDeliveryDivergence(destination, reason);
  }
  const [receipt] = await tx.query(
    'SELECT * FROM commons_selections WHERE destination=?',
    [destination],
  );
  const [projection] = await tx.query(
    'SELECT * FROM federation_batches WHERE destination=?',
    [destination],
  );
  const jobs = await tx.query(
    "SELECT * FROM commons_jobs WHERE destination=? AND state NOT IN ('settled-awaiting-ack','acknowledged')",
    [destination],
  );
  for (const job of jobs) {
    commonsJobResult(destination, job.state, job.result);
    commonsJobAttempts(
      destination,
      job.state,
      job.refused_attempt,
      job.resume_attempt,
    );
  }
  if (!receipt) {
    if (projection || jobs.length) fail('selection ownership');
    return null;
  }
  if (!projection) fail('frozen envelope');
  let batch!: FrozenBatch;
  try {
    batch = {
      txnId: String(receipt.txn_id),
      body: String(projection.body),
      rows: JSON.parse(String(receipt.pdu_rows)),
      sources: JSON.parse(String(receipt.edu_sources)),
    };
    if (!Array.isArray(batch.rows) || !Array.isArray(batch.sources)) {
      fail('selection receipt');
    }
    if (
      projection.txn_id !== receipt.txn_id ||
      deliveryHash(batch.body) !== receipt.body_digest ||
      canonicalJson(JSON.parse(String(projection.pdu_rows))) !==
        canonicalJson(batch.rows) ||
      canonicalJson(JSON.parse(String(projection.edu_sources))) !==
        canonicalJson(batch.sources) ||
      selectionDigest(
          destination,
          batch.txnId,
          String(receipt.body_digest),
          batch.rows,
          batch.sources,
        ) !== receipt.digest
    ) fail('selection receipt');
  } catch (error) {
    if (error instanceof CommonsDeliveryDivergence) throw error;
    fail('selection receipt');
  }
  const preparedDigest = receipt.prepared_digest === null
    ? null
    : String(receipt.prepared_digest);
  const [job] = await tx.query(
    'SELECT * FROM commons_jobs WHERE destination=? AND txn_id=?',
    [destination, receipt.txn_id],
  );
  if (job) {
    commonsJobResult(destination, job.state, job.result);
    commonsJobAttempts(
      destination,
      job.state,
      job.refused_attempt,
      job.resume_attempt,
    );
  }
  if (jobs.some((other) => other.txn_id !== receipt.txn_id)) {
    fail('selection ownership');
  }
  if (preparedDigest === null) {
    if (job) fail('prepared ownership');
  } else {
    if (!job || job.digest !== preparedDigest || job.state === 'acknowledged') {
      fail('prepared ownership');
    }
    const [binding] = await tx.query(
      'SELECT home,generation FROM commons_binding',
    );
    try {
      const raw = JSON.parse(String(job.job));
      const signed = validateSignedJob(raw, String(binding.home));
      if (
        job.generation !== binding.generation ||
        signed.destination !== destination || signed.txnId !== receipt.txn_id ||
        signed.body !== batch.body ||
        canonicalJson(signed) !== canonicalJson(raw) ||
        deliveryHash(canonicalJson(signed)) !== preparedDigest ||
        ![
          'prepared',
          'handed-off',
          'answered',
          'refused',
          'settled-awaiting-ack',
        ].includes(String(job.state))
      ) fail('prepared ownership');
    } catch (error) {
      if (error instanceof CommonsDeliveryDivergence) throw error;
      fail('prepared ownership');
    }
  }
  for (const row of batch.rows) {
    if (row.destination !== destination || !row.incarnation) {
      fail('frozen PDU association');
    }
    if (await retiredDeliveryRow(tx, destination, batch.txnId, row)) continue;
    if (
      !(await tx.query(
        "SELECT 1 FROM outbox WHERE destination=? AND room=? AND pos=? AND event=? AND added_ms=? AND commons_incarnation=? AND state='pending'",
        [
          destination,
          row.room,
          row.pos,
          row.event,
          row.addedMs,
          row.incarnation!,
        ],
      )).length
    ) fail('frozen PDU association');
  }
  for (const source of batch.sources) {
    if (
      !(await tx.query(
        "SELECT 1 FROM edu_outbox WHERE destination=? AND source=? AND state='pending'",
        [destination, source],
      )).length
    ) fail('frozen EDU association');
  }
  return {
    batch,
    digest: String(receipt.digest),
    preparedDigest,
    jobState: job ? commonsState(job.state, COMMONS_JOB_STATES) : null,
  };
}

/** Shared mutation-side protection, read inside the writer's transaction.
 * Binding precedes freezing, so signing and the first submit have no gap. */
export async function protectedDeliveryRows(
  tx: Pick<Conn, 'query'>,
  destination: string,
  page?: readonly OutboxDueRow[],
): Promise<OutboxDueRow[]> {
  if (!await commonsDestination(tx, destination)) return [];
  const owner = await commonsDeliveryOwner(tx, destination);
  const protectedRows: OutboxDueRow[] = [];
  const keys = page && new Set(page.map(deliveryRowKey));
  const seen = new Set<string>();
  if (owner) {
    for (const row of owner.batch.rows) {
      // Retirement is an exception for the old association only, never a
      // protection grant to a replacement at the same position.
      if (
        (!keys || keys.has(deliveryRowKey(row))) &&
        !seen.has(deliveryRowKey(row)) &&
        !await retiredDeliveryRow(tx, destination, owner.batch.txnId, row)
      ) {
        protectedRows.push(row);
        seen.add(deliveryRowKey(row));
      }
    }
  }
  // Expiry already read capacity with each exact page identity. Re-querying
  // even a bounded result can scan the entire destination for every page.
  const held: readonly OutboxDueRow[] = page
    ? page.filter((row) => row.capacityHeld === true)
    : (await tx.query(
      "SELECT * FROM outbox WHERE destination=? AND state='pending' AND capacity_bytes IS NOT NULL",
      [destination],
    )).map((row) => ({
      room: String(row.room),
      pos: Number(row.pos),
      destination,
      event: String(row.event),
      addedMs: Number(row.added_ms),
      seq: 0,
      attempts: Number(row.attempts),
      incarnation: row.commons_incarnation === null
        ? undefined
        : String(row.commons_incarnation),
    }));
  for (const identity of held) {
    const key = deliveryRowKey(identity);
    if ((!keys || keys.has(key)) && !seen.has(key)) {
      protectedRows.push(identity);
      seen.add(key);
    }
  }
  return protectedRows;
}

/** Exact association identity within one destination. Tuple encoding avoids
 * delimiter collisions and supports linear full-set readers. */
export function deliveryRowKey(
  row: Pick<OutboxDueRow, 'room' | 'pos' | 'event' | 'addedMs' | 'incarnation'>,
): string {
  return canonicalJson([
    row.room,
    row.pos,
    row.event,
    row.addedMs,
    row.incarnation ?? null,
  ]);
}

export function sameDeliveryRow(
  row: Pick<OutboxDueRow, 'room' | 'pos' | 'event' | 'addedMs' | 'incarnation'>,
  other: Pick<
    OutboxDueRow,
    'room' | 'pos' | 'event' | 'addedMs' | 'incarnation'
  >,
): boolean {
  return deliveryRowKey(row) === deliveryRowKey(other);
}

/** Classification belongs to the exact queue cut read before any room await.
 * A fitting read alone never releases a previously held obligation. */
export async function classifyDeliveryRow(
  tx: Conn,
  row: OutboxDueRow,
  bytes: number | null,
  limit: number,
  cutoff?: number,
): Promise<'stale' | 'held' | 'missing' | 'usable' | 'expired'> {
  if (!row.incarnation || !await commonsDestination(tx, row.destination)) {
    return 'stale';
  }
  const owner = await commonsDeliveryOwner(tx, row.destination);
  const [actual] = await tx.query(
    "SELECT capacity_bytes FROM outbox WHERE destination=? AND room=? AND pos=? AND event=? AND added_ms=? AND commons_incarnation=? AND state='pending'",
    [
      row.destination,
      row.room,
      row.pos,
      row.event,
      row.addedMs,
      row.incarnation,
    ],
  );
  if (!actual || (cutoff !== undefined && row.addedMs > cutoff)) return 'stale';
  await tx.execute(
    "UPDATE outbox SET commons_missing_data=? WHERE destination=? AND room=? AND pos=? AND event=? AND added_ms=? AND commons_incarnation=? AND state='pending'",
    [
      bytes === null ? 1 : null,
      row.destination,
      row.room,
      row.pos,
      row.event,
      row.addedMs,
      row.incarnation,
    ],
  );
  if (bytes === null) return 'missing';
  if (
    cutoff !== undefined &&
    (actual.capacity_bytes !== null ||
      (owner && owner.batch.rows.some((held) => sameDeliveryRow(held, row)) &&
        !await retiredDeliveryRow(tx, row.destination, owner.batch.txnId, row)))
  ) return 'held';
  if (bytes > limit) {
    await tx.execute(
      "UPDATE outbox SET capacity_bytes=? WHERE destination=? AND room=? AND pos=? AND event=? AND added_ms=? AND commons_incarnation=? AND state='pending'",
      [
        bytes,
        row.destination,
        row.room,
        row.pos,
        row.event,
        row.addedMs,
        row.incarnation,
      ],
    );
    return 'held';
  }
  if (cutoff === undefined) return 'usable';
  await tx.execute(
    "UPDATE outbox SET state='failed' WHERE destination=? AND room=? AND pos=? AND event=? AND added_ms=? AND commons_incarnation=? AND state='pending' AND added_ms<=?",
    [
      row.destination,
      row.room,
      row.pos,
      row.event,
      row.addedMs,
      row.incarnation,
      cutoff,
    ],
  );
  return 'expired';
}

export async function retiredDeliveryRow(
  tx: Pick<Conn, 'query'>,
  destination: string,
  txnId: string,
  row: OutboxDueRow,
): Promise<boolean> {
  return (await tx.query(
    "SELECT 1 FROM commons_retired_rows r JOIN commons_retired_rooms g ON g.room=r.room AND g.generation=r.room_generation WHERE r.destination=? AND r.txn_id=? AND r.room=? AND r.pos=? AND r.event=? AND r.added_ms=? AND r.incarnation=? AND r.incarnation!='' AND r.room_generation!=''",
    [
      destination,
      txnId,
      row.room,
      row.pos,
      row.event,
      row.addedMs,
      row.incarnation ?? null,
    ],
  )).length !== 0;
}

/** Recheck both frozen bytes and every original association before granting
 * custody or settlement. A proven room retirement is the only exception. */
export async function validateFrozenEnvelope(
  tx: Conn,
  envelope: DispatchEnvelope,
): Promise<FrozenBatch> {
  const owner = await commonsDeliveryOwner(tx, envelope.destination);
  const batch = owner?.batch;
  if (
    !batch || batch.txnId !== envelope.txnId || batch.body !== envelope.body
  ) {
    throw new CommonsDeliveryDivergence(
      envelope.destination,
      'frozen envelope',
    );
  }
  return batch;
}

/** Room unlink owns row deletion. Retire an ungranted selection, otherwise
 * retain its exact associations so completion cannot touch a recreated room. */
export async function retireCommonsRoom(
  tx: Conn,
  room: string,
  generation: string | null,
): Promise<void> {
  const destinations = await tx.query(
    'SELECT destination FROM commons_destinations WHERE EXISTS(SELECT 1 FROM commons_binding)',
  );
  for (const { destination } of destinations) {
    const owner = await commonsDeliveryOwner(tx, String(destination));
    if (generation === null) {
      const pending = await tx.query(
        "SELECT 1 FROM outbox WHERE destination=? AND room=? AND state='pending' LIMIT 1",
        [destination, room],
      );
      if (
        pending.length
      ) {
        throw new CommonsDeliveryDivergence(
          String(destination),
          'room retirement generation',
        );
      }
      for (const row of owner?.batch.rows ?? []) {
        if (
          row.room === room &&
          !await retiredDeliveryRow(
            tx,
            String(destination),
            owner!.batch.txnId,
            row,
          )
        ) {
          throw new CommonsDeliveryDivergence(
            String(destination),
            'room retirement generation',
          );
        }
      }
      continue;
    }
    if (!owner) continue;
    const batch = owner.batch;
    const retired = batch.rows.filter((row) => row.room === room);
    if (!retired.length) continue;
    if (owner.preparedDigest === null) {
      await retireUngrantableBatch(tx, {
        destination: String(destination),
        txnId: batch.txnId,
        body: batch.body,
      });
      continue;
    }
    for (const row of retired) {
      if (await retiredDeliveryRow(tx, String(destination), batch.txnId, row)) {
        continue;
      }
      await tx.execute(
        'INSERT OR IGNORE INTO commons_retired_rows VALUES(?,?,?,?,?,?,?,?)',
        [
          destination,
          batch.txnId,
          room,
          row.pos,
          row.event,
          row.addedMs,
          generation,
          row.incarnation ?? null,
        ],
      );
    }
  }
  if (generation !== null) {
    await tx.execute(
      'INSERT OR IGNORE INTO commons_retired_rooms VALUES(?,?)',
      [room, generation],
    );
  }
}

/** A local prerequisite can suspend an ordered stream without occupying a
 * transaction slot. The queue retains the source until successful delivery. */
export type EduAdmission = (edu: ReliableEdu) => {
  stream: string;
  ready(): Promise<boolean>;
} | null;

/** Only a dispatch owner that atomically retired an ungranted frozen batch
 * may signal that it is safe to select a new envelope. */
export class UnattemptedBatch extends Error {}

const DEVICE_CUT_RESET = 'device-cut-reset:';
const CURRENT_SIGNING = 'current-signing:';

export function enqueueCurrentSigning(
  tx: Conn,
  replacement: string,
  destination: string,
  user: string,
) {
  return enqueueEdu(
    tx,
    CURRENT_SIGNING + JSON.stringify([replacement, user]),
    destination,
    'm.signing_key_update',
    { user_id: user },
  );
}

/** Select current signing material only after the destination's immutable
 * bodies for this subject have completed. Check that queue and read the keys
 * in one snapshot: a rotation can update both, even behind this marker. */
async function selectEduContent(
  db: Pick<Conn, 'query'>,
  destination: string,
  edu: ReliableEdu,
): Promise<Record<string, unknown> | null> {
  if (
    edu.edu_type !== 'm.signing_key_update' ||
    !edu.source.startsWith(CURRENT_SIGNING)
  ) return edu.content;
  const user = edu.content.user_id;
  if (typeof user !== 'string') throw new Error('missing signing subject');
  const [current] = await db.query(
    `SELECT k.payload FROM public_signing_keys k WHERE k.subject=? AND NOT EXISTS (
      SELECT 1 FROM edu_outbox e WHERE e.destination=? AND e.state='pending'
        AND e.edu_type='m.signing_key_update' AND instr(e.source,?)!=1
        AND json_extract(e.payload,'$.user_id')=k.subject
    )`,
    [user, destination, CURRENT_SIGNING],
  );
  return current
    ? { ...JSON.parse(String(current.payload)), user_id: user }
    : null;
}

function deviceUpdateSubject(edu: ReliableEdu): string | undefined {
  const user = edu.content.user_id;
  if (edu.edu_type === 'm.device_list_update' && typeof user === 'string') {
    return user;
  }
}

/** A cut reset stands on its own for its subject. Keep looking for other
 * work, but do not offer this subject's suffix to admission in this batch. */
class DevicePrefixes {
  readonly #closed = new Set<string>();
  readonly #selected = new Set<string>();

  blocks(subject: string | undefined): boolean {
    return subject !== undefined && this.#closed.has(subject);
  }

  select(subject: string | undefined, source: string): boolean {
    if (subject === undefined) return true;
    if (source.startsWith(DEVICE_CUT_RESET)) {
      this.#closed.add(subject);
      return !this.#selected.has(subject);
    }
    this.#selected.add(subject);
    return true;
  }

  page(
    db: Database,
    destination: string,
    after: number,
    through: number,
    limit: number,
  ) {
    const subjectFilter = this.#closed.size
      ? "AND NOT (edu_type='m.device_list_update' AND COALESCE(json_extract(payload,'$.user_id') IN (SELECT value FROM json_each(?)),0)) "
      : '';
    return db.query(
      "SELECT source,edu_type,payload,enqueue_pos FROM edu_outbox WHERE destination=? AND state='pending' AND enqueue_pos>? AND enqueue_pos<=? " +
        subjectFilter + 'ORDER BY enqueue_pos LIMIT ?',
      [
        destination,
        after,
        through,
        ...(subjectFilter ? [JSON.stringify([...this.#closed])] : []),
        limit,
      ],
    );
  }
}

export async function enqueueEdu(
  tx: Conn,
  source: string,
  destination: string,
  type: string,
  content: Record<string, unknown>,
): Promise<void> {
  if (
    (await tx.query(
      'SELECT 1 FROM edu_outbox WHERE source=? AND destination=?',
      [source, destination],
    )).length
  ) return;
  await tx.execute(
    "UPDATE counters SET value=value+1 WHERE name='reliable-edus'",
  );
  const position = (await tx.query(
    "SELECT value FROM counters WHERE name='reliable-edus'",
  ))[0].value;
  await tx.execute(
    "INSERT INTO edu_outbox(source,destination,edu_type,payload,state,enqueue_pos) VALUES(?,?,?,?,'pending',?)",
    [source, destination, type, JSON.stringify(content), position],
  );
}

export async function pendingEdus(
  server: Database,
  destination: string,
  limit: number,
  admission?: EduAdmission,
): Promise<ReliableEdu[]> {
  const ready: ReliableEdu[] = [];
  const deferred = new Set<string>();
  const devicePrefixes = new DevicePrefixes();
  // Bound one scan to the work already visible here. Wakes latch concurrent
  // appends, even when every row in this scan was deferred.
  const through = Number(
    (await server.query(
      "SELECT MAX(enqueue_pos) AS pos FROM edu_outbox WHERE destination=? AND state='pending'",
      [destination],
    ))[0].pos ?? 0,
  );
  let after = 0;
  while (ready.length < limit) {
    const page = await devicePrefixes.page(
      server,
      destination,
      after,
      through,
      limit,
    );
    for (const row of page) {
      const edu = {
        source: String(row.source),
        edu_type: String(row.edu_type),
        content: JSON.parse(String(row.payload)),
      };
      const content = await selectEduContent(server, destination, edu);
      if (content === null) continue;
      edu.content = content;
      const subject = deviceUpdateSubject(edu);
      if (devicePrefixes.blocks(subject)) continue;
      const dependency = admission?.(edu);
      if (dependency) {
        if (deferred.has(dependency.stream)) continue;
        if (!await dependency.ready()) {
          deferred.add(dependency.stream);
          continue;
        }
      }
      if (!devicePrefixes.select(subject, edu.source)) continue;
      ready.push(edu);
      if (ready.length === limit) return ready;
    }
    if (page.length < limit) break;
    after = Number(page[page.length - 1].enqueue_pos);
  }
  return ready;
}

async function current(
  tx: Conn,
  destination: string,
  batch: FrozenBatch,
): Promise<boolean> {
  const commons = await commonsDestination(tx, destination);
  for (const row of batch.rows) {
    if (commons && !row.incarnation) return false;
    if (
      !(await tx.query(
        "SELECT 1 FROM outbox WHERE room=? AND pos=? AND destination=? AND state='pending' AND added_ms=? AND event=?" +
          (commons ? ' AND commons_incarnation=?' : ''),
        [
          row.room,
          row.pos,
          destination,
          row.addedMs,
          row.event,
          ...(commons ? [row.incarnation!] : []),
        ],
      )).length
    ) return false;
  }
  for (const source of batch.sources) {
    if (
      !(await tx.query(
        "SELECT 1 FROM edu_outbox WHERE source=? AND destination=? AND state='pending'",
        [source, destination],
      )).length
    ) return false;
  }
  return true;
}

export async function frozenBatch(
  server: Database,
  destination: string,
  retain = false,
): Promise<FrozenBatch | null> {
  return await server.tx(async (tx) => {
    if (await commonsDestination(tx, destination)) {
      const owner = await commonsDeliveryOwner(tx, destination);
      return owner ? owner.batch : null;
    }
    const batch = await readFrozenBatch(tx, destination);
    if (!batch) return null;
    // A distributed owner may already have dispatched these bytes. Local
    // pruning/expiry/retry cannot retire that unresolved logical-pair ID.
    if (retain || await current(tx, destination, batch)) return batch;
    // Expiry/prune/retry can retire PDU work. Re-form a new envelope with a
    // fresh id, leaving accepted reliable EDUs pending rather than expiring them.
    await tx.execute('DELETE FROM federation_batches WHERE destination=?', [
      destination,
    ]);
    return null;
  });
}

async function readFrozenBatch(
  tx: Pick<Conn, 'query'>,
  destination: string,
): Promise<FrozenBatch | null> {
  const [row] = await tx.query(
    'SELECT txn_id,body,pdu_rows,edu_sources FROM federation_batches WHERE destination=?',
    [destination],
  );
  return row
    ? {
      txnId: String(row.txn_id),
      body: String(row.body),
      rows: JSON.parse(String(row.pdu_rows)),
      sources: JSON.parse(String(row.edu_sources)),
    }
    : null;
}

/** Consume the original queue associations, never infer them from wire bytes. */
export async function completeRetainedBatch(
  tx: Conn,
  { destination, txnId, body }: DispatchEnvelope,
) {
  const batch = await readFrozenBatch(tx, destination);
  if (batch?.txnId !== txnId) return;
  if (batch.body !== body) {
    throw new Error('sealed local frozen envelope differs');
  }
  await completeBatch(tx, destination, batch);
}

export async function freezeBatch(
  server: Database,
  destination: string,
  batch: FrozenBatch,
): Promise<boolean> {
  // Capture the caller's cut before the first await. Neither a mutable caller
  // nor an async signer can redefine the values the receipt attests to.
  const selected = structuredClone(batch);
  return await server.tx(async (tx) => {
    const commons = await commonsDestination(tx, destination);
    if (commons && await commonsDeliveryOwner(tx, destination)) return false;
    if (!await current(tx, destination, selected)) return false;
    await tx.execute('INSERT INTO federation_batches VALUES(?,?,?,?,?)', [
      destination,
      selected.txnId,
      selected.body,
      JSON.stringify(selected.rows),
      JSON.stringify(selected.sources),
    ]);
    if (commons) {
      const bodyDigest = deliveryHash(selected.body);
      await tx.execute(
        'INSERT INTO commons_selections VALUES(?,?,?,?,?,?,NULL)',
        [
          destination,
          selected.txnId,
          bodyDigest,
          canonicalJson(selected.rows),
          canonicalJson(selected.sources),
          selectionDigest(
            destination,
            selected.txnId,
            bodyDigest,
            selected.rows,
            selected.sources,
          ),
        ],
      );
    }
    await tx.execute(
      'INSERT INTO counters VALUES(?,1) ON CONFLICT(name) DO UPDATE SET value=value+1',
      ['delivery-turn:' + destination],
    );
    return true;
  });
}

/** Caller owns the proof this envelope never got a dispatch grant. Retire its
 * derived selection, not the underlying room or durable EDU obligations. */
export async function retireUngrantableBatch(
  tx: Conn,
  envelope: DispatchEnvelope,
  resets: readonly DeviceCutReset[] = [],
): Promise<boolean> {
  if (await commonsDestination(tx, envelope.destination)) {
    const owner = await commonsDeliveryOwner(tx, envelope.destination);
    if (!owner) return false;
    await validateFrozenEnvelope(tx, envelope);
    if (owner.preparedDigest !== null) {
      throw new CommonsDeliveryDivergence(
        envelope.destination,
        'granted retirement',
      );
    }
    await tx.execute(
      'DELETE FROM commons_selections WHERE destination=? AND txn_id=?',
      [
        envelope.destination,
        envelope.txnId,
      ],
    );
  }
  if (resets.length) await requeueDeviceSnapshots(tx, envelope, resets);
  return await tx.execute(
    'DELETE FROM federation_batches WHERE destination=? AND txn_id=? AND body=?',
    [envelope.destination, envelope.txnId, envelope.body],
  ) === 1;
}

export type DeviceCutReset = {
  user: string;
  streamId: number;
  replaced: readonly Record<string, unknown>[];
  coveredSources: readonly string[];
};

/** Select only ordinary projected updates, not subscription/restore resets. */
export async function pendingDeviceChanges(
  db: Database,
  user: string,
  destination: string,
): Promise<{ source: string; streamId: number }[]> {
  const rows = await db.query(
    "SELECT p.source,p.stream_id FROM device_publications p JOIN edu_outbox e ON e.destination=p.destination AND e.source=p.source WHERE p.subject=? AND p.destination=? AND p.source LIKE 'device-change:%' AND e.edu_type='m.device_list_update' AND e.state='pending'",
    [user, destination],
  );
  return rows.map(function pendingPublication(row) {
    return { source: String(row.source), streamId: Number(row.stream_id) };
  });
}

/** Transfer the refused bytes and exactly covered pending work to an
 * equivalent snapshot invalidation. Neither refusal nor transfer records
 * success or advances a subscription. Other destinations are not consulted. */
async function requeueDeviceSnapshots(
  tx: Conn,
  envelope: DispatchEnvelope,
  resets: readonly DeviceCutReset[],
): Promise<void> {
  const { destination, txnId, body } = envelope;
  const rows = await tx.query(
    "SELECT e.source,e.payload FROM federation_batches b JOIN json_each(b.edu_sources) s JOIN edu_outbox e ON e.destination=b.destination AND e.source=s.value WHERE b.destination=? AND b.txn_id=? AND b.body=? AND e.edu_type='m.device_list_update' AND e.state='pending' ORDER BY e.enqueue_pos",
    [destination, txnId, body],
  );
  for (const { user, streamId, replaced, coveredSources } of resets) {
    const bytes = new Set(replaced.map(canonicalJson));
    const matching = rows.filter((row) =>
      bytes.has(canonicalJson(JSON.parse(String(row.payload))))
    );
    const [first, ...rest] = matching;
    if (!first) continue;
    // The reset replaces the earliest obligation at its original queue
    // position. A later publication must not run ahead of it.
    await tx.execute(
      'UPDATE edu_outbox SET source=?,payload=? WHERE source=? AND destination=?',
      [
        DEVICE_CUT_RESET + canonicalJson([txnId, user]),
        JSON.stringify({
          user_id: user,
          stream_id: streamId,
          prev_id: [],
          device_id: '',
          deleted: true,
        }),
        first.source,
        destination,
      ],
    );
    await tx.execute(
      "DELETE FROM edu_outbox WHERE destination=? AND state='pending' AND edu_type='m.device_list_update' AND source IN (SELECT value FROM json_each(?))",
      [
        destination,
        JSON.stringify([...rest.map((row) => row.source), ...coveredSources]),
      ],
    );
  }
}

export async function deliveryTurn(
  server: Database,
  destination: string,
): Promise<number> {
  const row = (await server.query('SELECT value FROM counters WHERE name=?', [
    'delivery-turn:' + destination,
  ]))[0];
  return Number(row?.value ?? 0);
}

/** Commit the peer verdict with the durable completion of the delivered work. */
export async function recordSuccess(
  tx: Conn,
  destination: string,
): Promise<void> {
  const now = Date.now();
  await tx.execute(
    `INSERT INTO peer_status(destination, failures, attempts_total, last_attempt_ms, last_success_ms)
     VALUES(?, 0, 1, ?, ?)
     ON CONFLICT(destination) DO UPDATE SET failures = 0,
       unreachable_since_ms = NULL, attempts_total = peer_status.attempts_total + 1,
       last_attempt_ms = excluded.last_attempt_ms,
       last_success_ms = excluded.last_success_ms, last_error = NULL`,
    [destination, now, now],
  );
}

export async function completeBatch(
  tx: Conn,
  destination: string,
  selected: FrozenBatch,
): Promise<void> {
  const batch = structuredClone(selected);
  const commons = await commonsDestination(tx, destination);
  if (commons) {
    const owned = await validateFrozenEnvelope(tx, {
      destination,
      txnId: batch.txnId,
      body: batch.body,
    });
    if (
      canonicalJson(owned.rows) !== canonicalJson(batch.rows) ||
      canonicalJson(owned.sources) !== canonicalJson(batch.sources)
    ) {
      throw new CommonsDeliveryDivergence(destination, 'consumed selection');
    }
    const [job] = await tx.query(
      'SELECT state,result FROM commons_jobs WHERE destination=? AND txn_id=?',
      [destination, batch.txnId],
    );
    if (
      !job || job.state !== 'settled-awaiting-ack' ||
      commonsJobResult(destination, job.state, job.result) === null
    ) {
      throw new CommonsDeliveryDivergence(destination, 'settlement transition');
    }
  }
  for (const row of batch.rows) {
    if (await retiredDeliveryRow(tx, destination, batch.txnId, row)) continue;
    if (commons && !row.incarnation) {
      throw new Error('Commons completion incarnation diverged');
    }
    await tx.execute(
      "UPDATE outbox SET state='sent',capacity_bytes=NULL,commons_missing_data=NULL WHERE room=? AND pos=? AND destination=? AND added_ms=? AND event=? AND state!='sent'" +
        (commons ? ' AND commons_incarnation=?' : ''),
      [
        row.room,
        row.pos,
        destination,
        row.addedMs,
        row.event,
        ...(commons ? [row.incarnation!] : []),
      ],
    );
  }
  for (const source of batch.sources) {
    const edu = (await tx.query(
      "SELECT payload,edu_type FROM edu_outbox WHERE source=? AND destination=? AND edu_type IN ('m.device_list_update','m.signing_key_update')",
      [source, destination],
    ))[0];
    if (edu) {
      if (edu.edu_type === 'm.device_list_update') {
        const content = JSON.parse(String(edu.payload));
        await tx.execute(
          'UPDATE device_publications SET sent=1 WHERE source=? AND destination=?',
          [source, destination],
        );
        // Compatibility/diagnostic scalar only: the ledger above acknowledges
        // the exact frozen identity, including a concurrent smaller stream ID.
        // An old epoch's completion must not claim current-epoch progress.
        await tx.execute(
          'UPDATE device_subscriptions SET sent_stream=? WHERE subject=? AND destination=? AND EXISTS(SELECT 1 FROM device_publications p WHERE p.source=? AND p.destination=device_subscriptions.destination AND p.subject=device_subscriptions.subject AND p.epoch=device_subscriptions.epoch)',
          [content.stream_id, content.user_id, destination, source],
        );
      }
      // Publication epochs/tenant watermarks already own replay prevention.
      // This server-owned work needs no cross-file completion marker.
      await tx.execute(
        'DELETE FROM edu_outbox WHERE source=? AND destination=?',
        [source, destination],
      );
      continue;
    }
    await tx.execute(
      "UPDATE edu_outbox SET state='sent' WHERE source=? AND destination=? AND state!='sent'",
      [source, destination],
    );
  }
  await tx.execute(
    'DELETE FROM federation_batches WHERE destination=? AND txn_id=?',
    [destination, batch.txnId],
  );
  if (commons) {
    await tx.execute(
      'DELETE FROM commons_selections WHERE destination=? AND txn_id=?',
      [
        destination,
        batch.txnId,
      ],
    );
  }
}
