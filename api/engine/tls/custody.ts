// Only this owner moves a managed TLS pointer. The link transports bounded
// material but cannot write storage. Issuance may take place with home offline.
import { Buffer } from 'node:buffer';
import { X509Certificate } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import type { Grant, Pairings } from '#engine/facade/pairing.ts';
import { LinkError } from '#engine/facade/protocol.ts';
import { Admission } from '#engine/store/admission.ts';
import type { Conn, Database } from '#engine/store/db.ts';
import { lifetime, TlsVerifierUnavailable } from './certificates.ts';
import {
  chainBytes,
  generateServingKey,
  materialFile,
  servingKey,
  TlsFiles,
  validateChainIdentity,
} from './files.ts';
import {
  assertTlsEnvelope,
  type Chain,
  chainOf,
  type ChainReceipt,
  chainReceipt,
  chainReceiptOf,
  type ExchangeRequest,
  type ExchangeResponse,
  keyOfferOf,
  type KeyReceipt,
  keyReceipt,
  profileOf,
  sameTls,
  sha256,
  type TlsBinding,
  tlsError,
  type TlsProfile,
} from './wire.ts';

export type ManagedTlsPolicy = {
  profile: TlsProfile;
  validate(
    chain: Chain,
    profile: TlsProfile,
    signal?: AbortSignal,
  ): Promise<void>;
};
type Options = ManagedTlsPolicy & {
  db: Database;
  storeDir: string;
  pairings: Pairings;
} & ({ role: 'home'; configuredNodes: readonly string[] } | { role: 'facade' });

type Query = Pick<Conn, 'query'>;
type Scope = [
  server: string,
  node: string,
  pairing: string,
  incarnation: string,
  environment: string,
];
const where =
  'server=? AND node=? AND pairing=? AND incarnation=? AND environment=?';

export function tlsBinding(grant: Grant): TlsBinding {
  const { incarnation, context: { node } } = grant.body.transcript.body;
  return {
    node,
    incarnation,
    revision: grant.body.revision,
    grant: sha256(canonicalJson(grant)),
  };
}

const optional = (value: unknown) => value === null ? undefined : Number(value);
async function state(db: Query, scope: Scope) {
  const [row] = await db.query(
    `SELECT * FROM facade_tls_state WHERE ${where}`,
    scope,
  );
  if (row) {
    return {
      grant: String(row.grant_hash),
      revision: Number(row.revision),
      active: optional(row.latest_key),
      pending: optional(row.pending_key),
      installed: optional(row.installed_issue),
      keyAcked: optional(row.key_acked),
      acknowledged: optional(row.chain_acked),
    };
  }
}
type State = NonNullable<Awaited<ReturnType<typeof state>>>;

async function keyFor(
  db: Query,
  scope: Scope,
  generation: number,
): Promise<KeyReceipt | undefined> {
  const [row] = await db.query(
    `SELECT * FROM facade_tls_keys WHERE ${where} AND generation=?`,
    [...scope, generation],
  );
  if (row) {
    return keyReceipt({
      generation: Number(row.generation),
      keyId: row.key_id,
      digest: row.digest,
    });
  }
}

async function issueFor(
  db: Query,
  scope: Scope,
  issue: number,
): Promise<ChainReceipt | undefined> {
  const [row] = await db.query(
    `SELECT * FROM facade_tls_issues WHERE ${where} AND issue=?`,
    [...scope, issue],
  );
  if (!row) return;
  const key = await keyFor(db, scope, Number(row.generation));
  if (!key) throw tlsError('storage');
  return chainReceipt({
    ...key,
    issue: Number(row.issue),
    chainDigest: row.chain_digest,
  });
}

async function holdState(conn: Conn, scope: Scope, binding: TlsBinding) {
  const held = await state(conn, scope);
  if (held) {
    if (held.grant !== binding.grant || held.revision !== binding.revision) {
      throw tlsError('storage');
    }
    return held;
  }
  await conn.execute(
    'INSERT INTO facade_tls_state(server,node,pairing,incarnation,environment,grant_hash,revision) VALUES(?,?,?,?,?,?,?)',
    [...scope, binding.grant, binding.revision],
  );
  return { grant: binding.grant, revision: binding.revision } as State;
}

async function insertKey(conn: Conn, scope: Scope, key: KeyReceipt) {
  await conn.execute(
    'INSERT INTO facade_tls_keys(server,node,pairing,incarnation,environment,generation,key_id,digest) VALUES(?,?,?,?,?,?,?,?)',
    [...scope, key.generation, key.keyId, key.digest],
  );
  await conn.execute(
    `UPDATE facade_tls_state SET pending_key=? WHERE ${where}`,
    [key.generation, ...scope],
  );
}

async function install(conn: Conn, scope: Scope, cert: ChainReceipt) {
  await conn.execute(
    'INSERT INTO facade_tls_issues(server,node,pairing,incarnation,environment,issue,generation,chain_digest) VALUES(?,?,?,?,?,?,?,?)',
    [...scope, cert.issue, cert.generation, cert.chainDigest],
  );
  await conn.execute(
    `UPDATE facade_tls_state SET installed_issue=?,latest_key=?,pending_key=CASE WHEN pending_key=? THEN NULL ELSE pending_key END WHERE ${where}`,
    [cert.issue, cert.generation, cert.generation, ...scope],
  );
}

type Client = {
  peer: {
    server: string;
    node: string;
    pairing: string;
    incarnation: string;
    revision: number;
  };
  exchangeTls(
    binding: TlsBinding,
    profile: TlsProfile,
    request: ExchangeRequest,
    signal?: AbortSignal,
  ): Promise<ExchangeResponse>;
};

export type IssuanceCut = { key: KeyReceipt; predecessor: number };

type PublicKey = { generation: number; spkiSha256: string };
export type TlsInventory = {
  active: PublicKey | null;
  pending: PublicKey | null;
  leaf: {
    issue: number;
    issuer: string;
    serial: string;
    notBefore: number;
    expires: number;
    fallbackRenewal: number;
  } | null;
  delivery: 'none' | 'pending' | 'acknowledged';
  rotation: 'none' | 'staged' | 'delivering' | 'applied';
};

declare const validatedServingMaterial: unique symbol;
export type ServingMaterial = Readonly<{
  [validatedServingMaterial]: true;
  issue: number;
  cert: string;
  key: string;
  expires: number;
}>;

export class ManagedTls {
  readonly profile: TlsProfile;
  readonly #files: TlsFiles;
  // Serializes local file staging and garbage collection, not the wire or CA.
  readonly #local = new Admission();
  private constructor(private readonly options: Options) {
    this.profile = profileOf(options.profile);
    if (options.role === 'home' && options.configuredNodes.length !== 1) {
      throw tlsError('capability');
    }
    this.#files = new TlsFiles(options.storeDir);
  }

  static async open(options: Options): Promise<ManagedTls> {
    const owner = new ManagedTls(options);
    await owner.#checkFiles(true);
    return owner;
  }

  #scope(grant: Grant): Scope {
    const { context, incarnation } = grant.body.transcript.body;
    if (
      context.server.toLowerCase() !== this.profile.name ||
      (this.options.role === 'home' &&
        !this.options.configuredNodes.includes(context.node))
    ) throw tlsError('authority');
    return [
      context.server,
      context.node,
      context.id,
      incarnation,
      this.profile.environment,
    ];
  }

  async #homeGrant(id: string): Promise<Grant> {
    const peer = await this.options.pairings.connection(id);
    if (peer.state !== 'paired' || !peer.grant) throw tlsError('authority');
    return peer.grant;
  }

  /** Check all live files; retirement and supersession only release references,
   * never reinterpret orphan bytes as durable material or reset a sequence. */
  async #checkFiles(reopen = false) {
    const refs = new Set<string>();
    const { db } = this.options;
    if (reopen) await this.#files.check();
    for (
      const row of await db.query(
        `SELECT s.*,p.state AS pairing_state,p.revision AS pairing_revision,p.grant_json AS pairing_grant
      FROM facade_tls_state s LEFT JOIN facade_pairings p ON s.pairing=p.id`,
      )
    ) {
      if (row.pairing_state === 'revoked') continue;
      try {
        const scope = [
          row.server,
          row.node,
          row.pairing,
          row.incarnation,
          row.environment,
        ].map(String) as Scope;
        const [server, node, pairing, incarnation, environment] = scope;
        const grant = JSON.parse(String(row.pairing_grant)) as Grant;
        const binding = tlsBinding(grant);
        if (
          row.pairing_state !== 'paired' || binding.grant !== row.grant_hash ||
          binding.revision !== Number(row.pairing_revision) ||
          binding.revision !== Number(row.revision) ||
          binding.node !== node || binding.incarnation !== incarnation ||
          grant.body.transcript.body.context.server !== server ||
          grant.body.transcript.body.context.id !== pairing
        ) throw tlsError('storage');
        const profile = profileOf({ name: server.toLowerCase(), environment });
        const installed = optional(row.installed_issue);
        const active = optional(row.latest_key);
        const pending = optional(row.pending_key);
        const ackedKey = optional(row.key_acked);
        const ackedChain = optional(row.chain_acked);
        for (const generation of [active, pending]) {
          if (generation === undefined) continue;
          const receipt = await keyFor(db, scope, generation);
          if (!receipt) throw tlsError('storage');
          if (reopen) await this.#files.key(receipt);
          refs.add(materialFile('key', receipt.digest));
        }
        if (ackedKey !== undefined && !await keyFor(db, scope, ackedKey)) {
          throw tlsError('storage');
        }
        if (
          ackedChain !== undefined &&
          (!installed || ackedChain > installed ||
            !await issueFor(db, scope, ackedChain))
        ) throw tlsError('storage');
        if (installed !== undefined) {
          const receipt = await issueFor(db, scope, installed);
          if (!receipt || receipt.generation !== active) {
            throw tlsError('storage');
          }
          if (reopen) {
            validateChainIdentity(
              await this.#files.chain(receipt.chainDigest),
              profile.name,
              receipt.keyId,
            );
          }
          refs.add(materialFile('chain', receipt.chainDigest));
        }
      } catch {
        throw tlsError('storage');
      }
    }
    await this.#files.sweep(refs);
  }

  async #serial<T>(fn: () => Promise<T>): Promise<T> {
    return (await this.#local.exclusive(fn)).value;
  }

  /** Called after transport and endpoint admission using the enrolled grant. */
  async exchange(
    grant: Grant,
    raw: unknown,
    signal?: AbortSignal,
  ): Promise<ExchangeResponse> {
    if (this.options.role !== 'facade') throw tlsError('authority');
    const scope = this.#scope(grant);
    const binding = tlsBinding(grant);
    const body = assertTlsEnvelope(raw, binding, this.profile, [], [
      'offer',
      'ack',
    ]);
    const offer = body.offer === undefined ? undefined : keyOfferOf(body.offer);
    const ack = body.ack === undefined ? undefined : chainReceiptOf(body.ack);
    const der = offer ? Buffer.from(offer.pkcs8, 'base64') : undefined;
    const receipt = offer ? keyReceipt(offer) : undefined;
    if (
      offer && der &&
      !sameTls(servingKey(der), { keyId: offer.keyId, digest: offer.digest })
    ) throw tlsError('bad');
    return await this.#serial(async () => {
      const owner = this.options.pairings;
      let result: ExchangeResponse;
      try {
        // Reject stale/conflicting receipts before writing even a staged file.
        const admit = async (conn: Conn, commit: boolean) => {
          const held = commit
            ? await holdState(conn, scope, binding)
            : await state(conn, scope);
          const latest = held?.pending ?? held?.active ?? 0;
          if (receipt) {
            if (receipt.generation < latest) throw tlsError('conflict');
            const old = await keyFor(conn, scope, receipt.generation);
            if (
              receipt.generation === latest && (!old || !sameTls(receipt, old))
            ) throw tlsError('conflict');
            if (receipt.generation > latest) {
              const [any] = await conn.query(
                'SELECT generation FROM facade_tls_keys WHERE server=? AND node=? AND pairing=? AND incarnation=? AND generation=?',
                [...scope.slice(0, 4), receipt.generation],
              );
              if (any) throw tlsError('conflict');
              if (commit) await insertKey(conn, scope, receipt);
            }
          }
          if (
            ack && !sameTls(await issueFor(conn, scope, ack.issue) ?? null, ack)
          ) throw tlsError('conflict');
          if (ack && commit) {
            await conn.execute(
              `UPDATE facade_tls_issues SET acknowledged=1 WHERE ${where} AND issue=?`,
              [...scope, ack.issue],
            );
            if (ack.issue > (held?.acknowledged ?? 0)) {
              await conn.execute(
                `UPDATE facade_tls_state SET chain_acked=? WHERE ${where}`,
                [ack.issue, ...scope],
              );
            }
          }
          return { held, latest };
        };
        const { latest } = await owner.withTlsGrant(
          grant,
          (conn) => admit(conn, false),
          signal,
        );
        if (receipt && der) {
          if (receipt.generation > latest) {
            await this.#files.stage('key', receipt.digest, der);
          } else await this.#files.key(receipt);
        }
        const { held } = await owner.withTlsGrant(
          grant,
          (conn) => admit(conn, true),
          signal,
        );
        const chainRef = held?.installed &&
            held.installed > Math.max(held.acknowledged ?? 0, ack?.issue ?? 0)
          ? await issueFor(this.options.db, scope, held.installed)
          : undefined;
        if (
          held?.installed && !chainRef &&
          held.installed > Math.max(held.acknowledged ?? 0, ack?.issue ?? 0)
        ) throw tlsError('storage');
        const chain = chainRef
          ? { ...chainRef, ...await this.#files.chain(chainRef.chainDigest) }
          : undefined;
        result = {
          ...(receipt && { keyReceipt: receipt }),
          ...(chain && { chain }),
        };
      } finally {
        await this.#checkFiles();
      }
      await owner.withTlsGrant(grant, () => Promise.resolve(), signal);
      return result;
    });
  }

  /** The facade can renew or issue from its protected copy without home. */
  async installed(grant: Grant, signal?: AbortSignal) {
    const scope = this.#scope(grant);
    return await this.#serial(async () => {
      const receipt = await this.options.pairings.withTlsGrant(
        grant,
        async (conn) => {
          const held = await state(conn, scope);
          if (!held?.installed) return;
          const receipt = await issueFor(conn, scope, held.installed);
          if (!receipt) throw tlsError('storage');
          return receipt;
        },
        signal,
      );
      if (!receipt) return;
      const chain = await this.#files.chain(receipt.chainDigest);
      await this.options.pairings.withTlsGrant(
        grant,
        () => Promise.resolve(),
        signal,
      );
      return { ...chain, receipt };
    });
  }

  /** Resolve key and chain by the same installed receipt, not the separately
   * moving active/pending key pointers. Return only an exact validated cut. */
  async serving(grant: Grant, after: number, signal: AbortSignal) {
    const scope = this.#scope(grant);
    return await this.#serial(async () => {
      const admitted = <T>(work: (conn: Conn) => Promise<T>) =>
        this.options.pairings.withTlsGrant(grant, work, signal);
      const receipt = await admitted(async (conn) => {
        const held = await state(conn, scope);
        if (!held?.installed || held.installed <= after) return;
        const receipt = await issueFor(conn, scope, held.installed);
        if (!receipt) throw tlsError('storage');
        return receipt;
      });
      if (!receipt) return;
      const chain = await this.#files.chain(receipt.chainDigest);
      const { pkcs8 } = await this.#files.key(receipt);
      await this.#validate(chain, receipt, signal);
      const certificates = [chain.leaf, ...chain.intermediates];
      const { expires } = lifetime(chain);
      await admitted(async (conn) => {
        if ((await state(conn, scope))?.installed !== receipt.issue) {
          throw tlsError('conflict');
        }
      });
      signal.throwIfAborted();
      return Object.freeze({
        issue: receipt.issue,
        cert: certificates.map((pem) => pem.trim() + '\n').join(''),
        key: `-----BEGIN PRIVATE KEY-----\n${
          pkcs8.match(/.{1,64}/g)!.join('\n')
        }\n-----END PRIVATE KEY-----\n`,
        expires,
      }) as ServingMaterial;
    });
  }

  assertFacade(): void {
    if (this.options.role !== 'facade') throw tlsError('authority');
  }

  async issuance(grant: Grant, generation?: number) {
    if (this.options.role !== 'facade') throw tlsError('authority');
    const scope = this.#scope(grant);
    return await this.#serial(async () => {
      const cut = await this.options.pairings.withTlsGrant(
        grant,
        async (conn) => {
          const held = await state(conn, scope);
          const next = generation ?? held?.pending ?? held?.active;
          if (next === undefined) return;
          if (next !== held?.pending && next !== held?.active) {
            throw tlsError('conflict');
          }
          const key = await keyFor(conn, scope, next);
          if (!key) throw tlsError('storage');
          return { key, predecessor: held?.installed ?? 0 };
        },
      );
      if (!cut) return;
      const { pkcs8 } = await this.#files.key(cut.key);
      await this.options.pairings.withTlsGrant(grant, () => Promise.resolve());
      return { ...cut, pkcs8 };
    });
  }

  /** Resume the exact pending key after the predecessor advanced only by
   * renewal of the same active key. Publication still fences the returned cut. */
  async resumeCandidate(
    grant: Grant,
    cut: IssuanceCut,
  ): Promise<number | undefined> {
    if (this.options.role !== 'facade') throw tlsError('authority');
    const scope = this.#scope(grant);
    return await this.#serial(() =>
      this.options.pairings.withTlsGrant(grant, async (conn) => {
        const held = await state(conn, scope);
        if (held?.pending !== cut.key.generation) return;
        if (!sameTls(await keyFor(conn, scope, held.pending), cut.key)) {
          throw tlsError('storage');
        }
        const next = held.installed ?? 0;
        if (next !== cut.predecessor) {
          const old = await issueFor(conn, scope, cut.predecessor);
          const current = await issueFor(conn, scope, next);
          if (
            !old || !current || next < cut.predecessor ||
            !sameTls(keyReceipt(old), keyReceipt(current)) ||
            current.generation !== held.active
          ) {
            throw tlsError('conflict');
          }
        }
        return next;
      })
    );
  }

  async #validate(chain: Chain, key: KeyReceipt, signal?: AbortSignal) {
    const usable = validateChainIdentity(
      chain,
      this.profile.name,
      key.keyId,
      Date.now(),
    );
    try {
      await this.options.validate(chain, this.profile, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof TlsVerifierUnavailable) throw error;
      throw tlsError('bad');
    }
    signal?.throwIfAborted();
    return usable;
  }

  async publish(
    grant: Grant,
    cut: IssuanceCut,
    material: Chain,
    signal?: AbortSignal,
  ): Promise<ChainReceipt> {
    if (this.options.role !== 'facade') throw tlsError('authority');
    const { key } = cut;
    const scope = this.#scope(grant);
    const chain = chainOf(material);
    const usable = await this.#validate(chain, key, signal);
    const bytes = chainBytes(chain);
    const chainDigest = sha256(bytes);
    return await this.#serial(async () => {
      const owner = this.options.pairings;
      const eligible = async (conn: Conn) => {
        const held = await state(conn, scope);
        if (
          !held ||
          (key.generation !== held.active && key.generation !== held.pending) ||
          !sameTls(await keyFor(conn, scope, key.generation) ?? null, key)
        ) throw tlsError('conflict');
        return held;
      };
      try {
        const held = await owner.withTlsGrant(grant, eligible, signal);
        if (held.installed !== undefined) {
          const prior = await issueFor(this.options.db, scope, held.installed);
          if (!prior) throw tlsError('storage');
          if (sameTls(prior, { ...key, issue: prior.issue, chainDigest })) {
            await this.#files.chain(prior.chainDigest);
            await owner.withTlsGrant(grant, () => Promise.resolve(), signal);
            return prior;
          }
        }
        if ((held.installed ?? 0) !== cut.predecessor) {
          throw tlsError('conflict');
        }
        await this.#files.key(key);
        await this.#files.stage('chain', chainDigest, bytes);
        return await owner.withTlsGrant(grant, async (conn) => {
          if (((await eligible(conn)).installed ?? 0) !== cut.predecessor) {
            throw tlsError('conflict');
          }
          const [max] = await conn.query(
            'SELECT MAX(issue) AS maximum FROM facade_tls_issues WHERE server=? AND node=? AND pairing=? AND incarnation=?',
            scope.slice(0, 4),
          );
          const issue = Number(max.maximum ?? 0) + 1;
          if (!Number.isSafeInteger(issue)) throw tlsError('storage');
          const result = { ...key, issue, chainDigest };
          conn.admit(() => usable());
          await install(conn, scope, result);
          return result;
        }, signal);
      } finally {
        await this.#checkFiles();
      }
    });
  }

  // Called under the local serial owner. The intent and the initial exchange
  // share this path so neither can stage a competing home key or skip fencing.
  async #homeKey(
    grant: Grant,
    scope: Scope,
    rotate: boolean,
    signal?: AbortSignal,
  ) {
    const owner = this.options.pairings;
    const held = await owner.withTlsGrant(
      grant,
      (conn) => state(conn, scope),
      signal,
    );
    const existing = held?.pending ?? (rotate ? undefined : held?.active);
    if (existing !== undefined) {
      const key = await keyFor(this.options.db, scope, existing);
      if (!key) throw tlsError('storage');
      await this.#files.key(key);
      return { held: held!, key };
    }
    const bytes = await generateServingKey();
    const identity = servingKey(bytes);
    await this.#files.stage('key', identity.digest, bytes);
    return await owner.withTlsGrant(grant, async (conn) => {
      const current = await holdState(conn, scope, tlsBinding(grant));
      const [max] = await conn.query(
        'SELECT MAX(generation) AS maximum FROM facade_tls_keys WHERE server=?',
        [scope[0]],
      );
      const generation = Number(max.maximum ?? 0) + 1;
      if (
        !Number.isSafeInteger(generation) || current.pending ||
        current.active !== held?.active
      ) {
        throw tlsError('storage');
      }
      const key = { ...identity, generation };
      await insertKey(conn, scope, key);
      return { held: { ...current, pending: generation }, key };
    }, signal);
  }

  async rotate(id: string, signal?: AbortSignal): Promise<PublicKey> {
    if (this.options.role !== 'home') throw tlsError('authority');
    const grant = await this.#homeGrant(id);
    const scope = this.#scope(grant);
    return await this.#serial(async () => {
      try {
        const { key } = await this.#homeKey(grant, scope, true, signal);
        await this.options.pairings.withTlsGrant(
          grant,
          () => Promise.resolve(),
          signal,
        );
        return { generation: key.generation, spkiSha256: key.keyId };
      } finally {
        await this.#checkFiles();
      }
    });
  }

  async reconcile(client: Client, profile: TlsProfile, signal?: AbortSignal) {
    if (this.options.role !== 'home') throw tlsError('authority');
    if (!sameTls(profile, this.profile)) throw tlsError('capability');
    const grant = await this.#homeGrant(client.peer.pairing);
    const scope = this.#scope(grant);
    const binding = tlsBinding(grant);
    if (
      scope[0] !== client.peer.server || binding.node !== client.peer.node ||
      binding.incarnation !== client.peer.incarnation ||
      binding.revision !== client.peer.revision
    ) throw tlsError('authority');
    const owner = this.options.pairings;
    const request: ExchangeRequest = await this.#serial(async () => {
      try {
        const { held, key } = await this.#homeKey(grant, scope, false, signal);
        const ack = held.installed === undefined
          ? undefined
          : await issueFor(this.options.db, scope, held.installed);
        if (held.installed !== undefined && !ack) {
          throw tlsError('storage');
        }
        const offer = held.keyAcked === key.generation
          ? undefined
          : await this.#files.key(key);
        return { offer, ack };
      } finally {
        await this.#checkFiles();
      }
    });
    const response = await owner.tlsTransfer(
      grant,
      (admitted) =>
        client.exchangeTls(binding, this.profile, request, admitted),
      signal,
    );
    if (
      !!response.keyReceipt !== !!request.offer ||
      (request.offer &&
        !sameTls(response.keyReceipt, keyReceipt(request.offer)))
    ) throw tlsError('conflict');
    const cert = response.chain;
    let bytes: Uint8Array | undefined;
    let usable: (() => void) | undefined;
    if (cert) {
      const chain = chainOf({
        leaf: cert.leaf,
        intermediates: cert.intermediates,
      });
      bytes = chainBytes(chain);
      if (sha256(bytes) !== cert.chainDigest) throw tlsError('bad');
      usable = await this.#validate(chain, cert, signal);
    }
    await this.#serial(async () => {
      const allowed = async (conn: Conn) => {
        const held = await state(conn, scope);
        if (!held) throw tlsError('storage');
        const receipt = response.keyReceipt;
        if (
          receipt &&
          ((receipt.generation !== held.pending &&
            receipt.generation !== held.active) ||
            !sameTls(
              receipt,
              await keyFor(conn, scope, receipt.generation) ?? null,
            ))
        ) throw tlsError('conflict');
        if (
          cert &&
          ((cert.generation !== held.pending &&
            cert.generation !== held.active) ||
            !sameTls(
              keyReceipt(cert),
              await keyFor(conn, scope, cert.generation) ?? null,
            ) ||
            cert.issue < (held.installed ?? 0) ||
            (cert.issue === held.installed &&
              !sameTls(
                chainReceipt(cert),
                await issueFor(conn, scope, cert.issue) ?? null,
              )))
        ) throw tlsError('conflict');
        return held;
      };
      try {
        const held = await owner.withTlsGrant(grant, allowed, signal);
        if (cert && bytes && cert.issue !== held.installed) {
          await this.#files.stage('chain', cert.chainDigest, bytes);
        }
        await owner.withTlsGrant(grant, async (conn) => {
          const current = await allowed(conn);
          if (
            response.keyReceipt &&
            response.keyReceipt.generation > (current.keyAcked ?? 0)
          ) {
            await conn.execute(
              `UPDATE facade_tls_state SET key_acked=? WHERE ${where}`,
              [response.keyReceipt.generation, ...scope],
            );
          }
          if (cert && cert.issue !== current.installed) {
            conn.admit(() => usable?.());
            await install(conn, scope, cert);
          }
          // The authenticated response confirms acceptance of the ACK sent
          // with this request, not of a new chain in that response.
          if (request.ack && request.ack.issue > (current.acknowledged ?? 0)) {
            await conn.execute(
              `UPDATE facade_tls_state SET chain_acked=? WHERE ${where}`,
              [request.ack.issue, ...scope],
            );
          }
        }, signal);
      } finally {
        await this.#checkFiles();
      }
    });
  }

  async status(id: string) {
    const grant = this.options.role === 'facade'
      ? await this.options.pairings.active()
      : await this.#homeGrant(id);
    const scope = this.#scope(grant);
    if (scope[2] !== id) throw tlsError('authority');
    return await this.options.pairings.withTlsGrant(
      grant,
      (conn) => state(conn, scope),
    );
  }

  /** Read-only, public certificate data only; never return a raw work row,
   * key receipt, chain or private file to the admin adapter. */
  async inventory(grant: Grant): Promise<TlsInventory> {
    const scope = this.#scope(grant);
    return await this.#serial(async () => {
      const { held, active, pending, receipt, rotation } = await this.options
        .pairings
        .withTlsGrant(grant, async (conn) => {
          const held = await state(conn, scope);
          const key = async (
            generation?: number,
          ): Promise<PublicKey | null> => {
            if (!generation) return null;
            const found = await keyFor(conn, scope, generation);
            if (!found) throw tlsError('storage');
            return { generation, spkiSha256: found.keyId };
          };
          let rotation: TlsInventory['rotation'] = 'none';
          if (held?.active && held.pending) rotation = 'staged';
          else if (held?.active) {
            const [first] = await conn.query(
              `SELECT MIN(issue) AS first, MIN(CASE WHEN generation=? THEN issue END) AS first_active FROM facade_tls_issues WHERE ${where}`,
              [held.active, ...scope],
            );
            if (first.first !== first.first_active) {
              rotation = (held.acknowledged ?? 0) >= Number(first.first_active)
                ? 'applied'
                : 'delivering';
            }
          }
          return {
            held,
            rotation,
            active: await key(held?.active),
            pending: await key(held?.pending),
            receipt: held?.installed
              ? await issueFor(conn, scope, held.installed)
              : undefined,
          };
        });
      if (held?.installed && !receipt) throw tlsError('storage');
      let leaf: TlsInventory['leaf'] = null;
      if (receipt) {
        const chain = await this.#files.chain(receipt.chainDigest);
        const cert = new X509Certificate(chain.leaf);
        const { notBefore, expires, fallback } = lifetime(chain);
        leaf = {
          issue: receipt.issue,
          // Escape control characters in the public issuer DN for CLI output.
          issuer: cert.issuer.replaceAll('\n', ', '),
          serial: cert.serialNumber,
          notBefore,
          expires,
          fallbackRenewal: fallback,
        };
        await this.options.pairings.withTlsGrant(
          grant,
          () => Promise.resolve(),
        );
      }
      return {
        active,
        pending,
        rotation,
        leaf,
        delivery: !receipt
          ? 'none'
          : held?.acknowledged === receipt.issue
          ? 'acknowledged'
          : 'pending',
      };
    });
  }

  /** No deletion outside the owner, and no process-wide teardown on revoke. */
  async retired(): Promise<void> {
    await this.#serial(() => this.#checkFiles()).catch(() => {
      throw new LinkError(
        'TLS_STORAGE_FAULT',
        'managed TLS cleanup requires attention',
        503,
      );
    });
  }
}
