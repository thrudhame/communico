import {
  authenticateTransaction,
  replayResult,
  stageAdmission,
} from '#engine/commons/admission.ts';
import { badRequest, unavailable } from '#engine/commons/errors.ts';
import {
  jobRequest,
  type SignedJob,
  signedJobDigest,
  validateSignedJob,
} from '#engine/commons/job.ts';
import { matrixResult } from '#engine/commons/result.ts';
import { sha256 } from '#engine/commons/job.ts';
import { canonicalJson } from '#engine/canonical-json.ts';
import {
  boundedBytes,
  budgetJson,
  configuration,
  failure,
  integer,
  jsonResponse,
  parseJson,
  record,
  text,
  validatePublication,
} from './protocol.ts';
import type { Bindings, Config, ObjectState } from './runtime.ts';
import {
  budgetCustody,
  CommonsStore,
  handoffReceipt,
  jobAnswer,
  type JobRow,
} from './store.ts';

export type Transport = (
  job: SignedJob,
  approvedHost: string,
  signal: AbortSignal,
) => Promise<Response>;
export async function sendToPeer(
  job: SignedJob,
  approvedHost: string,
  signal: AbortSignal,
): Promise<Response> {
  return await fetch('https://' + approvedHost + job.uri, {
    method: job.method,
    headers: {
      authorization: job.authorization,
      'content-type': 'application/json',
    },
    body: job.body,
    redirect: 'manual',
    signal,
  });
}

/** A non-success status is already definitive. Neither draining nor cancelling
 * its irrelevant body may hold the delivery decision hostage. */
function discardBody(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {});
  } catch {
    // Best-effort cleanup must not turn a permanent refusal into a retry.
  }
}

/** The scheduling gate covers SQL decisions AND awaited alarm changes, never
 * remote I/O. Durable attempt generations fence an older handler after recovery. */
export class Delivery {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(
    readonly store: CommonsStore,
    readonly transport: Transport,
    readonly now: () => number = Date.now,
    readonly leaseMs = 30_000,
  ) {}
  serialized<T>(run: () => Promise<T>): Promise<T> {
    const work = this.tail.then(run, run);
    this.tail = work.then(() => undefined, () => undefined);
    return work;
  }
  async arm(): Promise<void> {
    const due = this.store.earliest();
    const armed = await this.store.storage.getAlarm();
    if (due === null) {
      if (armed !== null) await this.store.storage.deleteAlarm();
    } else if (armed === null || armed > due) {
      // Never postpone a wake already covering earlier unresolved work.
      await this.store.storage.setAlarm(Math.max(this.now() + 1, due));
    }
  }
  reconcile(): Promise<void> {
    return this.serialized(() => this.arm());
  }
  submit(
    job: SignedJob,
    digest: string,
    verifiedCut?: { revision: number; until: number },
  ): Promise<void> {
    return this.serialized(async () => {
      this.store.tx(() => {
        if (!this.store.job(job.destination, job.txnId) && verifiedCut) {
          if (
            this.store.publication().revision !== verifiedCut.revision ||
            verifiedCut.until < this.now()
          ) unavailable('Home key publication changed during handoff');
        }
        budgetCustody(job, digest, this.store.config);
        this.store.submit(job, digest, this.now());
      });
      // A duplicate receipt also repairs an earlier uncertain alarm update.
      await this.arm();
    });
  }
  resume(
    destination: string,
    txn: string,
    digest: string,
    attempt: number,
  ): Promise<unknown> {
    return this.serialized(async () => {
      const row = this.store.resumable(destination, txn, digest, attempt);
      if (row) {
        const raw = this.store.readPayload('out:' + row.seq);
        const job = validateSignedJob(raw, this.store.config.server);
        if (
          job.destination !== destination || job.txnId !== txn ||
          canonicalJson(job) !== canonicalJson(raw) ||
          await signedJobDigest(job) !== digest
        ) badRequest('retained signed job differs');
        this.store.tx(() => this.store.resume(row, attempt, job, this.now()));
      }
      // A successful or duplicate release must repair uncertain alarm writes.
      await this.arm();
      const current = this.store.exactJob(destination, txn, digest);
      return jobAnswer(
        destination,
        txn,
        digest,
        current.state,
        current.result === null ? null : JSON.parse(current.result),
        current.generation,
      );
    });
  }
  async wake(): Promise<void> {
    const attempts = await this.serialized(async () => {
      const leases = this.store.tx(() =>
        this.store.dueHeads(this.now())
          .map((head) => this.store.lease(head, this.now(), this.leaseMs))
          .filter((head): head is JobRow => head !== null)
      );
      await this.arm();
      return leases;
    });
    if (!attempts.length) return;
    // Read the current publication only once, after durable wake coverage.
    const hosts = this.routesForPage(attempts);
    const settled = await Promise.allSettled(
      attempts.map((attempt, index) => this.attempt(attempt, hosts[index])),
    );
    await this.reconcile();
    const failures = settled.filter((result) => result.status === 'rejected');
    if (failures.length) {
      throw new AggregateError(
        failures.map((result) => result.reason),
        'delivery page infrastructure failure',
      );
    }
  }
  private routesForPage(attempts: JobRow[]): (string | undefined)[] {
    const routes = this.store.publication().routes;
    return attempts.map((attempt) =>
      routes.find((route) => route.server === attempt.destination)?.host
    );
  }
  private async attempt(
    attempt: JobRow,
    host: string | undefined,
  ): Promise<void> {
    // Local storage failures must escape alarm() for infrastructure retries.
    const job = this.store.readPayload<SignedJob>('out:' + attempt.seq);
    let outcome: Parameters<CommonsStore['finish']>[1] = {
      kind: 'pending',
      status: null,
    };
    if (host) {
      try {
        const response = await this.transport(
          job,
          host,
          AbortSignal.timeout(Math.min(20_000, this.leaseMs - 1)),
        );
        if (response.status === 200) {
          const bytes = await boundedBytes(
            response,
            this.store.config.limits.response,
          );
          const result = matrixResult(200, parseJson(bytes));
          // JSON numbers and retained extension fields can grow after parsing.
          budgetJson(result.body, this.store.config.limits.response);
          budgetJson(
            jobAnswer(
              job.destination,
              job.txnId,
              attempt.digest,
              'answered',
              result,
            ),
            this.store.config.limits.private,
          );
          outcome = {
            kind: 'answered',
            result,
          };
        } else {
          discardBody(response);
          outcome = {
            kind: response.status === 408 || response.status === 429 ||
                response.status >= 500 || response.status < 400
              ? 'pending'
              : 'refused',
            status: response.status,
          };
        }
      } catch {
        // Timeout, lost answer or malformed/oversized success is ambiguous.
        // Retry only this identical already-signed request.
      }
    }
    await this.serialized(async () => {
      this.store.tx(() => this.store.finish(attempt, outcome, this.now()));
      await this.arm();
    });
  }
}

export class CommonsObject {
  readonly config: Config;
  readonly store: CommonsStore;
  readonly delivery: Delivery;
  private readonly ready: Promise<void>;
  constructor(
    state: ObjectState,
    env: Bindings,
    transport: Transport = sendToPeer,
    readonly now: () => number = Date.now,
  ) {
    this.config = configuration(env);
    this.store = new CommonsStore(state.storage, this.config);
    this.delivery = new Delivery(this.store, transport, now);
    this.ready = state.blockConcurrencyWhile(() => this.delivery.reconcile());
  }
  async alarm(): Promise<void> {
    await this.ready;
    await this.delivery.wake();
  }
  async fetch(request: Request): Promise<Response> {
    try {
      await this.ready;
      if (
        request.headers.get('x-commons-generation') !== this.config.generation
      ) {
        badRequest('stale pairing generation');
      }
      const operation = request.headers.get('x-commons-operation');
      if (operation === 'admit') return await this.admit(request);
      if (operation === 'key') {
        const publication = this.store.publication();
        if (
          !publication.home.doc || publication.home.until < this.now() ||
          publication.home.doc.valid_until_ts < this.now()
        ) {
          unavailable('Home key document expired');
        }
        return jsonResponse(publication.home.doc, this.config.limits.response);
      }
      // Reconnect operations repair uncertain scheduling outcomes.
      await this.delivery.reconcile();
      const raw = record(parseJson(
        await boundedBytes(request, this.config.limits.private),
      ));
      if (raw.generation !== this.config.generation) {
        badRequest('stale pairing generation');
      }
      let result: unknown;
      switch (operation) {
        case 'publish': {
          const publication = await validatePublication(
            raw.publication,
            this.config,
            this.now(),
          );
          this.store.tx(() => this.store.publish(publication));
          result = { revision: publication.revision };
          break;
        }
        case 'submit': {
          const job = validateSignedJob(raw.job, this.config.server);
          const digest = await signedJobDigest(job);
          if (raw.digest !== digest) badRequest('job digest mismatch');
          const held = this.store.job(job.destination, job.txnId);
          let verifiedCut: { revision: number; until: number } | undefined;
          if (!held) {
            const publication = this.store.publication();
            if (!publication.routes.some((r) => r.server === job.destination)) {
              unavailable('peer route unavailable');
            }
            // Home's published key verifies the exact frozen Matrix request.
            await authenticateTransaction(
              {
                destination: job.destination,
                revision: publication.revision,
                now: this.now(),
                maxBytes: this.config.limits.transaction,
                peers: [publication.home],
                rooms: [],
              },
              job.txnId,
              jobRequest(job),
            );
            if (this.store.publication().revision !== publication.revision) {
              unavailable('publication changed during handoff');
            }
            verifiedCut = {
              revision: publication.revision,
              until: publication.home.until,
            };
          }
          await this.delivery.submit(job, digest, verifiedCut);
          result = handoffReceipt(job, digest);
          break;
        }
        case 'resume': {
          result = await this.delivery.resume(
            text(raw.destination),
            text(raw.txnId),
            text(raw.digest),
            integer(raw.attempt),
          );
          break;
        }
        case 'result':
        case 'settle': {
          const destination = text(raw.destination);
          const txn = text(raw.txnId);
          const digest = text(raw.digest);
          if (operation === 'settle') {
            this.store.tx(() => this.store.settle(destination, txn, digest));
          }
          const row = this.store.exactJob(destination, txn, digest);
          result = jobAnswer(
            destination,
            txn,
            digest,
            row.state,
            row.result === null ? null : JSON.parse(row.result),
            row.generation,
          );
          break;
        }
        case 'pull':
          result = this.store.tx(() => this.store.pull());
          break;
        case 'ack':
          this.store.tx(() => this.store.acknowledge(integer(raw.through)));
          result = { completed: this.store.counter('completed') };
          break;
        case 'status': {
          const publication = this.store.meta('publication') === null
            ? null
            : this.store.publication();
          const publicationIdentity = publication === null ? null : {
            revision: publication.revision,
            digest: await sha256(canonicalJson(publication)),
          };
          const alarm = await this.store.storage.getAlarm();
          result = this.store.boundedStatus({
            ...record(this.store.status()),
            budgets: this.config.limits,
            publication: publicationIdentity,
            alarm,
          });
          break;
        }
        default:
          badRequest('unknown private operation');
      }
      return jsonResponse(result, this.config.limits.private);
    } catch (error) {
      return failure(error);
    }
  }
  private async admit(request: Request): Promise<Response> {
    const publication = this.store.publication();
    const authenticated = await authenticateTransaction(
      {
        destination: this.config.server,
        revision: publication.revision,
        now: this.now(),
        maxBytes: this.config.limits.transaction,
        peers: publication.peers,
        rooms: publication.rooms,
      },
      decodeURIComponent(text(request.headers.get('x-commons-txn'))),
      {
        method: 'PUT',
        uri: text(request.headers.get('x-commons-target')),
        authorization: request.headers.get('authorization'),
        body: await boundedBytes(request, this.config.limits.transaction),
      },
    );
    const replay = replayResult(
      authenticated,
      this.store.admission(authenticated.identity),
    );
    if (replay) return jsonResponse(replay.body, this.config.limits.response);
    const obligation = await stageAdmission(authenticated);
    const result = this.store.tx(() =>
      this.store.saveAdmission(
        obligation,
        publication,
        this.now(),
        authenticated.freshUntil,
      )
    );
    return jsonResponse(result.body, this.config.limits.response);
  }
}
