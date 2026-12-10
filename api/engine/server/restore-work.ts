import { createHash } from 'node:crypto';
import type { CapturedQuery } from '#engine/store/inspect.ts';
import { inventoryRows, scan } from '#engine/backup/checks.ts';
import type { ArchiveFact } from '#engine/facade/restore-log.ts';
import type { Grant } from '#engine/facade/pairing.ts';
import { readArchivedRegisterOperation } from '#engine/facade/registers.ts';
import { canonicalJson } from '#engine/canonical.ts';
import { domainOf } from '#engine/ids.ts';
import { inviteReceiptIdentity, readPrejoinReceipt } from './prejoin.ts';

export async function readArchivedInvite(
  db: CapturedQuery,
  grant: Grant,
  operation: string,
) {
  const receipt = await readPrejoinReceipt(db, operation);
  if (!receipt) return null;
  const identity = inviteReceiptIdentity(receipt);
  const { context, key } = grant.body.transcript.body;
  if (
    !identity || domainOf(identity.userId) !== context.server ||
    !identity.event.signatures?.[context.server]?.[key.keyId]
  ) return null;
  return {
    stream: 'membership:' + identity.userId,
    bytes: canonicalJson(receipt),
  };
}

export async function readArchivedMembership(
  db: CapturedQuery,
  grant: Grant,
  kind: 'retained-invite' | 'retained-lifecycle',
  operation: string,
) {
  if (kind === 'retained-invite') {
    return await readArchivedInvite(db, grant, operation);
  }
  const { context, incarnation } = grant.body.transcript.body;
  const original = await readArchivedRegisterOperation(
    db,
    context.node,
    incarnation,
    operation,
    'membership',
  );
  return original
    ? { stream: original.stream, bytes: canonicalJson(original) }
    : null;
}

/** The native acceptance, original evidence and already settled children
 * travel together. Export placement is a locator, not the original fact. */
export async function readArchivedIngress(
  db: CapturedQuery,
  grant: Grant,
  origin: string,
  txnId: string,
): Promise<string | null> {
  const { context, incarnation } = grant.body.transcript.body;
  const [row] = await db.query(
    'SELECT input_hash,evidence_json,ingress_phase,response_json FROM facade_ingress WHERE origin=? AND txn_id=? AND pairing=? AND source=? AND incarnation=? AND revision=?',
    [origin, txnId, context.id, context.node, incarnation, grant.body.revision],
  );
  if (!row) return null;
  const children = await db.query(
    'SELECT kind,child_key,result_json FROM facade_ingress_children WHERE origin=? AND txn_id=? ORDER BY kind,child_key',
    [origin, txnId],
  );
  return canonicalJson({ origin, txnId, ...row, children });
}

/** The mailbox row is the acceptance boundary, even when no outgoing link
 * record had yet been produced. The dispatch row proves an issued fence,
 * unlike a copied delivery projection or a proposed transaction body. */
export async function archivedServerFacts(
  db: CapturedQuery,
  grant: Grant,
): Promise<ArchiveFact[]> {
  const { context, incarnation } = grant.body.transcript.body;
  const result: ArchiveFact[] = [];
  for await (
    const row of scan(
      db,
      'membership_operations',
      'operation',
      "json_extract(operation,'$[1]')='invite'",
    )
  ) {
    const operation = String(row.operation);
    const original = await readArchivedInvite(db, grant, operation);
    if (original) {
      result.push({
        id: 'membership-invite:' + operation,
        family: 'membership',
        resource: original.stream,
        key: ['membership_operations', operation],
        bytes: original.bytes,
      });
    }
  }
  for await (
    const row of scan(
      db,
      'facade_ingress',
      'origin,txn_id',
      'pairing=? AND source=? AND incarnation=? AND revision=?',
      [context.id, context.node, incarnation, grant.body.revision],
    )
  ) {
    const origin = String(row.origin), txnId = String(row.txn_id);
    const key = [origin, txnId];
    const bytes = await readArchivedIngress(db, grant, origin, txnId);
    if (bytes === null) {
      throw new Error('archived ingress acceptance disappeared');
    }
    result.push({
      id: 'ingress:' + JSON.stringify(key),
      family: 'ingress',
      resource: key[0],
      key: ['facade_ingress', ...key],
      bytes,
    });
  }
  for await (
    const row of scan(
      db,
      'facade_egress',
      'destination,txn_id,body,mode,fence',
      'pairing=?',
      [context.id],
    )
  ) {
    const key = [String(row.destination), String(row.txn_id)];
    result.push({
      id: 'egress:' + JSON.stringify(key),
      family: 'egress',
      resource: key[0],
      key: ['facade_egress', ...key],
      bytes: JSON.stringify([row.mode, row.fence, row.body]),
    });
  }
  return result;
}

/** Inspect delivery truth, never sender APIs: no network/ack/prune side effects. */
export async function restoredServerWork(db: CapturedQuery) {
  const pdus = await inventoryRows(
    db,
    'outbox',
    'room,pos,destination,event,state,attempts,next_attempt_ms,added_ms',
    "state!='sent'",
  );
  const edus = await inventoryRows(
    db,
    'edu_outbox',
    'source,destination,edu_type,state,enqueue_pos',
  );
  const frozen = await inventoryRows(
    db,
    'federation_batches',
    'destination,txn_id,body,pdu_rows,edu_sources',
  );
  for (const row of frozen) {
    row.sha256 = createHash('sha256').update(String(row.body)).digest('hex');
    row.bytes = new TextEncoder().encode(String(row.body)).length;
    delete row.body;
  }
  const egress = await inventoryRows(
    db,
    'facade_egress',
    'destination,txn_id,body,mode,pairing,(result_json IS NOT NULL) AS completed',
  );
  for (const row of egress) {
    row.sha256 = createHash('sha256').update(String(row.body)).digest('hex');
    row.bytes = new TextEncoder().encode(String(row.body)).length;
    delete row.body;
  }
  const prejoin = await inventoryRows(
    db,
    'prejoin_jobs',
    'job_id,room_id,user_id,event_id,action,status,revision,expires_ms',
    "status IN ('rejecting','failed-retract','attempting','failed-attempt')",
  );
  const joins = await inventoryRows(
    db,
    'federation_join_attempts',
    'room_id,user_id,event_id,destination,added_ms,(leave_json IS NOT NULL) AS prepared',
  );
  const invites = await inventoryRows(
    db,
    'federation_invite_attempts',
    'room_id,sender,target,event_id,destination,status,added_ms,(response_json IS NOT NULL) AS prepared',
  );
  const deliveries = await inventoryRows(
    db,
    'push_delivery',
    'incarnation,notification_seq,user,room,event,created_ms,state,attempts,next_ms',
    "state='pending'",
  );
  const badges = await inventoryRows(
    db,
    'push_badges',
    'incarnation,user,revision,sent_revision,expired_revision,attempts,next_ms,created_ms',
    'revision>MAX(sent_revision,expired_revision)',
  );
  return {
    upgrades: await inventoryRows(
      db,
      'room_upgrades',
      'old_room_id,user_id,replacement_room,phase',
      'phase<4',
    ),
    federation: { pdus, edus, frozen, prejoin, joins, invites },
    push: { deliveries, badges },
    // Both terminal evidence and unfinished work are needed to reconcile a
    // surviving node. Never treat a report row as permission to advance a cut.
    facade: {
      identity: await inventoryRows(
        db,
        'runtime_identity',
        'role,server_name,node_id,initialized',
      ),
      pairings: await inventoryRows(
        db,
        'facade_pairings',
        'id,side,node,state,revision,retired_ms',
      ),
      controls: await inventoryRows(
        db,
        'facade_owner_controls',
        'pairing,revision,body_hash',
      ),
      activation: await inventoryRows(
        db,
        'facade_owner_activation',
        'pairing,revision,body_hash',
      ),
      streams: await inventoryRows(
        db,
        'facade_streams',
        'peer,direction,source,incarnation,stream,received,received_hash,applied,applied_hash',
      ),
      acknowledgements: await inventoryRows(
        db,
        'facade_export_acks',
        'peer,source,incarnation,stream,received,received_hash,applied,applied_hash',
      ),
      records: await inventoryRows(
        db,
        'facade_records',
        'peer,direction,source,incarnation,stream,sequence,operation_id,hash,bytes,(result_bytes IS NOT NULL) AS completed',
      ),
      exports: await inventoryRows(
        db,
        'facade_exports',
        'peer,incarnation,scope,source_cut',
      ),
      scopes: await inventoryRows(
        db,
        'facade_scopes',
        'incarnation,scope,source_cut,ready,pending_hash,pending_stage',
      ),
      ingress: await inventoryRows(
        db,
        'facade_ingress',
        'origin,txn_id,input_hash,bytes,pairing,revision,source,incarnation,record_sequence,record_hash,ingress_phase,(response_json IS NOT NULL) AS completed',
      ),
      children: await inventoryRows(
        db,
        'facade_ingress_children',
        'origin,txn_id,kind,child_key',
      ),
      collisions: await inventoryRows(
        db,
        'facade_ingress_collisions',
        'origin,txn_id,input_hash',
      ),
      eduPolicies: await inventoryRows(
        db,
        'facade_ingress_edu_policy',
        'origin,message_id,payload_hash,phase',
      ),
      egress,
      eduCoverage: await inventoryRows(
        db,
        'facade_restore_edu_coverage',
        'replacement,destination,txn_id,ordinal,edu_type,subject,identity,coverage',
      ),
      deferredRestoreResults: await inventoryRows(
        db,
        'facade_restore_deferred_results',
        'peer,source,incarnation,stream,sequence,hash,owner,native_id,(final_json IS NOT NULL) AS completed,delivered',
      ),
      routes: await inventoryRows(
        db,
        'facade_egress_routes',
        'destination,peer,pairing',
      ),
      membership: await inventoryRows(
        db,
        'membership_operations',
        'operation,room_id,input_hash',
      ),
      operations: await inventoryRows(
        db,
        'domain_operations',
        'operation_id,source,incarnation,stream,sequence,semantic_key,kind,payload_hash,applied',
      ),
      frontiers: await inventoryRows(
        db,
        'domain_frontiers',
        'semantic_key,operation_id',
      ),
      conflicts: await inventoryRows(
        db,
        'domain_conflicts',
        'semantic_key,operation_id',
      ),
    },
  };
}
