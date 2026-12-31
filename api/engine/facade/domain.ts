// Signed semantic intents over the existing enrolled journal. Each value is
// interpreted and materialized by its original tenant/server owner, not SQL
// replication. Imported operations never acquire this node's authorship.
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { deferRestoreResult, isPairedBackupCut } from './deferred-results.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';
import type { Conn } from '#engine/store/db.ts';
import type { Store } from '#engine/store/index.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import { tenantChangesCommitted } from '#engine/tenant/hooks.ts';
import {
  readLinkApplication,
  type TenantLinkReceipt,
} from '#engine/tenant/link-applications.ts';
import { signingFence } from './signing-authority.ts';
import { checkLocalpart } from '#engine/tenant/users.ts';
import {
  captureReceiptOperations,
  receiptOperationMark,
  receiptOperations,
} from '#engine/server/receipt-operations.ts';
import { captureAccountDataOperations } from '#engine/tenant/accountdata.ts';
import { captureProfileOperations } from '#engine/tenant/profiles.ts';
import { capturePushRuleOperations } from '#engine/tenant/pushrules.ts';
import { captureFilterOperations } from '#engine/tenant/filters.ts';
import { captureOpenIdOperations } from '#engine/tenant/openid.ts';
import { captureBackupOperations } from '#engine/tenant/key-backup.ts';
import {
  BACKUP_DELTA_KIND,
  enablePairedBackupWriter,
} from '#engine/tenant/backup-delta.ts';
import type { DomainReaderVersion } from './protocol.ts';
import { captureOperations as captureDelayedOperations } from '#engine/tenant/delayed-events.ts';
import {
  capturePusherOperations,
  pusherChoiceOperations,
  requirePusherChoices,
} from '#engine/tenant/pushers.ts';
import {
  captureReportOperations,
  importReportOperationInTx,
  reportOperations,
} from '#engine/server/reports.ts';
import {
  importPresenceStatusInTx,
  importReceiptOperationInTx,
  projectReplicaPresenceStatus,
  publishPresenceChange,
} from '#engine/server/ephemeral.ts';
import {
  acceptPresenceStatus,
  capturePresenceStatus,
  presenceStatusOperations,
} from '#engine/server/presence-operations.ts';
import {
  captureNotificationOperations,
  notificationOperations,
} from '#engine/server/notification-operations.ts';
import { importNotificationOperation } from '#engine/server/notifications.ts';
import {
  captureForgetOperations,
  forgetOperations,
  importForgetOperationInTx,
  installForgetInventory,
} from '#engine/server/membership.ts';
import type { NodeIdentity } from './identity.ts';
import { appendRecord, type Journal, readOutgoingRecord } from './journal.ts';
import type { OwnerControl } from './ownership.ts';
import type { Grant, Pairings } from './pairing.ts';
import {
  integer,
  LinkError,
  type LinkRecord,
  object,
  RETAINED_DOMAIN_CAPABILITY,
  type Stream,
  text,
} from './protocol.ts';
import {
  causalRegisterOrder,
  matchDomainFact,
  readRegister,
  type RegisterOperation,
} from './registers.ts';
import {
  type ArchiveClaim,
  type ReplayResult,
  RESTORE_OPERATION_PREFIX,
} from './restore-log.ts';
import {
  type DomainBinding,
  type DomainHistory,
  DomainHistoryProof,
  requireAccountExport,
  requireAccountSelection,
  requireDomainControl,
} from './domain-control.ts';

export type DomainOperation = DomainBinding & {
  kind: 'domain-operation';
  operation: RegisterOperation;
};
type Fact = { operationId: string; payloadHash: string };
export type DomainBootstrap = DomainBinding & {
  kind: 'domain-bootstrap';
  tenant: Fact[];
  receipts: Fact[];
  // Absent on older F2 writers: those bootstraps remain valid for their
  // original types, but cannot enable reads of an unproved filter inventory.
  filters?: Fact[];
  openid?: Fact[];
  backups?: Fact[];
  backupDeltas?: true;
  reports?: Fact[];
  forget?: Fact[];
  pushers?: Fact[];
  pusherChoices?: Fact[];
  notifications?: Fact[];
  schedules?: Fact[];
  presenceStatus?: Fact[];
};

function facts(operations: Fact[]): Fact[] {
  return operations.map(({ operationId, payloadHash }) => ({
    operationId,
    payloadHash,
  }))
    .sort((a, b) =>
      a.operationId < b.operationId ? -1 : a.operationId > b.operationId ? 1 : 0
    );
}

function bootstrapOf(raw: unknown): DomainBootstrap {
  const row = object(raw);
  const localpart = text(row.localpart);
  if (
    row.kind !== 'domain-bootstrap' || checkLocalpart(localpart) !== localpart
  ) mismatch('invalid domain bootstrap');
  const refs = (raw: unknown) => {
    if (!Array.isArray(raw)) {
      throw new LinkError('LINK_BAD_RECORD', 'invalid domain manifest', 400);
    }
    const result = raw.map((raw) => {
      const row = object(raw), payloadHash = text(row.payloadHash);
      if (!/^[a-f0-9]{64}$/.test(payloadHash)) {
        mismatch('invalid domain manifest hash');
      }
      return { operationId: text(row.operationId), payloadHash };
    });
    if (new Set(result.map((row) => row.operationId)).size !== result.length) {
      mismatch('duplicate domain manifest fact');
    }
    return facts(result);
  };
  const view: DomainBootstrap = {
    kind: 'domain-bootstrap',
    server: text(row.server),
    pairing: text(row.pairing),
    grantRevision: integer(row.grantRevision, 1),
    ownerRevision: integer(row.ownerRevision, 1),
    localpart,
    source: text(row.source),
    incarnation: text(row.incarnation),
    tenant: refs(row.tenant),
    receipts: refs(row.receipts),
    ...(row.filters !== undefined ? { filters: refs(row.filters) } : {}),
    ...(row.openid !== undefined ? { openid: refs(row.openid) } : {}),
    ...(row.backups !== undefined ? { backups: refs(row.backups) } : {}),
    ...(row.backupDeltas === true ? { backupDeltas: true as const } : {}),
    ...(row.reports !== undefined ? { reports: refs(row.reports) } : {}),
    ...(row.forget !== undefined ? { forget: refs(row.forget) } : {}),
    ...(row.pushers !== undefined ? { pushers: refs(row.pushers) } : {}),
    ...(row.pusherChoices !== undefined
      ? { pusherChoices: refs(row.pusherChoices) }
      : {}),
    ...(row.notifications !== undefined
      ? { notifications: refs(row.notifications) }
      : {}),
    ...(row.schedules !== undefined ? { schedules: refs(row.schedules) } : {}),
    ...(row.presenceStatus !== undefined
      ? { presenceStatus: refs(row.presenceStatus) }
      : {}),
  };
  if (canonicalJson(view) !== canonicalJson(raw) || view.source !== 'home') {
    mismatch('unexpected domain bootstrap material');
  }
  return view;
}

/** Presence is proved in each owning file. Register rows must also have their
 * authentic predecessor closure; a receipt may remain durably undisclosed while
 * receiver room evidence is missing, as its receipt owner explicitly permits. */
async function requireFacts(
  conn: Conn,
  view: DomainBootstrap,
  file:
    | 'tenant'
    | 'receipts'
    | 'filters'
    | 'openid'
    | 'backups'
    | 'reports'
    | 'forget'
    | 'pushers'
    | 'pusherChoices'
    | 'notifications'
    | 'presenceStatus'
    | 'schedules',
) {
  const keys = new Set<string>();
  for (const fact of view[file] ?? []) {
    const [row] = await conn.query(
      'SELECT semantic_key,kind,payload_hash,payload_json FROM domain_operations WHERE operation_id=?',
      [fact.operationId],
    );
    if (!row) {
      throw new LinkError(
        'LINK_UNAVAILABLE',
        'domain bootstrap awaits retained facts',
        503,
      );
    }
    if (row.payload_hash !== fact.payloadHash) {
      throw new LinkError('LINK_DIVERGED', 'domain bootstrap fact changed');
    }
    if (file === 'receipts') {
      const mark = JSON.parse(String(row.payload_json));
      if (
        row.kind !== 'receipt' ||
        mark.userId !== '@' + view.localpart + ':' + view.server
      ) mismatch('bootstrap receipt account differs');
    } else {
      const key = JSON.parse(String(row.semantic_key));
      if (
        !Array.isArray(key) || key[1] !== view.localpart ||
        !(file === 'filters'
          ? ['filter']
          : file === 'openid'
          ? ['openid']
          : file === 'backups'
          ? ['backup']
          : file === 'reports'
          ? ['report', 'report-resolution']
          : file === 'forget'
          ? ['forget']
          : file === 'pushers'
          ? ['pusher']
          : file === 'pusherChoices'
          ? ['pusher-choice']
          : file === 'notifications'
          ? ['notification']
          : file === 'presenceStatus'
          ? ['presence-status']
          : file === 'schedules'
          ? ['delayed-event']
          : ['account-data', 'tags', 'profile', 'push-rules']).includes(
            String(row.kind),
          )
      ) mismatch('bootstrap tenant account differs');
      keys.add(String(row.semantic_key));
    }
  }
  const retained = new Set((view[file] ?? []).map((fact) => fact.operationId));
  for (const key of keys) {
    if (
      (await readRegister(conn, key)).pending.some((op) =>
        retained.has(op.operationId)
      )
    ) {
      throw new LinkError(
        'LINK_UNAVAILABLE',
        'domain bootstrap awaits causal history',
        503,
      );
    }
  }
}

function mismatch(message: string): never {
  throw new LinkError('LINK_IDENTITY_MISMATCH', message, 403);
}
export function domainStream(localpart: string, server: string) {
  return 'domain:@' + localpart + ':' + server;
}
function operationId(view: DomainOperation | DomainHistory | DomainBootstrap) {
  if (view.kind === 'domain-bootstrap') {
    return 'domain-bootstrap:' +
      createHash('sha256').update(canonicalJson(view)).digest('hex');
  }
  return (view.kind === 'domain-history' ? 'domain-history:' : 'domain:') +
    createHash('sha256').update(canonicalJson([
      view.pairing,
      view.grantRevision,
      view.ownerRevision,
      view.operation.operationId,
    ])).digest('hex');
}

// The status kind and its complete bootstrap inventory are not understood by
// v1 readers. Negotiate them before journal receipt, not after a semantic apply
// failure. Unchanged kinds retain their original reader requirement.
function recordVersion(
  view: DomainOperation | DomainHistory | DomainBootstrap,
) {
  if (
    view.kind === 'domain-bootstrap'
      ? view.backupDeltas !== undefined
      : view.operation.kind === BACKUP_DELTA_KIND
  ) return 3;
  return (view.kind === 'domain-bootstrap'
      ? view.presenceStatus !== undefined
      : view.operation.kind === 'presence-status')
    ? 2
    : 1;
}

export { viewOf as peerDomainView };
function viewOf(raw: unknown): DomainOperation | DomainHistory {
  const row = object(raw), operation = object(row.operation);
  const localpart = text(row.localpart);
  if (
    !['domain-operation', 'domain-history'].includes(String(row.kind)) ||
    checkLocalpart(localpart) !== localpart
  ) {
    mismatch('invalid domain account');
  }
  const view: DomainOperation | DomainHistory = {
    kind: row.kind as 'domain-operation' | 'domain-history',
    server: text(row.server),
    pairing: text(row.pairing),
    grantRevision: integer(row.grantRevision, 1),
    ownerRevision: integer(row.ownerRevision, 1),
    localpart,
    source: text(row.source),
    incarnation: text(row.incarnation),
    operation: operation as RegisterOperation,
  };
  if (
    canonicalJson(view) !== canonicalJson(raw) ||
    (view.kind === 'domain-history'
      ? view.source !== 'home'
      : operation.source !== view.source ||
        operation.incarnation !== view.incarnation)
  ) {
    mismatch('domain operation differs from signed source');
  }
  if (domainAccount(view.operation, view.server) !== localpart) {
    mismatch('domain account not selected');
  }
  return view;
}

/** Account selection is native scope, not a transport label. Leaf owners still
 * validate the complete value contract. */
export function domainAccount(operation: RegisterOperation, server: string) {
  if (operation.kind === 'receipt') {
    const { userId } = receiptOperationMark(
      operation as RegisterOperation & { kind: 'receipt' },
    );
    const localpart = userId.slice(1, userId.indexOf(':'));
    if (userId !== '@' + localpart + ':' + server) {
      mismatch('receipt account not selected');
    }
    return localpart;
  } else {
    let key: unknown;
    try {
      key = JSON.parse(text(operation.semanticKey));
    } catch {
      mismatch('invalid domain key');
    }
    const expected = operation.kind === 'tags'
      ? 'account-data'
      : operation.kind;
    if (
      ![
        'account-data',
        'profile',
        'push-rules',
        'filter',
        'openid',
        'backup',
        BACKUP_DELTA_KIND,
        'report',
        'report-resolution',
        'forget',
        'pusher',
        'pusher-choice',
        'notification',
        'presence-status',
        'delayed-event',
      ]
        .includes(
          String(expected),
        ) ||
      !Array.isArray(key) || key[0] !== expected ||
      typeof key[1] !== 'string' ||
      checkLocalpart(key[1]) !== key[1]
    ) {
      mismatch('domain account not selected');
    }
    return key[1];
  }
}

export function serverDomainKind(kind: string): boolean {
  return kind === 'presence-status' || kind === 'notification' ||
    kind === 'forget' || kind === 'receipt' || kind === 'report' ||
    kind === 'report-resolution';
}

type ReadRetainedDomain = (
  claim: ArchiveClaim,
  operation: RegisterOperation,
) => Promise<RegisterOperation | null>;

function retainedDomainOf(record: LinkRecord, server: string) {
  const payload = object(record.payload), restore = object(payload.restore);
  const input = object(payload.operation) as RegisterOperation;
  const id = text(restore.id), digest = text(restore.digest);
  const claim = object(payload.claim);
  const localpart = domainAccount(input, server);
  if (
    payload.kind !== 'retained-domain' || id !== input.operationId ||
    record.operationId !== RESTORE_OPERATION_PREFIX + id ||
    record.stream !== domainStream(localpart, server) ||
    !/^[a-f0-9]{64}$/.test(digest)
  ) mismatch('retained domain identity differs');
  return {
    input,
    id,
    digest,
    localpart,
    localLog: restore.local === undefined ? undefined : text(restore.local),
    claim: {
      archive: text(claim.archive),
      retired: text(claim.retired),
      oldBinding: text(claim.oldBinding),
    },
  };
}

function retainedDomainDisposition(
  history: DomainHistoryProof | undefined,
  match: Awaited<ReturnType<typeof matchDomainFact>>,
  operation: RegisterOperation,
  local = false,
): ReplayResult | undefined {
  if (!history || match === 'collision') {
    return {
      disposition: 'refused',
      receipt: {
        reason: history
          ? 'native domain fact differs'
          : local
          ? 'domain sealed local fact differs'
          : 'domain archive fact differs',
      },
    };
  }
  if (match === 'exact') {
    return {
      disposition: 'known',
      receipt: {
        operationId: operation.operationId,
        payloadHash: operation.payloadHash,
      },
    };
  }
  if (operation.kind === 'openid') {
    return {
      disposition: 'refused',
      receipt: { reason: 'revision not provable' },
    };
  }
}

/** Home passes a pairing ID, facade passes its enrolled node identity. This
 * adapter exports only original local source intent, never a replica echo. */
export class DomainOperations {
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
        mismatch('wrong domain pairing');
      }
    } else {
      if (!pairing) mismatch('home domain exchange requires pairing');
      const connection = await this.pairings.connection(pairing);
      if (connection.state !== 'paired' || !connection.grant) {
        mismatch('domain exchange requires paired home');
      }
      grant = connection.grant;
    }
    const context = grant.body.transcript.body.context;
    if (
      context.server !== this.tenant.serverName || (this.node &&
        (context.node !== this.node.node ||
          grant.body.transcript.body.incarnation !== this.node.incarnation))
    ) {
      mismatch('domain exchange differs from enrolled node');
    }
    return grant;
  }

  private async selected(conn: Conn, grant: Grant, localpart: string) {
    const context = grant.body.transcript.body.context;
    const [row] = await conn.query(
      'SELECT state,grant_json FROM facade_pairings WHERE id=? AND side=?',
      [context.id, this.node ? 'facade' : 'home'],
    );
    if (row?.state !== 'paired' || row.grant_json !== canonicalJson(grant)) {
      mismatch('domain exchange grant changed');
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

  private async tenantSelected(localpart: string, grant: Grant) {
    if (!this.node) return;
    await (await this.store.tenant(this.tenant.serverName)).tx((conn) =>
      requireAccountSelection(conn, {
        localpart,
        pairing: grant.body.transcript.body.context.id,
        grantRevision: grant.body.revision,
      })
    );
  }

  private async publish(
    view: DomainOperation | DomainHistory | DomainBootstrap,
    grant: Grant,
    reader: DomainReaderVersion,
    backupCursor?: { scope: string; position: number },
  ) {
    const version = recordVersion(view);
    if (version > reader) mismatch('domain publication exceeds peer reader');
    const context = grant.body.transcript.body.context;
    const stream = {
      source: view.source,
      incarnation: this.node ? view.incarnation : context.id,
      stream: domainStream(view.localpart, context.server),
    };
    const id = operationId(view);
    const body = canonicalJson(view);
    return await (await this.store.server()).tx(async (conn) => {
      await this.selected(conn, grant, view.localpart);
      await requireDomainControl(conn, view);
      const peer = this.node ? 'home' : context.node;
      // A repeated inventory or operation reuses the signed record instead
      // of signing the same bytes again on each scheduled account scan.
      const held = await readOutgoingRecord(conn, peer, stream, id);
      if (
        held &&
        (held.stream !== stream.stream || held.type !== 'domain-operation' ||
          held.version !== version ||
          canonicalJson(object(held.payload).body) !== body)
      ) {
        throw new LinkError(
          'LINK_DIVERGED',
          'domain operation identity reused with changed content',
        );
      }
      const record = held ?? await appendRecord(conn, peer, {
        ...stream,
        type: 'domain-operation',
        version,
        operationId: id,
        payload: {
          body: view,
          signature: await (this.node?.signer() ?? this.tenant.signer()).sign(
            body,
          ),
        },
      });
      if (backupCursor) {
        await this.storeBackupCursor(
          conn,
          peer,
          context.id,
          backupCursor.scope,
          backupCursor.position,
        );
      }
      return record;
    });
  }

  private async storeBackupCursor(
    conn: Conn,
    peer: string,
    pairing: string,
    scope: string,
    position: number,
  ) {
    await conn.execute(
      'INSERT INTO facade_exports(peer,incarnation,scope,source_cut) VALUES(?,?,?,?) ON CONFLICT(peer,incarnation,scope) DO UPDATE SET source_cut=MAX(source_cut,excluded.source_cut)',
      [peer, pairing, scope, position],
    );
  }

  // Server journal append and cursor advancement share one commit. Recovery
  // never loses an accepted tenant fact between those two files.
  private async exportBackup(binding: DomainBinding, grant: Grant) {
    const db = await this.store.server();
    const peer = this.node ? 'home' : grant.body.transcript.body.context.node;
    const scope = 'backup-delta:' + binding.localpart;
    const [cursor] = await db.query(
      'SELECT source_cut FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
      [peer, binding.pairing, scope],
    );
    let after = Number(cursor?.source_cut ?? 0);
    const records: LinkRecord[] = [];
    for (;;) {
      const page = await this.tenant.tx((tx) =>
        tx.keyBackup.deltaPage(binding.localpart, after)
      );
      if (!page.length) return records;
      for (const { operation, publication } of page) {
        const own = operation.source === binding.source &&
          operation.incarnation === binding.incarnation;
        if (own || !this.node) {
          records.push(
            await this.publish(
              viewOf({
                ...binding,
                kind: own ? 'domain-operation' : 'domain-history',
                operation,
              }),
              grant,
              3,
              { scope, position: publication },
            ),
          );
        } else {
          await db.tx(async (conn) => {
            await this.selected(conn, grant, binding.localpart);
            await requireDomainControl(conn, binding);
            await this.storeBackupCursor(
              conn,
              peer,
              binding.pairing,
              scope,
              publication,
            );
          });
        }
        after = publication;
      }
    }
  }

  async export(
    localpart: string,
    pairing?: string,
    reader: DomainReaderVersion = this.node ? 3 : 1,
  ) {
    const grant = await this.binding(pairing),
      context = grant.body.transcript.body.context;
    await this.tenantSelected(localpart, grant);
    const db = await this.store.server();
    const control = await db.tx(async (conn) => {
      await this.selected(conn, grant, localpart);
      const [row] = await conn.query(
        'SELECT c.signed_json FROM facade_owner_activation a JOIN facade_owner_controls c ON c.pairing=a.pairing AND c.revision=a.revision WHERE a.pairing=?',
        [context.id],
      );
      if (!row) {
        throw new LinkError(
          'LINK_UNAVAILABLE',
          'domain export awaits ownership control',
          503,
        );
      }
      return JSON.parse(String(row.signed_json)).body as OwnerControl;
    });
    const source = control.nodes.find((node) =>
      node.node === (this.node?.node ?? 'home')
    );
    if (!source) mismatch('domain source unavailable');
    const binding: DomainBinding = {
      server: context.server,
      pairing: context.id,
      grantRevision: grant.body.revision,
      ownerRevision: control.revision,
      localpart,
      source: source.node,
      incarnation: source.incarnation,
    };
    const [backupCursor] = reader >= 3
      ? await db.query(
        'SELECT source_cut FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
        [
          this.node ? 'home' : context.node,
          context.id,
          'backup-delta:' + localpart,
        ],
      )
      : [];
    const operations = await this.tenant.tx(async (tx) => {
      await tx.domains.authorize(
        binding,
        this.node
          ? { pairing: context.id, revision: grant.body.revision }
          : undefined,
      );
      return [
        ...await tx.accountData.operations(localpart),
        ...await tx.profiles.operations(localpart),
        ...await tx.pushRules.operations(localpart),
        ...await tx.filters.operations(localpart),
        ...await tx.openid.operations(localpart),
        ...(backupCursor ? [] : await tx.keyBackup.operations(localpart, true)),
        ...await tx.pushers.operations(localpart),
        ...await tx.pushers.choices(localpart),
        ...await tx.delayedEvents.operations(localpart),
      ];
    });
    operations.push(
      ...await db.tx((conn) =>
        receiptOperations(conn, '@' + localpart + ':' + context.server)
      ),
      ...await db.tx((conn) =>
        reportOperations(conn, '@' + localpart + ':' + context.server)
      ),
      ...await db.tx((conn) =>
        forgetOperations(conn, '@' + localpart + ':' + context.server)
      ),
      ...await db.tx((conn) =>
        notificationOperations(conn, '@' + localpart + ':' + context.server)
      ),
    );
    if (reader >= 2) {
      operations.push(
        ...causalRegisterOrder(
          await db.tx((conn) =>
            presenceStatusOperations(
              conn,
              '@' + localpart + ':' + context.server,
            )
          ),
        ),
      );
    }
    const records = [];
    for (const operation of operations) {
      const own = operation.source === source.node &&
        operation.incarnation === source.incarnation;
      // Only home attests retained foreign facts. Status dependencies must
      // travel in causal order even after the receiver's first bootstrap.
      if (!own && (this.node || operation.kind !== 'presence-status')) continue;
      const view = viewOf({
        kind: own ? 'domain-operation' : 'domain-history',
        server: context.server,
        pairing: context.id,
        grantRevision: grant.body.revision,
        ownerRevision: control.revision,
        localpart,
        source: source.node,
        incarnation: source.incarnation,
        operation,
      });
      if (recordVersion(view) <= reader) {
        records.push(await this.publish(view, grant, reader));
      }
    }
    if (reader >= 3) {
      for (const record of await this.exportBackup(binding, grant)) {
        records.push(record);
      }
    }
    return records;
  }

  /** Pin explicit baseline facts in their original owner transactions, export
   * source operations, then publish a signed completeness declaration. Suffix
   * writes remain source intent and appear on this same independently drained
   * account stream; neither a copied F1 snapshot nor receipt news is a baseline. */
  async bootstrap(
    localpart: string,
    pairing: string,
    reader: DomainReaderVersion = 1,
  ) {
    if (this.node) mismatch('only home may declare domain bootstrap');
    const grant = await this.binding(pairing),
      context = grant.body.transcript.body.context;
    const server = await this.store.server();
    const control = await server.tx(async (conn) => {
      await this.selected(conn, grant, localpart);
      const [row] = await conn.query(
        'SELECT c.signed_json FROM facade_owner_activation a JOIN facade_owner_controls c ON c.pairing=a.pairing AND c.revision=a.revision WHERE a.pairing=?',
        [context.id],
      );
      if (!row) {
        throw new LinkError(
          'LINK_UNAVAILABLE',
          'domain bootstrap awaits control',
          503,
        );
      }
      return JSON.parse(String(row.signed_json)).body as OwnerControl;
    });
    const source = control.nodes.find((node) => node.node === 'home');
    if (!source) mismatch('home domain source unavailable');
    const binding: DomainBinding = {
      server: context.server,
      pairing: context.id,
      grantRevision: grant.body.revision,
      ownerRevision: control.revision,
      localpart,
      source: source.node,
      incarnation: source.incarnation,
    };
    const tenantFacts = await (await this.store.tenant(context.server)).tx(
      async (conn) => {
        await requireDomainControl(conn, binding);
        const [user] = await conn.query(
          'SELECT deactivated FROM users WHERE localpart=?',
          [localpart],
        );
        if (!user) mismatch('domain account unavailable');
        if (user.deactivated === 1) return [];
        return [
          ...await captureAccountDataOperations(conn, localpart),
          ...await captureProfileOperations(conn, localpart),
          ...await capturePushRuleOperations(conn, localpart, context.server),
          ...await captureFilterOperations(conn, localpart),
          ...await captureOpenIdOperations(conn, localpart),
          ...await captureBackupOperations(conn, localpart, reader >= 3, true),
          ...await capturePusherOperations(conn, localpart),
          ...await pusherChoiceOperations(conn, localpart),
          ...await captureDelayedOperations(conn, localpart),
        ];
      },
    );
    const receiptFacts = await server.tx(async (conn) => {
      await this.selected(conn, grant, localpart);
      await requireDomainControl(conn, binding);
      return await captureReceiptOperations(
        conn,
        '@' + localpart + ':' + context.server,
      );
    });
    const reportFacts = await server.tx(async (conn) => {
      await this.selected(conn, grant, localpart);
      await requireDomainControl(conn, binding);
      return await captureReportOperations(
        conn,
        '@' + localpart + ':' + context.server,
      );
    });
    // Legacy capture must precede export, otherwise the completeness declaration
    const forgetFacts = await server.tx(async (conn) => {
      await this.selected(conn, grant, localpart);
      await requireDomainControl(conn, binding);
      return await captureForgetOperations(
        conn,
        '@' + localpart + ':' + context.server,
      );
    });
    // Legacy capture must precede export, otherwise the completeness declaration
    // could overtake the source records it names.
    const notificationFacts = await server.tx(async (conn) => {
      await this.selected(conn, grant, localpart);
      await requireDomainControl(conn, binding);
      return await captureNotificationOperations(
        conn,
        '@' + localpart + ':' + context.server,
      );
    });
    const presenceFacts = reader >= 2
      ? await server.tx(async (conn) => {
        await this.selected(conn, grant, localpart);
        await requireDomainControl(conn, binding);
        return await capturePresenceStatus(
          conn,
          '@' + localpart + ':' + context.server,
        );
      })
      : [];
    const records = await this.export(localpart, pairing, reader);
    // Ordinary export never echoes replica intent. Bootstrap separately attests
    // exactly the authentic history home retained, including a receiver's own
    // prior dots and prior incarnations. No dot, payload or context is rebased.
    for (
      const operation of [
        ...tenantFacts,
        ...receiptFacts,
        ...reportFacts,
        ...forgetFacts,
        ...notificationFacts,
      ]
    ) {
      if (
        operation.source === source.node &&
        operation.incarnation === source.incarnation
      ) continue;
      records.push(
        await this.publish(
          viewOf({
            ...binding,
            kind: 'domain-history',
            operation,
          }),
          grant,
          reader,
        ),
      );
    }
    const body = bootstrapOf({
      ...binding,
      kind: 'domain-bootstrap',
      tenant: facts(
        tenantFacts.filter((op) =>
          ![
            'filter',
            'openid',
            'backup',
            'pusher',
            'pusher-choice',
            'delayed-event',
          ].includes(
            op.kind,
          )
        ),
      ),
      receipts: facts(receiptFacts),
      filters: facts(tenantFacts.filter((op) => op.kind === 'filter')),
      openid: facts(tenantFacts.filter((op) => op.kind === 'openid')),
      backups: facts(tenantFacts.filter((op) => op.kind === 'backup')),
      ...(reader >= 3 ? { backupDeltas: true } : {}),
      reports: facts(reportFacts),
      forget: facts(forgetFacts),
      pushers: facts(tenantFacts.filter((op) => op.kind === 'pusher')),
      pusherChoices: facts(
        tenantFacts.filter((op) => op.kind === 'pusher-choice'),
      ),
      notifications: facts(notificationFacts),
      ...(reader >= 2 ? { presenceStatus: facts(presenceFacts) } : {}),
      schedules: facts(tenantFacts.filter((op) => op.kind === 'delayed-event')),
    });
    records.push(await this.publish(body, grant, reader));
    return records;
  }

  async apply(
    journal: Journal,
    stream: Stream,
    pairing?: string,
    readOriginal?: ReadRetainedDomain,
  ): Promise<boolean> {
    if (!this.node && !pairing) {
      mismatch('home domain exchange requires pairing');
    }
    const peer = this.node ? 'home' : stream.source;
    const stage = await journal.nextTenantStage(peer, stream);
    if (!stage) return false;
    const { record } = stage;
    const retained = record.version === RETAINED_DOMAIN_CAPABILITY.version;
    if (
      record.type !== 'domain-operation' ||
      (record.version !== 1 && record.version !== 2 && record.version !== 3 &&
        (!retained || this.node || !readOriginal))
    ) {
      throw new LinkError('LINK_CAPABILITY_MISMATCH', 'not domain operation');
    }
    const store = this.store, serverName = this.tenant.serverName;
    const pairings = this.pairings;
    const replay = retained ? retainedDomainOf(record, serverName) : undefined;
    const replayGrant = replay ? await this.binding(pairing) : undefined;
    const signed = object(record.payload);
    const view: DomainOperation | DomainHistory | DomainBootstrap =
      replay && replayGrant
        ? {
          kind: 'domain-history',
          server: serverName,
          pairing: replayGrant.body.transcript.body.context.id,
          grantRevision: replayGrant.body.revision,
          ownerRevision: 0,
          localpart: replay.localpart,
          source: replayGrant.body.transcript.body.context.node,
          incarnation: replayGrant.body.transcript.body.incarnation,
          operation: replay.input,
        }
        : object(signed.body).kind === 'domain-bootstrap'
        ? bootstrapOf(signed.body)
        : viewOf(signed.body);
    if (record.version < recordVersion(view)) {
      throw new LinkError(
        'LINK_CAPABILITY_MISMATCH',
        'domain operation requires status reader',
      );
    }
    if (view.server !== serverName || (pairing && view.pairing !== pairing)) {
      mismatch('domain completion differs from local scope');
    }
    const tenant = await store.tenant(serverName);
    const exactStage = stage;
    async function finishDomainOperation(receipt: TenantLinkReceipt) {
      return await journal.finishTenantStage(
        exactStage,
        tenant,
        receipt,
        async function publishDomainOperation(application) {
          const { result, changed } = object(application.result);
          await tenantChangesCommitted(
            store,
            serverName,
            application.projectionRevision,
            changed === true,
          );
          return result;
        },
      );
    }
    if (view.kind !== 'domain-bootstrap') {
      const prior = await readLinkApplication(tenant, peer, record);
      if (prior) return await finishDomainOperation(prior);
    }
    const server = await store.server(), unchanged = signingFence(server);
    const grant = replayGrant ?? await this.binding(pairing),
      context = grant.body.transcript.body.context;
    const sender = this.node ? 'home' : context.node;
    if (
      view.server !== context.server || view.pairing !== context.id ||
      view.grantRevision !== grant.body.revision || view.source !== sender ||
      record.source !== sender ||
      record.incarnation !==
        (this.node ? context.id : grant.body.transcript.body.incarnation) ||
      record.stream !== domainStream(view.localpart, view.server) ||
      (!replay && record.operationId !== operationId(view))
    ) {
      mismatch('domain record differs from enrolled source or scope');
    }
    let valid = !!replay;
    try {
      if (!replay) {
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
      }
    } catch { /* A malformed signature grants no semantic authority. */ }
    if (!valid) mismatch('invalid domain operation signature');
    if (view.kind === 'domain-history' && !this.node && !replay) {
      mismatch('only home may attest domain history');
    }
    await this.tenantSelected(view.localpart, grant);
    const selectedDomain = this.selected.bind(this);
    async function check(conn: Conn) {
      conn.admit(unchanged);
      await selectedDomain(conn, grant, view.localpart);
      await requireDomainControl(conn, view);
    }
    await server.tx(check);
    let presence: Awaited<ReturnType<typeof projectReplicaPresenceStatus>> =
      null;
    async function projectSettledStatus(conn: Conn) {
      presence = await projectReplicaPresenceStatus(
        conn,
        '@' + view.localpart + ':' + view.server,
      );
    }
    if (view.kind === 'domain-bootstrap') {
      if (!this.node) mismatch('facade cannot declare domain bootstrap');
      await (await this.store.tenant(view.server)).tx(async (conn) => {
        await requireDomainControl(conn, view);
        await requireAccountSelection(conn, view);
        await requireFacts(conn, view, 'tenant');
        await requireFacts(conn, view, 'filters');
        await requireFacts(conn, view, 'openid');
        await requireFacts(conn, view, 'backups');
        if (view.backupDeltas !== undefined) {
          await enablePairedBackupWriter(conn, view.localpart);
        }
        await requireFacts(conn, view, 'pushers');
        await requireFacts(conn, view, 'pusherChoices');
        await requireFacts(conn, view, 'schedules');
        if (view.pusherChoices !== undefined) {
          await requirePusherChoices(conn, view.localpart);
        }
      });
      const applied = await journal.applyServerRecord(
        server,
        peer,
        record,
        async function applyBootstrap(conn) {
          await check(conn);
          await requireFacts(conn, view, 'receipts');
          await requireFacts(conn, view, 'reports');
          await requireFacts(conn, view, 'forget');
          await requireFacts(conn, view, 'notifications');
          await requireFacts(conn, view, 'presenceStatus');
          await conn.execute(
            'INSERT INTO facade_scopes(incarnation,scope,source_cut,ready,pending_hash) VALUES(?,?,?,?,NULL) ON CONFLICT(incarnation,scope) DO UPDATE SET source_cut=excluded.source_cut,ready=excluded.ready,pending_hash=NULL',
            [
              view.pairing,
              'presence-status:@' + view.localpart + ':' + view.server,
              record.sequence,
              view.presenceStatus !== undefined ? 1 : 0,
            ],
          );
          await conn.execute(
            'INSERT INTO facade_scopes(incarnation,scope,source_cut,ready,pending_hash) VALUES(?,?,?,?,NULL) ON CONFLICT(incarnation,scope) DO UPDATE SET source_cut=excluded.source_cut,ready=excluded.ready,pending_hash=NULL',
            [
              view.pairing,
              'notifications:@' + view.localpart + ':' + view.server,
              record.sequence,
              view.notifications !== undefined ? 1 : 0,
            ],
          );
          if (view.forget !== undefined) {
            await installForgetInventory(
              conn,
              '@' + view.localpart + ':' + view.server,
              view.server,
            );
          }
          await conn.execute(
            'INSERT INTO facade_scopes(incarnation,scope,source_cut,ready,pending_hash) VALUES(?,?,?,?,NULL) ON CONFLICT(incarnation,scope) DO UPDATE SET source_cut=excluded.source_cut,ready=excluded.ready,pending_hash=NULL',
            [
              view.pairing,
              'forget:@' + view.localpart + ':' + view.server,
              record.sequence,
              view.forget !== undefined ? 1 : 0,
            ],
          );
          await conn.execute(
            'INSERT INTO facade_scopes(incarnation,scope,source_cut,ready,pending_hash) VALUES(?,?,?,1,NULL) ON CONFLICT(incarnation,scope) DO UPDATE SET source_cut=excluded.source_cut,ready=1,pending_hash=NULL',
            [view.pairing, record.stream, record.sequence],
          );
          await conn.execute(
            'INSERT INTO facade_scopes(incarnation,scope,source_cut,ready,pending_hash) VALUES(?,?,?,?,NULL) ON CONFLICT(incarnation,scope) DO UPDATE SET source_cut=excluded.source_cut,ready=excluded.ready,pending_hash=NULL',
            [
              view.pairing,
              'filters:@' + view.localpart + ':' + view.server,
              record.sequence,
              view.filters !== undefined ? 1 : 0,
            ],
          );
          await conn.execute(
            'INSERT INTO facade_scopes(incarnation,scope,source_cut,ready,pending_hash) VALUES(?,?,?,?,NULL) ON CONFLICT(incarnation,scope) DO UPDATE SET source_cut=excluded.source_cut,ready=excluded.ready,pending_hash=NULL',
            [
              view.pairing,
              'openid:@' + view.localpart + ':' + view.server,
              record.sequence,
              view.openid !== undefined ? 1 : 0,
            ],
          );
          await conn.execute(
            'INSERT INTO facade_scopes(incarnation,scope,source_cut,ready,pending_hash) VALUES(?,?,?,?,NULL) ON CONFLICT(incarnation,scope) DO UPDATE SET source_cut=excluded.source_cut,ready=excluded.ready,pending_hash=NULL',
            [
              view.pairing,
              'backups:@' + view.localpart + ':' + view.server,
              record.sequence,
              view.backups !== undefined ? 1 : 0,
            ],
          );
          await conn.execute(
            'INSERT INTO facade_scopes(incarnation,scope,source_cut,ready,pending_hash) VALUES(?,?,?,?,NULL) ON CONFLICT(incarnation,scope) DO UPDATE SET source_cut=excluded.source_cut,ready=excluded.ready,pending_hash=NULL',
            [
              view.pairing,
              'pushers:@' + view.localpart + ':' + view.server,
              record.sequence,
              view.pushers !== undefined && view.pusherChoices !== undefined
                ? 1
                : 0,
            ],
          );
          await conn.execute(
            'INSERT INTO facade_scopes(incarnation,scope,source_cut,ready,pending_hash) VALUES(?,?,?,?,NULL) ON CONFLICT(incarnation,scope) DO UPDATE SET source_cut=excluded.source_cut,ready=excluded.ready,pending_hash=NULL',
            [
              view.pairing,
              'schedules:@' + view.localpart + ':' + view.server,
              record.sequence,
              view.schedules !== undefined ? 1 : 0,
            ],
          );
          return {
            result: { kind: 'domain-bootstrap', localpart: view.localpart },
          };
        },
        'server',
        projectSettledStatus,
      );
      if (applied) publishPresenceChange(server, presence);
      return applied;
    }
    const nativeCheck = replay
      ? (await this.pairings.captureReplicaBinding(context.id))
        .verificationCheck()
      : unchanged;
    const history = replay && view.kind === 'domain-history'
      ? await DomainHistoryProof.verifyArchive(
        view,
        view,
        async function readExactRetainedDomain() {
          if (
            createHash('sha256').update(canonicalJson(replay.input)).digest(
              'hex',
            ) !== replay.digest
          ) return null;
          if (replay.localLog !== undefined) {
            const log = replay.localLog;
            const operation = replay.input;
            if (
              operation.kind !== 'receipt' ||
              operation.source !== context.node ||
              operation.incarnation !== 'restore-' + log
            ) return null;
            const mark = receiptOperationMark({
              ...operation,
              kind: 'receipt',
            });
            if (mark.receiptType !== 'm.read' || mark.admission.baseline) {
              return null;
            }
            return await server.tx(async function confirmLocalReceipt(conn) {
              const proved = await pairings.provesSealedLocal(
                conn,
                view.pairing,
                { ...replay.claim, log },
                { family: 'domain', id: replay.id, digest: replay.digest },
              );
              return proved ? operation : null;
            });
          }
          return await readOriginal!(replay.claim, replay.input);
        },
      ) ?? undefined
      : view.kind === 'domain-history'
      ? await DomainHistoryProof.verify(
        view,
        text(signed.signature),
        context.home.publicKey,
      )
      : undefined;
    const operation = view.operation;
    const appliedResult: ReplayResult | undefined = replay
      ? {
        disposition: 'applied',
        receipt: {
          operationId: operation.operationId,
          payloadHash: operation.payloadHash,
        },
      }
      : undefined;
    if (serverDomainKind(operation.kind)) {
      const replicaPresence = this.node && operation.kind === 'presence-status';
      const applied = await journal.applyServerRecord(
        server,
        peer,
        record,
        async function applyServerDomainEffect(conn) {
          await check(conn);
          if (replay) {
            const verdict = retainedDomainDisposition(
              history,
              await matchDomainFact(conn, operation),
              operation,
              replay.localLog !== undefined,
            );
            if (verdict) return { result: verdict };
          }
          const result = appliedResult ??
            { operationId: operation.operationId };
          switch (operation.kind) {
            case 'presence-status':
              if (replicaPresence) {
                await acceptPresenceStatus(
                  conn,
                  operation,
                  view.pairing,
                  history,
                );
                return { result };
              }
              return {
                result,
                publish: await importPresenceStatusInTx(
                  conn,
                  server,
                  operation,
                  view.pairing,
                  history,
                ),
              };
            case 'receipt': {
              const publish = await importReceiptOperationInTx(
                conn,
                server,
                operation as RegisterOperation & { kind: 'receipt' },
                {
                  source: history ? operation.source : view.source,
                  incarnation: history
                    ? operation.incarnation
                    : view.incarnation,
                  userId: '@' + view.localpart + ':' + view.server,
                },
                history,
              );
              if (
                replay && await matchDomainFact(conn, operation) !== 'exact'
              ) {
                await deferRestoreResult(
                  conn,
                  peer,
                  record,
                  'receipt',
                  operation.operationId,
                );
                return {
                  result: { ...appliedResult!, disposition: 'waiting' },
                  publish,
                };
              }
              return { result, publish };
            }
            case 'notification':
              await importNotificationOperation(
                conn,
                operation,
                Date.now(),
                history,
              );
              break;
            case 'forget':
              await importForgetOperationInTx(conn, operation, history);
              break;
            default:
              await importReportOperationInTx(conn, operation, history);
          }
          return { result };
        },
        operation.kind === 'notification' || operation.kind === 'receipt'
          ? 'event-stream'
          : 'server',
        replicaPresence ? projectSettledStatus : undefined,
      );
      if (applied) publishPresenceChange(server, presence);
      return applied;
    } else {
      const selected = this.node
        ? { pairing: context.id, revision: grant.body.revision }
        : undefined;
      await this.tenant.commitReplicaApplication(
        peer,
        record,
        async function applyDomainOperation(tx) {
          tx.admit(nativeCheck);
          await tx.domains.authorize(view, selected);
          const backupCut = replay && isPairedBackupCut(operation);
          if (replay) {
            const verdict = retainedDomainDisposition(
              history,
              await tx.domains.match(operation),
              operation,
              replay.localLog !== undefined,
            );
            if (
              verdict && (verdict.disposition !== 'known' || !backupCut ||
                await tx.keyBackup.cutProjected(operation))
            ) return verdict;
            const user = await tx.users.byLocalpart(view.localpart);
            if (!user || user.deactivated) {
              return {
                disposition: 'terminal',
                receipt: { reason: 'account inactive' },
              } satisfies ReplayResult;
            }
          }
          if (view.operation.kind === 'profile') {
            await tx.profiles.import(view.operation, history);
          } else if (view.operation.kind === 'push-rules') {
            await tx.pushRules.import(view.operation, history);
          } else if (view.operation.kind === 'filter') {
            await tx.filters.import(view.operation, history);
          } else if (view.operation.kind === 'openid') {
            await tx.openid.import(view.operation, history);
          } else if (
            view.operation.kind === 'backup' ||
            view.operation.kind === BACKUP_DELTA_KIND
          ) {
            await tx.keyBackup.import(view.operation, history);
            if (backupCut && !await tx.keyBackup.cutProjected(operation)) {
              await tx.keyBackup.deferCut(operation, peer, record);
              return {
                ...appliedResult!,
                disposition: 'waiting',
              } satisfies ReplayResult;
            }
          } else if (
            ['pusher', 'pusher-choice'].includes(view.operation.kind)
          ) {
            await tx.pushers.import(view.operation, history);
          } else if (view.operation.kind === 'delayed-event') {
            await tx.delayedEvents.import(view.operation, history);
          } else await tx.accountData.import(view.operation, history);
          return appliedResult ?? { operationId: view.operation.operationId };
        },
      );
      const receipt = await readLinkApplication(tenant, peer, record);
      if (!receipt) {
        throw new LinkError(
          'LINK_DIVERGED',
          'missing committed domain receipt',
        );
      }
      return await finishDomainOperation(receipt);
    }
  }
}
