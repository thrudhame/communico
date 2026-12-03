// Immutable record exchange. Received and applied are different durable facts.
// This owner never runs a network call or a second-file transaction in db.tx.
import { canonicalJson } from '#engine/canonical.ts';
import type { Conn, Database } from '#engine/store/db.ts';
import { changedColumns } from '#engine/store/changed.ts';
import {
  activeRestoreAuthor,
  homeGeneration,
  type RestoreAuthorProof,
} from './restore-author.ts';
import {
  assertCapability,
  type Capability,
  type Cut,
  cutOf,
  EMPTY_CUT,
  integer,
  journalIncarnation,
  LinkError,
  type LinkRecord,
  object,
  recordHash,
  recordOf,
  ROAMING_STREAM_PREFIX,
  type Stream,
  streamOf,
  text,
} from './protocol.ts';

type Direction = 'in' | 'out';
export type Heads = Stream & { received: Cut; applied: Cut };
export type SealedStream = Stream & { head: Cut };
export const FALLBACK_RESTORE_CUT_SQL =
  'ALTER TABLE facade_streams ADD COLUMN fallback_restore_received INTEGER NOT NULL DEFAULT 0';

export const RESTORE_JOURNAL_SQL = `
CREATE TABLE facade_journal_seals(
  pairing TEXT NOT NULL, source TEXT NOT NULL, incarnation TEXT NOT NULL,
  stream TEXT NOT NULL, sequence INTEGER NOT NULL, hash TEXT NOT NULL,
  PRIMARY KEY(pairing,source,incarnation,stream)
);`;

/** Capture immutable source cuts on the offline candidate, not at reconnect. */
export async function sealFacadeJournal(conn: Conn, proof: RestoreAuthorProof) {
  const { pairing, node, enrolledIncarnation, incarnation } = proof.signed.body;
  await conn.execute(
    `INSERT INTO facade_journal_seals
     SELECT ?,source,incarnation,stream,received,received_hash FROM facade_streams
     WHERE peer='home' AND direction='out' AND source=? AND incarnation<>? AND received>0
       AND stream NOT LIKE ? AND (incarnation=? OR incarnation IN (SELECT incarnation FROM facade_restore_authors WHERE pairing=?))
     ON CONFLICT(pairing,source,incarnation,stream) DO NOTHING`,
    [
      pairing,
      node,
      incarnation,
      ROAMING_STREAM_PREFIX + '%',
      enrolledIncarnation,
      pairing,
    ],
  );
}

/** Applying an unfinished archived record is not a fresh home delivery. */
export async function fenceRestoredFallbackReceipts(conn: Conn): Promise<void> {
  await conn.execute(
    "UPDATE facade_streams SET fallback_restore_received=received WHERE peer='home' AND direction='in' AND source='home' AND stream LIKE 'device-fallback:@%' AND received<>fallback_restore_received",
  );
}
type ReceiveFence = Map<string, { revision: number; writing: number }>;
const receiveFences = new Map<string, WeakRef<ReceiveFence>>();
const collectedFences = new FinalizationRegistry<string>((path) => {
  if (!receiveFences.get(path)?.deref()) receiveFences.delete(path);
});

function receiveFenceFor(db: Database): ReceiveFence {
  let fence = receiveFences.get(db.path)?.deref();
  if (!fence) {
    fence = new Map();
    receiveFences.set(db.path, new WeakRef(fence));
    collectedFences.register(fence, db.path);
  }
  return fence;
}

/** Capture before reading durable heads. Like signing permits, cross-file
 * admission must detect intervening owner writes without opening a nested tx.
 * Each stream is independent; unrelated accounts cannot invalidate the cut. */
export function receivedFence(db: Database) {
  const fence = receiveFenceFor(db);
  const revisions = new Map(
    [...fence].map(([key, state]) => [key, state.revision]),
  );
  return (peer: string, stream: Stream): boolean => {
    const id = JSON.stringify(key(peer, 'in', stream)), state = fence.get(id);
    return !state?.writing &&
      (state?.revision ?? 0) === (revisions.get(id) ?? 0);
  };
}

export type Page = { records: LinkRecord[]; head: Cut };
export type PageLimits = { maxBytes: number; maxItems: number };
export type TerminalResult = Cut & { result: unknown };
export type Acknowledgement = {
  received: Cut;
  applied: Cut;
  results: TerminalResult[];
};
type Append = Stream & {
  type: string;
  version: number;
  operationId: string;
  payload: unknown;
};

function key(peer: string, direction: Direction, stream: Stream) {
  return [peer, direction, stream.source, stream.incarnation, stream.stream];
}
function sameStream(a: Stream, b: Stream) {
  return a.source === b.source && a.incarnation === b.incarnation &&
    a.stream === b.stream;
}
function diverged(message: string): never {
  throw new LinkError('LINK_DIVERGED', message);
}
async function headsInTx(
  conn: Conn,
  peer: string,
  direction: Direction,
  stream: Stream,
): Promise<Heads> {
  const rows = await conn.query(
    'SELECT received,received_hash,applied,applied_hash FROM facade_streams WHERE peer=? AND direction=? AND source=? AND incarnation=? AND stream=?',
    key(peer, direction, stream),
  );
  if (rows.length === 0) {
    return { ...stream, received: { ...EMPTY_CUT }, applied: { ...EMPTY_CUT } };
  }
  return {
    ...stream,
    received: {
      sequence: Number(rows[0].received),
      hash: String(rows[0].received_hash),
    },
    applied: {
      sequence: Number(rows[0].applied),
      hash: String(rows[0].applied_hash),
    },
  };
}
async function ensureStream(
  conn: Conn,
  peer: string,
  direction: Direction,
  stream: Stream,
) {
  await conn.execute(
    'INSERT INTO facade_streams(peer,direction,source,incarnation,stream) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING',
    key(peer, direction, stream),
  );
}
async function insert(
  conn: Conn,
  peer: string,
  direction: Direction,
  record: LinkRecord,
  encoded: string,
) {
  await conn.execute(
    'INSERT INTO facade_records(peer,direction,source,incarnation,stream,sequence,operation_id,hash,record_json,bytes) VALUES(?,?,?,?,?,?,?,?,?,?)',
    [
      ...key(peer, direction, record),
      record.sequence,
      record.operationId,
      record.hash,
      encoded,
      new TextEncoder().encode(encoded).byteLength,
    ],
  );
}
async function recordInTx(
  conn: Conn,
  peer: string,
  direction: Direction,
  stream: Stream,
  sequence: number,
) {
  const rows = await conn.query(
    'SELECT record_json,result_json FROM facade_records WHERE peer=? AND direction=? AND source=? AND incarnation=? AND stream=? AND sequence=?',
    [...key(peer, direction, stream), sequence],
  );
  return rows.length === 0 ? null : {
    record: recordOf(JSON.parse(String(rows[0].record_json))),
    result: rows[0].result_json === null ? null : String(rows[0].result_json),
  };
}

function matchingPublication(record: LinkRecord, input: Append) {
  if (
    record.source !== input.source || record.stream !== input.stream ||
    record.type !== input.type || record.version !== input.version ||
    canonicalJson(record.payload) !== canonicalJson(input.payload)
  ) {
    diverged('operation identity reused with changed content');
  }
  return record;
}

/** Facade producers own immutable semantic publications, not transport cuts.
 * Return any saved publication from the sealed prefix. An intent with no
 * publication in the archive uses the live journal without changing its ID or
 * signed body. Keep this in the source transaction that marks work exported. */
export async function appendFacadeRecord(
  conn: Conn,
  pairing: string,
  input: Append,
): Promise<LinkRecord> {
  const active = await activeRestoreAuthor(conn, pairing);
  if (!active) return await appendRecord(conn, 'home', input);
  const { incarnation, node, enrolledIncarnation } = active.body;
  if (input.source !== node || input.incarnation !== enrolledIncarnation) {
    throw new LinkError(
      'LINK_IDENTITY_MISMATCH',
      'invalid local facade source',
    );
  }
  const [held] = await conn.query(
    `SELECT r.record_json FROM facade_records r JOIN facade_journal_seals s
       ON s.source=r.source AND s.incarnation=r.incarnation AND s.stream=r.stream
      WHERE s.pairing=? AND r.peer='home' AND r.direction='out' AND r.source=?
        AND r.operation_id=? AND r.sequence<=s.sequence LIMIT 1`,
    [pairing, input.source, input.operationId],
  );
  return held
    ? matchingPublication(recordOf(JSON.parse(String(held.record_json))), input)
    : await appendRecord(conn, 'home', { ...input, incarnation });
}

/** May be composed into the owning server projection transaction. */
export async function appendPairedRecord(
  conn: Conn,
  peer: string,
  pairing: string,
  input: Append,
): Promise<LinkRecord> {
  return peer === 'home'
    ? await appendFacadeRecord(conn, pairing, input)
    : await appendRecord(conn, peer, input);
}

/** Only snapshot/data exporters use this path; one-shot effect journals are
 * not automatically replayed in the restore generation. */
export async function appendHomeRecord(
  conn: Conn,
  peer: string,
  pairing: string,
  input: Omit<Append, 'incarnation'>,
): Promise<LinkRecord> {
  return await appendRecord(conn, peer, {
    ...input,
    incarnation: await homeGeneration(conn, pairing),
  });
}

/** Append in a specific transport stream. */
export async function appendRecord(
  conn: Conn,
  peer: string,
  input: Append,
): Promise<LinkRecord> {
  text(peer);
  const stream = streamOf(input);
  const operationId = text(input.operationId);
  const type = text(input.type);
  const version = integer(input.version, 1);
  const payload = JSON.parse(canonicalJson(input.payload));
  const held = await conn.query(
    "SELECT record_json FROM facade_records WHERE peer=? AND direction='out' AND source=? AND incarnation=? AND operation_id=?",
    [peer, stream.source, stream.incarnation, operationId],
  );
  if (held.length) {
    const record = recordOf(JSON.parse(String(held[0].record_json)));
    return matchingPublication(record, {
      ...stream,
      type,
      version,
      operationId,
      payload,
    });
  }
  if (peer === 'home' && stream.source !== 'home') {
    const [active] = await conn.query(
      `SELECT a.incarnation, a.enrolled_incarnation FROM facade_restore_active s JOIN facade_restore_authors a
       ON a.pairing=s.pairing AND a.epoch=s.epoch JOIN facade_pairings p ON p.id=s.pairing
       WHERE p.side='facade' AND p.state='paired' AND a.node=?`,
      [stream.source],
    );
    if (
      active && stream.incarnation !== journalIncarnation(
          stream,
          String(active.enrolled_incarnation),
          String(active.incarnation),
        )
    ) {
      diverged('facade journal incarnation is sealed');
    }
  }
  const heads = await headsInTx(conn, peer, 'out', stream);
  const next = {
    ...stream,
    sequence: integer(heads.received.sequence + 1, 1),
    previous: heads.received.hash,
    type,
    version,
    operationId,
    payload,
  };
  const record = { ...next, hash: recordHash(next) };
  await ensureStream(conn, peer, 'out', stream);
  await insert(conn, peer, 'out', record, canonicalJson(record));
  await conn.execute(
    'UPDATE facade_streams SET received=?,received_hash=? WHERE peer=? AND direction=? AND source=? AND incarnation=? AND stream=?',
    [record.sequence, record.hash, ...key(peer, 'out', stream)],
  );
  return record;
}

export class Journal {
  constructor(
    private readonly db: Database,
    readonly supported: readonly Capability[],
    private readonly receiving?: (
      peer: string,
      stream: Stream,
    ) => (() => void) | undefined,
  ) {}

  async append(peer: string, record: Append): Promise<LinkRecord> {
    assertCapability(
      { ...record, sequence: 1, previous: '', hash: '' },
      this.supported,
    );
    return await this.db.tx((conn) => appendRecord(conn, peer, record));
  }

  heads(peer: string, direction: Direction, stream: Stream): Promise<Heads> {
    return this.db.tx((conn) => headsInTx(conn, peer, direction, stream));
  }

  async isArchivedFallbackReceipt(peer: string, record: LinkRecord) {
    const [row] = await this.db.query(
      'SELECT fallback_restore_received FROM facade_streams WHERE peer=? AND direction=? AND source=? AND incarnation=? AND stream=?',
      key(peer, 'in', record),
    );
    return record.sequence <= Number(row?.fallback_restore_received ?? 0);
  }

  async streams(peer: string, direction: Direction): Promise<Heads[]> {
    return await this.db.tx(async (conn) => {
      const rows = await conn.query(
        'SELECT source,incarnation,stream,received,received_hash,applied,applied_hash FROM facade_streams WHERE peer=? AND direction=? ORDER BY source,incarnation,stream',
        [peer, direction],
      );
      return rows.map((row) => ({
        source: String(row.source),
        incarnation: String(row.incarnation),
        stream: String(row.stream),
        received: {
          sequence: Number(row.received),
          hash: String(row.received_hash),
        },
        applied: {
          sequence: Number(row.applied),
          hash: String(row.applied_hash),
        },
      }));
    });
  }

  async seals(pairing: string): Promise<SealedStream[]> {
    const rows = await this.db.query(
      'SELECT source,incarnation,stream,sequence,hash FROM facade_journal_seals WHERE pairing=? ORDER BY source,incarnation,stream',
      [pairing],
    );
    return rows.map((row) => ({
      ...streamOf(row),
      head: cutOf({ sequence: Number(row.sequence), hash: row.hash }),
    }));
  }

  async seal(pairing: string, stream: Stream): Promise<Cut | undefined> {
    const [row] = await this.db.query(
      'SELECT sequence,hash FROM facade_journal_seals WHERE pairing=? AND source=? AND incarnation=? AND stream=?',
      [pairing, stream.source, stream.incarnation, stream.stream],
    );
    return row && cutOf({ sequence: Number(row.sequence), hash: row.hash });
  }

  /** Validate the entire page before committing any received record/cursor. */
  async receive(
    peer: string,
    raw: readonly unknown[],
    check?: (conn: Conn) => Promise<void>,
    sealed?: Cut,
  ): Promise<Heads | null> {
    text(peer);
    const records = raw.map((value) => {
      const record = recordOf(value);
      assertCapability(record, this.supported);
      return recordOf(JSON.parse(canonicalJson(record)));
    });
    if (!records.length) return null;
    const stream = streamOf(records[0]);
    if (records.some((record) => !sameStream(record, stream))) {
      throw new LinkError(
        'LINK_BAD_RECORD',
        'a page must name one stream',
        400,
      );
    }
    const fence = receiveFenceFor(this.db);
    const id = JSON.stringify(key(peer, 'in', stream));
    const state = fence.get(id) ?? { revision: 0, writing: 0 };
    fence.set(id, state);
    // Fence the whole asynchronous write, including retries. Preparations made
    // while receive is pending must not become valid when it commits or fails.
    state.writing++;
    state.revision++;
    const finished = this.receiving?.(peer, stream);
    try {
      return await this.db.tx(async (conn) => {
        await check?.(conn);
        let head = (await headsInTx(conn, peer, 'in', stream)).received;
        await ensureStream(conn, peer, 'in', stream);
        for (const record of records) {
          if (
            sealed && (record.sequence > sealed.sequence ||
              (record.sequence === sealed.sequence &&
                record.hash !== sealed.hash))
          ) {
            diverged('record differs from sealed source cut');
          }
          const prior = await recordInTx(
            conn,
            peer,
            'in',
            stream,
            record.sequence,
          );
          if (prior) {
            if (canonicalJson(prior.record) !== canonicalJson(record)) {
              diverged('changed record replay');
            }
            continue;
          }
          if (
            record.sequence !== head.sequence + 1 ||
            record.previous !== head.hash
          ) diverged('record hole or predecessor mismatch');
          const duplicate = await conn.query(
            "SELECT 1 FROM facade_records WHERE peer=? AND direction='in' AND source=? AND incarnation=? AND operation_id=?",
            [peer, stream.source, stream.incarnation, record.operationId],
          );
          if (duplicate.length) {
            diverged('operation identity repeated at another sequence');
          }
          await insert(conn, peer, 'in', record, canonicalJson(record));
          head = { sequence: record.sequence, hash: record.hash };
        }
        await conn.execute(
          'UPDATE facade_streams SET received=?,received_hash=? WHERE peer=? AND direction=? AND source=? AND incarnation=? AND stream=?',
          [head.sequence, head.hash, ...key(peer, 'in', stream)],
        );
        return headsInTx(conn, peer, 'in', stream);
      });
    } finally {
      state.revision++;
      state.writing--;
      // The path registry is weak; the pending owner must retain the whole map,
      // not merely this stream's state, across the asynchronous transaction.
      fence.set(id, state);
      finished?.();
    }
  }

  async page(
    peer: string,
    direction: Direction,
    stream: Stream,
    after: number,
    limits: PageLimits,
  ): Promise<Page> {
    integer(after);
    integer(limits.maxBytes, 1);
    integer(limits.maxItems, 1);
    return await this.db.tx(async (conn) => {
      const head = (await headsInTx(conn, peer, direction, stream)).received;
      if (after > head.sequence) diverged('page cursor is ahead of source');
      // Select byte metadata first; do not hydrate maxItems oversized payloads.
      const candidates = await conn.query(
        'SELECT sequence,bytes FROM facade_records WHERE peer=? AND direction=? AND source=? AND incarnation=? AND stream=? AND sequence>? ORDER BY sequence LIMIT ?',
        [...key(peer, direction, stream), after, limits.maxItems],
      );
      let bytes = 0;
      const records: LinkRecord[] = [];
      for (const row of candidates) {
        const size = Number(row.bytes);
        if (records.length && bytes + size > limits.maxBytes) break;
        const entry = await recordInTx(
          conn,
          peer,
          direction,
          stream,
          Number(row.sequence),
        );
        if (!entry) diverged('missing retained source record');
        records.push(entry.record);
        bytes += size;
      }
      return { records, head };
    });
  }

  async next(peer: string, stream: Stream): Promise<LinkRecord | null> {
    return await this.db.tx(async (conn) => {
      const heads = await headsInTx(conn, peer, 'in', stream);
      return (await recordInTx(
        conn,
        peer,
        'in',
        stream,
        heads.applied.sequence + 1,
      ))?.record ?? null;
    });
  }

  /** Capture a finite received prefix for a snapshot domain. Receipt/ordering
   * remains journal-owned; only that domain can decide semantic supersession. */
  async pending(peer: string, stream: Stream): Promise<LinkRecord[]> {
    return await this.db.tx(async (conn) => {
      const heads = await headsInTx(conn, peer, 'in', stream);
      const rows = await conn.query(
        'SELECT record_json FROM facade_records WHERE peer=? AND direction=? AND source=? AND incarnation=? AND stream=? AND sequence>? AND sequence<=? ORDER BY sequence',
        [
          ...key(peer, 'in', stream),
          heads.applied.sequence,
          heads.received.sequence,
        ],
      );
      const records = rows.map((row) =>
        recordOf(JSON.parse(String(row.record_json)))
      );
      if (
        records.length !== heads.received.sequence - heads.applied.sequence ||
        records.some((record, index) =>
          record.sequence !== heads.applied.sequence + index + 1
        )
      ) {
        diverged('missing retained received prefix');
      }
      return records;
    });
  }

  /** Call only after idempotent cross-file domain completion. For server-owned
   * effects use apply(), which commits effects and completion in the same tx. */
  async complete(
    peer: string,
    stream: Stream,
    cut: Cut,
    result: unknown,
  ): Promise<Heads> {
    return await this.db.tx((conn) =>
      this.finish(conn, peer, stream, cut, canonicalJson(result))
    );
  }

  private async finish(
    conn: Conn,
    peer: string,
    stream: Stream,
    rawCut: Cut,
    encoded: string,
  ): Promise<Heads> {
    const cut = cutOf(rawCut);
    const heads = await headsInTx(conn, peer, 'in', stream);
    const held = await recordInTx(conn, peer, 'in', stream, cut.sequence);
    if (!held || held.record.hash !== cut.hash) {
      diverged('completion has no matching received record');
    }
    if (held.result !== null) {
      if (held.result !== encoded) diverged('changed completed result');
      return heads;
    }
    if (cut.sequence !== heads.applied.sequence + 1) {
      diverged('completion would skip unapplied record');
    }
    await conn.execute(
      'UPDATE facade_records SET result_json=? WHERE peer=? AND direction=? AND source=? AND incarnation=? AND stream=? AND sequence=?',
      [encoded, ...key(peer, 'in', stream), cut.sequence],
    );
    await conn.execute(
      'UPDATE facade_streams SET applied=?,applied_hash=? WHERE peer=? AND direction=? AND source=? AND incarnation=? AND stream=?',
      [cut.sequence, cut.hash, ...key(peer, 'in', stream)],
    );
    return { ...heads, applied: cut };
  }

  apply(
    peer: string,
    stream: Stream,
    handler: (conn: Conn, record: LinkRecord) => Promise<unknown>,
    through?: Cut,
  ): Promise<boolean> {
    return this.db.tx(async (conn) => {
      const heads = await headsInTx(conn, peer, 'in', stream);
      const end = through ? cutOf(through) : undefined;
      if (end) {
        const held = await recordInTx(conn, peer, 'in', stream, end.sequence);
        if (
          !held || held.record.hash !== end.hash ||
          end.sequence > heads.received.sequence
        ) {
          diverged('application prefix has no matching received cut');
        }
        if (end.sequence <= heads.applied.sequence) return false;
      }
      const last = end?.sequence ?? heads.applied.sequence + 1;
      for (
        let sequence = heads.applied.sequence + 1;
        sequence <= last;
        sequence++
      ) {
        const next = await recordInTx(conn, peer, 'in', stream, sequence);
        if (!next) {
          if (!end) return false;
          diverged('application prefix omitted a received record');
        }
        const result = await handler(conn, next.record);
        await this.finish(conn, peer, stream, {
          sequence: next.record.sequence,
          hash: next.record.hash,
        }, canonicalJson(result));
      }
      return true;
    });
  }

  async ack(
    peer: string,
    stream: Stream,
    rawReceived: Cut,
    rawApplied: Cut,
    rawResults: readonly unknown[] = [],
    check?: (conn: Conn) => Promise<void>,
  ): Promise<{ received: Cut; applied: Cut }> {
    const received = cutOf(rawReceived);
    const applied = cutOf(rawApplied);
    if (applied.sequence > received.sequence) {
      diverged('applied ACK exceeds received ACK');
    }
    const results = rawResults.map((raw) => {
      const value = object(raw);
      const cut = cutOf(value);
      if (
        cut.sequence === 0 || cut.sequence > applied.sequence ||
        !Object.hasOwn(value, 'result')
      ) {
        diverged('terminal result is outside applied ACK');
      }
      return { ...cut, encoded: canonicalJson(value.result) };
    });
    if (
      new Set(results.map((result) => result.sequence)).size !== results.length
    ) {
      diverged('duplicate terminal result');
    }
    return await this.db.tx(async (conn) => {
      await check?.(conn);
      for (const cut of [received, applied]) {
        if (cut.sequence === 0) continue;
        const record = await recordInTx(
          conn,
          peer,
          'out',
          stream,
          cut.sequence,
        );
        if (!record || record.record.hash !== cut.hash) {
          diverged('ACK does not name retained outgoing record');
        }
      }
      const rows = await conn.query(
        'SELECT received,received_hash,applied,applied_hash FROM facade_export_acks WHERE peer=? AND source=? AND incarnation=? AND stream=?',
        [peer, stream.source, stream.incarnation, stream.stream],
      );
      if (
        rows.length &&
        (received.sequence < Number(rows[0].received) ||
          applied.sequence < Number(rows[0].applied))
      ) {
        diverged('ACK regression');
      }
      for (const result of results) {
        const held = await recordInTx(
          conn,
          peer,
          'out',
          stream,
          result.sequence,
        );
        if (!held || held.record.hash !== result.hash) {
          diverged('terminal result does not name outgoing record');
        }
        if (held.result !== null && held.result !== result.encoded) {
          diverged('changed remote terminal result');
        }
        if (held.result !== null) continue;
        await conn.execute(
          'UPDATE facade_records SET result_json=? WHERE peer=? AND direction=? AND source=? AND incarnation=? AND stream=? AND sequence=?',
          [result.encoded, ...key(peer, 'out', stream), result.sequence],
        );
      }
      const previous = rows.length ? Number(rows[0].applied) : 0;
      const [completed] = await conn.query(
        'SELECT count(*) AS n FROM facade_records WHERE peer=? AND direction=? AND source=? AND incarnation=? AND stream=? AND sequence>? AND sequence<=? AND result_json IS NOT NULL',
        [...key(peer, 'out', stream), previous, applied.sequence],
      );
      if (Number(completed.n) !== applied.sequence - previous) {
        diverged('applied ACK is missing terminal results');
      }
      await conn.execute(
        `INSERT INTO facade_export_acks(peer,source,incarnation,stream,received,received_hash,applied,applied_hash) VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(peer,source,incarnation,stream) DO UPDATE SET received=excluded.received,received_hash=excluded.received_hash,applied=excluded.applied,applied_hash=excluded.applied_hash
         WHERE ${
          changedColumns(
            'facade_export_acks',
            'received',
            'received_hash',
            'applied',
            'applied_hash',
          )
        }`,
        [
          peer,
          stream.source,
          stream.incarnation,
          stream.stream,
          received.sequence,
          received.hash,
          applied.sequence,
          applied.hash,
        ],
      );
      return { received, applied };
    });
  }

  async acknowledgement(
    peer: string,
    stream: Stream,
    rawAfter: Cut,
    limits: PageLimits,
    rawSeal?: Cut,
  ): Promise<Acknowledgement> {
    const after = cutOf(rawAfter);
    integer(limits.maxBytes, 1);
    integer(limits.maxItems, 1);
    return await this.db.tx(async (conn) => {
      const heads = await headsInTx(conn, peer, 'in', stream);
      const seal = rawSeal && cutOf(rawSeal);
      let received = heads.received;
      if (seal && seal.sequence <= received.sequence) {
        const held = await recordInTx(conn, peer, 'in', stream, seal.sequence);
        if (!held || held.record.hash !== seal.hash) {
          diverged('receiver has a different sealed source cut');
        }
        // Report only what this source archive contains. Never move the real
        // receiver head or hide a fork at the requested archive cut.
        received = seal;
      }
      const end = Math.min(heads.applied.sequence, received.sequence);
      if (after.sequence > end) {
        diverged('result cursor exceeds applied cut');
      }
      if (after.sequence) {
        const held = await recordInTx(conn, peer, 'in', stream, after.sequence);
        if (!held || held.record.hash !== after.hash) {
          diverged('result cursor digest mismatch');
        }
      }
      const candidates = await conn.query(
        'SELECT sequence,hash,length(CAST(result_json AS BLOB)) AS bytes FROM facade_records WHERE peer=? AND direction=? AND source=? AND incarnation=? AND stream=? AND sequence>? AND sequence<=? ORDER BY sequence LIMIT ?',
        [
          ...key(peer, 'in', stream),
          after.sequence,
          end,
          limits.maxItems,
        ],
      );
      const results: TerminalResult[] = [];
      let applied = after;
      let bytes = 0;
      for (const row of candidates) {
        // The terminal envelope has a fixed numeric/hash overhead; include it in
        // the byte target without hydrating all candidate result bodies first.
        const cut = { sequence: Number(row.sequence), hash: String(row.hash) };
        const size = Number(row.bytes) +
          new TextEncoder().encode(canonicalJson({ ...cut, result: null }))
            .byteLength -
          4;
        if (results.length && bytes + size > limits.maxBytes) break;
        const held = await recordInTx(conn, peer, 'in', stream, cut.sequence);
        if (
          !held || held.result === null || cut.sequence !== applied.sequence + 1
        ) {
          diverged('missing retained terminal result');
        }
        results.push({ ...cut, result: JSON.parse(held.result) });
        applied = cut;
        bytes += size;
      }
      return { received, applied, results };
    });
  }

  async acknowledged(
    peer: string,
    stream: Stream,
  ): Promise<{ received: Cut; applied: Cut }> {
    const rows = await this.db.query(
      'SELECT received,received_hash,applied,applied_hash FROM facade_export_acks WHERE peer=? AND source=? AND incarnation=? AND stream=?',
      [peer, stream.source, stream.incarnation, stream.stream],
    );
    return rows.length
      ? {
        received: {
          sequence: Number(rows[0].received),
          hash: String(rows[0].received_hash),
        },
        applied: {
          sequence: Number(rows[0].applied),
          hash: String(rows[0].applied_hash),
        },
      }
      : { received: { ...EMPTY_CUT }, applied: { ...EMPTY_CUT } };
  }

  async result(
    peer: string,
    direction: Direction,
    stream: Stream,
    rawCut: Cut,
  ): Promise<{ result: unknown } | null> {
    const cut = cutOf(rawCut);
    return await this.db.tx(async (conn) => {
      const held = await recordInTx(
        conn,
        peer,
        direction,
        stream,
        cut.sequence,
      );
      if (!held || held.record.hash !== cut.hash) {
        diverged('result does not name retained record');
      }
      return held.result === null ? null : { result: JSON.parse(held.result) };
    });
  }

  /** Resume an immutable outgoing operation without reconstructing a lost
   * response or choosing different dispatch parameters after restart. */
  async outgoing(
    peer: string,
    stream: Stream,
    operationId: string,
  ): Promise<{ record: LinkRecord; result: unknown | null } | null> {
    return await this.db.tx(async (conn) => {
      const row = (await conn.query(
        "SELECT sequence FROM facade_records WHERE peer=? AND direction='out' AND source=? AND incarnation=? AND operation_id=?",
        [peer, stream.source, stream.incarnation, operationId],
      ))[0];
      if (!row) return null;
      const value = await recordInTx(
        conn,
        peer,
        'out',
        stream,
        Number(row.sequence),
      );
      if (!value || value.record.operationId !== operationId) {
        diverged('outgoing operation belongs to another stream');
      }
      return {
        record: value.record,
        result: value.result === null ? null : JSON.parse(value.result),
      };
    });
  }
}
