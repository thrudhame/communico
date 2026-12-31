// api/engine/tenant/schema.ts - tenant schema v4 (design row 1, D3.2): the
// tenant file's tables, re-expressed for SQLite/Turso from
// doltgres:db/tenant/schema.sql — identity and signing keys, users and
// credentials, devices, access/refresh tokens (stored hashed, not plain),
// UIA sessions, account data, push rules (+ stream), pushers, media
// metadata, filters, client transaction ids. The old `account_data_seq`
// sequence becomes a row in `counters`, advanced inside the same
// transaction as the write it stamps (no sequences). The store owns the
// id row and the meta table; this provider owns everything else.
import { schemaBatch, type SchemaProvider } from '#engine/store/create.ts';
import { repairCounterCeilings } from '#engine/store/counter-repair.ts';
import type { Conn } from '#engine/store/db.ts';
import {
  MEDIA_COPIES_SQL,
  MEDIA_EXPORTS_SQL,
  MEDIA_WANTS_SQL,
  RETAINED_MEDIA_SQL,
} from '#engine/tenant/media.ts';
import { recordPusherChange } from '#engine/tenant/pushers.ts';
import {
  ROAMING_DEVICES_SQL,
  ROAMING_RECEIPT_DELTA_SQL,
} from '#engine/tenant/roaming-devices.ts';
import {
  OWNER_CONTROL_SQL,
  ROAMING_ACCESS_SQL,
  ROAMING_CUT_SQL,
} from '#engine/facade/schema.ts';
import {
  ACCOUNT_AUTH_PUBLICATION_SQL,
  ACCOUNT_AUTH_SQL,
} from '#engine/tenant/account-auth.ts';
import {
  AUTHORITY_CREATION_EVIDENCE_SQL,
  SESSION_AUTHORITY_SQL,
  TENANT_AUTHORITY_PEERS_SQL,
} from '#engine/tenant/session-authority.ts';
import {
  TO_DEVICE_ADMISSION_POLICY_SQL,
  TO_DEVICE_RETAINED_ROUTES_SQL,
  TO_DEVICE_ROUTE_LOOKUPS_SQL,
  TO_DEVICE_ROUTING_SQL,
} from '#engine/tenant/todevice-routing.ts';
import { UIA_BINDING_SQL } from '#engine/tenant/uia.ts';
import { CLIENT_COMPLETION_SQL } from '#engine/tenant/completion.ts';
import { PROFILE_FANOUT_SQL } from '#engine/tenant/profile-fanout.ts';
import { KEY_CONSUMPTIONS_SQL } from '#engine/tenant/e2ee.ts';
import {
  ROAMING_KEY_PEER_SCOPES_SQL,
  ROAMING_KEY_SHARES_SQL,
  ROAMING_KEY_STARTERS_SQL,
} from './roaming-key-shares.ts';
import { ROAMING_INBOX_SQL } from './roaming-inbox.ts';
import { DEVICE_OPERATIONS_SQL } from '#engine/tenant/device-operations.ts';
import { RETAINED_KEY_CONSUMPTIONS_SQL } from '#engine/tenant/key-consumption-replay.ts';
import {
  DEVICE_CHECKPOINT_SQL,
  DEVICE_STREAM_SQL,
  DEVICE_WIRE_RANGE_SQL,
  RETAINED_DEVICE_WIRE_SQL,
} from '#engine/tenant/device-stream.ts';
import { SIGNING_OPERATIONS_SQL } from '#engine/tenant/signing-operations.ts';
import {
  LINK_APPLICATION_PROJECTION_SQL,
  LINK_APPLICATIONS_SQL,
} from '#engine/tenant/link-applications.ts';
import { SIGNATURE_OPERATIONS_SQL } from '#engine/tenant/signature-operations.ts';
import {
  DEVICE_CREATION_HISTORY_SQL,
  KEY_BOOTSTRAP_SQL,
} from '#engine/tenant/key-bootstrap.ts';
import {
  BACKUP_ACCOUNTING_SQL,
  migrateBackupAccounting,
} from '#engine/tenant/backup-accounting.ts';
import { BACKUP_PUBLICATION_SQL } from '#engine/tenant/key-backup.ts';
import { BACKUP_DELTA_SQL } from '#engine/tenant/backup-delta.ts';
import { TENANT_DEFERRED_RESULTS_SQL } from '#engine/facade/deferred-results.ts';
import {
  FALLBACK_CONFIRMATION_SQL,
  FALLBACK_PUBLICATIONS_SQL,
  FALLBACK_ROAMING_SQL,
} from '#engine/tenant/fallback-publications.ts';
import { BACKUP_DIGEST_SQL } from '#engine/tenant/backup-digest.ts';
import { SLIDING_SYNC_SQL } from './sliding-sync.ts';
import { LOGIN_TOKENS_SQL } from '#engine/tenant/login-tokens.ts';

const E2EE_SQL = `
CREATE TABLE device_keys(localpart TEXT NOT NULL, device_id TEXT NOT NULL, generation INTEGER NOT NULL, key_json TEXT NOT NULL, PRIMARY KEY(localpart,device_id,generation));
CREATE TABLE one_time_keys(localpart TEXT NOT NULL, device_id TEXT NOT NULL, generation INTEGER NOT NULL, algorithm TEXT NOT NULL, key_id TEXT NOT NULL, upload_pos INTEGER NOT NULL, key_json TEXT NOT NULL, PRIMARY KEY(localpart,device_id,generation,algorithm,key_id));
CREATE INDEX one_time_keys_fifo ON one_time_keys(localpart,device_id,generation,algorithm,upload_pos,key_id);
CREATE TABLE fallback_keys(localpart TEXT NOT NULL, device_id TEXT NOT NULL, generation INTEGER NOT NULL, algorithm TEXT NOT NULL, key_id TEXT NOT NULL, key_json TEXT NOT NULL, used INTEGER NOT NULL, PRIMARY KEY(localpart,device_id,generation,algorithm));
CREATE TABLE key_pool_updates(localpart TEXT NOT NULL, device_id TEXT NOT NULL, generation INTEGER NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(localpart,device_id,generation));
CREATE TABLE user_device_stream(localpart TEXT PRIMARY KEY NOT NULL, value INTEGER NOT NULL);
CREATE TABLE e2ee_changes(pos INTEGER PRIMARY KEY NOT NULL, localpart TEXT NOT NULL, device_id TEXT NOT NULL, generation INTEGER NOT NULL, stream_id INTEGER NOT NULL, payload TEXT NOT NULL);
`;

const INBOX_SQL = `
CREATE TABLE to_device_inbox(localpart TEXT NOT NULL, device_id TEXT NOT NULL, generation INTEGER NOT NULL, msg_pos INTEGER NOT NULL, source_id TEXT NOT NULL, event_json TEXT NOT NULL, PRIMARY KEY(localpart,device_id,generation,msg_pos), UNIQUE(localpart,device_id,generation,source_id));
CREATE TABLE to_device_transactions(localpart TEXT NOT NULL, device_id TEXT NOT NULL, generation INTEGER NOT NULL, event_type TEXT NOT NULL, txn_id TEXT NOT NULL, PRIMARY KEY(localpart,device_id,generation,event_type,txn_id));
CREATE TABLE sync_deliveries(localpart TEXT NOT NULL, device_id TEXT NOT NULL, generation INTEGER NOT NULL, token_hash TEXT NOT NULL, to_msg_pos INTEGER NOT NULL, PRIMARY KEY(localpart,device_id,generation,token_hash));
CREATE TABLE device_ack(localpart TEXT NOT NULL, device_id TEXT NOT NULL, generation INTEGER NOT NULL, msg_pos INTEGER NOT NULL, PRIMARY KEY(localpart,device_id,generation));
CREATE TABLE to_device_intents(source_id TEXT PRIMARY KEY NOT NULL, destination TEXT NOT NULL, payload TEXT NOT NULL);
`;

const TRANSPORT_SQL = `
ALTER TABLE to_device_intents ADD COLUMN sender TEXT NOT NULL DEFAULT '';
CREATE INDEX to_device_intents_sender ON to_device_intents(sender);
CREATE TABLE inbound_to_device(origin TEXT NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(origin,message_id));
`;

const INTENT_PROJECTION_SQL = `
ALTER TABLE to_device_intents ADD COLUMN projected INTEGER NOT NULL DEFAULT 0;
CREATE INDEX to_device_intents_projection ON to_device_intents(projected);
`;

const INTENT_DESTINATION_SQL = `
CREATE INDEX to_device_intents_destination ON to_device_intents(destination);
`;

const CROSS_SIGNING_SQL = `
CREATE TABLE cross_signing_keys(localpart TEXT NOT NULL, usage TEXT NOT NULL, key_id TEXT NOT NULL, key_json TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(localpart,usage));
CREATE INDEX cross_signing_ids ON cross_signing_keys(localpart,key_id);
`;

const KEY_SIGNATURES_SQL = `
CREATE TABLE key_signatures(signer_localpart TEXT NOT NULL, signer_user TEXT NOT NULL, signer_key TEXT NOT NULL, signer_basis TEXT NOT NULL, target_user TEXT NOT NULL, target_key TEXT NOT NULL, target_material TEXT NOT NULL, signature TEXT NOT NULL, PRIMARY KEY(signer_localpart,signer_key,target_user,target_key));
CREATE INDEX key_signatures_target ON key_signatures(target_user,target_key);
`;

const KEY_BACKUP_SQL = `
CREATE TABLE backup_versions(localpart TEXT NOT NULL, version_no INTEGER NOT NULL, algorithm TEXT NOT NULL, auth_data TEXT NOT NULL, etag INTEGER NOT NULL, deleted INTEGER NOT NULL, PRIMARY KEY(localpart,version_no));
CREATE INDEX backup_versions_current ON backup_versions(localpart,deleted,version_no);
CREATE TABLE backup_sessions(localpart TEXT NOT NULL, version_no INTEGER NOT NULL, room_id TEXT NOT NULL, session_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(localpart,version_no,room_id,session_id));
`;

export const TENANT_SCHEMA_SQL = `
CREATE TABLE tenant(
  server_name TEXT PRIMARY KEY NOT NULL,
  native_name TEXT NOT NULL,
  pubkey_b64 TEXT NOT NULL,
  privkey_enc TEXT NOT NULL,
  key_id TEXT NOT NULL,
  created_ms INTEGER NOT NULL
);

CREATE TABLE users(
  localpart TEXT PRIMARY KEY NOT NULL,
  display_name TEXT,
  avatar_url TEXT,
  deactivated INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE credentials(
  localpart TEXT PRIMARY KEY NOT NULL REFERENCES users(localpart),
  kind TEXT NOT NULL,
  hash TEXT NOT NULL,
  salt TEXT,
  params TEXT
);

CREATE TABLE devices(
  device_id TEXT NOT NULL,
  localpart TEXT NOT NULL REFERENCES users(localpart),
  generation INTEGER NOT NULL,
  display_name TEXT,
  PRIMARY KEY(localpart, device_id)
);
CREATE INDEX devices_localpart ON devices(localpart);

-- token is the hex sha-256 of the presented token; the plain token only
-- ever leaves the server at issue time.
CREATE TABLE access_tokens(
  token TEXT PRIMARY KEY NOT NULL,
  localpart TEXT NOT NULL REFERENCES users(localpart),
  device_id TEXT,
  generation INTEGER,
  expires_ms INTEGER
);
CREATE INDEX access_tokens_localpart ON access_tokens(localpart);
CREATE INDEX access_tokens_device ON access_tokens(localpart, device_id, generation);

CREATE TABLE refresh_tokens(
  token TEXT PRIMARY KEY NOT NULL,
  localpart TEXT NOT NULL,
  device_id TEXT,
  generation INTEGER,
  access_token TEXT NOT NULL REFERENCES access_tokens(token),
  next_token TEXT
);
CREATE INDEX refresh_tokens_access ON refresh_tokens(access_token);
CREATE INDEX refresh_tokens_next ON refresh_tokens(next_token);

CREATE TABLE uia_sessions(
  session TEXT PRIMARY KEY NOT NULL,
  flows TEXT NOT NULL,
  completed TEXT NOT NULL DEFAULT '[]',
  created_ms INTEGER NOT NULL
);

-- Per-tenant counters (the old account_data_seq): the account-data and
-- push-rule streams both stamp from 'account_data'. Advanced inside the
-- same tenant transaction as the write it stamps.
CREATE TABLE counters(
  name TEXT PRIMARY KEY NOT NULL,
  value INTEGER NOT NULL
);

CREATE TABLE account_data(
  localpart TEXT NOT NULL REFERENCES users(localpart),
  room_id TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL,
  content TEXT NOT NULL,
  seq INTEGER,
  PRIMARY KEY(localpart, room_id, type)
);

CREATE TABLE push_rules(
  localpart TEXT NOT NULL REFERENCES users(localpart),
  scope TEXT NOT NULL,
  kind TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  priority INTEGER NOT NULL,
  actions TEXT NOT NULL,
  conditions TEXT,
  pattern TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0,
  seq INTEGER,
  PRIMARY KEY(localpart, scope, kind, rule_id)
);
-- migrateRoomRules looks up (kind, rule_id) across all localparts.
CREATE INDEX push_rules_kind ON push_rules(kind, rule_id);

CREATE TABLE push_rules_stream(
  localpart TEXT PRIMARY KEY NOT NULL REFERENCES users(localpart),
  seq INTEGER
);

CREATE TABLE pushers(
  localpart TEXT NOT NULL REFERENCES users(localpart),
  app_id TEXT NOT NULL,
  pushkey TEXT NOT NULL,
  kind TEXT NOT NULL,
  app_display_name TEXT NOT NULL,
  device_display_name TEXT NOT NULL,
  profile_tag TEXT,
  lang TEXT NOT NULL,
  data TEXT NOT NULL,
  access_token TEXT NOT NULL REFERENCES access_tokens(token),
  PRIMARY KEY(localpart, app_id, pushkey)
);
-- Token revocation and device deletion delete a token's pushers.
CREATE INDEX pushers_access_token ON pushers(access_token);

CREATE TABLE media(
  media_id TEXT PRIMARY KEY NOT NULL,
  localpart TEXT NOT NULL REFERENCES users(localpart),
  state TEXT NOT NULL,
  content_type TEXT,
  filename TEXT,
  size_bytes INTEGER,
  created_ms INTEGER NOT NULL,
  uploaded_ms INTEGER
);

CREATE TABLE filters(
  localpart TEXT NOT NULL REFERENCES users(localpart),
  filter_id TEXT NOT NULL,
  filter TEXT NOT NULL,
  PRIMARY KEY(localpart, filter_id)
);

CREATE TABLE transactions(
  localpart TEXT NOT NULL,
  device_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  endpoint TEXT NOT NULL,
  room_id TEXT NOT NULL,
  txn_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  pending_pdu TEXT,
  completed INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(localpart, device_id, generation, endpoint, txn_id)
);
CREATE INDEX transactions_event ON transactions(localpart, device_id, generation, room_id, event_id);
`;

// Durable account lifecycle source, including accounts already deactivated when
// upgrading. Projection acknowledges this stream only with its server effects.
const ACCOUNT_CHANGES_SQL = `
CREATE TABLE account_changes(pos INTEGER PRIMARY KEY NOT NULL, localpart TEXT NOT NULL, kind TEXT NOT NULL);
INSERT INTO account_changes SELECT rowid,localpart,'deactivated' FROM users WHERE deactivated=1;
INSERT INTO counters(name,value) SELECT 'account_changes',COALESCE(MAX(pos),0) FROM account_changes;
`;

const PUSHER_CHANGES_SQL = `
ALTER TABLE pushers ADD COLUMN incarnation TEXT NOT NULL DEFAULT '';
ALTER TABLE pushers ADD COLUMN added_ms INTEGER NOT NULL DEFAULT 0;
CREATE TABLE pusher_changes(pos INTEGER PRIMARY KEY NOT NULL,localpart TEXT NOT NULL,app_id TEXT NOT NULL,pushkey TEXT NOT NULL,incarnation TEXT NOT NULL,payload TEXT);
CREATE INDEX pushers_identity ON pushers(app_id,pushkey);
`;

const OPENID_SQL = `
CREATE TABLE openid_tokens(token_hash TEXT PRIMARY KEY NOT NULL, localpart TEXT NOT NULL REFERENCES users(localpart), expires_ms INTEGER NOT NULL);
CREATE INDEX openid_tokens_expiry ON openid_tokens(expires_ms);
CREATE INDEX openid_tokens_user ON openid_tokens(localpart);
`;

const PROFILE_SQL = `
CREATE TABLE profile_fields(localpart TEXT NOT NULL REFERENCES users(localpart), key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(localpart,key));
`;

const ERASURE_SQL =
  `CREATE TABLE erased_users(localpart TEXT PRIMARY KEY NOT NULL REFERENCES users(localpart), room_cuts TEXT NOT NULL);`;

const DELAYED_EVENTS_SQL = `
CREATE TABLE delayed_events(id TEXT PRIMARY KEY NOT NULL,localpart TEXT NOT NULL,room_id TEXT NOT NULL,type TEXT NOT NULL,state_key TEXT,content TEXT NOT NULL,delay_ms INTEGER NOT NULL,since_ms INTEGER NOT NULL,due_ms INTEGER NOT NULL,room_pos INTEGER NOT NULL,state_event TEXT,phase TEXT NOT NULL DEFAULT 'pending',event_id TEXT,pending_pdu TEXT,completed INTEGER NOT NULL DEFAULT 0);
CREATE INDEX delayed_events_due ON delayed_events(due_ms);
CREATE INDEX delayed_events_user ON delayed_events(localpart);
CREATE TABLE delayed_event_receipts(localpart TEXT NOT NULL,device_id TEXT NOT NULL,generation INTEGER NOT NULL,endpoint TEXT NOT NULL,txn_id TEXT NOT NULL,delay_id TEXT NOT NULL,PRIMARY KEY(localpart,device_id,generation,endpoint,txn_id));
`;

const DELAYED_RUNNABLE_INDEXES_SQL = `
CREATE INDEX delayed_events_runnable_due ON delayed_events(due_ms,id) WHERE phase IN ('pending','sending');
CREATE INDEX delayed_events_runnable_user ON delayed_events(localpart) WHERE phase IN ('pending','sending');
`;

const DELAYED_RETRY_SQL = `
ALTER TABLE delayed_events ADD COLUMN retry_ms INTEGER NOT NULL DEFAULT 0;
CREATE INDEX delayed_events_retry_due ON delayed_events(MAX(due_ms,retry_ms),id) WHERE phase IN ('pending','sending');
`;

const DELAYED_STICKY_SQL =
  'ALTER TABLE delayed_events ADD COLUMN sticky_duration_ms INTEGER;';

const PUBLIC_REPLICAS_SQL = `
CREATE TABLE public_user_replicas(localpart TEXT PRIMARY KEY NOT NULL REFERENCES users(localpart),source_cut INTEGER NOT NULL,snapshot_json TEXT NOT NULL);
`;

// Retained roots for leave/privacy reconciliation, independent of the server's
// account notification watermark. Later room imports must also honor tombstones.
const DEACTIVATION_WORK_SQL = `
CREATE TABLE deactivation_work(localpart TEXT PRIMARY KEY NOT NULL REFERENCES users(localpart),erase INTEGER NOT NULL);
INSERT INTO deactivation_work SELECT localpart,EXISTS(SELECT 1 FROM erased_users WHERE erased_users.localpart=users.localpart) FROM users WHERE deactivated=1;
`;

async function repairTenantCounterCeilings(conn: Conn): Promise<void> {
  // Preserve the audit's choice of the scoped allocator if present, otherwise
  // the legacy global allocator. Do not give legacy markers new scope owners.
  await repairCounterCeilings(
    conn,
    `
    SELECT 'account_data' AS name,MAX(seq) AS ceiling FROM account_data
    UNION ALL SELECT 'account_data',MAX(seq) FROM push_rules
    UNION ALL SELECT 'account_data',MAX(seq) FROM push_rules_stream
    UNION ALL SELECT 'account_changes',MAX(pos) FROM account_changes
    UNION ALL SELECT 'e2ee_changes',MAX(pos) FROM e2ee_changes
    UNION ALL SELECT 'pusher_changes',MAX(pos) FROM pusher_changes
    UNION ALL SELECT 'to_device',MAX(msg_pos) FROM to_device_inbox
    UNION ALL SELECT 'key_upload',MAX(upload_pos) FROM one_time_keys
    UNION ALL SELECT 'key_pools',MAX(seq) FROM key_pool_updates
    UNION ALL SELECT 'device_generation',MAX(generation) FROM devices
    UNION ALL SELECT 'cross_signing',MAX(revision) FROM cross_signing_keys
    UNION ALL SELECT 'projection_revision',MAX(projection_revision) FROM facade_link_applications
    UNION ALL SELECT 'projection_revision',value FROM counters WHERE name='facade_projection_legacy'
    UNION ALL SELECT COALESCE(scoped.name,'client_completion'),cut.revision
      FROM client_completion_cuts cut LEFT JOIN counters scoped
        ON scoped.name=json_array('client_completion',cut.localpart,cut.device_id,cut.generation,cut.room_id,cut.room_generation)
  `,
  );
}

export const tenantSchema: SchemaProvider = {
  version: 70,
  apply: schemaBatch(async (db) => {
    await db.exec(TENANT_SCHEMA_SQL);
    await db.exec(MEDIA_EXPORTS_SQL);
    await db.exec(MEDIA_COPIES_SQL);
    await db.exec(MEDIA_WANTS_SQL);
    await db.exec(RETAINED_MEDIA_SQL);
    await db.exec(RETAINED_DEVICE_WIRE_SQL);
    await db.exec(E2EE_SQL);
    await db.exec(RETAINED_KEY_CONSUMPTIONS_SQL);
    await db.exec(INBOX_SQL);
    await db.exec(TRANSPORT_SQL);
    await db.exec(INTENT_PROJECTION_SQL);
    await db.exec(INTENT_DESTINATION_SQL);
    await db.exec(CROSS_SIGNING_SQL);
    await db.exec(KEY_SIGNATURES_SQL);
    await db.exec(KEY_BACKUP_SQL);
    await db.exec(ACCOUNT_CHANGES_SQL);
    await db.exec(PUSHER_CHANGES_SQL);
    await db.exec(OPENID_SQL);
    await db.exec(PROFILE_SQL);
    await db.exec(ERASURE_SQL);
    await db.exec(BACKUP_ACCOUNTING_SQL);
    await db.exec(BACKUP_PUBLICATION_SQL);
    await db.exec(SLIDING_SYNC_SQL);
    await db.exec(DELAYED_EVENTS_SQL);
    await db.exec(DELAYED_RUNNABLE_INDEXES_SQL);
    await db.exec(DELAYED_RETRY_SQL);
    await db.exec(DELAYED_STICKY_SQL);
    await db.exec(PUBLIC_REPLICAS_SQL);
    await db.exec(OWNER_CONTROL_SQL);
    await db.exec(ACCOUNT_AUTH_SQL);
    await db.exec(SESSION_AUTHORITY_SQL);
    await db.exec(AUTHORITY_CREATION_EVIDENCE_SQL);
    await db.exec(UIA_BINDING_SQL);
    await db.exec(DEACTIVATION_WORK_SQL);
    await db.exec(PROFILE_FANOUT_SQL);
    await db.exec(ACCOUNT_AUTH_PUBLICATION_SQL);
    await db.exec(CLIENT_COMPLETION_SQL);
    await db.exec(KEY_CONSUMPTIONS_SQL);
    await db.exec(DEVICE_OPERATIONS_SQL);
    await db.exec(SIGNING_OPERATIONS_SQL);
    await db.exec(LINK_APPLICATIONS_SQL);
    await db.exec(LINK_APPLICATION_PROJECTION_SQL);
    await db.exec(SIGNATURE_OPERATIONS_SQL);
    await db.exec(KEY_BOOTSTRAP_SQL);
    await db.exec(DEVICE_CREATION_HISTORY_SQL);
    await db.exec(DEVICE_STREAM_SQL);
    await db.exec(DEVICE_CHECKPOINT_SQL);
    await db.exec(TO_DEVICE_ROUTING_SQL);
    await db.exec(TO_DEVICE_ADMISSION_POLICY_SQL);
    await db.exec(TO_DEVICE_ROUTE_LOOKUPS_SQL);
    await db.exec(TO_DEVICE_RETAINED_ROUTES_SQL);
    await db.exec(BACKUP_DELTA_SQL + BACKUP_DIGEST_SQL);
    await db.exec(TENANT_DEFERRED_RESULTS_SQL);
    await db.exec(FALLBACK_PUBLICATIONS_SQL);
    await db.exec(FALLBACK_CONFIRMATION_SQL);
    await db.exec(ROAMING_CUT_SQL);
    await db.exec(DEVICE_WIRE_RANGE_SQL);
    await db.exec(ROAMING_ACCESS_SQL);
    await db.exec(ROAMING_DEVICES_SQL);
    await db.exec(ROAMING_KEY_SHARES_SQL + FALLBACK_ROAMING_SQL);
    await db.exec(ROAMING_INBOX_SQL);
    await db.exec(ROAMING_RECEIPT_DELTA_SQL);
    await db.exec(ROAMING_KEY_STARTERS_SQL);
    await db.exec(LOGIN_TOKENS_SQL);
    await db.exec(TENANT_AUTHORITY_PEERS_SQL);
    await db.exec(ROAMING_KEY_PEER_SCOPES_SQL);
  }),
  migrations: {
    69: (conn) => conn.exec(ROAMING_KEY_PEER_SCOPES_SQL),
    68: (conn) => conn.exec(TENANT_AUTHORITY_PEERS_SQL),
    67: (conn) => conn.exec(DELAYED_STICKY_SQL),
    66: (conn) => conn.exec(LOGIN_TOKENS_SQL),
    65: (conn) => conn.exec(ROAMING_KEY_STARTERS_SQL),
    64: (conn) => conn.exec(ROAMING_RECEIPT_DELTA_SQL),
    63: (conn) => conn.exec(ROAMING_INBOX_SQL),
    62: (conn) => conn.exec(ROAMING_KEY_SHARES_SQL + FALLBACK_ROAMING_SQL),
    61: (conn) => conn.exec(ROAMING_DEVICES_SQL),
    60: (conn) => conn.exec(ROAMING_ACCESS_SQL),
    59: (conn) => conn.exec(TENANT_DEFERRED_RESULTS_SQL),
    58: (conn) => conn.exec(TO_DEVICE_RETAINED_ROUTES_SQL),
    57: (conn) => conn.exec(RETAINED_DEVICE_WIRE_SQL),
    56: (conn) => conn.exec(RETAINED_MEDIA_SQL),
    55: (conn) => conn.exec(RETAINED_KEY_CONSUMPTIONS_SQL),
    54: (conn) => conn.exec(AUTHORITY_CREATION_EVIDENCE_SQL),
    53: repairTenantCounterCeilings,
    52: (conn) => conn.exec(DEVICE_WIRE_RANGE_SQL),
    51: (conn) => conn.exec(ROAMING_CUT_SQL),
    50: (conn) => conn.exec(FALLBACK_CONFIRMATION_SQL),
    49: (conn) => conn.exec(FALLBACK_PUBLICATIONS_SQL),
    48: (conn) => conn.exec(BACKUP_DELTA_SQL + BACKUP_DIGEST_SQL),
    47: (conn) => conn.exec(MEDIA_WANTS_SQL),
    46: (conn) => conn.exec(MEDIA_COPIES_SQL),
    45: (conn) => conn.exec(MEDIA_EXPORTS_SQL),
    44: (conn) => conn.exec(BACKUP_PUBLICATION_SQL),
    43: (conn) => conn.exec(DELAYED_RETRY_SQL),
    42: (conn) => conn.exec(DELAYED_RUNNABLE_INDEXES_SQL),
    41: (conn) => conn.exec(LINK_APPLICATION_PROJECTION_SQL),
    40: (conn) => conn.exec(TO_DEVICE_ROUTE_LOOKUPS_SQL),
    39: (conn) => conn.exec(TO_DEVICE_ADMISSION_POLICY_SQL),
    38: (conn) => conn.exec(TO_DEVICE_ROUTING_SQL),
    37: (conn) => conn.exec(DEVICE_CHECKPOINT_SQL),
    36: (conn) => conn.exec(DEVICE_STREAM_SQL),
    35: (conn) => conn.exec(DEVICE_CREATION_HISTORY_SQL),
    34: (conn) => conn.exec(KEY_BOOTSTRAP_SQL),
    33: (conn) => conn.exec(SIGNATURE_OPERATIONS_SQL),
    32: (conn) => conn.exec(LINK_APPLICATIONS_SQL),
    31: (conn) => conn.exec(SIGNING_OPERATIONS_SQL),
    30: (conn) => conn.exec(DEVICE_OPERATIONS_SQL),
    29: (conn) => conn.exec(KEY_CONSUMPTIONS_SQL),
    28: (conn) => conn.exec(CLIENT_COMPLETION_SQL),
    27: (conn) => conn.exec(ACCOUNT_AUTH_PUBLICATION_SQL),
    26: (conn) => conn.exec(PROFILE_FANOUT_SQL),
    25: (conn) => conn.exec(DEACTIVATION_WORK_SQL),
    24: (conn) => conn.exec(UIA_BINDING_SQL),
    23: (conn) => conn.exec(SESSION_AUTHORITY_SQL),
    22: (conn) => conn.exec(ACCOUNT_AUTH_SQL),
    21: (conn) => conn.exec(OWNER_CONTROL_SQL),
    20: (conn) => conn.exec(PUBLIC_REPLICAS_SQL),
    19: (conn) => conn.exec(DELAYED_EVENTS_SQL),
    18: (conn) => conn.exec(SLIDING_SYNC_SQL),
    17: migrateBackupAccounting,
    16: (conn) => conn.exec(ERASURE_SQL),
    15: (conn) => conn.exec(PROFILE_SQL),
    14: (conn) => conn.exec(OPENID_SQL),
    13: async (conn) => {
      await conn.exec(PUSHER_CHANGES_SQL);
      for (const row of await conn.query('SELECT * FROM pushers')) {
        const incarnation = crypto.randomUUID();
        const added = Date.now();
        await conn.execute(
          'UPDATE pushers SET incarnation=?,added_ms=? WHERE localpart=? AND app_id=? AND pushkey=?',
          [incarnation, added, row.localpart, row.app_id, row.pushkey],
        );
        await recordPusherChange(
          conn,
          { ...row, incarnation, added_ms: added },
          false,
        );
      }
    },
    12: (conn) => conn.exec(ACCOUNT_CHANGES_SQL),
    11: (conn) => conn.exec(KEY_BACKUP_SQL),
    10: (conn) => conn.exec(KEY_SIGNATURES_SQL),
    9: (conn) => conn.exec(CROSS_SIGNING_SQL),
    8: (conn) => conn.exec(INTENT_DESTINATION_SQL),
    7: (conn) => conn.exec(INTENT_PROJECTION_SQL),
    6: async (conn) => {
      await conn.exec(TRANSPORT_SQL);
      for (
        const row of await conn.query(
          'SELECT source_id,payload FROM to_device_intents',
        )
      ) {
        const { sender } = JSON.parse(String(row.payload));
        await conn.execute(
          'UPDATE to_device_intents SET sender=? WHERE source_id=?',
          [sender, row.source_id],
        );
      }
    },
    5: (conn) => conn.exec(INBOX_SQL),
    4: (conn) => conn.exec(E2EE_SQL),
    3: async (conn) => {
      await conn.exec(`
        ALTER TABLE devices RENAME TO devices_v3;
        DROP INDEX devices_localpart;
        CREATE TABLE devices(
          device_id TEXT NOT NULL,
          localpart TEXT NOT NULL REFERENCES users(localpart),
          generation INTEGER NOT NULL,
          display_name TEXT,
          PRIMARY KEY(localpart, device_id)
        );
        INSERT INTO devices SELECT device_id, localpart, 1, display_name FROM devices_v3;
        DROP TABLE devices_v3;
        CREATE INDEX devices_localpart ON devices(localpart);
        INSERT INTO counters(name, value) VALUES('device_generation', 1);
        ALTER TABLE access_tokens ADD COLUMN generation INTEGER;
        ALTER TABLE refresh_tokens ADD COLUMN generation INTEGER;
        UPDATE access_tokens SET generation = 1 WHERE EXISTS(
          SELECT 1 FROM devices WHERE devices.localpart = access_tokens.localpart AND devices.device_id = access_tokens.device_id
        );
        UPDATE refresh_tokens SET generation = 1 WHERE EXISTS(
          SELECT 1 FROM devices WHERE devices.localpart = refresh_tokens.localpart AND devices.device_id = refresh_tokens.device_id
        );
        DROP INDEX access_tokens_device;
        CREATE INDEX access_tokens_device ON access_tokens(localpart, device_id, generation);
        ALTER TABLE transactions RENAME TO transactions_v3;
        DROP INDEX transactions_event;
        CREATE TABLE transactions(
          localpart TEXT NOT NULL, device_id TEXT NOT NULL, generation INTEGER NOT NULL,
          endpoint TEXT NOT NULL, room_id TEXT NOT NULL, txn_id TEXT NOT NULL, event_id TEXT NOT NULL,
          pending_pdu TEXT, completed INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY(localpart, device_id, generation, endpoint, txn_id)
        );
        INSERT INTO transactions SELECT d.localpart, t.device_id, d.generation,
          t.endpoint, t.room_id, t.txn_id, t.event_id, t.pending_pdu, t.completed
          FROM transactions_v3 t JOIN devices d ON d.device_id = t.device_id;
        CREATE INDEX transactions_event ON transactions(localpart, device_id, generation, room_id, event_id);
      `);
      // Keep v3 receipts as a read-only archive: deleted devices have no
      // provable owner. Never attribute those receipts to a new incarnation.
    },
  },
};
