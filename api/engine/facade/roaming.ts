// Dormant semantic retention: neither a pinned source cut nor an applied peer
// receipt installs login authority. The later activation owner must choose and
// recheck the exact complete cut under its normal admission fence.
import { canonicalJson } from '#engine/canonical.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';
import type { Conn } from '#engine/store/db.ts';
import type { Store } from '#engine/store/index.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import {
  commitLinkApplication,
  readLinkApplication,
} from '#engine/tenant/link-applications.ts';
import { tenantAuthority } from '#engine/tenant/session-authority.ts';
import { checkLocalpart } from '#engine/tenant/users.ts';
import { createHash } from 'node:crypto';
import {
  type DomainBinding,
  requireAccountExport,
  requireAccountSelection,
  requireDomainControl,
} from './domain-control.ts';
import type { NodeIdentity } from './identity.ts';
import { appendRecord, type Journal } from './journal.ts';
import { notifyExportChange } from './export-wakes.ts';
import type { Grant, Pairings, Signed } from './pairing.ts';
import {
  type Cut,
  cutOf,
  integer,
  LinkError,
  type LinkRecord,
  object,
  ROAMING_CAPABILITY,
  roamingStream,
  type Stream,
  text,
} from './protocol.ts';
import { type ObserveCut, ReplicaCutPending } from './readiness.ts';
import { signingFence } from './signing-authority.ts';

type Snapshot = {
  deactivated: boolean;
  devices: { id: string; incarnation: string; name: string | null }[];
  sessions: {
    digest: string;
    device: string;
    incarnation: string;
    expires: number | null;
    barriers: string[];
  }[];
};
type RoamingView = DomainBinding & {
  kind: 'bootstrap' | 'suffix';
  sequence: number;
  state: Snapshot;
};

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
function viewOf(raw: unknown): RoamingView {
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
    if (ids.get(device) !== incarnation) {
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
  const view = {
    kind,
    sequence,
    server: text(body.server),
    pairing: text(body.pairing),
    grantRevision: integer(body.grantRevision, 1),
    ownerRevision: integer(body.ownerRevision, 1),
    localpart: localpartOf(body.localpart),
    source: text(body.source),
    incarnation: text(body.incarnation),
    state: { deactivated: state.deactivated, devices, sessions },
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
  ),
});
const rowKey = (
  view: Pick<RoamingView, 'pairing' | 'grantRevision' | 'localpart' | 'source'>,
) => [view.pairing, view.grantRevision, view.localpart, view.source];
const where = 'pairing=? AND grant_revision=? AND localpart=? AND source=?';
const operation = (view: RoamingView) =>
  'roaming:' + createHash('sha256').update(canonicalJson(view)).digest('hex');

/** Intrinsic and grant verification before a received cursor can move. Apply
 * rechecks the control and selection using the owning files' commit fences. */
export async function verifyRoamingRecord(
  record: LinkRecord,
  grant: Grant,
  source: string,
) {
  if (
    record.type !== ROAMING_CAPABILITY.type ||
    record.version !== ROAMING_CAPABILITY.version
  ) {
    throw new LinkError(
      'LINK_CAPABILITY_MISMATCH',
      'unsupported roaming record',
    );
  }
  const envelope = object(record.payload);
  const signed = {
    body: viewOf(envelope.body),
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
async function snapshot(
  conn: Conn,
  localpart: string,
  source: string,
  incarnation: string,
): Promise<Snapshot> {
  const [user] = await conn.query(
    'SELECT deactivated FROM users WHERE localpart=?',
    [localpart],
  );
  if (!user) mismatch('roaming account is absent');
  const devices = (await conn.query(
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
  const inventory = new Map(
    devices.map(({ id, incarnation }) => [id, incarnation]),
  );
  const sessions = (await conn.query(
    `
    SELECT t.token,t.device_id,t.expires_ms,s.device_incarnation,s.barriers FROM access_tokens t
    JOIN session_authority s ON s.hash=t.token AND s.localpart=t.localpart AND s.device_id=t.device_id
    JOIN authority_devices a ON a.localpart=t.localpart AND a.device_id=t.device_id AND a.generation=t.generation AND a.incarnation=s.device_incarnation
    WHERE t.localpart=? AND s.node=? AND s.incarnation=? AND s.refresh=0 ORDER BY t.token
  `,
    [localpart, source, incarnation],
  )).filter((row) =>
    inventory.get(String(row.device_id)) === row.device_incarnation
  ).map((row) => ({
    digest: String(row.token),
    device: String(row.device_id),
    incarnation: String(row.device_incarnation),
    expires: row.expires_ms === null ? null : Number(row.expires_ms),
    barriers: JSON.parse(String(row.barriers)) as string[],
  }));
  return { deactivated: user.deactivated === 1, devices, sessions };
}

export class RoamingCuts {
  constructor(
    private readonly store: Store,
    private readonly tenant: Tenant,
    private readonly pairings: Pairings,
    private readonly node?: NodeIdentity,
  ) {}

  private async grant(pairing: string): Promise<Grant> {
    const connection = this.node
      ? null
      : await this.pairings.connection(pairing);
    const grant = this.node ? await this.pairings.active() : connection?.grant;
    const transcript = grant?.body.transcript.body;
    if (
      !grant || !transcript || (!this.node && connection?.state !== 'paired') ||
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

  private async checkServer(conn: Conn, grant: Grant, localpart: string) {
    const { context } = grant.body.transcript.body;
    const [row] = await conn.query(
      'SELECT state,grant_json FROM facade_pairings WHERE id=? AND side=?',
      [context.id, this.node ? 'facade' : 'home'],
    );
    if (row?.state !== 'paired' || row.grant_json !== canonicalJson(grant)) {
      mismatch('roaming grant changed');
    }
    if (!this.node) {
      await requireAccountExport(conn, {
        peer: context.node,
        pairing: context.id,
        server: context.server,
        localpart,
      });
    }
  }

  private async checkTenant(conn: Conn, view: DomainBinding) {
    await requireDomainControl(conn, view);
    if (this.node) await requireAccountSelection(conn, view);
  }

  /** No runtime caller selects a roaming account in this slice. A future
   * writer pins the baseline before publishing and appends newer owner cuts
   * without replacing that baseline, even if the first response is lost. */
  async pin(pairing: string, requested: string) {
    const localpart = localpartOf(requested);
    const grant = await this.grant(pairing);
    const server = await this.store.server(), unchanged = signingFence(server);
    await server.tx((conn) => this.checkServer(conn, grant, localpart));
    return await (await this.store.tenant(this.tenant.serverName)).tx(
      async (conn) => {
        conn.admit(unchanged);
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
          `SELECT sequence,signed_json FROM roaming_link_cuts WHERE ${where} ORDER BY sequence DESC LIMIT 1`,
          rowKey(binding),
        );
        const state = await snapshot(
          conn,
          localpart,
          binding.source,
          binding.incarnation,
        );
        if (
          last &&
          canonicalJson(JSON.parse(String(last.signed_json)).body.state) ===
            canonicalJson(state)
        ) {
          return Number(last.sequence);
        }
        const sequence = Number(last?.sequence ?? 0) + 1;
        const body = viewOf({
          ...binding,
          sequence,
          kind: sequence === 1 ? 'bootstrap' : 'suffix',
          state,
        });
        const signed = {
          body,
          signature: await (this.node ?? this.tenant).signer().sign(
            canonicalJson(body),
          ),
        };
        await conn.execute(
          'INSERT INTO roaming_link_cuts VALUES(?,?,?,?,?,?,NULL,NULL)',
          [...rowKey(binding), sequence, canonicalJson(signed)],
        );
        return sequence;
      },
    );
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
    const rows = await tenant.query(
      `SELECT signed_json FROM roaming_link_cuts
      WHERE pairing=? AND grant_revision=? AND source=? AND record_hash IS NULL
      ORDER BY localpart,sequence`,
      [pairing, grant.body.revision, this.node?.node ?? 'home'],
    );
    const records: LinkRecord[] = [];
    for (const row of rows) {
      const signed: Signed<RoamingView> = JSON.parse(String(row.signed_json));
      const view = signed.body;
      const record = await server.tx(async (conn) => {
        await this.checkServer(conn, grant, view.localpart);
        await requireDomainControl(conn, view);
        const record = await appendRecord(
          conn,
          this.node ? 'home' : context.node,
          {
            ...wireStream(view),
            ...ROAMING_CAPABILITY,
            operationId: operation(view),
            payload: signed,
          },
        );
        if (record.sequence !== view.sequence) {
          diverged('roaming source cut changed');
        }
        return record;
      });
      await tenant.execute(
        `UPDATE roaming_link_cuts SET record_hash=? WHERE ${where} AND sequence=?`,
        [record.hash, ...rowKey(view), view.sequence],
      );
      records.push(record);
    }
    if (changed) notifyExportChange(records, changed);
    return rows.length > 0;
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
  ): Promise<boolean> {
    const peer = this.node ? 'home' : stream.source;
    const stage = await journal.nextTenantStage(peer, stream);
    if (!stage) return false;
    const { record } = stage;
    const tenant = await this.store.tenant(this.tenant.serverName);
    const prior = await readLinkApplication(tenant, peer, record);
    function roamingResult(application: { result: unknown }) {
      return Promise.resolve(application.result);
    }
    // Replay only the exact committed result. Current authority governs new
    // semantic effects, not completion of this earlier transaction.
    if (prior) {
      return await journal.finishTenantStage(
        stage,
        tenant,
        prior,
        roamingResult,
      );
    }
    const server = await this.store.server(), unchanged = signingFence(server);
    const grant = await this.grant(pairing);
    const signed = await verifyRoamingRecord(
      record,
      grant,
      this.node ? 'home' : grant.body.transcript.body.context.node,
    );
    const view = signed.body;
    await server.tx(async (conn) => {
      await this.checkServer(conn, grant, view.localpart);
      await requireDomainControl(conn, view);
    });
    const receipt = await commitLinkApplication(
      tenant,
      peer,
      record,
      async (conn) => {
        let bootstrap = record.hash;
        if (view.sequence > 1) {
          const [prior] = await conn.query(
            `SELECT record_hash,bootstrap_hash FROM roaming_link_cuts WHERE ${where} AND sequence=?`,
            [...rowKey(view), view.sequence - 1],
          );
          if (
            !prior || prior.record_hash !== record.previous ||
            !prior.bootstrap_hash
          ) diverged('roaming suffix lacks applied predecessor');
          bootstrap = String(prior.bootstrap_hash);
        }
        await conn.execute(
          'INSERT INTO roaming_link_cuts VALUES(?,?,?,?,?,?,?,?)',
          [
            ...rowKey(view),
            view.sequence,
            canonicalJson(signed),
            record.hash,
            bootstrap,
          ],
        );
        return {
          result: {
            kind: 'roaming-cut',
            bootstrap,
            cut: { sequence: record.sequence, hash: record.hash },
          },
        };
      },
      {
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
    if (
      canonicalJson(receipt?.result ?? null) !==
        canonicalJson({ kind: 'roaming-cut', bootstrap, cut: wanted })
    ) {
      diverged(
        'roaming application does not attest the requested bootstrap cut',
      );
    }
    return wanted;
  }
}
