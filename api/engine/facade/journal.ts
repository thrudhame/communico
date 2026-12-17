// Immutable record exchange. Received and applied are different durable facts.
// This owner never runs a network call or a second-file transaction in db.tx.
import { canonicalJson } from '#engine/canonical.ts';
import { deferredResultTransition } from './deferred-results.ts';
import { eventStreamTx } from '#engine/server/stream.ts';
import type { Conn, Database } from '#engine/store/db.ts';
import { changedColumns } from '#engine/store/changed.ts';
import type { Row } from '#engine/store/ffi.ts';
import {
  matchLinkApplication,
  type TenantLinkReceipt,
} from '#engine/tenant/link-applications.ts';
import { requireStagedRecord, type StagedRecord } from './scopes.ts';
import {
  assertCapability,
  type Capability,
  type Cut,
  cutOf,
  EMPTY_CUT,
  integer,
  isRetainedReplayRecord,
  LinkError,
  type LinkRecord,
  object,
  recordHash,
  recordOf,
  RETAINED_REPLAY_READERS,
  type Stream,
  streamOf,
  text,
} from './protocol.ts';

type Direction = 'in' | 'out';
export type Heads = Stream & { received: Cut; applied: Cut };
export const FALLBACK_RESTORE_CUT_SQL =
  'ALTER TABLE facade_streams ADD COLUMN fallback_restore_received INTEGER NOT NULL DEFAULT 0';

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

async function firstRetainedSequence(
  conn: Conn,
  peer: string,
  direction: Direction,
  stream: Stream,
  after: number,
  through: number,
) {
  if (after >= through) return;
  const clauses = RETAINED_REPLAY_READERS.map(() =>
    "(json_extract(p.record_json,'$.type')=? AND json_extract(p.record_json,'$.version')=?)"
  ).join(' OR ');
  const [held] = await conn.query(
    `SELECT r.sequence FROM facade_records r INDEXED BY facade_records_sequence CROSS JOIN facade_record_payloads p ON p.id=r.id WHERE r.peer=? AND r.direction=? AND r.source=? AND r.incarnation=? AND r.stream=? AND r.sequence>? AND r.sequence<=? AND (${clauses}) ORDER BY r.sequence LIMIT 1`,
    [
      ...key(peer, direction, stream),
      after,
      through,
      ...RETAINED_REPLAY_READERS.flatMap((
        { type, version },
      ) => [type, version]),
    ],
  );
  return held && Number(held.sequence);
}

async function ordinaryCut(
  conn: Conn,
  peer: string,
  direction: Direction,
  stream: Heads,
  settled: number,
): Promise<Cut> {
  const held = await firstRetainedSequence(
    conn,
    peer,
    direction,
    stream,
    settled,
    stream.received.sequence,
  );
  if (held === undefined) return stream.received;
  if (held === 1) return EMPTY_CUT;
  const previous = await recordInTx(conn, peer, direction, stream, held - 1);
  if (!previous) diverged('missing ordinary prefix record');
  return { sequence: previous.record.sequence, hash: previous.record.hash };
}

function retainedReaderRequired(): never {
  throw new LinkError('LINK_CAPABILITY_MISMATCH', 'retained reader required');
}

async function exportedApplied(conn: Conn, peer: string, stream: Stream) {
  const [ack] = await conn.query(
    'SELECT applied FROM facade_export_acks WHERE peer=? AND source=? AND incarnation=? AND stream=?',
    [peer, stream.source, stream.incarnation, stream.stream],
  );
  return Number(ack?.applied ?? 0);
}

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
function ackCuts(row?: Row): { received: Cut; applied: Cut } {
  return row?.received != null
    ? {
      received: {
        sequence: Number(row.received),
        hash: String(row.received_hash),
      },
      applied: {
        sequence: Number(row.applied),
        hash: String(row.applied_hash),
      },
    }
    : { received: { ...EMPTY_CUT }, applied: { ...EMPTY_CUT } };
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
/** Match the retained domain journal predicate, not all domain operations. */
function affectsPresenceStatus(
  peer: string,
  direction: Direction,
  record: LinkRecord,
) {
  if (
    peer !== 'home' || direction !== 'in' || record.source !== 'home' ||
    !record.stream.startsWith('domain:')
  ) return false;
  const payload = record.payload as {
    body?: { kind?: unknown; operation?: { kind?: unknown } };
  } | null;
  return payload?.body?.kind === 'domain-bootstrap' ||
    payload?.body?.operation?.kind === 'presence-status';
}
async function insert(
  conn: Conn,
  peer: string,
  direction: Direction,
  record: LinkRecord,
  encoded: string,
) {
  const [row] = await conn.query(
    'INSERT INTO facade_records(peer,direction,source,incarnation,stream,sequence,operation_id,hash,bytes,affects_presence_status) VALUES(?,?,?,?,?,?,?,?,?,?) RETURNING id',
    [
      ...key(peer, direction, record),
      record.sequence,
      record.operationId,
      record.hash,
      new TextEncoder().encode(encoded).byteLength,
      Number(affectsPresenceStatus(peer, direction, record)),
    ],
  );
  await conn.execute(
    'INSERT INTO facade_record_payloads(id,record_json) VALUES(?,?)',
    [row.id, encoded],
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
    'SELECT r.id,p.record_json,p.result_json FROM facade_records r INDEXED BY facade_records_sequence CROSS JOIN facade_record_payloads p ON p.id=r.id WHERE r.peer=? AND r.direction=? AND r.source=? AND r.incarnation=? AND r.stream=? AND r.sequence=?',
    [...key(peer, direction, stream), sequence],
  );
  return rows.length === 0 ? null : {
    id: Number(rows[0].id),
    record: recordOf(JSON.parse(String(rows[0].record_json))),
    result: rows[0].result_json === null ? null : String(rows[0].result_json),
  };
}

async function writeResult(conn: Conn, id: number, encoded: string) {
  await conn.execute(
    'UPDATE facade_record_payloads SET result_json=? WHERE id=?',
    [encoded, id],
  );
  await conn.execute('UPDATE facade_records SET result_bytes=? WHERE id=?', [
    new TextEncoder().encode(encoded).byteLength,
    id,
  ]);
}

/** May be composed into the owning server projection transaction. */
const appendedRecords = new WeakSet<LinkRecord>();

/** Result-local provenance, not part of the record or the wire. Only records
 * returned from a successful transaction should be passed to a wake producer. */
export function wasAppended(record: LinkRecord): boolean {
  return appendedRecords.has(record);
}

export async function readOutgoingRecord(
  conn: Conn,
  peer: string,
  stream: Pick<Stream, 'source' | 'incarnation'>,
  operationId: string,
): Promise<LinkRecord | null> {
  const [held] = await conn.query(
    "SELECT p.record_json FROM facade_records r INDEXED BY facade_records_operation CROSS JOIN facade_record_payloads p ON p.id=r.id WHERE r.peer=? AND r.direction='out' AND r.source=? AND r.incarnation=? AND r.operation_id=?",
    [peer, stream.source, stream.incarnation, operationId],
  );
  return held ? recordOf(JSON.parse(String(held.record_json))) : null;
}

/** Load one export cut without taking the append path or marking it as news. */
export async function readOutgoingRecords(
  conn: Conn,
  peer: string,
  source: string,
  incarnation: string,
  streams: readonly string[],
  operationIds: readonly string[],
): Promise<Map<string, LinkRecord>> {
  if (!operationIds.length) return new Map();
  const slots = streams.map(() => '?').join(',');
  const rows = await conn.query(
    `SELECT r.operation_id,p.record_json FROM json_each(?) ids CROSS JOIN facade_records r INDEXED BY facade_records_operation CROSS JOIN facade_record_payloads p ON p.id=r.id WHERE r.peer=? AND r.direction='out' AND r.source=? AND r.incarnation=? AND r.operation_id=CAST(ids.value AS TEXT) AND r.stream IN (${slots})`,
    [JSON.stringify(operationIds), peer, source, incarnation, ...streams],
  );
  return new Map(rows.map((row) => [
    String(row.operation_id),
    recordOf(JSON.parse(String(row.record_json))),
  ]));
}

/** Reuse the signature only for the same immutable envelope. */
export function retainedSignedRecord(
  existing: ReadonlyMap<string, LinkRecord>,
  expected: Omit<Append, 'payload'>,
  body: string,
): LinkRecord | undefined {
  const record = existing.get(expected.operationId);
  if (
    record &&
    (!sameStream(record, expected) || record.type !== expected.type ||
      record.version !== expected.version ||
      canonicalJson(object(record.payload).body) !== body)
  ) diverged('operation identity reused with changed content');
  return record;
}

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
  const record = await readOutgoingRecord(conn, peer, stream, operationId);
  if (record) {
    if (
      !sameStream(stream, record) || record.type !== type ||
      record.version !== version ||
      canonicalJson(record.payload) !== canonicalJson(payload)
    ) {
      diverged('operation identity reused with changed content');
    }
    return record;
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
  const appended = { ...next, hash: recordHash(next) };
  await ensureStream(conn, peer, 'out', stream);
  await insert(conn, peer, 'out', appended, canonicalJson(appended));
  await conn.execute(
    'UPDATE facade_streams SET received=?,received_hash=? WHERE peer=? AND direction=? AND source=? AND incarnation=? AND stream=?',
    [appended.sequence, appended.hash, ...key(peer, 'out', stream)],
  );
  appendedRecords.add(appended);
  return appended;
}

class TenantRecordStage {
  readonly #owner: Database;
  readonly record: Readonly<LinkRecord>;

  constructor(owner: Database, readonly peer: string, record: LinkRecord) {
    this.#owner = owner;
    this.record = Object.freeze(record);
    Object.freeze(this);
  }

  static belongsTo(stage: TenantRecordStage, owner: Database): boolean {
    return typeof stage === 'object' && stage !== null && #owner in stage &&
      stage.#owner === owner;
  }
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

  /** The source can advertise past retained work only once it has the result. */
  async ordinaryExportHead(peer: string, stream: Stream) {
    return await this.db.tx(async function readOrdinaryHead(conn) {
      const heads = await headsInTx(conn, peer, 'out', stream);
      return ordinaryCut(
        conn,
        peer,
        'out',
        heads,
        await exportedApplied(conn, peer, stream),
      );
    });
  }

  /** Match the source's result cursor, not our possibly newer application. */
  async ordinaryImportHead(peer: string, stream: Stream, applied: Cut) {
    return await this.db.tx(async function readOrdinaryImportHead(conn) {
      const heads = await headsInTx(conn, peer, 'in', stream);
      return ordinaryCut(conn, peer, 'in', heads, applied.sequence);
    });
  }

  /** Validate the entire page before committing any received record/cursor. */
  async receive(
    peer: string,
    raw: readonly unknown[],
    options?: {
      stage?: (conn: Conn) => Promise<void>;
      advanced?: (stream: Stream) => void;
    },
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
      const result = await this.db.tx(async (conn) => {
        let head = (await headsInTx(conn, peer, 'in', stream)).received;
        const before = head.sequence;
        await ensureStream(conn, peer, 'in', stream);
        for (const record of records) {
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
            "SELECT 1 FROM facade_records INDEXED BY facade_records_operation WHERE peer=? AND direction='in' AND source=? AND incarnation=? AND operation_id=?",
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
        await options?.stage?.(conn);
        return {
          heads: await headsInTx(conn, peer, 'in', stream),
          changed: head.sequence > before,
        };
      });
      if (result.changed) options?.advanced?.(stream);
      return result.heads;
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
    retainedReplay = true,
    atRetainedBoundary: 'reject' | 'poll' = 'reject',
  ): Promise<Page> {
    integer(after);
    integer(limits.maxBytes, 1);
    integer(limits.maxItems, 1);
    return await this.db.tx(async function readPage(conn) {
      const heads = await headsInTx(conn, peer, direction, stream);
      if (after > heads.received.sequence) {
        diverged('page cursor is ahead of source');
      }
      const head = retainedReplay ? heads.received : await ordinaryCut(
        conn,
        peer,
        direction,
        heads,
        direction === 'out'
          ? await exportedApplied(conn, peer, stream)
          : heads.applied.sequence,
      );
      // A capable client first asks with the ordinary envelope, then retries
      // at this boundary with its negotiated lane. Push workers instead need
      // an empty ordinary page here to poll results for the readable prefix.
      if (head.sequence < heads.received.sequence && after >= head.sequence) {
        if (atRetainedBoundary === 'poll') return { records: [], head };
        retainedReaderRequired();
      }
      // Select byte metadata first; do not hydrate maxItems oversized payloads.
      const candidates = await conn.query(
        'SELECT sequence,bytes FROM facade_records INDEXED BY facade_records_sequence WHERE peer=? AND direction=? AND source=? AND incarnation=? AND stream=? AND sequence>? ORDER BY sequence LIMIT ?',
        [...key(peer, direction, stream), after, limits.maxItems],
      );
      let bytes = 0;
      const records: LinkRecord[] = [];
      for (const row of candidates) {
        if (Number(row.sequence) > head.sequence) break;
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
        if (!retainedReplay && isRetainedReplayRecord(entry.record)) {
          retainedReaderRequired();
        }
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

  /** The received envelope already binds the exact single-record stage. */
  async nextTenantStage(
    peer: string,
    stream: Stream,
  ): Promise<TenantRecordStage | null> {
    const record = await this.next(peer, stream);
    return record && new TenantRecordStage(this.db, peer, record);
  }

  /** Projection can fail independently; the original receipt still owes its
   * ACK. This entry point can neither run effects nor admit a new record. */
  async finishTenantStage<T>(
    stage: TenantRecordStage,
    tenant: Database,
    receipt: TenantLinkReceipt<T>,
    project: (
      application: { result: T; projectionRevision: number },
    ) => Promise<unknown>,
  ): Promise<boolean> {
    if (!TenantRecordStage.belongsTo(stage, this.db)) {
      diverged('missing exact tenant journal stage');
    }
    const { peer, record } = stage;
    const application = matchLinkApplication(tenant, peer, record, receipt);
    await this.complete(peer, record, record, await project(application));
    return true;
  }

  /** Capture a finite received prefix for a snapshot domain. Receipt/ordering
   * remains journal-owned; only that domain can decide semantic supersession. */
  async pending(peer: string, stream: Stream): Promise<LinkRecord[]> {
    return await this.db.tx(async (conn) => {
      const heads = await headsInTx(conn, peer, 'in', stream);
      const rows = await conn.query(
        'SELECT p.record_json FROM facade_records r INDEXED BY facade_records_sequence CROSS JOIN facade_record_payloads p ON p.id=r.id WHERE r.peer=? AND r.direction=? AND r.source=? AND r.incarnation=? AND r.stream=? AND r.sequence>? AND r.sequence<=? ORDER BY r.sequence',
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
      Journal.finishReceivedRecord(conn, peer, stream, cut, result)
    );
  }

  /** Commit the owner's exact next effect and ACK on one connection. Only
   * the successful transaction attempt may publish its consumer news. */
  async applyServerRecord(
    server: Database,
    peer: string,
    record: LinkRecord,
    effect: (conn: Conn) => Promise<{ result: unknown; publish?: () => void }>,
    transaction: 'server' | 'event-stream' = 'server',
    settled?: (conn: Conn, record: LinkRecord) => Promise<void>,
  ): Promise<boolean> {
    if (server.path !== this.db.path) {
      diverged('server application owner differs');
    }
    let publish: (() => void) | undefined;
    const applied = await this.apply(
      peer,
      record,
      async function applyExactServerEffect(conn, current) {
        if (current.hash !== record.hash) diverged('server application raced');
        const outcome = await effect(conn);
        publish = outcome.publish;
        return outcome.result;
      },
      record,
      transaction,
      settled,
    );
    if (applied) publish?.();
    return applied;
  }

  /** Finish one exact received record inside its server-side owner's tx. */
  static async finishReceivedRecord(
    conn: Conn,
    peer: string,
    stream: Stream,
    rawCut: Cut,
    result: unknown,
  ): Promise<Heads> {
    const cut = cutOf(rawCut);
    const encoded = canonicalJson(result);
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
    await writeResult(conn, held.id, encoded);
    await conn.execute(
      'UPDATE facade_streams SET applied=?,applied_hash=? WHERE peer=? AND direction=? AND source=? AND incarnation=? AND stream=?',
      [cut.sequence, cut.hash, ...key(peer, 'in', stream)],
    );
    return { ...heads, applied: cut };
  }

  async matchStagedPrefix(
    conn: Conn,
    stage: StagedRecord<number | null>,
  ): Promise<void> {
    requireStagedRecord(stage, this.db.path);
    const heads = await headsInTx(conn, stage.peer, 'in', stage.stream);
    if (stage.prefix[0].sequence !== heads.applied.sequence + 1) {
      diverged('replica stage does not follow applied record');
    }
    for (const cut of stage.prefix) {
      const held = await recordInTx(
        conn,
        stage.peer,
        'in',
        stage.stream,
        cut.sequence,
      );
      if (held?.record.hash !== cut.hash) {
        diverged('replica stage has no matching received record');
      }
    }
  }

  /** Scope owners may either authorize legacy work or settle an exact receipt. */
  applyStaged(
    stage: StagedRecord<number | null>,
    beforeMatch: ((conn: Conn) => Promise<void>) | undefined,
    settle: (conn: Conn, record: LinkRecord) => Promise<unknown>,
  ): Promise<boolean> {
    requireStagedRecord(stage, this.db.path);
    const first = stage.prefix[0].sequence;
    return this.apply(
      stage.peer,
      stage.stream,
      async function finishStagedRecord(conn, record) {
        await beforeMatch?.(conn);
        const held = stage.prefix[record.sequence - first];
        if (record.hash !== held?.hash) diverged('replica application raced');
        return await settle(conn, record);
      },
      beforeMatch === undefined || stage.prefix.length > 1
        ? stage.terminal
        : undefined,
    );
  }

  apply(
    peer: string,
    stream: Stream,
    handler: (conn: Conn, record: LinkRecord) => Promise<unknown>,
    through?: Cut,
    transaction: 'server' | 'event-stream' = 'server',
    // Projections which depend on their own applied cut can see it here,
    // without making the receipt visible before the projection commits.
    settled?: (conn: Conn, record: LinkRecord) => Promise<void>,
  ): Promise<boolean> {
    async function applyReceivedPrefix(conn: Conn) {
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
        await Journal.finishReceivedRecord(conn, peer, stream, {
          sequence: next.record.sequence,
          hash: next.record.hash,
        }, result);
        await settled?.(conn, next.record);
      }
      return true;
    }
    return transaction === 'event-stream'
      ? eventStreamTx(this.db, applyReceivedPrefix)
      : this.db.tx(applyReceivedPrefix);
  }

  async ack(
    peer: string,
    stream: Stream,
    rawReceived: Cut,
    rawApplied: Cut,
    rawResults: readonly unknown[] = [],
    retainedReplay = true,
    settled?: (
      conn: Conn,
      record: LinkRecord,
      result: unknown,
    ) => Promise<void>,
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
      return {
        ...cut,
        result: value.result,
        encoded: canonicalJson(value.result),
      };
    });
    if (
      new Set(results.map((result) => result.sequence)).size !== results.length
    ) {
      diverged('duplicate terminal result');
    }
    return await this.db.tx(async (conn) => {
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
      const prior = ackCuts(rows[0]);
      if (
        rows.length &&
        ((retainedReplay && received.sequence < prior.received.sequence) ||
          applied.sequence < prior.applied.sequence)
      ) {
        diverged('ACK regression');
      }
      if (!retainedReplay) {
        // An earlier negotiated receipt can survive a downgrade. Ordinary
        // readers may not settle any of that outstanding retained prefix.
        const held = await firstRetainedSequence(
          conn,
          peer,
          'out',
          stream,
          prior.applied.sequence,
          received.sequence,
        );
        if (held !== undefined) retainedReaderRequired();
        if (
          received.sequence < prior.received.sequence &&
          await firstRetainedSequence(
              conn,
              peer,
              'out',
              stream,
              received.sequence,
              prior.received.sequence,
            ) === undefined
        ) diverged('ACK regression');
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
        if (!retainedReplay && isRetainedReplayRecord(held.record)) {
          retainedReaderRequired();
        }
        if (held.result === result.encoded) continue;
        if (
          held.result !== null &&
          !(retainedReplay && isRetainedReplayRecord(held.record) &&
            deferredResultTransition(held.result, result.result))
        ) {
          diverged('changed remote terminal result');
        }
        await settled?.(conn, held.record, result.result);
        await writeResult(conn, held.id, result.encoded);
      }
      const previous = rows.length ? Number(rows[0].applied) : 0;
      const [completed] = await conn.query(
        'SELECT count(*) AS n FROM facade_records INDEXED BY facade_records_sequence WHERE peer=? AND direction=? AND source=? AND incarnation=? AND stream=? AND sequence>? AND sequence<=? AND result_bytes IS NOT NULL',
        [...key(peer, 'out', stream), previous, applied.sequence],
      );
      if (Number(completed.n) !== applied.sequence - previous) {
        diverged('applied ACK is missing terminal results');
      }
      // A legacy ACK can advance the ordinary application prefix but cannot
      // erase a receipt already recorded by a capable reader.
      const durableReceived = received.sequence < prior.received.sequence
        ? prior.received
        : received;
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
          durableReceived.sequence,
          durableReceived.hash,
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
    retainedReplay = true,
  ): Promise<Acknowledgement> {
    const after = cutOf(rawAfter);
    integer(limits.maxBytes, 1);
    integer(limits.maxItems, 1);
    return await this.db.tx(async (conn) => {
      const heads = await headsInTx(conn, peer, 'in', stream);
      // Local application can be ahead of the sender's result cursor. Only
      // that cursor tells us which retained results it already has.
      const received = retainedReplay
        ? heads.received
        : await ordinaryCut(conn, peer, 'in', heads, after.sequence);
      if (after.sequence > heads.applied.sequence) {
        diverged('result cursor exceeds applied cut');
      }
      if (after.sequence) {
        const held = await recordInTx(conn, peer, 'in', stream, after.sequence);
        if (!held || held.record.hash !== after.hash) {
          diverged('result cursor digest mismatch');
        }
      }
      const candidates = await conn.query(
        'SELECT sequence,hash,result_bytes AS bytes FROM facade_records INDEXED BY facade_records_sequence WHERE peer=? AND direction=? AND source=? AND incarnation=? AND stream=? AND sequence>? AND sequence<=? ORDER BY sequence LIMIT ?',
        [
          ...key(peer, 'in', stream),
          after.sequence,
          Math.min(heads.applied.sequence, received.sequence),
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

  /** Later finals use the existing ACK result list, below its applied cut. */
  async deferredAcknowledgement(
    peer: string,
    stream: Stream,
    applied: Cut,
    limits: PageLimits,
    tenant?: Database,
  ): Promise<Acknowledgement | null> {
    const { received } = await this.heads(peer, 'in', stream);
    return await (tenant ?? this.db).tx(
      async function takeDeferredResultPage(conn) {
        const rows = await conn.query(
          `SELECT sequence,hash,final_json FROM facade_restore_deferred_results
         WHERE peer=? AND source=? AND incarnation=? AND stream=? AND delivered=0
         AND final_json IS NOT NULL AND sequence<=? ORDER BY ${
            tenant ? 'final_order,' : ''
          } sequence LIMIT ?`,
          [
            peer,
            stream.source,
            stream.incarnation,
            stream.stream,
            applied.sequence,
            limits.maxItems,
          ],
        );
        if (!rows.length) return null;
        let bytes = 0;
        const results: TerminalResult[] = [];
        for (const row of rows) {
          const result = {
            sequence: Number(row.sequence),
            hash: String(row.hash),
            result: JSON.parse(String(row.final_json)),
          };
          const size =
            new TextEncoder().encode(canonicalJson(result)).byteLength;
          if (results.length && bytes + size > limits.maxBytes) break;
          results.push(result);
          bytes += size;
        }
        return { received, applied, results };
      },
    );
  }

  /** A lost result, lost response or restart leaves the saved final sendable. */
  async confirmDeferredAcknowledgement(
    peer: string,
    stream: Stream,
    results: readonly TerminalResult[],
    tenant?: Database,
  ): Promise<void> {
    await (tenant ?? this.db).tx(async function confirmFinalResultPage(conn) {
      for (const result of results) {
        const changed = await conn.execute(
          `UPDATE facade_restore_deferred_results SET delivered=1 WHERE peer=? AND source=? AND incarnation=?
           AND stream=? AND sequence=? AND hash=? AND final_json=?`,
          [
            peer,
            stream.source,
            stream.incarnation,
            stream.stream,
            result.sequence,
            result.hash,
            canonicalJson(result.result),
          ],
        );
        if (!changed) diverged('deferred result confirmation differs');
      }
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
    return ackCuts(rows[0]);
  }

  /** Read only the requested stream identities, in one read view. */
  async acknowledgedAll(
    peer: string,
    streams: readonly Stream[],
  ): Promise<Heads[]> {
    if (!streams.length) return [];
    const rows = await this.db.query(
      `SELECT a.received,a.received_hash,a.applied,a.applied_hash
       FROM json_each(?) AS requested LEFT JOIN facade_export_acks a
       ON a.peer=? AND a.source=json_extract(requested.value,'$[0]')
       AND a.incarnation=json_extract(requested.value,'$[1]')
       AND a.stream=json_extract(requested.value,'$[2]')
       ORDER BY CAST(requested.key AS INTEGER)`,
      [
        JSON.stringify(streams.map(({ source, incarnation, stream }) => [
          source,
          incarnation,
          stream,
        ])),
        peer,
      ],
    );
    return streams.map((stream, index) => ({
      ...streamOf(stream),
      ...ackCuts(rows[index]),
    }));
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
        "SELECT sequence FROM facade_records INDEXED BY facade_records_operation WHERE peer=? AND direction='out' AND source=? AND incarnation=? AND operation_id=?",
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
