// One delivery authority for the ordinary and sliding inbox consumers. Its
// epochs fence publication only; they are not Matrix or inbox positions.
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { Conn } from '#engine/store/db.ts';
import type { DeviceIdentity } from './devices.ts';
import { tenantAuthority } from './session-authority.ts';

export const ROAMING_INBOX_SQL = `
CREATE TABLE IF NOT EXISTS roaming_inbox_windows (
  scope TEXT NOT NULL, device TEXT NOT NULL, owner TEXT NOT NULL,
  epoch INTEGER NOT NULL, page TEXT NOT NULL,
  PRIMARY KEY(scope,device)
);
CREATE TABLE IF NOT EXISTS roaming_inbox_facts (
  pos INTEGER PRIMARY KEY, scope TEXT NOT NULL,
  fact TEXT NOT NULL, owner_revision INTEGER,
  published INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS roaming_inbox_export ON roaming_inbox_facts(scope,published,pos);
CREATE TABLE IF NOT EXISTS roaming_inbox_receipts (
  scope TEXT NOT NULL, device TEXT NOT NULL, receipt TEXT NOT NULL,
  targets TEXT NOT NULL, confirmed INTEGER NOT NULL DEFAULT 0,
  reuse TEXT, nonce TEXT,
  PRIMARY KEY(scope,device,receipt)
);
CREATE UNIQUE INDEX IF NOT EXISTS roaming_inbox_reuse ON roaming_inbox_receipts(scope,device,reuse)
  WHERE confirmed=0 AND reuse IS NOT NULL;
CREATE TABLE IF NOT EXISTS roaming_inbox_acks (
  device TEXT NOT NULL, target TEXT NOT NULL, PRIMARY KEY(device,target)
);
`;

export type InboxScope = {
  pairing: string;
  revision: number;
  localpart: string;
};
export type InboxFact =
  & { device: string }
  & (
    | { kind: 'request'; id: string }
    | { kind: 'release'; id: string; epoch: number; moved: boolean }
    | {
      kind: 'issued';
      receipt: string;
      targets: string[];
      portable: string[];
      epoch: number | null;
    }
    | { kind: 'confirmed'; receipt: string }
  );
export type InboxReceipt =
  | { kind: 'ordinary'; token: string }
  | { kind: 'sliding'; connection: string; token: string };
export type MintInboxToken<T> = (nonce: string) => {
  value: T;
  receipt: InboxReceipt;
};
export type InboxWindow = {
  scope: InboxScope;
  device: string;
  epoch: number | null;
  check(): void;
};
export type InboxAdmission =
  & ((
    device: DeviceIdentity,
    signal: AbortSignal | undefined,
  ) => Promise<InboxWindow | null>)
  & {
    selects(device: DeviceIdentity): boolean;
    inspect(
      conn: Conn,
      device: DeviceIdentity,
    ): Promise<InboxScope | null | false>;
  };

export const scopeKey = (s: InboxScope) =>
  canonicalJson([s.pairing, s.revision, s.localpart]);

export const receiptHash = (receipt: InboxReceipt) =>
  createHash('sha256').update(canonicalJson(receipt)).digest('hex');

/** Keep all non-nonce token fields, connection identity, and the exact
 * ordered page. Identical in-flight retries are one publication. */
export function inboxReuseKey(
  basis: InboxReceipt,
  epoch: number | null,
  targets: string[],
  portable: string[],
) {
  return createHash('sha256').update(canonicalJson([
    basis,
    epoch,
    targets,
    portable,
  ])).digest('hex');
}

export function inboxUnavailable(): never {
  throw new MatrixError(503, 'M_UNAVAILABLE', 'roaming inbox cut unavailable');
}

export async function inboxDevice(conn: Conn, device: DeviceIdentity) {
  const [row] = await conn.query(
    `SELECT a.incarnation FROM authority_devices a JOIN devices d
      ON a.localpart=d.localpart AND a.device_id=d.device_id AND a.generation=d.generation
      WHERE a.localpart=? AND a.device_id=? AND a.generation=?`,
    [device.localpart, device.deviceId, device.generation],
  );
  return row ? String(row.incarnation) : null;
}

async function state(conn: Conn, scope: string, device: string) {
  const [row] = await conn.query(
    'SELECT owner,epoch,page FROM roaming_inbox_windows WHERE scope=? AND device=?',
    [scope, device],
  );
  return row
    ? {
      owner: String(row.owner),
      epoch: Number(row.epoch),
      page: JSON.parse(String(row.page)) as string[],
    }
    : { owner: 'home', epoch: 0, page: [] as string[] };
}

async function save(
  conn: Conn,
  scope: string,
  device: string,
  owner: string,
  epoch: number,
  page: string[],
) {
  await conn.execute(
    `INSERT INTO roaming_inbox_windows VALUES(?,?,?,?,?) ON CONFLICT(scope,device)
      DO UPDATE SET owner=excluded.owner,epoch=excluded.epoch,page=excluded.page`,
    [scope, device, owner, epoch, canonicalJson(page)],
  );
}

const stagedScopes = new WeakMap<Conn, Map<string, InboxScope>>();

export function stagedInboxScopes(conn: Conn): readonly InboxScope[] {
  return [...(stagedScopes.get(conn)?.values() ?? [])];
}

async function emit(conn: Conn, scope: InboxScope, fact: InboxFact) {
  const key = scopeKey(scope);
  await conn.execute(
    'INSERT INTO roaming_inbox_facts(scope,fact) VALUES(?,?)',
    [key, canonicalJson(fact)],
  );
  let scopes = stagedScopes.get(conn);
  if (!scopes) stagedScopes.set(conn, scopes = new Map());
  scopes.set(key, scope);
}

export async function requestInbox(
  conn: Conn,
  s: InboxScope,
  device: string,
  id: string,
) {
  await emit(conn, s, { kind: 'request', device, id });
}

export async function inboxPermit(
  conn: Conn,
  s: InboxScope,
  device: string,
  epoch: number,
) {
  const current = await state(conn, scopeKey(s), device);
  if (
    current.epoch !== epoch ||
    current.owner !== (await tenantAuthority(conn))?.node
  ) inboxUnavailable();
  return current.epoch;
}

export function retainInboxPage(held: string[], issued: string[]): string[] {
  return [...new Set([...held, ...issued])];
}

async function record(
  conn: Conn,
  scope: string,
  device: string,
  receipt: string,
  targets: string[],
  local?: { reuse: string; nonce: string },
) {
  const encoded = canonicalJson(targets);
  const [row] = await conn.query(
    'SELECT targets FROM roaming_inbox_receipts WHERE scope=? AND device=? AND receipt=?',
    [scope, device, receipt],
  );
  if (row) {
    if (row.targets !== encoded) bad();
    return;
  }
  await conn.execute(
    'INSERT INTO roaming_inbox_receipts(scope,device,receipt,targets,reuse,nonce) VALUES(?,?,?,?,?,?)',
    [
      scope,
      device,
      receipt,
      encoded,
      local?.reuse ?? null,
      local?.nonce ?? null,
    ],
  );
}

async function confirm(
  conn: Conn,
  scope: string,
  device: string,
  receipt: string,
  fromPeer = false,
) {
  const targets = await unconfirmedTargets(
    conn,
    scope,
    device,
    receipt,
    fromPeer,
  );
  if (!targets) return false;
  for (const target of targets) {
    await conn.execute(
      'INSERT INTO roaming_inbox_acks VALUES(?,?) ON CONFLICT DO NOTHING',
      [device, target],
    );
    await conn.execute(
      `UPDATE to_device_targets SET state='ack' WHERE target_id=? AND device_incarnation=? AND state='pending'`,
      [target, device],
    );
    // A tombstone can precede the material. Delete only the exact mapped
    // incarnation and target, never a prefix or a recycled device ID.
    await conn.execute(
      `DELETE FROM to_device_inbox AS i WHERE source_id=? AND EXISTS (
        SELECT 1 FROM authority_devices a WHERE a.localpart=i.localpart
        AND a.device_id=i.device_id AND a.generation=i.generation AND a.incarnation=?)`,
      [target, device],
    );
  }
  await conn.execute(
    'UPDATE roaming_inbox_receipts SET confirmed=1 WHERE scope=? AND device=? AND receipt=?',
    [scope, device, receipt],
  );
  return true;
}

export async function unconfirmedTargets(
  conn: Conn,
  scope: string,
  device: string,
  receipt: string,
  fromPeer = false,
): Promise<string[] | null> {
  const [row] = await conn.query(
    'SELECT targets,confirmed FROM roaming_inbox_receipts WHERE scope=? AND device=? AND receipt=?',
    [scope, device, receipt],
  );
  return !row || row.confirmed === 1 || (row.confirmed === -1 && !fromPeer)
    ? null
    : JSON.parse(String(row.targets));
}

function bad(): never {
  throw new MatrixError(400, 'M_BAD_JSON', 'invalid roaming inbox fact');
}

export async function applyInboxFact(
  conn: Conn,
  s: InboxScope,
  source: string,
  fact: InboxFact,
) {
  const scope = scopeKey(s), { device } = fact;
  const authority = await tenantAuthority(conn);
  if (!authority || authority.node === source) bad();
  const current = await state(conn, scope, device);
  switch (fact.kind) {
    case 'request': {
      const moved = current.owner === authority.node;
      const epoch = current.epoch + Number(moved);
      // Stop the old issuer *before* its release can be exported. A receiver
      // sees that release only after all the source's earlier issues/ACKs.
      if (moved) await save(conn, scope, device, source, epoch, current.page);
      await emit(conn, s, {
        kind: 'release',
        device,
        id: fact.id,
        epoch,
        moved,
      });
      break;
    }
    case 'release': {
      if (fact.moved) {
        if (current.owner !== source || fact.epoch !== current.epoch + 1) bad();
        await save(
          conn,
          scope,
          device,
          authority.node,
          fact.epoch,
          current.page,
        );
      }
      // The authenticated journal retains this release and its applied cut.
      // A live requester consumes that exact proof, not a second ledger row.
      break;
    }
    case 'issued': {
      await record(conn, scope, device, fact.receipt, fact.targets);
      // It is possible to have already fenced our peer as its last issue
      // arrives from the previous connected epoch. Only its active epoch can
      // establish a page; disconnected issues are receipt evidence only.
      if (fact.epoch === current.epoch && current.owner === source) {
        const held = await pendingPage(conn, device, current.page);
        await save(
          conn,
          scope,
          device,
          source,
          current.epoch,
          retainInboxPage(held, fact.portable),
        );
      }
      break;
    }
    case 'confirmed': {
      if (!await confirm(conn, scope, device, fact.receipt, true)) {
        const [row] = await conn.query(
          'SELECT confirmed FROM roaming_inbox_receipts WHERE scope=? AND device=? AND receipt=?',
          [scope, device, fact.receipt],
        );
        if (!row) inboxUnavailable(); // A cross-stream proof may still be applying.
      }
      break;
    }
  }
}

export async function roamingPage(
  conn: Conn,
  d: DeviceIdentity,
  window: InboxWindow,
  receipt: InboxReceipt | null,
) {
  window.check();
  conn.admit(window.check);
  const scope = scopeKey(window.scope), { device, epoch } = window;
  const current = await state(conn, scope, device);
  if (await inboxDevice(conn, d) !== device) inboxUnavailable();
  if (
    epoch !== null &&
    (current.epoch !== epoch ||
      current.owner !== (await tenantAuthority(conn))?.node)
  ) inboxUnavailable();
  const hash = receipt && receiptHash(receipt);
  if (hash && await confirm(conn, scope, device, hash)) {
    await emit(conn, window.scope, {
      kind: 'confirmed',
      device,
      receipt: hash,
    });
  }
  const held = epoch === null
    ? []
    : await pendingPage(conn, device, current.page);
  return {
    scope,
    held,
    async issue<T>(mint: MintInboxToken<T>, targets: string[]) {
      if (!targets.length) return mint(crypto.randomUUID()).value;
      const identities = new Set(
        (await conn.query(
          `SELECT target_id FROM to_device_targets WHERE device_incarnation=? AND target_id IN (SELECT value FROM json_each(?))`,
          [device, canonicalJson(targets)],
        )).map((row) => String(row.target_id)),
      );
      const portable = targets.filter((target) => identities.has(target));
      const basis = mint('00000000-0000-0000-0000-000000000000').receipt;
      const reuse = inboxReuseKey(basis, epoch, targets, portable);
      const [prior] = await conn.query(
        'SELECT nonce FROM roaming_inbox_receipts WHERE scope=? AND device=? AND reuse=? AND confirmed=0 AND reuse IS NOT NULL',
        [scope, device, reuse],
      );
      // Only locally issued open proofs carry a nonce. Confirmed, peer,
      // and withheld restore records cannot mint or revive a receipt.
      if (prior) return mint(String(prior.nonce)).value;
      const nonce = crypto.randomUUID();
      const next = mint(nonce);
      const hash = receiptHash(next.receipt);
      await record(conn, scope, device, hash, targets, { reuse, nonce });
      await emit(conn, window.scope, {
        kind: 'issued',
        device,
        receipt: hash,
        targets,
        portable,
        epoch,
      });
      // A replay with a smaller limit cannot erase the unseen suffix of the
      // old page. Only an exact returned receipt can retire its members.
      if (epoch !== null) {
        await save(
          conn,
          scope,
          device,
          current.owner,
          epoch,
          retainInboxPage(held, portable),
        );
      }
      return next.value;
    },
  };
}

/** Archived unconfirmed tokens never retake ACK authority. Exact confirmation
 * from the surviving peer is still admissible, and tombstones remain intact. */
export async function withholdRestoredInboxReceipts(conn: Conn) {
  await conn.execute(
    'UPDATE roaming_inbox_receipts SET confirmed=-1 WHERE confirmed=0',
  );
}

async function pendingPage(conn: Conn, device: string, page: string[]) {
  if (!page.length) return page;
  const acknowledgements = new Set((await conn.query(
    `SELECT target FROM roaming_inbox_acks WHERE device=? AND target IN (SELECT value FROM json_each(?))`,
    [device, canonicalJson(page)],
  )).map((row) => String(row.target)));
  return page.filter((target) => !acknowledgements.has(target));
}
