// Enrollment is explicit local administration plus a home-initiated handshake.
// All network/crypto preparation is outside retryable store transactions. The
// registry retains the secret's digest, never the enrollment credential itself.
import { createHash, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import type { Signer } from '#engine/room/signer.ts';
import type { Conn, Database } from '#engine/store/db.ts';
import {
  b64encodeStd,
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';
import { nodeId, type NodeIdentity } from './identity.ts';
import { publishAuthorityAtCommit } from './authority-publication.ts';
import {
  changeSigningAuthority,
  signingFence,
  verificationFence,
} from './signing-authority.ts';
import type { CommitCheck } from '#engine/store/commit.ts';
import { captureSealedLocalCustody } from './egress-custody.ts';
import {
  type ArchiveClaim,
  type LocalManifestEntry,
  restoreLogIdentity,
  restoreLogWriteTx,
  type RestoreSeal,
  restoreSealOf,
  sealLocalRestore,
} from './restore-log.ts';
import {
  type Capability,
  integer,
  LINK_SUPPORTED,
  LINK_VERSION,
  LinkError,
  MAX_FACADE_NODES,
  negotiate,
  object,
  type PeerRoster,
  RESTORE_SEAL_CAPABILITY,
  text,
  type Version,
} from './protocol.ts';

export type PublicKey = { keyId: string; publicKey: string };
export type PairingContext = {
  id: string;
  server: string;
  node: string;
  url: string;
  home: PublicKey;
  homePin: string;
  facadePin: string;
  expires: number;
  protocol: Version;
  required: Capability[];
  secretHash: string;
};
export type PairingBundle = Omit<PairingContext, 'secretHash'> & {
  secret: string;
};
export type Signed<T> = { body: T; signature: string };
export type Transcript = Signed<{
  kind: 'facade-enrollment-transcript';
  context: PairingContext;
  incarnation: string;
  key: PublicKey;
  challenge: string;
}>;
export type Grant = Signed<{
  kind: 'facade-enrollment-grant';
  transcript: Transcript;
  revision: number;
}>;
export type Receipt = Signed<{
  kind: 'facade-enrollment-receipt';
  pairing: string;
  grantHash: string;
  seal?: RestoreSeal;
}>;
export type Revocation = Signed<{
  kind: 'facade-enrollment-revocation';
  server: string;
  node: string;
  pairing: string;
  revision: number;
}>;
type Entry = {
  id: string;
  side: string;
  node: string;
  state: string;
  context: PairingContext;
  transcript: Transcript | null;
  grant: Grant | null;
  receipt: Receipt | null;
  revocation: Revocation | null;
  retiredAt: number | null;
  retirementKind: 'ordinary' | 'seal' | null;
  restoreRetirementPending: boolean;
  revision: number;
};

/** Exact selected grant. Only this registry can construct one from a stored
 * selection; the delivery key and journal placement are distinct identities. */
class SelectedBinding {
  readonly #grant: string;
  readonly #db: Database;
  readonly id: string;
  readonly server: string;
  readonly revision: number;
  readonly fingerprint: string;
  readonly node: string;
  readonly nodeIncarnation: string;
  readonly inbound: Readonly<
    { peer: string; source: string; incarnation: string }
  >;

  constructor(
    readonly side: 'home' | 'facade',
    grant: Grant,
    db: Database,
  ) {
    const { context, incarnation } = grant.body.transcript.body;
    const peer = side === 'home' ? context.node : 'home';
    this.id = context.id;
    this.server = context.server;
    this.revision = grant.body.revision;
    this.node = context.node;
    this.nodeIncarnation = incarnation;
    this.#db = db;
    this.#grant = canonicalJson(grant);
    this.fingerprint = hash(grant);
    this.inbound = Object.freeze({
      peer,
      source: peer,
      incarnation: side === 'home' ? incarnation : context.id,
    });
    Object.freeze(this);
  }

  async matches(
    conn: Conn,
    policy: 'exact' | 'legacy-grant',
  ): Promise<boolean> {
    const [row] = await conn.query(
      'SELECT state,revision,grant_json FROM facade_pairings WHERE id=? AND side=?',
      [this.id, this.side],
    );
    return row?.state === 'paired' && row.grant_json === this.#grant &&
      (policy === 'legacy-grant' || Number(row.revision) === this.revision);
  }

  verificationCheck(): CommitCheck {
    return verificationFence(this.#db);
  }
}
export type { SelectedBinding };

function refused(message: string, status = 403): never {
  throw new LinkError('LINK_ENROLLMENT_REFUSED', message, status);
}
function collision(): never {
  throw new LinkError('LINK_DIVERGED', 'enrollment transcript collision');
}
function hash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}
function equal(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function requiresRestoreSeal(context: PairingContext) {
  return context.required.some((capability) =>
    equal(capability, RESTORE_SEAL_CAPABILITY)
  );
}
function sameDigest(left: string, right: string): boolean {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Admin and link hold different Pairings instances for the same DB. Revoke
// also aborts a transfer waiting on the handshake or response, without a tx.
const tlsTransfers = new Map<string, Set<AbortController>>();
const tlsTransferId = (db: Database, pairing: string) =>
  `${db.path}\0${pairing}`;
function fenceTlsTransfers(db: Database, pairing: string) {
  for (const transfer of tlsTransfers.get(tlsTransferId(db, pairing)) ?? []) {
    transfer.abort(
      new LinkError(
        'TLS_AUTHORITY_CHANGED',
        'managed TLS binding is not active',
        403,
      ),
    );
  }
}
function pinOf(value: unknown): string {
  const pin = text(value);
  if (!/^[a-f0-9]{64}$/.test(pin)) refused('invalid SPKI SHA-256 pin', 400);
  return pin;
}
function keyOf(value: unknown): PublicKey {
  const row = object(value);
  const keyId = text(row.keyId);
  if (!/^ed25519:[A-Za-z0-9_]+$/.test(keyId)) {
    refused('invalid signing key ID', 400);
  }
  const publicKey = text(row.publicKey);
  try {
    matrixBase64(publicKey, 32);
  } catch {
    refused('invalid public key', 400);
  }
  return { keyId, publicKey };
}
function contextOf(
  value: unknown,
  supported: readonly Capability[],
): PairingContext {
  const row = object(value);
  const server = text(row.server);
  const version = negotiate(row, server, supported);
  let url: URL;
  try {
    url = new URL(text(row.url));
  } catch {
    refused('pairing requires an HTTPS origin', 400);
  }
  if (
    url.protocol !== 'https:' || url.username || url.password || url.search ||
    url.hash || url.pathname !== '/'
  ) {
    refused('pairing requires an HTTPS origin', 400);
  }
  const secretHash = text(row.secretHash);
  if (!/^[a-f0-9]{64}$/.test(secretHash)) {
    refused('invalid credential digest', 400);
  }
  return {
    id: text(row.id),
    server,
    node: nodeId(row.node),
    url: url.origin,
    home: keyOf(row.home),
    homePin: pinOf(row.homePin),
    facadePin: pinOf(row.facadePin),
    expires: integer(row.expires, 1),
    protocol: version.protocol,
    required: version.required,
    secretHash,
  };
}
function signedOf<T>(raw: unknown, body: (value: unknown) => T): Signed<T> {
  const row = object(raw);
  const signature = text(row.signature);
  try {
    matrixBase64(signature, 64);
  } catch {
    refused('invalid enrollment signature');
  }
  return { body: body(row.body), signature };
}
function transcriptOf(
  raw: unknown,
  supported: readonly Capability[],
): Transcript {
  return signedOf(raw, (value) => {
    const row = object(value);
    if (row.kind !== 'facade-enrollment-transcript') {
      refused('wrong transcript kind', 400);
    }
    const challenge = text(row.challenge);
    try {
      matrixBase64(challenge, 32);
    } catch {
      refused('invalid challenge', 400);
    }
    return {
      kind: 'facade-enrollment-transcript',
      context: contextOf(row.context, supported),
      incarnation: text(row.incarnation),
      key: keyOf(row.key),
      challenge,
    };
  });
}
function grantOf(raw: unknown, supported: readonly Capability[]): Grant {
  return signedOf(raw, (value) => {
    const row = object(value);
    if (row.kind !== 'facade-enrollment-grant') {
      refused('wrong grant kind', 400);
    }
    return {
      kind: 'facade-enrollment-grant',
      transcript: transcriptOf(row.transcript, supported),
      revision: integer(row.revision, 1),
    };
  });
}
async function sign<T>(signer: Signer, body: T): Promise<Signed<T>> {
  return { body, signature: await signer.sign(canonicalJson(body)) };
}
async function verify<T>(value: Signed<T>, key: PublicKey): Promise<void> {
  const publicKey = await importPublicKeyFromRaw(
    matrixBase64(key.publicKey, 32),
  );
  if (
    !await crypto.subtle.verify(
      'Ed25519',
      publicKey,
      matrixBase64(value.signature, 64),
      new TextEncoder().encode(canonicalJson(value.body)),
    )
  ) {
    refused('invalid enrollment signature');
  }
}
async function entry(conn: Pick<Conn, 'query'>, id: string): Promise<Entry> {
  const rows = await conn.query('SELECT * FROM facade_pairings WHERE id=?', [
    id,
  ]);
  if (rows.length !== 1) refused('unknown pairing', 401);
  return entryFromRow(rows[0]);
}
function entryFromRow(row: Record<string, unknown>): Entry {
  const parsed = <T>(value: unknown): T | null =>
    value === null ? null : JSON.parse(String(value));
  return {
    id: String(row.id),
    side: String(row.side),
    node: String(row.node),
    state: String(row.state),
    context: JSON.parse(String(row.context_json)),
    revision: Number(row.revision),
    transcript: parsed<Transcript>(row.transcript_json),
    grant: parsed<Grant>(row.grant_json),
    receipt: parsed<Receipt>(row.receipt_json),
    revocation: parsed<Revocation>(row.revocation_json),
    retiredAt: row.retired_ms == null ? null : integer(Number(row.retired_ms)),
    retirementKind: row.retirement_kind === 'ordinary' ||
        row.retirement_kind === 'seal'
      ? row.retirement_kind
      : null,
    restoreRetirementPending: Number(row.restore_retirement_pending) === 1,
  };
}

/** A deferred key retirement is not a session retirement. A new paired grant
 * for the same incarnation (same-store re-enrollment) is still a live owner. */
export async function retiredFacadeIncarnations(
  db: Pick<Conn, 'query'>,
  server: string,
) {
  const rows = await db.query(
    `SELECT DISTINCT p.node,json_extract(p.transcript_json,'$.body.incarnation') AS incarnation
       FROM facade_pairings p WHERE p.side='home' AND p.state='revoked'
         AND json_extract(p.context_json,'$.server')=? AND p.receipt_json IS NOT NULL
         AND p.retired_ms IS NOT NULL AND p.retirement_kind IN ('seal','ordinary')
         AND NOT EXISTS (SELECT 1 FROM facade_pairings live
           WHERE live.side='home' AND live.state='paired' AND live.node=p.node
             AND json_extract(live.context_json,'$.server')=?
             AND json_extract(live.transcript_json,'$.body.incarnation')=
               json_extract(p.transcript_json,'$.body.incarnation'))`,
    [server, server],
  );
  const retired = new Map<string, Set<string>>();
  for (const { node, incarnation } of rows) {
    if (typeof node !== 'string' || typeof incarnation !== 'string') continue;
    const incarnations = retired.get(node) ?? new Set<string>();
    incarnations.add(incarnation);
    retired.set(node, incarnations);
  }
  return retired;
}

/** An archive can prove its historic binding without loading a signing key or
 * constructing the mutable pairing registry. It is not a SelectedBinding. */
export async function archivedFacadeBinding(
  db: Pick<Conn, 'query'>,
  server: string,
): Promise<{ grant: Grant; fingerprint: string }> {
  const rows = await db.query(
    "SELECT * FROM facade_pairings WHERE side='facade' AND state='paired'",
  );
  const [node] = await db.query(
    'SELECT server_name,node_id,incarnation,key_id,public_key FROM facade_node WHERE singleton=1',
  );
  if (rows.length !== 1 || !node || node.server_name !== server) {
    refused('archive does not have one enrolled facade identity');
  }
  const row = entryFromRow(rows[0]);
  if (!row.grant || !row.receipt || !row.transcript) {
    refused('corrupt archived authority');
  }
  const grant = grantOf(row.grant, LINK_SUPPORTED);
  const { transcript, revision } = grant.body;
  const { context, key, incarnation } = transcript.body;
  if (
    !equal(transcript, row.transcript) || !equal(context, row.context) ||
    context.server !== server || context.id !== row.id ||
    context.node !== row.node || context.node !== node.node_id ||
    key.keyId !== node.key_id || key.publicKey !== node.public_key ||
    incarnation !== node.incarnation || revision !== row.revision ||
    row.receipt.body.pairing !== context.id ||
    row.receipt.body.grantHash !== hash(grant)
  ) refused('archived authority does not match local identity');
  await verify(transcript, key);
  await verify(grant, context.home);
  await verify(row.receipt, key);
  return { grant, fingerprint: hash(grant) };
}
function live(row: Entry, side: string, now?: number): void {
  if (row.side !== side) refused('wrong enrollment role');
  if (row.state === 'revoked') refused('pairing revoked');
  if (now !== undefined && row.context.expires <= now) {
    refused('pairing expired', 401);
  }
}
async function nextRevision(conn: Conn): Promise<number> {
  await conn.execute(
    'UPDATE facade_control SET revision=revision+1 WHERE singleton=1',
  );
  const [row] = await conn.query(
    'SELECT revision FROM facade_control WHERE singleton=1',
  );
  return integer(Number(row.revision), 1);
}

export class Pairings {
  /** Resolve the ordinary home export destination without widening it to a
   * newer grant for the same node slot. */
  static async captureHomeExportBinding(
    db: Database,
    peer: string,
    id: string,
  ): Promise<SelectedBinding> {
    const [row] = await db.query('SELECT * FROM facade_pairings WHERE id=?', [
      id,
    ]);
    if (row?.side !== 'home' || row.node !== peer || row.state !== 'paired') {
      throw new LinkError(
        'LINK_UNPAIRED',
        'export requires active pairing',
        403,
      );
    }
    const grant = entryFromRow(row).grant;
    if (!grant || grant.body.revision !== Number(row.revision)) {
      throw new LinkError('LINK_UNPAIRED', 'export requires active grant', 403);
    }
    return new SelectedBinding('home', grant, db);
  }

  private readonly key: PublicKey;
  constructor(
    private readonly db: Database,
    private readonly signer: Signer,
    publicKey: string,
    private readonly pin: string,
    private readonly node?: NodeIdentity,
    private readonly supported: readonly Capability[] = LINK_SUPPORTED,
    private readonly retiring?: (
      pairing: string,
    ) => (revoked: boolean) => void | Promise<void>,
  ) {
    this.key = keyOf({ keyId: signer.keyId, publicKey });
    pinOf(pin);
  }

  async create(input: {
    node: string;
    url: string;
    facadePin: string;
    expires: number;
    required: Capability[];
  }, now = Date.now()): Promise<PairingBundle> {
    if (this.node) refused('facade cannot create home pairings');
    const secret = b64encodeStd(crypto.getRandomValues(new Uint8Array(32)));
    const context = contextOf({
      ...input,
      id: crypto.randomUUID(),
      server: this.signer.serverName,
      home: this.key,
      homePin: this.pin,
      protocol: LINK_VERSION,
      secretHash: hash(secret),
    }, this.supported);
    if (context.expires <= now) refused('pairing expired', 401);
    await this.db.tx(async (conn) => {
      const [existing] = await conn.query(
        "SELECT state FROM facade_pairings WHERE node=? AND (state<>'revoked' OR revocation_json IS NULL) ORDER BY (state='revoked') LIMIT 1",
        [context.node],
      );
      if (existing?.state === 'revoked') {
        refused('node awaits signed retirement', 409);
      }
      if (existing) refused('node already has a pairing', 409);
      const [count] = await conn.query(
        "SELECT COUNT(DISTINCT node) AS nodes FROM facade_pairings WHERE side='home' AND state<>'revoked'",
      );
      if (Number(count?.nodes ?? 0) >= MAX_FACADE_NODES) {
        throw new LinkError(
          'LINK_LIMIT_EXCEEDED',
          `at most ${MAX_FACADE_NODES} active facades are supported`,
          400,
        );
      }
      await conn.execute(
        "INSERT INTO facade_pairings(id,side,node,state,context_json) VALUES(?,'home',?,'pending',?)",
        [context.id, context.node, canonicalJson(context)],
      );
    });
    const { secretHash: _, ...publicContext } = context;
    return { ...publicContext, secret };
  }

  async accept(raw: unknown, now = Date.now()): Promise<void> {
    if (!this.node) refused('home cannot accept facade enrollment');
    const row = object(raw);
    const secret = text(row.secret);
    const context = contextOf(
      { ...row, secretHash: hash(secret) },
      this.supported,
    );
    if (
      context.server !== this.node.server || context.node !== this.node.node ||
      !sameDigest(context.facadePin, this.pin)
    ) refused('pairing does not match this node');
    if (context.expires <= now) refused('pairing expired', 401);
    await this.db.tx(async (conn) => {
      const existing = await conn.query(
        'SELECT id,context_json,state FROM facade_pairings',
      );
      for (const old of existing) {
        const prior = JSON.parse(String(old.context_json)) as PairingContext;
        if (old.id === context.id) {
          if (!equal(prior, context)) collision();
          if (old.state === 'revoked') refused('pairing revoked');
          return;
        }
        if (
          !equal(prior.home, context.home) ||
          prior.homePin !== context.homePin || old.state !== 'revoked'
        ) {
          refused('facade is already bound to a home authority', 409);
        }
      }
      await conn.execute(
        "INSERT INTO facade_pairings(id,side,node,state,context_json) VALUES(?,'facade',?,'pending',?)",
        [context.id, context.node, canonicalJson(context)],
      );
    });
  }

  async challenge(
    id: string,
    secret: string,
    peerPin: string,
    now = Date.now(),
  ): Promise<Transcript> {
    if (!this.node) refused('home cannot issue facade challenge');
    const row = await entry(this.db, id);
    live(row, 'facade');
    if (
      !sameDigest(row.context.homePin, peerPin) ||
      !sameDigest(row.context.secretHash, hash(secret))
    ) {
      refused('wrong enrollment credential', 401);
    }
    live(row, 'facade', row.state === 'paired' ? undefined : now);
    if (row.transcript) return row.transcript;
    const transcript = await sign(this.signer, {
      kind: 'facade-enrollment-transcript' as const,
      context: row.context,
      incarnation: this.node.incarnation,
      key: this.key,
      challenge: b64encodeStd(crypto.getRandomValues(new Uint8Array(32))),
    });
    return await this.db.tx(async (conn) => {
      const current = await entry(conn, id);
      live(current, 'facade');
      if (current.transcript) return current.transcript;
      live(current, 'facade', now);
      await conn.execute(
        'UPDATE facade_pairings SET transcript_json=? WHERE id=?',
        [canonicalJson(transcript), id],
      );
      return transcript;
    });
  }

  async grant(id: string, raw: unknown, now = Date.now()): Promise<Grant> {
    if (this.node) refused('facade cannot grant home authority');
    const transcript = transcriptOf(raw, this.supported);
    const row = await entry(this.db, id);
    live(row, 'home');
    if (
      !equal(row.context, transcript.body.context) ||
      !equal(row.context.home, this.key)
    ) collision();
    await verify(transcript, transcript.body.key);
    const expectedPrefix = 'ed25519:' + row.node + '_';
    const expectedKeyId = expectedPrefix +
      createHash('sha256').update(
        matrixBase64(transcript.body.key.publicKey, 32),
      ).digest('hex');
    if (transcript.body.key.keyId !== expectedKeyId) {
      refused('facade key ID does not match node key');
    }
    const revision = await this.db.tx(async (conn) => {
      const current = await entry(conn, id);
      live(current, 'home');
      if (current.transcript && !equal(current.transcript, transcript)) {
        collision();
      }
      if (current.revision) return current.revision;
      live(current, 'home', now);
      const revision = await nextRevision(conn);
      await conn.execute(
        "UPDATE facade_pairings SET state='granting',transcript_json=?,revision=? WHERE id=?",
        [canonicalJson(transcript), revision, id],
      );
      return revision;
    });
    const grant = await sign(this.signer, {
      kind: 'facade-enrollment-grant' as const,
      transcript,
      revision,
    });
    return await this.db.tx(async (conn) => {
      const current = await entry(conn, id);
      live(current, 'home');
      if (current.grant) {
        if (!equal(current.grant, grant)) collision();
        return current.grant;
      }
      await conn.execute('UPDATE facade_pairings SET grant_json=? WHERE id=?', [
        canonicalJson(grant),
        id,
      ]);
      return grant;
    });
  }

  async complete(
    id: string,
    raw: unknown,
    peerPin: string,
    now = Date.now(),
  ): Promise<Receipt> {
    if (!this.node) refused('home cannot consume a facade grant');
    const grant = grantOf(raw, this.supported);
    const row = await entry(this.db, id);
    live(row, 'facade');
    if (!sameDigest(row.context.homePin, peerPin)) refused('wrong home pin');
    if (!row.transcript || !equal(row.transcript, grant.body.transcript)) {
      collision();
    }
    await verify(grant, row.context.home);
    if (
      !equal(grant.body.transcript.body.key, this.key) ||
      grant.body.transcript.body.incarnation !== this.node.incarnation
    ) {
      refused('grant is for another facade identity');
    }
    return await changeSigningAuthority(
      this.db,
      async (conn) => {
        const current = await entry(conn, id);
        live(current, 'facade');
        if (current.grant) {
          if (!equal(current.grant, grant) || !current.receipt) collision();
          return current.receipt;
        }
        live(current, 'facade', now);
        const [control] = await conn.query(
          'SELECT revision FROM facade_control WHERE singleton=1',
        );
        if (grant.body.revision <= Number(control.revision)) {
          refused('regressing control revision');
        }
        const negotiatedSeal = requiresRestoreSeal(current.context);
        const closed = await restoreLogIdentity(conn) === null
          ? undefined
          : await sealLocalRestore(conn, id);
        if (negotiatedSeal ? closed === undefined : closed?.manifest.length) {
          refused('local restore requires the negotiated seal');
        }
        const seal = negotiatedSeal ? closed : undefined;
        const receipt = await sign(this.signer, {
          kind: 'facade-enrollment-receipt' as const,
          pairing: id,
          grantHash: hash(grant),
          ...(seal === undefined ? {} : { seal }),
        });
        await conn.execute(
          'UPDATE facade_control SET revision=? WHERE singleton=1',
          [grant.body.revision],
        );
        await conn.execute(
          "UPDATE facade_pairings SET state='paired',grant_json=?,receipt_json=?,revision=? WHERE id=?",
          [
            canonicalJson(grant),
            canonicalJson(receipt),
            grant.body.revision,
            id,
          ],
        );
        publishAuthorityAtCommit(this.db, conn);
        return receipt;
      },
      (write) => restoreLogWriteTx(this.db, write),
    );
  }

  async confirm(id: string, raw: unknown, now = Date.now()): Promise<void> {
    if (this.node) refused('facade cannot confirm a home pairing');
    const receipt = signedOf(raw, (value) => {
      const body = object(value);
      if (body.kind !== 'facade-enrollment-receipt') {
        refused('wrong receipt kind');
      }
      return {
        kind: 'facade-enrollment-receipt' as const,
        pairing: text(body.pairing),
        grantHash: text(body.grantHash),
        ...(body.seal === undefined ? {} : { seal: restoreSealOf(body.seal) }),
      };
    });
    const row = await entry(this.db, id);
    live(row, 'home');
    if (
      !row.grant || receipt.body.pairing !== id ||
      receipt.body.grantHash !== hash(row.grant) ||
      requiresRestoreSeal(row.context) !== (receipt.body.seal !== undefined)
    ) collision();
    await verify(receipt, row.grant.body.transcript.body.key);
    async function confirmGrant(conn: Conn) {
      const current = await entry(conn, id);
      live(current, 'home');
      if (current.receipt) {
        if (!equal(current.receipt, receipt)) collision();
        return;
      }
      if (receipt.body.seal !== undefined) {
        await retireAtRestoreSeal(conn, current, receipt.body.seal, now);
      }
      // A sibling hello may have published this revision between grant and
      // confirmation. Never sign two different active sets at one revision.
      await conn.execute(`UPDATE facade_control SET revision=revision+1
        WHERE singleton=1 AND revision=(SELECT revision FROM facade_peer_roster WHERE singleton=1)`);
      await conn.execute(
        "UPDATE facade_pairings SET state='paired',receipt_json=? WHERE id=?",
        [canonicalJson(receipt), id],
      );
    }
    if (receipt.body.seal === undefined) await this.db.tx(confirmGrant);
    else await changeSigningAuthority(this.db, confirmGrant);
  }

  async active(): Promise<Grant> {
    if (!this.node) refused('home has no facade authority');
    // Selection and authority material belong to one committed read cut. A
    // later retirement must not replace only the selected row's revision.
    const rows = await this.db.query(
      "SELECT * FROM facade_pairings WHERE side='facade' AND state='paired'",
    );
    if (rows.length !== 1) {
      throw new LinkError('LINK_UNPAIRED', 'facade not enrolled', 503);
    }
    const row = entryFromRow(rows[0]);
    if (!row.grant || !row.receipt || !row.transcript) {
      refused('corrupt enrolled authority');
    }
    const grant = grantOf(row.grant, this.supported);
    if (
      !equal(grant.body.transcript, row.transcript) ||
      !equal(row.transcript.body.context, row.context) ||
      row.context.server !== this.node.server ||
      row.context.node !== this.node.node ||
      row.context.facadePin !== this.pin ||
      !equal(row.transcript.body.key, this.key) ||
      row.transcript.body.incarnation !== this.node.incarnation ||
      row.revision !== grant.body.revision
    ) {
      refused('enrolled authority does not match local identity');
    }
    await verify(row.transcript, this.key);
    await verify(grant, row.context.home);
    await verify(row.receipt, this.key);
    if (
      row.receipt.body.grantHash !== hash(grant) ||
      row.receipt.body.pairing !== row.id
    ) collision();
    return grant;
  }

  /** A read must capture its authority fence before observing the grant. */
  async captureSigningBinding(): Promise<{
    binding: SelectedBinding;
    check: CommitCheck;
  }> {
    const check = signingFence(this.db);
    return {
      binding: new SelectedBinding('facade', await this.active(), this.db),
      check,
    };
  }

  async captureReplicaBinding(pairing?: string): Promise<SelectedBinding> {
    if (!pairing) {
      return new SelectedBinding('facade', await this.active(), this.db);
    }
    const connection = await this.connection(pairing);
    if (!connection?.grant || connection.state !== 'paired') {
      throw new LinkError(
        'LINK_UNPAIRED',
        'replica requires paired source',
        403,
      );
    }
    return new SelectedBinding('home', connection.grant, this.db);
  }

  /** Called on the home server connection that will install the immutable
   * archive binding. Retirement establishes lineage, not archive admission. */
  async checkArchiveReplacement(
    conn: Conn,
    grant: Grant,
    replacement: string,
    forBinding = false,
  ) {
    const origin = grant.body.transcript.body;
    const prior = await entry(conn, origin.context.id);
    const fresh = await entry(conn, replacement);
    const current = fresh.grant?.body.transcript.body;
    const pending = forBinding && fresh.state === 'pending' &&
      requiresRestoreSeal(fresh.context) && current === undefined &&
      fresh.receipt === null;
    const paired = fresh.state === 'paired' && fresh.receipt !== null &&
      current !== undefined && fresh.revision > prior.revision &&
      current.incarnation !== origin.incarnation &&
      !equal(current.key, origin.key);
    if (
      this.node || prior.side !== 'home' || fresh.side !== 'home' ||
      prior.state !== 'revoked' || !prior.revocation || !prior.receipt ||
      !equal(prior.grant, grant) || !equal(origin.context.home, this.key) ||
      (!pending && !paired) ||
      !equal(fresh.context.home, this.key) ||
      fresh.context.node !== origin.context.node ||
      fresh.context.server !== origin.context.server
    ) refused('archive requires its signed retirement and fresh replacement');
    return {
      retired: prior.id,
      fingerprint: hash(grant),
      replacement,
    };
  }

  async confirmedRestoreSeal(conn: Conn, replacement: string) {
    const fresh = await entry(conn, replacement);
    live(fresh, 'home');
    return fresh.receipt?.body.seal;
  }

  async provesSealedLocal(
    conn: Conn,
    replacement: string,
    source: ArchiveClaim & { log: string },
    fact: LocalManifestEntry,
  ): Promise<boolean> {
    const seal = await this.confirmedRestoreSeal(conn, replacement);
    if (!seal) return false;
    if (seal.archive === source.archive) {
      const [bound] = await conn.query(
        'SELECT 1 FROM facade_restore_bindings WHERE replacement=? AND archive=? AND retired=? AND old_binding=?',
        [replacement, source.archive, source.retired, source.oldBinding],
      );
      return !!bound && matchesSealedLocal(seal, source, fact);
    }
    // An earlier confirmation can vouch for its original local suffix only
    // if both that replacement and its source are in this verified lineage.
    const candidates = await conn.query(
      `WITH lineage AS (
        SELECT archive,retired,old_binding FROM facade_restore_bindings WHERE replacement=?1
        UNION SELECT archive,retired,old_binding FROM facade_restore_inherited_bindings WHERE replacement=?1
       )
       SELECT DISTINCT prior.replacement FROM lineage carrier
       JOIN facade_restore_bindings prior ON prior.replacement=carrier.retired
       JOIN lineage source ON source.archive=prior.archive AND source.retired=prior.retired AND source.old_binding=prior.old_binding
       WHERE prior.archive=?2 AND prior.retired=?3 AND prior.old_binding=?4`,
      [replacement, source.archive, source.retired, source.oldBinding],
    );
    for (const candidate of candidates) {
      const prior = await entry(conn, String(candidate.replacement));
      const earlier = prior.receipt?.body.seal;
      if (
        prior.side === 'home' && prior.state === 'revoked' && earlier &&
        matchesSealedLocal(earlier, source, fact)
      ) return true;
    }
    return false;
  }

  /** Separate old signing material from proof of a retained operation. */
  async retiredReplayKey(
    conn: Conn,
    retired: string,
    fingerprint: string,
    replacement: string,
  ) {
    const prior = await entry(conn, retired);
    if (
      !prior.grant || hash(prior.grant) !== fingerprint ||
      prior.retiredAt === null || prior.retirementKind === null
    ) refused('retained grant differs');
    await this.checkArchiveReplacement(conn, prior.grant, replacement);
    return {
      ...prior.grant.body.transcript.body.key,
      retiredAt: prior.retiredAt,
      retirementKind: prior.retirementKind,
    };
  }

  revoke(id: string, now = Date.now()): Promise<Revocation> {
    return this.revokeGrant(id, integer(now));
  }

  async revokeMany(
    ids: readonly string[],
    now = Date.now(),
  ): Promise<Revocation[]> {
    if (this.node) refused('facade cannot revoke home authority');
    const selected = [...new Set(ids.map((id) => text(id)))];
    const cutoff = integer(now);
    if (!selected.length) return [];
    const reserved = await changeSigningAuthority(
      this.db,
      async (conn) => {
        const currents: Entry[] = [];
        for (const id of selected) {
          const current = await entry(conn, id);
          if (current.side !== 'home') refused('wrong enrollment role');
          currents.push(current);
        }
        const pendingRestore = new Set<string>();
        for (const current of currents) {
          if (current.state !== 'revoked') {
            fenceTlsTransfers(this.db, current.id);
          } else if (
            current.restoreRetirementPending &&
            !await hasActiveRestoreReplacement(conn, current.id)
          ) pendingRestore.add(current.id);
        }
        const changed = currents.some((current) =>
          current.state !== 'revoked' || pendingRestore.has(current.id)
        );
        const revision = changed ? await nextRevision(conn) : null;
        const result: Entry[] = [];
        for (const current of currents) {
          if (current.state === 'revoked') {
            if (pendingRestore.has(current.id)) {
              await retirePendingRestoreKey(conn, current, cutoff, false);
            }
            result.push(current);
            continue;
          }
          await conn.execute(
            "UPDATE facade_pairings SET state='revoked',revision=?,retired_ms=?,retirement_kind='ordinary',restore_retirement_pending=0 WHERE id=?",
            [revision, cutoff, current.id],
          );
          await closeAbandonedReplacement(conn, current, cutoff, false);
          result.push({ ...current, revision: revision! });
        }
        return result;
      },
    );
    return await Promise.all(
      reserved.map((current) => this.publishRevocation(current)),
    );
  }

  revokeForRestore(id: string): Promise<Revocation> {
    return this.revokeGrant(id, null);
  }

  /** A link retry can recover an unpublished signature, not change authority. */
  async revocationForDelivery(id: string): Promise<Revocation> {
    const current = await entry(this.db, id);
    if (this.node || current.side !== 'home' || current.state !== 'revoked') {
      refused('link delivery requires a revoked home grant');
    }
    return await this.publishRevocation(current);
  }

  private async revokeGrant(
    id: string,
    retireAt: number | null,
  ): Promise<Revocation> {
    if (this.node) refused('facade cannot revoke home authority');
    const reserved = await changeSigningAuthority(
      this.db,
      async (conn) => {
        const current = await entry(conn, id);
        if (current.side !== 'home') refused('wrong enrollment role');
        if (current.state === 'revoked') {
          if (
            retireAt !== null && current.restoreRetirementPending &&
            !await hasActiveRestoreReplacement(conn, id)
          ) {
            await retirePendingRestoreKey(conn, current, retireAt);
          }
          return current;
        }
        if (
          retireAt === null && (current.state !== 'paired' || !current.receipt)
        ) {
          refused('restore requires an enrolled facade');
        }
        fenceTlsTransfers(this.db, id);
        const revision = await nextRevision(conn);
        await conn.execute(
          "UPDATE facade_pairings SET state='revoked',revision=?,retired_ms=?,retirement_kind=?,restore_retirement_pending=? WHERE id=?",
          [
            revision,
            retireAt,
            retireAt === null ? null : 'ordinary',
            retireAt === null ? 1 : 0,
            id,
          ],
        );
        if (retireAt !== null) {
          await closeAbandonedReplacement(conn, current, retireAt);
        }
        return { ...current, revision };
      },
    );
    return await this.publishRevocation(reserved);
  }

  private async publishRevocation(reserved: Entry): Promise<Revocation> {
    if (reserved.revocation) return reserved.revocation;
    const revocation = await sign(this.signer, {
      kind: 'facade-enrollment-revocation' as const,
      server: this.signer.serverName,
      node: reserved.node,
      pairing: reserved.id,
      revision: reserved.revision,
    });
    await this.db.execute(
      'UPDATE facade_pairings SET revocation_json=? WHERE id=?',
      [canonicalJson(revocation), reserved.id],
    );
    return revocation;
  }

  async retire(raw: unknown, peerPin: string): Promise<void> {
    if (!this.node) refused('home cannot receive facade revocation');
    const revocation = signedOf(raw, (value) => {
      const row = object(value);
      if (row.kind !== 'facade-enrollment-revocation') {
        refused('wrong revocation kind');
      }
      return {
        kind: 'facade-enrollment-revocation' as const,
        server: text(row.server),
        node: nodeId(row.node),
        pairing: text(row.pairing),
        revision: integer(row.revision, 1),
      };
    });
    const row = await entry(this.db, revocation.body.pairing);
    if (
      row.side !== 'facade' || !sameDigest(row.context.homePin, peerPin) ||
      revocation.body.server !== this.node.server ||
      revocation.body.node !== this.node.node
    ) refused('wrong revocation authority');
    await verify(revocation, row.context.home);
    let finish: ReturnType<NonNullable<typeof this.retiring>> | undefined;
    try {
      await changeSigningAuthority(this.db, async (conn) => {
        const current = await entry(conn, row.id);
        if (current.revocation) {
          if (!equal(current.revocation, revocation)) collision();
          return;
        }
        const [control] = await conn.query(
          'SELECT revision FROM facade_control WHERE singleton=1',
        );
        if (revocation.body.revision <= Number(control.revision)) {
          refused('regressing control revision');
        }
        // Fence before the first mutation, once across native write retries.
        fenceTlsTransfers(this.db, row.id);
        finish ??= this.retiring?.(row.id);
        await conn.execute(
          'UPDATE facade_control SET revision=? WHERE singleton=1',
          [revocation.body.revision],
        );
        await conn.execute(
          "UPDATE facade_pairings SET state='revoked',revision=?,revocation_json=? WHERE id=?",
          [revocation.body.revision, canonicalJson(revocation), row.id],
        );
        publishAuthorityAtCommit(this.db, conn);
      });
    } catch (error) {
      try {
        await finish?.(false);
      } catch (recovery) {
        throw new AggregateError([error, recovery], 'facade retirement failed');
      }
      throw error;
    }
    await finish?.(true);
  }

  async status(): Promise<
    { id: string; node: string; state: string; revision: number }[]
  > {
    return await pairingStatus(this.db);
  }

  /** TLS admission trusts only an authority explicitly accepted by local admin.
   * Retired bindings still admit their own signed revocation retry; each route
   * separately checks its required pending/active authority before mutation. */
  async allowsHome(peerPin: string): Promise<boolean> {
    if (!this.node) return false;
    const rows = await this.db.query(
      "SELECT context_json FROM facade_pairings WHERE side='facade'",
    );
    return rows.some((row) => {
      const context = contextOf(
        JSON.parse(String(row.context_json)),
        this.supported,
      );
      return context.server === this.node!.server &&
        context.node === this.node!.node &&
        sameDigest(context.facadePin, this.pin) &&
        sameDigest(context.homePin, peerPin);
    });
  }

  /** Narrow, credential-free home connection contract. The transport never
   * reads registry tables or chooses a peer from public request data. */
  async connection(id: string): Promise<{
    context: PairingContext;
    state: string;
    grant: Grant | null;
    transcript: Transcript | null;
    restoreRetirementPending: boolean;
  }> {
    if (this.node) refused('facade cannot initiate a link');
    const row = await entry(this.db, id);
    const context = contextOf(row.context, this.supported);
    if (
      row.side !== 'home' || !equal(context.home, this.key) ||
      !sameDigest(context.homePin, this.pin)
    ) {
      refused('link configuration does not match home authority');
    }
    return {
      context,
      state: row.state,
      grant: row.grant,
      transcript: row.transcript,
      restoreRetirementPending: row.restoreRetirementPending,
    };
  }

  async authorizedHome(id: string, peerPin: string): Promise<Grant> {
    return (await this.captureAuthorizedHome(id, peerPin)).grant;
  }

  async captureAuthorizedHome(id: string, peerPin: string): Promise<{
    binding: SelectedBinding;
    grant: Grant;
  }> {
    const grant = await this.active().catch((error) => {
      if (error instanceof LinkError && error.code === 'LINK_UNPAIRED') {
        refused('link requires completed enrollment');
      }
      throw error;
    });
    const context = grant.body.transcript.body.context;
    if (!sameDigest(context.homePin, peerPin)) {
      refused('link requires completed enrollment');
    }
    if (context.id !== id) {
      refused('wrong active pairing');
    }
    return { binding: new SelectedBinding('facade', grant, this.db), grant };
  }

  /** Commit material against the exact locally retained enrollment grant. An
   * authority change and a TLS write cannot both cross this commit fence. */
  async withTlsGrant<T>(
    grant: Grant,
    work: (conn: Conn) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const admit = verificationFence(this.db);
    const { context } = grant.body.transcript.body;
    return await this.db.tx(async (conn) => {
      const row = await entry(conn, context.id);
      if (
        row.state !== 'paired' ||
        row.side !== (this.node ? 'facade' : 'home') ||
        row.revision !== grant.body.revision || !row.receipt ||
        !equal(row.grant, grant)
      ) {
        throw new LinkError(
          'TLS_AUTHORITY_CHANGED',
          'managed TLS binding is not active',
          403,
        );
      }
      return await work(conn);
    }, { admit, signal });
  }

  async tlsTransfer<T>(
    grant: Grant,
    transfer: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const id = tlsTransferId(this.db, grant.body.transcript.body.context.id);
    const active = tlsTransfers.get(id) ?? new Set<AbortController>();
    tlsTransfers.set(id, active);
    const controller = new AbortController();
    active.add(controller);
    const admitted = signal
      ? AbortSignal.any([controller.signal, signal])
      : controller.signal;
    try {
      await this.withTlsGrant(grant, () => Promise.resolve(), admitted);
      admitted.throwIfAborted();
      return await transfer(admitted);
    } finally {
      active.delete(controller);
      if (active.size === 0) tlsTransfers.delete(id);
    }
  }
}

async function hasActiveRestoreReplacement(conn: Conn, predecessor: string) {
  const [active] = await conn.query(
    `SELECT 1 FROM facade_restore_bindings b
     JOIN facade_pairings p ON p.id=b.replacement
     WHERE b.retired=? AND p.side='home' AND p.state IN ('pending','granting')
     LIMIT 1`,
    [predecessor],
  );
  return !!active;
}

async function retirePendingRestoreKey(
  conn: Conn,
  prior: Entry,
  cutoff: number,
  allocateRevision = true,
) {
  if (!prior.restoreRetirementPending) return;
  if (allocateRevision) await nextRevision(conn);
  await conn.execute(
    "UPDATE facade_pairings SET retired_ms=?,retirement_kind='ordinary',restore_retirement_pending=0 WHERE id=?",
    [cutoff, prior.id],
  );
}

async function closeAbandonedReplacement(
  conn: Conn,
  replacement: Entry,
  cutoff: number,
  allocateRevision = true,
) {
  // A confirmed seal is still proof for inherited replay after revocation.
  if (!requiresRestoreSeal(replacement.context) || replacement.receipt) return;
  const [binding] = await conn.query(
    'SELECT retired FROM facade_restore_bindings WHERE replacement=?',
    [replacement.id],
  );
  if (!binding) return;
  await retirePendingRestoreKey(
    conn,
    await entry(conn, String(binding.retired)),
    cutoff,
    allocateRevision,
  );
  await conn.execute(
    'DELETE FROM facade_restore_inherited_bindings WHERE replacement=?',
    [replacement.id],
  );
  await conn.execute(
    'DELETE FROM facade_restore_bindings WHERE replacement=?',
    [replacement.id],
  );
}

async function retireAtRestoreSeal(
  conn: Conn,
  fresh: Entry,
  seal: RestoreSeal,
  now: number,
) {
  const [binding] = await conn.query(
    'SELECT retired FROM facade_restore_bindings WHERE replacement=? AND archive=? AND old_binding=?',
    [fresh.id, seal.archive, seal.oldBinding],
  );
  if (!binding) refused('restore seal requires the bound archive');
  const prior = await entry(conn, String(binding.retired));
  const alreadyRetired = prior.retirementKind === 'ordinary' &&
    prior.retiredAt !== null && !prior.restoreRetirementPending;
  const retiresAtSeal = prior.restoreRetirementPending &&
    prior.retiredAt === null && prior.retirementKind === null;
  if (
    prior.side !== 'home' || prior.state !== 'revoked' || !prior.revocation ||
    !prior.grant || !prior.receipt || hash(prior.grant) !== seal.oldBinding ||
    (!alreadyRetired && !retiresAtSeal) ||
    prior.node !== fresh.node ||
    prior.context.server !== fresh.context.server ||
    !fresh.grant ||
    equal(
      fresh.grant.body.transcript.body.key,
      prior.grant.body.transcript.body.key,
    ) ||
    fresh.grant.body.transcript.body.incarnation ===
      prior.grant.body.transcript.body.incarnation ||
    fresh.revision <= prior.revision
  ) refused('restore seal retirement differs');
  await captureSealedLocalCustody(conn, fresh.id, prior.id, seal.manifest);
  if (alreadyRetired) return;
  await nextRevision(conn);
  await conn.execute(
    "UPDATE facade_pairings SET retired_ms=?,retirement_kind='seal',restore_retirement_pending=0 WHERE id=?",
    [
      integer(now),
      prior.id,
    ],
  );
}

function matchesSealedLocal(
  seal: RestoreSeal,
  source: ArchiveClaim & { log: string },
  fact: LocalManifestEntry,
) {
  return seal.archive === source.archive &&
    seal.oldBinding === source.oldBinding &&
    seal.log === source.log &&
    seal.manifest.some(function exactLocalFact(member) {
      return equal(member, fact);
    });
}

function pairingSummary(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    node: String(row.node),
    state: String(row.state),
    revision: Number(row.revision),
  };
}

/** Registry inspection does not require any signing or TLS credential. */
export async function pairingStatus(db: Database) {
  const rows = await db.query(
    'SELECT id,node,state,revision FROM facade_pairings ORDER BY id',
  );
  return rows.map(pairingSummary);
}

/** Use the same transcript and identity checks as roster publication. Keep
 * authority material out of the history projection, including old grants. */
export async function homeFleetRegistry(
  db: Database,
  conn: Conn,
  server: string,
) {
  const rows = await conn.query(
    "SELECT id,node,state,revision,retired_ms FROM facade_pairings WHERE side='home' ORDER BY id",
  );
  const pairings = rows.map((row) => ({
    ...pairingSummary(row),
    ...(row.retired_ms != null && { retiredAt: integer(row.retired_ms) }),
  }));
  const roster = pairings.some((pair) => pair.state === 'paired')
    ? await homePeerRoster(db, server, conn)
    : undefined;
  return { pairings, roster };
}

/** Public authority is read at one control cut, never from an endpoint's
 * configuration or a replica's independently chosen signing identity. A later
 * grant of the same node key supersedes its earlier prospective retirement. */
export async function homePublicKeys(
  db: Database,
  home: PublicKey & { server: string },
): Promise<
  { revision: number; keys: (PublicKey & { retiredAt: number | null })[] }
> {
  return await db.tx(async (conn) => {
    const [control] = await conn.query(
      'SELECT revision FROM facade_control WHERE singleton=1',
    );
    const rows = await conn.query(
      "SELECT context_json,transcript_json,state,retired_ms,restore_retirement_pending FROM facade_pairings WHERE side='home' AND transcript_json IS NOT NULL ORDER BY revision",
    );
    const keys = new Map<string, PublicKey & { retiredAt: number | null }>();
    for (const row of rows) {
      const context = JSON.parse(String(row.context_json)) as PairingContext;
      if (context.server !== home.server || !equal(context.home, keyOf(home))) {
        continue;
      }
      const transcript = JSON.parse(String(row.transcript_json)) as Transcript;
      const key = keyOf(transcript.body.key);
      if (
        row.state === 'granting' || row.state === 'paired' ||
        (row.state === 'revoked' &&
          Number(row.restore_retirement_pending) === 1)
      ) {
        keys.set(key.keyId, { ...key, retiredAt: null });
      } else if (row.state === 'revoked' && row.retired_ms !== null) {
        keys.set(key.keyId, {
          ...key,
          retiredAt: integer(Number(row.retired_ms)),
        });
      }
    }
    return {
      revision: integer(Number(control.revision)),
      keys: [...keys.values()],
    };
  });
}

/** Active facade reachability and signing identity at one authority cut. */
export async function homePeerRoster(
  db: Database,
  home: string | { server: string; keyId: string },
  transaction?: Conn,
): Promise<PeerRoster> {
  const server = typeof home === 'string' ? home : home.server;
  let homeKeyId = typeof home === 'string' ? '' : home.keyId;
  const read = async (conn: Conn): Promise<PeerRoster> => {
    const [control] = await conn.query(
      'SELECT revision FROM facade_control WHERE singleton=1',
    );
    const rows = await conn.query(
      "SELECT * FROM facade_pairings WHERE side='home' AND state='paired' ORDER BY node ASC,id ASC",
    );
    const peers: PeerRoster['peers'] = [];
    for (const row of rows) {
      const current = entryFromRow(row);
      const context = contextOf(current.context, LINK_SUPPORTED);
      if (context.server !== server) continue;
      if (!current.transcript || !current.grant || !current.receipt) {
        throw new LinkError(
          'LINK_IDENTITY_MISMATCH',
          'paired facade authority is incomplete',
          403,
        );
      }
      const transcript = transcriptOf(current.transcript, LINK_SUPPORTED);
      if (
        context.id !== current.id || context.node !== current.node ||
        transcript.body.context.id !== current.id ||
        transcript.body.context.node !== current.node
      ) {
        throw new LinkError(
          'LINK_IDENTITY_MISMATCH',
          'paired facade identity differs',
          403,
        );
      }
      if (homeKeyId && context.home.keyId !== homeKeyId) {
        throw new LinkError(
          'LINK_IDENTITY_MISMATCH',
          'paired home signing keys differ',
          403,
        );
      }
      homeKeyId = context.home.keyId;
      peers.push({
        node: current.node,
        pairing: current.id,
        incarnation: transcript.body.incarnation,
        url: context.url,
        pin: context.facadePin,
        signingKeyId: transcript.body.key.keyId,
        signingPublicKey: transcript.body.key.publicKey,
      });
    }
    if (!homeKeyId) {
      throw new LinkError(
        'LINK_UNPAIRED',
        'peer roster requires a home signing key',
        503,
      );
    }
    return {
      version: 1,
      server,
      revision: integer(Number(control.revision)),
      homeKeyId,
      peers,
    };
  };
  return transaction ? await read(transaction) : await db.tx(read);
}

export const RESTORE_KEY_RETIREMENT_SQL = `
ALTER TABLE facade_pairings ADD COLUMN restore_retirement_pending INTEGER NOT NULL DEFAULT 0
  CHECK(restore_retirement_pending IN (0,1));
`;

export const KEY_RETIREMENT_KIND_SQL = `
ALTER TABLE facade_pairings ADD COLUMN retirement_kind TEXT
  CHECK(retirement_kind IS NULL OR (retirement_kind IN ('ordinary','seal') AND retired_ms IS NOT NULL));
UPDATE facade_pairings SET retirement_kind='ordinary' WHERE retired_ms IS NOT NULL;
`;
