// Dormant semantic retention: neither a pinned source cut nor an applied peer
// receipt installs login authority. The later activation owner must choose and
// recheck the exact complete cut under its normal admission fence.
import { canonicalJson } from '#engine/canonical.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';
import type { Conn, Database } from '#engine/store/db.ts';
import type { Store } from '#engine/store/index.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import {
  commitLinkApplication,
  readLinkApplication,
} from '#engine/tenant/link-applications.ts';
import {
  type AccessPublication,
  applyRoamingAccess,
  markRoamingAccess,
  type PreparedRoamingAccess,
  type RoamingAccessAuthority,
} from '#engine/tenant/roaming-access.ts';
import {
  applyDeviceCut,
  captureDeviceCut,
  type DeviceCut,
  deviceCutOf,
  lookupClientReceipt,
  retainClientReceipt,
  stageDeviceEdit,
} from '#engine/tenant/roaming-devices.ts';
import {
  type AuthorityFact,
  captureSessionAuthority,
  registryDevice,
  tenantAuthority,
  tenantAuthorityPeers,
  validateSessionAuthority,
} from '#engine/tenant/session-authority.ts';
import { checkLocalpart } from '#engine/tenant/users.ts';
import {
  facadeRoomAuthor,
  recordRoomAdmission,
} from '#engine/tenant/roaming-room-admission.ts';
import { setEventAuthority } from '#engine/room/hooks.ts';
import { domainOf, localpartOf as senderLocalpart } from '#engine/ids.ts';
import { createHash } from 'node:crypto';
import { isStoragePressure } from '#engine/store/pressure.ts';
import { publishAuthorityAtCommit } from './authority-publication.ts';
import {
  accountExportSelected,
  type DomainBinding,
  requireAccountExport,
  requireAccountSelection,
  requireDomainControl,
} from './domain-control.ts';
import type { NodeIdentity } from './identity.ts';
import { appendRecord, type Journal, wasAppended } from './journal.ts';
import { notifyExportChange } from './export-wakes.ts';
import type { Grant, Pairings, Signed } from './pairing.ts';
import {
  type Cut,
  cutOf,
  integer,
  LinkError,
  type LinkRecord,
  object,
  requireRoamingDeviceSelection,
  ROAMING_ACCESS_CAPABILITY,
  ROAMING_CAPABILITY,
  ROAMING_DEVICES_CAPABILITY,
  ROAMING_INBOX_CAPABILITY,
  ROAMING_KEYS_CAPABILITY,
  roamingCapability,
  roamingStream,
  type Stream,
  streamKey,
  text,
} from './protocol.ts';
import {
  type ObserveCut,
  ReplicaCutPending,
  type ReplicaReadiness,
} from './readiness.ts';
import { signingFence } from './signing-authority.ts';
import {
  keyOperation,
  keyStream,
  type KeyView,
  verifyKeyRecord,
} from './key-shares.ts';
import {
  applyKeyFact,
  beginKeyScope,
  type KeyFact,
  keyScopeMatches,
  prepareRebalance,
  stagedKeyScopes,
} from '#engine/tenant/roaming-key-shares.ts';
import { tenantChangesCommitted } from '#engine/tenant/hooks.ts';
import { syncStreamHeads } from '#engine/tenant/streams.ts';
import { commitCheck } from '#engine/store/commit.ts';
import {
  inboxOperation,
  inboxStream,
  type InboxView,
  verifyInboxRecord,
} from './inbox-receipts.ts';
import {
  applyInboxFact,
  type InboxAdmission,
  inboxDevice,
  type InboxFact,
  inboxPermit,
  type InboxScope,
  inboxUnavailable,
  requestInbox,
  scopeKey,
  stagedInboxScopes,
} from '#engine/tenant/roaming-inbox.ts';
import type { DeviceIdentity } from '#engine/tenant/devices.ts';

async function readyInboxDevice(
  conn: Conn,
  scope: InboxScope,
  peer: string,
  d: DeviceIdentity,
) {
  const [bootstrap] = await conn.query(
    `SELECT 1 FROM roaming_device_cuts WHERE ${where} AND sequence=1 AND bootstrap_hash IS NOT NULL`,
    [scope.pairing, scope.revision, scope.localpart, peer],
  );
  return bootstrap ? await inboxDevice(conn, d) : null;
}

function selectedPairing(
  selection: { pairing: string } | undefined,
  pairing: string,
) {
  return selection?.pairing === pairing;
}

function localInboxStream(
  scope: InboxScope,
  server: string,
  node?: Pick<NodeIdentity, 'node' | 'incarnation'>,
): Stream {
  return {
    source: node?.node ?? 'home',
    incarnation: node?.incarnation ?? scope.pairing,
    stream: roamingStream(`@${scope.localpart}:${server}`, scope.revision, 5),
  };
}

/** Find a release only after the exact invocation's receive floor. Keep the
 * scan cursor in the waiter, not an ever-growing second durable request log. */
export function inboxReleaseReader(
  journal: Pick<Journal, 'heads' | 'page'>,
  peer: string,
  stream: Stream,
  floor: number,
  id: string,
  device: string,
) {
  let after = floor;
  let release: { sequence: number; epoch: number } | undefined;
  return async function readInboxRelease() {
    const heads = await journal.heads(peer, 'in', stream);
    while (!release && after < heads.received.sequence) {
      const page = await journal.page(peer, 'in', stream, after, {
        maxItems: 128,
        maxBytes: 1024 * 1024,
      });
      if (!page.records.length) break;
      for (const record of page.records) {
        after = record.sequence;
        const fact = (record.payload as { body: InboxView }).body.fact;
        if (
          fact.kind === 'release' && fact.id === id && fact.device === device
        ) {
          release = { sequence: record.sequence, epoch: fact.epoch };
          break;
        }
      }
    }
    return {
      epoch: release && release.sequence <= heads.applied.sequence
        ? release.epoch
        : null,
      received: release !== undefined,
      applied: heads.applied.sequence,
    };
  };
}

type DeviceCreationOffer = {
  id: string;
  incarnation: string;
  name: string | null;
};
type SessionBinding = {
  digest: string;
  device: string;
  incarnation: string;
  expires: number | null;
  barriers: string[];
};
type CutSource = Pick<DomainBinding, 'localpart' | 'source' | 'incarnation'>;
type Snapshot = {
  deactivated: boolean;
  devices: DeviceCreationOffer[];
  sessions: SessionBinding[];
  authority?: { facts: AuthorityFact[]; uses: string[]; seals: string[] };
  deviceCut?: DeviceCut;
};
type RoamingView = DomainBinding & {
  kind: 'bootstrap' | 'suffix';
  sequence: number;
  state: Snapshot;
};

function captureChangesAuthority(
  previous: Snapshot | undefined,
  next: Snapshot,
) {
  if (!previous) return true;
  const { deviceCut: before, ...priorAccess } = previous;
  const { deviceCut: after, ...nextAccess } = next;
  if (!before || !after) return true;
  // The edit head names immutable edits. A suffix may omit edits already
  // signed at that head, and client receipts never change admission authority.
  return before.through !== after.through ||
    canonicalJson(before.settled) !== canonicalJson(after.settled) ||
    canonicalJson(priorAccess) !== canonicalJson(nextAccess);
}

function sameCapturedState(previous: Snapshot, next: Snapshot): boolean {
  if (next.deviceCut) {
    // Edits and receipts are suffixes of retained evidence. An empty suffix
    // after one that already carried work does not require another wire cut.
    return !next.deviceCut.edits.length && !next.deviceCut.receipts.length &&
      !captureChangesAuthority(previous, next);
  }
  return canonicalJson(previous) === canonicalJson(next);
}

function bad(message: string): never {
  throw new LinkError('LINK_BAD_RECORD', message, 400);
}
function mismatch(message: string): never {
  throw new LinkError('LINK_IDENTITY_MISMATCH', message, 403);
}
function diverged(message: string): never {
  throw new LinkError('LINK_DIVERGED', message);
}
function list(raw: unknown): unknown[] {
  return Array.isArray(raw) ? raw : bad('invalid roaming inventory');
}
function digest(raw: unknown): string {
  return typeof raw === 'string' && /^[0-9a-f]{64}$/.test(raw)
    ? raw
    : bad('invalid roaming digest');
}
function localpartOf(raw: unknown) {
  const localpart = text(raw);
  try {
    if (checkLocalpart(localpart) === localpart) return localpart;
  } catch { /* Matrix account validation becomes a link content refusal. */ }
  return bad('invalid roaming account');
}

/** v1 is an inventory; access cuts can refer to a peer's retained device.
 * No version permits a session that conflicts with an offer in the cut. */
export function offersAllowBinding(
  offers: ReadonlyMap<string, string>,
  device: string,
  incarnation: string,
  legacyInventory: boolean,
): boolean {
  const offered = offers.get(device);
  return offered === undefined ? !legacyInventory : offered === incarnation;
}

export { viewOf as peerAccessView };
function viewOf(raw: unknown, version = 1): RoamingView {
  const body = object(raw), state = object(body.state);
  const sequence = integer(body.sequence, 1);
  const kind = sequence === 1 ? 'bootstrap' : 'suffix';
  if (typeof state.deactivated !== 'boolean') bad('invalid account status');
  const devices = list(state.devices).map((raw) => {
    const device = object(raw);
    if (device.name !== null && typeof device.name !== 'string') {
      bad('invalid device name');
    }
    return {
      id: text(device.id),
      incarnation: text(device.incarnation),
      name: device.name,
    };
  });
  const ids = new Map(devices.map((device) => [device.id, device.incarnation]));
  if (ids.size !== devices.length) bad('duplicate device in roaming cut');
  const sessions = list(state.sessions).map((raw) => {
    const session = object(raw);
    const device = text(session.device),
      incarnation = text(session.incarnation);
    if (!offersAllowBinding(ids, device, incarnation, version === 1)) {
      bad('session lacks exact device binding');
    }
    return {
      digest: digest(session.digest),
      device,
      incarnation,
      expires: session.expires === null ? null : integer(session.expires),
      barriers: list(session.barriers).map(text),
    };
  });
  if (
    new Set(sessions.map((session) => session.digest)).size !== sessions.length
  ) {
    bad('duplicate session in roaming cut');
  }
  const localpart = localpartOf(body.localpart);
  let authority: Snapshot['authority'];
  if (version >= 2) {
    const material = object(state.authority);
    const facts = list(material.facts) as AuthorityFact[];
    const uses = list(material.uses).map(digest);
    const seals = list(material.seals).map(digest);
    validateSessionAuthority(localpart, { facts, sessions: [] }, {
      sources: [{
        node: text(body.source),
        incarnation: text(body.incarnation),
      }],
    });
    if (
      new Set(uses).size !== uses.length || new Set(seals).size !== seals.length
    ) {
      bad('duplicate roaming refresh mark');
    }
    authority = { facts, uses, seals };
  }
  const binding = {
    kind,
    sequence,
    server: text(body.server),
    pairing: text(body.pairing),
    grantRevision: integer(body.grantRevision, 1),
    ownerRevision: integer(body.ownerRevision, 1),
    localpart,
    source: text(body.source),
    incarnation: text(body.incarnation),
  } as const;
  const view = {
    ...binding,
    state: {
      deactivated: state.deactivated,
      devices,
      sessions,
      ...(authority ? { authority } : {}),
      ...(version === 3
        ? { deviceCut: deviceCutOf(state.deviceCut, binding) }
        : {}),
    },
  } as const;
  if (canonicalJson(view) !== canonicalJson(raw)) {
    bad('unknown roaming material');
  }
  return view;
}

const wireStream = (view: RoamingView): Stream => ({
  source: view.source,
  incarnation: view.source === 'home' ? view.pairing : view.incarnation,
  stream: roamingStream(
    `@${view.localpart}:${view.server}`,
    view.grantRevision,
    viewVersion(view),
  ),
});
const rowKey = (
  view: Pick<RoamingView, 'pairing' | 'grantRevision' | 'localpart' | 'source'>,
) => [view.pairing, view.grantRevision, view.localpart, view.source];
const where = 'pairing=? AND grant_revision=? AND localpart=? AND source=?';
const cutTable = (version: number) =>
  version === 3
    ? 'roaming_device_cuts'
    : version === 2
    ? 'roaming_access_cuts'
    : 'roaming_link_cuts';
const viewVersion = (view: RoamingView) =>
  view.state.deviceCut ? 3 : view.state.authority ? 2 : 1;
const operation = (view: RoamingView) =>
  'roaming:' + createHash('sha256').update(canonicalJson(view)).digest('hex');

async function publishedRoamingCut(
  journal: Journal,
  peer: string,
  stream: Stream,
  view: RoamingView,
): Promise<Cut | undefined> {
  const value = await journal.outgoing(peer, stream, operation(view));
  if (!value) return;
  const { sequence, hash } = value.record;
  if (sequence !== view.sequence) diverged('roaming source cut changed');
  return { sequence, hash };
}

async function repairPublishedRoamingPointer(write: () => Promise<number>) {
  try {
    await write();
  } catch (error) {
    // The immutable journal record is already durable. A missing pointer
    // remains eligible for repair without blocking later records or waiters.
    if (!isStoragePressure(error)) throw error;
  }
}

async function pinKeyIntents(conn: Conn, binding: DomainBinding) {
  const args = [binding.localpart, binding.pairing, binding.grantRevision];
  const [unpinned] = await conn.query(
    'SELECT 1 FROM roaming_key_intents WHERE localpart=? AND pairing=? AND revision=? AND device_cut IS NULL LIMIT 1',
    args,
  );
  if (!unpinned) return true;
  const [cut] = await conn.query(
    `SELECT sequence,record_hash FROM roaming_device_cuts WHERE ${where} ORDER BY sequence DESC LIMIT 1`,
    rowKey(binding),
  );
  // Never pin against a newer device cut that has yet to reach the journal.
  if (!cut?.record_hash) return false;
  await conn.execute(
    'UPDATE roaming_key_intents SET device_cut=?,owner_revision=? WHERE localpart=? AND pairing=? AND revision=? AND device_cut IS NULL',
    [cut.sequence, binding.ownerRevision, ...args],
  );
  return true;
}

function accessReceipt(raw: unknown, view: RoamingView) {
  const result = object(raw);
  const members = (raw: unknown, allowed: readonly string[]) => {
    const values = list(raw).map(digest);
    const expected = new Set(allowed);
    const actual = new Set(values);
    if (actual.size !== values.length || values.some((d) => !expected.has(d))) {
      diverged('roaming application names digests outside the exact cut');
    }
    return actual;
  };
  const requestedSeals = view.state.authority!.seals;
  const sealed = members(result.sealed, requestedSeals);
  const used = members(result.used, requestedSeals);
  if ([...used].some((d) => sealed.has(d))) {
    diverged('roaming application reports incompatible refresh decisions');
  }
  return {
    accepted: members(
      result.accepted,
      view.state.sessions.map((s) => s.digest),
    ),
    sealed,
    used,
  };
}

/** Intrinsic and grant verification before a received cursor can move. Apply
 * rechecks the control and selection using the owning files' commit fences. */
export async function verifyRoamingRecord(
  record: LinkRecord,
  grant: Grant,
  source: string,
) {
  if (
    record.type !== ROAMING_CAPABILITY.type ||
    roamingCapability(record)?.version !== record.version
  ) {
    throw new LinkError(
      'LINK_CAPABILITY_MISMATCH',
      'unsupported roaming record',
    );
  }
  if (record.version === 4 || record.version === 6) {
    await verifyKeyRecord(record, grant, source);
    // The v4 journal has its own owner below; inbound transport callers only
    // need this signature check before committing the received cut.
    return null;
  }
  if (record.version === 5) {
    await verifyInboxRecord(record, grant, source);
    return null;
  }
  const envelope = object(record.payload);
  const signed = {
    body: viewOf(envelope.body, record.version),
    signature: text(envelope.signature),
  };
  if (canonicalJson(signed) !== canonicalJson(envelope)) {
    bad('unknown roaming envelope material');
  }
  const view = signed.body;
  const { context, key, incarnation } = grant.body.transcript.body;
  if (
    view.source !== source || (source !== 'home' &&
      (source !== context.node || incarnation !== view.incarnation)) ||
    view.server !== context.server || view.pairing !== context.id ||
    view.grantRevision !== grant.body.revision ||
    view.sequence !== record.sequence ||
    canonicalJson(wireStream(view)) !== canonicalJson({
        source: record.source,
        incarnation: record.incarnation,
        stream: record.stream,
      }) ||
    record.operationId !== operation(view)
  ) mismatch('roaming record differs from enrolled source or cut');
  let valid = false;
  try {
    const publicKey = source === 'home'
      ? context.home.publicKey
      : key.publicKey;
    valid = await crypto.subtle.verify(
      'Ed25519',
      await importPublicKeyFromRaw(matrixBase64(publicKey, 32)),
      matrixBase64(signed.signature, 64),
      new TextEncoder().encode(canonicalJson(view)),
    );
  } catch { /* Malformed signatures grant no authority. */ }
  if (!valid) mismatch('invalid roaming signature');
  return signed;
}

/** Capture from the ordinary owner tables, not retained refresh chains or a
 * peer device projection. This reads one transaction-local account cut. */
/** Offer only creations by this source, not devices created by the peer. */
export async function captureDeviceCreationOffers(
  conn: Conn,
  { localpart, source, incarnation }: CutSource,
): Promise<DeviceCreationOffer[]> {
  return (await conn.query(
    `
    SELECT d.device_id,a.incarnation,d.display_name FROM devices d
    JOIN authority_devices a USING(localpart,device_id,generation)
    JOIN authority_facts f ON f.id=a.incarnation
    WHERE d.localpart=? AND f.node=? AND f.incarnation=? ORDER BY d.device_id
  `,
    [localpart, source, incarnation],
  )).map((row) => ({
    id: String(row.device_id),
    incarnation: String(row.incarnation),
    name: row.display_name === null ? null : String(row.display_name),
  }));
}

/** Session provenance is independent of who created the device. Capture
 * locally issued digests bound to an exact live row, never a stale mapping. */
export async function captureSessionBindings(
  conn: Conn,
  { localpart, source, incarnation }: CutSource,
): Promise<SessionBinding[]> {
  return (await conn.query(
    `
    SELECT t.token,t.device_id,t.expires_ms,s.device_incarnation,s.barriers FROM access_tokens t
    JOIN session_authority s ON s.hash=t.token AND s.localpart=t.localpart AND s.device_id=t.device_id
    JOIN authority_devices a ON a.localpart=t.localpart AND a.device_id=t.device_id AND a.generation=t.generation AND a.incarnation=s.device_incarnation
    JOIN devices d ON d.localpart=a.localpart AND d.device_id=a.device_id AND d.generation=a.generation
    WHERE t.localpart=? AND s.node=? AND s.incarnation=? AND s.refresh=0 ORDER BY t.token
  `,
    [localpart, source, incarnation],
  )).map((row) => ({
    digest: String(row.token),
    device: String(row.device_id),
    incarnation: String(row.device_incarnation),
    expires: row.expires_ms === null ? null : Number(row.expires_ms),
    barriers: JSON.parse(String(row.barriers)) as string[],
  }));
}

async function snapshot(
  conn: Conn,
  binding: DomainBinding,
  version: number,
): Promise<Snapshot> {
  const { localpart, source, incarnation } = binding;
  const [user] = await conn.query(
    'SELECT deactivated FROM users WHERE localpart=?',
    [localpart],
  );
  if (!user) mismatch('roaming account is absent');
  const devices = await captureDeviceCreationOffers(conn, binding);
  const sessions = await captureSessionBindings(conn, binding);
  if (version === 1) {
    const inventory = new Map(devices.map((d) => [d.id, d.incarnation]));
    return {
      deactivated: user.deactivated === 1,
      devices,
      sessions: sessions.filter((s) =>
        offersAllowBinding(inventory, s.device, s.incarnation, true)
      ),
    };
  }
  const { facts } = await captureSessionAuthority(conn, localpart);
  const marks = await conn.query(
    'SELECT digest,kind FROM roaming_access_marks WHERE pairing=? AND grant_revision=? AND localpart=? ORDER BY digest',
    [binding.pairing, binding.grantRevision, localpart],
  );
  return {
    deactivated: user.deactivated === 1,
    devices,
    sessions,
    authority: {
      facts: facts.filter((fact) =>
        fact.node === source && fact.incarnation === incarnation
      ),
      uses: marks.filter((mark) => mark.kind === 'use').map((mark) =>
        String(mark.digest)
      ),
      seals: marks.filter((mark) => mark.kind === 'seal').map((mark) =>
        String(mark.digest)
      ),
    },
  };
}

export class RoamingCuts {
  constructor(
    private readonly store: Store,
    private readonly tenant: Tenant,
    private readonly pairings: Pairings,
    private readonly node?: NodeIdentity,
    private readonly access?: {
      pairing: string;
      selected: ReadonlySet<string>;
      devices?: true;
      keys?: true;
      inbox?: true;
      /** Production also requires the negotiated, reciprocal completion cut. */
      complete?: true;
    },
  ) {}

  deviceSelection(pairing: string, revision: number, stream: Stream): boolean {
    if (this.access?.pairing !== pairing || !this.access.devices) return false;
    const prefix = `roaming:v3:${revision}:@`;
    const suffix = ':' + this.tenant.serverName;
    return stream.stream.startsWith(prefix) && stream.stream.endsWith(suffix) &&
      this.access.selected.has(
        stream.stream.slice(prefix.length, -suffix.length),
      );
  }

  private async grant(
    pairing: string,
    onRetired?: () => never,
  ): Promise<Grant> {
    if (this.node) {
      return this.boundGrant(pairing, await this.pairings.active());
    }
    const connection = await this.pairings.connection(pairing);
    if (connection.state === 'revoked') onRetired?.();
    return this.boundGrant(
      pairing,
      connection.state === 'paired' ? connection.grant : null,
    );
  }

  private boundGrant(pairing: string, grant: Grant | null): Grant {
    const transcript = grant?.body.transcript.body;
    if (
      !grant || !transcript ||
      transcript.context.id !== pairing ||
      transcript.context.server !== this.tenant.serverName ||
      (this.node &&
        (this.node.node !== transcript.context.node ||
          this.node.incarnation !== transcript.incarnation))
    ) {
      mismatch('inactive roaming grant');
    }
    return grant;
  }

  private async checkServerGrant(conn: Conn, grant: Grant) {
    const { context } = grant.body.transcript.body;
    const [row] = await conn.query(
      'SELECT state,grant_json FROM facade_pairings WHERE id=? AND side=?',
      [context.id, this.node ? 'facade' : 'home'],
    );
    if (row?.state !== 'paired' || row.grant_json !== canonicalJson(grant)) {
      mismatch('roaming grant changed');
    }
    return context;
  }

  private async checkServer(conn: Conn, grant: Grant, localpart: string) {
    const context = await this.checkServerGrant(conn, grant);
    if (!this.node) {
      await requireAccountExport(conn, {
        peer: context.node,
        pairing: context.id,
        server: context.server,
        localpart,
      });
    }
  }

  private async canPublish(conn: Conn, grant: Grant, localpart: string) {
    const context = await this.checkServerGrant(conn, grant);
    return !!this.node || await accountExportSelected(conn, {
      peer: context.node,
      pairing: context.id,
      server: context.server,
      localpart,
    });
  }

  private async checkTenant(conn: Conn, view: DomainBinding) {
    await requireDomainControl(conn, view);
    if (this.node) await requireAccountSelection(conn, view);
  }

  /** Pin the baseline before publishing; append newer owner cuts without
   * replacing that baseline, even if the first response is lost. */
  async pin(pairing: string, requested: string) {
    const localpart = localpartOf(requested);
    const access = this.access?.pairing === pairing &&
      this.access.selected.has(localpart);
    const grant = await this.grant(pairing);
    const server = await this.store.server(), unchanged = signingFence(server);
    await server.tx((conn) => this.checkServer(conn, grant, localpart));
    return await (await this.store.tenant(this.tenant.serverName)).tx(
      async (conn) => {
        conn.admit(unchanged);
        return (await this.capture(
          server,
          conn,
          grant,
          localpart,
          access ? (this.access?.devices ? 3 : 2) : 1,
        )).view.sequence;
      },
    );
  }

  private async capture(
    server: Database,
    conn: Conn,
    grant: Grant,
    localpart: string,
    version: number,
  ) {
    const pairing = grant.body.transcript.body.context.id;
    const identity = await tenantAuthority(conn);
    const [control] = await conn.query(
      'SELECT revision FROM facade_owner_activation WHERE pairing=?',
      [pairing],
    );
    if (!identity || !control) {
      throw new LinkError(
        'LINK_UNAVAILABLE',
        'roaming awaits ownership control',
        503,
      );
    }
    const binding = {
      server: this.tenant.serverName,
      pairing,
      localpart,
      grantRevision: grant.body.revision,
      ownerRevision: Number(control.revision),
      source: identity.node,
      incarnation: identity.incarnation,
    };
    await this.checkTenant(conn, binding);
    const [last] = await conn.query(
      `SELECT sequence,signed_json FROM ${
        cutTable(version)
      } WHERE ${where} ORDER BY sequence DESC LIMIT 1`,
      rowKey(binding),
    );
    const previous = last
      ? viewOf(JSON.parse(String(last.signed_json)).body, version)
      : null;
    const state = await snapshot(conn, binding, version);
    if (version === 3) {
      state.deviceCut = await captureDeviceCut(
        conn,
        binding,
        previous?.state.deviceCut,
      );
    }
    if (previous && sameCapturedState(previous.state, state)) {
      return { view: previous, inserted: false };
    }
    const sequence = Number(last?.sequence ?? 0) + 1;
    const body = viewOf({
      ...binding,
      sequence,
      kind: sequence === 1 ? 'bootstrap' : 'suffix',
      state,
    }, version);
    const signed = {
      body,
      signature: await (this.node ?? this.tenant).signer().sign(
        canonicalJson(body),
      ),
    };
    await conn.execute(
      `INSERT INTO ${cutTable(version)} VALUES(?,?,?,?,?,?,NULL,NULL)`,
      [...rowKey(binding), sequence, canonicalJson(signed)],
    );
    if (version >= 2) {
      for (const session of state.sessions) {
        await markRoamingAccess(conn, binding, session.digest, 'issued');
      }
      if (captureChangesAuthority(previous?.state, state)) {
        publishAuthorityAtCommit(server, conn);
      }
    }
    return { view: body, inserted: true };
  }

  /** Local sync admission uses the same durable readiness as access. */
  private inspectInbox(
    pairing: string,
    selects: InboxAdmission['selects'],
    links: { status(): string; inboxLink?(): AbortSignal },
  ): InboxAdmission['inspect'] {
    return async (conn, device) => {
      if (!selects(device)) return null;
      if (links.status() === 'fenced' || !links.inboxLink?.()) return false;
      const grant = await this.grant(pairing);
      const peer = this.node ? 'home' : grant.body.transcript.body.context.node;
      const scope = {
        pairing,
        revision: grant.body.revision,
        localpart: device.localpart,
      };
      return await this.completeBootstrap(conn, grant, device.localpart) &&
          await readyInboxDevice(conn, scope, peer, device)
        ? scope
        : null;
    };
  }

  admission(links: {
    journal: Journal;
    readiness: ReplicaReadiness;
    status(): 'connected' | 'disconnected' | 'fenced';
    binding?(): AbortSignal;
    wake(streams: readonly Stream[]): void;
    peerReceiptHead?(stream: Stream, received: Cut): Promise<Cut>;
    inboxLink?(): AbortSignal;
  }): RoamingAccessAuthority {
    const access = this.access;
    if (!access) throw new TypeError('roaming access selection is required');
    const selected = access.selected;
    function selectsInboxDevice(device: DeviceIdentity) {
      return selected.has(device.localpart);
    }
    const version = access.devices ? 3 : 2;
    const table = cutTable(version);
    if (access.devices && !this.node) {
      setEventAuthority(this.store, async (pdu, versionOf) => {
        if (
          domainOf(pdu.sender) !== this.tenant.serverName ||
          !access.selected.has(senderLocalpart(pdu.sender))
        ) return;
        const connection = await this.pairings.connection(access.pairing);
        const source = connection.transcript?.body;
        if (!source) return;
        const { context, key } = source;
        if (
          await facadeRoomAuthor(
            pdu,
            context.server,
            context.home,
            key,
            versionOf,
          )
        ) {
          throw new MatrixError(
            503,
            'M_UNAVAILABLE',
            'room admission awaits pair evidence',
          );
        }
      });
    }
    return {
      wake: links.wake,
      inbox: access.inbox
        ? Object.assign(
          async (d: DeviceIdentity, signal: AbortSignal | undefined) => {
            if (!selectsInboxDevice(d)) return null;
            // A retired grant cannot authorize a portable receipt transaction.
            // Keep other binding failures distinct from inbox unavailability.
            const grant = await this.grant(access.pairing, inboxUnavailable);
            const { context, incarnation } = grant.body.transcript.body;
            const peer = this.node ? 'home' : context.node;
            const stream: Stream = {
              source: peer,
              incarnation: this.node ? access.pairing : incarnation,
              stream: roamingStream(
                `@${d.localpart}:${context.server}`,
                grant.body.revision,
                5,
              ),
            };
            const scope = {
              pairing: access.pairing,
              revision: grant.body.revision,
              localpart: d.localpart,
            };
            const db = await this.store.tenant(context.server),
              server = await this.store.server();
            const unchanged = signingFence(server),
              link = links.inboxLink?.(),
              status = links.status();
            if (status === 'fenced' || !link) inboxUnavailable();
            const check = commitCheck(() => {
              if (
                links.status() !== status || links.inboxLink?.() !== link
              ) inboxUnavailable();
              return unchanged();
            }, unchanged);
            await server.tx((conn) =>
              this.checkServer(conn, grant, d.localpart)
            );
            const id = crypto.randomUUID();
            const floor = status === 'connected'
              ? (await links.journal.heads(peer, 'in', stream)).received
                .sequence
              : 0;
            const admission = await db.tx(async (conn) => {
              conn.admit(check);
              if (
                !await this.completeBootstrap(conn, grant, d.localpart)
              ) return null;
              const device = await readyInboxDevice(conn, scope, peer, d);
              if (!device) return null;
              const multiFacade =
                (await tenantAuthorityPeers(conn)).length >= 2;
              if (status === 'connected' && !multiFacade) {
                await requestInbox(conn, scope, device, id);
              }
              return { device, multiFacade };
            }, { signal, mode: 'immediate' });
            if (!admission) return null;
            const { device, multiFacade } = admission;
            if (status === 'disconnected' || multiFacade) {
              // Multi-writer delivery is at least once. Exact page receipts,
              // not a dead owner's lease release, retire the delivered rows.
              return {
                scope,
                device,
                epoch: null,
                check,
              };
            }
            links.wake([localInboxStream(scope, context.server, this.node)]);
            const readRelease = inboxReleaseReader(
              links.journal,
              peer,
              stream,
              floor,
              id,
              device,
            );
            const epoch = await links.readiness.wait(async (observe) => {
              observe(scope.pairing, stream.stream);
              const proof = await readRelease();
              const epoch = proof.epoch;
              if (epoch !== null) {
                return await db.tx(
                  (conn) => inboxPermit(conn, scope, device, epoch),
                  { readOnly: true },
                );
              }
              throw new ReplicaCutPending(
                scope.pairing,
                stream.stream,
                !proof.received,
                proof.applied,
              );
            }, signal ?? AbortSignal.timeout(30000));
            return { scope, device, epoch, check };
          },
          {
            selects: selectsInboxDevice,
            inspect: this.inspectInbox(
              access.pairing,
              selectsInboxDevice,
              links,
            ),
          },
        ) satisfies InboxAdmission
        : undefined,
      requireTransactionCut: access.devices
        ? async (device) => {
          if (
            !access.selected.has(device.localpart) ||
            links.status() === 'disconnected'
          ) return;
          const grant = await this.grant(access.pairing);
          const transcript = grant.body.transcript.body;
          const peer = this.node ? 'home' : transcript.context.node;
          const stream: Stream = {
            source: peer,
            incarnation: this.node ? access.pairing : transcript.incarnation,
            stream: roamingStream(
              `@${device.localpart}:${this.tenant.serverName}`,
              grant.body.revision,
              version,
            ),
          };
          const db = await this.store.tenant(this.tenant.serverName);
          const [bootstrap] = await db.tx(async (conn) =>
            await this.completeBootstrap(conn, grant, device.localpart)
              ? await conn.query(
                `SELECT record_hash FROM ${table} WHERE ${where} AND sequence=1 AND bootstrap_hash IS NOT NULL`,
                [access.pairing, grant.body.revision, device.localpart, peer],
              )
              : []
          );
          if (!bootstrap) return;
          const unavailable = () =>
            new MatrixError(
              503,
              'M_UNAVAILABLE',
              'roaming transaction awaits peer receipt cut',
            );
          if (
            links.status() === 'fenced' || !links.peerReceiptHead
          ) throw unavailable();
          const heads = await links.journal.heads(peer, 'in', stream);
          let wanted: Cut;
          try {
            wanted = await links.peerReceiptHead(stream, heads.received);
          } catch {
            if (links.status() === 'disconnected') return;
            throw unavailable();
          }
          if (wanted.sequence < heads.received.sequence) throw unavailable();
          if (heads.applied.sequence < wanted.sequence) links.wake([stream]);
          await this.applied(
            links.journal,
            peer,
            'in',
            stream,
            access.pairing,
            wanted,
            String(bootstrap.record_hash),
            () => {},
          );
        }
        : undefined,
      prepare: async () => {
        const binding = links.binding?.();
        const server = await this.store.server(),
          unchanged = signingFence(server);
        const home = this.node
          ? undefined
          : await this.pairings.connection(access.pairing);
        const awaitingSeal = home?.state === 'revoked' &&
          home.restoreRetirementPending;
        if (home?.state === 'revoked' && !awaitingSeal) return undefined;
        const grant = this.boundGrant(
          access.pairing,
          home ? home.grant : await this.pairings.active(),
        );
        const ctx = grant.body.transcript.body.context;
        const remote = this.node ? 'home' : ctx.node;
        const thisNode = this.node?.node ?? 'home';
        const selected = new Set<string>();
        await server.tx(async (conn) => {
          unchanged();
          for (const localpart of access.selected) {
            if (!awaitingSeal) {
              await this.checkServer(conn, grant, localpart);
              selected.add(localpart);
            } else if (
              await accountExportSelected(conn, {
                peer: ctx.node,
                pairing: access.pairing,
                server: ctx.server,
                localpart,
              })
            ) selected.add(localpart);
          }
        });
        // The grant is prepared once, but a retry owns a fresh native attempt.
        const attempts = new WeakMap<Conn, {
          checked: Set<string>;
          streams: Map<string, Stream>;
        }>();
        function attempt(conn: Conn) {
          let state = attempts.get(conn);
          if (!state) {
            state = { checked: new Set<string>(), streams: new Map() };
            attempts.set(conn, state);
          }
          return state;
        }
        const activated = async (conn: Conn, localpart: string) => {
          // The live Facade may enter this transaction before its runtime
          // refresh sees a newly applied selection. The durable cut decides.
          if (!(this.node && access.complete) && !selected.has(localpart)) {
            return false;
          }
          // Only activated accounts with a durable applied peer bootstrap take
          // part. Loss of transport alone does not erase that cut.
          const [peer] = await conn.query(
            `SELECT 1 FROM ${table} WHERE pairing=? AND grant_revision=? AND localpart=? AND source=? AND sequence=1 AND bootstrap_hash IS NOT NULL`,
            [access.pairing, grant.body.revision, localpart, remote],
          );
          if (!peer || !await this.completeBootstrap(conn, grant, localpart)) {
            return false;
          }
          conn.admit(unchanged);
          if (binding) {
            conn.admit(commitCheck(() => {
              if (binding.aborted) {
                throw new MatrixError(
                  503,
                  'M_UNAVAILABLE',
                  'roaming binding changed',
                );
              }
            }));
          }
          return true;
        };
        const accepts: PreparedRoamingAccess['accepts'] = async (conn, scope) =>
          (!access.complete || links.status() !== 'fenced') &&
          scope.pairing === access.pairing &&
          scope.grantRevision === grant.body.revision &&
          await activated(conn, scope.localpart);
        // A revoked link cannot publish new authority. While the predecessor
        // key is awaiting its restore seal, keep checking already-applied access.
        if (awaitingSeal) return { accepts };
        const captureCut = this.capture.bind(this, server);
        const capture = async function captureActivated(
          conn: Conn,
          localpart: string,
        ) {
          if (!await activated(conn, localpart)) return null;
          const { view, inserted } = await captureCut(
            conn,
            grant,
            localpart,
            version,
          );
          const state = attempt(conn);
          state.checked.add(localpart);
          if (inserted) {
            const stream = wireStream(view);
            state.streams.set(streamKey(stream), stream);
          }
          return view;
        };
        const publication = (view: RoamingView): AccessPublication => ({
          wait: async (signal = new AbortController().signal) => {
            const stream = wireStream(view);
            // A new v3 cut has already scheduled its stream at commit.
            // Keep the legacy v2 wait kick, now scoped to its account.
            if (version === 2) links.wake([stream]);
            try {
              return await links.readiness.wait(async (observe) => {
                observe(view.pairing, stream.stream);
                if (links.status() === 'fenced') {
                  throw new MatrixError(
                    503,
                    'M_UNAVAILABLE',
                    'roaming peer is not compatible',
                  );
                }
                const current = await this.grant(view.pairing);
                const unchanged = signingFence(server);
                await server.tx(async (conn) => {
                  await this.checkServer(conn, current, view.localpart);
                  await requireDomainControl(conn, view);
                });
                const db = await this.store.tenant(view.server);
                const bootstrap = await db.tx(async (conn) => {
                  conn.admit(unchanged);
                  await this.checkTenant(conn, view);
                  return (await conn.query(
                    `SELECT signed_json FROM ${table} WHERE ${where} AND sequence=1`,
                    rowKey(view),
                  ))[0];
                });
                const cut = await publishedRoamingCut(
                  links.journal,
                  remote,
                  stream,
                  view,
                );
                const first = view.sequence === 1 ? cut : bootstrap &&
                  await publishedRoamingCut(
                    links.journal,
                    remote,
                    stream,
                    (JSON.parse(String(bootstrap.signed_json)) as Signed<
                      RoamingView
                    >).body,
                  );
                if (!cut || !first) {
                  throw new ReplicaCutPending(
                    view.pairing,
                    stream.stream,
                    true,
                  );
                }
                await this.applied(
                  links.journal,
                  remote,
                  'out',
                  stream,
                  view.pairing,
                  cut,
                  first.hash,
                  observe,
                );
                if (access.complete) {
                  const ready = {
                    ...stream,
                    stream: roamingStream(
                      `@${view.localpart}:${view.server}`,
                      view.grantRevision,
                      6,
                    ),
                  };
                  observe(view.pairing, ready.stream);
                  const ack =
                    (await links.journal.acknowledged(remote, ready)).applied;
                  if (!ack.sequence) {
                    throw new ReplicaCutPending(
                      view.pairing,
                      ready.stream,
                      true,
                    );
                  }
                  const receipt = await links.journal.result(
                    remote,
                    'out',
                    ready,
                    ack,
                  );
                  if (
                    ack.sequence !== 1 ||
                    canonicalJson(receipt?.result) !==
                      canonicalJson({ kind: 'roaming-ready' })
                  ) {
                    diverged(
                      'ready acknowledgement does not match the bootstrap',
                    );
                  }
                }
                return accessReceipt(
                  (await links.journal.result(remote, 'out', stream, cut))
                    ?.result,
                  view,
                );
              }, signal);
            } catch (error) {
              if (
                error instanceof ReplicaCutPending &&
                links.status() === 'disconnected'
              ) return null;
              throw error;
            }
          },
        });
        const localNode = this.node;
        return {
          accepts,
          admitRoomEvent: async (conn, author, eventId) => {
            const { device } = author;
            if (
              !this.node || !access.devices ||
              !await activated(conn, device.localpart)
            ) return;
            const view = await capture(conn, device.localpart);
            if (!view) return;
            await recordRoomAdmission(conn, view, author, eventId);
          },
          transactionResult: async (
            conn,
            device,
            endpoint,
            txn,
            payload,
            peerOnly,
          ) => {
            if (!access.devices || !await activated(conn, device.localpart)) {
              return null;
            }
            const { context } = grant.body.transcript.body;
            return await lookupClientReceipt(
              conn,
              {
                server: context.server,
                pairing: access.pairing,
                grantRevision: grant.body.revision,
                ownerRevision: 0,
                localpart: device.localpart,
                source: this.node?.node ?? 'home',
                incarnation: this.node?.incarnation ?? '',
              },
              device,
              endpoint,
              txn,
              payload,
              peerOnly,
            );
          },
          retainTransaction: async (conn, device, result) => {
            if (!access.devices || !await activated(conn, device.localpart)) {
              return;
            }
            const [mapping] = await conn.query(
              'SELECT incarnation FROM authority_devices WHERE localpart=? AND device_id=? AND generation=?',
              [device.localpart, device.deviceId, device.generation],
            );
            if (!mapping) return;
            const view = await capture(conn, device.localpart);
            if (!view) return;
            await retainClientReceipt(conn, view, {
              ...result,
              deviceId: device.deviceId,
              deviceIncarnation: String(mapping.incarnation),
            }, true);
            await capture(conn, device.localpart);
          },
          editDevice: async function editRoamingDevice(conn, device, edit) {
            if (!access.devices || !await activated(conn, device.localpart)) {
              return false;
            }
            if (links.status() === 'fenced') {
              throw new MatrixError(
                503,
                'M_UNAVAILABLE',
                'roaming device peer is not compatible',
              );
            }
            const view = await capture(conn, device.localpart);
            if (!view) return false;
            await stageDeviceEdit(conn, view, device, edit);
            // The first capture supplies the binding, not the post-edit view.
            // Reconcile skips accounts already captured in this attempt.
            await capture(conn, device.localpart);
            return true;
          },
          reuseDevice: async (conn, localpart, deviceId) => {
            if (!await activated(conn, localpart)) return null;
            const [mapping] = await conn.query(
              'SELECT a.incarnation FROM authority_devices a JOIN devices d ON d.localpart=a.localpart AND d.device_id=a.device_id AND d.generation=a.generation WHERE a.localpart=? AND a.device_id=?',
              [localpart, deviceId],
            );
            if (!mapping) return null;
            const device = await registryDevice(conn, localpart, deviceId);
            return device?.node === remote && device.id === mapping.incarnation
              ? device.id
              : null;
          },
          stage: async (conn, localpart) => {
            const view = await capture(conn, localpart);
            return view && publication(view);
          },
          seal: async (conn, localpart, hash) => {
            const view = await capture(conn, localpart);
            if (!view) return null;
            await markRoamingAccess(conn, view, hash, 'seal');
            const sealed = await capture(conn, localpart);
            return sealed && publication(sealed);
          },
          reconcile: async function reconcile(conn) {
            const state = attempt(conn);
            for (const localpart of selected) {
              if (!state.checked.has(localpart)) await capture(conn, localpart);
            }
            for (const scope of stagedKeyScopes(conn)) {
              if (
                !access.keys || scope.pairing !== access.pairing ||
                scope.revision !== grant.body.revision ||
                !selected.has(scope.localpart)
              ) continue;
              const stream = keyStream({
                ...scope,
                server: ctx.server,
                grantRevision: scope.revision,
                source: thisNode,
                incarnation: scope.edge,
              });
              state.streams.set(streamKey(stream), stream);
            }
            for (const scope of stagedInboxScopes(conn)) {
              const stream = localInboxStream(scope, ctx.server, localNode);
              state.streams.set(streamKey(stream), stream);
            }
            return [...state.streams.values()];
          },
        };
      },
    };
  }

  private async completeBootstrap(conn: Conn, grant: Grant, localpart: string) {
    if (!this.access?.complete) return true;
    const { context, incarnation } = grant.body.transcript.body;
    const source = this.node ? 'home' : context.node;
    const [receipt] = await conn.query(
      `SELECT 1 FROM facade_link_applications WHERE peer=? AND source=? AND incarnation=? AND stream=? AND sequence=1 AND result_json=?`,
      [
        source,
        source,
        this.node ? context.id : incarnation,
        roamingStream(
          `@${localpart}:${context.server}`,
          grant.body.revision,
          6,
        ),
        canonicalJson({ kind: 'roaming-ready' }),
      ],
    );
    return !!receipt;
  }

  /** Match the first home-selected v3 bootstrap, not an arbitrary auth row. */
  async selectedByHome(pairing: string, localpart: string) {
    const grant = await this.grant(pairing);
    const [row] = await (await this.store.tenant(this.tenant.serverName)).query(
      `SELECT 1 FROM roaming_device_cuts WHERE ${where} AND sequence=1 AND bootstrap_hash IS NOT NULL`,
      [pairing, grant.body.revision, localpart, 'home'],
    );
    return !!row;
  }

  private async publishReady(grant: Grant, records: LinkRecord[]) {
    if (!this.access?.complete) return;
    const { context } = grant.body.transcript.body;
    if (context.id !== this.access.pairing) return;
    const server = await this.store.server();
    const peer = this.node ? 'home' : context.node;
    const source = this.node?.node ?? 'home';
    const incarnation = this.node?.incarnation ?? context.id;
    for (const localpart of this.access.selected) {
      const stream = roamingStream(
        `@${localpart}:${context.server}`,
        grant.body.revision,
        4,
      );
      const publishBootstrap = async (conn: Conn) => {
        if (!await this.canPublish(conn, grant, localpart)) return;
        // Only the exact v4 bootstrap's semantic terminal result witnesses
        // completion. A later head, received-only cut or empty journal cannot.
        const [row] = await conn.query(
          `SELECT p.record_json
           FROM facade_records r JOIN facade_record_payloads p ON p.id=r.id
           WHERE r.peer=? AND r.direction='out' AND r.source=? AND r.incarnation=?
           AND r.stream=?
           AND json_extract(p.record_json,'$.payload.body.fact.kind')='bootstrap'
           AND p.result_json=?
           ORDER BY r.sequence LIMIT 1`,
          [
            peer,
            source,
            incarnation,
            stream,
            canonicalJson({ kind: 'roaming-key-share', applied: true }),
          ],
        );
        if (!row) return;
        const boot =
          (JSON.parse(String(row.record_json)) as { payload: Signed<KeyView> })
            .payload.body;
        const view: KeyView = { ...boot, pos: 1 };
        const readyStream = keyStream(view, 6);
        if (
          (await conn.query(
            "SELECT 1 FROM facade_records WHERE peer=? AND direction='out' AND source=? AND incarnation=? AND stream=?",
            [
              peer,
              readyStream.source,
              readyStream.incarnation,
              readyStream.stream,
            ],
          )).length
        ) return;
        await requireDomainControl(conn, view);
        // The negotiated inbox owner starts with an empty retained window;
        // this marker attests readiness to process its first exact request.
        return await appendRecord(conn, peer, {
          ...readyStream,
          type: 'roaming',
          version: 6,
          operationId: 'ready:' + keyOperation(view),
          payload: {
            body: view,
            signature: await (this.node ?? this.tenant).signer().sign(
              canonicalJson(view),
            ),
          },
        });
      };
      const record = await server.tx(publishBootstrap);
      if (record && wasAppended(record)) records.push(record);
    }
  }

  private async publishKeys(
    grant: Grant,
    records: LinkRecord[],
  ): Promise<void> {
    if (!this.access?.devices || !this.access.keys) return;
    const { context } = grant.body.transcript.body;
    if (context.id !== this.access.pairing) return;
    const tenant = await this.store.tenant(this.tenant.serverName);
    const server = await this.store.server();
    const unchanged = signingFence(server);
    const remote = this.node ? 'home' : context.node;
    const canPublish = this.canPublish.bind(this);
    const checkTenant = this.checkTenant.bind(this);
    const serverName = this.tenant.serverName;
    const queue = new Map<string, { after: number; through: number }>();
    for (const localpart of this.access.selected) {
      queue.set(localpart, { after: 0, through: 0 });
    }
    // Append each account's continuation at the back of the current pass.
    // New intents beyond the pinned prefix belong to a future publication.
    for (const [localpart, cursor] of queue) {
      queue.delete(localpart);
      if (!await server.tx((conn) => canPublish(conn, grant, localpart))) {
        continue;
      }
      const work = await tenant.tx(async function prepareKeyBatch(conn) {
        conn.admit(unchanged);
        const identity = await tenantAuthority(conn);
        const [control] = await conn.query(
          'SELECT revision FROM facade_owner_activation WHERE pairing=?',
          [context.id],
        );
        if (!identity || !control) return null;
        const binding = {
          server: serverName,
          localpart,
          pairing: context.id,
          grantRevision: grant.body.revision,
          ownerRevision: Number(control.revision),
          source: identity.node,
          incarnation: identity.incarnation,
        };
        await checkTenant(conn, binding);
        const [applied] = await conn.query(
          `SELECT 1 FROM roaming_device_cuts WHERE ${where} AND sequence=1 AND bootstrap_hash IS NOT NULL`,
          [context.id, grant.body.revision, localpart, remote],
        );
        if (!applied) return null;
        const scope = {
          localpart,
          pairing: context.id,
          revision: grant.body.revision,
          home: identity.homeIncarnation,
          edge: identity.edgeIncarnation,
        };
        const args = [localpart, scope.pairing, scope.revision];
        let through = cursor.through;
        if (!through) {
          if (await beginKeyScope(conn, scope)) {
            publishAuthorityAtCommit(server, conn);
          }
          if (!await keyScopeMatches(conn, scope)) return null;
          await prepareRebalance(conn, scope);
          if (!await pinKeyIntents(conn, binding)) return null;
          const [tail] = await conn.query(
            'SELECT MAX(pos) AS pos FROM roaming_key_intents WHERE localpart=? AND pairing=? AND revision=? AND published=0',
            args,
          );
          through = Number(tail.pos ?? 0);
        } else if (!await keyScopeMatches(conn, scope)) {
          return null;
        }
        const rows = await conn.query(
          'SELECT pos,payload,device_cut,owner_revision FROM roaming_key_intents WHERE localpart=? AND pairing=? AND revision=? AND published=0 AND pos>? AND pos<=? ORDER BY pos LIMIT 128',
          [...args, cursor.after, through],
        );
        return { binding, scope, rows, through };
      });
      if (!work) continue;
      let after = cursor.after;
      for (const { pos, payload, device_cut, owner_revision } of work.rows) {
        const view: KeyView = {
          ...work.binding,
          ownerRevision: Number(owner_revision),
          deviceCut: Number(device_cut),
          home: work.scope.home,
          edge: work.scope.edge,
          pos: Number(pos),
          fact: JSON.parse(String(payload)) as KeyFact,
        };
        const signed = {
          body: view,
          signature: await (this.node ?? this.tenant).signer().sign(
            canonicalJson(view),
          ),
        };
        const record = await server.tx(async function appendKeyIntent(conn) {
          if (!await canPublish(conn, grant, localpart)) return null;
          await requireDomainControl(conn, view);
          return await appendRecord(conn, remote, {
            ...keyStream(view),
            ...ROAMING_KEYS_CAPABILITY,
            operationId: keyOperation(view),
            payload: signed,
          });
        });
        if (!record) break;
        // A retained append is as durable as a new one. A refused tenant
        // pointer stays repairable on the next invocation, behind this cursor.
        after = view.pos;
        if (wasAppended(record)) records.push(record);
        await repairPublishedRoamingPointer(function repairKeyPointer() {
          return tenant.execute(
            'UPDATE roaming_key_intents SET published=1 WHERE localpart=? AND pairing=? AND revision=? AND pos=?',
            [localpart, work.scope.pairing, work.scope.revision, view.pos],
          );
        });
      }
      if (
        work.rows.length &&
        after === Number(work.rows.at(-1)!.pos) &&
        after < work.through
      ) {
        queue.set(localpart, { after, through: work.through });
      }
    }
  }

  /** Server journal append is idempotent after a crash. Tenant intent remains
   * until it names the immutable journal record, never until mere send. */
  async publish(
    pairing: string,
    changed?: (streams: readonly Stream[]) => void,
  ): Promise<boolean> {
    const grant = await this.grant(pairing);
    const { context } = grant.body.transcript.body;
    const tenant = await this.store.tenant(this.tenant.serverName);
    const server = await this.store.server();
    const records: LinkRecord[] = [];
    const deferred = new Set<string>();
    try {
      for (
        const version of this.access?.pairing === pairing
          ? [1, 2, ...(this.access.devices ? [3] : [])]
          : [1]
      ) {
        const table = cutTable(version);
        const rows = await tenant.query(
          `SELECT signed_json FROM ${table}
      WHERE pairing=? AND grant_revision=? AND source=? AND record_hash IS NULL
      ORDER BY localpart,sequence`,
          [pairing, grant.body.revision, this.node?.node ?? 'home'],
        );
        for (const row of rows) {
          const signed: Signed<RoamingView> = JSON.parse(
            String(row.signed_json),
          );
          const view = signed.body;
          if (deferred.has(view.localpart)) continue;
          const record = await server.tx(async (conn) => {
            if (!await this.canPublish(conn, grant, view.localpart)) {
              return null;
            }
            await requireDomainControl(conn, view);
            const record = await appendRecord(
              conn,
              this.node ? 'home' : context.node,
              {
                ...wireStream(view),
                ...(version === 3
                  ? ROAMING_DEVICES_CAPABILITY
                  : version === 2
                  ? ROAMING_ACCESS_CAPABILITY
                  : ROAMING_CAPABILITY),
                operationId: operation(view),
                payload: signed,
              },
            );
            if (record.sequence !== view.sequence) {
              diverged('roaming source cut changed');
            }
            return record;
          });
          if (!record) {
            // Keep this account's unpublished prefix intact for the next pass.
            deferred.add(view.localpart);
            continue;
          }
          if (wasAppended(record)) records.push(record);
          await repairPublishedRoamingPointer(function repairCutPointer() {
            return tenant.execute(
              `UPDATE ${table} SET record_hash=? WHERE ${where} AND sequence=?`,
              [record.hash, ...rowKey(view), view.sequence],
            );
          });
        }
      }
      await this.publishKeys(grant, records);
      await this.publishInbox(grant, records);
      await this.publishReady(grant, records);
    } finally {
      // The journal commit, not the tenant pointer repair, owns the wake.
      if (changed) notifyExportChange(records, changed);
    }
    return records.length > 0;
  }

  async verify(pairing: string, records: readonly LinkRecord[]) {
    if (!records.length) return;
    const grant = await this.grant(pairing);
    const source = this.node ? 'home' : grant.body.transcript.body.context.node;
    for (const record of records) {
      await verifyRoamingRecord(record, grant, source);
    }
  }

  async apply(
    journal: Journal,
    stream: Stream,
    pairing: string,
    changed?: (streams: readonly Stream[]) => void,
  ): Promise<boolean> {
    const peer = this.node ? 'home' : stream.source;
    const stage = await journal.nextTenantStage(peer, stream);
    if (!stage) return false;
    const { record } = stage;
    const tenant = await this.store.tenant(this.tenant.serverName);
    const prior = await readLinkApplication(tenant, peer, record);
    const { store, tenant: { serverName } } = this;
    async function keyResult(
      application: { result: unknown; projectionRevision: number },
    ) {
      const { keyPoolChanged, ...result } = object(application.result);
      await tenantChangesCommitted(
        store,
        serverName,
        application.projectionRevision,
        keyPoolChanged === true,
        'replica',
      );
      return result;
    }
    function roamingResult(application: { result: unknown }) {
      // Native room ordering is home-local evidence, not a wire position.
      const { roomRetirement: _local, ...result } = object(application.result);
      return Promise.resolve(result);
    }
    // Replay only the exact committed result. Current authority governs new
    // semantic effects, not completion of this earlier transaction.
    if (prior) {
      return await journal.finishTenantStage(
        stage,
        tenant,
        prior,
        record.version === 4 ? keyResult : roamingResult,
      );
    }
    const server = await this.store.server(), unchanged = signingFence(server);
    const grant = await this.grant(pairing);
    if (record.version === 4 || record.version === 6) {
      const receipt = await this.applyKeys(
        tenant,
        peer,
        record,
        grant,
        changed,
      );
      return await journal.finishTenantStage(
        stage,
        tenant,
        receipt,
        record.version === 4 ? keyResult : roamingResult,
      );
    }
    if (record.version === 5) {
      const receipt = await this.applyInbox(
        tenant,
        peer,
        record,
        grant,
        changed,
      );
      return await journal.finishTenantStage(
        stage,
        tenant,
        receipt,
        roamingResult,
      );
    }
    const signed = await verifyRoamingRecord(
      record,
      grant,
      this.node ? 'home' : grant.body.transcript.body.context.node,
    );
    const view = signed!.body;
    const table = cutTable(record.version);
    const accessSelected = this.access?.pairing === pairing &&
      this.access.selected.has(view.localpart);
    await server.tx(async (conn) => {
      await this.checkServer(conn, grant, view.localpart);
      await requireDomainControl(conn, view);
    });
    await requireRoamingDeviceSelection(
      record,
      () => this.deviceSelection(pairing, grant.body.revision, record),
    );
    const captureCut = this.capture.bind(this, server);
    const home = !this.node;
    const receipt = await commitLinkApplication(
      tenant,
      peer,
      record,
      async function applyRoamingCut(conn) {
        let bootstrap = record.hash;
        let previous = 0;
        if (view.sequence > 1) {
          const [prior] = await conn.query(
            `SELECT record_hash,bootstrap_hash,signed_json FROM ${table} WHERE ${where} AND sequence=?`,
            [...rowKey(view), view.sequence - 1],
          );
          if (
            !prior || prior.record_hash !== record.previous ||
            !prior.bootstrap_hash
          ) diverged('roaming suffix lacks applied predecessor');
          bootstrap = String(prior.bootstrap_hash);
          if (view.state.deviceCut) {
            previous = viewOf(JSON.parse(String(prior.signed_json)).body, 3)
              .state.deviceCut!.through;
          }
        }
        const authority = view.state.authority;
        if (
          authority &&
          !accessSelected
        ) {
          throw new LinkError(
            'LINK_UNAVAILABLE',
            'roaming access is not selected',
            503,
          );
        }
        const beforeAuthority = conn.writes;
        const acceptance = authority &&
          await applyRoamingAccess(conn, view, { ...view.state, authority });
        // The v2 bootstrap also enables local access capture. Later cuts
        // that only retain a receipt do not change the local authority view.
        const accessChanged = authority &&
          (view.sequence === 1 || conn.writes > beforeAuthority);
        let devicesChanged = false;
        let effect: readonly Stream[] | undefined;
        if (view.state.deviceCut) {
          devicesChanged = await applyDeviceCut(
            conn,
            view,
            view.state.deviceCut,
            previous,
          );
          if (home) {
            const captured = await captureCut(conn, grant, view.localpart, 3);
            if (captured.inserted) effect = [wireStream(captured.view)];
          }
        }
        if (accessChanged || devicesChanged) {
          publishAuthorityAtCommit(server, conn);
        }
        await conn.execute(
          `INSERT INTO ${table} VALUES(?,?,?,?,?,?,?,?)`,
          [
            ...rowKey(view),
            view.sequence,
            canonicalJson(signed),
            record.hash,
            bootstrap,
          ],
        );
        return {
          effect,
          result: {
            kind: 'roaming-cut',
            bootstrap,
            cut: { sequence: record.sequence, hash: record.hash },
            ...(acceptance ?? {}),
          },
        };
      },
      {
        // Settlement is owed once its tenant intent commits, even if the
        // inbound journal completion must retry from the exact receipt.
        committed: changed,
        admit: async (conn) => {
          conn.admit(unchanged);
          await this.checkTenant(conn, view);
        },
      },
    );
    return await journal.finishTenantStage(
      stage,
      tenant,
      receipt,
      roamingResult,
    );
  }

  private async applyKeys(
    tenant: Database,
    peer: string,
    record: LinkRecord,
    grant: Grant,
    changed?: (streams: readonly Stream[]) => void,
  ) {
    const view = await verifyKeyRecord(
      record,
      grant,
      this.node ? 'home' : grant.body.transcript.body.context.node,
    );
    const ready = record.version === 6;
    if (
      !this.access?.keys || !this.access.devices ||
      (ready && !this.access.complete) ||
      this.access.pairing !== view.pairing ||
      !this.access.selected.has(view.localpart)
    ) {
      throw new LinkError(
        'LINK_UNAVAILABLE',
        'roaming key shares are not selected',
        503,
      );
    }
    const server = await this.store.server(), unchanged = signingFence(server);
    const node = this.node;
    await server.tx(async (conn) => {
      await this.checkServer(conn, grant, view.localpart);
      await requireDomainControl(conn, view);
    });
    return await commitLinkApplication<
      { kind: string; applied?: boolean; keyPoolChanged?: boolean },
      readonly Stream[]
    >(
      tenant,
      peer,
      record,
      async function applyKeyShare(conn) {
        const [applied] = await conn.query(
          `SELECT 1 FROM roaming_device_cuts WHERE ${where} AND sequence=? AND bootstrap_hash IS NOT NULL`,
          [...rowKey(view), view.deviceCut],
        );
        if (!applied) {
          throw new LinkError(
            'LINK_UNAVAILABLE',
            'key shares await device cut',
            503,
          );
        }
        const scope = { ...view, revision: view.grantRevision };
        if (ready) {
          const [key] = await conn.query(
            'SELECT ready FROM roaming_key_scopes WHERE localpart=?',
            [view.localpart],
          );
          if (!key?.ready || !await keyScopeMatches(conn, scope)) {
            throw new LinkError(
              'LINK_UNAVAILABLE',
              'ready receipt awaits reciprocal key scope',
              503,
            );
          }
          publishAuthorityAtCommit(server, conn);
          return { result: { kind: 'roaming-ready' } };
        }
        const started = await beginKeyScope(conn, scope);
        const eligible = await keyScopeMatches(conn, scope);
        const before = (await syncStreamHeads(conn)).keyPools;
        const bootstrapApplied = eligible &&
          await applyKeyFact(conn, scope, view.source === 'home', view.fact);
        if (started || bootstrapApplied) publishAuthorityAtCommit(server, conn);
        const [staged] = stagedKeyScopes(conn);
        const effect = staged && [keyStream({
          ...view,
          source: node?.node ?? 'home',
          incarnation: node?.incarnation ?? view.home,
        })];
        return {
          effect,
          result: {
            kind: 'roaming-key-share',
            applied: !!eligible,
            keyPoolChanged: (await syncStreamHeads(conn)).keyPools > before,
          },
        };
      },
      {
        committed: changed,
        admit: async (conn) => {
          conn.admit(unchanged);
          await this.checkTenant(conn, view);
        },
      },
    );
  }

  private async publishInbox(
    grant: Grant,
    records: LinkRecord[],
  ): Promise<void> {
    if (!this.access?.inbox) return;
    const { context } = grant.body.transcript.body;
    if (!selectedPairing(this.access, context.id)) return;
    const server = await this.store.server(), unchanged = signingFence(server);
    const tenant = await this.store.tenant(context.server);
    const remote = this.node ? 'home' : context.node;
    const canPublish = this.canPublish.bind(this);
    for (const localpart of this.access.selected) {
      if (!await server.tx((conn) => canPublish(conn, grant, localpart))) {
        continue;
      }
      const scope = scopeKey({
        pairing: context.id,
        revision: grant.body.revision,
        localpart,
      });
      const work = await tenant.tx(async (conn) => {
        conn.admit(unchanged);
        const identity = await tenantAuthority(conn);
        const [control] = await conn.query(
          'SELECT revision FROM facade_owner_activation WHERE pairing=?',
          [context.id],
        );
        if (!identity || !control) return null;
        const view = {
          server: context.server,
          pairing: context.id,
          grantRevision: grant.body.revision,
          ownerRevision: Number(control.revision),
          localpart,
          source: identity.node,
          incarnation: identity.incarnation,
        };
        await this.checkTenant(conn, view);
        const rows = await conn.query(
          'SELECT pos,fact,owner_revision FROM roaming_inbox_facts WHERE scope=? AND published=0 ORDER BY pos LIMIT 128',
          [scope],
        );
        for (const row of rows) {
          if (row.owner_revision !== null) continue;
          await conn.execute(
            'UPDATE roaming_inbox_facts SET owner_revision=? WHERE scope=? AND pos=? AND owner_revision IS NULL',
            [view.ownerRevision, scope, Number(row.pos)],
          );
          row.owner_revision = view.ownerRevision;
        }
        return { view, rows };
      }, { mode: 'immediate' });
      if (!work) continue;
      for (const row of work.rows) {
        const view: InboxView = {
          ...work.view,
          pos: Number(row.pos),
          ownerRevision: Number(row.owner_revision),
          fact: JSON.parse(String(row.fact)) as InboxFact,
        };
        const payload = {
          body: view,
          signature: await (this.node ?? this.tenant).signer().sign(
            canonicalJson(view),
          ),
        };
        const record = await server.tx(async function appendInboxFact(conn) {
          if (!await canPublish(conn, grant, localpart)) return null;
          await requireDomainControl(conn, view);
          return await appendRecord(conn, remote, {
            ...inboxStream(view),
            ...ROAMING_INBOX_CAPABILITY,
            operationId: inboxOperation(view),
            payload,
          });
        });
        if (!record) break;
        if (wasAppended(record)) records.push(record);
        await repairPublishedRoamingPointer(function repairInboxPointer() {
          return tenant.execute(
            'UPDATE roaming_inbox_facts SET published=1 WHERE scope=? AND pos=?',
            [scope, view.pos],
          );
        });
      }
    }
  }

  private async applyInbox(
    tenant: Database,
    peer: string,
    record: LinkRecord,
    grant: Grant,
    changed?: (streams: readonly Stream[]) => void,
  ) {
    const view = await verifyInboxRecord(record, grant, peer);
    if (
      !this.access?.inbox || this.access.pairing !== view.pairing ||
      !this.access.selected.has(view.localpart)
    ) {
      throw new LinkError(
        'LINK_UNAVAILABLE',
        'roaming inbox is not selected',
        503,
      );
    }
    const server = await this.store.server(), unchanged = signingFence(server);
    await server.tx(async (conn) => {
      await this.checkServer(conn, grant, view.localpart);
      await requireDomainControl(conn, view);
    });
    const scope: InboxScope = { ...view, revision: view.grantRevision };
    const node = this.node;
    return await commitLinkApplication(
      tenant,
      peer,
      record,
      async function applyRoamingInbox(conn) {
        const [creation] = await conn.query(
          "SELECT 1 FROM authority_facts WHERE id=? AND localpart=? AND kind='device'",
          [view.fact.device, view.localpart],
        );
        if (!creation) {
          throw new LinkError(
            'LINK_UNAVAILABLE',
            'inbox awaits device creation',
            503,
          );
        }
        await applyInboxFact(conn, scope, view.source, view.fact);
        return {
          result: { kind: 'roaming-inbox', pos: view.pos },
          effect: stagedInboxScopes(conn).length
            ? [localInboxStream(scope, view.server, node)]
            : undefined,
        };
      },
      {
        committed: changed,
        admit: async (conn) => {
          conn.admit(unchanged);
          await this.checkTenant(conn, view);
        },
      },
    );
  }

  /** Distinguish durable receipt from missing wire work. Only the requested
   * cut (not an arbitrary later sequence or a transport ACK) can attest it. */
  async applied(
    journal: Journal,
    peer: string,
    direction: 'in' | 'out',
    stream: Stream,
    pairing: string,
    rawCut: Cut,
    bootstrap: string,
    observe: ObserveCut,
  ) {
    const wanted = cutOf(rawCut);
    digest(bootstrap);
    if (!wanted.sequence) bad('roaming requires a nonempty cut');
    observe(pairing, stream.stream);
    const heads = direction === 'in'
      ? await journal.heads(peer, 'in', stream)
      : await journal.acknowledged(peer, stream);
    if (heads.applied.sequence < wanted.sequence) {
      // An outbound receipt is applied at the peer and needs a new wire ACK
      // even if we know its input was received there.
      throw new ReplicaCutPending(
        pairing,
        stream.stream,
        direction === 'out' || heads.received.sequence < wanted.sequence,
        heads.applied.sequence,
      );
    }
    const receipt = await journal.result(peer, direction, stream, wanted);
    const result = object(receipt?.result);
    const { accepted, sealed, used, retired, ...proof } = result;
    if (
      canonicalJson(proof) !==
        canonicalJson({ kind: 'roaming-cut', bootstrap, cut: wanted }) ||
      (roamingCapability(stream)?.version === 1 &&
        (accepted !== undefined || sealed !== undefined || used !== undefined ||
          retired !== undefined))
    ) {
      diverged(
        'roaming application does not attest the requested bootstrap cut',
      );
    }
    return wanted;
  }
}
