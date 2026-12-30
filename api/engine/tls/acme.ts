import type { Grant, Pairings } from '#engine/facade/pairing.ts';
import type { Conn, Database } from '#engine/store/db.ts';
import { type IssuanceCut, ManagedTls, tlsBinding } from './custody.ts';
import { TlsFiles } from './files.ts';
import { type Chain, sameTls, tlsError, type TlsProfile } from './wire.ts';
import {
  accountSigner,
  AcmeProblem,
  AcmeWire,
  isToken,
  json,
  problemType,
  record,
  retryHeader,
} from './acme-wire.ts';
import {
  ariFailurePoll,
  failureDelay,
  isMissingOrderResponse,
  retryAt,
  rfc3339,
} from './acme-policy.ts';
import { csrFor, lifetime, pemChain, renewalId } from './certificates.ts';
export { managedTlsPolicy } from './certificates.ts';

const endpoints = {
  production: 'https://acme-v02.api.letsencrypt.org/directory',
  staging: 'https://acme-staging-v02.api.letsencrypt.org/directory',
};
const route = '/.well-known/acme-challenge/';
const owners = new WeakSet<Database>();
const terminalAuth = new Set(['invalid', 'deactivated', 'expired', 'revoked']);
const terminalProblem = new Set([
  'caa',
  'incorrectResponse',
  'unauthorized',
  'rejectedIdentifier',
  'badCSR',
]);
const reachabilityProblem = new Set(['dns', 'connection']);
const pollDefault = 1000;

type Testing = {
  directory: string;
  apiRoots: string[];
  bind?: Deno.NetAddr;
  now?(): number;
  random?(): number;
};
export type HomeAcmeTesting = Omit<Testing, 'bind'>;
type Authority = { custody: ManagedTls; pairings: Pairings };
type Options = {
  db: Database;
  storeDir: string;
  profile: TlsProfile;
  authority(): Promise<(Authority & { grant: Grant }) | undefined>;
  /** Internal fixture composition only. Not read from operator configuration. */
  testing?: Testing;
};
type Account = {
  signer: Awaited<ReturnType<typeof accountSigner>>;
  kid: string;
  orders?: string;
};
type Proof = {
  token: string;
  challenge: string;
  auth: string;
  expires?: number;
};
type Attempt = IssuanceCut & {
  csr: string;
  replaces?: string;
  before: string[] | null;
  order?: string;
  proof?: Proof;
  poll?: number;
  chain?: Chain;
  deferred?: boolean;
  uncertainRetryAt?: number;
};
type Binding = {
  attempt?: Attempt;
  // A candidate may wait here while the serving key renews. A known order
  // keeps its URL; an uncertain one keeps its CSR, generation and retry time.
  parked?: Attempt;
  candidateProblem?: { generation: number; code: string };
  issued?: { issue: number; account: string; id?: string; at?: number };
  ari?: {
    issue: number;
    poll: number;
    due?: number;
    start?: number;
    end?: number;
  };
  problem?: string;
  uncertainOrderRetries?: number;
};
type Session = Authority & {
  grant: Grant;
  signal: AbortSignal;
  binding: Binding;
  save(): Promise<void>;
  ca: Ca;
  servingRenewal?: { generation: number; due: number };
};
type Ca = {
  account: Account;
  order: string;
  ari?: string;
  post(
    url: string,
    payload?: object,
    beforeSend?: () => void,
  ): ReturnType<AcmeWire['post']>;
};
class ServingRenewalDue extends Error {}
class MissingOrder extends AcmeProblem {
  constructor(response: AcmeProblem) {
    super(response.code, response.status, response.retry);
  }
}
type Status = {
  state: 'idle' | 'waiting' | 'published' | 'paused' | 'retry';
  retryAt?: number;
  problem?: string;
};

const operatorProblems = [
  'accountNotValid',
  'ambiguousOrder',
  'badCSR',
  'bindingOrStorage',
  'caa',
  'connection',
  'dns',
  'incorrectResponse',
  'invalidChain',
  'invalidResponse',
  'rateLimited',
  'rejectedIdentifier',
  'server',
  'transport',
  'unauthorized',
  'userActionRequired',
] as const;
function operatorProblem(value: unknown) {
  if (!value) return null;
  return operatorProblems.find((code) => code === value) ?? 'server';
}

export type AcmeStatus = {
  state: 'idle' | 'scheduled' | 'retry' | 'paused';
  nextRenewal: number | null;
  nextAttempt: number | null;
  caRetryAt: number | null;
  lastSuccess: number | null;
  lastError: ReturnType<typeof operatorProblem>;
  uncertainOrderRetries: number;
};

/** Facade-only issuance owner. A step keeps no transaction open across CA I/O.
 * Persisted cuts name the exact serving key and the exact CSR, even when the
 * caller reopens the role or offers a different generation in the meantime. */
export class FacadeAcme {
  readonly #wire: AcmeWire;
  readonly #files: TlsFiles;
  readonly #lifetime = new AbortController();
  readonly #http?: Deno.HttpServer<Deno.NetAddr>;
  #active?: Promise<Status>;
  #running?: Promise<void>;
  #closing?: Promise<void>;
  readonly #proofJobs = new Set<Promise<void>>();
  #proof?: {
    path: string;
    authorization: string;
    expires?: number;
    parent: string;
    stop: AbortController;
    signal: AbortSignal;
  };
  readonly #name: string;
  readonly #environment: 'production' | 'staging';
  readonly #now: () => number;

  /** Durable scheduler projection; does not create an account, issue a
   * request, or expose work JSON, CA URLs, account IDs or proofs. */
  async operatorStatus(
    grant: Grant,
    pairings: Pairings,
    leaf: { issue: number; expires: number; fallbackRenewal: number } | null,
  ): Promise<AcmeStatus> {
    return await pairings.withTlsGrant(grant, async (conn) => {
      const [held] = await conn.query(
        'SELECT grant_hash,work_json FROM facade_acme_bindings WHERE pairing=? AND environment=?',
        [grant.body.transcript.body.context.id, this.#environment],
      );
      const [account] = await conn.query(
        'SELECT retry_ms,paused,problem FROM facade_acme_accounts WHERE environment=?',
        [this.#environment],
      );
      if (held && held.grant_hash !== tlsBinding(grant).grant) {
        throw tlsError('storage');
      }
      const binding: Binding = held ? JSON.parse(String(held.work_json)) : {};
      const ari = binding.ari;
      const issued = binding.issued;
      const nextRenewal = (ari && ari.issue === leaf?.issue &&
          ari.due !== undefined && ari.due < (leaf?.expires ?? Infinity)
        ? ari.due
        : null) ??
        leaf?.fallbackRenewal ?? null;
      const caRetryAt = Number(account?.retry_ms) > this.#now()
        ? Number(account.retry_ms)
        : null;
      const paused = Boolean(account?.paused || binding.problem);
      const nextCheck = ari && ari.issue === leaf?.issue && nextRenewal !== null
        ? Math.min(ari.poll, nextRenewal)
        : nextRenewal;
      const attemptAt = binding.attempt?.order
        ? binding.attempt.poll
        : binding.attempt?.uncertainRetryAt;
      const next =
        binding.attempt && leaf?.issue === binding.attempt.predecessor &&
          binding.parked
          ? attemptAt ?? nextCheck
          : Math.min(attemptAt ?? Infinity, nextCheck ?? Infinity);
      return {
        state: paused
          ? 'paused'
          : account?.problem
          ? 'retry'
          : (next !== null && Number.isFinite(next)) || binding.attempt
          ? 'scheduled'
          : 'idle',
        nextRenewal,
        nextAttempt: paused ? null : caRetryAt ??
          (Number.isFinite(next) ? next : null),
        caRetryAt,
        lastSuccess: issued && issued.issue === leaf?.issue
          ? issued.at ?? null
          : null,
        lastError: operatorProblem(
          binding.problem ?? account?.problem ?? binding.candidateProblem?.code,
        ),
        uncertainOrderRetries: binding.uncertainOrderRetries ?? 0,
      };
    });
  }

  protected constructor(
    private readonly options: Options,
    private readonly home = false,
  ) {
    const { name, environment } = options.profile;
    const test = options.testing;
    if (test) {
      const url = new URL(test.directory);
      if (
        !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
        !test.apiRoots.length
      ) {
        throw new AcmeProblem('invalidFixture');
      }
    }
    this.#name = name;
    this.#environment = environment;
    this.#now = test?.now ?? Date.now;
    this.#files = new TlsFiles(options.storeDir);
    this.#wire = new AcmeWire(
      test?.directory ?? endpoints[environment],
      test?.apiRoots,
    );
    if (home) return;
    try {
      const { hostname, port } = test?.bind ?? { hostname: '::', port: 80 };
      this.#http = Deno.serve({
        hostname,
        port,
        onListen() {},
        signal: this.#lifetime.signal,
      }, async (request) => {
        const proof = this.#proof;
        // Match the origin-form suffix verbatim. URL.pathname normalizes dot
        // segments, and does not distinguish a bare '?' from no query.
        const origin = request.url.indexOf('/', 'http://'.length);
        const host = request.headers.get('host');
        const authorityHost = host === name || host === `${name}:80`;
        if (
          proof && !proof.signal.aborted &&
          (proof.expires === undefined || this.#now() < proof.expires) &&
          // The public HTTP-01 authority is the configured name on port 80,
          // whether the validator sends the default port explicitly or not.
          request.method === 'GET' && authorityHost &&
          origin !== -1 && request.url.slice(origin) === proof.path
        ) {
          return new Response(proof.authorization, {
            headers: {
              'content-type': 'application/octet-stream',
              'cache-control': 'no-store',
            },
          });
        }
        const path = origin === -1 ? '' : request.url.slice(origin);
        if (
          request.method === 'GET' && authorityHost && path.startsWith(route)
        ) {
          const token = path.slice(route.length);
          if (isToken(token)) {
            try {
              const authority = await this.options.authority();
              const thumbprint = authority &&
                await authority.custody.acmeThumbprint(authority.grant);
              if (thumbprint) {
                return new Response(`${token}.${thumbprint}`, {
                  headers: {
                    'content-type': 'application/octet-stream',
                    'cache-control': 'no-store',
                  },
                });
              }
            } catch {
              // A retired or unusable grant has no stateless authorization.
            }
          }
        }
        return new Response(null, {
          status: 404,
          headers: { 'cache-control': 'no-store' },
        });
      });
    } catch (e) {
      this.#wire.close();
      throw e;
    }
  }

  static open(options: Options): Promise<FacadeAcme> {
    if (owners.has(options.db)) return Promise.reject(tlsError('conflict'));
    const owner = new FacadeAcme(options);
    owners.add(options.db);
    return Promise.resolve(owner);
  }

  get challengePort() {
    if (!this.#http) throw tlsError('capability');
    return this.#http.addr.port;
  }

  async homeThumbprint(): Promise<string> {
    if (!this.home) throw tlsError('authority');
    const [registered] = await this.options.db.query(
      'SELECT key_digest FROM facade_acme_accounts WHERE environment=?',
      [this.#environment],
    );
    const material = await this.#files.account(
      this.#environment,
      registered ? String(registered.key_digest) : undefined,
    );
    return (await accountSigner(material.bytes)).thumbprint;
  }

  async resume(): Promise<{ resumed: boolean }> {
    const { signal } = this.#lifetime;
    signal.throwIfAborted();
    await this.#active;
    const authority = await this.options.authority();
    if (!authority) throw tlsError('authority');
    const affected = await authority.pairings.withTlsGrant(
      authority.grant,
      (conn) =>
        conn.execute(
          `UPDATE facade_acme_accounts SET paused=0,retry_ms=0,failures=0,problem=NULL
        WHERE environment=? AND directory=? AND paused=1`,
          [this.#environment, this.#wire.endpoint],
        ),
      signal,
    );
    return { resumed: affected === 1 };
  }

  step(grant: Grant, authority: Authority): Promise<Status> {
    this.#lifetime.signal.throwIfAborted();
    if (this.#active) return this.#active;
    if (this.home) authority.custody.assertHome();
    else authority.custody.assertFacade();
    if (!sameTls(authority.custody.profile, this.options.profile)) {
      throw tlsError('authority');
    }
    const current = authority.pairings.tlsTransfer(
      grant,
      (signal) => this.#step(grant, authority, signal),
      this.#lifetime.signal,
    );
    const active = current.finally(() => {
      this.#active = undefined;
    });
    this.#active = active;
    return active;
  }

  /** Runtime composition supplies the current grant; no home dial is needed.
   * A bounded recheck also sees newly imported or rotated keys. */
  start(report: (status: Status) => void) {
    if (this.#running) throw tlsError('conflict');
    const { signal } = this.#lifetime;
    this.#running = (async () => {
      while (!signal.aborted) {
        let status: Status;
        try {
          const authority = await this.options.authority();
          status = authority
            ? await this.step(authority.grant, authority)
            : { state: 'idle' };
          if (!authority) this.#hide();
        } catch {
          if (signal.aborted) return;
          this.#hide();
          status = { state: 'retry', problem: 'bindingOrStorage' };
        }
        if (!signal.aborted) report(status);
        const wait = Math.max(
          pollDefault,
          Math.min(30000, (status.retryAt ?? Infinity) - this.#now()),
        );
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, wait);
          signal.addEventListener('abort', done, { once: true });
        });
      }
    })();
  }

  close(): Promise<void> {
    return this.#closing ??= (async () => {
      this.#lifetime.abort();
      this.#hide();
      await Promise.allSettled([this.#active, this.#running]);
      await Promise.all(this.#proofJobs);
      try {
        await this.#http?.finished;
      } finally {
        this.#wire.close();
        owners.delete(this.options.db);
      }
    })();
  }

  #hide() {
    this.#proof?.stop.abort();
    this.#proof = undefined;
  }

  async #show(
    pairings: Pairings,
    grant: Grant,
    proof: Proof,
    thumbprint: string,
  ) {
    if (!isToken(proof.token)) throw new AcmeProblem('invalidResponse');
    if (this.home) return;
    const parent = tlsBinding(grant).grant;
    const path = route + proof.token;
    if (
      this.#proof?.parent === parent && this.#proof.path === path &&
      this.#proof.expires === proof.expires && !this.#proof.signal.aborted
    ) return;
    this.#hide();
    const stop = new AbortController();
    const ready = Promise.withResolvers<void>();
    const hold = (signal: AbortSignal) => {
      this.#proof = {
        path,
        authorization: `${proof.token}.${thumbprint}`,
        expires: proof.expires,
        parent,
        stop,
        signal,
      };
      ready.resolve();
      return new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true })
      );
    };
    const job = pairings.tlsTransfer(
      grant,
      hold,
      AbortSignal.any([this.#lifetime.signal, stop.signal]),
    ).catch(ready.reject).finally(() => this.#proofJobs.delete(job));
    this.#proofJobs.add(job);
    await ready.promise;
  }

  async #step(
    grant: Grant,
    authority: Authority,
    signal: AbortSignal,
  ): Promise<Status> {
    const { custody, pairings } = authority;
    const admitted = <T>(fn: (conn: Conn) => Promise<T>) =>
      pairings.withTlsGrant(grant, fn, signal);
    if (!this.home && await custody.acmeThumbprint(grant, signal)) {
      this.#hide();
      return { state: 'idle' };
    }
    const cut = await custody.issuance(grant);
    if (!cut) {
      this.#hide();
      return { state: 'idle' };
    }
    const installed = await custody.installed(grant, signal);
    const pairing = grant.body.transcript.body.context.id;
    const env = this.#environment;
    const hash = tlsBinding(grant).grant;
    const [held, registered] = await admitted(async (conn) => {
      const [held] = await conn.query(
        'SELECT grant_hash,work_json FROM facade_acme_bindings WHERE pairing=? AND environment=?',
        [pairing, env],
      );
      const [registered] = await conn.query(
        'SELECT * FROM facade_acme_accounts WHERE environment=?',
        [env],
      );
      return [held, registered];
    });
    if (held && held.grant_hash !== hash) throw tlsError('storage');
    if (registered && registered.directory !== this.#wire.endpoint) {
      throw tlsError('storage');
    }
    const binding: Binding = held ? JSON.parse(String(held.work_json)) : {};
    const writeBinding = (conn: Conn) =>
      conn.execute(
        `INSERT INTO facade_acme_bindings(pairing,environment,grant_hash,work_json) VALUES(?,?,?,?)
        ON CONFLICT(pairing,environment) DO UPDATE SET work_json=excluded.work_json`,
        [pairing, env, hash, JSON.stringify(binding)],
      );
    const save = async () => {
      await admitted(writeBinding);
    };
    const paused = Boolean(registered?.paused);
    const delayed = Number(registered?.retry_ms ?? 0);
    const now = this.#now();
    const proof = binding.attempt?.proof;
    const material = await this.#files.account(
      env,
      registered ? String(registered.key_digest) : undefined,
    );
    const signer = await accountSigner(material.bytes);
    if (
      proof && !paused && (proof.expires === undefined || proof.expires > now)
    ) {
      await this.#show(pairings, grant, proof, signer.thumbprint);
    } else this.#hide();
    if (paused) return { state: 'paused', problem: 'userActionRequired' };
    if (delayed > now) {
      return {
        state: 'waiting',
        retryAt: delayed,
        problem: String(registered.problem),
      };
    }
    if (binding.problem) return { state: 'paused', problem: binding.problem };

    if (!registered) {
      await admitted((conn) =>
        conn.execute(
          'INSERT INTO facade_acme_accounts(environment,directory,key_digest) VALUES(?,?,?)',
          [env, this.#wire.endpoint, material.digest],
        )
      );
    }
    const replacing = installed &&
      installed.receipt.generation !== cut.key.generation;
    let working = binding.attempt?.key.generation;
    let activeRecheck: number | undefined;
    try {
      const dir = await this.#wire.directory(signal);
      const account = registered?.account_url
        ? {
          signer,
          kid: this.#wire.resource(registered.account_url),
          orders: registered.orders_url
            ? this.#wire.resource(registered.orders_url)
            : undefined,
        }
        : await this.#register(
          dir.account,
          dir.terms,
          signer,
          signal,
          admitted,
        );
      const ca: Ca = {
        account,
        order: dir.order,
        ari: dir.ari,
        post: (url, data, beforeSend) =>
          this.#wire.post(url, signer, account.kid, data, signal, beforeSend),
      };
      const session: Session = {
        ...authority,
        grant,
        signal,
        binding,
        save,
        ca,
      };
      const renewal = (certificate: NonNullable<typeof installed>) =>
        this.#renewal(session, certificate);
      let timing: ReturnType<typeof renewal> | undefined;
      const schedule = (certificate: NonNullable<typeof installed>) =>
        timing ??= renewal(certificate);
      if (binding.attempt) {
        const current = binding.attempt;
        const owned = installed &&
          installed.receipt.issue !== current.predecessor;
        // If publication already committed, only the exact staged chain may
        // reconcile it. Otherwise abandon superseded, no-longer-eligible work.
        if (
          owned && current.chain &&
          sameTls(current.chain, {
            leaf: installed.leaf,
            intermediates: installed.intermediates,
          }) &&
          current.key.generation === installed.receipt.generation
        ) {
          return await this.#recordPublication(
            session,
            installed.receipt.issue,
            installed.leaf,
          );
        }
        if (
          owned || (cut.key.generation !== current.key.generation &&
            installed?.receipt.generation !== current.key.generation)
        ) {
          this.#hide();
          delete binding.attempt;
          await save();
        }
      }
      let selected = cut;
      if (
        replacing &&
        binding.attempt?.key.generation !== installed.receipt.generation &&
        !binding.attempt?.chain
      ) {
        const { due, poll } = await schedule(installed);
        session.servingRenewal = {
          generation: installed.receipt.generation,
          due,
        };
        if (due <= this.#now()) {
          const serving = await custody.issuance(
            grant,
            installed.receipt.generation,
          );
          if (!serving || serving.predecessor !== installed.receipt.issue) {
            throw tlsError('conflict');
          }
          if (binding.attempt) {
            if (binding.parked) throw tlsError('storage');
            // A later name-scoped diff could mistake the serving-key renewal
            // for the candidate. Retain the candidate, not that baseline.
            if (!binding.attempt.order) binding.attempt.before = null;
            binding.parked = binding.attempt;
            delete binding.attempt;
            await save();
            this.#hide();
          }
          selected = serving;
        } else {
          activeRecheck = Math.min(due, poll);
        }
      }
      if (
        !binding.attempt && binding.parked &&
        selected.key.generation === cut.key.generation
      ) {
        const parked = binding.parked;
        const predecessor = await custody.resumeCandidate(grant, parked);
        if (predecessor !== undefined) {
          binding.attempt = { ...parked, predecessor };
          if (
            parked.proof && (parked.proof.expires ?? Infinity) > this.#now()
          ) {
            await this.#show(pairings, grant, parked.proof, signer.thumbprint);
          }
        }
        delete binding.parked;
        await save();
      }
      if (binding.attempt && !binding.attempt.order) {
        const attempt = binding.attempt;
        working = attempt.key.generation;
        const recovered = await this.#recover(session, attempt);
        if (recovered !== true) {
          if (installed) {
            const timing = await schedule(installed);
            const retry = attempt.uncertainRetryAt ??
              this.#uncertainRetry(timing, this.#now());
            if (recovered !== false && this.#now() < retry) {
              attempt.uncertainRetryAt = retry;
              await save();
              return {
                state: 'retry',
                retryAt: Math.min(retry, activeRecheck ?? Infinity),
                problem: 'ambiguousOrder',
              };
            }
            const dispatch = await this.#dispatchOrder(
              session,
              attempt,
              timing,
              recovered !== false,
            );
            if ('state' in dispatch) return dispatch;
          } else if (!attempt.deferred) {
            throw new AcmeProblem('ambiguousOrder');
          } else {
            delete binding.attempt;
            await save();
          }
        }
      }
      let active = binding.attempt;
      if (!active) {
        working = selected.key.generation;
        if (
          replacing && selected === cut &&
          binding.candidateProblem?.generation === working
        ) {
          return {
            state: 'waiting',
            retryAt: activeRecheck,
            problem: binding.candidateProblem.code,
          };
        }
        if (installed && !replacing) {
          const timing = await schedule(installed);
          if (timing.due > this.#now()) {
            return {
              state: 'waiting',
              retryAt: Math.min(timing.due, timing.poll),
            };
          }
        }
        const current = binding.issued;
        const replaces =
          ca.ari && selected.key.generation === installed?.receipt.generation &&
            current?.issue === installed?.receipt.issue &&
            current?.account === account.kid
            ? current.id
            : undefined;
        const csr = await csrFor(selected.pkcs8, this.#name, signal);
        const attempt: Attempt = {
          key: selected.key,
          predecessor: selected.predecessor,
          csr,
          replaces,
          before: null,
        };
        const dispatch = await this.#dispatchOrder(
          session,
          attempt,
          installed && await schedule(installed),
        );
        if ('state' in dispatch) return dispatch;
        active = dispatch;
      }
      working = active.key.generation;
      const status = await this.#advance(session, active);
      if (registered?.failures || registered?.problem) {
        await admitted((conn) =>
          conn.execute(
            'UPDATE facade_acme_accounts SET retry_ms=0,failures=0,problem=NULL WHERE environment=?',
            [env],
          )
        );
      }
      return activeRecheck === undefined ? status : {
        ...status,
        retryAt: Math.min(status.retryAt ?? Infinity, activeRecheck),
      };
    } catch (error) {
      signal.throwIfAborted();
      const problem = error instanceof AcmeProblem
        ? error
        : new AcmeProblem('transport');
      const retryableValidation = this.home &&
        (problem.code === 'unauthorized' ||
          problem.code === 'incorrectResponse' ||
          reachabilityProblem.has(problem.code));
      if (
        !retryableValidation &&
        (problem.code === 'invalidChain' || terminalProblem.has(problem.code))
      ) {
        this.#hide();
        if (replacing && working === cut.key.generation) {
          binding.candidateProblem = {
            generation: working,
            code: problem.code,
          };
          delete binding.attempt;
          await save();
          return {
            state: 'waiting',
            retryAt: activeRecheck,
            problem: problem.code,
          };
        }
        binding.problem = problem.code;
        if (binding.attempt) delete binding.attempt.proof;
        await save();
        return { state: 'paused', problem: problem.code };
      }
      if (problem.code === 'userActionRequired') this.#hide();
      const paused = problem.code === 'userActionRequired';
      const previous = Number(registered?.failures ?? 0);
      const now = this.#now();
      const missing = problem instanceof MissingOrder;
      // Commit retirement and the CA's hint in the same admitted write.
      if (missing) this.#forgetAttempt(binding);
      const at = retryAt(problem.retry, now);
      const uncertain = binding.attempt && !binding.attempt.order
        ? binding.attempt
        : undefined;
      const deadline = at ?? uncertain?.uncertainRetryAt ??
        (missing ? now : now + failureDelay(previous));
      const candidateDelay = !paused && at === undefined && replacing &&
        uncertain?.key.generation === cut.key.generation &&
        uncertain.uncertainRetryAt !== undefined;
      if (uncertain) {
        uncertain.deferred = true;
        if (at !== undefined && installed) uncertain.uncertainRetryAt = at;
      }
      await admitted(async (conn) => {
        await writeBinding(conn);
        await conn.execute(
          'UPDATE facade_acme_accounts SET retry_ms=?,failures=?,paused=?,problem=? WHERE environment=?',
          [
            candidateDelay ? 0 : deadline,
            at === undefined && !missing ? Math.min(previous + 1, 3) : 0,
            Number(paused),
            problem.code,
            env,
          ],
        );
      });
      return {
        state: paused ? 'paused' : 'retry',
        retryAt: paused
          ? undefined
          : candidateDelay
          ? Math.min(deadline, activeRecheck ?? Infinity)
          : deadline,
        problem: problem.code,
      };
    }
  }

  async #register(
    url: string,
    terms: string | undefined,
    signer: Account['signer'],
    signal: AbortSignal,
    admitted: <T>(fn: (conn: Conn) => Promise<T>) => Promise<T>,
  ): Promise<Account> {
    await this.#wire.freshNonce(signal);
    const post = (data: object) =>
      this.#wire.post(url, signer, undefined, data, signal);
    let reply;
    try {
      reply = await post({ onlyReturnExisting: true });
    } catch (error) {
      if (
        !(error instanceof AcmeProblem && error.code === 'accountDoesNotExist')
      ) throw error;
      // Selecting managed mode authorizes initial registration. Never answer
      // userActionRequired for an existing account or retry with new assent.
      reply = await post(
        terms === undefined ? {} : { termsOfServiceAgreed: true },
      );
    }
    const body = json(reply);
    if (body.status !== 'valid') throw new AcmeProblem('accountNotValid');
    const kid = this.#wire.resource(reply.headers.get('location'));
    const orders = body.orders === undefined
      ? undefined
      : this.#wire.resource(body.orders);
    await admitted((conn) =>
      conn.execute(
        'UPDATE facade_acme_accounts SET account_url=?,orders_url=? WHERE environment=?',
        [kid, orders ?? null, this.#environment],
      )
    );
    return { signer, kid, orders };
  }

  async #list(ca: Ca): Promise<string[] | null> {
    let next = ca.account.orders;
    if (!next) return null;
    const found = new Set<string>();
    const pages = new Set<string>();
    while (next) {
      if (pages.has(next) || pages.size === 16) return null; // Cannot prove a complete snapshot.
      pages.add(next);
      let reply;
      try {
        reply = await ca.post(next);
      } catch (error) {
        if (
          error instanceof AcmeProblem &&
          [404, 405, 501].includes(error.status) &&
          error.retry === undefined
        ) return null; // Account order list is optional.
        throw error;
      }
      const { orders } = json(reply);
      if (!Array.isArray(orders)) throw new AcmeProblem('invalidResponse');
      for (const item of orders) {
        if (found.size === 1000) return null;
        found.add(this.#wire.resource(item));
      }
      const link = reply.headers.get('link') ?? '';
      const more = /<([^>]+)>\s*;\s*rel\s*=\s*(?:"next"|next)(?:\s*(?:[,;]|$))/i
        .exec(link);
      next = more ? this.#wire.resource(more[1]) : undefined;
    }
    return [...found];
  }

  #matches(order: Record<string, unknown>) {
    return sameTls(order.identifiers, [{ type: 'dns', value: this.#name }]);
  }

  async #recover(session: Session, attempt: Attempt) {
    if (!attempt.before) return;
    const listed = await this.#list(session.ca);
    const candidates = listed?.filter((url) => !attempt.before!.includes(url));
    if (candidates?.length === 0) return false; // Proven not to exist.
    if (candidates?.length !== 1) return;
    const order = json(await session.ca.post(candidates[0]));
    if (
      ['pending', 'ready'].includes(String(order.status)) &&
      this.#matches(order) &&
      (order.replaces === undefined || order.replaces === attempt.replaces)
    ) {
      attempt.order = candidates[0];
      await session.save();
      return true;
    }
  }

  async #dispatchOrder(
    session: Session,
    intent: Attempt,
    timing?: { due: number; end: number },
    uncertain = false,
  ): Promise<Attempt | Status> {
    const { binding, servingRenewal } = session;
    const priority = servingRenewal &&
        servingRenewal.generation !== intent.key.generation
      ? servingRenewal.due
      : undefined;
    const checkPriority = () => {
      if (priority !== undefined && priority <= this.#now()) {
        throw new ServingRenewalDue();
      }
    };
    const previous = binding.attempt;
    const retries = binding.uncertainOrderRetries;
    let prepared = false;
    try {
      checkPriority();
      const before = await this.#list(session.ca);
      checkPriority();
      const attempt = { ...intent, before };
      if (timing) {
        attempt.uncertainRetryAt = this.#uncertainRetry(timing, this.#now());
      }
      binding.attempt = attempt;
      if (uncertain) binding.uncertainOrderRetries = (retries ?? 0) + 1;
      prepared = true;
      await session.save(); // Durable before the possibly ambiguous POST.
      await this.#newOrder(session, attempt, checkPriority);
      return attempt;
    } catch (error) {
      if (!(error instanceof ServingRenewalDue)) throw error;
      if (prepared) {
        // No order was submitted. Restore any genuinely uncertain attempt.
        binding.attempt = previous;
        binding.uncertainOrderRetries = retries;
        await session.save();
      }
      return { state: 'waiting', retryAt: priority };
    }
  }

  async #newOrder(
    session: Session,
    attempt: Attempt,
    beforeSend: () => void,
  ) {
    let retry: string | undefined;
    try {
      const reply = await session.ca.post(session.ca.order, {
        identifiers: [{ type: 'dns', value: this.#name }],
        ...(attempt.replaces && { replaces: attempt.replaces }),
      }, beforeSend);
      retry = retryHeader(reply.headers);
      if (!this.#matches(json(reply))) throw new AcmeProblem('invalidResponse');
      attempt.order = this.#wire.resource(reply.headers.get('location'));
      const when = retryAt(retry, this.#now());
      if (when !== undefined) attempt.poll = when;
      await session.save();
    } catch (error) {
      session.signal.throwIfAborted();
      if (error instanceof ServingRenewalDue) throw error;
      if (
        error instanceof AcmeProblem &&
        (error.status === 503 || error.status === 429 ||
          error.code === 'rateLimited' ||
          error.code === 'userActionRequired' ||
          reachabilityProblem.has(error.code) ||
          terminalProblem.has(error.code))
      ) {
        // A 503 may be a proxy response. Reconcile before the next try.
        if (error.status !== 503) {
          delete session.binding.attempt;
        }
        throw error;
      }
      if (error instanceof AcmeProblem && error.retry !== undefined) {
        throw error;
      }
      if (!await this.#recover(session, attempt)) {
        throw new AcmeProblem('ambiguousOrder', 0, retry);
      }
    }
  }

  async #authorization(ca: Ca, order: Record<string, unknown>) {
    if (
      !Array.isArray(order.authorizations) || order.authorizations.length !== 1
    ) {
      throw new AcmeProblem('invalidResponse');
    }
    const auth = this.#wire.resource(order.authorizations[0]);
    const response = await ca.post(auth);
    const authorization = json(response);
    if (
      authorization.wildcard ||
      !sameTls(authorization.identifier, { type: 'dns', value: this.#name })
    ) {
      throw new AcmeProblem('invalidResponse');
    }
    return { auth, response, authorization };
  }

  #authorizationProblem(authorization: Record<string, unknown>) {
    if (
      terminalAuth.has(String(authorization.status)) &&
      Array.isArray(authorization.challenges)
    ) {
      for (const candidate of authorization.challenges) {
        if (candidate?.type !== 'http-01' || !candidate.error) continue;
        const code = problemType(record(candidate.error).type);
        if (
          code === 'userActionRequired' || code === 'rateLimited' ||
          terminalProblem.has(code) || reachabilityProblem.has(code)
        ) return code;
      }
    }
    return 'incorrectResponse';
  }

  #forgetAttempt(binding: Binding) {
    this.#hide();
    delete binding.attempt;
  }

  async #retireAttempt(session: Session) {
    this.#forgetAttempt(session.binding);
    await session.save();
  }

  async #invalidOrder(
    session: Session,
    order: Record<string, unknown>,
    retry: string | undefined,
  ): Promise<never> {
    // An optional lookup may explain the failure, but cannot make this order
    // usable again. Retire the order and proof before any further CA I/O.
    await this.#retireAttempt(session);
    let code = 'incorrectResponse';
    let status = 0;
    let hint: string | undefined;
    if (order.error) {
      code = problemType(record(order.error).type);
    } else if (
      Array.isArray(order.authorizations) && order.authorizations.length === 1
    ) {
      try {
        const evidence = await this.#authorization(session.ca, order);
        code = this.#authorizationProblem(evidence.authorization);
        hint = retryHeader(evidence.response.headers);
      } catch (error) {
        session.signal.throwIfAborted();
        const problem = error instanceof AcmeProblem
          ? error
          : new AcmeProblem('transport');
        ({ code, status, retry: hint } = problem);
      }
    }
    const now = this.#now();
    if (
      (retryAt(hint, now) ?? -Infinity) > (retryAt(retry, now) ?? -Infinity)
    ) {
      retry = hint;
    }
    throw new AcmeProblem(code, status, retry);
  }

  async #pollOrder(ca: Ca, orderUrl: string) {
    try {
      return await ca.post(orderUrl);
    } catch (error) {
      if (isMissingOrderResponse(error)) throw new MissingOrder(error);
      throw error;
    }
  }

  async #advance(session: Session, attempt: Attempt): Promise<Status> {
    const { chain, poll } = attempt;
    if (chain) return await this.#publish(session, attempt, chain);
    if (poll !== undefined && poll > this.#now()) {
      return { state: 'waiting', retryAt: poll };
    }
    const { ca } = session;
    const orderUrl = attempt.order!;
    const response = await this.#pollOrder(ca, orderUrl);
    const order = json(response);
    if (!this.#matches(order)) throw new AcmeProblem('invalidResponse');
    const clearProof = async () => {
      this.#hide();
      if (attempt.proof) {
        delete attempt.proof;
        await session.save();
      }
    };
    const orderDelay = retryAt(retryHeader(response.headers), this.#now());
    switch (order.status) {
      case 'pending': {
        const { auth, response, authorization } = await this.#authorization(
          ca,
          order,
        );
        if (authorization.status === 'valid') {
          await clearProof();
          return await this.#poll(
            session,
            attempt,
            orderDelay,
            retryAt(retryHeader(response.headers), this.#now()),
          );
        }
        if (terminalAuth.has(String(authorization.status))) {
          await this.#retireAttempt(session);
          const code = this.#authorizationProblem(authorization);
          throw new AcmeProblem(code, 0, retryHeader(response.headers));
        }
        if (
          authorization.status !== 'pending' ||
          !Array.isArray(authorization.challenges)
        ) throw new AcmeProblem('invalidResponse');
        const candidates = authorization.challenges.map(record).filter((item) =>
          item.type === 'http-01'
        );
        if (candidates.length !== 1 || !isToken(candidates[0].token)) {
          throw new AcmeProblem('invalidResponse');
        }
        const { token, url, status } = candidates[0];
        const challenge = this.#wire.resource(url);
        const expires = Math.min(
          rfc3339(authorization.expires) ?? Infinity,
          rfc3339(order.expires) ?? Infinity,
        );
        if (expires <= this.#now()) throw new AcmeProblem('incorrectResponse');
        const notify = status === 'pending';
        if (
          attempt.proof &&
          (attempt.proof.auth !== auth || attempt.proof.token !== token ||
            attempt.proof.challenge !== challenge)
        ) {
          throw new AcmeProblem('invalidResponse');
        }
        attempt.proof = {
          token,
          challenge,
          auth,
          expires: Number.isFinite(expires) ? expires : undefined,
        };
        await session.save();
        await this.#show(
          session.pairings,
          session.grant,
          attempt.proof,
          ca.account.signer.thumbprint,
        );
        const authDelay = retryAt(retryHeader(response.headers), this.#now());
        if (notify) {
          const reply = await ca.post(challenge, {});
          return await this.#poll(
            session,
            attempt,
            orderDelay,
            authDelay,
            retryAt(retryHeader(reply.headers), this.#now()),
          );
        }
        return await this.#poll(session, attempt, orderDelay, authDelay);
      }
      case 'ready': {
        await clearProof();
        const reply = await ca.post(this.#wire.resource(order.finalize), {
          csr: attempt.csr,
        });
        return await this.#poll(
          session,
          attempt,
          retryAt(retryHeader(reply.headers), this.#now()),
        );
      }
      case 'processing':
        await clearProof();
        return await this.#poll(session, attempt, orderDelay);
      case 'valid': {
        await clearProof();
        const response = await ca.post(this.#wire.resource(order.certificate));
        attempt.chain = pemChain(response.text);
        await session.save(); // Durable bytes before moving the serving pointer.
        return await this.#publish(session, attempt, attempt.chain);
      }
      case 'invalid':
        return await this.#invalidOrder(
          session,
          order,
          retryHeader(response.headers),
        );
      default:
        throw new AcmeProblem('invalidResponse');
    }
  }

  async #publish(session: Session, attempt: Attempt, chain: Chain) {
    const receipt = await (this.home
      ? session.custody.installHomeIssuedChain(
        session.grant,
        attempt,
        chain,
        session.signal,
      )
      : session.custody.publish(
        session.grant,
        attempt,
        chain,
        session.signal,
      )).catch((error) => {
        if (error?.code === 'TLS_BAD_MATERIAL') {
          throw new AcmeProblem('invalidChain');
        }
        throw error;
      });
    return await this.#recordPublication(session, receipt.issue, chain.leaf);
  }

  async #recordPublication(
    session: Session,
    issue: number,
    leaf: string,
  ): Promise<Status> {
    const id = await renewalId(leaf, session.signal);
    session.binding.issued = {
      issue,
      account: session.ca.account.kid,
      id,
      at: this.#now(),
    };
    if (
      session.binding.candidateProblem?.generation ===
        session.binding.attempt?.key.generation
    ) {
      delete session.binding.candidateProblem;
    }
    delete session.binding.attempt;
    delete session.binding.ari;
    await session.save();
    return { state: 'published', retryAt: this.#now() };
  }

  async #poll(
    session: Session,
    attempt: Attempt,
    ...retry: (number | undefined)[]
  ): Promise<Status> {
    attempt.poll = Math.max(
      this.#now() + pollDefault,
      ...retry.map((at) => at ?? 0),
    );
    await session.save();
    return { state: 'waiting', retryAt: attempt.poll };
  }

  async #renewal(
    session: Session,
    installed: Chain & { receipt: { issue: number } },
  ) {
    const { binding, ca } = session;
    const issue = installed.receipt.issue;
    const { expires, fallback } = lifetime(installed);
    const now = this.#now();
    const id = binding.issued?.issue === issue &&
        binding.issued.account === ca.account.kid
      ? binding.issued.id
      : undefined;
    if (!ca.ari || !id || now >= expires) {
      return { due: fallback, end: expires, poll: Infinity };
    }
    const previous = binding.ari?.issue === issue &&
        (binding.ari.due ?? -Infinity) < expires &&
        (binding.ari.end ?? -Infinity) <= expires
      ? binding.ari
      : undefined;
    if (
      previous &&
      (previous.poll > now ||
        (previous.due !== undefined && previous.due <= now))
    ) {
      return {
        due: previous.due ?? fallback,
        end: previous.end ?? expires,
        poll: previous.poll,
      };
    }
    const url = new URL(ca.ari);
    url.pathname = url.pathname.replace(/\/$/, '') + '/' + id;
    try {
      const response = await this.#wire.ari(url.href, session.signal);
      const window = record(json(response).suggestedWindow);
      const start = rfc3339(window.start);
      const end = Math.min(rfc3339(window.end) ?? 0, expires);
      const poll = retryAt(retryHeader(response.headers), now) ?? now + 3600000;
      if (start !== undefined && start < end) {
        const due = previous?.start === start && previous?.end === end
          ? previous.due
          : start +
            Math.floor(
              (end - start) * (this.options.testing?.random ?? Math.random)(),
            );
        binding.ari = { issue, poll, due, start, end };
      } else binding.ari = { ...(previous ?? { issue }), poll };
    } catch (error) {
      session.signal.throwIfAborted();
      binding.ari = {
        ...(previous ?? { issue }),
        poll: ariFailurePoll(error, now, previous?.due ?? fallback, expires),
      };
    }
    await session.save();
    return {
      due: binding.ari.due ?? fallback,
      end: binding.ari.end ?? expires,
      poll: binding.ari.poll,
    };
  }

  #uncertainRetry(timing: { due: number; end: number }, now: number) {
    // Half the remaining scheduled window, or the same cadence measured
    // from now if that window has already closed. No separate CA timer.
    const remaining = timing.end - now;
    const window = timing.end - timing.due;
    return now +
      Math.max(1, Math.floor((remaining > 0 ? remaining : window) / 2));
  }
}

/** Home-centralized issuance for a shared multi-facade serving key. Home never
 * opens a challenge listener; paired facades answer from the account thumbprint. */
export class HomeAcme extends FacadeAcme {
  private constructor(options: Options) {
    super(options, true);
  }

  static override open(options: Options): Promise<HomeAcme> {
    if (owners.has(options.db)) return Promise.reject(tlsError('conflict'));
    const owner = new HomeAcme(options);
    owners.add(options.db);
    return Promise.resolve(owner);
  }
}
