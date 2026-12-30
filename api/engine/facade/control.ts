// Home publishes complete co-signed authority. Facades serve it unchanged.
// Control effects and their journal result share the server transaction. Signing
// and signature verification happen outside that transaction.
import { canonicalJson } from '#engine/canonical.ts';
import { type CommitCheck, commitCheck } from '#engine/store/commit.ts';
import { createHash } from 'node:crypto';
import { config } from '#engine/config.ts';
import {
  type KeyDoc,
  type KeyStore,
  keyStore,
  ourKeyDocument,
  signWithSigner,
} from '#engine/federation/keys.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { federationPolicy } from '#engine/federation/policy.ts';
import { UpstreamError } from '#engine/net/upstream-error.ts';
import { keyDocument } from '#engine/federation/key-document.ts';
import type { Signer } from '#engine/room/signer.ts';
import {
  b64encodeStd,
  importPublicKeyFromRaw,
  matrixBase64,
  verifyJson,
} from '#engine/signing-primitives.js';
import type { Database } from '#engine/store/db.ts';
import { StoreError } from '#engine/store/ffi.ts';
import type { CapturedQuery } from '#engine/store/inspect.ts';
import type { Store } from '#engine/store/index.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import { appendRecord, type Journal } from './journal.ts';
import {
  archivedFacadeBinding,
  homePeerRoster,
  homePublicKeys,
  type Pairings,
} from './pairing.ts';
import { loadNode } from './identity.ts';
import {
  changeSigningAuthority,
  signingFence,
  verificationFence,
  VerificationUnavailable,
} from './signing-authority.ts';
import {
  integer,
  LinkError,
  type LinkRecord,
  object,
  type PeerRoster,
  peerRosterOf,
  type SignedPeerRoster,
  signedPeerRosterOf,
  type Stream,
  text,
} from './protocol.ts';

export type Roster = {
  server: string;
  revision: number;
  keys: { keyId: string; publicKey: string; retiredAt: number | null }[];
};

/** A staged roster may only append active keys. Any changed retirement makes
 * the last complete document stale and ineligible for serving or verification. */
export function isPureAdditiveStaging(
  published: Roster,
  target: Roster,
): boolean {
  if (
    published.server !== target.server ||
    published.revision >= target.revision
  ) return false;
  const targetKeys = new Map(target.keys.map((key) => [key.keyId, key]));
  const publishedIds = new Set(published.keys.map((key) => key.keyId));
  for (const key of published.keys) {
    const current = targetKeys.get(key.keyId);
    if (
      !current || current.publicKey !== key.publicKey ||
      current.retiredAt !== key.retiredAt
    ) return false;
  }
  return target.keys.every((key) =>
    publishedIds.has(key.keyId) || key.retiredAt === null
  );
}

type Control = {
  kind: 'key-roster';
  body: Roster;
  signature: string;
  document?: KeyDoc;
};

export type CollectKeySignature = (
  keyId: string,
  document: KeyDoc,
) => Promise<string>;

async function signatureValid(doc: KeyDoc, id: string, publicKey: string) {
  try {
    return await verifyJson(
      doc,
      doc.server_name,
      id,
      await importPublicKeyFromRaw(matrixBase64(publicKey, 32)),
    );
  } catch {
    return false;
  }
}

/** A complete document is the shared publication contract, not an endpoint's
 * interpretation of how many self-signatures a receiver happens to accept. */
async function completeDocument(raw: unknown, roster: Roster): Promise<KeyDoc> {
  const doc = keyDocument(raw);
  const active: KeyDoc['verify_keys'] = {};
  const retired: NonNullable<KeyDoc['old_verify_keys']> = {};
  for (const key of roster.keys) {
    if (key.retiredAt === null) active[key.keyId] = { key: key.publicKey };
    else retired[key.keyId] = { key: key.publicKey, expired_ts: key.retiredAt };
  }
  if (
    doc.server_name !== roster.server ||
    canonicalJson(doc.verify_keys) !== canonicalJson(active) ||
    canonicalJson(doc.old_verify_keys ?? {}) !== canonicalJson(retired)
  ) {
    throw new LinkError(
      'LINK_IDENTITY_MISMATCH',
      'document differs from approved roster',
      403,
    );
  }
  for (const [id, key] of Object.entries(active)) {
    if (!await signatureValid(doc, id, key.key)) {
      throw new LinkError(
        'LINK_IDENTITY_MISMATCH',
        'missing or invalid key document signature',
        403,
      );
    }
  }
  return doc;
}

async function homeRoster(
  db: Database,
  signer: Signer,
  publicKey: string,
): Promise<Roster> {
  const roster = await homePublicKeys(db, {
    server: signer.serverName,
    keyId: signer.keyId,
    publicKey,
  });
  return {
    server: signer.serverName,
    revision: roster.revision,
    keys: [{ keyId: signer.keyId, publicKey, retiredAt: null }, ...roster.keys]
      .sort((a, b) => a.keyId < b.keyId ? -1 : a.keyId > b.keyId ? 1 : 0),
  };
}

export async function savedPeerRoster(
  db: Database,
): Promise<SignedPeerRoster | null> {
  const [held] = await db.query(
    'SELECT revision,roster_json,signature FROM facade_peer_roster WHERE singleton=1',
  ).catch((error: unknown) => {
    // Server stores opened with only the legacy tenant schema have no facade
    // tables. Absence of this optional feature is not a roster, not an error.
    if (
      error instanceof StoreError &&
      error.message === 'Parse error: no such table: facade_peer_roster'
    ) return [];
    throw error;
  });
  if (!held) return null;
  const roster = peerRosterOf(JSON.parse(String(held.roster_json)));
  if (Number(held.revision) !== roster.revision) {
    throw new LinkError(
      'LINK_IDENTITY_MISMATCH',
      'saved peer roster revision differs',
      403,
    );
  }
  return signedPeerRosterOf({
    ...roster,
    signatures: {
      [roster.server]: { [roster.homeKeyId]: text(held.signature) },
    },
  });
}

/** Sign exactly the paired roster captured by the eventual write transaction. */
export async function publishPeerRoster(
  db: Database,
  signer: Signer,
  now = Date.now(),
): Promise<SignedPeerRoster> {
  const updated = integer(now);
  const home = { server: signer.serverName, keyId: signer.keyId };
  for (;;) {
    const roster = await homePeerRoster(db, home);
    const signed: SignedPeerRoster = { ...roster, signatures: {} };
    await signWithSigner(signed as unknown as Record<string, unknown>, signer);
    const outcome = await db.tx(async (conn) => {
      const current = await homePeerRoster(db, home, conn);
      if (canonicalJson(current) !== canonicalJson(roster)) return 'retry';
      const [held] = await conn.query(
        'SELECT revision FROM facade_peer_roster WHERE singleton=1',
      );
      if (held && Number(held.revision) > roster.revision) return 'held';
      await conn.execute(
        `INSERT INTO facade_peer_roster(singleton,revision,roster_json,signature,updated_ms)
         VALUES(1,?,?,?,?) ON CONFLICT(singleton) DO UPDATE SET
           revision=excluded.revision,roster_json=excluded.roster_json,
           signature=excluded.signature,updated_ms=excluded.updated_ms`,
        [
          roster.revision,
          canonicalJson(roster),
          signed.signatures[roster.server][roster.homeKeyId],
          updated,
        ],
      );
      return 'saved';
    });
    if (outcome === 'saved') return signedPeerRosterOf(signed);
    if (outcome === 'held') {
      const held = await savedPeerRoster(db);
      if (held) return held;
    }
  }
}

export async function verifyPeerRoster(
  raw: unknown,
  server: string,
  homeKeyId: string,
  homePublicKey: string,
): Promise<PeerRoster> {
  const signed = signedPeerRosterOf(raw);
  if (signed.server !== server || signed.homeKeyId !== homeKeyId) {
    throw new LinkError(
      'LINK_IDENTITY_MISMATCH',
      'peer roster identity differs',
      403,
    );
  }
  const publicKey = await importPublicKeyFromRaw(
    matrixBase64(homePublicKey, 32),
  );
  if (!await verifyJson(signed, server, homeKeyId, publicKey)) {
    throw new LinkError(
      'LINK_IDENTITY_MISMATCH',
      'invalid peer roster signature',
      403,
    );
  }
  return peerRosterOf(signed);
}

/** Both replicas authenticate their logical server against complete retained
 * home authority. Historical events use their validity floor, not today's
 * publication/signing deadline; other servers keep ordinary key acquisition. */
function approvedVerificationKeys(
  db: Database,
  signer: Signer,
  load: () => Promise<{ roster: Roster | null; document: string | null }>,
): KeyStore {
  const remote = keyStore(db, { signer });
  return {
    ...remote,
    getVerifyKey: async (name, keyId, floor, purpose, context) => {
      if (name !== signer.serverName) {
        return await remote.getVerifyKey(name, keyId, floor, purpose, context);
      }
      const unchanged = verificationFence(db);
      unchanged();
      const { roster, document: raw } = await load();
      unchanged();
      const pending = (reason: string): never => {
        // Optional evidence is a cache-only observation, not required admission.
        if (context?.discovery === 'cached') {
          throw new UpstreamError('validation', {
            phase: 'key-lookup',
            reason: 'local key unavailable without complete cached authority',
          });
        }
        throw new VerificationUnavailable(reason);
      };
      if (roster === null) {
        return pending('key roster not ready');
      }
      const key = roster.keys.find((key) =>
        key.keyId === keyId &&
        (key.retiredAt === null ||
          (purpose !== 'request' && floor <= key.retiredAt))
      );
      if (roster.server === name && key && raw === null) {
        return pending('key document not ready');
      }
      let document: KeyDoc | null = null;
      if (roster && raw !== null) {
        try {
          document = await completeDocument(JSON.parse(raw), roster);
        } catch {
          // An older partial publication confers no key authority.
        }
      }
      unchanged();
      if (
        roster.server !== name || !key || !document ||
        floor > document.valid_until_ts
      ) {
        throw new UpstreamError('validation', {
          phase: 'key-lookup',
          reason: 'local key unavailable for required purpose and validity',
        });
      }
      const publicKey = await importPublicKeyFromRaw(
        matrixBase64(key.publicKey, 32),
      );
      unchanged();
      return publicKey;
    },
  };
}

export function homeVerificationKeys(
  db: Database,
  signer: Signer,
  publicKey: string,
): KeyStore {
  return approvedVerificationKeys(db, signer, async () => {
    const roster = await homeRoster(db, signer, publicKey);
    // The durable enrollment roster, not configured peers, decides whether
    // ordinary home-only authority is sufficient. Never fall back for a
    // multi-key roster whose co-signed publication is missing or invalid.
    if (roster.keys.length === 1) {
      return {
        roster,
        document: canonicalJson(await ourKeyDocument(signer, publicKey)),
      };
    }
    const [held] = await db.query(
      'SELECT revision,roster_json,document_json FROM facade_key_roster WHERE singleton=1',
    );
    const retained = rosterAt(held, roster.revision);
    if (
      retained === null && held.roster_json !== null &&
      held.document_json !== null && Number(held.revision) < roster.revision
    ) {
      try {
        const staged = rosterOf(JSON.parse(String(held.roster_json)));
        if (
          Number(held.revision) === staged.revision &&
          isPureAdditiveStaging(staged, roster)
        ) {
          return { roster: staged, document: String(held.document_json) };
        }
      } catch {
        // An older incomplete publication remains pending, as before staging.
      }
    }
    if (
      retained !== null &&
      (Number(held.revision) !== roster.revision ||
        canonicalJson(retained) !== canonicalJson(roster))
    ) {
      throw new UpstreamError('validation', {
        phase: 'key-lookup',
        reason: 'local key roster differs from enrollment authority',
      });
    }
    return {
      roster: retained,
      document: held.document_json === null ? null : String(held.document_json),
    };
  });
}

/** Only this owner can create/refresh a publication. Network and crypto are
 * outside transactions; a changed home control cut discards the entire candidate.
 * Failed collection leaves the prior complete publication intact. */
export async function publishKeyDocument(
  db: Database,
  signer: Signer,
  publicKey: string,
  collect: CollectKeySignature,
  now = Date.now(),
  refreshFailed?: (error: unknown) => void,
): Promise<KeyDoc> {
  integer(now);
  for (;;) {
    const roster = await homeRoster(db, signer, publicKey);
    const encoded = canonicalJson(roster);
    const [held] = await db.query(
      'SELECT * FROM facade_key_roster WHERE singleton=1',
    );
    const days = config().facade.maxofflinedays;
    const horizon = days > 0 ? days * 86400000 : null;
    const cadence = (await federationPolicy(db)).keyvalidityhours * 3600000 / 2;
    const cached = held.document_json === null
      ? null
      : JSON.parse(String(held.document_json)) as KeyDoc;
    if (
      held.roster_json === encoded && cached && held.issued_ms !== null &&
      cached.valid_until_ts ===
        (horizon === null
          ? Number.MAX_SAFE_INTEGER
          : Number(held.issued_ms) + horizon) &&
      now <
        Number(held.issued_ms) +
          Math.min(cadence, horizon === null ? Infinity : horizon / 2)
    ) {
      return await completeDocument(cached, roster);
    }
    const doc: KeyDoc = {
      server_name: signer.serverName,
      verify_keys: {},
      old_verify_keys: {},
      valid_until_ts: horizon === null
        ? Number.MAX_SAFE_INTEGER
        : now + horizon,
      signatures: {},
    };
    integer(doc.valid_until_ts);
    for (const key of roster.keys) {
      if (key.retiredAt === null) {
        doc.verify_keys[key.keyId] = { key: key.publicKey };
      } else {doc.old_verify_keys![key.keyId] = {
          key: key.publicKey,
          expired_ts: key.retiredAt,
        };}
    }
    await signWithSigner(doc as unknown as Record<string, unknown>, signer);
    try {
      for (const key of roster.keys) {
        if (key.retiredAt === null && key.keyId !== signer.keyId) {
          // A collector cannot mutate the shared candidate or other signatures.
          doc.signatures[signer.serverName][key.keyId] = await collect(
            key.keyId,
            structuredClone(doc),
          );
        }
      }
      await completeDocument(doc, roster);
    } catch (error) {
      if (!refreshFailed) throw error;
      // A refresh attempt is not authority revocation. The public owner rechecks
      // the current control cut and expiry before any retained publication can
      // keep replication running; a changed roster or expired document refuses.
      const retained = await publishedKeyDocument(
        db,
        signer,
        publicKey,
        Math.max(now, Date.now()),
      );
      if (!retained) throw error;
      refreshFailed(error);
      return retained;
    }
    const saved = await writeRoster(db, () =>
      db.tx(async (conn) => {
        const [control] = await conn.query(
          'SELECT revision FROM facade_control WHERE singleton=1',
        );
        const [current] = await conn.query(
          'SELECT roster_json,document_json FROM facade_key_roster WHERE singleton=1',
        );
        if (
          Number(control.revision) !== roster.revision ||
          current.roster_json !== held.roster_json ||
          current.document_json !== held.document_json
        ) return false;
        await conn.execute(
          'UPDATE facade_key_roster SET revision=?,roster_json=?,document_json=?,issued_ms=? WHERE singleton=1',
          [roster.revision, encoded, canonicalJson(doc), now],
        );
        return true;
      }));
    if (saved) return doc;
  }
}

function onlyHomeSigns(roster: Roster, signer: Signer): boolean {
  return roster.keys.every((key) =>
    key.keyId === signer.keyId || key.retiredAt !== null
  );
}

/** Retirement no longer needs a peer signature. The existing home lifecycle
 * repairs this complete publication even when no retired link can reconnect. */
export async function refreshRetiredKeyDocument(
  db: Database,
  signer: Signer,
  publicKey: string,
): Promise<void> {
  const roster = await homeRoster(db, signer, publicKey);
  if (roster.keys.length > 1 && onlyHomeSigns(roster, signer)) {
    await publishedKeyDocument(db, signer, publicKey);
  }
}

/** A public read never starts network collection or publishes a partial roster. */
export async function publishedKeyDocument(
  db: Database,
  signer: Signer,
  publicKey: string,
  now = Date.now(),
): Promise<KeyDoc | null> {
  const roster = await homeRoster(db, signer, publicKey);
  if (roster.keys.length === 1) return null;
  if (onlyHomeSigns(roster, signer)) {
    return await publishKeyDocument(db, signer, publicKey, () => {
      throw new LinkError('LINK_UNAVAILABLE', 'unexpected active facade');
    });
  }
  const [held] = await db.query(
    'SELECT roster_json,document_json FROM facade_key_roster WHERE singleton=1',
  );
  if (held.document_json === null) {
    throw new MatrixError(
      503,
      'M_UNAVAILABLE',
      'co-signed key document not ready',
    );
  }
  if (held.roster_json !== canonicalJson(roster)) {
    let staged: Roster;
    let doc: KeyDoc;
    try {
      staged = rosterOf(JSON.parse(String(held.roster_json)));
      if (!isPureAdditiveStaging(staged, roster)) throw new Error('not staged');
      doc = await completeDocument(
        JSON.parse(String(held.document_json)),
        staged,
      );
    } catch {
      throw new MatrixError(
        503,
        'M_UNAVAILABLE',
        'co-signed key document not ready',
      );
    }
    if (now >= doc.valid_until_ts) {
      throw new MatrixError(503, 'M_UNAVAILABLE', 'key document expired');
    }
    return doc;
  }
  const doc = await completeDocument(
    JSON.parse(String(held.document_json)),
    roster,
  );
  if (now >= doc.valid_until_ts) {
    throw new MatrixError(503, 'M_UNAVAILABLE', 'key document expired');
  }
  return doc;
}

// HTTP, notices and control workers share one row even when their FacadeKeys
// instances differ. Queue its mutations at the file owner rather than making
// authenticated link progress compete for the store's bounded conflict retries.
const rosterWriters = new Map<string, Promise<void>>();

async function writeRoster<T>(
  db: Database,
  write: () => Promise<T>,
): Promise<T> {
  const previous = rosterWriters.get(db.path) ?? Promise.resolve();
  const run = previous.then(write);
  const settled = run.then(() => undefined, () => undefined);
  rosterWriters.set(db.path, settled);
  try {
    return await run;
  } finally {
    if (rosterWriters.get(db.path) === settled) rosterWriters.delete(db.path);
  }
}

// A retained roster belongs to a home control cut, not merely this node's key.
// Re-enrollment must not revive authority from an older grant at any consumer.
function rosterAt(
  held: Record<string, unknown>,
  revision: number,
): Roster | null {
  return held.roster_json === null || Number(held.revision) < revision
    ? null
    : rosterOf(JSON.parse(String(held.roster_json)));
}

function rosterOf(raw: unknown): Roster {
  const value = object(raw);
  if (!Array.isArray(value.keys)) {
    throw new LinkError('LINK_BAD_RECORD', 'missing key roster', 400);
  }
  const ids = new Set<string>();
  const keys = value.keys.map((raw) => {
    const key = object(raw);
    const keyId = text(key.keyId);
    if (!/^ed25519:[A-Za-z0-9_]+$/.test(keyId) || ids.has(keyId)) {
      throw new LinkError(
        'LINK_BAD_RECORD',
        'invalid or duplicate roster key',
        400,
      );
    }
    ids.add(keyId);
    const publicKey = b64encodeStd(matrixBase64(text(key.publicKey), 32));
    return {
      keyId,
      publicKey,
      retiredAt: key.retiredAt === null ? null : integer(key.retiredAt),
    };
  });
  return {
    server: text(value.server),
    revision: integer(value.revision, 1),
    keys,
  };
}

/** A control change racing signature preparation is retried at the new cut.
 * One immutable operation per revision is retained for each pairing stream. */
export async function exportKeyRoster(
  store: Store,
  tenant: Tenant,
  peer: string,
  pairing: string,
  collect?: CollectKeySignature,
  now = Date.now(),
  refreshFailed?: (error: unknown) => void,
): Promise<LinkRecord> {
  const db = await store.server();
  for (;;) {
    const document = await publishKeyDocument(
      db,
      tenant.signer(),
      tenant.publicB64,
      collect ?? (() => {
        throw new MatrixError(
          503,
          'M_UNAVAILABLE',
          'facade signature collector unavailable',
        );
      }),
      now,
      refreshFailed,
    );
    const body = await homeRoster(db, tenant.signer(), tenant.publicB64);
    await completeDocument(document, body);
    const payload: Control = {
      kind: 'key-roster',
      body,
      signature: await tenant.signer().sign(canonicalJson(body)),
      document,
    };
    const digest = createHash('sha256').update(canonicalJson(document)).digest(
      'hex',
    );
    const record = await db.tx(async (conn) => {
      const [control] = await conn.query(
        'SELECT revision FROM facade_control WHERE singleton=1',
      );
      if (Number(control.revision) !== body.revision) return null;
      const [binding] = await conn.query(
        "SELECT node,state FROM facade_pairings WHERE id=? AND side='home'",
        [pairing],
      );
      if (!binding || binding.node !== peer || binding.state !== 'paired') {
        throw new LinkError(
          'LINK_UNPAIRED',
          'key export requires active pairing',
          403,
        );
      }
      return await appendRecord(conn, peer, {
        source: 'home',
        incarnation: pairing,
        stream: 'control',
        type: 'control',
        version: 2,
        operationId: `key-document:${pairing}:${body.revision}:${digest}`,
        payload,
      });
    });
    if (record) return record;
  }
}

function checkSigningDeadline(deadline: number, now: number): void {
  if (now >= deadline) {
    throw new MatrixError(
      503,
      'M_UNAVAILABLE',
      'offline signing validity expired',
    );
  }
}

function signingPermit(
  signer: Signer,
  deadline: number,
  ...dependencies: CommitCheck[]
): Signer {
  const check = commitCheck(function validity() {
    checkSigningDeadline(deadline, Date.now());
  }, ...dependencies);
  return {
    serverName: signer.serverName,
    keyId: signer.keyId,
    admit: check,
    async sign(canonical) {
      check();
      const signature = await signer.sign(canonical);
      check();
      return signature;
    },
  };
}

/** The verified archive is immutable. It may confer a bounded signing permit
 * for local room authoring, never an active link grant or a fresh key document. */
export async function prepareArchivedSigner(
  db: CapturedQuery,
  server: string,
  binding: string,
): Promise<Signer> {
  const { grant, fingerprint } = await archivedFacadeBinding(db, server);
  if (binding !== fingerprint) {
    throw new MatrixError(
      503,
      'M_UNAVAILABLE',
      'archive signing binding differs',
    );
  }
  const { context, key } = grant.body.transcript.body;
  const [held] = await db.query(
    'SELECT revision,roster_json,document_json FROM facade_key_roster WHERE singleton=1',
  );
  const roster = held === undefined
    ? null
    : rosterAt(held, grant.body.revision);
  if (
    held === undefined || roster?.server !== server ||
    !roster.keys.some((entry) =>
      entry.keyId === context.home.keyId &&
      entry.publicKey === context.home.publicKey && entry.retiredAt === null
    )
  ) {
    throw new MatrixError(
      503,
      'M_UNAVAILABLE',
      'archived key roster is not ready',
    );
  }
  const document = await readSigningDocument(held, roster, key);
  checkSigningDeadline(document.valid_until_ts, Date.now());
  const node = await loadNode(db, server, context.node);
  checkSigningDeadline(document.valid_until_ts, Date.now());
  return signingPermit(node.signer(), document.valid_until_ts);
}

export class FacadeKeys {
  constructor(
    private readonly db: Database,
    private readonly signer: Signer,
    private readonly publicKey: string,
    private readonly pairings: Pairings,
  ) {}

  /** Bootstrap signatures do not depend on a previously published document.
   * Only the enrolled home can request them, and its own signature authenticates
   * the exact server, public-key maps and validity being approved. */
  async cosign(raw: unknown): Promise<string> {
    const grant = await this.pairings.active();
    const home = grant.body.transcript.body.context.home;
    const doc = keyDocument(raw);
    if (
      doc.server_name !== this.signer.serverName ||
      doc.verify_keys[home.keyId]?.key !== home.publicKey ||
      doc.verify_keys[this.signer.keyId]?.key !== this.publicKey ||
      doc.valid_until_ts <= Date.now() ||
      !await signatureValid(doc, home.keyId, home.publicKey)
    ) {
      throw new LinkError(
        'LINK_IDENTITY_MISMATCH',
        'key document lacks enrolled home authority',
        403,
      );
    }
    const copy = structuredClone(doc);
    await signWithSigner(
      copy as unknown as Record<string, unknown>,
      this.signer,
    );
    // Recheck the durable grant after asynchronous verification/signing.
    if (canonicalJson(await this.pairings.active()) !== canonicalJson(grant)) {
      throw new LinkError('LINK_UNPAIRED', 'key signing grant changed', 403);
    }
    return copy.signatures[this.signer.serverName][this.signer.keyId];
  }

  requestSigner(): Signer {
    return {
      serverName: this.signer.serverName,
      keyId: this.signer.keyId,
      prepare: () => this.prepareSigner(),
      sign: async (canonical) => {
        return await (await this.prepareSigner()).sign(canonical);
      },
    };
  }

  /** Capture outside room transactions. The resulting byte signer checks only
   * the approved deadline and process-local control fence, before and after crypto.
   * A changed authority discards an in-flight signature rather than publishing it. */
  async prepareSigner(): Promise<Signer> {
    const unchanged = signingFence(this.db);
    unchanged();
    const document = await this.document();
    unchanged();
    return signingPermit(this.signer, document.valid_until_ts, unchanged);
  }

  /** Local signatures use the home-approved roster, never a dial to the logical
   * server (which may resolve back here). Remote keys retain ordinary acquisition.
   * This feeds the shared event verifier and request authentication unchanged. */
  verificationKeys(): KeyStore {
    return approvedVerificationKeys(this.db, this.requestSigner(), async () => {
      const grant = await this.pairings.active();
      const [held] = await this.db.query(
        'SELECT revision,roster_json,document_json FROM facade_key_roster WHERE singleton=1',
      );
      return {
        roster: rosterAt(held, grant.body.revision),
        document: held.document_json === null
          ? null
          : String(held.document_json),
      };
    });
  }

  async contact(now = Date.now()): Promise<void> {
    integer(now);
    await writeRoster(this.db, () =>
      this.db.tx(async (conn) => {
        await conn.execute(
          'UPDATE facade_key_roster SET last_home_ms=MAX(COALESCE(last_home_ms,0),?) WHERE singleton=1',
          [now],
        );
      }));
  }

  async status() {
    const [held] = await this.db.query(
      'SELECT revision,roster_json,last_home_ms FROM facade_key_roster WHERE singleton=1',
    );
    let roster: Roster | null = null;
    try {
      roster = rosterAt(held, (await this.pairings.active()).body.revision);
    } catch (error) {
      if (!(error instanceof LinkError) || error.code !== 'LINK_UNPAIRED') {
        throw error;
      }
    }
    let ready = false;
    if (roster) {
      try {
        await this.document();
        ready = true;
      } catch (error) {
        if (!(error instanceof MatrixError) && !(error instanceof LinkError)) {
          throw error;
        }
      }
    }
    return {
      revision: Number(held.revision),
      ready,
      lastHome: held.last_home_ms === null ? null : Number(held.last_home_ms),
    };
  }

  async apply(journal: Journal, stream: Stream): Promise<boolean> {
    const record = await journal.next('home', stream);
    if (!record) return false;
    if (
      record.type !== 'control' || ![1, 2].includes(record.version) ||
      stream.stream !== 'control'
    ) {
      throw new LinkError('LINK_CAPABILITY_MISMATCH', 'not a control roster');
    }
    const grant = await this.pairings.active();
    const context = grant.body.transcript.body.context;
    if (record.source !== 'home' || record.incarnation !== context.id) {
      throw new LinkError(
        'LINK_IDENTITY_MISMATCH',
        'wrong control source',
        403,
      );
    }
    const raw = object(record.payload);
    if (raw.kind !== 'key-roster') {
      throw new LinkError('LINK_BAD_RECORD', 'unknown control operation', 400);
    }
    const body = rosterOf(raw.body);
    try {
      const key = await importPublicKeyFromRaw(
        matrixBase64(context.home.publicKey, 32),
      );
      if (
        !await crypto.subtle.verify(
          'Ed25519',
          key,
          matrixBase64(text(raw.signature), 64),
          new TextEncoder().encode(canonicalJson(body)),
        )
      ) {
        throw new Error('signature mismatch');
      }
    } catch {
      throw new LinkError(
        'LINK_IDENTITY_MISMATCH',
        'invalid home roster signature',
        403,
      );
    }
    const home = body.keys.find((key) => key.keyId === context.home.keyId);
    if (
      body.server !== context.server ||
      body.server !== this.signer.serverName ||
      body.revision < grant.body.revision ||
      home?.publicKey !== context.home.publicKey || home.retiredAt !== null
    ) {
      throw new LinkError(
        'LINK_IDENTITY_MISMATCH',
        'roster does not match home authority',
        403,
      );
    }
    const encoded = canonicalJson(body);
    const document = record.version === 2
      ? await completeDocument(raw.document, body)
      : null;
    return await writeRoster(
      this.db,
      () =>
        changeSigningAuthority(
          this.db,
          async (conn) => {
            const [binding] = await conn.query(
              "SELECT state,revision FROM facade_pairings WHERE id=? AND side='facade'",
              [context.id],
            );
            if (
              binding?.state !== 'paired' ||
              Number(binding.revision) !== grant.body.revision
            ) {
              throw new LinkError(
                'LINK_UNPAIRED',
                'control grant changed',
                403,
              );
            }
            const [held] = await conn.query(
              'SELECT revision,roster_json FROM facade_key_roster WHERE singleton=1',
            );
            if (
              Number(held.revision) > body.revision ||
              (Number(held.revision) === body.revision &&
                held.roster_json !== encoded)
            ) {
              throw new LinkError(
                'LINK_DIVERGED',
                'regressing or changed control revision',
              );
            }
            if (document || Number(held.revision) !== body.revision) {
              await conn.execute(
                'UPDATE facade_key_roster SET revision=?,roster_json=?,document_json=?,issued_ms=NULL WHERE singleton=1',
                [
                  body.revision,
                  encoded,
                  document ? canonicalJson(document) : null,
                ],
              );
            }
            return { revision: body.revision };
          },
          (write) =>
            journal.apply('home', stream, (conn, current) => {
              if (current.hash !== record.hash) {
                throw new LinkError('LINK_DIVERGED', 'control apply raced');
              }
              return write(conn);
            }),
        ),
    );
  }

  async document(now = Date.now()): Promise<KeyDoc> {
    integer(now);
    const grant = await this.pairings.active();
    const binding = grant.body.transcript.body.context.id;
    const held = await this.db.tx(async (conn) => {
      const [current] = await conn.query(
        "SELECT state,revision FROM facade_pairings WHERE id=? AND side='facade'",
        [binding],
      );
      if (
        current?.state !== 'paired' ||
        Number(current.revision) !== grant.body.revision
      ) {
        throw new MatrixError(
          503,
          'M_UNAVAILABLE',
          'facade grant is no longer active',
        );
      }
      return (await conn.query(
        'SELECT * FROM facade_key_roster WHERE singleton=1',
      ))[0];
    });
    const roster = rosterAt(held, grant.body.revision);
    const doc = await readSigningDocument(held, roster, {
      keyId: this.signer.keyId,
      publicKey: this.publicKey,
    });
    checkSigningDeadline(doc.valid_until_ts, now);
    return doc;
  }
}

async function readSigningDocument(
  held: Record<string, unknown>,
  roster: Roster | null,
  key: { keyId: string; publicKey: string },
): Promise<KeyDoc> {
  if (roster === null || held.document_json === null) {
    throw new MatrixError(503, 'M_UNAVAILABLE', 'key roster not ready');
  }
  const own = roster.keys.find((entry) => entry.keyId === key.keyId);
  if (own?.publicKey !== key.publicKey || own.retiredAt !== null) {
    throw new MatrixError(
      503,
      'M_UNAVAILABLE',
      'facade signing key is not approved',
    );
  }
  try {
    return await completeDocument(
      JSON.parse(String(held.document_json)),
      roster,
    );
  } catch (cause) {
    const failure = new MatrixError(
      503,
      'M_UNAVAILABLE',
      'co-signed key document not ready',
    );
    // JSON parser text can contain document bytes. Keep that detail behind
    // the established upstream disclosure boundary, not in the diagnostic.
    failure.cause = cause instanceof SyntaxError
      ? new UpstreamError('validation', {
        phase: 'key-document',
        reason: 'invalid retained key document JSON',
        cause,
      })
      : cause;
    throw failure;
  }
}
