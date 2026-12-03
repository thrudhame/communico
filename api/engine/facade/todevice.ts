// Signed semantic to-device exchange. The receiving tenant owns expansion,
// inbox positions and ACKs; the journal carries only immutable owner facts.
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { config } from '#engine/config.ts';
import { decodeToDevice } from '#engine/federation/todevice.ts';
import { domainOf, localpartOf } from '#engine/ids.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';
import type { Conn } from '#engine/store/db.ts';
import type { Store } from '#engine/store/index.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import {
  captureIngressToDevice,
  captureToDeviceOperations,
  completeIngressToDevice,
  importToDeviceOperation,
  reconcileToDeviceRestore,
  type ToDeviceIngressReceipt,
  toDeviceMessageHash,
  type ToDeviceOperation,
  toDeviceRestoreEvidence,
} from '#engine/tenant/todevice-routing.ts';
import {
  applyLinkApplication,
  linkApplication,
  type LinkApplicationIdentity,
  linkApplicationProjection,
} from '#engine/tenant/link-applications.ts';
import { tenantChangesCommitted } from '#engine/tenant/hooks.ts';
import { tenantAuthority } from '#engine/tenant/session-authority.ts';
import { checkLocalpart } from '#engine/tenant/users.ts';
import { syncStreamHeads } from '#engine/tenant/streams.ts';
import {
  type DomainBinding,
  requireAccountExport,
  requireAccountSelection,
  requireDomainControl,
  requireSelectionReady,
} from './domain-control.ts';
import type { NodeIdentity } from './identity.ts';
import { appendPairedRecord, appendRecord, type Journal } from './journal.ts';
import {
  facadeJournalSourceMatches,
  homeGeneration,
  homeJournalSourceMatches,
  localAuthorIncarnations,
} from './restore-author.ts';
import type { OwnerControl } from './ownership.ts';
import type { Grant, Pairings } from './pairing.ts';
import {
  integer,
  LinkError,
  object,
  recordOf,
  type Stream,
  text,
} from './protocol.ts';
import { signingFence } from './signing-authority.ts';
import { receiveMessages } from '#engine/tenant/todevice.ts';

type ToDeviceView = DomainBinding & {
  kind: 'to-device';
  operation: ToDeviceOperation;
};
type ToDeviceRestoreView = DomainBinding & {
  kind: 'to-device-restore';
  generation: string;
  evidence: ToDeviceOperation | null;
};

function mismatch(message: string): never {
  throw new LinkError('LINK_IDENTITY_MISMATCH', message, 403);
}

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

// The enrolled stream may span pairings. Restore aliases, on the other hand,
// are selected by their pairing and must not contain a different binding.
export function retainedInPairing(
  raw: unknown,
  transport: string,
  enrolled: string,
  pairing: string,
): boolean {
  const binding = text(object(raw).pairing);
  return transport !== enrolled || binding === pairing;
}

function operationId(view: ToDeviceView) {
  return 'to-device:' + createHash('sha256').update(canonicalJson([
    view.pairing,
    view.grantRevision,
    view.ownerRevision,
    view.operation.operationId,
  ])).digest('hex');
}

function restoreViewOf(raw: unknown): ToDeviceRestoreView {
  const row = object(raw);
  const view: ToDeviceRestoreView = {
    kind: 'to-device-restore',
    localpart: text(row.localpart),
    server: text(row.server),
    pairing: text(row.pairing),
    grantRevision: integer(row.grantRevision, 1),
    ownerRevision: integer(row.ownerRevision, 1),
    source: text(row.source),
    incarnation: text(row.incarnation),
    generation: text(row.generation),
    evidence: row.evidence === null
      ? null
      : object(row.evidence) as ToDeviceOperation,
  };
  if (
    view.source !== 'home' ||
    checkLocalpart(view.localpart) !== view.localpart ||
    canonicalJson(view) !== canonicalJson(raw)
  ) mismatch('invalid to-device restore scope');
  return view;
}

const legacyRestoreCompletion = 'to-device:restore:complete';
function restoreOperationId(view: ToDeviceRestoreView) {
  return view.evidence
    ? 'to-device:restore:' + view.evidence.operationId
    : legacyRestoreCompletion + ':' + streamName(view.localpart, view.server);
}

async function validSignature(
  view: DomainBinding,
  signature: unknown,
  key: string,
) {
  try {
    return await crypto.subtle.verify(
      'Ed25519',
      await importPublicKeyFromRaw(matrixBase64(key, 32)),
      matrixBase64(text(signature), 64),
      new TextEncoder().encode(canonicalJson(view)),
    );
  } catch {
    return false;
  }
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
  private readonly restoreIndexes = new Map<string, {
    cut: string;
    routesByRecipient: Map<string, Set<string>>;
    evidenceByRoute: Map<string, ToDeviceOperation[]>;
  }>();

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
        if (receipt) {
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
            );
          }
        }
        const applied = await applyLinkApplication(
          conn,
          'local',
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
            const result = receipt ??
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
          true,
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

  async export(localpart: string, pairing?: string) {
    const grant = await this.binding(pairing),
      context = grant.body.transcript.body.context;
    const server = await this.store.server();
    const unchanged = signingFence(server);
    const { control, generation } = await server.tx(async (conn) => {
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
      return {
        control: JSON.parse(String(row.signed_json)).body as OwnerControl,
        generation: this.node
          ? context.id
          : await homeGeneration(conn, context.id),
      };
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
    const scopeOf = (incarnation: string) =>
      'to-device-export:' + canonicalJson({ ...binding, incarnation });
    const cuts = await server.tx(async (conn) => {
      await requireDomainControl(conn, binding);
      const entries: [string, number][] = [];
      for (
        const author of await localAuthorIncarnations(
          conn,
          binding.source,
          binding.incarnation,
        )
      ) {
        const [exported] = await conn.query(
          'SELECT source_cut FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
          [peer, generation, scopeOf(author)],
        );
        entries.push([author, Number(exported?.source_cut ?? 0)]);
      }
      return entries;
    });
    const tenant = await this.store.tenant(binding.server);
    const records = generation === context.id ? [] : await this.exportRestore(
      grant,
      binding,
      generation,
    );
    const application = await tenant.tx(
      async (conn) => {
        conn.admit(unchanged);
        await this.tenantSelected(conn, binding);
        const before = await syncStreamHeads(conn);
        const applied = await applyLinkApplication(
          conn,
          'local',
          captureIdentity(
            binding.source,
            binding.incarnation,
            'to-device-capture:' + generation + ':' +
              scopeOf(binding.incarnation) +
              (cuts.length > 1
                ? ':' +
                  createHash('sha256').update(canonicalJson(cuts)).digest('hex')
                : ''),
            cuts.length === 1 ? cuts[0][1] : 0,
            cuts.length === 1
              ? { binding, after: cuts[0][1] }
              : { binding, cuts },
          ),
          async () => {
            const operations = await captureToDeviceOperations(
              conn,
              localpart,
              new Map(cuts),
            );
            const inboxChanged =
              (await syncStreamHeads(conn)).inbox !== before.inbox;
            return {
              result: { operations, inboxChanged },
              retain: operations.length > 0 || inboxChanged,
            };
          },
          true,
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
    for (const operation of application.result.operations) {
      const scope = scopeOf(operation.incarnation);
      const view = viewOf({
        ...binding,
        incarnation: operation.incarnation,
        kind: 'to-device',
        operation,
      });
      const signed = {
        body: view,
        signature: await (this.node?.signer() ?? this.tenant.signer()).sign(
          canonicalJson(view),
        ),
      };
      const record = await server.tx(async (conn) => {
        await this.selected(conn, grant, localpart);
        await requireDomainControl(conn, view);
        if (
          !this.node && await homeGeneration(conn, context.id) !== generation
        ) return null;
        const [current] = await conn.query(
          'SELECT source_cut FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
          [peer, generation, scope],
        );
        if (current && Number(current.source_cut) >= operation.sequence) {
          return null;
        }
        const record = await appendPairedRecord(conn, peer, context.id, {
          source: view.source,
          incarnation: this.node ? this.node.incarnation : generation,
          stream: streamName(localpart, view.server),
          type: 'to-device',
          version: operation.version,
          operationId: operationId(view),
          payload: signed,
        });
        // Append and source-cut advancement cannot be separated by a crash.
        await conn.execute(
          'INSERT INTO facade_exports(peer,incarnation,scope,source_cut) VALUES(?,?,?,?) ON CONFLICT(peer,incarnation,scope) DO UPDATE SET source_cut=excluded.source_cut',
          [peer, generation, scope, operation.sequence],
        );
        return record;
      });
      if (record) records.push(record);
    }
    return records;
  }

  private async retainedRestoreIndex(
    conn: Conn,
    grant: Grant,
    generation: string,
  ) {
    const { context, incarnation, key } = grant.body.transcript.body;
    const where =
      `peer=? AND direction='in' AND source=? AND stream LIKE 'to-device:@%'
       AND incarnation<>? AND (incarnation=? OR incarnation IN
         (SELECT incarnation FROM facade_restore_authors WHERE pairing=?))`;
    const args = [
      context.node,
      context.node,
      generation,
      incarnation,
      context.id,
    ];
    // Heads identify the immutable received prefix (not what the applier has
    // drained). Later sealed arrivals invalidate this index without assuming
    // a stream's localpart names the destination.
    const heads = await conn.query(
      `SELECT incarnation,stream,received,received_hash FROM facade_streams
       WHERE ${where} AND received>0 ORDER BY incarnation,stream`,
      args,
    );
    const cut = canonicalJson([
      context.id,
      grant.body.revision,
      generation,
      heads,
    ]);
    const cached = this.restoreIndexes.get(context.node);
    if (cached?.cut === cut) return cached;
    const routesByRecipient = new Map<string, Set<string>>();
    const evidenceByRoute = new Map<string, ToDeviceOperation[]>();
    for (
      const row of await conn.query(
        `SELECT record_json FROM facade_records WHERE ${where}`,
        args,
      )
    ) {
      const record = recordOf(JSON.parse(String(row.record_json)));
      if (record.type !== 'to-device' || ![1, 2].includes(record.version)) {
        continue;
      }
      const signed = object(record.payload);
      if (
        !retainedInPairing(
          signed.body,
          record.incarnation,
          incarnation,
          context.id,
        )
      ) {
        continue;
      }
      const view = viewOf(signed.body);
      if (
        view.server !== context.server || view.pairing !== context.id ||
        view.source !== context.node ||
        view.operation.version !== record.version ||
        record.stream !== streamName(view.localpart, view.server) ||
        record.operationId !== operationId(view) ||
        !await validSignature(view, signed.signature, key.publicKey)
      ) mismatch('invalid retained to-device evidence');
      const op = view.operation;
      const { routeId } = op.value;
      const entries = evidenceByRoute.get(routeId) ?? [];
      entries.push(op);
      evidenceByRoute.set(routeId, entries);
      if (op.kind === 'route' && op.value.owner === context.node) {
        const routes = routesByRecipient.get(op.value.recipient) ??
          new Set<string>();
        routes.add(routeId);
        routesByRecipient.set(op.value.recipient, routes);
      }
    }
    const indexed = { cut, routesByRecipient, evidenceByRoute };
    this.restoreIndexes.set(context.node, indexed);
    return indexed;
  }

  private async exportRestore(
    grant: Grant,
    binding: DomainBinding,
    generation: string,
  ) {
    const context = grant.body.transcript.body.context;
    const scope = 'to-device-restore:' + binding.localpart;
    const marker = [context.node, generation, scope];
    const server = await this.store.server();
    const published =
      'SELECT 1 FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?';
    if ((await server.query(published, marker)).length) return [];
    const recipient = '@' + binding.localpart + ':' + binding.server;
    const facts = await (await this.store.tenant(binding.server)).tx((conn) =>
      toDeviceRestoreEvidence(conn, recipient, context.node)
    );
    return await server.tx(async (conn) => {
      await this.selected(conn, grant, binding.localpart);
      await requireDomainControl(conn, binding);
      if (
        generation !== await homeGeneration(conn, context.id) ||
        (await conn.query(published, marker)).length
      ) return [];
      // Include received-but-unapplied facts, ordered by dependency rather than
      // application cursors. The old writer was fenced when home admitted the
      // restore proof. Any subsequently pulled sealed facts also survive in
      // the recipient's archive and are merged there.
      const retained = await this.retainedRestoreIndex(conn, grant, generation);
      const routes = new Set(retained.routesByRecipient.get(recipient));
      for (const op of facts) {
        if (
          op.kind === 'route' && op.value.recipient === recipient &&
          op.value.owner === context.node
        ) {
          routes.add(op.value.routeId);
        }
      }
      const received = [...routes].flatMap((id) =>
        retained.evidenceByRoute.get(id) ?? []
      );
      const unique = new Map<string, ToDeviceOperation>();
      for (const op of [...facts, ...received]) {
        if (!routes.has(op.value.routeId)) continue;
        const prior = unique.get(op.operationId);
        if (prior && canonicalJson(prior) !== canonicalJson(op)) {
          mismatch('changed retained to-device evidence');
        }
        unique.set(op.operationId, op);
      }
      const order = { route: 0, expansion: 1, ack: 2, cancel: 2 };
      const evidence = [...unique.values()].sort((a, b) =>
        order[a.kind] - order[b.kind]
      );
      const records = [];
      for (const op of [...evidence, null]) {
        const view: ToDeviceRestoreView = {
          ...binding,
          kind: 'to-device-restore',
          generation,
          evidence: op,
        };
        records.push(
          await appendRecord(conn, context.node, {
            source: 'home',
            incarnation: generation,
            stream: streamName(binding.localpart, binding.server),
            type: 'to-device',
            version: 3,
            operationId: restoreOperationId(view),
            payload: {
              body: view,
              signature: await this.tenant.signer().sign(canonicalJson(view)),
            },
          }),
        );
      }
      await conn.execute(
        'INSERT INTO facade_exports(peer,incarnation,scope,source_cut) VALUES(?,?,?,1)',
        marker,
      );
      return records;
    });
  }

  async apply(
    journal: Journal,
    stream: Stream,
    pairing?: string,
  ): Promise<boolean> {
    if (!this.node && !pairing) {
      mismatch('home to-device exchange requires pairing');
    }
    const peer = this.node ? 'home' : stream.source;
    const record = await journal.next(peer, stream);
    if (!record) return false;
    if (record.type !== 'to-device' || ![1, 2, 3].includes(record.version)) {
      throw new LinkError(
        'LINK_CAPABILITY_MISMATCH',
        'not to-device operation',
      );
    }
    const signed = object(record.payload);
    const view = record.version === 3
      ? restoreViewOf(signed.body)
      : viewOf(signed.body);
    if (
      view.server !== this.tenant.serverName ||
      (view.kind === 'to-device'
        ? view.operation.version !== record.version
        : !this.node) ||
      (!this.node && view.pairing !== pairing)
    ) mismatch('to-device completion differs from local scope');
    const tenant = await this.store.tenant(this.tenant.serverName);
    const { prior, projectionRevision } = await tenant.tx(async (conn) => {
      const prior = await linkApplication(conn, peer, record);
      return {
        prior,
        projectionRevision: prior
          ? await linkApplicationProjection(conn, prior)
          : 0,
      };
    });
    if (prior) {
      const { inboxChanged, ...result } = object(prior.result);
      await tenantChangesCommitted(
        this.store,
        this.tenant.serverName,
        projectionRevision,
        inboxChanged === true,
        'replica',
      );
      await journal.complete(peer, stream, record, result);
      return true;
    }
    const server = await this.store.server(), unchanged = signingFence(server);
    const grant = await this.binding(pairing),
      context = grant.body.transcript.body.context;
    if (
      view.server !== context.server || view.pairing !== context.id ||
      view.grantRevision !== grant.body.revision ||
      view.source !== peer || peer !== (this.node ? 'home' : context.node) ||
      record.source !== peer ||
      !(this.node
        ? await homeJournalSourceMatches(server, context.id, record)
        : await facadeJournalSourceMatches(
          await this.store.server(),
          grant,
          record,
        )) ||
      record.stream !== streamName(view.localpart, view.server) ||
      (view.kind === 'to-device' ? record.operationId !== operationId(view) : (
        view.generation !== record.incarnation ||
        view.generation === context.id ||
        (record.operationId !== restoreOperationId(view) &&
          (view.evidence !== null ||
            record.operationId !== legacyRestoreCompletion))
      ))
    ) {
      mismatch('to-device record differs from enrolled source or scope');
    }
    if (
      !await validSignature(
        view,
        signed.signature,
        this.node
          ? context.home.publicKey
          : grant.body.transcript.body.key.publicKey,
      )
    ) mismatch('invalid to-device operation signature');
    await server.tx(async (conn) => {
      await this.selected(conn, grant, view.localpart);
      await requireDomainControl(conn, view);
    });
    const application = await tenant.tx(
      async (conn) => {
        conn.admit(unchanged);
        await this.tenantSelected(conn, view);
        const applied = await applyLinkApplication(
          conn,
          peer,
          record,
          async () => {
            const before = await syncStreamHeads(conn);
            if (view.kind === 'to-device') {
              await importToDeviceOperation(
                conn,
                view.operation,
                view,
                view.server,
              );
            } else {
              if (await homeGeneration(conn, context.id) !== view.generation) {
                mismatch('changed to-device restore generation');
              }
              const recipient = '@' + view.localpart + ':' + view.server;
              if (view.evidence) {
                await importToDeviceOperation(
                  conn,
                  view.evidence,
                  view.evidence,
                  view.server,
                  recipient,
                );
              } else {
                await reconcileToDeviceRestore(
                  conn,
                  recipient,
                  context.id,
                  view.generation,
                  context.node,
                );
              }
            }
            const result = {
              operationId: view.kind === 'to-device'
                ? view.operation.operationId
                : record.operationId,
            };
            const inboxChanged =
              (await syncStreamHeads(conn)).inbox !== before.inbox;
            return { result: { ...result, inboxChanged } };
          },
        );
        // The connection retains authority through native COMMIT.
        return applied;
      },
    );
    const { inboxChanged, ...result } = application.result;
    await tenantChangesCommitted(
      this.store,
      this.tenant.serverName,
      application.projectionRevision,
      inboxChanged,
      'replica',
    );
    await journal.complete(peer, stream, record, result);
    return true;
  }
}
