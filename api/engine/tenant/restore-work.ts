import type { CapturedQuery } from '#engine/store/inspect.ts';
import { localpartOf } from '#engine/ids.ts';
import { registryDevice } from './session-authority.ts';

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
import {
  tenantProjectionSources,
  tenantSource,
} from '#engine/store/projection-sources.ts';

/** Read source-owned operations, never copied target projections or pools. A
 * media reservation is the native accepted pending row, bound to the issuing
 * node by the original MXC namespace. Completed bytes require export intent. */
export async function archivedTenantFacts(
  db: CapturedQuery,
  tenant: string,
  source: string,
  incarnation: string,
): Promise<ArchiveFact[]> {
  const facts: ArchiveFact[] = await archivedCredentialFacts(
    db,
    tenant,
    source,
    incarnation,
  );
  for (
    const [table, family, subject] of [
      ['device_operations', 'device', 'device_id'],
      ['signing_operations', 'device', 'localpart'],
      ['signature_operations', 'device', 'target_key'],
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
    const row of scan(db, 'media_exports', 'media_id,sha256', 'issuer=?', [
      source,
    ])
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
    const { audit_rowid: _, ...consumption } = row;
    const subject = [tenant, String(row.localpart), String(row.device_id)];
    const key = [
      String(row.localpart),
      String(row.device_id),
      String(row.generation),
      String(row.algorithm),
      String(row.key_id),
    ];
    facts.push({
      id: 'device:consumption:' + JSON.stringify([tenant, ...key]),
      family: 'device',
      resource: JSON.stringify(subject),
      key: ['key_consumptions', ...key],
      bytes: JSON.stringify(consumption),
    });
  }
  for await (
    const row of scan(db, 'fallback_use_intents', '*', 'edge_incarnation=?', [
      incarnation,
    ])
  ) {
    facts.push({
      id: 'device:fallback-use:' + String(row.identity),
      family: 'device',
      resource: JSON.stringify([tenant, row.localpart]),
      key: ['fallback_use_intents', String(row.identity)],
      bytes: String(row.payload),
    });
  }
  for await (
    const row of scan(
      db,
      'device_stream_publications',
      '*',
      'source=? AND incarnation=?',
      [source, incarnation],
    )
  ) {
    facts.push({
      id: 'device:wire:' +
        JSON.stringify([tenant, row.localpart, row.stream_id]),
      family: 'device',
      resource: JSON.stringify([tenant, row.localpart]),
      key: [
        'device_stream_publications',
        String(row.localpart),
        String(row.stream_id),
      ],
      bytes: String(row.wire_json),
    });
  }
  return facts;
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
