import type { CapturedQuery } from '#engine/store/inspect.ts';
import { canonicalJson } from '#engine/canonical.ts';
import { localpartOf } from '#engine/ids.ts';
import { registryDevice, tenantAuthority } from './session-authority.ts';
import {
  type ArchivedRouteEvidence,
  archivedRouteEvidence,
  type ToDeviceOperation,
  type ToDeviceRoute,
} from './todevice-routing.ts';

/** Empty and not-captured are different. Use the proved account cut and
 * exact device creation associations, not display IDs or wall time. */
export async function archivedDeviceView(
  db: CapturedQuery,
  user: string,
): Promise<string[] | null> {
  const localpart = localpartOf(user);
  const [captured] = await db.query(
    'SELECT 1 FROM account_auth_snapshots WHERE localpart=?',
    [localpart],
  );
  if (!captured) return null;
  const rows = await db.query(
    "SELECT kind,payload FROM authority_facts WHERE localpart=? AND kind IN ('device','delete','deactivate')",
    [localpart],
  );
  if (rows.some((row) => row.kind === 'deactivate')) return [];
  const deleted = new Set<string>();
  const ids = new Set<string>();
  for (const row of rows) {
    const fact = JSON.parse(String(row.payload));
    if (row.kind === 'device') ids.add(fact.deviceId);
    else deleted.add(fact.target);
  }
  const creations = [];
  for (const id of ids) {
    const creation = await registryDevice(db, localpart, id);
    if (creation && !deleted.has(creation.id)) creations.push(creation.id);
  }
  return creations.sort();
}
import { inventoryRows, scan } from '#engine/backup/checks.ts';
import { mediaIssuedBy } from '#engine/media.ts';
import type { ArchiveFact } from '#engine/facade/restore-log.ts';
import { archivedCredentialFacts } from '#engine/tenant/credential-replay.ts';
import { keyConsumptionArchiveFact } from './key-consumption-replay.ts';
import { archivedDeviceFacts } from './device-replay.ts';
import {
  tenantProjectionSources,
  tenantSource,
} from '#engine/store/projection-sources.ts';

/** Read source-owned operations, never copied target projections or pools. A
 * media reservation is the native accepted pending row, bound to the issuing
 * node by the original MXC namespace. Completed bytes require export intent
 * still unconfirmed by the archived pairing. */
export async function archivedTenantFacts(
  db: CapturedQuery,
  tenant: string,
  source: string,
  incarnation: string,
  pairing: string,
): Promise<ArchiveFact[]> {
  const facts: ArchiveFact[] = await archivedCredentialFacts(
    db,
    tenant,
    source,
    incarnation,
  );
  for (
    const [table, family, subject] of [
      [
        'to_device_operations',
        'todevice',
        "json_extract(payload_json,'$.value.routeId')",
      ],
    ] as const
  ) {
    let cursor = 0;
    for (;;) {
      const rows = await db.query(
        `SELECT sequence,operation_id,localpart,${subject} AS subject,payload_json FROM ${table}
         WHERE source=? AND incarnation=? AND sequence>? ORDER BY sequence LIMIT 256`,
        [source, incarnation, cursor],
      );
      if (!rows.length) break;
      for (const row of rows) {
        cursor = Number(row.sequence);
        const id = String(row.operation_id);
        facts.push({
          id: family + ':' + table + ':' + id,
          family,
          resource: JSON.stringify([tenant, row.localpart, row.subject]),
          key: [table, id],
          bytes: String(row.payload_json),
        });
      }
    }
  }
  for await (
    const row of scan(db, 'to_device_transactions', '*')
  ) {
    const identity = canonicalJson([
      row.localpart,
      row.device_id,
      row.generation,
      row.event_type,
      row.txn_id,
    ]);
    facts.push({
      id: toDeviceEntryId('to_device_transactions', identity),
      family: 'todevice',
      resource: identity,
      key: ['to_device_transactions', identity],
      bytes: identity,
    });
  }
  for await (const row of scan(db, 'media', '*', "state='pending'")) {
    const id = String(row.media_id);
    if (!mediaIssuedBy(id, source)) continue;
    const { audit_rowid: _, ...reservation } = row;
    facts.push({
      id: 'media:reservation:' + id,
      family: 'media',
      resource: id,
      key: ['reservation', id],
      bytes: JSON.stringify(reservation),
    });
  }
  for await (
    const row of scan(
      db,
      'media_exports',
      'media_id,sha256',
      `issuer=? AND NOT EXISTS (SELECT 1 FROM media_export_confirmations c
        WHERE c.media_id = media_exports.media_id AND c.pairing = ?)`,
      [source, pairing],
    )
  ) {
    const id = String(row.media_id);
    facts.push({
      id: 'media:upload:' + id,
      family: 'media',
      resource: id,
      key: ['upload', id],
      bytes: String(row.sha256),
      files: ['media/' + id],
    });
  }
  for await (const row of scan(db, 'key_consumptions', '*')) {
    facts.push(keyConsumptionArchiveFact(tenant, row));
  }
  for (
    const fact of await archivedDeviceFacts(db, tenant, source, incarnation)
  ) {
    facts.push(fact);
  }
  return facts;
}

export function toDeviceEntryId(table: string, id: string): string {
  return 'todevice:' + table + ':' + id;
}

export type ArchivedToDeviceInput = {
  localpart: string;
  bytes: string;
  operation?: ToDeviceOperation;
  evidence?: ArchivedRouteEvidence;
  dispositionRoute?: ToDeviceRoute;
};

/** An unlinked HTTP receipt and a semantic operation are separate facts. No
 * native column ties the receipt key to the operation's logical message ID. */
export async function readArchivedToDevice(
  db: CapturedQuery,
  source: string,
  incarnation: string,
  [table, id]: readonly string[],
): Promise<ArchivedToDeviceInput | null> {
  const identity = await tenantAuthority(db);
  if (identity?.node !== source || identity.incarnation !== incarnation) {
    return null;
  }
  if (table === 'to_device_transactions') {
    const key = JSON.parse(id);
    if (
      !Array.isArray(key) || key.length !== 5 ||
      typeof key[0] !== 'string' || typeof key[1] !== 'string' ||
      !Number.isSafeInteger(key[2]) || typeof key[3] !== 'string' ||
      typeof key[4] !== 'string' || canonicalJson(key) !== id
    ) return null;
    const [row] = await db.query(
      'SELECT 1 FROM to_device_transactions WHERE localpart=? AND device_id=? AND generation=? AND event_type=? AND txn_id=?',
      key,
    );
    return row ? { bytes: id, localpart: key[0] } : null;
  }
  if (table !== 'to_device_operations') return null;
  const [row] = await db.query(
    'SELECT localpart,payload_json FROM to_device_operations WHERE operation_id=? AND source=? AND incarnation=?',
    [id, source, incarnation],
  );
  if (!row) return null;
  const bytes = String(row.payload_json);
  const operation: ToDeviceOperation = JSON.parse(bytes);
  let evidence: ArchivedRouteEvidence | undefined;
  let dispositionRoute: ToDeviceRoute | undefined;
  // Read the device view even when it is explicitly empty. Null is evidence
  // of an uncaptured view, not permission to select from today's registry.
  if (operation.kind === 'route' && operation.value.owner === 'home') {
    const recipient = operation.value.recipient;
    evidence = await archivedRouteEvidence(
      db,
      operation.value,
      await archivedDeviceView(db, recipient),
      identity.homeIncarnation,
    );
  } else if (operation.kind !== 'route') {
    const [route] = await db.query(
      'SELECT payload_json FROM to_device_routes WHERE route_id=?',
      [operation.value.routeId],
    );
    if (route) dispositionRoute = JSON.parse(String(route.payload_json));
  }
  return {
    bytes,
    localpart: String(row.localpart),
    operation,
    evidence,
    dispositionRoute,
  };
}

/** Report archived key-share work separately from executable replay. No key
 * material or grant payload can enter the operator report. */
export async function roamingKeyRestoreInventory(db: CapturedQuery) {
  return {
    scopes: await inventoryRows(
      db,
      'roaming_key_scopes',
      'localpart,pairing,revision,home,edge,ready,burned,probe',
    ),
    allocations: await inventoryRows(
      db,
      'roaming_key_ids',
      'localpart,device_id,incarnation,algorithm,key_id,owner,state,allocation',
    ),
    pending: await inventoryRows(
      db,
      'roaming_key_pending',
      'localpart,incarnation,algorithm,key_id,cohort',
    ),
    intents: await inventoryRows(
      db,
      'roaming_key_intents',
      "localpart,pairing,revision,pos,published,device_cut,owner_revision,json_extract(payload,'$.kind') AS kind",
    ),
    spareHistory: await inventoryRows(
      db,
      'roaming_spare_history',
      'localpart,incarnation,algorithm,key_id,revision,edge_base',
    ),
    spareUses: await inventoryRows(
      db,
      'fallback_use_intents',
      `localpart,edge_incarnation,identity,json_extract(payload,'$.algorithm') AS algorithm,
       json_extract(payload,'$.deviceIncarnation') AS incarnation,json_extract(payload,'$.id') AS key_id,
       json_extract(payload,'$.revision') AS revision`,
      "json_extract(payload,'$.algorithm') IS NOT NULL",
    ),
  };
}

/** Report old delivery work without making it eligible for live publication. */
export async function roamingInboxRestoreInventory(db: CapturedQuery) {
  return {
    windows: await inventoryRows(
      db,
      'roaming_inbox_windows',
      'scope,device,owner,epoch,json_array_length(page) AS targets',
    ),
    facts: await inventoryRows(
      db,
      'roaming_inbox_facts',
      `scope,pos,published,owner_revision,json_extract(fact,'$.kind') AS kind`,
    ),
    receipts: await inventoryRows(
      db,
      'roaming_inbox_receipts',
      'scope,device,receipt,confirmed,json_array_length(targets) AS targets',
    ),
    acknowledgements: await inventoryRows(
      db,
      'roaming_inbox_acks',
      'device,target',
    ),
  };
}

/** Every retained command, including completed reconciliation work, is visible. */
export async function restoredTenantWork(
  db: CapturedQuery,
  now: number,
  marks: ReadonlyMap<string, number>,
  tenant: string,
) {
  const delayed = await inventoryRows(
    db,
    'delayed_events',
    'id,localpart,room_id,type,state_key,due_ms,phase,event_id,completed,(event_id IS NOT NULL) AS prepared,(completed=0 AND due_ms<=?) AS overdue',
    '1',
    [now],
  );
  const toDevice = await inventoryRows(
    db,
    'to_device_intents',
    'source_id,destination,projected',
  );
  const submissions = await inventoryRows(
    db,
    'transactions',
    'localpart,device_id,generation,endpoint,room_id,txn_id,event_id',
    'completed=0',
  );
  const unprojected = [];
  for (
    const suffix of Object.keys(
      tenantProjectionSources,
    ) as (keyof typeof tenantProjectionSources)[]
  ) {
    const table = tenantProjectionSources[suffix];
    const source = tenantSource(suffix, tenant);
    const position = marks.get(source) ?? 0;
    const [{ head, count }] = await db.query(
      `SELECT COALESCE(MAX(pos),0) AS head,COUNT(*) AS count FROM ${table} WHERE pos>?`,
      [position],
    );
    if (Number(count)) {
      unprojected.push({
        source,
        position,
        head: Number(head),
        count: Number(count),
      });
    }
  }
  const completionReceipts = await inventoryRows(
    db,
    'transaction_completions',
    'localpart,device_id,generation,endpoint,txn_id,room_id,room_generation,event_id,through,retired',
  );
  const pendingCompletions = await inventoryRows(
    db,
    'client_completion_cuts',
    'localpart,device_id,generation,room_id,room_generation,through,revision',
  );
  return {
    delayed,
    toDevice,
    submissions,
    unprojected,
    completionReceipts,
    pendingCompletions,
    // Original owner histories, target/consumption tombstones and per-record
    // receipts survive independently of mutable projections. Omit all payloads
    // and bearer/credential material, including the dispatch and ACK secrets.
    facade: {
      authority: await inventoryRows(
        db,
        'tenant_authority',
        'node,incarnation,home_incarnation,edge_node,edge_incarnation',
      ),
      facts: await inventoryRows(
        db,
        'authority_facts',
        'id,node,incarnation,seq,localpart,kind',
      ),
      creationEvidence: await inventoryRows(
        db,
        'authority_creation_evidence',
        'id',
      ),
      devices: await inventoryRows(
        db,
        'authority_devices',
        'localpart,device_id,incarnation,generation',
      ),
      authSources: await inventoryRows(
        db,
        'account_auth_sources',
        'localpart,revision,captured_ms',
      ),
      authSnapshots: await inventoryRows(
        db,
        'account_auth_snapshots',
        'localpart,pairing,grant_revision,owner_revision,source_cut,revision,captured_ms,checked_ms,credentials',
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
      roamingCuts: await inventoryRows(
        db,
        'roaming_link_cuts',
        'pairing,grant_revision,localpart,source,sequence,record_hash,bootstrap_hash',
      ),
      roamingAccessCuts: await inventoryRows(
        db,
        'roaming_access_cuts',
        'pairing,grant_revision,localpart,source,sequence,record_hash,bootstrap_hash',
      ),
      roamingAccessMarks: await inventoryRows(
        db,
        'roaming_access_marks',
        'pairing,grant_revision,localpart,kind',
      ),
      roamingAccessTokens: await inventoryRows(
        db,
        'roaming_access_tokens',
        'pairing,grant_revision,localpart,source,incarnation,device_id,device_incarnation,expires_ms',
      ),
      roamingDeviceCuts: await inventoryRows(
        db,
        'roaming_device_cuts',
        'pairing,grant_revision,localpart,source,sequence,record_hash,bootstrap_hash',
      ),
      roamingDeviceEdits: await inventoryRows(
        db,
        'roaming_device_edits',
        'pairing,grant_revision,localpart,source,incarnation,sequence,result',
      ),
      roamingDeviceViews: await inventoryRows(
        db,
        'roaming_device_views',
        'pairing,grant_revision,localpart,device_id,device_incarnation',
      ),
      roamingKeys: await roamingKeyRestoreInventory(db),
      roamingInbox: await roamingInboxRestoreInventory(db),
      roamingClientReceipts: await inventoryRows(
        db,
        'roaming_client_receipts',
        'pairing,grant_revision,localpart,device_id,device_incarnation,endpoint,txn_id,source,payload_hash,event_id',
      ),
      roamingRoomAdmissions: await inventoryRows(
        db,
        'roaming_room_admissions',
        'pairing,grant_revision,event_id',
      ),
      roamingRoomQuarantine: await inventoryRows(
        db,
        'roaming_room_quarantine',
        'room_id,event_id,reason',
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
      deviceOperations: await inventoryRows(
        db,
        'device_operations',
        'operation_id,source,incarnation,sequence,localpart,device_id,device_incarnation,payload_hash',
      ),
      signingOperations: await inventoryRows(
        db,
        'signing_operations',
        'operation_id,source,incarnation,sequence,localpart',
      ),
      signatureOperations: await inventoryRows(
        db,
        'signature_operations',
        'operation_id,source,incarnation,sequence,localpart,target_user,target_key',
      ),
      consumptions: await inventoryRows(
        db,
        'key_consumptions',
        'localpart,device_id,generation,algorithm,key_id',
      ),
      admissions: await inventoryRows(
        db,
        'to_device_admissions',
        'kind,origin,message_id,payload_hash,policy',
      ),
      toDeviceOperations: await inventoryRows(
        db,
        'to_device_operations',
        'operation_id,source,incarnation,sequence,localpart,kind,payload_hash',
      ),
      routes: await inventoryRows(
        db,
        'to_device_routes',
        'route_id,localpart,expanded',
      ),
      targets: await inventoryRows(
        db,
        'to_device_targets',
        'target_id,route_id,localpart,device_id,device_incarnation,generation,state',
      ),
      inbox: await inventoryRows(
        db,
        'to_device_inbox',
        'localpart,device_id,generation,msg_pos,source_id',
      ),
      acknowledgements: await inventoryRows(
        db,
        'device_ack',
        'localpart,device_id,generation,msg_pos',
      ),
      applications: await inventoryRows(
        db,
        'facade_link_applications',
        'peer,source,incarnation,stream,sequence,hash,projection_revision',
      ),
      profileFanout: await inventoryRows(
        db,
        'profile_fanout_rooms',
        'localpart,revision,room_id,event_id,completed,accepted',
      ),
    },
  };
}
