// Durable EDU work and frozen mixed envelopes are server-owned delivery truth.
import type { Conn, Database } from '#engine/store/db.ts';
import type { OutboxDueRow } from '#engine/server/read.ts';
import { canonicalJson } from '#engine/canonical.ts';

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
export type Dispatch = (envelope: DispatchEnvelope) => Promise<unknown>;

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
  for (const row of batch.rows) {
    if (
      !(await tx.query(
        "SELECT 1 FROM outbox WHERE room=? AND pos=? AND destination=? AND state='pending' AND added_ms=?",
        [row.room, row.pos, destination, row.addedMs],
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
  return await server.tx(async (tx) => {
    if (!await current(tx, destination, batch)) return false;
    await tx.execute('INSERT INTO federation_batches VALUES(?,?,?,?,?)', [
      destination,
      batch.txnId,
      batch.body,
      JSON.stringify(batch.rows),
      JSON.stringify(batch.sources),
    ]);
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
  batch: FrozenBatch,
): Promise<void> {
  for (const row of batch.rows) {
    await tx.execute(
      "UPDATE outbox SET state='sent' WHERE room=? AND pos=? AND destination=? AND added_ms=? AND state!='sent'",
      [row.room, row.pos, destination, row.addedMs],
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
}
