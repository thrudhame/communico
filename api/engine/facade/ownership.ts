// Home-signed first-ingress ownership policy. Per-file activation is durable;
// the journal apply ACK follows BOTH files, never merely a received policy.
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { publishAuthorityAtCommit } from './authority-publication.ts';
import {
  verificationFence,
  VerificationUnavailable,
} from './signing-authority.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';
import type { Conn, Database } from '#engine/store/db.ts';
import type { Store } from '#engine/store/index.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import {
  acceptsTenantAuthority,
  activateTenantAuthority,
  ownerUnavailable,
  tenantAuthority,
} from '#engine/tenant/session-authority.ts';
import {
  type DeviceLane,
  installDeviceWireLane,
  installedDeviceWireLane,
  reserveDeviceWireLane,
} from '#engine/tenant/device-stream.ts';
import { domainOf } from '#engine/ids.ts';
import { withRemoteSigningStates } from '#engine/server/remote-devices.ts';
import {
  RemoteSignatureCutMissing,
  type RemoteSignatureCuts,
} from '#engine/tenant/signature-bootstrap.ts';
import type { NodeIdentity } from './identity.ts';
import {
  applyCustodyControl,
  applyOwnerControlHead,
} from './egress-custody.ts';
import { appendRecord, type Journal } from './journal.ts';
import type { Grant, Pairings, Signed } from './pairing.ts';
import {
  integer,
  LINK_SUPPORTED,
  LinkError,
  negotiate,
  object,
  OWNER_CONTROL_CAPABILITY,
  OWNER_REPLACEMENT_CAPABILITY,
  RETAINED_CUSTODY_CAPABILITY,
  type Stream,
  text,
} from './protocol.ts';

export type PublicationIdentity = {
  node: string;
  incarnation: string;
  domain: string;
};
export type OwnerControl = {
  kind: 'owner-control';
  server: string;
  pairing: string;
  revision: number;
  grantRevision: number;
  policy: 'first-ingress';
  collision: 'home-wins';
  nodes: {
    node: string;
    incarnation: string;
    lane: DeviceLane;
  }[];
  retiredEdgeIncarnations?: string[];
  required: { type: string; version: number }[];
};

/** Read activation in the owning file's current attempt, scoped to its subject. */
export async function readOwnerScopeRevision(
  conn: Conn,
  pairing: string,
  scope: string,
): Promise<
  Readonly<{ pairing: string; scope: string; revision: number }> | null
> {
  const [activation] = await conn.query(
    'SELECT revision FROM facade_owner_activation WHERE pairing=?',
    [pairing],
  );
  return activation
    ? { pairing, scope, revision: Number(activation.revision) }
    : null;
}

function hash(raw: unknown): string {
  return createHash('sha256').update(canonicalJson(raw)).digest('hex');
}
function unavailable(): never {
  throw new MatrixError(503, 'M_UNAVAILABLE', 'ownership control unavailable');
}
function mismatch(message: string): never {
  throw new LinkError('LINK_IDENTITY_MISMATCH', message, 403);
}

/** Read-only consumers never initialize missing composition authority. */
export async function readPublicationIdentity(
  db: Pick<Database, 'query'>,
): Promise<PublicationIdentity | null> {
  const [held] = await db.query(
    'SELECT node,incarnation,domain FROM publication_domain WHERE singleton=1',
  );
  return held
    ? {
      node: String(held.node),
      incarnation: String(held.incarnation),
      domain: String(held.domain),
    }
    : null;
}

/** One boot-independent publication domain. Call only from node composition,
 * never infer the local node from an imported record. Restore fencing is separate. */
export async function publicationIdentity(
  db: Database,
  node: string,
): Promise<PublicationIdentity> {
  text(node);
  const candidate = {
    node,
    incarnation: crypto.randomUUID(),
    domain: crypto.randomUUID(),
  };
  return await db.tx(async (conn) => {
    const held = await readPublicationIdentity(conn);
    if (held) {
      if (held.node !== node) {
        mismatch('publication domain belongs to another node');
      }
      return held;
    }
    await conn.execute(
      'INSERT INTO publication_domain(singleton,node,incarnation,domain) VALUES(1,?,?,?)',
      [node, candidate.incarnation, candidate.domain],
    );
    return candidate;
  });
}

function deviceLaneOf(raw: unknown, index: number): DeviceLane {
  const lane = object(raw);
  const offset = integer(lane.offset, 1);
  const stride = integer(lane.stride, 1);
  const last = Object.hasOwn(lane, 'last')
    ? integer(lane.last, offset)
    : undefined;
  if (
    stride !== 2 ||
    (last === undefined
      ? offset !== index + 1
      : index !== 1 || offset % 2 !== 1 || last % 2 !== 1)
  ) {
    throw new LinkError(
      'LINK_BAD_RECORD',
      'invalid disjoint device-stream lane',
      400,
    );
  }
  return { offset, stride, ...(last === undefined ? {} : { last }) };
}

function ownerControlReader(
  nodes: OwnerControl['nodes'],
  retired?: OwnerControl['retiredEdgeIncarnations'],
) {
  return retired || nodes[1].lane.last !== undefined
    ? OWNER_REPLACEMENT_CAPABILITY
    : OWNER_CONTROL_CAPABILITY;
}

function requireOwnerControlReader(body: OwnerControl, version: number) {
  const reader = ownerControlReader(body.nodes, body.retiredEdgeIncarnations);
  if (
    version !== reader.version ||
    !body.required.some(function advertisesOwnerReader(item) {
      return item.type === reader.type && item.version === version;
    })
  ) {
    throw new LinkError(
      'LINK_CAPABILITY_MISMATCH',
      'ownership record differs from signed reader',
    );
  }
}

function controlOf(raw: unknown): OwnerControl {
  const row = object(raw);
  if (
    row.kind !== 'owner-control' || row.policy !== 'first-ingress' ||
    row.collision !== 'home-wins'
  ) {
    throw new LinkError('LINK_BAD_RECORD', 'unsupported ownership policy', 400);
  }
  if (!Array.isArray(row.nodes) || row.nodes.length !== 2) {
    throw new LinkError(
      'LINK_BAD_RECORD',
      'F2 requires home and one facade',
      400,
    );
  }
  const server = text(row.server);
  const required = negotiate(
    { protocol: { major: 1, minor: 0 }, server, required: row.required },
    server,
    LINK_SUPPORTED,
  ).required;
  const nodes = row.nodes.map((raw, index) => {
    const node = object(raw);
    return {
      node: text(node.node),
      incarnation: text(node.incarnation),
      lane: deviceLaneOf(node.lane, index),
    };
  });
  if (nodes[0].node !== 'home' || nodes[1].node === 'home') {
    mismatch('invalid ownership nodes');
  }
  const retired = Object.hasOwn(row, 'retiredEdgeIncarnations')
    ? retiredSourcesOf(row.retiredEdgeIncarnations, nodes[1].incarnation)
    : undefined;
  const reader = ownerControlReader(nodes, retired);
  if (
    !required.some((item) =>
      item.type === reader.type && item.version === reader.version
    )
  ) {
    throw new LinkError(
      'LINK_CAPABILITY_MISMATCH',
      'ownership reader must be required',
    );
  }
  return {
    kind: 'owner-control',
    server,
    pairing: text(row.pairing),
    revision: integer(row.revision, 1),
    grantRevision: integer(row.grantRevision, 1),
    policy: 'first-ingress',
    collision: 'home-wins',
    nodes,
    ...(retired ? { retiredEdgeIncarnations: retired } : {}),
    required,
  };
}

function retiredSourcesOf(raw: unknown, current: string): string[] {
  if (!Array.isArray(raw) || !raw.length) {
    mismatch('invalid historical ownership sources');
  }
  const sources = raw.map((source) => text(source));
  if (
    sources.includes(current) ||
    canonicalJson(sources) !== canonicalJson([...new Set(sources)].sort())
  ) {
    mismatch('invalid historical ownership sources');
  }
  return sources;
}

async function install(
  conn: Conn,
  signed: Signed<OwnerControl>,
): Promise<boolean> {
  const body = signed.body;
  const digest = hash(body);
  const [current] = await conn.query(
    'SELECT revision,body_hash FROM facade_owner_activation WHERE pairing=?',
    [body.pairing],
  );
  if (
    current &&
    (Number(current.revision) > body.revision ||
      (Number(current.revision) === body.revision &&
        current.body_hash !== digest))
  ) {
    throw new LinkError(
      'LINK_DIVERGED',
      'ownership control regressed or changed',
    );
  }
  const [held] = await conn.query(
    'SELECT body_hash FROM facade_owner_controls WHERE pairing=? AND revision=?',
    [body.pairing, body.revision],
  );
  if (held && held.body_hash !== digest) {
    throw new LinkError('LINK_DIVERGED', 'ownership revision collision');
  }
  if (current?.body_hash === digest) return false;
  await conn.execute(
    'INSERT INTO facade_owner_controls(pairing,revision,body_hash,signed_json) VALUES(?,?,?,?) ON CONFLICT(pairing,revision) DO NOTHING',
    [body.pairing, body.revision, digest, canonicalJson(signed)],
  );
  await conn.execute(
    'INSERT INTO facade_owner_activation(pairing,revision,body_hash) VALUES(?,?,?) ON CONFLICT(pairing) DO UPDATE SET revision=excluded.revision,body_hash=excluded.body_hash',
    [body.pairing, body.revision, digest],
  );
  return true;
}

/** Only a control installed under an explicitly retired grant for this slot
 * can be the predecessor of the active home control. */
async function retiredEdgeIncarnations(conn: Conn, control: OwnerControl) {
  const rows = await conn.query(
    `SELECT c.signed_json,p.revocation_json FROM facade_pairings p
     JOIN facade_owner_activation a ON a.pairing=p.id
     JOIN facade_owner_controls c ON c.pairing=a.pairing AND c.revision=a.revision AND c.body_hash=a.body_hash
     WHERE p.side='home' AND p.node=? AND p.state='revoked'
        AND p.revision<?`,
    [control.nodes[1].node, control.grantRevision],
  );
  if (rows.some((row) => !row.revocation_json)) {
    throw new LinkError(
      'LINK_UNAVAILABLE',
      'node awaits signed retirement',
      503,
    );
  }
  return new Set(
    rows.map((row) =>
      (JSON.parse(String(row.signed_json)) as Signed<OwnerControl>).body
        .nodes[1]
        .incarnation
    ),
  );
}

/** A revision is immutable once home installed and appended it. */
async function readExportedOwnerControl(conn: Conn, control: OwnerControl) {
  const [row] = await conn.query(
    'SELECT signed_json FROM facade_owner_controls WHERE pairing=? AND revision=?',
    [control.pairing, control.revision],
  );
  if (!row) return undefined;
  const signed = JSON.parse(String(row.signed_json)) as Signed<OwnerControl>;
  if (
    signed.body.pairing !== control.pairing ||
    signed.body.grantRevision !== control.grantRevision ||
    signed.body.server !== control.server ||
    signed.body.nodes.some(function differsFromGrant(author, index) {
      return author.node !== control.nodes[index].node ||
        author.incarnation !== control.nodes[index].incarnation;
    })
  ) mismatch('published ownership control differs from current grant');
  return signed;
}

/** Export only from a completed home pairing. Existing F1 enrollments remain
 * valid: an old destination refuses this typed page without receiving/ACKing it. */
export async function exportOwnerControl(
  store: Store,
  tenant: Tenant,
  pairings: Pairings,
  pairing: string,
) {
  const server = await store.server();
  const previous = ownerControlWriters.get(server.path) ?? Promise.resolve();
  const run = previous.then(function exportSelectedOwnerControl() {
    return publishHomeOwnerControl(store, server, tenant, pairings, pairing);
  });
  const settled = run.then(() => undefined, () => undefined);
  ownerControlWriters.set(server.path, settled);
  try {
    return await run;
  } finally {
    if (ownerControlWriters.get(server.path) === settled) {
      ownerControlWriters.delete(server.path);
    }
  }
}

// The process owns the store. Serialize home publishers across the two files
// so a previous grant's pending activation cannot invalidate admission after
// a later grant checks it. Neither database transaction nests the other.
const ownerControlWriters = new Map<string, Promise<void>>();

async function publishHomeOwnerControl(
  store: Store,
  server: Database,
  tenant: Tenant,
  pairings: Pairings,
  pairing: string,
) {
  const connection = await pairings.connection(pairing);
  if (connection.state !== 'paired' || !connection.grant) {
    mismatch('ownership export requires paired home');
  }
  const grant = connection.grant;
  const transcript = grant.body.transcript.body;
  const identity = await publicationIdentity(server, 'home');
  const db = await store.tenant(tenant.serverName);
  const body: OwnerControl = {
    kind: 'owner-control',
    server: tenant.serverName,
    pairing,
    revision: 1,
    grantRevision: grant.body.revision,
    policy: 'first-ingress',
    collision: 'home-wins',
    nodes: [
      {
        node: 'home',
        incarnation: identity.incarnation,
        lane: { offset: 1, stride: 2 },
      },
      {
        node: connection.context.node,
        incarnation: transcript.incarnation,
        lane: { offset: 2, stride: 2 },
      },
    ],
    required: [OWNER_CONTROL_CAPABILITY],
  };
  const admit = verificationFence(server);
  const { retired, existing } = await server.tx(
    async function captureOwnerExport(conn) {
      await assertGrant(conn, grant, 'home');
      return {
        retired: await retiredEdgeIncarnations(conn, body),
        existing: await readExportedOwnerControl(conn, body),
      };
    },
    { admit, readOnly: true },
  );
  const edge = body.nodes[1];
  const history = [...retired].filter((source) => source !== edge.incarnation)
    .sort();
  if (!existing && history.length) body.retiredEdgeIncarnations = history;
  if (!existing && retired.size && !retired.has(edge.incarnation)) {
    edge.lane = await db.tx(async function reserveFreshEdgeLane(conn) {
      // Control published before the first tenant install could not launch
      // an allocator: home could not have signed any account wire floor.
      // Until then home is still in serial mode, not yet in the odd lane.
      if (!await tenantAuthority(conn)) return edge.lane;
      return await reserveDeviceWireLane(conn, edge.node, edge.incarnation);
    }, { admit });
  } else if (!existing && retired.has(edge.incarnation)) {
    // Same-store re-enrollment preserves its original lane, bounded or not.
    edge.lane = await db.tx(async function readReenrolledEdgeLane(conn) {
      return await installedDeviceWireLane(conn, edge.node, edge.incarnation) ??
        edge.lane;
    }, { admit, readOnly: true });
  }
  body.required = [
    ownerControlReader(body.nodes, body.retiredEdgeIncarnations),
  ];
  const admittedBody = existing?.body ?? body;
  const version = admittedBody.required[0].version;
  requireOwnerControlReader(admittedBody, version);
  const [home, selected] = admittedBody.nodes;
  const authority = {
    node: 'home',
    incarnation: home.incarnation,
    homeIncarnation: home.incarnation,
    edgeNode: selected.node,
    edgeIncarnation: selected.incarnation,
  };
  // An already-published legacy control can retry the same install, but
  // its default even lane is not evidence of a safe writer replacement.
  const replacementProof = selected.lane.last === undefined
    ? undefined
    : retired;
  await db.tx(async function admitOwnerControl(conn) {
    if (
      !acceptsTenantAuthority(
        await tenantAuthority(conn),
        authority,
        replacementProof,
      )
    ) ownerUnavailable();
  }, { admit, readOnly: true });
  const proposed = existing ?? {
    body,
    signature: await tenant.signer().sign(canonicalJson(body)),
  };
  // Recheck binding in the source transaction after asynchronous preparation.
  const { signed, record } = await server.tx(
    async function publishOwnerControl(conn) {
      await assertGrant(conn, grant, 'home');
      const signed = await readExportedOwnerControl(conn, body) ?? proposed;
      if (hash(signed.body) !== hash(proposed.body)) {
        mismatch('ownership publication differs from admitted control');
      }
      await install(conn, signed);
      const record = await appendRecord(conn, connection.context.node, {
        source: 'home',
        incarnation: pairing,
        stream: 'owner-control',
        type: 'owner-control',
        version,
        operationId: `owner-control:${pairing}:1`,
        payload: signed,
      });
      return { signed, record };
    },
    { admit },
  );
  await withTenantAuthorityActivation(
    server,
    db,
    async (conn, remoteCuts) => {
      conn.admit(admit);
      await install(conn, signed);
      await activateTenantAuthority(
        conn,
        authority,
        remoteCuts,
        replacementProof,
      );
    },
  );
  return record;
}

/** Keep the old remote visibility boundary stable through the one-time tenant
 * activation. A concurrently admitted new subject retries after releasing all
 * locks; neither file's transaction ever acquires the other file. */
export async function withTenantAuthorityActivation<T>(
  server: Database,
  tenant: Database,
  fn: (conn: Conn, cuts: RemoteSignatureCuts) => Promise<T>,
): Promise<T> {
  for (;;) {
    const users = await tenant.tx(async (conn) => {
      if ((await conn.query('SELECT 1 FROM tenant_authority')).length) {
        return [];
      }
      const [identity] = await conn.query('SELECT server_name FROM tenant');
      return (await conn.query(
        'SELECT DISTINCT target_user FROM key_signatures',
      ))
        .map((row) => String(row.target_user))
        .filter((user) => domainOf(user) !== identity.server_name);
    });
    try {
      return await withRemoteSigningStates(
        server,
        users,
        (cuts) => tenant.tx((conn) => fn(conn, cuts)),
      );
    } catch (error) {
      if (!(error instanceof RemoteSignatureCutMissing)) throw error;
    }
  }
}

async function assertGrant(conn: Conn, grant: Grant, side: string) {
  const id = grant.body.transcript.body.context.id;
  const [binding] = await conn.query(
    'SELECT state,grant_json FROM facade_pairings WHERE id=? AND side=?',
    [id, side],
  );
  if (
    binding?.state !== 'paired' || binding.grant_json !== canonicalJson(grant)
  ) mismatch('ownership grant changed');
}

export class OwnerControls {
  constructor(
    private readonly server: Database,
    private readonly tenant: Database,
    private readonly pairings: Pairings,
    private readonly node: Pick<
      NodeIdentity,
      'server' | 'node' | 'incarnation'
    >,
  ) {}

  private async verified(
    raw: unknown,
    grant: Grant,
  ): Promise<Signed<OwnerControl>> {
    const signed = object(raw);
    const body = controlOf(signed.body);
    const context = grant.body.transcript.body.context;
    // Do not verify a normalized subset while retaining a different wire object.
    if (canonicalJson(body) !== canonicalJson(signed.body)) {
      mismatch('noncanonical ownership body');
    }
    const signature = text(signed.signature);
    let valid = false;
    try {
      valid = await crypto.subtle.verify(
        'Ed25519',
        await importPublicKeyFromRaw(matrixBase64(context.home.publicKey, 32)),
        matrixBase64(signature, 64),
        new TextEncoder().encode(canonicalJson(body)),
      );
    } catch { /* A malformed signature grants no authority. */ }
    if (!valid) mismatch('invalid home ownership signature');
    if (
      body.server !== context.server || body.server !== this.node.server ||
      body.pairing !== context.id ||
      body.grantRevision !== grant.body.revision ||
      body.nodes[1].node !== this.node.node ||
      body.nodes[1].incarnation !== this.node.incarnation
    ) {
      mismatch('ownership control differs from enrolled node incarnation');
    }
    return { body, signature };
  }

  async apply(journal: Journal, stream: Stream): Promise<boolean> {
    const record = await journal.next('home', stream);
    if (!record) return false;
    if (
      record.type === RETAINED_CUSTODY_CAPABILITY.type &&
      record.version === RETAINED_CUSTODY_CAPABILITY.version &&
      stream.stream === 'owner-control'
    ) {
      const grant = await this.pairings.active();
      const pairing = grant.body.transcript.body.context.id;
      if (record.source !== 'home' || record.incarnation !== pairing) {
        mismatch('wrong custody control source');
      }
      return await journal.apply(
        'home',
        stream,
        async function applySelectedCustody(conn) {
          await assertGrant(conn, grant, 'facade');
          return await applyCustodyControl(conn, pairing, record);
        },
        record,
      );
    }
    if (
      record.type !== 'owner-control' ||
      (record.version !== 1 && record.version !== 2) ||
      stream.stream !== 'owner-control'
    ) {
      throw new LinkError('LINK_CAPABILITY_MISMATCH', 'not ownership control');
    }
    const grant = await this.pairings.active();
    const signed = await this.verified(record.payload, grant);
    requireOwnerControlReader(signed.body, record.version);
    if (
      record.source !== 'home' || record.incarnation !== signed.body.pairing
    ) mismatch('wrong ownership source');
    await this.server.tx(async (conn) => {
      await assertGrant(conn, grant, 'facade');
      if (await install(conn, signed)) {
        publishAuthorityAtCommit(this.server, conn);
      }
    });
    await this.tenant.tx(async (conn) => {
      const edge = signed.body.nodes[1];
      await installDeviceWireLane(conn, edge.node, edge.incarnation, edge.lane);
      await install(conn, signed);
      await activateTenantAuthority(conn, {
        node: this.node.node,
        incarnation: this.node.incarnation,
        homeIncarnation: signed.body.nodes[0].incarnation,
        edgeNode: signed.body.nodes[1].node,
        edgeIncarnation: signed.body.nodes[1].incarnation,
      });
    });
    // Authority revalidation and the apply ACK share the journal transaction.
    // A separate check followed by complete() would reopen a revocation race.
    return await journal.apply('home', stream, async (conn, current) => {
      await assertGrant(conn, grant, 'facade');
      if (current.hash !== record.hash) {
        throw new LinkError('LINK_DIVERGED', 'ownership apply cut changed');
      }
      await applyOwnerControlHead(conn, signed.body.pairing);
      return { revision: signed.body.revision, hash: hash(signed.body) };
    });
  }

  async ready(): Promise<OwnerControl> {
    const grant = await this.pairings.active();
    const pairing = grant.body.transcript.body.context.id;
    const rows = await Promise.all(
      [this.server, this.tenant].map((db) =>
        db.query(
          'SELECT a.revision,a.body_hash,c.signed_json FROM facade_owner_activation a JOIN facade_owner_controls c ON c.pairing=a.pairing AND c.revision=a.revision WHERE a.pairing=?',
          [pairing],
        )
      ),
    );
    const left = rows[0][0], right = rows[1][0];
    if (
      !left || !right || left.revision !== right.revision
    ) {
      // The independent control stream commits server, then tenant. Auth and
      // reverse exports wait for that installation without a terminal refusal.
      throw new VerificationUnavailable('ownership control unavailable');
    }
    if (
      left.body_hash !== right.body_hash ||
      left.signed_json !== right.signed_json
    ) unavailable();
    const signed = await this.verified(
      JSON.parse(String(left.signed_json)),
      grant,
    );
    if (hash(signed.body) !== left.body_hash) unavailable();
    await this.server.tx((conn) => assertGrant(conn, grant, 'facade'));
    return signed.body;
  }
}
