import { canonicalJson } from '#engine/canonical.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';
import type { Store } from '#engine/store/index.ts';
import type { Database } from '#engine/store/db.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import { openRoom } from '#engine/room/index.ts';
import type { KeyResolver } from '#engine/room/deps.ts';
import { importReplicaRoom, type ReplicaRoom } from '#engine/room/replica.ts';
import { importDeviceOperation } from '#engine/tenant/device-operations.ts';
import { importDevicePublication } from '#engine/tenant/device-stream.ts';
import { importSigningOperation } from '#engine/tenant/signing-operations.ts';
import { importSignatureOperation } from '#engine/tenant/signature-operations.ts';
import { applyRoamingAccess } from '#engine/tenant/roaming-access.ts';
import { applyDeviceCut } from '#engine/tenant/roaming-devices.ts';
import { facadeRoomAuthor } from '#engine/tenant/roaming-room-admission.ts';
import { installSessionAuthority } from '#engine/tenant/session-authority.ts';
import { sessionAuthorityOf } from './accounts.ts';
import { applyInboxFact } from '#engine/tenant/roaming-inbox.ts';
import {
  importToDeviceOperation,
  materializeRoamingTargets,
} from '#engine/tenant/todevice-routing.ts';
import { tenantChangesCommitted } from '#engine/tenant/hooks.ts';
import { importReceiptOperationInTx } from '#engine/server/ephemeral.ts';
import { importReportOperationInTx } from '#engine/server/reports.ts';
import { acceptPresenceStatus } from '#engine/server/presence-operations.ts';
import { importNotificationOperation } from '#engine/server/notifications.ts';
import { importForgetOperationInTx } from '#engine/server/membership.ts';
import { BACKUP_DELTA_KIND } from '#engine/tenant/backup-delta.ts';
import { publishAuthorityAtCommit } from './authority-publication.ts';
import { peerDomainView, serverDomainKind } from './domain.ts';
import { peerKeyView } from './devices.ts';
import { peerAccessView } from './roaming.ts';
import { peerInboxFact } from './inbox-receipts.ts';
import { peerToDeviceView } from './todevice.ts';
import {
  requireAccountSelection,
  requireDomainControl,
} from './domain-control.ts';
import type { Grant } from './pairing.ts';
import {
  canonicalOperationId,
  integer,
  isRetainedReplayRecord,
  type LinkRecord,
  object,
  type PeerRosterEntry,
  recordOf,
  text,
} from './protocol.ts';
import {
  allowedOperation,
  type Cursor,
  type Page,
  type PeerOperation,
  peerStream,
} from './peer-protocol.ts';
import { mismatch } from './peer-roster.ts';
import type { PageLimits } from './journal.ts';

export type PeerContext = {
  store: Store;
  db: Database;
  tenant: () => Tenant | undefined;
  keys: () => Promise<KeyResolver>;
  limits: PageLimits;
};
// Only locally signed steps cross the wire. Auth, state and opening events
// owned by other writers are references, resolved from the receiver's store.
export function peerOperation(
  r: LinkRecord,
  self: PeerRosterEntry,
  server: string,
): PeerOperation | null {
  if (
    r.source !== self.node || r.incarnation !== self.incarnation ||
    !allowedOperation(r.type, r.stream) ||
    isRetainedReplayRecord(r) && r.type !== 'to-device'
  ) return null;
  let payload: unknown;
  if (r.type === 'room-replica') {
    const m = object(object(r.payload).manifest) as ReplicaRoom;
    const events = m.events.filter((e) =>
      e.signatures?.[server]?.[self.signingKeyId]
    );
    const own = new Set(events.map((e) => e.event_id));
    const steps = m.steps.filter((step) => own.has(step.eventId));
    if (!steps.length) return null;
    const refs = m.events.filter((e) => !own.has(e.event_id)).map((e) =>
      e.event_id
    );
    payload = { manifest: { ...m, events, steps }, refs };
  } else {
    const raw = object(r.payload);
    if (r.type === 'to-device' && raw.kind === 'retained-to-device') {
      return null;
    }
    const body = object(raw.body);
    if (
      body.source !== self.node || body.incarnation !== self.incarnation ||
      body.pairing !== self.pairing || body.server !== server
    ) return null;
    if (r.type === 'roaming') {
      if (r.version !== 2 && r.version !== 3 && r.version !== 5) return null;
      if (
        r.version === 5 &&
        !['issued', 'confirmed'].includes(String(object(body.fact).kind))
      ) return null;
    } else if (r.type === 'account-auth') {
      if (body.kind !== 'session-authority') return null;
      sessionAuthorityOf(body);
    } else if (body.kind !== r.type) return null;
    payload = {
      body,
      version: r.version,
      signature: text(object(r.payload).signature),
    };
  }
  return {
    type: r.type,
    id: canonicalOperationId(
      self.node,
      self.incarnation,
      r.operationId,
      payload,
    ),
    payload,
  };
}

function lane(self: PeerRosterEntry, peer: PeerRosterEntry, direction: string) {
  return canonicalJson(['mesh', self.pairing, peer.pairing, direction]);
}
export async function cursors(
  db: Database,
  self: PeerRosterEntry,
  peer: PeerRosterEntry,
  direction = 'in',
) {
  const rows = await db.query(
    'SELECT scope,source_cut FROM facade_exports WHERE peer=? AND incarnation=?',
    [lane(self, peer, direction), peer.incarnation],
  );
  return rows.map((row) => ({
    stream: String(row.scope),
    through: Number(row.source_cut),
  }));
}
export async function advance(
  db: Database,
  self: PeerRosterEntry,
  peer: PeerRosterEntry,
  cuts: Cursor[],
  direction = 'in',
) {
  if (!cuts.length) return;
  const previous = new Map(
    (await cursors(db, self, peer, direction)).map(
      (c) => [c.stream, c.through],
    ),
  );
  const changed = cuts.filter((c) => c.through > (previous.get(c.stream) ?? 0));
  if (!changed.length) return;
  await db.tx(async (conn) => {
    for (const cut of changed) {
      await conn.execute(
        `INSERT INTO facade_exports(peer,incarnation,scope,source_cut) VALUES(?,?,?,?)
 ON CONFLICT(peer,incarnation,scope) DO UPDATE SET source_cut=excluded.source_cut WHERE excluded.source_cut>facade_exports.source_cut`,
        [
          lane(self, peer, direction),
          peer.incarnation,
          cut.stream,
          cut.through,
        ],
      );
    }
  });
}
export async function pages(
  ctx: PeerContext,
  self: PeerRosterEntry,
  server: string,
  ack: Cursor[],
  rotation: { last?: string },
) {
  const cuts = new Map(ack.map((c) => [c.stream, c.through]));
  const streams = await ctx.db.query(
    "SELECT stream,received FROM facade_streams WHERE peer='home' AND direction='out' AND source=? AND incarnation=? ORDER BY stream",
    [self.node, self.incarnation],
  );
  // Rotate even when a stream lacks a dependency and gets no acknowledgement.
  const start = streams.findIndex((row) => row.stream === rotation.last) + 1;
  const result: Page[] = [];
  let bytes = 0;
  let remaining = ctx.limits.maxItems;
  for (const row of [...streams.slice(start), ...streams.slice(0, start)]) {
    const stream = String(row.stream), after = cuts.get(stream) ?? 0;
    if (!peerStream(stream) || Number(row.received) <= after) continue;
    const rows = await ctx.db.query(
      `SELECT p.record_json FROM facade_records r JOIN facade_record_payloads p ON p.id=r.id
 WHERE r.peer='home' AND r.direction='out' AND r.source=? AND r.incarnation=? AND r.stream=? AND r.sequence>? ORDER BY r.sequence LIMIT ?`,
      [self.node, self.incarnation, stream, after, remaining],
    );
    const page: Page = { after, stream, through: after, operations: [] };
    for (const item of rows) {
      const r = recordOf(JSON.parse(String(item.record_json)));
      const op = peerOperation(r, self, server);
      const size = op ? new TextEncoder().encode(canonicalJson(op)).length : 0;
      if (bytes && bytes + size > ctx.limits.maxBytes) break;
      if (op) page.operations.push(op);
      bytes += size;
      remaining--;
      page.through = r.sequence;
    }
    if (page.through > after) result.push(page);
    if (!remaining || bytes >= ctx.limits.maxBytes) {
      break;
    }
  }
  rotation.last = result.at(-1)?.stream;
  return result;
}

export async function applyPeerOperation(
  ctx: PeerContext,
  peer: PeerRosterEntry,
  grant: Grant,
  op: PeerOperation,
  signal: AbortSignal,
) {
  const { originNode, incarnation, opId, payloadHash } = op.id;
  const key = [originNode, incarnation, opId];
  const admit = () => signal.throwIfAborted();
  if (originNode !== peer.node || incarnation !== peer.incarnation) mismatch();
  if (op.type !== 'room-replica') {
    const envelope = object(op.payload);
    if (
      !await crypto.subtle.verify(
        'Ed25519',
        await importPublicKeyFromRaw(matrixBase64(peer.signingPublicKey, 32)),
        matrixBase64(text(envelope.signature), 64),
        new TextEncoder().encode(canonicalJson(envelope.body)),
      )
    ) mismatch();
  }
  // Reserve identity before crossing into the semantic owner's database.
  // After a crash its own idempotent import can safely finish a pending row.
  const applied = await ctx.db.tx(async (conn) => {
    conn.admit(admit);
    const [prior] = await conn.query(
      'SELECT payload_hash,applied FROM facade_peer_operations WHERE origin=? AND incarnation=? AND operation_id=?',
      key,
    );
    if (prior) {
      if (prior.payload_hash !== payloadHash) mismatch();
      return prior.applied === 1;
    }
    await conn.execute(
      'INSERT INTO facade_peer_operations(origin,incarnation,operation_id,payload_hash) VALUES(?,?,?,?)',
      [...key, payloadHash],
    );
    return false;
  });
  if (applied) return;
  await importPeerOperation(ctx, peer, grant, op, signal);
  await ctx.db.tx(async (conn) => {
    conn.admit(admit);
    await conn.execute(
      'UPDATE facade_peer_operations SET applied=1 WHERE origin=? AND incarnation=? AND operation_id=?',
      key,
    );
  });
}

async function importPeerOperation(
  ctx: PeerContext,
  peer: PeerRosterEntry,
  grant: Grant,
  op: PeerOperation,
  signal: AbortSignal,
) {
  const { server, id: pairing } = grant.body.transcript.body.context;
  const payload = object(op.payload);
  const admit = () => signal.throwIfAborted();
  admit();
  if (op.type === 'room-replica') {
    const m = object(payload.manifest) as ReplicaRoom;
    if (
      !Array.isArray(payload.refs) || !m.steps.length || !m.events.every((e) =>
        e.signatures?.[server]?.[peer.signingKeyId]
      ) || !m.steps.every((s) => m.events.some((e) => e.event_id === s.eventId))
    ) mismatch();
    for (const event of m.events) {
      if (
        !await facadeRoomAuthor(
          event,
          server,
          grant.body.transcript.body.context.home,
          { keyId: peer.signingKeyId, publicKey: peer.signingPublicKey },
          () => Promise.resolve(m.roomVersion),
        )
      ) mismatch();
    }
    const events = m.events.slice();
    if (payload.refs.length) {
      const room = await openRoom(ctx.store, m.roomId);
      const refs = payload.refs.map(text);
      await room.tx(async (tx) => {
        for (const id of refs) {
          const row = await tx.events.get(id);
          if (!row) throw new Error('peer room dependency pending');
          events.push(JSON.parse(row.pdu));
        }
      });
    }
    await importReplicaRoom(ctx.store, { ...m, events }, {
      self: server,
      keys: await ctx.keys(),
      signatureUnion: true,
      home: false,
      signal,
      admit,
    });
    return;
  }
  const tenant = ctx.tenant();
  if (!tenant) mismatch();
  const body = object(payload.body), version = integer(payload.version, 1);
  if (
    body.source !== peer.node || body.incarnation !== peer.incarnation ||
    body.pairing !== peer.pairing || body.server !== server
  ) mismatch();
  const view = {
    server,
    pairing,
    grantRevision: grant.body.revision,
    ownerRevision: 1,
    source: peer.node,
    incarnation: peer.incarnation,
    localpart: text(body.localpart),
  };
  const db = await ctx.store.tenant(server);
  if (op.type === 'domain-operation') {
    const domain = peerDomainView(body);
    if (domain.kind !== 'domain-operation') mismatch();
    const o = domain.operation;
    if (serverDomainKind(o.kind)) {
      await db.tx((conn) => requireAccountSelection(conn, view));
      await ctx.db.tx(async (conn) => {
        conn.admit(admit);
        await requireDomainControl(conn, view);
        switch (o.kind) {
          case 'presence-status':
            await acceptPresenceStatus(conn, o, pairing);
            break;
          case 'notification':
            await importNotificationOperation(conn, o, Date.now());
            break;
          case 'forget':
            await importForgetOperationInTx(conn, o);
            break;
          case 'receipt':
            await importReceiptOperationInTx(
              conn,
              ctx.db,
              o as typeof o & { kind: 'receipt' },
              {
                source: view.source,
                incarnation: view.incarnation,
                userId: `@${view.localpart}:${server}`,
              },
            );
            break;
          default:
            await importReportOperationInTx(conn, o);
        }
      });
    } else {
      await tenant.tx(async (tx) => {
        tx.admit(admit);
        await tx.domains.authorize(view, {
          pairing,
          revision: view.grantRevision,
        });
        switch (o.kind) {
          case 'profile':
            return await tx.profiles.import(o);
          case 'push-rules':
            return await tx.pushRules.import(o);
          case 'filter':
            return await tx.filters.import(o);
          case 'openid':
            return await tx.openid.import(o);
          case 'backup':
          case BACKUP_DELTA_KIND:
            return await tx.keyBackup.import(o);
          case 'pusher':
          case 'pusher-choice':
            return await tx.pushers.import(o);
          case 'delayed-event':
            return await tx.delayedEvents.import(o);
          default:
            return await tx.accountData.import(o);
        }
      });
    }
    return;
  }
  await db.tx(async (conn) => {
    conn.admit(admit);
    await requireAccountSelection(conn, view);
    await requireDomainControl(conn, view);
    if (op.type === 'account-auth') {
      const { authority } = sessionAuthorityOf(body);
      await installSessionAuthority(
        conn,
        view.localpart,
        authority,
        undefined,
        { reuseLocalDevice: true },
      );
      publishAuthorityAtCommit(ctx.db, conn);
    } else if (op.type === 'roaming') {
      if (version === 5) {
        const fact = peerInboxFact(body.fact);
        if (fact.kind !== 'issued' && fact.kind !== 'confirmed') mismatch();
        await applyInboxFact(
          conn,
          { pairing, revision: view.grantRevision, localpart: view.localpart },
          peer.node,
          fact,
        );
      } else {
        if (version !== 2 && version !== 3) mismatch();
        const { state } = peerAccessView(body, version);
        if (!state.authority) mismatch();
        await applyRoamingAccess(conn, view, {
          ...state,
          authority: state.authority,
        });
        if (state.deviceCut) {
          const cut = state.deviceCut;
          if (cut.settled.length) mismatch();
          const [prior] = await conn.query(
            'SELECT MAX(sequence) AS head FROM roaming_device_edits WHERE pairing=? AND grant_revision=? AND localpart=? AND source=? AND incarnation=?',
            [
              pairing,
              view.grantRevision,
              view.localpart,
              view.source,
              view.incarnation,
            ],
          );
          // The owner validates duplicate edits by comparing their canonical body.
          await applyDeviceCut(
            conn,
            view,
            cut,
            cut.edits.length ? 0 : Number(prior?.head ?? 0),
          );
        }
        publishAuthorityAtCommit(ctx.db, conn);
      }
    } else if (op.type === 'to-device') {
      const { operation } = peerToDeviceView(body);
      await importToDeviceOperation(
        conn,
        operation,
        view,
        server,
        version === 2 ? { kind: 'signed-cut' } : undefined,
      );
      if (operation.kind === 'expansion') {
        for (const target of operation.value.targets) {
          const [device] = await conn.query(
            'SELECT localpart,generation FROM authority_devices WHERE incarnation=? AND device_id=?',
            [target.deviceIncarnation, target.deviceId],
          );
          if (device) {
            await materializeRoamingTargets(
              conn,
              {
                localpart: String(device.localpart),
                generation: Number(device.generation),
                deviceId: target.deviceId,
              },
              target.deviceIncarnation,
              server,
              1,
              [target.targetId],
            );
          }
        }
      }
    } else {
      const key = peerKeyView(body);
      if (key.kind !== op.type) mismatch();
      switch (key.kind) {
        case 'device-operation':
          await importDeviceOperation(conn, key.operation, view);
          break;
        case 'device-publication':
          await importDevicePublication(conn, key.operation, view);
          break;
        case 'signing-operation':
          await importSigningOperation(conn, key.operation, view);
          break;
        case 'signature-operation':
          await importSignatureOperation(conn, key.operation, view);
          break;
        default:
          mismatch();
      }
    }
  });
  await tenantChangesCommitted(
    ctx.store,
    server,
    0,
    true,
    'replica',
    op.type.includes('operation') || op.type === 'device-publication',
  );
}
