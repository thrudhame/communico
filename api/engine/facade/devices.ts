// Enrolled semantic exchange for current device owners. Public facts remain
// tenant-owned; the journal acknowledges only their durable owner application.
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';
import type { Conn } from '#engine/store/db.ts';
import type { Store } from '#engine/store/index.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import {
  archivedDeviceEntryId,
  type ArchivedDeviceInput,
} from '#engine/tenant/device-replay.ts';
import {
  type ArchivedKeyConsumption,
  keyConsumptionEntryId,
  retainKeyConsumption,
} from '#engine/tenant/key-consumption-replay.ts';
import {
  captureDeviceOperations,
  type DeviceOperation,
} from '#engine/tenant/device-source.ts';
import { importDeviceOperation } from '#engine/tenant/device-operations.ts';
import {
  captureFallbackFacts,
  type FallbackFact,
  fallbackFactOf,
  importFallbackFact,
  retainFallbackUse,
} from '#engine/tenant/fallback-publications.ts';
import {
  captureDevicePublications,
  type DevicePublication,
  importDevicePublication,
  importFrozenDevicePublication,
} from '#engine/tenant/device-stream.ts';
import {
  keyChangesCut,
  publicKeysChangedAfter,
} from '#engine/tenant/changes.ts';
import {
  captureSigningOperations,
  importSigningOperation,
  type SigningOperation,
} from '#engine/tenant/signing-operations.ts';
import {
  captureSignatureOperations,
  importSignatureOperation,
  type SignatureOperation,
} from '#engine/tenant/signature-operations.ts';
import {
  commitLinkApplication,
  readLinkApplication,
  type TenantLinkReceipt,
} from '#engine/tenant/link-applications.ts';
import { checkLocalpart } from '#engine/tenant/users.ts';
import { tenantChangesCommitted } from '#engine/tenant/hooks.ts';
import {
  captureKeyHistory,
  type KeyBootstrap,
  type KeyHistory,
  KeyHistoryProof,
  type KeyKind,
  type KeyManifest,
  type KeyOperation,
  missingBootstrapFacts,
  retainKeyBootstrap,
} from '#engine/tenant/key-bootstrap.ts';
import {
  type DomainBinding,
  requireAccountExport,
  requireAccountSelection,
  requireDomainControl,
} from './domain-control.ts';
import type { NodeIdentity } from './identity.ts';
import {
  appendRecord,
  type Journal,
  readOutgoingRecords,
  retainedSignedRecord,
} from './journal.ts';
import type { OwnerControl } from './ownership.ts';
import type { Grant, Pairings } from './pairing.ts';
import {
  integer,
  LinkError,
  type LinkRecord,
  object,
  RETAINED_DEVICE_CAPABILITY,
  type Stream,
  text,
} from './protocol.ts';
import { type ObserveCut, ReplicaCutPending } from './readiness.ts';
import { signingFence } from './signing-authority.ts';
import {
  type ArchiveClaim,
  type ReplayResult,
  RESTORE_OPERATION_PREFIX,
} from './restore-log.ts';

type ReadRetainedDevice = (
  claim: ArchiveClaim,
  locator: string[],
) => Promise<ArchivedKeyConsumption | ArchivedDeviceInput | null>;

function retainedDeviceResult(
  disposition: ReplayResult['disposition'],
  receipt: unknown,
  publicKeysChanged = false,
  changed = false,
) {
  const result: ReplayResult = { disposition, receipt };
  return { result, publicKeysChanged, changed };
}

async function applyArchivedPublicFact(
  conn: Conn,
  view: DomainBinding,
  fact: ArchivedDeviceInput,
) {
  switch (fact.kind) {
    case 'fallback-history':
      return retainedDeviceResult('terminal', { fallbackUse: 'unprovable' });
    case 'signing-operation':
      return retainedDeviceResult('refused', {
        reason: 'facade cannot author cross-signing revisions',
      });
    case 'fallback-use': {
      const use = fallbackFactOf(
        JSON.parse(fact.bytes),
        '@' + view.localpart + ':' + view.server,
      );
      if (use.kind !== 'used') mismatch('retained fallback is not a use');
      const disposition = await retainFallbackUse(conn, view.localpart, use);
      return retainedDeviceResult(
        disposition,
        disposition === 'terminal'
          ? { reason: 'fallback publication is not current' }
          : { id: use.id, revision: use.revision },
        false,
        disposition === 'applied',
      );
    }
    case 'device-operation':
    case 'signature-operation':
    case 'device-publication': {
      const { operation } = fact;
      if (fact.kind === 'device-operation' && !fact.creation) {
        return retainedDeviceResult('refused', {
          reason: 'original device creation not proved',
        });
      }
      if (fact.kind === 'device-publication' && !fact.body) {
        return retainedDeviceResult('terminal', {
          wire: 'unprovable',
          streamId: fact.operation.wire.streamId,
        });
      }
      const proof = KeyHistoryProof.fromArchive({
        ...view,
        kind: 'key-history',
        keyKind: fact.kind,
        operation,
        ...(fact.kind === 'device-operation' && fact.creation
          ? { creation: fact.creation }
          : {}),
      });
      const keyCut = await keyChangesCut(conn);
      const applied = fact.kind === 'device-operation'
        ? await importDeviceOperation(
          conn,
          fact.operation,
          fact.operation,
          proof,
        )
        : fact.kind === 'signature-operation'
        ? await importSignatureOperation(
          conn,
          fact.operation,
          fact.operation,
          proof,
        )
        : await importFrozenDevicePublication(
          conn,
          fact.operation,
          fact.body!,
          proof,
        );
      return retainedDeviceResult(applied ? 'applied' : 'known', {
        operationId: operation.operationId,
      }, await publicKeysChangedAfter(conn, keyCut));
    }
  }
}

export type DeviceView = DomainBinding & {
  kind: 'device-operation';
  operation: DeviceOperation;
};
type SigningView = DomainBinding & {
  kind: 'signing-operation';
  operation: SigningOperation;
};
type SignatureView = DomainBinding & {
  kind: 'signature-operation';
  operation: SignatureOperation;
};
type PublicationView = DomainBinding & {
  kind: 'device-publication';
  operation: DevicePublication;
};
type KeyView = DeviceView | SigningView | SignatureView | PublicationView;
type FallbackView = DomainBinding & {
  kind: 'device-fallback';
  fact: FallbackFact;
};
type KeyEnvelope = KeyView | KeyBootstrap | KeyHistory | FallbackView;
const keyKinds = {
  'device-operation': { prefix: 'device:', stream: 'devices:@' },
  'signing-operation': { prefix: 'signing:', stream: 'signing:@' },
  'signature-operation': { prefix: 'signature:', stream: 'signatures:@' },
  'device-publication': {
    prefix: 'publication:',
    stream: 'device-publications:@',
  },
} as const;

function keyKind(value: string): value is KeyView['kind'] {
  return Object.hasOwn(keyKinds, value);
}

export function isKeyStream(stream: Stream): boolean {
  return stream.stream.startsWith('key-bootstrap:@') ||
    stream.stream.startsWith('key-history:@') ||
    stream.stream.startsWith('device-fallback:@') ||
    Object.values(keyKinds).some(({ stream: prefix }) =>
      stream.stream.startsWith(prefix)
    );
}

function mismatch(message: string): never {
  throw new LinkError('LINK_IDENTITY_MISMATCH', message, 403);
}

export { viewOf as peerKeyView };
function viewOf(raw: unknown, version = 2): KeyEnvelope {
  const row = object(raw);
  const localpart = text(row.localpart);
  if (
    typeof row.kind !== 'string' ||
    (!keyKind(row.kind) && row.kind !== 'key-bootstrap' &&
      row.kind !== 'key-history' && row.kind !== 'device-fallback')
  ) {
    mismatch('unknown public key operation');
  }
  const binding: DomainBinding = {
    server: text(row.server),
    pairing: text(row.pairing),
    grantRevision: integer(row.grantRevision, 1),
    ownerRevision: integer(row.ownerRevision, 1),
    localpart,
    source: text(row.source),
    incarnation: text(row.incarnation),
  };
  let view: KeyEnvelope;
  if (row.kind === 'key-bootstrap') {
    const manifest = object(row.manifest), parsed = {} as KeyManifest;
    for (const kind of Object.keys(keyKinds) as KeyKind[]) {
      if (version === 1 && kind === 'device-publication') continue;
      const refs = manifest[kind];
      if (!Array.isArray(refs)) mismatch('invalid key manifest');
      parsed[kind] = refs.map((raw) => {
        const fact = object(raw), payloadHash = text(fact.payloadHash);
        if (!/^[a-f0-9]{64}$/.test(payloadHash)) {
          mismatch('invalid key manifest hash');
        }
        return { operationId: text(fact.operationId), payloadHash };
      }).sort((a, b) =>
        a.operationId < b.operationId
          ? -1
          : a.operationId > b.operationId
          ? 1
          : 0
      );
      if (
        new Set(parsed[kind]!.map((fact) => fact.operationId)).size !==
          parsed[kind]!.length
      ) mismatch('duplicate key manifest fact');
    }
    view = { ...binding, kind: 'key-bootstrap', manifest: parsed };
  } else if (row.kind === 'key-history') {
    if (
      typeof row.keyKind !== 'string' || !keyKind(row.keyKind) ||
      (version === 1 && row.keyKind === 'device-publication')
    ) {
      mismatch('invalid historical key kind');
    }
    view = {
      ...binding,
      kind: 'key-history',
      keyKind: row.keyKind,
      operation: object(row.operation) as KeyOperation,
      ...(row.keyKind === 'device-operation'
        ? { creation: object(row.creation) as KeyHistory['creation'] }
        : {}),
    };
  } else if (row.kind === 'device-fallback') {
    view = {
      ...binding,
      kind: 'device-fallback',
      fact: fallbackFactOf(row.fact, '@' + localpart + ':' + binding.server),
    };
    if (
      (view.fact.kind === 'publication') !== (view.source === 'home') ||
      (view.fact.kind === 'publication' &&
        view.fact.homeIncarnation !== view.incarnation)
    ) {
      mismatch('invalid fallback fact source');
    }
  } else {
    view = {
      ...binding,
      kind: row.kind as KeyView['kind'],
      operation: object(row.operation),
    } as KeyView;
  }
  if (
    checkLocalpart(localpart) !== localpart ||
    canonicalJson(view) !== canonicalJson(raw) ||
    (view.kind !== 'device-fallback' &&
      (view.kind === 'key-bootstrap'
        ? view.source !== 'home'
        : view.operation.localpart !== localpart || (view.kind === 'key-history'
          ? view.source !== 'home'
          : view.operation.source !== view.source ||
            view.operation.incarnation !== view.incarnation)))
  ) mismatch('device operation differs from signed source or account');
  return view;
}

function operationId(view: KeyEnvelope) {
  if (
    view.kind === 'key-bootstrap' || view.kind === 'key-history' ||
    view.kind === 'device-fallback'
  ) {
    return view.kind + ':' +
      createHash('sha256').update(canonicalJson(view)).digest('hex');
  }
  return keyKinds[view.kind].prefix +
    createHash('sha256').update(canonicalJson([
      view.pairing,
      view.grantRevision,
      view.ownerRevision,
      view.operation.operationId,
    ])).digest('hex');
}

function streamName(
  kind: KeyEnvelope['kind'],
  localpart: string,
  server: string,
) {
  return (keyKind(kind) ? keyKinds[kind].stream : kind + ':@') + localpart +
    ':' + server;
}

function decodeKeyRecord(record: LinkRecord) {
  if (
    (!keyKind(record.type) && record.type !== 'key-bootstrap' &&
      record.type !== 'key-history' && record.type !== 'device-fallback') ||
    (record.type === 'key-bootstrap' || record.type === 'key-history'
      ? record.version !== 1 && record.version !== 2
      : record.version !== 1)
  ) {
    throw new LinkError('LINK_CAPABILITY_MISMATCH', 'not device operation');
  }
  const signed = object(record.payload);
  return {
    view: viewOf(
      signed.body,
      record.type === 'key-bootstrap' || record.type === 'key-history'
        ? record.version
        : 2,
    ),
    signature: signed.signature,
  };
}

export class DeviceOperations {
  constructor(
    private readonly store: Store,
    private readonly tenant: Tenant,
    private readonly pairings: Pairings,
    private readonly node?: Pick<
      NodeIdentity,
      'node' | 'incarnation' | 'signer'
    >,
  ) {}

  private async binding(pairing?: string) {
    let grant: Grant;
    if (this.node) {
      grant = await this.pairings.active();
      if (pairing && pairing !== grant.body.transcript.body.context.id) {
        mismatch('wrong device pairing');
      }
    } else {
      if (!pairing) mismatch('home device exchange requires pairing');
      const connection = await this.pairings.connection(pairing);
      if (connection.state !== 'paired' || !connection.grant) {
        mismatch('device exchange requires paired home');
      }
      grant = connection.grant;
    }
    const context = grant.body.transcript.body.context;
    if (
      context.server !== this.tenant.serverName || (this.node &&
        (context.node !== this.node.node ||
          grant.body.transcript.body.incarnation !== this.node.incarnation))
    ) mismatch('device exchange differs from enrolled node');
    return grant;
  }

  private async selected(conn: Conn, grant: Grant, localpart: string) {
    if (checkLocalpart(localpart) !== localpart) {
      mismatch('invalid device account');
    }
    const context = grant.body.transcript.body.context;
    const [row] = await conn.query(
      'SELECT state,grant_json FROM facade_pairings WHERE id=? AND side=?',
      [context.id, this.node ? 'facade' : 'home'],
    );
    if (row?.state !== 'paired' || row.grant_json !== canonicalJson(grant)) {
      mismatch('device exchange grant changed');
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

  private async tenantSelected(conn: Conn, view: DomainBinding) {
    await requireDomainControl(conn, view);
    if (!this.node) return;
    await requireAccountSelection(conn, view);
  }

  private async verifyRecord(
    record: LinkRecord,
    view: KeyEnvelope,
    signature: unknown,
    grant: Grant,
    peer: string,
  ) {
    const { context, incarnation, key } = grant.body.transcript.body;
    if (
      view.kind !== record.type || view.server !== context.server ||
      view.pairing !== context.id ||
      view.grantRevision !== grant.body.revision ||
      view.source !== peer || peer !== (this.node ? 'home' : context.node) ||
      record.source !== peer ||
      record.incarnation !== (this.node ? context.id : incarnation) ||
      record.stream !== streamName(view.kind, view.localpart, view.server) ||
      record.operationId !== operationId(view)
    ) mismatch('device record differs from enrolled source or scope');
    let valid = false;
    try {
      valid = await crypto.subtle.verify(
        'Ed25519',
        await importPublicKeyFromRaw(matrixBase64(
          this.node ? context.home.publicKey : key.publicKey,
          32,
        )),
        matrixBase64(text(signature), 64),
        new TextEncoder().encode(canonicalJson(view)),
      );
    } catch { /* Malformed signatures carry no public device authority. */ }
    if (!valid) mismatch('invalid device operation signature');
    if (
      (view.kind === 'key-bootstrap' || view.kind === 'key-history') &&
      !this.node
    ) mismatch('only home may attest key history or completeness');
  }

  /** A received declaration is a manifest, not proof of durable receipt of
   * its facts. Only the semantic owner can classify this cut. */
  async bootstrapCut(
    journal: Journal,
    localpart: string,
    pairing: string,
    observe: ObserveCut,
  ): Promise<ReplicaCutPending> {
    const grant = await this.binding(pairing);
    const name = (kind: KeyEnvelope['kind']) =>
      streamName(kind, localpart, this.tenant.serverName);
    const inbox = (stream: string): Stream => ({
      source: 'home',
      incarnation: pairing,
      stream,
    });
    const stream = name('key-bootstrap');
    observe(pairing, stream);
    const declaration = await journal.next('home', inbox(stream));
    if (!declaration) return new ReplicaCutPending(pairing, stream, true);
    const { view, signature } = decodeKeyRecord(declaration);
    if (view.kind !== 'key-bootstrap') mismatch('not a key declaration');
    await this.verifyRecord(declaration, view, signature, grant, 'home');

    const ownerStream = 'owner-control';
    const factStreams = [
      name('key-history'),
      ...Object.entries(view.manifest)
        .filter(([, facts]) => facts.length)
        .map(([kind]) => name(kind as KeyKind)),
    ];
    for (const dependency of [ownerStream, ...factStreams]) {
      observe(pairing, dependency);
    }
    // Capture received prefixes before reading applied facts. A fact completing
    // between the two observations must be visible in at least one of them.
    const owner = await journal.heads('home', 'in', inbox(ownerStream));
    const prefixes = await Promise.all(
      factStreams.map(async (dependency) =>
        [dependency, await journal.pending('home', inbox(dependency))] as const
      ),
    );
    const tenant = await this.store.tenant(this.tenant.serverName);
    const controlReady = async (conn: Conn) => {
      try {
        await requireDomainControl(conn, view);
        return true;
      } catch (error) {
        if (error instanceof LinkError && error.code === 'LINK_UNAVAILABLE') {
          return false;
        }
        throw error;
      }
    };
    const serverReady = await (await this.store.server()).tx(async (conn) => {
      await this.selected(conn, grant, localpart);
      return await controlReady(conn);
    });
    const { missing, tenantReady } = await tenant.tx(async (conn) => {
      await requireAccountSelection(conn, view);
      return {
        missing: await missingBootstrapFacts(conn, view),
        tenantReady: await controlReady(conn),
      };
    });
    const prerequisites: { stream: string; after: number }[][] = [];
    let needsHome = false;
    if (!serverReady || !tenantReady) {
      if (owner.received.sequence > owner.applied.sequence) {
        prerequisites.push([{
          stream: ownerStream,
          after: owner.applied.sequence,
        }]);
      } else needsHome = true;
    }
    const factId = (kind: KeyKind, operationId: string, hash: string) =>
      JSON.stringify([kind, operationId, hash]);
    const sources = new Map(
      missing.map((
        { kind, fact },
      ) => [
        factId(kind, fact.operationId, fact.payloadHash),
        new Map<string, number>(),
      ]),
    );
    for (const [dependency, records] of prefixes) {
      for (const record of records) {
        const { view: candidate, signature } = decodeKeyRecord(record);
        const kind = candidate.kind === 'key-history'
          ? candidate.keyKind
          : candidate.kind;
        if (!('operation' in candidate) || !keyKind(kind)) break;
        const { operationId, payloadHash } = candidate.operation;
        const cuts = sources.get(factId(kind, operationId, payloadHash));
        if (!cuts || cuts.has(dependency)) continue;
        await this.verifyRecord(record, candidate, signature, grant, 'home');
        cuts.set(dependency, records[0].sequence - 1);
      }
    }
    for (const cuts of sources.values()) {
      if (!cuts.size) needsHome = true;
      else {prerequisites.push(
          [...cuts].map(([stream, after]) => ({ stream, after })),
        );}
    }
    return new ReplicaCutPending(
      pairing,
      stream,
      needsHome,
      declaration.sequence - 1,
      prerequisites,
    );
  }

  /** Export original local owner intent only. Full bootstrap/history and public
   * reader activation are separate contracts, not implied by this suffix. */
  async export(localpart: string, pairing?: string) {
    return await this.exportOperations('device-operation', localpart, pairing);
  }

  /** Home-authored complete cross-signing identities share the device link's
   * admission/receipt contract, but have their own independently drained stream. */
  async exportSigning(localpart: string, pairing?: string) {
    return await this.exportOperations('signing-operation', localpart, pairing);
  }

  /** Verified overlays travel independently of the owner of their target keys. */
  async exportSignatures(localpart: string, pairing?: string) {
    return await this.exportOperations(
      'signature-operation',
      localpart,
      pairing,
    );
  }

  /** Runtime suffix composition, not a semantic completeness declaration. Each
   * type retains its own journal so a pending dependency cannot block its peers. */
  async exportChanges(
    localpart: string,
    pairing?: string,
    fallback = Boolean(this.node),
  ) {
    const results = await Promise.allSettled([
      this.export(localpart, pairing),
      this.exportSigning(localpart, pairing),
      this.exportSignatures(localpart, pairing),
      ...(fallback ? [this.exportFallbacks(localpart, pairing)] : []),
    ]);
    // Capture after source owners settle, including when one is unavailable.
    // Its independent journal still drains the retained publication evidence.
    results.push(
      ...await Promise.allSettled([
        this.exportPublications(localpart, pairing),
      ]),
    );
    const records = [];
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      for (const record of result.value) records.push(record);
    }
    return records;
  }

  private async exportFallbacks(localpart: string, pairing?: string) {
    const { binding, value: facts, publish } = await this.captureKeyExport(
      localpart,
      pairing,
      (conn) => captureFallbackFacts(conn, localpart),
    );
    return await publish(
      facts.map((fact) =>
        viewOf({ ...binding, kind: 'device-fallback', fact })
      ),
    );
  }

  async exportPublications(localpart: string, pairing?: string) {
    return await this.exportOperations(
      'device-publication',
      localpart,
      pairing,
    );
  }

  /** The same source owners capture one complete tenant cut; each dependency
   * keeps its own stream. A separate declaration can wait without blocking them. */
  async bootstrap(localpart: string, pairing: string) {
    if (this.node) mismatch('only home may declare key bootstrap');
    const { binding, value: history, publish } = await this.captureKeyExport(
      localpart,
      pairing,
      (conn) => captureKeyHistory(conn, localpart),
    );
    const views: KeyEnvelope[] = [];
    const manifest = {} as KeyManifest;
    for (const kind of Object.keys(keyKinds) as KeyKind[]) {
      manifest[kind] = history[kind].map(({ operationId, payloadHash }) => ({
        operationId,
        payloadHash,
      }));
      for (const operation of history[kind]) {
        const view = operation.source === binding.source &&
            operation.incarnation === binding.incarnation
          ? viewOf({ ...binding, kind, operation })
          : viewOf({
            ...binding,
            kind: 'key-history',
            keyKind: kind,
            operation,
            ...(kind === 'device-operation'
              ? {
                creation: history.creations.get(
                  (operation as DeviceOperation).deviceIncarnation,
                ),
              }
              : {}),
          });
        views.push(view);
      }
    }
    views.push(viewOf({ ...binding, kind: 'key-bootstrap', manifest }));
    return await publish(views);
  }

  private async captureKeyExport<T>(
    localpart: string,
    pairing: string | undefined,
    capture: (conn: Conn, binding: DomainBinding) => Promise<T>,
  ) {
    const grant = await this.binding(pairing),
      context = grant.body.transcript.body.context;
    const server = await this.store.server();
    const unchanged = signingFence(server);
    const control = await server.tx(async (conn) => {
      conn.admit(unchanged);
      await this.selected(conn, grant, localpart);
      const [row] = await conn.query(
        'SELECT c.signed_json FROM facade_owner_activation a JOIN facade_owner_controls c ON c.pairing=a.pairing AND c.revision=a.revision WHERE a.pairing=?',
        [context.id],
      );
      if (!row) {
        throw new LinkError(
          'LINK_UNAVAILABLE',
          'device export awaits ownership control',
          503,
        );
      }
      return JSON.parse(String(row.signed_json)).body as OwnerControl;
    }, { readOnly: true });
    const source = control.nodes.find((node) =>
      node.node === (this.node?.node ?? 'home')
    );
    if (!source) mismatch('device source unavailable');
    const binding: DomainBinding = {
      server: context.server,
      pairing: context.id,
      grantRevision: grant.body.revision,
      ownerRevision: control.revision,
      localpart,
      source: source.node,
      incarnation: source.incarnation,
    };
    const selected = this.selected.bind(this);
    async function admitExport(conn: Conn) {
      await selected(conn, grant, localpart);
      await requireDomainControl(conn, binding, 'exact');
      conn.admit(unchanged);
    }
    const value = await (await this.store.tenant(binding.server)).tx(
      async (conn) => {
        conn.admit(unchanged);
        await this.tenantSelected(conn, binding);
        await requireDomainControl(conn, binding, 'exact');
        return await capture(conn, binding);
      },
    );
    const peer = this.node ? 'home' : context.node;
    const incarnation = this.node ? binding.incarnation : context.id;
    const signer = this.node?.signer() ?? this.tenant.signer();
    async function publish(views: readonly KeyEnvelope[]) {
      const entries = views.map((view) => ({
        view,
        append: {
          source: binding.source,
          incarnation,
          stream: streamName(view.kind, localpart, binding.server),
          type: view.kind,
          // Existing historical envelopes keep their immutable version.
          version: view.kind === 'key-bootstrap' ||
              (view.kind === 'key-history' &&
                view.keyKind === 'device-publication')
            ? 2
            : 1,
          operationId: operationId(view),
        },
      }));
      // Even an empty or entirely retained export must check the current cut.
      const existing = await server.tx(async (conn) => {
        await admitExport(conn);
        return await readOutgoingRecords(
          conn,
          peer,
          binding.source,
          incarnation,
          [...new Set(entries.map(({ append }) => append.stream))],
          entries.map(({ append }) => append.operationId),
        );
      }, { readOnly: true });
      const records: LinkRecord[] = [];
      for (const { view, append } of entries) {
        const body = canonicalJson(view);
        const held = retainedSignedRecord(existing, append, body);
        if (held) {
          records.push(held);
          continue;
        }
        const payload = { body: view, signature: await signer.sign(body) };
        const record = await server.tx(async (conn) => {
          await admitExport(conn);
          return await appendRecord(conn, peer, { ...append, payload });
        });
        existing.set(append.operationId, record);
        records.push(record);
      }
      return records;
    }
    return { binding, value, publish };
  }

  private async exportOperations(
    kind: KeyKind,
    localpart: string,
    pairing?: string,
  ) {
    const { binding, value: operations, publish } = await this.captureKeyExport(
      localpart,
      pairing,
      async (conn, binding) => {
        switch (kind) {
          case 'device-operation':
            return await captureDeviceOperations(conn, localpart);
          case 'signing-operation':
            return await captureSigningOperations(conn, localpart);
          case 'signature-operation':
            return await captureSignatureOperations(conn, localpart);
          case 'device-publication':
            return (await captureDevicePublications(conn, localpart)).filter((
              operation,
            ) =>
              operation.source === binding.source &&
              operation.incarnation === binding.incarnation
            );
        }
      },
    );
    return await publish(
      operations.map((operation) => viewOf({ ...binding, kind, operation })),
    );
  }

  private async applyRetainedDevice(
    journal: Journal,
    stage: NonNullable<Awaited<ReturnType<Journal['nextTenantStage']>>>,
    pairing: string,
    readOriginal: ReadRetainedDevice,
  ) {
    const { record } = stage;
    const serverName = this.tenant.serverName;
    const tenant = await this.store.tenant(serverName);
    const store = this.store;
    function finishDevice(receipt: TenantLinkReceipt) {
      return journal.finishTenantStage(
        stage,
        tenant,
        receipt,
        async function projectDevice(application) {
          const { result, changed, publicKeysChanged } = object(
            application.result,
          );
          await tenantChangesCommitted(
            store,
            serverName,
            application.projectionRevision,
            changed === true,
            'replica',
            publicKeysChanged === true,
          );
          return result;
        },
      );
    }
    const prior = await readLinkApplication(tenant, record.source, record);
    if (prior) return await finishDevice(prior);
    const server = await this.store.server();
    const unchanged = signingFence(server);
    const grant = await this.binding(pairing);
    const { context, incarnation } = grant.body.transcript.body;
    const payload = object(record.payload), input = object(payload.input);
    if (!Array.isArray(input.locator)) mismatch('invalid retained key locator');
    const locator = input.locator.map(text);
    const consumption = locator[0] === 'key_consumptions';
    const suffix = ':' + serverName;
    const localpart = record.stream.slice('devices:@'.length, -suffix.length);
    const id = consumption
      ? keyConsumptionEntryId(serverName, locator)
      : archivedDeviceEntryId(serverName, locator);
    const restore = object(payload.restore);
    if (
      payload.kind !==
        (consumption ? 'retained-key-consumption' : 'retained-device-fact') ||
      (consumption && (locator.length !== 6 || locator[1] !== localpart)) ||
      record.source !== context.node ||
      record.incarnation !== incarnation ||
      record.stream !== 'devices:@' + localpart + ':' + serverName ||
      restore.id !== id || record.operationId !== RESTORE_OPERATION_PREFIX + id
    ) {
      mismatch(
        'retained device differs from enrolled source or scope',
      );
    }
    const view: DomainBinding = {
      server: serverName,
      pairing,
      grantRevision: grant.body.revision,
      ownerRevision: 0,
      localpart,
      source: context.node,
      incarnation,
    };
    const selected = this.selected.bind(this);
    await server.tx(async function checkArchiveDeviceScope(conn) {
      await selected(conn, grant, localpart);
      await requireDomainControl(conn, view);
    });
    const claim = object(payload.claim);
    const original = await readOriginal({
      archive: text(claim.archive),
      retired: text(claim.retired),
      oldBinding: text(claim.oldBinding),
    }, locator);
    const receipt = await commitLinkApplication<
      { result: ReplayResult; changed: boolean }
    >(
      tenant,
      record.source,
      record,
      async function applyArchiveDevice(conn) {
        if (
          !original ||
          ('localpart' in original && original.localpart !== localpart) ||
          canonicalJson(original) !== canonicalJson(input) ||
          createHash('sha256').update(original.bytes).digest('hex') !==
            restore.digest
        ) {
          return {
            result: {
              result: {
                disposition: 'refused',
                receipt: { reason: 'archive device fact not proved' },
              },
              changed: false,
            },
          };
        }
        const [user] = await conn.query(
          'SELECT deactivated FROM users WHERE localpart=?',
          [localpart],
        );
        if (!user || user.deactivated !== 0) {
          return {
            result: {
              result: {
                disposition: 'terminal',
                receipt: { reason: 'account inactive' },
              },
              changed: false,
            },
          };
        }
        if (!('kind' in original)) {
          return {
            result: original.creation
              ? await retainKeyConsumption(conn, {
                ...original,
                creation: original.creation,
              })
              : retainedDeviceResult('refused', {
                reason: 'archive consumption not proved',
              }),
          };
        }
        try {
          return {
            result: await applyArchivedPublicFact(conn, view, original),
          };
        } catch (error) {
          if (
            (error instanceof MatrixError && error.status === 409) ||
            (error instanceof LinkError && error.code === 'LINK_DIVERGED')
          ) {
            return {
              result: retainedDeviceResult('refused', {
                reason: 'original device fact conflicts at home',
              }),
            };
          }
          throw error;
        }
      },
      {
        async admit(conn) {
          conn.admit(unchanged);
          await requireDomainControl(conn, view);
        },
      },
    );
    return await finishDevice(receipt);
  }

  async apply(
    journal: Journal,
    stream: Stream,
    pairing?: string,
    readOriginal?: ReadRetainedDevice,
  ): Promise<boolean> {
    if (!this.node && !pairing) {
      mismatch('home device exchange requires pairing');
    }
    const peer = this.node ? 'home' : stream.source;
    const stage = await journal.nextTenantStage(peer, stream);
    if (!stage) return false;
    const { record } = stage;
    if (
      record.type === RETAINED_DEVICE_CAPABILITY.type &&
      record.version === RETAINED_DEVICE_CAPABILITY.version
    ) {
      if (this.node || !pairing || !readOriginal) {
        throw new LinkError(
          'LINK_CAPABILITY_MISMATCH',
          'no retained key reader',
        );
      }
      return await this.applyRetainedDevice(
        journal,
        stage,
        pairing,
        readOriginal,
      );
    }
    const { view, signature } = decodeKeyRecord(record);
    if (
      view.kind !== record.type || view.server !== this.tenant.serverName ||
      (!this.node && view.pairing !== pairing)
    ) {
      mismatch('device completion differs from local scope');
    }
    const tenant = await this.store.tenant(this.tenant.serverName);
    const prior = await readLinkApplication(tenant, peer, record);
    // Both fresh commits and exact receipt replays publish the local effects;
    // these hints are not part of the journal result sent to the peer.
    const store = this.store, serverName = this.tenant.serverName;
    const exactStage = stage;
    function complete(receipt: TenantLinkReceipt) {
      return journal.finishTenantStage(
        exactStage,
        tenant,
        receipt,
        async function projectDevices(application) {
          const { keyPoolChanged, publicKeysChanged, ...result } = object(
            application.result,
          );
          await tenantChangesCommitted(
            store,
            serverName,
            application.projectionRevision,
            keyPoolChanged === true,
            'replica',
            publicKeysChanged === true,
          );
          return result;
        },
      );
    }
    if (prior) return await complete(prior);
    const server = await this.store.server();
    const unchanged = signingFence(server);
    const grant = await this.binding(pairing),
      context = grant.body.transcript.body.context;
    await this.verifyRecord(record, view, signature, grant, peer);
    const history = view.kind === 'key-history'
      ? await KeyHistoryProof.verify(
        view,
        text(signature),
        context.home.publicKey,
      )
      : undefined;
    const check = async (conn: Conn) => {
      await this.selected(conn, grant, view.localpart);
      await requireDomainControl(conn, view);
    };
    await server.tx(check);
    const archived = view.kind === 'device-fallback' &&
      view.fact.kind === 'publication' &&
      await journal.isArchivedFallbackReceipt(peer, record);
    const receipt = await commitLinkApplication(
      tenant,
      peer,
      record,
      async (conn) => {
        const keyCut = await keyChangesCut(conn);
        let keyPoolChanged = false;
        if (view.kind === 'key-bootstrap') {
          await retainKeyBootstrap(
            conn,
            view,
            record.sequence,
            record.hash,
          );
        } else if (view.kind === 'device-fallback') {
          keyPoolChanged = await importFallbackFact(
            conn,
            view.localpart,
            view.source,
            view.fact,
            !archived,
          );
        } else {
          const kind = view.kind === 'key-history' ? view.keyKind : view.kind;
          const expected = {
            source: view.operation.source,
            incarnation: view.operation.incarnation,
            localpart: view.localpart,
          };
          if (kind === 'device-operation') {
            await importDeviceOperation(
              conn,
              view.operation,
              expected,
              history,
            );
          } else if (kind === 'signing-operation') {
            await importSigningOperation(
              conn,
              view.operation,
              expected,
              history,
            );
          } else if (kind === 'signature-operation') {
            await importSignatureOperation(
              conn,
              view.operation,
              expected,
              history,
            );
          } else {
            await importDevicePublication(
              conn,
              view.operation,
              expected,
              history,
            );
          }
        }
        const result = {
          operationId:
            view.kind === 'key-bootstrap' || view.kind === 'device-fallback'
              ? record.operationId
              : view.operation.operationId,
        };
        const publicKeysChanged = await publicKeysChangedAfter(
          conn,
          keyCut,
        );
        return { result: { ...result, publicKeysChanged, keyPoolChanged } };
      },
      {
        admit: async (conn) => {
          // The connection retains authority through native COMMIT.
          conn.admit(unchanged);
          await this.tenantSelected(conn, view);
        },
      },
    );
    // Completion cannot retroactively revoke admitted work. After ACK loss,
    // only the exact durable receipt can take this path, including cold replay.
    return await complete(receipt);
  }
}
