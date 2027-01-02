import { canonicalJson } from '#engine/canonical-json.ts';
import type {
  ReplayIdentity,
  StagedObligation,
  StoredAdmission,
} from '#engine/commons/admission.ts';
import { badRequest, unavailable } from '#engine/commons/errors.ts';
import type { SignedJob } from '#engine/commons/job.ts';
import type { MatrixResult } from '#engine/commons/result.ts';
import { budgetJson, type Publication } from './protocol.ts';
import type { Config, SqlValue, Storage } from './runtime.ts';

export type JobRow = {
  seq: number;
  destination: string;
  txn: string;
  digest: string;
  state: 'pending' | 'attempt' | 'answered' | 'refused' | 'settled';
  due: number;
  generation: number;
  result: string | null;
};
const CHUNK_BYTES = 1024 * 1024;
/** Workers allow six simultaneous outgoing connections per invocation. */
export const DELIVERY_PAGE_SIZE = 6;

/** Every method changing more than one fact is called in transactionSync.
 * Indexed heads never scan the indefinitely retained replay/result history. */
export class CommonsStore {
  constructor(readonly storage: Storage, readonly config: Config) {
    storage.transactionSync(() => {
      this.run(
        'CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, value TEXT NOT NULL)',
      );
      this.run(
        'CREATE TABLE IF NOT EXISTS pieces (owner TEXT NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(owner,part))',
      );
      this.run(
        'CREATE TABLE IF NOT EXISTS incoming (origin TEXT NOT NULL, txn TEXT NOT NULL, digest TEXT NOT NULL, identity TEXT NOT NULL, result TEXT NOT NULL, pos INTEGER UNIQUE NOT NULL, PRIMARY KEY(origin,txn))',
      );
      this.run(
        'CREATE TABLE IF NOT EXISTS obligations (pos INTEGER PRIMARY KEY)',
      );
      this.run(
        'CREATE TABLE IF NOT EXISTS outgoing (seq INTEGER PRIMARY KEY, destination TEXT NOT NULL, txn TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL, due INTEGER NOT NULL, generation INTEGER NOT NULL, result TEXT, UNIQUE(destination,txn))',
      );
      this.run(
        'CREATE INDEX IF NOT EXISTS outgoing_order ON outgoing(destination,state,seq)',
      );
      this.run(
        'CREATE TABLE IF NOT EXISTS heads (destination TEXT PRIMARY KEY, seq INTEGER NOT NULL, due INTEGER, FOREIGN KEY(seq) REFERENCES outgoing(seq))',
      );
      this.run('CREATE INDEX IF NOT EXISTS heads_due ON heads(due)');
      this.run('CREATE INDEX IF NOT EXISTS heads_due_seq ON heads(due,seq)');
      this.run(
        'CREATE UNIQUE INDEX IF NOT EXISTS heads_sequence ON heads(seq)',
      );
      this.run(
        "CREATE INDEX IF NOT EXISTS outgoing_active ON outgoing(destination,seq) WHERE state IN ('pending','attempt','refused')",
      );
      const binding = canonicalJson({
        server: config.server,
        generation: config.generation,
        pin: config.pin,
      });
      const held = this.meta('binding');
      if (held !== null && held !== binding) {
        unavailable('durable pairing mismatch');
      }
      this.setMeta('binding', binding);
    });
  }
  run(query: string, ...args: SqlValue[]): Record<string, SqlValue>[] {
    return [...this.storage.sql.exec(query, ...args)];
  }
  tx<T>(run: () => T): T {
    return this.storage.transactionSync(run);
  }
  meta(name: string): string | null {
    const row = this.run('SELECT value FROM meta WHERE name=?', name)[0];
    return row ? String(row.value) : null;
  }
  setMeta(name: string, value: string): void {
    this.run(
      'INSERT INTO meta VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value',
      name,
      value,
    );
  }
  counter(name: string): number {
    return Number(this.meta(name) ?? '0');
  }
  next(name: string): number {
    const value = this.counter(name) + 1;
    if (!Number.isSafeInteger(value)) unavailable('stream position exhausted');
    this.setMeta(name, String(value));
    return value;
  }
  writePayload(owner: string, value: unknown, max: number): void {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    if (bytes.length > max) unavailable('payload exceeds pull budget');
    this.deletePayload(owner);
    const used = this.counter('payload-bytes') + bytes.length;
    if (used > this.config.limits.stored) {
      unavailable('storage budget exhausted');
    }
    for (let offset = 0, part = 0; offset < bytes.length; part++) {
      this.run(
        'INSERT INTO pieces VALUES(?,?,?)',
        owner,
        part,
        bytes.slice(offset, offset += CHUNK_BYTES),
      );
    }
    this.setMeta('payload-bytes', String(used));
  }
  readPayload<T>(owner: string): T {
    const rows = this.run(
      'SELECT bytes FROM pieces WHERE owner=? ORDER BY part',
      owner,
    );
    if (!rows.length) unavailable('retained payload unavailable');
    const parts = rows.map((row) => new Uint8Array(row.bytes as ArrayBuffer));
    const bytes = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  }
  deletePayload(owner: string): void {
    const [row] = this.run(
      'SELECT COALESCE(SUM(length(bytes)),0) AS n FROM pieces WHERE owner=?',
      owner,
    );
    this.run('DELETE FROM pieces WHERE owner=?', owner);
    this.setMeta(
      'payload-bytes',
      String(this.counter('payload-bytes') - Number(row.n)),
    );
  }
  publication(): Publication {
    if (this.meta('publication') === null) {
      unavailable('Home publication missing');
    }
    return this.readPayload<Publication>('publication');
  }
  publish(publication: Publication): void {
    const bytes = canonicalJson(publication);
    const held = this.meta('publication');
    if (held !== null) {
      const current = this.publication();
      if (
        publication.revision < current.revision ||
        publication.revision === current.revision &&
          canonicalJson(current) !== bytes
      ) badRequest('publication revision collision or rollback');
      if (canonicalJson(current) === bytes) return;
    }
    this.writePayload('publication', publication, this.config.limits.private);
    this.setMeta('publication', String(publication.revision));
  }
  admission(identity: ReplayIdentity): StoredAdmission | null {
    const row = this.run(
      'SELECT identity,result FROM incoming WHERE origin=? AND txn=?',
      identity.origin,
      identity.txnId,
    )[0];
    return row
      ? {
        identity: JSON.parse(String(row.identity)),
        result: JSON.parse(String(row.result)),
      }
      : null;
  }
  saveAdmission(
    obligation: StagedObligation,
    publication: Publication,
    now: number,
    freshUntil: number,
  ): MatrixResult {
    const identity = obligation.identity;
    const held = this.admission(identity);
    if (held) {
      if (canonicalJson(held.identity) !== canonicalJson(identity)) {
        badRequest('transaction identity collision');
      }
      return held.result;
    }
    if (this.publication().revision !== publication.revision) {
      unavailable('publication changed during admission');
    }
    if (freshUntil < now) {
      unavailable('admission evidence expired before commit');
    }
    budgetJson(obligation.result.body, this.config.limits.response);
    const pos = this.next('incoming-sequence');
    budgetJson(
      admissionPage(this.config.generation, pos - 1, pos, obligation),
      this.config.limits.private,
    );
    // One transaction owns original evidence, staged children and public verdict.
    this.writePayload('in:' + pos, obligation, this.config.limits.obligation);
    this.run('INSERT INTO obligations VALUES(?)', pos);
    this.run(
      'INSERT INTO incoming VALUES(?,?,?,?,?,?)',
      identity.origin,
      identity.txnId,
      identity.replayHash,
      canonicalJson(identity),
      JSON.stringify(obligation.result),
      pos,
    );
    return obligation.result;
  }
  pull(): unknown {
    const completed = this.counter('completed');
    const row = this.run(
      'SELECT pos FROM obligations WHERE pos>? ORDER BY pos LIMIT 1',
      completed,
    )[0];
    if (!row) {
      return { generation: this.config.generation, completed, items: [] };
    }
    const position = Number(row.pos);
    if (position !== completed + 1) unavailable('obligation stream gap');
    const obligation = this.readPayload<StagedObligation>('in:' + position);
    this.setMeta('issued', String(Math.max(position, this.counter('issued'))));
    return admissionPage(
      this.config.generation,
      completed,
      position,
      obligation,
    );
  }
  acknowledge(through: number): void {
    const completed = this.counter('completed');
    if (through <= completed) return;
    if (through > this.counter('issued') || through !== completed + 1) {
      badRequest('ACK exceeds issued contiguous prefix');
    }
    if (!this.run('SELECT pos FROM obligations WHERE pos=?', through).length) {
      badRequest('ACK has no obligation');
    }
    this.deletePayload('in:' + through);
    this.run('DELETE FROM obligations WHERE pos=?', through);
    this.setMeta('completed', String(through));
  }
  job(destination: string, txn: string): JobRow | null {
    const row = this.run(
      'SELECT * FROM outgoing WHERE destination=? AND txn=?',
      destination,
      txn,
    )[0];
    return row ? row as unknown as JobRow : null;
  }
  exactJob(destination: string, txn: string, digest: string): JobRow {
    const row = this.job(destination, txn);
    if (!row || row.digest !== digest) badRequest('unknown exact job');
    return row;
  }
  /** Old tokens and a replay of a released token are reads, never new grants. */
  resumable(
    destination: string,
    txn: string,
    digest: string,
    attempt: number,
  ): JobRow | null {
    if (!Number.isSafeInteger(attempt) || attempt <= 0) {
      badRequest('expected a positive safe attempt');
    }
    const row = this.exactJob(destination, txn, digest);
    if (attempt > row.generation) badRequest('future refusal attempt');
    if (attempt < row.generation || row.state !== 'refused') return null;
    const [head] = this.run(
      'SELECT seq,due FROM heads WHERE destination=?',
      destination,
    );
    if (!head || head.seq !== row.seq || head.due !== null) {
      unavailable('refused destination head differs');
    }
    return row;
  }
  /** Called only after asynchronous validation, under Delivery serialization.
   * Recheck the original bytes and every grant fact in the final transaction. */
  resume(row: JobRow, attempt: number, job: SignedJob, now: number): void {
    const current = this.resumable(
      row.destination,
      row.txn,
      row.digest,
      attempt,
    );
    if (
      !current || current.seq !== row.seq ||
      current.generation !== row.generation ||
      canonicalJson(this.readPayload('out:' + row.seq)) !== canonicalJson(job)
    ) unavailable('refused job changed during release');
    if (
      new TextEncoder().encode(job.body).length > this.config.limits.transaction
    ) {
      unavailable('retained transaction exceeds deployment budget');
    }
    budgetCustody(job, row.digest, this.config);
    this.run(
      "UPDATE outgoing SET state='pending',result=NULL,due=? WHERE seq=?",
      now,
      row.seq,
    );
    this.run(
      'UPDATE heads SET due=? WHERE destination=? AND seq=?',
      now,
      row.destination,
      row.seq,
    );
  }
  submit(job: SignedJob, digest: string, now: number): void {
    const held = this.job(job.destination, job.txnId);
    if (held) {
      if (held.digest !== digest) badRequest('conflicting resubmission');
      return;
    }
    const seq = this.next('outgoing-sequence');
    this.writePayload('out:' + seq, job, this.config.limits.private);
    this.run(
      "INSERT INTO outgoing VALUES(?,?,?,?,'pending',?,0,NULL)",
      seq,
      job.destination,
      job.txnId,
      digest,
      now,
    );
    this.run(
      'INSERT INTO heads VALUES(?,?,?) ON CONFLICT(destination) DO NOTHING',
      job.destination,
      seq,
      now,
    );
  }
  settle(destination: string, txn: string, digest: string): void {
    const row = this.exactJob(destination, txn, digest);
    if (row.state === 'settled') return;
    if (row.state !== 'answered' || row.result === null) {
      badRequest('job has no Matrix answer to settle');
    }
    this.run(
      "UPDATE outgoing SET state='settled',result=NULL WHERE seq=?",
      row.seq,
    );
    this.deletePayload('out:' + row.seq);
  }
  heads(): JobRow[] {
    return this.run(
      'SELECT o.* FROM heads h JOIN outgoing o ON o.seq=h.seq ORDER BY o.seq',
    ) as unknown as JobRow[];
  }
  earliest(): number | null {
    const row = this.run(
      'SELECT due FROM heads WHERE due IS NOT NULL ORDER BY due LIMIT 1',
    )[0];
    return row ? Number(row.due) : null;
  }
  dueHeads(now: number): JobRow[] {
    return this.run(
      "SELECT o.* FROM heads h JOIN outgoing o ON o.seq=h.seq WHERE h.due<=? AND o.state IN ('pending','attempt') ORDER BY h.due,h.seq LIMIT ?",
      now,
      DELIVERY_PAGE_SIZE,
    ) as unknown as JobRow[];
  }
  lease(row: JobRow, now: number, leaseMs: number): JobRow | null {
    const fresh = this.run(
      "SELECT o.* FROM heads h JOIN outgoing o ON o.seq=h.seq WHERE h.destination=? AND h.seq=? AND o.generation=? AND h.due<=? AND o.state IN ('pending','attempt')",
      row.destination,
      row.seq,
      row.generation,
      now,
    )[0] as unknown as JobRow | undefined;
    if (!fresh) return null;
    const generation = fresh.generation + 1;
    if (!Number.isSafeInteger(generation)) {
      unavailable('attempt generation exhausted');
    }
    const due = now + leaseMs;
    this.run(
      "UPDATE outgoing SET state='attempt',generation=?,due=? WHERE seq=?",
      generation,
      due,
      row.seq,
    );
    this.run(
      'UPDATE heads SET due=? WHERE destination=? AND seq=?',
      due,
      row.destination,
      row.seq,
    );
    return { ...fresh, state: 'attempt', generation, due };
  }
  finish(
    attempt: JobRow,
    outcome:
      | { kind: 'answered'; result: MatrixResult }
      | { kind: 'pending' | 'refused'; status: number | null },
    now: number,
  ): void {
    const fresh = this.job(attempt.destination, attempt.txn);
    if (
      fresh?.state !== 'attempt' ||
      fresh.generation !== attempt.generation
    ) return;
    const result = outcome.kind === 'answered'
      ? JSON.stringify(outcome.result)
      : JSON.stringify({ status: outcome.status });
    const due = now + retryDelay(attempt.generation);
    this.run(
      'UPDATE outgoing SET state=?,result=?,due=? WHERE seq=?',
      outcome.kind,
      result,
      due,
      attempt.seq,
    );
    if (outcome.kind === 'answered') {
      this.run(
        'DELETE FROM heads WHERE destination=? AND seq=?',
        attempt.destination,
        attempt.seq,
      );
      const next = this.run(
        "SELECT seq,due FROM outgoing WHERE destination=? AND seq>? AND state IN ('pending','attempt','refused') ORDER BY seq LIMIT 1",
        attempt.destination,
        attempt.seq,
      )[0];
      if (next) {
        this.run(
          'INSERT INTO heads VALUES(?,?,?)',
          attempt.destination,
          next.seq,
          next.due,
        );
      }
    } else {
      this.run(
        'UPDATE heads SET due=? WHERE destination=? AND seq=?',
        outcome.kind === 'refused' ? null : due,
        attempt.destination,
        attempt.seq,
      );
    }
  }
  status(): unknown {
    const [count] = this.run('SELECT COUNT(*) AS n FROM heads');
    return {
      generation: this.config.generation,
      heads: [],
      activeHeads: Number(count.n),
      headsTruncated: Number(count.n) > 0,
      received: this.counter('incoming-sequence'),
      completed: this.counter('completed'),
      issued: this.counter('issued'),
      payloadBytes: this.counter('payload-bytes'),
    };
  }
  boundedStatus(base: Record<string, unknown>): unknown {
    const response = {
      ...base,
      heads: [] as Record<string, unknown>[],
      headsTruncated: false,
    };
    // Reserve all fixed fields and the longer boolean spelling up front.
    let remaining = this.config.limits.private -
      new TextEncoder().encode(budgetJson(response, this.config.limits.private))
        .length;
    let after = 0;
    const activeHeads = Number(base.activeHeads);
    while (response.heads.length < activeHeads) {
      // Keyset selection uses heads_sequence, never retained results/payloads.
      const row = this.run(
        'SELECT h.seq,o.destination,o.txn,o.state,o.due,o.generation FROM heads h JOIN outgoing o ON o.seq=h.seq WHERE h.seq>? ORDER BY h.seq LIMIT 1',
        after,
      )[0];
      if (!row) break;
      const detail = {
        destination: row.destination,
        txnId: row.txn,
        state: row.state,
        due: row.due,
        attempt: row.generation,
      };
      const bytes = new TextEncoder().encode(JSON.stringify(detail)).length +
        (response.heads.length ? 1 : 0);
      if (bytes > remaining) break;
      response.heads.push(detail);
      remaining -= bytes;
      after = Number(row.seq);
    }
    response.headsTruncated = response.heads.length < activeHeads;
    return response;
  }
}
export function admissionPage(
  generation: string,
  completed: number,
  position: number,
  obligation: StagedObligation,
): unknown {
  return { generation, completed, items: [{ position, obligation }] };
}
export function handoffReceipt(job: SignedJob, digest: string) {
  return {
    kind: 'commons-handoff',
    version: 1,
    destination: job.destination,
    txnId: job.txnId,
    digest,
  };
}
export function jobAnswer(
  destination: string,
  txnId: string,
  digest: string,
  state: JobRow['state'],
  result: unknown,
  attempt?: number,
) {
  return {
    destination,
    txnId,
    digest,
    state,
    result,
    ...(state === 'refused' ? { attempt } : {}),
  };
}
export function resumeRequest(
  generation: string,
  destination: string,
  txnId: string,
  digest: string,
  attempt: number,
) {
  return { generation, destination, txnId, digest, attempt };
}
export function budgetCustody(
  job: SignedJob,
  digest: string,
  config: Config,
): void {
  budgetJson(handoffReceipt(job, digest), config.limits.private);
  budgetJson(
    jobAnswer(
      job.destination,
      job.txnId,
      digest,
      'refused',
      { status: 499 },
      Number.MAX_SAFE_INTEGER,
    ),
    config.limits.private,
  );
  budgetJson(
    resumeRequest(
      config.generation,
      job.destination,
      job.txnId,
      digest,
      Number.MAX_SAFE_INTEGER,
    ),
    config.limits.private,
  );
  // Reserve the whole bounded peer body, plus its typed Matrix result and the
  // exact private identity wrapper, before accepting a job we must answer.
  const wrapper = budgetJson(
    jobAnswer(job.destination, job.txnId, digest, 'answered', {
      status: 200,
      body: null,
    }),
    config.limits.private,
  );
  if (
    new TextEncoder().encode(wrapper).length - 4 + config.limits.response >
      config.limits.private
  ) unavailable('peer result cannot fit private response budget');
}
export function retryDelay(generation: number): number {
  return Math.min(
    3600_000,
    1000 * 2 ** Math.min(12, Math.max(0, generation - 1)),
  );
}
