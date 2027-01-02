import { canonicalJson } from '#engine/canonical-json.ts';
import {
  createSignedJob,
  type SignedJob,
  signedJobDigest,
} from '#engine/commons/job.ts';
import { type MatrixResult, matrixResult } from '#engine/commons/result.ts';
import type { Signer } from '#engine/room/signer.ts';
import type { Conn, Database } from '#engine/store/db.ts';
import {
  CommonsDeliveryDivergence,
  commonsDeliveryOwner,
  commonsJobAttempts,
  commonsJobResult,
  commonsState,
  type Dispatch,
  type DispatchEnvelope,
  positiveCommonsAttempt,
  recordCommonsDivergence,
  recordDeliveryCapacity,
  type Settlement,
  UnattemptedBatch,
  validateCommonsCompletion,
  validateFrozenEnvelope,
} from '#engine/server/delivery.ts';
import type { Publication } from '#engine/commons/publication.ts';
import { config } from '#engine/config.ts';
import { isBlocked } from '#engine/federation/peers.ts';
import { validateSignedJob } from '#engine/commons/job.ts';

export type HomeBinding = {
  home: string;
  origin: string;
  generation: string;
  certificate: string;
};
export type PrivateOperations = (
  operation: 'submit' | 'result' | 'settle' | 'resume',
  fields: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<unknown>;
type Job = {
  destination: string;
  txnId: string;
  generation: string;
  job: SignedJob;
  bytes: string;
  digest: string;
  state: string;
  result: MatrixResult | null;
  refusedAttempt: number | null;
  resumeAttempt: number | null;
};

export async function bindHome(
  db: Database,
  inputBinding: HomeBinding,
  inputDestinations: readonly string[],
): Promise<void> {
  const binding = structuredClone(inputBinding);
  const destinations = [...inputDestinations];
  const origin = new URL(binding.origin);
  if (
    origin.protocol !== 'https:' || origin.origin !== binding.origin ||
    origin.username || origin.password || !binding.generation ||
    !/^[a-f0-9]{64}$/i.test(binding.certificate)
  ) {
    throw new Error('invalid Commons Home binding');
  }
  await db.tx(async function persistBinding(tx) {
    const [held] = await tx.query('SELECT * FROM commons_binding');
    if (held) {
      for (
        const key of ['home', 'origin', 'generation', 'certificate'] as const
      ) {
        if (held[key] !== binding[key]) {
          throw new Error('Commons binding diverged');
        }
      }
      const previous = (await tx.query(
        'SELECT destination FROM commons_destinations ORDER BY destination',
      ))
        .map((row) => String(row.destination));
      if (
        canonicalJson(previous) !==
          canonicalJson([...new Set(destinations)].sort())
      ) {
        throw new Error('Commons destinations diverged');
      }
      return;
    }
    await tx.execute(
      'INSERT INTO commons_binding(singleton,home,origin,generation,certificate) VALUES(1,?,?,?,?)',
      [binding.home, binding.origin, binding.generation, binding.certificate],
    );
    for (const destination of new Set(destinations)) {
      await tx.execute('INSERT INTO commons_destinations VALUES(?)', [
        destination,
      ]);
    }
  });
}

export async function checkHomeBinding(
  tx: Pick<Conn, 'query'>,
  binding: HomeBinding,
): Promise<void> {
  const [row] = await tx.query(
    'SELECT 1 FROM commons_binding WHERE singleton=1 AND home=? AND origin=? AND generation=? AND certificate=?',
    [binding.home, binding.origin, binding.generation, binding.certificate],
  );
  if (!row) throw new Error('Commons binding diverged');
}

/** Persist local permission only. Reconciliation owns every network grant. */
export async function authorizeCommonsResume(
  db: Database,
  home: string,
  destination: string,
  txnId: string,
  digest: string,
  attempt: number,
): Promise<void> {
  if (
    !destination || !txnId || !/^[a-f0-9]{64}$/.test(digest) ||
    !positiveCommonsAttempt(attempt)
  ) {
    throw new Error('invalid Commons resume coordinates');
  }
  await db.tx(async function approveExactRefusal(tx) {
    const [row] = await tx.query(
      'SELECT * FROM commons_binding WHERE singleton=1 AND home=?',
      [home],
    );
    if (!row) throw new Error('Commons tenant binding diverged');
    const binding = {
      home,
      origin: String(row.origin),
      generation: String(row.generation),
      certificate: String(row.certificate),
    };
    const job = await readOwnedJob(tx, binding, destination, txnId);
    await validateFrozenEnvelope(tx, {
      destination,
      txnId,
      body: job.job.body,
    });
    if (
      job.state !== 'refused' || job.digest !== digest ||
      job.refusedAttempt !== attempt || await isBlocked(tx, destination)
    ) throw new Error('Commons refusal is not available for resume');
    if (
      await tx.execute(
        "UPDATE commons_jobs SET resume_attempt=? WHERE destination=? AND txn_id=? AND generation=? AND digest=? AND state='refused' AND refused_attempt=? AND resume_attempt IS ?",
        [
          attempt,
          destination,
          txnId,
          binding.generation,
          digest,
          attempt,
          job.resumeAttempt,
        ],
      ) !== 1
    ) throw new Error('Commons refusal changed');
  });
}

/** The publisher supplies the room generations from its coherent room cut. */
export async function archivePublication(
  db: Database,
  inputBinding: HomeBinding,
  inputPublication: Publication,
  inputGenerations: Readonly<Record<string, string>>,
): Promise<string> {
  const binding = structuredClone(inputBinding);
  const publication = structuredClone(inputPublication);
  const generations = structuredClone(inputGenerations);
  const bytes = canonicalJson(publication);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(bytes),
  );
  const hash = [...new Uint8Array(digest)].map((b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
  await db.tx(async function savePublication(tx) {
    await checkHomeBinding(tx, binding);
    const [old] = await tx.query(
      'SELECT publication,digest,room_generations FROM commons_publications WHERE revision=?',
      [publication.revision],
    );
    const cut = canonicalJson(generations);
    if (old) {
      if (
        old.publication !== bytes || old.digest !== hash ||
        old.room_generations !== cut
      ) {
        throw new Error('Commons publication diverged');
      }
      return;
    }
    const [head] = await tx.query(
      'SELECT publication_head FROM commons_binding',
    );
    if (
      publication.revision <= Number(head.publication_head) ||
      publication.home.server !== binding.home
    ) {
      throw new Error('Commons publication revision regressed');
    }
    if (publication.rooms.some((room) => !generations[room.roomId])) {
      throw new Error('Commons publication lacks room generation');
    }
    await tx.execute('INSERT INTO commons_publications VALUES(?,?,?,?,?)', [
      publication.revision,
      bytes,
      hash,
      cut,
      'pending',
    ]);
    await tx.execute(
      'UPDATE commons_binding SET publication_head=? WHERE singleton=1',
      [publication.revision],
    );
  });
  return hash;
}

async function readJob(
  db: Pick<Conn, 'query'>,
  destination: string,
  txnId: string,
): Promise<Job | null> {
  const [row] = await db.query(
    'SELECT * FROM commons_jobs WHERE destination=? AND txn_id=?',
    [destination, txnId],
  );
  if (!row) return null;
  try {
    return {
      destination,
      txnId,
      generation: String(row.generation),
      job: JSON.parse(String(row.job)),
      bytes: String(row.job),
      digest: String(row.digest),
      state: String(row.state),
      result: commonsJobResult(destination, row.state, row.result),
      ...commonsJobAttempts(
        destination,
        row.state,
        row.refused_attempt,
        row.resume_attempt,
      ),
    };
  } catch {
    throw new CommonsDeliveryDivergence(destination, 'stored job');
  }
}

/** Re-read the operation's current owner. Completed IDs no longer depend on
 * this destination's next selection. */
async function readOwnedJob(
  tx: Pick<Conn, 'query'>,
  binding: HomeBinding,
  destination: string,
  txnId: string,
): Promise<Job> {
  await checkHomeBinding(tx, binding);
  const job = await readJob(tx, destination, txnId);
  if (!job || job.generation !== binding.generation) {
    throw new CommonsDeliveryDivergence(destination, 'prepared ownership');
  }
  if (job.state === 'settled-awaiting-ack' || job.state === 'acknowledged') {
    await validateCommonsCompletion(tx, destination, txnId);
  } else {
    const owner = await commonsDeliveryOwner(tx, destination);
    if (
      !owner || owner.batch.txnId !== txnId ||
      owner.preparedDigest !== job.digest
    ) throw new CommonsDeliveryDivergence(destination, 'prepared ownership');
  }
  return job;
}

/** The digest await may overlap local completion, but not a change of evidence.
 * Shared with the later explicit operator CAS. False ends this advance pass. */
export async function validateJobSnapshot(
  tx: Pick<Conn, 'query'>,
  binding: HomeBinding,
  expected: Job,
): Promise<boolean> {
  const current = await readOwnedJob(
    tx,
    binding,
    expected.destination,
    expected.txnId,
  );
  if (
    canonicalJson({
      ...current,
      state: expected.state,
      resumeAttempt: expected.resumeAttempt,
    }) !==
      canonicalJson(expected)
  ) throw new CommonsDeliveryDivergence(expected.destination, 'stored job');
  if (current.state === expected.state) {
    return current.resumeAttempt === expected.resumeAttempt;
  }
  if (
    expected.state === 'answered' && current.state === 'settled-awaiting-ack'
  ) {
    return false;
  }
  throw new CommonsDeliveryDivergence(expected.destination, 'stored job');
}

function jobIdentity(job: Job): Record<string, unknown> {
  return {
    generation: job.generation,
    destination: job.destination,
    txnId: job.txnId,
    digest: job.digest,
  };
}

function validateIdentity(raw: unknown, job: Job): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Commons response identity diverged');
  }
  const value = raw as Record<string, unknown>;
  if (
    value.destination !== job.destination || value.txnId !== job.txnId ||
    value.digest !== job.digest
  ) {
    throw new Error('Commons response identity diverged');
  }
  return value;
}

export function validatedHandoff(raw: unknown, job: Job): void {
  const receipt = validateIdentity(raw, job);
  if (receipt.kind !== 'commons-handoff' || receipt.version !== 1) {
    throw new Error('Commons response is not a custody receipt');
  }
}

export function validatedResult(raw: unknown, job: Job): {
  state: string;
  result: MatrixResult | null;
  diagnostic: string | null;
  refusedAttempt: number | null;
  resumeAttempt: number | null;
} {
  const value = validateIdentity(raw, job);
  const state = commonsState(
    value.state,
    [
      'pending',
      'attempt',
      'answered',
      'refused',
      'settled',
    ] as const,
  );
  if (state === null) {
    throw new Error('Commons result state diverged');
  }
  if (state === 'settled' && value.result !== null) {
    throw new Error('Commons settlement result diverged');
  }
  if (state === 'answered') {
    const result = value.result as MatrixResult | null;
    if (!result || result.status !== 200) {
      throw new Error('Commons result is not remote HTTP 200');
    }
    return {
      state: 'answered',
      result: matrixResult(result.status, result.body),
      diagnostic: null,
      refusedAttempt: job.refusedAttempt,
      resumeAttempt: null,
    };
  }
  let refusedAttempt = job.refusedAttempt;
  let resumeAttempt: number | null = null;
  if (state === 'refused') {
    if (!Object.hasOwn(value, 'attempt')) {
      if (refusedAttempt !== null) {
        throw new Error('Commons refusal attempt missing');
      }
    } else {
      if (
        !positiveCommonsAttempt(value.attempt) ||
        (refusedAttempt !== null && (
          value.attempt < refusedAttempt ||
          (value.attempt === refusedAttempt && job.state !== 'refused')
        ))
      ) throw new Error('Commons refusal attempt regressed');
      if (value.attempt === refusedAttempt) resumeAttempt = job.resumeAttempt;
      refusedAttempt = value.attempt;
    }
  }
  return {
    state,
    result: null,
    diagnostic: state === 'refused' ? 'remote-refused' : null,
    refusedAttempt,
    resumeAttempt,
  };
}

/** Cancel the private primitive and bound its wait, including a broken injected
 * transport. Only the actual private client in E may perform HTTP. */
async function privateCall(
  operations: PrivateOperations,
  operation: Parameters<PrivateOperations>[0],
  fields: Record<string, unknown>,
  parent: AbortSignal,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  const abort = () => controller.abort(parent.reason);
  parent.throwIfAborted();
  parent.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(
    () =>
      controller.abort(new DOMException('private deadline', 'TimeoutError')),
    timeoutMs,
  );
  let rejectAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      operations(operation, fields, controller.signal),
      new Promise<never>((_resolve, reject) => {
        rejectAbort = () => reject(controller.signal.reason);
        controller.signal.addEventListener('abort', rejectAbort, {
          once: true,
        });
        if (controller.signal.aborted) rejectAbort();
      }),
    ]);
  } finally {
    clearTimeout(timer);
    parent.removeEventListener('abort', abort);
    if (rejectAbort) {
      controller.signal.removeEventListener('abort', rejectAbort);
    }
  }
}

function interruptible<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    function abort(): void {
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() =>
      signal.removeEventListener('abort', abort)
    );
    // Observe work even if cancellation won before this wait was installed.
    // The queued continuation still belongs to coordinator shutdown.
    if (signal.aborted) abort();
  });
}

export function commonsHomeSender(deps: {
  db: Database;
  binding: HomeBinding;
  signer: Signer;
  operations: PrivateOperations;
  transactionBytes: number;
  privateBytes: number;
  timeoutMs?: number;
}) {
  const { db } = deps;
  const binding = structuredClone(deps.binding);
  const shutdown = new AbortController();
  const active = new Map<string, Promise<void>>();
  const listeners = new Set<() => void>();
  let revision = 0;
  function notify(): void {
    revision++;
    for (const listener of [...listeners]) listener();
  }
  function wait(version: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (revision !== version) return Promise.resolve();
    return new Promise((resolve, reject) => {
      function finish(): void {
        listeners.delete(finish);
        signal.removeEventListener('abort', abort);
        resolve();
      }
      function abort(): void {
        finish();
        reject(signal.reason);
      }
      listeners.add(finish);
      signal.addEventListener('abort', abort, { once: true });
    });
  }
  function serialized(
    job: Job,
    signal: AbortSignal,
    run: () => Promise<void>,
  ): Promise<void> {
    const key = canonicalJson([job.destination, job.txnId]);
    const old = active.get(key) ?? Promise.resolve();
    const next = old.catch(() => {}).then(() => {
      signal.throwIfAborted();
      return run();
    }).finally(() => {
      if (active.get(key) === next) active.delete(key);
    });
    active.set(key, next);
    void next.catch(() => {});
    return interruptible(next, signal);
  }
  async function update(
    job: Job,
    state: string,
    result: MatrixResult | null,
    diagnostic: string | null,
    refusedAttempt = job.refusedAttempt,
    resumeAttempt = job.resumeAttempt,
  ): Promise<boolean> {
    const saved = await db.tx(async function saveJobProgress(tx) {
      if (!await validateJobSnapshot(tx, binding, job)) {
        return false;
      }
      commonsJobAttempts(job.destination, state, refusedAttempt, resumeAttempt);
      const changed = await tx.execute(
        'UPDATE commons_jobs SET state=?,result=?,diagnostic=?,refused_attempt=?,resume_attempt=? WHERE destination=? AND txn_id=? AND generation=? AND digest=? AND state=? AND refused_attempt IS ? AND resume_attempt IS ?',
        [
          state,
          result === null ? null : canonicalJson(result),
          diagnostic,
          refusedAttempt,
          resumeAttempt,
          job.destination,
          job.txnId,
          job.generation,
          job.digest,
          job.state,
          job.refusedAttempt,
          job.resumeAttempt,
        ],
      );
      // Confirmed custody belongs to this validated current owner. An ACK for
      // an older completed job must not clear a later selection's capacity.
      if (changed === 1 && (state === 'handed-off' || state === 'answered')) {
        await recordDeliveryCapacity(tx, job.destination, false);
      }
      return changed === 1;
    });
    if (saved) {
      Object.assign(job, { state, result, refusedAttempt, resumeAttempt });
    }
    notify();
    return saved;
  }
  async function advance(initial: Job, signal: AbortSignal): Promise<void> {
    await serialized(initial, signal, async function advanceJob() {
      const job = await db.tx((tx) =>
        readOwnedJob(tx, binding, initial.destination, initial.txnId)
      );
      if (
        !job || job.digest !== initial.digest ||
        job.generation !== binding.generation
      ) {
        throw new CommonsDeliveryDivergence(
          initial.destination,
          'prepared ownership',
        );
      }
      let signed: SignedJob;
      try {
        signed = validateSignedJob(job.job, binding.home);
      } catch {
        throw new CommonsDeliveryDivergence(job.destination, 'signed job');
      }
      const digest = await signedJobDigest(signed);
      if (
        digest !== job.digest ||
        canonicalJson(signed) !== canonicalJson(job.job) ||
        signed.destination !== job.destination || signed.txnId !== job.txnId
      ) throw new CommonsDeliveryDivergence(job.destination, 'signed job');
      if (
        !await db.tx((tx) => validateJobSnapshot(tx, binding, job))
      ) return;
      if (
        job.state === 'acknowledged' ||
        job.state === 'answered'
      ) return;
      if (
        job.state === 'refused' && job.refusedAttempt !== null &&
        job.resumeAttempt === null
      ) return;
      let capacity = false;
      try {
        if (job.state === 'settled-awaiting-ack') {
          const value = validatedResult(
            await privateCall(
              deps.operations,
              'settle',
              jobIdentity(job),
              signal,
              deps.timeoutMs ?? 30_000,
            ),
            job,
          );
          if (value.state !== 'settled') {
            throw new Error('Commons settlement not acknowledged');
          }
          await update(job, 'acknowledged', job.result, null);
          return;
        }
        if (
          job.state === 'prepared' ||
          (job.state === 'refused' && job.resumeAttempt !== null)
        ) {
          const operation = job.state === 'prepared' ? 'submit' : 'resume';
          const fields = operation === 'submit'
            ? {
              generation: binding.generation,
              job: job.job,
              digest: job.digest,
            }
            : { ...jobIdentity(job), attempt: job.resumeAttempt };
          // Digest work is finished. This transaction is the final grant cut:
          // ownership, exact signed bytes, capacity and blocks are current.
          const disposition = await db.tx(async function authorizeSubmit(tx) {
            await checkHomeBinding(tx, binding);
            await validateFrozenEnvelope(tx, {
              destination: job.destination,
              txnId: job.txnId,
              body: job.job.body,
            });
            const current = await readJob(tx, job.destination, job.txnId);
            if (canonicalJson(current) !== canonicalJson(job)) {
              if (!await validateJobSnapshot(tx, binding, job)) {
                return 'changed';
              }
              throw new CommonsDeliveryDivergence(
                job.destination,
                'prepared ownership',
              );
            }
            if (
              new TextEncoder().encode(JSON.stringify(fields)).length >
                deps.privateBytes ||
              new TextEncoder().encode(job.job.body).length >
                Math.min(
                  deps.transactionBytes,
                  config().federation.bulkmaxbytes,
                )
            ) {
              await tx.execute(
                "UPDATE commons_jobs SET diagnostic='transaction-capacity-mismatch' WHERE destination=? AND txn_id=? AND digest=?",
                [job.destination, job.txnId, job.digest],
              );
              if (job.state === 'refused') {
                await recordDeliveryCapacity(tx, job.destination, true);
              }
              return 'capacity';
            }
            signal.throwIfAborted();
            return await isBlocked(tx, job.destination) ? 'blocked' : 'grant';
          });
          capacity = disposition === 'capacity';
          if (disposition === 'changed') return;
          if (disposition === 'grant') {
            // No intervening async work after the final grant transaction.
            const reply = await privateCall(
              deps.operations,
              operation,
              fields,
              signal,
              deps.timeoutMs ?? 30_000,
            );
            if (operation === 'submit') {
              validatedHandoff(reply, job);
              if (!await update(job, 'handed-off', null, null)) return;
            } else {
              const value = validatedResult(reply, job);
              if (value.state === 'settled') {
                throw new Error(
                  'Commons remote settlement without Home receipt',
                );
              }
              await update(
                job,
                value.state === 'refused' || value.state === 'answered'
                  ? value.state
                  : 'handed-off',
                value.result,
                value.diagnostic,
                value.refusedAttempt,
                value.resumeAttempt,
              );
              return;
            }
          }
        }
        // Capacity denies a new grant, not a bounded lookup of an ambiguous ID.
        if (
          new TextEncoder().encode(JSON.stringify(jobIdentity(job))).length >
            deps.privateBytes
        ) return;
        const value = validatedResult(
          await privateCall(
            deps.operations,
            'result',
            jobIdentity(job),
            signal,
            deps.timeoutMs ?? 30_000,
          ),
          job,
        );
        if (value.state === 'settled') {
          throw new Error('Commons remote settlement without Home receipt');
        }
        await update(
          job,
          value.state === 'answered' || value.state === 'refused'
            ? value.state
            : capacity && job.state === 'prepared'
            ? job.state
            : 'handed-off',
          value.result,
          capacity && job.state === 'prepared' && value.state !== 'answered' &&
            value.state !== 'refused'
            ? 'transaction-capacity-mismatch'
            : value.diagnostic,
          value.refusedAttempt,
          value.resumeAttempt,
        );
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof CommonsDeliveryDivergence) throw error;
        // Link faults are local custody uncertainty, never peer backoff or a
        // remote verdict. No private error body/Authorization is operational.
        await update(
          job,
          job.state,
          job.result,
          capacity
            ? 'transaction-capacity-mismatch'
            : 'private-link-unavailable',
        );
      }
    });
  }
  async function prepare(
    envelope: DispatchEnvelope,
    signal: AbortSignal,
  ): Promise<Job> {
    const previous = await db.tx(async function validateBeforeSigning(tx) {
      await checkHomeBinding(tx, binding);
      await validateFrozenEnvelope(tx, envelope);
      return await readJob(tx, envelope.destination, envelope.txnId);
    });
    if (previous) {
      if (
        previous.generation !== binding.generation ||
        previous.job.body !== envelope.body
      ) throw new Error('Commons job collision');
      await db.tx((tx) => validateFrozenEnvelope(tx, envelope));
      return previous;
    }
    const job = await createSignedJob(deps.signer, envelope, signal);
    const digest = await signedJobDigest(job);
    return await db.tx(async function persistSignedJob(tx) {
      await checkHomeBinding(tx, binding);
      const owner = await commonsDeliveryOwner(tx, envelope.destination);
      const existing = await readJob(tx, envelope.destination, envelope.txnId);
      if (!owner || owner.batch.txnId !== envelope.txnId) {
        throw new UnattemptedBatch();
      }
      await validateFrozenEnvelope(tx, envelope);
      if (existing) return existing;
      if (
        await tx.execute(
          'UPDATE commons_selections SET prepared_digest=? WHERE destination=? AND txn_id=? AND digest=? AND prepared_digest IS NULL',
          [digest, envelope.destination, envelope.txnId, owner.digest],
        ) !== 1
      ) throw new Error('Commons preparation ownership diverged');
      await tx.execute(
        'INSERT INTO commons_jobs(destination,txn_id,generation,job,digest,state,result,diagnostic) VALUES(?,?,?,?,?,?,?,?)',
        [
          envelope.destination,
          envelope.txnId,
          binding.generation,
          canonicalJson(job),
          digest,
          'prepared',
          null,
          null,
        ],
      );
      return {
        destination: envelope.destination,
        txnId: envelope.txnId,
        generation: binding.generation,
        job,
        bytes: canonicalJson(job),
        digest,
        state: 'prepared',
        result: null,
        refusedAttempt: null,
        resumeAttempt: null,
      };
    });
  }
  const dispatch: Dispatch = async function dispatchCommons(selected, parent) {
    const envelope = structuredClone(selected);
    const signal = AbortSignal.any([
      shutdown.signal,
      ...(parent ? [parent] : []),
    ]);
    let job: Job;
    try {
      job = await prepare(envelope, signal);
      await advance(job, signal);
    } catch (error) {
      if (error instanceof CommonsDeliveryDivergence) {
        await recordCommonsDivergence(db, error);
      }
      throw error;
    }
    for (;;) {
      signal.throwIfAborted();
      const version = revision;
      const current = await db.tx(async function readDispatchResult(tx) {
        await checkHomeBinding(tx, binding);
        await validateFrozenEnvelope(tx, envelope);
        return await readJob(tx, job.destination, job.txnId);
      });
      if (
        !current || current.digest !== job.digest ||
        current.generation !== binding.generation
      ) throw new Error('Commons job diverged');
      if (current.state === 'answered') {
        return structuredClone(current.result!.body);
      }
      await wait(version, signal);
    }
  };
  const settlement: Settlement = async function settleCommons(
    tx,
    envelope,
    response,
  ) {
    await checkHomeBinding(tx, binding);
    await validateFrozenEnvelope(tx, envelope);
    const job = await readJob(tx, envelope.destination, envelope.txnId);
    if (
      !job || job.state !== 'answered' || job.job.body !== envelope.body ||
      job.generation !== binding.generation ||
      job.result === null ||
      canonicalJson(job.result.body) !== canonicalJson(response)
    ) {
      throw new CommonsDeliveryDivergence(
        envelope.destination,
        'settlement verdict',
      );
    }
    if (
      await tx.execute(
        "UPDATE commons_jobs SET state='settled-awaiting-ack' WHERE destination=? AND txn_id=? AND digest=? AND generation=? AND state='answered' AND refused_attempt IS ? AND resume_attempt IS ?",
        [
          job.destination,
          job.txnId,
          job.digest,
          binding.generation,
          job.refusedAttempt,
          job.resumeAttempt,
        ],
      ) !== 1
    ) {
      throw new CommonsDeliveryDivergence(
        envelope.destination,
        'settlement transition',
      );
    }
  };
  async function reconcile(): Promise<void> {
    shutdown.signal.throwIfAborted();
    await checkHomeBinding(db, binding);
    const destinations = await db.query(
      'SELECT destination FROM commons_destinations',
    );
    await Promise.all(
      destinations.map(async function reconcileDestination(row) {
        const destination = String(row.destination);
        // ACKs outlive queue ownership, including a later damaged selection.
        const acknowledgments = await db.query(
          "SELECT txn_id FROM commons_jobs WHERE destination=? AND state='settled-awaiting-ack'",
          [destination],
        );
        for (const acknowledgment of acknowledgments) {
          try {
            const job = await readJob(
              db,
              destination,
              String(acknowledgment.txn_id),
            );
            if (job) await advance(job, shutdown.signal);
          } catch (error) {
            if (!(error instanceof CommonsDeliveryDivergence)) throw error;
            await recordCommonsDivergence(db, error);
          }
        }
        try {
          const job = await db.tx(async function discoverOwnedSelection(tx) {
            await checkHomeBinding(tx, binding);
            const owner = await commonsDeliveryOwner(tx, destination);
            if (!owner) return null;
            return await readJob(tx, destination, owner.batch.txnId);
          });
          if (job) await advance(job, shutdown.signal);
        } catch (error) {
          if (!(error instanceof CommonsDeliveryDivergence)) throw error;
          await recordCommonsDivergence(db, error);
        }
      }),
    );
    notify();
  }
  async function stop(): Promise<void> {
    shutdown.abort(new DOMException('Commons stopped', 'AbortError'));
    notify();
    await ready.catch(() => {});
    await Promise.allSettled([...active.values()]);
  }
  const ready = reconcile();
  // Startup failure remains observable to composition, without an unhandled
  // rejection before its owner has installed lifecycle cleanup.
  void ready.catch(() => {});
  return { dispatch, settlement, reconcile, stop, ready };
}
