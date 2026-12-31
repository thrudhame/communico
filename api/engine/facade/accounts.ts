// Pinned-link adapter for home-authorized credential/status snapshots. The
// tenant owner installs semantic state; journal ACK follows its durable commit.
import { createHash } from 'node:crypto';
import {
  type DynamicOption,
  resolveOption,
  scheduleDynamicInterval,
} from '#engine/dynamic-interval.ts';
import { canonicalJson } from '#engine/canonical.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';
import type { Store } from '#engine/store/index.ts';
import {
  keyChangesCut,
  publicKeysChangedAfter,
} from '#engine/tenant/changes.ts';
import type { Conn } from '#engine/store/db.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import {
  credentialEntryId,
  type CredentialInput,
  type readArchivedCredential,
  reconcileArchivedCredential,
} from '#engine/tenant/credential-replay.ts';
import {
  type AccountAuth,
  accountAuthSupersedes,
  captureAccountAuth,
  publishAccountAuth,
} from '#engine/tenant/account-auth.ts';
import { checkLocalpart, userByLocalpart } from '#engine/tenant/users.ts';
import {
  captureSessionAuthority,
  installSessionAuthority,
  tenantAuthority,
  tenantAuthoritySources,
  validateSessionAuthority,
} from '#engine/tenant/session-authority.ts';
import { captureErasureCuts } from '#engine/tenant/erasure.ts';
import { tenantChangesCommitted } from '#engine/tenant/hooks.ts';
import {
  commitLinkApplication,
  readLinkApplication,
} from '#engine/tenant/link-applications.ts';
import { appendRecord, type Journal } from './journal.ts';
import { type ExportResult, notifyExportChange } from './export-wakes.ts';
import type { OwnerControl, OwnerControls } from './ownership.ts';
import type { Grant, Pairings } from './pairing.ts';
import type { NodeIdentity } from './identity.ts';
import {
  integer,
  LinkError,
  type LinkRecord,
  object,
  RETAINED_CREDENTIAL_CAPABILITY,
  type Stream,
  text,
} from './protocol.ts';
import { applyTenantPrefix, finishTenantPrefix } from './scopes.ts';
import { readOwnerScopeRevision } from './ownership.ts';
import { onTenantStream, syncStreamHeads } from '#engine/tenant/streams.ts';
import {
  requireAccountExport,
  requireAccountSelection,
} from './domain-control.ts';
import {
  type ArchiveClaim,
  type ReplayResult,
  RESTORE_OPERATION_PREFIX,
} from './restore-log.ts';

type AuthorityCut = AccountAuth['authority'];
type SessionAuthority = {
  kind: 'session-authority';
  server: string;
  pairing: string;
  grantRevision: number;
  ownerRevision: number;
  localpart: string;
  source: string;
  incarnation: string;
  authority: AuthorityCut;
};

function mismatch(message: string): never {
  throw new LinkError('LINK_IDENTITY_MISMATCH', message, 403);
}

function accountLocalpart(localpart: string): string {
  try {
    return checkLocalpart(localpart);
  } catch (error) {
    if (
      !(error instanceof MatrixError) || error.status !== 400 ||
      error.errcode !== 'M_INVALID_USERNAME'
    ) throw error;
    throw new LinkError('LINK_BAD_RECORD', 'invalid account localpart', 400);
  }
}

function authorityCutOf(
  raw: unknown,
  localpart: string,
  options: Parameters<typeof validateSessionAuthority>[2] = {},
): AuthorityCut {
  try {
    return validateSessionAuthority(localpart, raw, options);
  } catch (error) {
    if (!(error instanceof MatrixError) || error.status !== 409) throw error;
    throw new LinkError(
      'LINK_BAD_RECORD',
      'invalid session authority cut',
      400,
    );
  }
}

export function sessionAuthorityOf(raw: unknown): SessionAuthority {
  const row = object(raw);
  if (row.kind !== 'session-authority') {
    throw new LinkError(
      'LINK_BAD_RECORD',
      'invalid session authority cut',
      400,
    );
  }
  const localpart = text(row.localpart);
  if (accountLocalpart(localpart) !== localpart) {
    mismatch('invalid authority account');
  }
  const view: SessionAuthority = {
    kind: 'session-authority',
    server: text(row.server),
    pairing: text(row.pairing),
    grantRevision: integer(row.grantRevision, 1),
    ownerRevision: integer(row.ownerRevision, 1),
    localpart,
    source: text(row.source),
    incarnation: text(row.incarnation),
    authority: authorityCutOf(row.authority, localpart),
  };
  if (canonicalJson(view) !== canonicalJson(raw)) {
    mismatch('unexpected session authority material');
  }
  // A facade may contribute its OWN facts/recovery chains only, never mint or
  // replace home facts already carried by a home-authenticated account cut.
  for (const raw of [...view.authority.facts, ...view.authority.sessions]) {
    const item = object(raw);
    if (
      item.node !== view.source || item.incarnation !== view.incarnation ||
      item.localpart !== localpart
    ) {
      mismatch('session authority contains another source');
    }
  }
  for (const raw of view.authority.sessions) {
    if (
      canonicalJson(Object.keys(raw).sort()) !== canonicalJson([
        'hash',
        'node',
        'incarnation',
        'localpart',
        'deviceId',
        'deviceIncarnation',
        'barriers',
        'refresh',
        'accessHash',
        'nextHash',
        'revision',
      ].sort())
    ) mismatch('unexpected session recovery material');
  }
  return view;
}

async function assertBinding(
  conn: Conn,
  grant: Grant,
  side: 'home' | 'facade',
) {
  const [binding] = await conn.query(
    'SELECT state,grant_json FROM facade_pairings WHERE id=? AND side=?',
    [grant.body.transcript.body.context.id, side],
  );
  if (
    binding?.state !== 'paired' || binding.grant_json !== canonicalJson(grant)
  ) {
    throw new LinkError(
      'LINK_UNPAIRED',
      'session authority grant changed',
      403,
    );
  }
}

async function requireControl(
  conn: Conn,
  view: Pick<
    SessionAuthority,
    'pairing' | 'grantRevision' | 'ownerRevision' | 'source' | 'incarnation'
  >,
) {
  const [control] = await conn.query(
    'SELECT a.revision,c.signed_json FROM facade_owner_activation a JOIN facade_owner_controls c ON c.pairing=a.pairing AND c.revision=a.revision WHERE a.pairing=?',
    [view.pairing],
  );
  if (!control || Number(control.revision) < view.ownerRevision) {
    throw new LinkError(
      'LINK_UNAVAILABLE',
      'session authority awaits ownership control',
      503,
    );
  }
  const body = JSON.parse(String(control.signed_json)).body;
  if (
    body.grantRevision !== view.grantRevision ||
    !body.nodes.some((node: { node: string; incarnation: string }) =>
      node.node === view.source && node.incarnation === view.incarnation
    )
  ) {
    mismatch('session authority differs from ownership control');
  }
}

async function requireSessionOwner(
  conn: Conn,
  source: string,
  incarnation: string,
  localpart: string,
) {
  const identity = await tenantAuthority(conn);
  const sources = identity?.node === 'home'
    ? await tenantAuthoritySources(conn)
    : [];
  if (
    !sources.some((peer) =>
      peer.node === source && peer.incarnation === incarnation
    ) || !await userByLocalpart(conn, localpart)
  ) mismatch('session authority tenant is not the selected home');
}

type ReadRetainedCredential = (
  claim: ArchiveClaim,
  input: CredentialInput,
) => ReturnType<typeof readArchivedCredential>;

function retainedCredentialOf(record: LinkRecord, server: string) {
  const payload = object(record.payload), material = object(payload.input);
  const table = material.table;
  if (table !== 'authority_facts' && table !== 'session_authority') {
    throw new LinkError('LINK_BAD_RECORD', 'unknown credential owner', 400);
  }
  const input: CredentialInput = {
    table,
    localpart: accountLocalpart(text(material.localpart)),
    key: text(material.key),
    bytes: text(material.bytes),
  };
  const id = credentialEntryId(input);
  const replay = object(payload.restore), rawClaim = object(payload.claim);
  const claim = {
    archive: text(rawClaim.archive),
    retired: text(rawClaim.retired),
    oldBinding: text(rawClaim.oldBinding),
  };
  if (
    payload.kind !== 'retained-credential' ||
    record.stream !== 'authority:@' + input.localpart + ':' + server ||
    record.operationId !== RESTORE_OPERATION_PREFIX + id || replay.id !== id ||
    replay.digest !== createHash('sha256').update(input.bytes).digest('hex')
  ) {
    throw new LinkError(
      'LINK_BAD_RECORD',
      'retained credential identity differs',
      400,
    );
  }
  return { claim, input };
}

/** Digest-only reverse exchange, pulled by home on the existing link. No PHC,
 * bearer plaintext, foreign-authored fact or independent token materialization. */
export async function exportSessionAuthority(
  store: Store,
  tenant: Tenant,
  pairings: Pairings,
  owners: Pick<OwnerControls, 'ready'>,
  node: Pick<NodeIdentity, 'node' | 'incarnation' | 'signer'>,
  localpart: string,
) {
  const grant = await pairings.active(), owner = await owners.ready();
  const context = grant.body.transcript.body.context;
  if (
    owner.pairing !== context.id || node.node !== context.node ||
    node.incarnation !== grant.body.transcript.body.incarnation
  ) mismatch('wrong exporting authority');
  const db = await store.tenant(tenant.serverName);
  const authority = await db.tx(async (conn) => {
    await requireAccountSelection(conn, {
      localpart,
      pairing: context.id,
      grantRevision: grant.body.revision,
    });
    const view = await captureSessionAuthority(conn, localpart);
    return {
      facts: view.facts.filter((fact) =>
        fact.node === node.node && fact.incarnation === node.incarnation
      ),
      sessions: view.sessions.filter((session) =>
        session.node === node.node && session.incarnation === node.incarnation
      ),
    };
  });
  const body: SessionAuthority = sessionAuthorityOf({
    kind: 'session-authority',
    server: tenant.serverName,
    pairing: context.id,
    grantRevision: grant.body.revision,
    ownerRevision: owner.revision,
    localpart,
    source: node.node,
    incarnation: node.incarnation,
    authority,
  });
  const signed = {
    body,
    signature: await node.signer().sign(canonicalJson(body)),
  };
  return await (await store.server()).tx(async (conn) => {
    await assertBinding(conn, grant, 'facade');
    await requireControl(conn, body);
    return await appendRecord(conn, 'home', {
      source: node.node,
      incarnation: node.incarnation,
      stream: 'authority:@' + localpart + ':' + tenant.serverName,
      type: 'account-auth',
      version: 1,
      operationId: 'authority:' +
        createHash('sha256').update(canonicalJson(body)).digest('hex'),
      payload: signed,
    });
  });
}

function accountAuthOf(
  raw: unknown,
  owner: OwnerControl,
): AccountAuth {
  const row = object(raw);
  const localpart = text(row.localpart);
  if (
    row.kind !== 'account-auth' || accountLocalpart(localpart) !== localpart ||
    typeof row.credentials !== 'boolean' ||
    typeof row.deactivated !== 'boolean' ||
    (row.phc !== null &&
      (typeof row.phc !== 'string' || !row.phc.startsWith('$argon2id$'))) ||
    ((!row.credentials || row.deactivated) && row.phc !== null)
  ) {
    throw new LinkError(
      'LINK_BAD_RECORD',
      'invalid account auth snapshot',
      400,
    );
  }
  const view: AccountAuth = {
    kind: 'account-auth',
    server: text(row.server),
    pairing: text(row.pairing),
    grantRevision: integer(row.grantRevision, 1),
    ownerRevision: integer(row.ownerRevision, 1),
    localpart,
    sourceCut: integer(row.sourceCut, 1),
    revision: integer(row.revision, 1),
    capturedMs: integer(row.capturedMs),
    credentials: row.credentials,
    phc: row.phc as string | null,
    deactivated: row.deactivated,
    ...(Object.hasOwn(row, 'deviceStreamFloor')
      ? { deviceStreamFloor: integer(row.deviceStreamFloor) }
      : {}),
    authority: authorityCutOf(row.authority, localpart, {
      sources: [
        ...owner.nodes,
        ...(owner.retiredEdgeIncarnations ?? []).map((incarnation) => ({
          node: owner.nodes[1].node,
          incarnation,
        })),
      ],
      complete: true,
      pairedRecovery: true,
    }),
  };
  if (canonicalJson(view) !== canonicalJson(raw)) {
    throw new LinkError(
      'LINK_BAD_RECORD',
      'unexpected account auth material',
      400,
    );
  }
  return view;
}

function committedAccountPrefix(
  prefix: readonly LinkRecord[],
  server: string,
  after: number,
) {
  let previousCut = after;
  const entries = prefix.map(function describeCommittedAccount(record) {
    const payload = object(record.payload);
    const body = object(object(payload.signed).body);
    const localpart = accountLocalpart(text(body.localpart));
    const cut = integer(body.sourceCut, 1);
    if (
      record.type !== 'account-auth' || record.version !== 1 ||
      record.source !== 'home' || record.incarnation !== body.pairing ||
      body.server !== server || body.kind !== 'account-auth' ||
      record.stream !== 'auth:@' + localpart + ':' + server ||
      integer(payload.after) !== previousCut
    ) {
      mismatch('committed account prefix differs from retained scope');
    }
    previousCut = cut;
    return {
      localpart,
      cut,
      revision: integer(body.revision, 1),
      ownerRevision: integer(body.ownerRevision, 1),
      grantRevision: integer(body.grantRevision, 1),
    };
  });
  const terminal = entries.at(-1)!;
  const last = prefix.at(-1)!;
  return {
    terminal,
    async ready(conn: Conn): Promise<boolean> {
      const [binding] = await conn.query(
        "SELECT revision FROM facade_pairings WHERE id=? AND side='facade' AND state='paired'",
        [last.incarnation],
      );
      if (Number(binding?.revision) !== terminal.grantRevision) return false;
      const activation = await readOwnerScopeRevision(
        conn,
        last.incarnation,
        last.stream,
      );
      return activation?.revision === terminal.ownerRevision;
    },
    result(record: LinkRecord) {
      const { localpart, cut, revision } =
        entries[record.sequence - prefix[0].sequence];
      return {
        localpart,
        cut,
        revision,
        ...(record.hash === last.hash ? {} : { supersededBy: last.sequence }),
      };
    },
  };
}

export function exportAccountAuth(
  store: Store,
  tenant: Tenant,
  pairings: Pairings,
  pairing: string,
  localpart: string,
  credentials: boolean,
  now?: number,
): Promise<LinkRecord>;
export function exportAccountAuth(
  store: Store,
  tenant: Tenant,
  pairings: Pairings,
  pairing: string,
  localpart: string,
  credentials: boolean,
  now?: number,
  refreshMs?: number,
): Promise<LinkRecord | null>;
export async function exportAccountAuth(
  store: Store,
  tenant: Tenant,
  pairings: Pairings,
  pairing: string,
  localpart: string,
  credentials: boolean,
  now = Date.now(),
  refreshMs?: number,
): Promise<LinkRecord | null> {
  const connection = await pairings.connection(pairing);
  const grant = connection.grant;
  if (connection.state !== 'paired' || !grant) {
    throw new LinkError(
      'LINK_UNPAIRED',
      'account auth export requires paired home',
      403,
    );
  }
  const server = await store.server();
  const scope = 'auth:@' + localpart + ':' + tenant.serverName;
  for (;;) {
    const [prior] = await server.query(
      'SELECT source_cut FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
      [connection.context.node, pairing, scope],
    );
    const after = Number(prior?.source_cut ?? 0);
    const [activation] = await server.query(
      'SELECT revision FROM facade_owner_activation WHERE pairing=?',
      [pairing],
    );
    if (!activation) {
      throw new LinkError(
        'LINK_UNAVAILABLE',
        'account auth requires ownership control',
        503,
      );
    }
    const ownerRevision = Number(activation.revision);
    const grantRevision = grant.body.revision;
    const authOperation = (cut: number) =>
      `auth:${pairing}:${localpart}:${cut}`;
    const [published] = refreshMs !== undefined && after > 0
      ? await server.query(
        `SELECT json_extract(p.record_json,'$.payload.signed.body.revision') AS revision,
                json_extract(p.record_json,'$.payload.signed.body.capturedMs') AS captured_ms
         FROM facade_records r INDEXED BY facade_records_operation
         CROSS JOIN facade_record_payloads p ON p.id=r.id
         WHERE r.peer=? AND r.direction='out' AND r.source='home'
           AND r.incarnation=? AND r.operation_id=? AND r.stream=?
           AND json_extract(p.record_json,'$.payload.signed.body.grantRevision')=?
           AND json_extract(p.record_json,'$.payload.signed.body.ownerRevision')=?`,
        [
          connection.context.node,
          pairing,
          authOperation(after),
          scope,
          grantRevision,
          ownerRevision,
        ],
      )
      : [];
    const view = await (await store.tenant(tenant.serverName)).tx((conn) =>
      captureAccountAuth(
        conn,
        {
          server: tenant.serverName,
          pairing,
          grantRevision,
          ownerRevision,
        },
        localpart,
        credentials,
        now,
        {
          exportedCut: after,
          refreshMs,
          published: published
            ? {
              revision: Number(published.revision),
              capturedMs: Number(published.captured_ms),
            }
            : null,
        },
      )
    );
    if (!view) return null;
    const signed = {
      body: view,
      signature: await tenant.signer().sign(canonicalJson(view)),
    };
    const record = await server.tx(async (conn) => {
      const [binding] = await conn.query(
        "SELECT state,grant_json FROM facade_pairings WHERE id=? AND side='home'",
        [pairing],
      );
      if (
        binding?.state !== 'paired' ||
        binding.grant_json !== canonicalJson(grant)
      ) throw new LinkError('LINK_UNPAIRED', 'account auth grant changed', 403);
      const [current] = await conn.query(
        'SELECT source_cut FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
        [connection.context.node, pairing, scope],
      );
      if (Number(current?.source_cut ?? 0) !== after) return null;
      const record = await appendRecord(conn, connection.context.node, {
        source: 'home',
        incarnation: pairing,
        stream: scope,
        type: 'account-auth',
        version: 1,
        operationId: authOperation(view.sourceCut),
        payload: { after, signed },
      });
      await conn.execute(
        'INSERT INTO facade_exports(peer,incarnation,scope,source_cut) VALUES(?,?,?,?) ON CONFLICT(peer,incarnation,scope) DO UPDATE SET source_cut=excluded.source_cut',
        [connection.context.node, pairing, scope, view.sourceCut],
      );
      return record;
    });
    if (record) return record;
  }
}

export class AccountSnapshots {
  constructor(
    private readonly store: Store,
    private readonly tenant: Tenant,
    private readonly pairings: Pairings,
    private readonly owners?: Pick<OwnerControls, 'ready'>,
  ) {}

  async applyFromFacade(
    journal: Journal,
    pairing: string,
    stream: Stream,
    readRetainedCredential?: ReadRetainedCredential,
  ): Promise<boolean> {
    const connection = await this.pairings.connection(pairing);
    const grant = connection.grant;
    if (!grant) {
      mismatch('session authority requires paired home');
    }
    const context = connection.context, transcript = grant.body.transcript.body;
    const stage = await journal.nextTenantStage(context.node, stream);
    if (!stage) return false;
    const { record } = stage;
    if (
      readRetainedCredential &&
      record.type === RETAINED_CREDENTIAL_CAPABILITY.type &&
      record.version === RETAINED_CREDENTIAL_CAPABILITY.version
    ) {
      return await this.applyRetainedCredential(
        journal,
        stage,
        grant,
        readRetainedCredential,
      );
    }
    if (record.type !== 'account-auth' || record.version !== 1) {
      throw new LinkError('LINK_CAPABILITY_MISMATCH', 'not session authority');
    }
    const signed = object(record.payload),
      view = sessionAuthorityOf(signed.body);
    if (
      view.server !== this.tenant.serverName ||
      view.server !== context.server ||
      view.pairing !== pairing || view.grantRevision !== grant.body.revision ||
      view.source !== context.node ||
      view.incarnation !== transcript.incarnation ||
      record.source !== view.source ||
      record.incarnation !== view.incarnation ||
      record.stream !== 'authority:@' + view.localpart + ':' + view.server
    ) {
      mismatch('session authority differs from enrolled source or scope');
    }
    const tenant = await this.store.tenant(view.server);
    const store = this.store;
    async function projectSessionReceipt(application: {
      result: unknown;
      projectionRevision: number;
    }) {
      const result = object(application.result);
      if (result.localpart !== view.localpart) {
        mismatch('session receipt account differs');
      }
      await tenantChangesCommitted(
        store,
        view.server,
        application.projectionRevision,
        false,
        'replica',
        result.publicKeysChanged === true,
      );
      return { localpart: view.localpart };
    }
    const held = await readLinkApplication(tenant, context.node, record);
    if (held) {
      return await journal.finishTenantStage(
        stage,
        tenant,
        held,
        projectSessionReceipt,
      );
    }
    if (connection.state !== 'paired') {
      mismatch('session authority requires paired home');
    }
    const binding = await this.pairings.captureReplicaBinding(pairing);
    const nativeCheck = binding.verificationCheck();
    let valid = false;
    try {
      valid = await crypto.subtle.verify(
        'Ed25519',
        await importPublicKeyFromRaw(
          matrixBase64(transcript.key.publicKey, 32),
        ),
        matrixBase64(text(signed.signature), 64),
        new TextEncoder().encode(canonicalJson(view)),
      );
    } catch { /* Malformed signature grants no session authority. */ }
    if (!valid) mismatch('invalid facade session authority signature');
    const check = async (conn: Conn) => {
      await assertBinding(conn, grant, 'home');
      await requireControl(conn, view);
      await requireAccountExport(conn, {
        peer: context.node,
        pairing,
        server: view.server,
        localpart: view.localpart,
      });
    };
    await (await this.store.server()).tx(check);
    const cuts =
      view.authority.facts.some((fact) =>
          fact.kind === 'deactivate' && fact.erase
        )
        ? await captureErasureCuts(this.store)
        : undefined;
    const receipt = await commitLinkApplication(
      tenant,
      context.node,
      record,
      async (conn) => {
        const keyCut = await keyChangesCut(conn);
        await installSessionAuthority(
          conn,
          view.localpart,
          view.authority,
          cuts,
          { pairedRecovery: true },
        );
        return {
          result: {
            localpart: view.localpart,
            publicKeysChanged: await publicKeysChangedAfter(conn, keyCut),
          },
        };
      },
      {
        admit: async (conn) => {
          conn.admit(nativeCheck);
          await requireControl(conn, view);
          await requireSessionOwner(
            conn,
            view.source,
            view.incarnation,
            view.localpart,
          );
        },
        legacyCapture: true,
      },
    );
    return await journal.finishTenantStage(
      stage,
      tenant,
      receipt,
      projectSessionReceipt,
    );
  }

  private async applyRetainedCredential(
    journal: Journal,
    stage: NonNullable<Awaited<ReturnType<Journal['nextTenantStage']>>>,
    grant: Grant,
    readOriginal: ReadRetainedCredential,
  ): Promise<boolean> {
    const { record } = stage;
    const { context, incarnation } = grant.body.transcript.body;
    const server = this.tenant.serverName;
    if (
      context.server !== server || record.source !== context.node ||
      record.incarnation !== incarnation
    ) {
      mismatch('retained credential carrier differs');
    }
    const { claim, input } = retainedCredentialOf(record, server);
    const store = this.store, tenant = await store.tenant(server);
    const peer = context.node, pairing = context.id;
    async function projectCredential(
      application: { result: unknown; projectionRevision: number },
    ) {
      const receipt = object(application.result);
      await tenantChangesCommitted(
        store,
        server,
        application.projectionRevision,
        false,
        'replica',
        receipt.publicKeysChanged === true,
      );
      return receipt.outcome as ReplayResult;
    }
    const held = await readLinkApplication(tenant, peer, record);
    if (held) {
      return await journal.finishTenantStage(
        stage,
        tenant,
        held,
        projectCredential,
      );
    }
    const binding = await this.pairings.captureReplicaBinding(pairing);
    const nativeCheck = binding.verificationCheck();
    const serverDb = await store.server();
    const control = await serverDb.tx(
      async function checkCredentialSelection(conn) {
        await assertBinding(conn, grant, 'home');
        const view = {
          pairing,
          grantRevision: grant.body.revision,
          ownerRevision: 0,
          source: peer,
          incarnation,
        };
        await requireControl(conn, view);
        await requireAccountExport(conn, {
          peer,
          pairing,
          server,
          localpart: input.localpart,
        });
        return view;
      },
    );
    const proof = await readOriginal(claim, input);
    const erasureCuts =
      proof?.revocation?.kind === 'deactivate' && proof.revocation.erase &&
        proof.bytes === input.bytes
        ? await captureErasureCuts(store)
        : undefined;
    const receipt = await commitLinkApplication(
      tenant,
      peer,
      record,
      async function commitCredential(conn) {
        const keyCut = await keyChangesCut(conn);
        const outcome = await reconcileArchivedCredential(
          conn,
          proof,
          input.bytes,
          erasureCuts,
        );
        return {
          result: {
            outcome,
            publicKeysChanged: await publicKeysChangedAfter(conn, keyCut),
          },
        };
      },
      {
        async admit(conn) {
          conn.admit(nativeCheck);
          await requireControl(conn, control);
          await requireSessionOwner(conn, peer, incarnation, input.localpart);
        },
        legacyCapture: true,
      },
    );
    return await journal.finishTenantStage(
      stage,
      tenant,
      receipt,
      projectCredential,
    );
  }

  async apply(journal: Journal, stream: Stream): Promise<boolean> {
    const pending = await journal.pending('home', stream);
    const first = pending[0];
    if (!first) return false;
    const store = this.store;
    const self = this.tenant.serverName;
    const db = await store.server();
    const [scope] = await db.query(
      'SELECT source_cut,pending_hash,pending_stage FROM facade_scopes WHERE incarnation=? AND scope=?',
      [stream.incarnation, stream.stream],
    );
    async function projectAccountReceipt(application: {
      result: unknown;
      projectionRevision: number;
    }) {
      const result = object(application.result);
      await tenantChangesCommitted(
        store,
        self,
        application.projectionRevision,
        result.inboxChanged === true,
        'replica',
        result.publicKeysChanged === true,
      );
    }
    // This cut may be older than current ownership. Its committed application
    // proves the exact terminal digest, not authority for a new snapshot.
    const end = scope?.pending_hash
      ? pending.findIndex((record) => record.hash === scope.pending_hash)
      : pending.length - 1;
    if (end < 0 || scope?.pending_stage != null) {
      throw new LinkError(
        'LINK_DIVERGED',
        'pending auth snapshot is not retained',
      );
    }
    if (scope?.pending_hash) {
      const terminal = pending[end];
      const tenant = await store.tenant(self);
      const receipt = await readLinkApplication(tenant, 'home', terminal);
      if (receipt) {
        const after = Number(scope.source_cut);
        const prefix = pending.slice(0, end + 1);
        const held = committedAccountPrefix(prefix, self, after);
        return await finishTenantPrefix(
          {
            db,
            journal,
            stream,
            peer: 'home',
            tenant,
            prefix,
            after,
            cut: held.terminal.cut,
            ready: held.ready,
            result: held.result,
          },
          receipt,
          async function projectCommittedAccount(application) {
            const { localpart, cut, revision } = held.terminal;
            const result = object(application.result);
            if (
              result.localpart !== localpart || result.cut !== cut ||
              result.revision !== revision
            ) {
              mismatch('account receipt result differs from staged cut');
            }
            await projectAccountReceipt(application);
          },
        );
      }
    }
    const grant = await this.pairings.active();
    if (!this.owners) mismatch('account snapshots require facade ownership');
    const owner = await this.owners.ready();
    const context = grant.body.transcript.body.context;
    const verify = async (record: LinkRecord) => {
      if (record.type !== 'account-auth' || record.version !== 1) {
        throw new LinkError('LINK_CAPABILITY_MISMATCH', 'not account auth');
      }
      const payload = object(record.payload), signed = object(payload.signed);
      const view = accountAuthOf(signed.body, owner);
      if (
        view.server !== this.tenant.serverName ||
        view.server !== context.server || view.pairing !== context.id ||
        view.grantRevision !== grant.body.revision ||
        owner.pairing !== view.pairing
      ) {
        throw new LinkError(
          'LINK_IDENTITY_MISMATCH',
          'account auth differs from enrolled authority',
          403,
        );
      }
      let valid = false;
      try {
        valid = await crypto.subtle.verify(
          'Ed25519',
          await importPublicKeyFromRaw(
            matrixBase64(context.home.publicKey, 32),
          ),
          matrixBase64(text(signed.signature), 64),
          new TextEncoder().encode(canonicalJson(view)),
        );
      } catch { /* Malformed signature grants no credential authority. */ }
      if (!valid) {
        throw new LinkError(
          'LINK_IDENTITY_MISMATCH',
          'invalid home account auth signature',
          403,
        );
      }
      return { record, view, after: integer(payload.after) };
    };
    let selected = await verify(first);
    const superseded: typeof selected[] = [];
    for (const candidate of pending.slice(1, end + 1)) {
      let next: typeof selected;
      try {
        next = await verify(candidate);
      } catch (error) {
        // A later invalid record cannot erase an earlier valid revocation. It
        // remains pending and will receive its normal refusal on the next turn.
        if (error instanceof LinkError) break;
        throw error;
      }
      if (
        next.after !== selected.view.sourceCut ||
        !accountAuthSupersedes(selected.view, next.view)
      ) break;
      superseded.push(selected);
      selected = next;
    }
    const { record, view } = selected;
    if (scope?.pending_hash && scope.pending_hash !== record.hash) {
      throw new LinkError(
        'LINK_DIVERGED',
        'auth snapshot differs from pending prefix',
      );
    }
    // Control and auth streams progress independently. Only authenticated old
    // snapshots can be retired; future snapshots wait for their control. Repeat
    // in each owning transaction so an asynchronous control advance cannot
    // install old credentials or publish obsolete readiness.
    const selectedScope = 'auth:@' + view.localpart + ':' + view.server;
    const current = async function currentAccountScope(conn: Conn) {
      const activation = await readOwnerScopeRevision(
        conn,
        view.pairing,
        selectedScope,
      );
      if (!activation || activation.revision < view.ownerRevision) {
        throw new LinkError(
          'LINK_UNAVAILABLE',
          'account auth awaits ownership control',
          503,
        );
      }
      return activation.revision === view.ownerRevision;
    };
    const tenant = await store.tenant(view.server);
    return await applyTenantPrefix(
      {
        db,
        tenant,
        pairings: this.pairings,
        self: this.tenant.serverName,
        journal,
        stream,
        record,
        scope: selectedScope,
        after: superseded[0]?.after ?? selected.after,
        cut: view.sourceCut,
        superseded: superseded.map((entry) => ({
          record: entry.record,
          result: {
            localpart: entry.view.localpart,
            cut: entry.view.sourceCut,
            revision: entry.view.revision,
            supersededBy: record.sequence,
          },
        })),
        ready: current,
      },
      async function commitAccountPrefix(admission) {
        const cuts =
          view.authority.facts.some((fact) =>
              fact.kind === 'deactivate' && fact.erase
            )
            ? await captureErasureCuts(store)
            : undefined;
        return await commitLinkApplication(
          tenant,
          'home',
          record,
          async (conn) => {
            const keyCut = await keyChangesCut(conn);
            const before = await syncStreamHeads(conn);
            let projectionRevision = 0;
            if (await current(conn)) {
              projectionRevision = await publishAccountAuth(
                conn,
                view,
                record,
                cuts,
                owner.retiredEdgeIncarnations,
              );
            }
            return {
              projectionRevision,
              result: {
                localpart: view.localpart,
                cut: view.sourceCut,
                revision: view.revision,
                publicKeysChanged: await publicKeysChangedAfter(
                  conn,
                  keyCut,
                ),
                inboxChanged:
                  (await syncStreamHeads(conn)).inbox !== before.inbox,
              },
            };
          },
          {
            admit: function admitAccountPrefix(conn) {
              conn.admit(admission.nativeCheck);
              return Promise.resolve();
            },
          },
        );
      },
      projectAccountReceipt,
      {
        localpart: view.localpart,
        cut: view.sourceCut,
        revision: view.revision,
      },
    );
  }
}

/** Per-account fair exporter. Mutations wake it promptly; periodic scans also
 * recover a missed notification/restart and publish fresh home auth cuts. */
export function startAccountExports(options: {
  store: Store;
  tenant: Tenant;
  pollseconds: DynamicOption<number>;
  users(): Promise<string[]>;
  emit(localpart: string): Promise<ExportResult>;
  changed(streams: readonly Stream[]): void;
  failed(error: unknown): void;
}) {
  let stopped = false, dirty = false;
  let scanning: Promise<void> | undefined;
  const running = new Map<string, Promise<void>>();
  const rerun = new Set<string>();
  const wake = () => {
    if (stopped) return;
    dirty = true;
    scanning ??= (async () => {
      try {
        do {
          dirty = false;
          for (const user of await options.users()) {
            if (stopped) break;
            if (running.has(user)) {
              rerun.add(user);
              continue;
            }
            const work = (async () => {
              try {
                do {
                  rerun.delete(user);
                  try {
                    notifyExportChange(
                      await options.emit(user),
                      options.changed,
                    );
                  } catch (error) {
                    options.failed(error);
                  }
                } while (!stopped && rerun.delete(user));
              } finally {
                running.delete(user);
              }
            })();
            running.set(user, work);
          }
        } while (!stopped && dirty);
      } catch (error) {
        options.failed(error);
      } finally {
        scanning = undefined;
      }
    })();
  };
  const untenant = onTenantStream((store, name, source) => {
    if (
      source === 'local' && store === options.store &&
      name === options.tenant.serverName
    ) wake();
  });
  const timer = scheduleDynamicInterval(
    wake,
    () => resolveOption(options.pollseconds) * 1000,
    { reloadOn: ['facade.pollseconds'] },
  );
  let closed: Promise<void> | undefined;
  wake();
  return {
    wake,
    close: () =>
      closed ??= (async () => {
        stopped = true;
        timer.close();
        untenant();
        await scanning;
        await Promise.all(running.values());
      })(),
  };
}
