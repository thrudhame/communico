// Signed semantic to-device exchange. The receiving tenant owns expansion,
// inbox positions and ACKs; the journal carries only immutable owner facts.
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { config } from '#engine/config.ts';
import { decodeToDevice } from '#engine/federation/todevice.ts';
import { domainOf, localpartOf } from '#engine/ids.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';
import type { Conn } from '#engine/store/db.ts';
import type { Store } from '#engine/store/index.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import {
  type ArchiveDeviceView,
  type ArchivedIngressRouting,
  captureIngressToDevice,
  captureToDeviceExport,
  completeArchivedIngressRouting,
  completeIngressToDevice,
  importToDeviceOperation,
  type ToDeviceIngressReceipt,
  toDeviceMessageHash,
  type ToDeviceOperation,
} from '#engine/tenant/todevice-routing.ts';
import {
  captureLinkApplication,
  commitLinkApplication,
  type LinkApplicationIdentity,
  readLinkApplication,
  type TenantLinkReceipt,
} from '#engine/tenant/link-applications.ts';
import { tenantChangesCommitted } from '#engine/tenant/hooks.ts';
import { materializeRoamingTargets } from '#engine/tenant/todevice-routing.ts';
import { tenantAuthority } from '#engine/tenant/session-authority.ts';
import { checkLocalpart } from '#engine/tenant/users.ts';
import { syncStreamHeads } from '#engine/tenant/streams.ts';
import {
  type ArchivedToDeviceInput,
  toDeviceEntryId,
} from '#engine/tenant/restore-work.ts';
import {
  type DomainBinding,
  requireAccountExport,
  requireAccountSelection,
  requireDomainControl,
  requireSelectionReady,
} from './domain-control.ts';
import type { NodeIdentity } from './identity.ts';
import { appendRecord, type Journal } from './journal.ts';
import type { OwnerControl } from './ownership.ts';
import type { Grant, Pairings } from './pairing.ts';
import {
  integer,
  LinkError,
  object,
  RETAINED_TO_DEVICE_CAPABILITY,
  type Stream,
  text,
} from './protocol.ts';
import { signingFence } from './signing-authority.ts';
import {
  type ArchiveClaim,
  type ReplayResult,
  RESTORE_OPERATION_PREFIX,
} from './restore-log.ts';
import { receiveMessages } from '#engine/tenant/todevice.ts';

type ToDeviceView = DomainBinding & {
  kind: 'to-device';
  operation: ToDeviceOperation;
};

type ReadRetainedToDevice = (
  claim: ArchiveClaim,
  locator: readonly string[],
) => Promise<ArchivedToDeviceInput | null>;

function mismatch(message: string): never {
  throw new LinkError('LINK_IDENTITY_MISMATCH', message, 403);
}

export { viewOf as peerToDeviceView };
function viewOf(raw: unknown): ToDeviceView {
  const row = object(raw), localpart = text(row.localpart);
  const view: ToDeviceView = {
    kind: 'to-device',
    server: text(row.server),
    pairing: text(row.pairing),
    grantRevision: integer(row.grantRevision, 1),
    ownerRevision: integer(row.ownerRevision, 1),
    localpart,
    source: text(row.source),
    incarnation: text(row.incarnation),
    operation: object(row.operation) as ToDeviceOperation,
  };
  if (
    checkLocalpart(localpart) !== localpart ||
    canonicalJson(view) !== canonicalJson(raw) ||
    view.operation.localpart !== localpart ||
    view.operation.source !== view.source ||
    view.operation.incarnation !== view.incarnation
  ) mismatch('to-device operation differs from signed source or account');
  return view;
}

function retainedDeviceRoute(operation: ToDeviceOperation): boolean {
  return operation.kind === 'route' && operation.value.creations !== undefined;
}

function operationId(view: ToDeviceView) {
  return 'to-device:' + createHash('sha256').update(canonicalJson([
    view.pairing,
    view.grantRevision,
    view.ownerRevision,
    view.operation.operationId,
  ])).digest('hex');
}

function streamName(localpart: string, server: string) {
  return 'to-device:@' + localpart + ':' + server;
}

// These are local operation/capture identities, never wire records or authority.
// Admission still runs before consulting their exact tenant completion witness.
function captureIdentity(
  source: string,
  incarnation: string,
  stream: string,
  sequence: number,
  input: unknown,
): LinkApplicationIdentity {
  return {
    source,
    incarnation,
    stream,
    sequence,
    hash: createHash('sha256').update(canonicalJson(input)).digest('hex'),
  };
}

export function isToDeviceStream(stream: Stream): boolean {
  return stream.stream.startsWith('to-device:@');
}

export class ToDeviceOperations {
  constructor(
    private readonly store: Store,
    private readonly tenant: Tenant,
    private readonly pairings: Pairings,
    private readonly node?: Pick<
      NodeIdentity,
      'node' | 'incarnation' | 'signer'
    >,
    private readonly inboxSelected?: (localpart: string) => boolean,
  ) {}

  private async binding(pairing?: string) {
    let grant: Grant;
    if (this.node) {
      grant = await this.pairings.active();
      if (pairing && pairing !== grant.body.transcript.body.context.id) {
        mismatch('wrong to-device pairing');
      }
    } else {
      if (!pairing) mismatch('home to-device exchange requires pairing');
      const connection = await this.pairings.connection(pairing);
      if (connection.state !== 'paired' || !connection.grant) {
        mismatch('to-device exchange requires paired home');
      }
      grant = connection.grant;
    }
    const context = grant.body.transcript.body.context;
    if (
      context.server !== this.tenant.serverName || (this.node &&
        (context.node !== this.node.node ||
          grant.body.transcript.body.incarnation !== this.node.incarnation))
    ) {
      mismatch('to-device exchange differs from enrolled node');
    }
    return grant;
  }

  private async selected(conn: Conn, grant: Grant, localpart: string) {
    if (checkLocalpart(localpart) !== localpart) {
      mismatch('invalid to-device account');
    }
    const context = grant.body.transcript.body.context;
    const [row] = await conn.query(
      'SELECT state,grant_json FROM facade_pairings WHERE id=? AND side=?',
      [context.id, this.node ? 'facade' : 'home'],
    );
    if (row?.state !== 'paired' || row.grant_json !== canonicalJson(grant)) {
      mismatch('to-device exchange grant changed');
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

  /** Original ingress and semantic source intents meet at the existing tenant
   * owner. The server child can be retried after this commit without recapture. */
  async ingress(
    origin: string,
    raw: unknown,
    receipt?: ToDeviceIngressReceipt,
    pairing?: string,
    archived?: ArchiveDeviceView,
    originalRouting?: ArchivedIngressRouting,
  ) {
    const input = decodeToDevice(origin, this.tenant.serverName, raw);
    const grant = await this.binding(pairing),
      context = grant.body.transcript.body.context;
    const server = await this.store.server(), unchanged = signingFence(server);
    const accounts = [
      ...new Set(
        input.messages.filter((m) => domainOf(m.user) === context.server)
          .map((m) => localpartOf(m.user)),
      ),
    ];
    const bindings: DomainBinding[] = [];
    await server.tx(async (conn) => {
      const [row] = await conn.query(
        'SELECT c.signed_json FROM facade_owner_activation a JOIN facade_owner_controls c ON c.pairing=a.pairing AND c.revision=a.revision WHERE a.pairing=?',
        [context.id],
      );
      if (!row) {
        throw new LinkError(
          'LINK_UNAVAILABLE',
          'ingress awaits ownership control',
          503,
        );
      }
      const control = JSON.parse(String(row.signed_json)).body as OwnerControl;
      const source = control.nodes.find((n) =>
        n.node === (this.node?.node ?? 'home')
      );
      if (!source) mismatch('ingress source unavailable');
      for (const localpart of accounts) {
        await this.selected(conn, grant, localpart);
        const view: DomainBinding = {
          server: context.server,
          pairing: context.id,
          grantRevision: grant.body.revision,
          ownerRevision: control.revision,
          localpart,
          source: source.node,
          incarnation: source.incarnation,
        };
        await requireDomainControl(conn, view);
        bindings.push(view);
      }
    });
    const application = await (await this.store.tenant(context.server)).tx(
      async (conn) => {
        conn.admit(unchanged);
        for (const view of bindings) await this.tenantSelected(conn, view);
        const identity = await tenantAuthority(conn);
        requireSelectionReady(!!identity, 'ingress awaits tenant authority');
        const before = await syncStreamHeads(conn);
        const [beforeOperation] = await conn.query(
          'SELECT operation_id FROM to_device_operations ORDER BY rowid DESC LIMIT 1',
        );
        // Completion witnesses do not replace the tenant's input/manifest
        // validation. Replays still pass the original admission owner first.
        let retainedReceipt: ToDeviceIngressReceipt | undefined;
        if (originalRouting && archived) {
          retainedReceipt = await completeArchivedIngressRouting(
            conn,
            origin,
            input.id,
            input.sender,
            input.type,
            context.server,
            input.messages,
            originalRouting,
            archived,
          );
        } else if (receipt) {
          await completeIngressToDevice(
            conn,
            origin,
            input.id,
            input.sender,
            input.type,
            context.server,
            input.messages,
            receipt,
          );
        } else {
          const [legacy] = await conn.query(
            "SELECT 1 FROM to_device_admissions WHERE kind='federation' AND origin=? AND message_id=? AND policy='legacy'",
            [origin, input.id],
          );
          if (!legacy) {
            await receiveMessages(
              conn,
              origin,
              input.id,
              input.sender,
              input.type,
              context.server,
              input.messages,
              config().e2ee,
              undefined,
              archived,
            );
          }
        }
        const applied = await captureLinkApplication(
          conn,
          captureIdentity(
            identity!.node,
            identity!.incarnation,
            'to-device-ingress:' + canonicalJson([origin, input.id]),
            0,
            toDeviceMessageHash(
              input.sender,
              input.type,
              context.server,
              input.messages,
            ),
          ),
          async () => {
            const result = retainedReceipt ?? receipt ??
              await captureIngressToDevice(
                conn,
                origin,
                input.id,
                input.sender,
                input.type,
                context.server,
                input.messages,
              );
            const inboxChanged =
              (await syncStreamHeads(conn)).inbox !== before.inbox;
            const [afterOperation] = await conn.query(
              'SELECT operation_id FROM to_device_operations ORDER BY rowid DESC LIMIT 1',
            );
            const changed = inboxChanged ||
              beforeOperation?.operation_id !== afterOperation?.operation_id;
            return { result: { receipt: result, changed } };
          },
        );
        const [afterOperation] = await conn.query(
          'SELECT operation_id FROM to_device_operations ORDER BY rowid DESC LIMIT 1',
        );
        const changed = (await syncStreamHeads(conn)).inbox !== before.inbox ||
          beforeOperation?.operation_id !== afterOperation?.operation_id;
        return { ...applied, changed };
      },
    );
    await tenantChangesCommitted(
      this.store,
      context.server,
      application.projectionRevision,
      application.changed,
      receipt ? 'replica' : 'local',
    );
    return application.result.receipt;
  }

  async export(localpart: string, pairing?: string, retainedReader = false) {
    const grant = await this.binding(pairing),
      context = grant.body.transcript.body.context;
    const server = await this.store.server();
    const unchanged = signingFence(server);
    const control = await server.tx(async (conn) => {
      await this.selected(conn, grant, localpart);
      const [row] = await conn.query(
        'SELECT c.signed_json FROM facade_owner_activation a JOIN facade_owner_controls c ON c.pairing=a.pairing AND c.revision=a.revision WHERE a.pairing=?',
        [context.id],
      );
      if (!row) {
        throw new LinkError(
          'LINK_UNAVAILABLE',
          'to-device export awaits ownership control',
          503,
        );
      }
      return JSON.parse(String(row.signed_json)).body as OwnerControl;
    });
    const source = control.nodes.find((n) =>
      n.node === (this.node?.node ?? 'home')
    );
    if (!source) mismatch('to-device source unavailable');
    const binding: DomainBinding = {
      server: context.server,
      pairing: context.id,
      grantRevision: grant.body.revision,
      ownerRevision: control.revision,
      localpart,
      source: source.node,
      incarnation: source.incarnation,
    };
    const peer = this.node ? 'home' : context.node;
    // This is a source-operation cut, not an inbox or journal position. A
    // different grant/control/account/source gets an independent replay scope.
    const scope = 'to-device-export:' + canonicalJson(binding);
    const ordinaryScope = scope + ':ordinary',
      retainedScope = scope + ':retained';
    const exported = new Map(
      (await server.query(
        'SELECT scope,source_cut FROM facade_exports WHERE peer=? AND incarnation=? AND scope IN (?,?,?)',
        [peer, context.id, scope, ordinaryScope, retainedScope],
      )).map((row) => [String(row.scope), Number(row.source_cut)]),
    );
    // The old shared cut is a placed prefix for both kinds of work. From
    // there each cut can advance only across its own eligible operations.
    const previous = exported.get(scope) ?? 0;
    const cuts = {
      ordinary: exported.get(ordinaryScope) ?? previous,
      retained: retainedReader ? exported.get(retainedScope) ?? previous : null,
    };
    const selected = this.selected.bind(this);
    async function admitExport(conn: Conn) {
      await selected(conn, grant, localpart);
      await requireDomainControl(conn, binding, 'exact');
      conn.admit(unchanged);
    }
    async function advanceExportCut(conn: Conn, lane: string, through: number) {
      await conn.execute(
        'INSERT INTO facade_exports(peer,incarnation,scope,source_cut) VALUES(?,?,?,?) ON CONFLICT(peer,incarnation,scope) DO UPDATE SET source_cut=MAX(source_cut,excluded.source_cut)',
        [peer, context.id, lane, through],
      );
    }
    const application = await (await this.store.tenant(binding.server)).tx(
      async (conn) => {
        conn.admit(unchanged);
        await this.tenantSelected(conn, binding);
        const before = await syncStreamHeads(conn);
        const applied = await captureLinkApplication(
          conn,
          captureIdentity(
            binding.source,
            binding.incarnation,
            'to-device-export-capture:' + scope + ':' + cuts.retained,
            cuts.ordinary,
            { binding, cuts },
          ),
          async () => {
            const captured = await captureToDeviceExport(
              conn,
              localpart,
              cuts,
            );
            const inboxChanged =
              (await syncStreamHeads(conn)).inbox !== before.inbox;
            return {
              result: { ...captured, inboxChanged },
              retain: captured.operations.length > 0 ||
                (inboxChanged && captured.through > cuts.ordinary),
            };
          },
        );
        const inboxChanged =
          (await syncStreamHeads(conn)).inbox !== before.inbox;
        return { ...applied, inboxChanged };
      },
    );
    // Capture can discharge an already-admitted selector as its scope arrives.
    await tenantChangesCommitted(
      this.store,
      binding.server,
      application.projectionRevision,
      application.inboxChanged,
      'replica',
    );
    const records = [];
    for (const { operation, retained } of application.result.operations) {
      const lane = retained ? retainedScope : ordinaryScope;
      const view = viewOf({ ...binding, kind: 'to-device', operation });
      const signed = {
        body: view,
        signature: await (this.node?.signer() ?? this.tenant.signer()).sign(
          canonicalJson(view),
        ),
      };
      const record = await server.tx(async (conn) => {
        await admitExport(conn);
        const [current] = await conn.query(
          'SELECT source_cut FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
          [peer, context.id, lane],
        );
        if (current && Number(current.source_cut) >= operation.sequence) {
          return null;
        }
        const record = await appendRecord(conn, peer, {
          source: view.source,
          incarnation: this.node ? view.incarnation : context.id,
          stream: streamName(localpart, view.server),
          type: 'to-device',
          version: retainedDeviceRoute(operation)
            ? RETAINED_TO_DEVICE_CAPABILITY.version
            : 1,
          operationId: operationId(view),
          payload: signed,
        });
        // Append and source-cut advancement cannot be separated by a crash.
        await advanceExportCut(conn, lane, operation.sequence);
        return record;
      });
      if (record) records.push(record);
    }
    const { through } = application.result;
    const last = application.result.operations.at(-1);
    // A completed scan can advance a cut over the other lane's rows. Never
    // advance the retained cut on a legacy scan, even when no record was due.
    const advanceOrdinary = through > cuts.ordinary &&
      (last?.operation.sequence !== through || last.retained);
    const advanceRetained = cuts.retained !== null && through > cuts.retained &&
      (last?.operation.sequence !== through || !last.retained);
    if (!last || advanceOrdinary || advanceRetained) {
      await server.tx(async (conn) => {
        // Even a no-op is a statement about the captured selection.
        await admitExport(conn);
        if (advanceOrdinary) {
          await advanceExportCut(conn, ordinaryScope, through);
        }
        if (advanceRetained) {
          await advanceExportCut(conn, retainedScope, through);
        }
      });
    }
    return records;
  }

  async apply(
    journal: Journal,
    stream: Stream,
    pairing?: string,
    readOriginal?: ReadRetainedToDevice,
  ): Promise<boolean> {
    if (!this.node && !pairing) {
      mismatch('home to-device exchange requires pairing');
    }
    const peer = this.node ? 'home' : stream.source;
    const stage = await journal.nextTenantStage(peer, stream);
    if (!stage) return false;
    const { record } = stage;
    if (
      record.type !== 'to-device' ||
      ![1, RETAINED_TO_DEVICE_CAPABILITY.version].includes(record.version)
    ) {
      throw new LinkError(
        'LINK_CAPABILITY_MISMATCH',
        'not to-device operation',
      );
    }
    if (
      record.version === RETAINED_TO_DEVICE_CAPABILITY.version &&
      object(record.payload).kind === 'retained-to-device'
    ) {
      if (this.node || !pairing || !readOriginal) {
        throw new LinkError(
          'LINK_CAPABILITY_MISMATCH',
          'no retained to-device reader',
        );
      }
      return await this.applyRetained(journal, stage, pairing, readOriginal);
    }
    const signed = object(record.payload), view = viewOf(signed.body);
    if (
      retainedDeviceRoute(view.operation) !==
        (record.version === RETAINED_TO_DEVICE_CAPABILITY.version)
    ) {
      throw new LinkError(
        'LINK_CAPABILITY_MISMATCH',
        'retained device route differs from reader',
      );
    }
    if (
      view.server !== this.tenant.serverName ||
      (!this.node && view.pairing !== pairing)
    ) mismatch('to-device completion differs from local scope');
    const tenant = await this.store.tenant(this.tenant.serverName);
    const prior = await readLinkApplication(tenant, peer, record);
    const store = this.store, serverName = this.tenant.serverName;
    const exactStage = stage;
    function complete(receipt: TenantLinkReceipt) {
      return journal.finishTenantStage(
        exactStage,
        tenant,
        receipt,
        async function projectInbox(application) {
          const { inboxChanged, ...result } = object(application.result);
          await tenantChangesCommitted(
            store,
            serverName,
            application.projectionRevision,
            inboxChanged === true,
            'replica',
          );
          return result;
        },
      );
    }
    if (prior) return await complete(prior);
    const server = await this.store.server(), unchanged = signingFence(server);
    const grant = await this.binding(pairing),
      context = grant.body.transcript.body.context;
    if (
      view.server !== context.server || view.pairing !== context.id ||
      view.grantRevision !== grant.body.revision ||
      view.source !== peer || peer !== (this.node ? 'home' : context.node) ||
      record.source !== peer ||
      record.incarnation !==
        (this.node ? context.id : grant.body.transcript.body.incarnation) ||
      record.stream !== streamName(view.localpart, view.server) ||
      record.operationId !== operationId(view)
    ) {
      mismatch('to-device record differs from enrolled source or scope');
    }
    let valid = false;
    try {
      valid = await crypto.subtle.verify(
        'Ed25519',
        await importPublicKeyFromRaw(matrixBase64(
          this.node
            ? context.home.publicKey
            : grant.body.transcript.body.key.publicKey,
          32,
        )),
        matrixBase64(text(signed.signature), 64),
        new TextEncoder().encode(canonicalJson(view)),
      );
    } catch { /* Malformed signatures never grant inbox authority. */ }
    if (!valid) mismatch('invalid to-device operation signature');
    await server.tx(async (conn) => {
      await this.selected(conn, grant, view.localpart);
      await requireDomainControl(conn, view);
    });
    const receipt = await commitLinkApplication(
      tenant,
      peer,
      record,
      async (conn) => {
        const before = await syncStreamHeads(conn);
        await importToDeviceOperation(
          conn,
          view.operation,
          view,
          view.server,
          retainedDeviceRoute(view.operation)
            ? { kind: 'signed-cut' }
            : undefined,
        );
        if (view.operation.kind === 'expansion' && this.inboxSelected) {
          for (const target of view.operation.value.targets) {
            const [row] = await conn.query(
              `SELECT a.localpart,a.generation FROM authority_devices a JOIN devices d
                ON d.localpart=a.localpart AND d.device_id=a.device_id AND d.generation=a.generation
                WHERE a.incarnation=? AND a.device_id=?`,
              [target.deviceIncarnation, target.deviceId],
            );
            if (!row || !this.inboxSelected(String(row.localpart))) continue;
            await materializeRoamingTargets(
              conn,
              {
                localpart: String(row.localpart),
                deviceId: target.deviceId,
                generation: Number(row.generation),
              },
              target.deviceIncarnation,
              view.server,
              1,
              [target.targetId],
            );
          }
        }
        const result = { operationId: view.operation.operationId };
        const inboxChanged =
          (await syncStreamHeads(conn)).inbox !== before.inbox;
        return { result: { ...result, inboxChanged } };
      },
      {
        admit: async (conn) => {
          // The connection retains authority through native COMMIT.
          conn.admit(unchanged);
          await this.tenantSelected(conn, view);
        },
      },
    );
    return await complete(receipt);
  }

  private async applyRetained(
    journal: Journal,
    stage: NonNullable<Awaited<ReturnType<Journal['nextTenantStage']>>>,
    pairing: string,
    readOriginal: ReadRetainedToDevice,
  ) {
    const { record } = stage;
    const store = this.store, serverName = this.tenant.serverName;
    const tenant = await store.tenant(serverName);
    function finishToDevice(receipt: TenantLinkReceipt) {
      return journal.finishTenantStage(
        stage,
        tenant,
        receipt,
        async function projectToDevice(application) {
          const { result, inboxChanged } = object(application.result);
          await tenantChangesCommitted(
            store,
            serverName,
            application.projectionRevision,
            inboxChanged === true,
            'replica',
          );
          return result;
        },
      );
    }
    const prior = await readLinkApplication(tenant, record.source, record);
    if (prior) return await finishToDevice(prior);
    const server = await store.server(), unchanged = signingFence(server);
    const grant = await this.binding(pairing);
    const { context, incarnation } = grant.body.transcript.body;
    const payload = object(record.payload), restore = object(payload.restore);
    if (!Array.isArray(payload.locator) || payload.locator.length !== 2) {
      mismatch('invalid retained to-device locator');
    }
    const locator = payload.locator.map(text);
    const id = toDeviceEntryId(locator[0], locator[1]);
    const localpart = localpartOf(record.stream.slice('to-device:'.length));
    if (
      record.source !== context.node || record.incarnation !== incarnation ||
      record.stream !== streamName(localpart, serverName) ||
      restore.id !== id ||
      record.operationId !== RESTORE_OPERATION_PREFIX + id
    ) {
      mismatch('retained to-device differs from enrolled source or scope');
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
    await server.tx(async function checkToDeviceScope(conn) {
      await selected(conn, grant, localpart);
      await requireDomainControl(conn, view);
    });
    const claim = object(payload.claim);
    const original = await readOriginal({
      archive: text(claim.archive),
      retired: text(claim.retired),
      oldBinding: text(claim.oldBinding),
    }, locator);
    function withoutInbox(result: ReplayResult) {
      return { result: { result, inboxChanged: false } };
    }
    const admission = {
      async admit(conn: Conn) {
        conn.admit(unchanged);
        await requireDomainControl(conn, view);
      },
    };
    const receipt = await commitLinkApplication(
      tenant,
      record.source,
      record,
      async function applyOriginalToDevice(conn) {
        if (
          !original || original.localpart !== localpart ||
          original.bytes !== payload.bytes ||
          createHash('sha256').update(original.bytes).digest('hex') !==
            restore.digest
        ) {
          return withoutInbox({
            disposition: 'refused',
            receipt: { reason: 'archive to-device bytes not proved' },
          });
        }
        const op = original.operation;
        if (!op) {
          return withoutInbox({
            disposition: 'terminal',
            receipt: { link: 'unprovable' },
          });
        }
        const [user] = await conn.query(
          'SELECT deactivated FROM users WHERE localpart=?',
          [localpart],
        );
        if (!user || Number(user.deactivated) !== 0) {
          return withoutInbox({
            disposition: 'terminal',
            receipt: { reason: 'account inactive' },
          });
        }
        const before = await syncStreamHeads(conn);
        const result = await importToDeviceOperation(conn, op, op, serverName, {
          kind: 'archive',
          route: original.evidence,
          dispositionRoute: original.dispositionRoute,
        });
        return {
          result: {
            result,
            inboxChanged: (await syncStreamHeads(conn)).inbox !== before.inbox,
          },
        };
      },
      admission,
    ).catch(function refuseToDeviceCollision(error) {
      if (!(error instanceof MatrixError) || error.errcode !== 'M_BAD_JSON') {
        throw error;
      }
      // The native attempt rolled back, including any admission or route row.
      return commitLinkApplication(
        tenant,
        record.source,
        record,
        function recordToDeviceRefusal() {
          return Promise.resolve(
            withoutInbox({
              disposition: 'refused',
              receipt: { reason: error.message },
            }),
          );
        },
        admission,
      );
    });
    return await finishToDevice(receipt);
  }
}
