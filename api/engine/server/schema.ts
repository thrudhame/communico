// api/engine/server/schema.ts — server schema v1 (design row 1, R12,
// requirements §7.2): the derived tables the projection maintains (rooms
// registry, event_index, feed, memberships, relations, search, redactions)
// and the server-owned truth it never rebuilds (outbox, peer_status,
// receipts, presence, aliases, directory, visibility, forgotten, counters),
// plus the federation tables of doltgres:db/server/schema.sql re-expressed
// for SQLite (schema only — their logic is 4c). The old sequences
// (presence_seq, receipt_seq) become rows in `counters`, advanced inside
// the transaction they stamp (no sequences). The store owns the id row,
// the meta table and the watermarks; this provider owns everything else.
import { schemaBatch, type SchemaProvider } from '#engine/store/create.ts';
import type { Conn } from '#engine/store/db.ts';
import { repairCounterCeilings } from '#engine/store/counter-repair.ts';
import type { DeviceDelta } from '#engine/e2ee-remote.ts';
import { classifyDeviceDelta } from './remote-device-effect.ts';
import {
  COMMONS_HOME_SQL,
  COMMONS_REFUSAL_SQL,
} from '#engine/commons-home/schema.ts';
import {
  DIRECTORY_RANK_SQL,
  initDirectoryRankState,
} from './directory-rank.ts';
import { FEDERATION_POLICY_SQL } from '#engine/federation/policy.ts';
import { KEY_DECISIONS_SQL } from '#engine/federation/key-decisions.ts';
import {
  EGRESS_NEVER_GRANTED_SQL,
  FACADE_EGRESS_SQL,
} from '#engine/facade/egress.ts';
import { FALLBACK_RESTORE_CUT_SQL } from '#engine/facade/journal.ts';
import {
  KEY_RETIREMENT_KIND_SQL,
  RESTORE_KEY_RETIREMENT_SQL,
} from '#engine/facade/pairing.ts';
import {
  OWNER_CONTROL_SQL,
  PUBLICATION_DOMAIN_SQL,
} from '#engine/facade/schema.ts';
import { RECOVERY_SQL } from '#engine/server/recovery.ts';
import {
  allowLocalRestoreEntries,
  ARCHIVE_RESTORE_LOG_SQL,
  RESTORE_BINDINGS_SQL,
  RESTORE_INHERITED_BINDINGS_SQL,
  RESTORE_LOG_SQL,
  RESTORE_SEAL_SQL,
  RETIRED_SESSION_DIGESTS_SQL,
} from '#engine/facade/restore-log.ts';
import {
  EGRESS_CONTROL_HEAD_SQL,
  EGRESS_CUSTODY_CUT_SQL,
  EGRESS_CUSTODY_PUBLICATION_SQL,
} from '#engine/facade/egress-custody.ts';
import { RESTORE_EDU_COVERAGE_SQL } from './restore-edu-coverage.ts';
import { SLIDING_SYNC_SQL } from '#engine/tenant/sliding-sync.ts';
import { LOCAL_FILTERS_SQL } from '#engine/facade/local-filters.ts';
import { DEFERRED_RESULTS_SQL } from '#engine/facade/deferred-results.ts';
import { MEMBERSHIP_OPERATIONS_SQL } from '#engine/server/prejoin.ts';
import {
  migratePrejoinJobs,
  PREJOIN_JOBS_SQL,
} from '#engine/server/prejoin-jobs.ts';
import {
  RECEIPT_ADMISSION_SQL,
  RECEIPT_GRAPH_SQL,
} from '#engine/server/receipt-frontier.ts';
import {
  AUTHORITY_GENERATION_SQL,
  FACADE_ACME_SQL,
  FACADE_INGRESS_PHASE_SQL,
  FACADE_INGRESS_POLICY_SQL,
  FACADE_INGRESS_SQL,
  FACADE_JOURNAL_SQL,
  FACADE_KEY_RETIREMENT_SQL,
  FACADE_KEY_ROSTER_SQL,
  FACADE_PAIRING_SQL,
  FACADE_PENDING_STATUS_SQL,
  FACADE_RECORD_PAYLOADS_SQL,
  FACADE_SCOPES_SQL,
  FACADE_TLS_SQL,
  INGRESS_PEERS_SQL,
  MANAGED_TLS_MULTI_SQL,
  PEER_OPERATIONS_SQL,
  PEER_ROSTER_SQL,
  RUNTIME_IDENTITY_SQL,
} from './facade-schema.ts';

const OUTBOUND_INVITES_SQL = `
CREATE TABLE federation_invite_attempts(room_id TEXT NOT NULL,sender TEXT NOT NULL,target TEXT NOT NULL,event_id TEXT NOT NULL UNIQUE,destination TEXT NOT NULL,request_json TEXT NOT NULL,response_json TEXT,status TEXT NOT NULL,added_ms INTEGER NOT NULL,PRIMARY KEY(room_id,sender,target));
CREATE INDEX federation_invite_attempts_destination ON federation_invite_attempts(destination,status,added_ms);
`;

const REPORT_IDENTITY_SQL = `
ALTER TABLE reports ADD COLUMN report_id TEXT;
CREATE UNIQUE INDEX reports_identity ON reports(report_id);
`;

const INVITE_DISPATCH_SQL = `
ALTER TABLE federation_invite_attempts ADD COLUMN may_have_applied INTEGER NOT NULL DEFAULT 0 CHECK(may_have_applied IN (0,1));
-- Older outstanding attempts did not retain dispatch certainty. Preserve their
-- exact replay obligation rather than treating a later refusal as proof.
UPDATE federation_invite_attempts SET may_have_applied=1;
`;

const DEVICE_CHANGES_SQL = `
CREATE TABLE device_changes(seq INTEGER PRIMARY KEY NOT NULL, source TEXT NOT NULL, source_pos INTEGER NOT NULL, subject TEXT NOT NULL, device_id TEXT NOT NULL, generation INTEGER NOT NULL, stream_id INTEGER NOT NULL, payload TEXT NOT NULL, UNIQUE(source,source_pos));
CREATE INDEX device_changes_subject ON device_changes(subject,seq);
`;

const DEVICE_TRACKING_SQL = `
CREATE TABLE e2ee_rooms(room TEXT PRIMARY KEY NOT NULL, encrypted INTEGER NOT NULL, encryption_event TEXT, publication_pos INTEGER NOT NULL);
CREATE TABLE e2ee_room_members(room TEXT NOT NULL, user TEXT NOT NULL, PRIMARY KEY(room,user));
CREATE INDEX e2ee_room_members_user ON e2ee_room_members(user,room);
CREATE TABLE device_tracking(observer TEXT NOT NULL, subject TEXT NOT NULL, scope TEXT NOT NULL, start_seq INTEGER NOT NULL, end_seq INTEGER, PRIMARY KEY(observer,subject,scope,start_seq));
CREATE INDEX device_tracking_subject ON device_tracking(subject,scope,end_seq);
CREATE TABLE device_notices(seq INTEGER NOT NULL, observer TEXT NOT NULL, subject TEXT NOT NULL, scope TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY(seq,observer,subject,scope));
CREATE INDEX device_notices_observer ON device_notices(observer,scope,seq);
`;

const RELIABLE_DELIVERY_SQL = `
CREATE TABLE edu_outbox(source TEXT NOT NULL, destination TEXT NOT NULL, edu_type TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(source,destination));
CREATE INDEX edu_outbox_pending ON edu_outbox(destination,state);
CREATE TABLE federation_batches(destination TEXT PRIMARY KEY NOT NULL, txn_id TEXT NOT NULL, body TEXT NOT NULL, pdu_rows TEXT NOT NULL, edu_sources TEXT NOT NULL);
`;

const DELIVERY_FIFO_SQL = `
ALTER TABLE edu_outbox ADD COLUMN enqueue_pos INTEGER NOT NULL DEFAULT 0;
UPDATE edu_outbox SET enqueue_pos=rowid;
INSERT INTO counters(name,value) SELECT 'reliable-edus',COALESCE(MAX(enqueue_pos),0) FROM edu_outbox;
CREATE INDEX edu_outbox_fifo ON edu_outbox(destination,state,enqueue_pos);
CREATE INDEX edu_outbox_completed ON edu_outbox(state,source);
`;

const REMOTE_DEVICES_SQL = `
CREATE TABLE remote_device_users(user_id TEXT PRIMARY KEY NOT NULL, anchor TEXT, stale INTEGER NOT NULL, revision INTEGER NOT NULL, retry_at INTEGER NOT NULL, failures INTEGER NOT NULL, pending TEXT NOT NULL, seen TEXT NOT NULL);
CREATE INDEX remote_device_users_due ON remote_device_users(stale,retry_at);
CREATE TABLE remote_device_keys(user_id TEXT NOT NULL, device_id TEXT NOT NULL, key_json TEXT NOT NULL, PRIMARY KEY(user_id,device_id));
`;

const DEVICE_SUBSCRIPTIONS_SQL = `
CREATE TABLE device_subscriptions(subject TEXT NOT NULL, destination TEXT NOT NULL, active INTEGER NOT NULL, epoch INTEGER NOT NULL, queued_stream INTEGER NOT NULL, sent_stream INTEGER, PRIMARY KEY(subject,destination));
`;

const DEVICE_PUBLICATIONS_SQL = `
CREATE TABLE device_publications(subject TEXT NOT NULL,destination TEXT NOT NULL,epoch INTEGER NOT NULL,stream_id INTEGER NOT NULL,source TEXT NOT NULL,content TEXT NOT NULL,sent INTEGER NOT NULL,PRIMARY KEY(source,destination));
CREATE UNIQUE INDEX device_publications_identity ON device_publications(subject,destination,epoch,stream_id) WHERE epoch>0;
CREATE TABLE device_publication_predecessors(subject TEXT NOT NULL,destination TEXT NOT NULL,epoch INTEGER NOT NULL,stream_id INTEGER NOT NULL,previous_id INTEGER NOT NULL,PRIMARY KEY(subject,destination,epoch,stream_id,previous_id));
CREATE INDEX device_publication_successors ON device_publication_predecessors(subject,destination,epoch,previous_id);
CREATE TABLE device_publication_frontier(subject TEXT NOT NULL,destination TEXT NOT NULL,epoch INTEGER NOT NULL,stream_id INTEGER NOT NULL,PRIMARY KEY(subject,destination,epoch,stream_id));
`;

export const SERVER_SCHEMA_SQL = `
-- Derived (S11/S12): rebuilt only by roll-forward replaying the rooms'
-- change logs, keyed by (room, pos) so a replay changes nothing.

CREATE TABLE rooms(
  room_id TEXT PRIMARY KEY NOT NULL,
  file_key TEXT NOT NULL,
  created_ms INTEGER NOT NULL
);

CREATE TABLE event_index(
  event TEXT PRIMARY KEY NOT NULL,
  room TEXT NOT NULL,
  pos INTEGER NOT NULL,
  standing TEXT NOT NULL,
  grounding TEXT NOT NULL,
  reason TEXT,
  rule TEXT,
  origin TEXT,
  seq INTEGER,
  UNIQUE(room, pos)
);
CREATE INDEX event_index_room ON event_index(room, seq);

CREATE TABLE feed(
  seq INTEGER PRIMARY KEY NOT NULL,
  room TEXT NOT NULL,
  pos INTEGER NOT NULL,
  event TEXT NOT NULL,
  stay INTEGER NOT NULL,
  UNIQUE(room, pos)
);
CREATE INDEX feed_room ON feed(room, seq);

CREATE TABLE memberships(
  user TEXT NOT NULL,
  room TEXT NOT NULL,
  membership TEXT NOT NULL,
  event TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY(user, room)
);
CREATE INDEX memberships_room ON memberships(room);

CREATE TABLE redactions(
  target TEXT PRIMARY KEY NOT NULL,
  room TEXT NOT NULL,
  event TEXT NOT NULL,
  pos INTEGER NOT NULL
);

CREATE TABLE relations(
  event TEXT PRIMARY KEY NOT NULL,
  relates_to TEXT NOT NULL,
  rel_type TEXT,
  room TEXT NOT NULL,
  seq INTEGER NOT NULL
);
CREATE INDEX relations_parent ON relations(room, relates_to, seq);

CREATE TABLE search(
  event TEXT PRIMARY KEY NOT NULL,
  room TEXT NOT NULL,
  seq INTEGER NOT NULL,
  key TEXT NOT NULL,
  sender TEXT NOT NULL,
  origin_ts INTEGER NOT NULL,
  body_lower TEXT NOT NULL
);
CREATE INDEX search_room ON search(room, key, seq);

-- Server-owned truth (S13/S14): written by their owners, never by the
-- projection. The outbox's UNIQUE(room, pos, destination) keeps a
-- replayed delivery intent from minting a second row — and the
-- projection never touches state/attempts/next_attempt_ms.

CREATE TABLE outbox(
  room TEXT NOT NULL,
  pos INTEGER NOT NULL,
  destination TEXT NOT NULL,
  event TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_ms INTEGER NOT NULL DEFAULT 0,
  added_ms INTEGER NOT NULL,
  PRIMARY KEY(room, pos, destination)
);
CREATE INDEX outbox_due ON outbox(destination, state, next_attempt_ms);

CREATE TABLE peer_status(
  destination TEXT PRIMARY KEY NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  attempts_total INTEGER NOT NULL DEFAULT 0,
  failures_total INTEGER NOT NULL DEFAULT 0,
  unreachable_since_ms INTEGER,
  next_attempt_ms INTEGER NOT NULL DEFAULT 0,
  last_attempt_ms INTEGER,
  last_success_ms INTEGER,
  last_inbound_ms INTEGER,
  last_error TEXT
);

CREATE TABLE receipts(
  room_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  receipt_type TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT '',
  event_id TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY(room_id, user_id, receipt_type, thread_id)
);

CREATE TABLE presence(
  user_id TEXT PRIMARY KEY NOT NULL,
  presence TEXT NOT NULL,
  status_msg TEXT,
  last_active_ms INTEGER NOT NULL,
  seq INTEGER NOT NULL
);

CREATE TABLE aliases(
  alias TEXT PRIMARY KEY NOT NULL,
  room_id TEXT NOT NULL,
  creator TEXT
);

-- The operator's purge marker (old room_directory.purgeable_ms): set
-- when every local user has forgotten the room; the registry row in
-- rooms is the file routing, not this truth.
CREATE TABLE directory(
  room_id TEXT PRIMARY KEY NOT NULL,
  purgeable_ms INTEGER
);

CREATE TABLE visibility(
  room_id TEXT PRIMARY KEY NOT NULL,
  visibility TEXT NOT NULL
);

CREATE TABLE forgotten(
  user TEXT NOT NULL,
  room TEXT NOT NULL,
  PRIMARY KEY(user, room)
);

-- The presence and receipts streams' counters (the old presence_seq /
-- receipt_seq sequences), advanced inside the stamping transaction.
CREATE TABLE counters(
  name TEXT PRIMARY KEY NOT NULL,
  value INTEGER NOT NULL
);

-- Federation (schema only; the logic is 4c) — doltgres shapes with
-- SQLite types: bigserial → INTEGER, boolean → INTEGER 0/1, jsonb → TEXT.

CREATE TABLE federation_txns(
  origin TEXT NOT NULL,
  txn_id TEXT NOT NULL,
  received_ms INTEGER NOT NULL,
  response TEXT NOT NULL,
  PRIMARY KEY(origin, txn_id)
);

CREATE TABLE federation_peers(
  name TEXT PRIMARY KEY NOT NULL,
  host TEXT,
  port INTEGER,
  trust TEXT NOT NULL,
  pin_spki_sha256 TEXT,
  added_ms INTEGER NOT NULL,
  added_by TEXT NOT NULL,
  note TEXT
);

CREATE TABLE federation_blocks(
  pattern TEXT PRIMARY KEY NOT NULL,
  added_ms INTEGER NOT NULL,
  note TEXT
);

CREATE TABLE federation_pending(
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  verified INTEGER NOT NULL,
  first_ms INTEGER NOT NULL,
  last_ms INTEGER NOT NULL,
  count INTEGER NOT NULL,
  detail TEXT,
  PRIMARY KEY(name, kind)
);

CREATE TABLE federation_invites(
  room_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  room_version TEXT NOT NULL,
  event_json TEXT NOT NULL,
  invite_room_state TEXT NOT NULL,
  origin TEXT NOT NULL,
  received_ms INTEGER NOT NULL,
  status TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY(room_id, user_id)
);

CREATE TABLE server_keys(
  server_name TEXT NOT NULL,
  key_id TEXT NOT NULL,
  pubkey_b64 TEXT NOT NULL,
  valid_until_ts INTEGER NOT NULL,
  fetched_ms INTEGER NOT NULL,
  expired_ts INTEGER,
  PRIMARY KEY(server_name, key_id)
);

CREATE TABLE server_key_docs(
  server_name TEXT PRIMARY KEY NOT NULL,
  key_json TEXT NOT NULL,
  fetched_ms INTEGER NOT NULL,
  via TEXT NOT NULL
);

CREATE TABLE server_key_changes(
  server_name TEXT NOT NULL,
  seen_ms INTEGER NOT NULL,
  old_keys TEXT NOT NULL,
  new_keys TEXT NOT NULL,
  status TEXT NOT NULL,
  acknowledged_old INTEGER NOT NULL,
  candidate_json TEXT,
  PRIMARY KEY(server_name, seen_ms)
);
`;

const DEVICE_RECOVERY_SQL = `
CREATE TABLE device_recovery_requests(user_id TEXT PRIMARY KEY NOT NULL);
INSERT INTO device_recovery_requests SELECT user_id FROM remote_device_users WHERE pending!='[]' OR failures>0 OR anchor IS NOT NULL;
`;

const PUBLIC_SIGNING_SQL = `
CREATE TABLE public_signing_keys(subject TEXT PRIMARY KEY NOT NULL, source_pos INTEGER NOT NULL, payload TEXT NOT NULL);
`;
const REMOTE_SIGNING_SQL = `
CREATE TABLE remote_signing_keys(user_id TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL);
`;
const JOIN_ATTEMPTS_SQL = `
CREATE TABLE federation_join_attempts(room_id TEXT NOT NULL, user_id TEXT NOT NULL, event_id TEXT NOT NULL, room_version TEXT NOT NULL, destination TEXT NOT NULL, added_ms INTEGER NOT NULL, leave_json TEXT, PRIMARY KEY(room_id,user_id));
CREATE INDEX federation_join_attempts_destination ON federation_join_attempts(destination,added_ms);
`;

const NOTIFICATIONS_SQL = `
CREATE TABLE push_evaluations(tenant TEXT NOT NULL, user TEXT NOT NULL, event TEXT NOT NULL, room TEXT NOT NULL, event_seq INTEGER NOT NULL, source TEXT NOT NULL, source_pos INTEGER NOT NULL, rule_revision INTEGER NOT NULL, ignore_revision INTEGER NOT NULL, version INTEGER NOT NULL, rule_id TEXT, rule_kind TEXT, PRIMARY KEY(tenant,user,event));
CREATE TABLE notifications(seq INTEGER PRIMARY KEY NOT NULL, tenant TEXT NOT NULL, user TEXT NOT NULL, event TEXT NOT NULL, room TEXT NOT NULL, event_seq INTEGER NOT NULL, thread TEXT NOT NULL, actions TEXT NOT NULL, highlight INTEGER NOT NULL, created_ms INTEGER NOT NULL, read_ms INTEGER, withdrawn INTEGER NOT NULL DEFAULT 0, UNIQUE(tenant,user,event));
CREATE INDEX notifications_user_room ON notifications(user,room,thread,event_seq);
CREATE TABLE notification_counts(user TEXT NOT NULL, room TEXT NOT NULL, thread TEXT NOT NULL, unread INTEGER NOT NULL CHECK(unread>=0), highlight INTEGER NOT NULL CHECK(highlight>=0 AND highlight<=unread), PRIMARY KEY(user,room,thread));
CREATE TABLE notification_horizons(user TEXT NOT NULL, room TEXT NOT NULL, scope TEXT NOT NULL, event_seq INTEGER NOT NULL, PRIMARY KEY(user,room,scope));
CREATE TABLE notification_receipt_refs(user TEXT NOT NULL, room TEXT NOT NULL, scope TEXT NOT NULL, event TEXT NOT NULL, PRIMARY KEY(user,room,scope,event));
CREATE TABLE notification_changes(seq INTEGER PRIMARY KEY NOT NULL, user TEXT NOT NULL, room TEXT NOT NULL, thread TEXT NOT NULL);
CREATE INDEX notification_changes_user ON notification_changes(user,seq);
`;

// Relation identity includes accepted history; a null seq never enters live
// relation listings. Keeping one edge owner lets receipt and count classifiers
// traverse late historical parents without inventing live publication.
const HISTORY_RELATIONS_SQL = `
ALTER TABLE relations RENAME TO relations_live;
CREATE TABLE relations(event TEXT PRIMARY KEY NOT NULL, relates_to TEXT NOT NULL, rel_type TEXT, room TEXT NOT NULL, seq INTEGER);
INSERT INTO relations SELECT * FROM relations_live;
DROP TABLE relations_live;
CREATE INDEX relations_parent ON relations(room,relates_to,seq);
CREATE TABLE notification_own_events(room TEXT NOT NULL,event TEXT NOT NULL,user TEXT NOT NULL,event_seq INTEGER NOT NULL,PRIMARY KEY(room,event));
`;

const NOTIFICATION_LOOKUPS_SQL = `
CREATE INDEX notifications_event ON notifications(event,room);
CREATE INDEX notification_receipt_refs_event ON notification_receipt_refs(event,room);
`;

const NOTIFICATION_HISTORY_SQL = `
CREATE TABLE notification_history(seq INTEGER PRIMARY KEY NOT NULL,user TEXT NOT NULL,room TEXT NOT NULL,highlight INTEGER NOT NULL,read_ms INTEGER);
CREATE INDEX notification_history_user ON notification_history(user,seq);
CREATE INDEX notification_history_highlight ON notification_history(user,highlight,seq);
CREATE INDEX notification_history_room ON notification_history(room,seq);
CREATE INDEX notification_history_retention ON notification_history(read_ms,seq);
INSERT INTO notification_history SELECT seq,user,room,highlight,read_ms FROM notifications WHERE withdrawn=0;
`;

const PUSH_TARGETS_SQL = `
CREATE TABLE push_targets(tenant TEXT NOT NULL,user TEXT NOT NULL,app_id TEXT NOT NULL,pushkey TEXT NOT NULL,incarnation TEXT NOT NULL,payload TEXT NOT NULL,registered_seq INTEGER NOT NULL,state TEXT NOT NULL,PRIMARY KEY(tenant,user,app_id,pushkey));
CREATE UNIQUE INDEX push_targets_incarnation ON push_targets(incarnation);
CREATE INDEX push_targets_user ON push_targets(user);
CREATE TABLE push_rejections(tenant TEXT NOT NULL,user TEXT NOT NULL,app_id TEXT NOT NULL,pushkey TEXT NOT NULL,incarnation TEXT PRIMARY KEY NOT NULL);
CREATE INDEX push_rejections_tenant ON push_rejections(tenant);
`;

const PUSH_DELIVERY_SQL = `
CREATE TABLE push_delivery(incarnation TEXT NOT NULL,notification_seq INTEGER NOT NULL,user TEXT NOT NULL,room TEXT NOT NULL,event TEXT NOT NULL,created_ms INTEGER NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL,next_ms INTEGER NOT NULL,error TEXT,PRIMARY KEY(incarnation,notification_seq));
CREATE INDEX push_delivery_pending ON push_delivery(incarnation,state,notification_seq);
CREATE INDEX push_delivery_room ON push_delivery(room,state);
CREATE INDEX push_delivery_user ON push_delivery(user,state);
CREATE TABLE push_badges(incarnation TEXT PRIMARY KEY NOT NULL,user TEXT NOT NULL,revision INTEGER NOT NULL,sent_revision INTEGER NOT NULL,expired_revision INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL,next_ms INTEGER NOT NULL,created_ms INTEGER NOT NULL,error TEXT);
CREATE INDEX push_badges_user ON push_badges(user);
`;

const PREJOIN_SQL = `
ALTER TABLE federation_invites RENAME TO prejoin_memberships;
ALTER TABLE prejoin_memberships ADD COLUMN kind TEXT NOT NULL DEFAULT 'invite' CHECK(kind IN ('invite','knock'));
ALTER TABLE prejoin_memberships ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE prejoin_memberships ADD COLUMN candidates TEXT NOT NULL DEFAULT '[]';
ALTER TABLE prejoin_memberships ADD COLUMN leave_json TEXT;
ALTER TABLE prejoin_memberships ADD COLUMN expires_ms INTEGER;
CREATE INDEX prejoin_user ON prejoin_memberships(user_id,seq);
CREATE INDEX prejoin_pending ON prejoin_memberships(status,origin);
`;

const MEDIA_CACHE_SQL = `
CREATE TABLE media_cache(cache_key TEXT PRIMARY KEY NOT NULL,origin TEXT NOT NULL,media_id TEXT NOT NULL,variant TEXT NOT NULL,scope TEXT NOT NULL,blob TEXT UNIQUE NOT NULL,size INTEGER NOT NULL,content_type TEXT NOT NULL,filename TEXT,created_ms INTEGER NOT NULL,accessed_ms INTEGER NOT NULL,UNIQUE(origin,media_id,variant));
CREATE INDEX media_cache_lru ON media_cache(scope,accessed_ms);
`;

const REPORTS_SQL = `
CREATE TABLE reports(id INTEGER PRIMARY KEY NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('event','room','user')),reporter TEXT NOT NULL,room_id TEXT,event_id TEXT,user_id TEXT,reason TEXT,score INTEGER,received_ms INTEGER NOT NULL,resolved_ms INTEGER,resolution TEXT);
CREATE INDEX reports_status ON reports(resolved_ms,id);
CREATE INDEX reports_kind ON reports(kind,id);
`;

const RECEIPT_EXTREMITIES_SQL = `
ALTER TABLE receipts RENAME COLUMN event_id TO event_ids;
UPDATE receipts SET event_ids=json_array(event_ids);
`;

// Read advancement consumes only unread facts, including withdrawn ones. The
// covering thread order also serves grouped summaries without retained history.
const NOTIFICATIONS_UNREAD_SQL =
  'CREATE INDEX notifications_unread ON notifications(user,room,thread,event_seq,withdrawn,highlight) WHERE read_ms IS NULL';

// Event identity is shared by delivery, state admission, search and projection.
// A room/sequence index cannot serve these point lookups without scanning history.
const FEED_EVENT_SQL = 'CREATE INDEX feed_event ON feed(event)';
const OUTBOX_PENDING_SQL =
  "CREATE INDEX outbox_pending_destination ON outbox(destination) WHERE state='pending'";
const FEDERATION_TXNS_RECEIVED_SQL =
  'CREATE INDEX federation_txns_received ON federation_txns(received_ms)';

const LOCAL_PARTICIPATION_SQL = `
ALTER TABLE event_index ADD COLUMN local_join_user TEXT;
CREATE INDEX event_index_local_participation ON event_index(room,local_join_user) WHERE local_join_user IS NOT NULL;
`;

const NOTIFICATION_CONTEXT_SQL = `
ALTER TABLE push_evaluations ADD COLUMN operation_id TEXT;
ALTER TABLE push_evaluations ADD COLUMN native INTEGER NOT NULL DEFAULT 1;
CREATE TABLE notification_retired_users(user TEXT PRIMARY KEY NOT NULL);
CREATE INDEX notification_operations_event ON domain_operations(json_extract(payload_json,'$.room'),json_extract(payload_json,'$.event')) WHERE kind='notification';
`;

// Publication captures probe the input event/room sets, including references
// recorded against another room. Existing composite keys have other prefixes.
const PUBLICATION_CAPTURE_SQL = `
CREATE INDEX relations_target ON relations(relates_to);
CREATE INDEX notification_receipt_refs_room ON notification_receipt_refs(room,event);
CREATE INDEX push_evaluations_event ON push_evaluations(event);
CREATE INDEX notification_own_events_event ON notification_own_events(event);
CREATE INDEX notification_horizons_room ON notification_horizons(room);
`;

const ROOM_UPGRADES_SQL = `
CREATE TABLE room_upgrades(old_room_id TEXT PRIMARY KEY NOT NULL,user_id TEXT NOT NULL,replacement_room TEXT NOT NULL,plan_json TEXT NOT NULL,phase INTEGER NOT NULL DEFAULT 0 CHECK(phase BETWEEN 0 AND 4));
`;

const JOIN_REFUSAL_SQL =
  'ALTER TABLE federation_join_attempts ADD COLUMN remote_refused INTEGER NOT NULL DEFAULT 0 CHECK(remote_refused IN (0,1))';

const NOTIFICATION_ROOM_RETIREMENT_SQL =
  'CREATE TABLE notification_retired_rooms(room TEXT PRIMARY KEY NOT NULL)';

// Historical rows have no receipt evidence: do not mint fresh remote liveness
// at upgrade. New local writes explicitly store NULL; remote writes store the
// authenticated receipt time, retained across backup and cold reopen.
const PRESENCE_FRESHNESS_SQL = `
ALTER TABLE presence ADD COLUMN remote_received_ms INTEGER DEFAULT 0 CHECK(remote_received_ms IS NULL OR remote_received_ms>=0);
`;

const PRESENCE_OBSERVATIONS_SQL = `
CREATE TABLE presence_observations(user_id TEXT NOT NULL,node TEXT NOT NULL,incarnation TEXT NOT NULL,device_id TEXT NOT NULL,generation INTEGER NOT NULL CHECK(generation>=0),presence TEXT NOT NULL CHECK(presence IN ('online','unavailable','offline')),last_active_ms INTEGER NOT NULL,last_sync_ms INTEGER NOT NULL,PRIMARY KEY(user_id,node,incarnation,device_id));
`;

const FACADE_HOME_ADDRESSES_SQL = `
CREATE TABLE facade_home_addresses(address TEXT PRIMARY KEY NOT NULL);
`;

// Only ordinary updates have a dedup identity: resets may reuse a stream ID.
const REMOTE_DEVICE_PENDING_SQL = `
CREATE TABLE remote_device_pending(user_id TEXT NOT NULL,accepted_revision INTEGER NOT NULL,observed_revision INTEGER NOT NULL CHECK(observed_revision>=accepted_revision),stream TEXT,removed_device TEXT,delta TEXT NOT NULL,PRIMARY KEY(user_id,accepted_revision));
CREATE UNIQUE INDEX remote_device_pending_stream ON remote_device_pending(user_id,stream) WHERE stream IS NOT NULL;
CREATE INDEX remote_device_pending_removal ON remote_device_pending(user_id,removed_device) WHERE removed_device IS NOT NULL;
`;

async function migratePendingDeviceUpdates(conn: Conn): Promise<void> {
  await conn.exec(REMOTE_DEVICE_PENDING_SQL);
  for (let after = '';;) {
    const rows = await conn.query(
      "SELECT user_id,pending FROM remote_device_users WHERE user_id>? AND pending!='[]' ORDER BY user_id LIMIT 128",
      [after],
    );
    if (rows.length === 0) break;
    for (const row of rows) {
      const items: { revision: number; delta: DeviceDelta }[] = JSON.parse(
        String(row.pending),
      );
      for (const { revision, delta } of items) {
        if (delta.user !== row.user_id) {
          throw new Error('pending device update owner mismatch');
        }
        const effect = classifyDeviceDelta(delta);
        await conn.execute(
          'INSERT INTO remote_device_pending VALUES(?,?,?,?,?,?)',
          [
            delta.user,
            revision,
            revision,
            effect.kind === 'reset' ? null : delta.stream,
            effect.removedDevice,
            JSON.stringify(delta),
          ],
        );
      }
    }
    after = String(rows.at(-1)!.user_id);
  }
  await conn.exec('ALTER TABLE remote_device_users DROP COLUMN pending');
}

const REMOTE_DEVICE_STREAM_HISTORY_SQL = `
CREATE TABLE remote_device_stream_history(user_id TEXT NOT NULL,stream TEXT NOT NULL,observed INTEGER NOT NULL CHECK(observed IN (0,1)),superseded INTEGER NOT NULL CHECK(superseded IN (0,1)),PRIMARY KEY(user_id,stream));
`;

/** Replace replay payloads with durable invalidations and exact ID evidence. */
async function migrateDeviceSnapshotRecovery(conn: Conn): Promise<void> {
  await conn.exec(REMOTE_DEVICE_STREAM_HISTORY_SQL);
  await conn.exec(`
    INSERT INTO remote_device_stream_history
    SELECT user_id,stream,1,0 FROM remote_device_pending WHERE stream IS NOT NULL
    ON CONFLICT DO NOTHING;
    INSERT INTO remote_device_stream_history
    SELECT p.user_id,j.value,0,1 FROM remote_device_pending p, json_each(p.delta,'$.prev') j
    WHERE j.value!=p.stream
    ON CONFLICT(user_id,stream) DO UPDATE SET superseded=1;
    INSERT INTO remote_device_stream_history
    SELECT u.user_id,id.value,1,CASE WHEN history.key=0 THEN 1 ELSE 0 END
    FROM remote_device_users u, json_each(u.seen) history, json_each(history.value) id
    WHERE history.type='array' AND id.type='text'
    ON CONFLICT(user_id,stream) DO UPDATE SET observed=1,superseded=max(superseded,excluded.superseded);
    INSERT INTO remote_device_stream_history
    SELECT u.user_id,id.value,1,0 FROM remote_device_users u, json_each(u.seen) id
    WHERE id.type='text'
    ON CONFLICT(user_id,stream) DO UPDATE SET observed=1;
    UPDATE remote_device_users AS u SET seen=coalesce((
      SELECT json_group_array(value) FROM json_each(u.seen) WHERE type='text'
    ),'[]');
    UPDATE remote_device_users SET stale=1,revision=revision+1,retry_at=0
    WHERE user_id IN (SELECT user_id FROM remote_device_pending);
    INSERT INTO device_recovery_requests SELECT user_id FROM remote_device_pending WHERE 1 ON CONFLICT DO NOTHING;
    DROP TABLE remote_device_pending;
  `);
}

const REPLICA_STAGE_SQL =
  'ALTER TABLE facade_scopes ADD COLUMN pending_stage TEXT';

const ADMIN_SESSIONS_SQL = `
CREATE TABLE admin_sessions(
  id TEXT PRIMARY KEY NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  user_id TEXT NOT NULL,
  localpart TEXT NOT NULL,
  device_name TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  created_at_ms INTEGER NOT NULL,
  last_used_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
CREATE INDEX admin_sessions_user ON admin_sessions(user_id);
CREATE INDEX admin_sessions_expires ON admin_sessions(expires_at_ms);
`;

const ADMIN_WARNING_DISMISSALS_SQL = `
CREATE TABLE admin_warning_dismissals(
  user_id TEXT NOT NULL,
  warning_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  dismissed_at_ms INTEGER NOT NULL,
  PRIMARY KEY(user_id, warning_id)
);
`;

async function repairServerCounterCeilings(conn: Conn): Promise<void> {
  await repairCounterCeilings(
    conn,
    `
    SELECT 'events' AS name,MAX(seq) AS ceiling FROM feed
    UNION ALL SELECT 'events',MAX(seq) FROM event_index
    UNION ALL SELECT 'events',MAX(seq) FROM memberships
    UNION ALL SELECT 'events',MAX(seq) FROM prejoin_memberships
    UNION ALL SELECT 'devices',MAX(seq) FROM device_changes
    UNION ALL SELECT 'devices',MAX(seq) FROM device_notices
    UNION ALL SELECT 'notifications',MAX(seq) FROM notifications
    UNION ALL SELECT 'notifications',MAX(seq) FROM notification_changes
    UNION ALL SELECT 'presence',MAX(seq) FROM presence
    UNION ALL SELECT 'receipts',MAX(seq) FROM receipts
    UNION ALL SELECT 'reliable-edus',MAX(enqueue_pos) FROM edu_outbox
  `,
  );
}

export const serverSchema: SchemaProvider = {
  version: 93,
  apply: schemaBatch(async (db) => {
    await db.exec(SERVER_SCHEMA_SQL);
    await db.exec(DEVICE_CHANGES_SQL);
    await db.exec(DEVICE_TRACKING_SQL);
    await db.exec(RELIABLE_DELIVERY_SQL);
    await db.exec(DELIVERY_FIFO_SQL);
    await db.exec(REMOTE_DEVICES_SQL);
    await db.exec(DEVICE_SUBSCRIPTIONS_SQL);
    await db.exec(DEVICE_RECOVERY_SQL);
    await db.exec(PUBLIC_SIGNING_SQL);
    await db.exec(REMOTE_SIGNING_SQL);
    await db.exec(JOIN_ATTEMPTS_SQL);
    await db.exec(NOTIFICATIONS_SQL);
    await db.exec(HISTORY_RELATIONS_SQL);
    await db.exec(NOTIFICATION_LOOKUPS_SQL);
    await db.exec(NOTIFICATION_HISTORY_SQL);
    await db.exec(PUSH_TARGETS_SQL);
    await db.exec(PUSH_DELIVERY_SQL);
    await db.exec(PREJOIN_SQL);
    await db.exec(MEDIA_CACHE_SQL);
    await db.exec(REPORTS_SQL);
    await db.exec(REPORT_IDENTITY_SQL);
    await db.exec(
      'ALTER TABLE prejoin_memberships ADD COLUMN local_leave_json TEXT',
    );
    await db.exec(RECEIPT_EXTREMITIES_SQL);
    await db.exec(FACADE_JOURNAL_SQL);
    await db.exec(FACADE_RECORD_PAYLOADS_SQL);
    await db.exec(FACADE_PENDING_STATUS_SQL);
    await db.exec(FALLBACK_RESTORE_CUT_SQL);
    await db.exec(FACADE_PAIRING_SQL);
    await db.exec(RUNTIME_IDENTITY_SQL);
    await db.exec(RECOVERY_SQL);
    await db.exec(RESTORE_LOG_SQL);
    await db.exec(RESTORE_SEAL_SQL);
    await db.exec(SLIDING_SYNC_SQL);
    await db.exec(LOCAL_FILTERS_SQL);
    await db.exec(EGRESS_CUSTODY_CUT_SQL);
    await db.exec(EGRESS_CUSTODY_PUBLICATION_SQL);
    await db.exec(EGRESS_CONTROL_HEAD_SQL);
    await db.exec(RESTORE_EDU_COVERAGE_SQL);
    await db.exec(RESTORE_BINDINGS_SQL);
    await db.exec(RESTORE_INHERITED_BINDINGS_SQL);
    await db.exec(DEFERRED_RESULTS_SQL);
    await db.exec(FACADE_KEY_RETIREMENT_SQL);
    await db.exec(RESTORE_KEY_RETIREMENT_SQL);
    await db.exec(KEY_RETIREMENT_KIND_SQL);
    await db.exec(RETIRED_SESSION_DIGESTS_SQL);
    await db.exec(FACADE_KEY_ROSTER_SQL);
    await db.exec(FACADE_SCOPES_SQL);
    await db.exec(FEDERATION_POLICY_SQL);
    await db.exec(KEY_DECISIONS_SQL);
    await db.exec(FACADE_INGRESS_SQL);
    await db.exec(FACADE_EGRESS_SQL);
    await db.exec(EGRESS_NEVER_GRANTED_SQL);
    await db.exec(NOTIFICATIONS_UNREAD_SQL);
    await db.exec(OWNER_CONTROL_SQL);
    await db.exec(PUBLICATION_DOMAIN_SQL);
    await db.exec(FEED_EVENT_SQL);
    await db.exec(OUTBOX_PENDING_SQL);
    await db.exec(FEDERATION_TXNS_RECEIVED_SQL);
    await db.exec(RECEIPT_GRAPH_SQL);
    await db.exec(RECEIPT_ADMISSION_SQL);
    await db.exec(DEVICE_PUBLICATIONS_SQL);
    await db.exec(PUBLICATION_CAPTURE_SQL);
    await db.exec(FACADE_INGRESS_PHASE_SQL);
    await db.exec(FACADE_INGRESS_POLICY_SQL);
    await db.exec(PEER_ROSTER_SQL);
    await db.exec(PEER_OPERATIONS_SQL);
    await db.exec(INGRESS_PEERS_SQL);
    await db.exec(LOCAL_PARTICIPATION_SQL);
    await db.exec(
      'ALTER TABLE federation_join_attempts ADD COLUMN join_json TEXT',
    );
    await db.exec(OUTBOUND_INVITES_SQL);
    await db.exec(MEMBERSHIP_OPERATIONS_SQL);
    await db.exec(
      'ALTER TABLE prejoin_memberships ADD COLUMN source_binding TEXT',
    );
    await db.exec(PREJOIN_JOBS_SQL);
    await db.exec(JOIN_REFUSAL_SQL);
    await db.exec(INVITE_DISPATCH_SQL);
    await db.exec(NOTIFICATION_CONTEXT_SQL);
    await db.exec(ROOM_UPGRADES_SQL);
    await db.exec(NOTIFICATION_ROOM_RETIREMENT_SQL);
    await db.exec(PRESENCE_FRESHNESS_SQL);
    await db.exec(PRESENCE_OBSERVATIONS_SQL);
    await db.exec(DIRECTORY_RANK_SQL);
    await db.exec(FACADE_HOME_ADDRESSES_SQL);
    await db.exec(FACADE_TLS_SQL);
    await db.exec(MANAGED_TLS_MULTI_SQL);
    await db.exec(FACADE_ACME_SQL);
    await db.exec('ALTER TABLE remote_device_users DROP COLUMN pending');
    await db.exec(REMOTE_DEVICE_STREAM_HISTORY_SQL);
    await db.exec(REPLICA_STAGE_SQL);
    await db.exec(ADMIN_SESSIONS_SQL);
    await db.exec(ADMIN_WARNING_DISMISSALS_SQL);
    await db.exec(AUTHORITY_GENERATION_SQL);
    await db.exec(COMMONS_HOME_SQL);
    await db.exec(COMMONS_REFUSAL_SQL);
    await initDirectoryRankState(db, true);
  }),
  migrations: {
    92: (conn) => conn.exec(COMMONS_REFUSAL_SQL),
    91: (conn) => conn.exec(COMMONS_HOME_SQL),
    89: (conn) => conn.exec(AUTHORITY_GENERATION_SQL),
    90: (conn) => conn.exec(PEER_OPERATIONS_SQL),
    3: (conn) => conn.exec(DEVICE_CHANGES_SQL),
    4: (conn) => conn.exec(DEVICE_TRACKING_SQL),
    5: (conn) => conn.exec(RELIABLE_DELIVERY_SQL),
    6: (conn) => conn.exec(DELIVERY_FIFO_SQL),
    7: (conn) => conn.exec(REMOTE_DEVICES_SQL),
    8: (conn) => conn.exec(DEVICE_SUBSCRIPTIONS_SQL),
    9: (conn) => conn.exec(DEVICE_RECOVERY_SQL),
    10: (conn) => conn.exec(PUBLIC_SIGNING_SQL),
    11: (conn) => conn.exec(REMOTE_SIGNING_SQL),
    12: (conn) => conn.exec(JOIN_ATTEMPTS_SQL),
    13: (conn) => conn.exec(NOTIFICATIONS_SQL),
    14: (conn) => conn.exec(HISTORY_RELATIONS_SQL),
    15: (conn) => conn.exec(NOTIFICATION_LOOKUPS_SQL),
    16: (conn) => conn.exec(NOTIFICATION_HISTORY_SQL),
    17: (conn) => conn.exec(PUSH_TARGETS_SQL),
    18: (conn) => conn.exec(PUSH_DELIVERY_SQL),
    19: (conn) => conn.exec(PREJOIN_SQL),
    20: (conn) => conn.exec(MEDIA_CACHE_SQL),
    21: (conn) => conn.exec(REPORTS_SQL),
    22: (conn) =>
      conn.exec(
        'ALTER TABLE prejoin_memberships ADD COLUMN local_leave_json TEXT',
      ),
    23: (conn) => conn.exec(RECEIPT_EXTREMITIES_SQL),
    24: (conn) => conn.exec(FACADE_JOURNAL_SQL),
    25: (conn) => conn.exec(FACADE_PAIRING_SQL),
    26: (conn) => conn.exec(RUNTIME_IDENTITY_SQL),
    27: (conn) => conn.exec(RECOVERY_SQL),
    28: (conn) => conn.exec(FACADE_KEY_RETIREMENT_SQL),
    29: (conn) => conn.exec(FACADE_KEY_ROSTER_SQL),
    30: (conn) => conn.exec(FACADE_SCOPES_SQL),
    31: (conn) => conn.exec(FEDERATION_POLICY_SQL),
    32: (conn) => conn.exec(KEY_DECISIONS_SQL),
    33: (conn) => conn.exec(FACADE_INGRESS_SQL),
    34: (conn) => conn.exec(FACADE_EGRESS_SQL),
    35: (conn) => conn.exec(NOTIFICATIONS_UNREAD_SQL),
    36: async (conn) => {
      await conn.exec(OWNER_CONTROL_SQL);
      await conn.exec(PUBLICATION_DOMAIN_SQL);
    },
    37: (conn) => conn.exec(FEED_EVENT_SQL),
    38: (conn) => conn.exec(OUTBOX_PENDING_SQL),
    39: (conn) => conn.exec(FEDERATION_TXNS_RECEIVED_SQL),
    40: (conn) => conn.exec(RECEIPT_GRAPH_SQL),
    41: async (conn) => {
      await conn.exec(RECEIPT_ADMISSION_SQL);
      // This is a derived evidence index. Re-read held immutable events at
      // the existing cut, without replaying feed positions or local news.
      await conn.execute(
        "DELETE FROM watermarks WHERE source LIKE 'receipt-graph:%'",
      );
    },
    43: (conn) => conn.exec(PUBLICATION_CAPTURE_SQL),
    42: async (conn) => {
      await conn.exec(DEVICE_PUBLICATIONS_SQL);
      // The old scalar describes only the old serial chain's anchor. Preserve
      // frozen bytes and exact pending identities, without inventing their
      // lost subscription epochs or treating sent_stream as a global ACK.
      await conn.exec(`
INSERT INTO device_publication_frontier SELECT subject,destination,epoch,queued_stream FROM device_subscriptions;
INSERT INTO device_publications SELECT json_extract(payload,'$.user_id'),destination,0,json_extract(payload,'$.stream_id'),source,payload,0 FROM edu_outbox WHERE edu_type='m.device_list_update';
INSERT INTO device_publication_predecessors SELECT DISTINCT p.subject,p.destination,p.epoch,p.stream_id,j.value FROM device_publications p,json_each(p.content,'$.prev_id') j;
`);
    },
    44: (conn) => conn.exec(FACADE_INGRESS_PHASE_SQL),
    45: (conn) => conn.exec(FACADE_INGRESS_POLICY_SQL),
    46: (conn) => conn.exec(LOCAL_PARTICIPATION_SQL),
    47: (conn) =>
      conn.exec(
        'ALTER TABLE federation_join_attempts ADD COLUMN join_json TEXT',
      ),
    48: (conn) => conn.exec(OUTBOUND_INVITES_SQL),
    49: (conn) => conn.exec(MEMBERSHIP_OPERATIONS_SQL),
    50: (conn) =>
      conn.exec(
        'ALTER TABLE prejoin_memberships ADD COLUMN source_binding TEXT',
      ),
    51: async (conn) => {
      await conn.exec(PREJOIN_JOBS_SQL);
      await migratePrejoinJobs(conn);
    },
    52: (conn) => conn.exec(JOIN_REFUSAL_SQL),
    53: (conn) => conn.exec(INVITE_DISPATCH_SQL),
    54: (conn) => conn.exec(REPORT_IDENTITY_SQL),
    55: (conn) => conn.exec(NOTIFICATION_CONTEXT_SQL),
    56: (conn) => conn.exec(ROOM_UPGRADES_SQL),
    57: (conn) => conn.exec(NOTIFICATION_ROOM_RETIREMENT_SQL),
    58: (conn) => conn.exec(PRESENCE_FRESHNESS_SQL),
    59: (conn) => conn.exec(PRESENCE_OBSERVATIONS_SQL),
    60: async (conn) => {
      await conn.exec(DIRECTORY_RANK_SQL);
      await initDirectoryRankState(conn, false);
      await conn.execute(
        `INSERT INTO directory_rank_replica(pairing,source_cut,public_rooms)
        SELECT s.incarnation,v.source_cut,json_extract(r.record_json,'$.payload.view.publicRooms')
        FROM facade_streams s JOIN facade_scopes v ON v.incarnation=s.incarnation AND v.scope=s.stream
        JOIN facade_records r ON r.peer=s.peer AND r.direction=s.direction AND r.source=s.source AND r.incarnation=s.incarnation AND r.stream=s.stream AND r.sequence=s.applied
        WHERE s.peer='home' AND s.direction='in' AND s.source='home' AND s.stream='directory' AND v.ready=1`,
      );
    },
    61: (conn) => conn.exec(FACADE_HOME_ADDRESSES_SQL),
    62: (conn) => conn.exec(FALLBACK_RESTORE_CUT_SQL),
    63: (conn) => conn.exec(EGRESS_NEVER_GRANTED_SQL),
    64: (conn) => conn.exec(FACADE_TLS_SQL),
    65: (conn) => conn.exec(FACADE_ACME_SQL),
    66: migratePendingDeviceUpdates,
    67: migrateDeviceSnapshotRecovery,
    68: (conn) => conn.exec(REPLICA_STAGE_SQL),
    69: (conn) => conn.exec(FACADE_RECORD_PAYLOADS_SQL),
    70: (conn) => conn.exec(FACADE_PENDING_STATUS_SQL),
    71: repairServerCounterCeilings,
    72: (conn) => conn.exec(ARCHIVE_RESTORE_LOG_SQL),
    73: (conn) => conn.exec(RESTORE_BINDINGS_SQL),
    74: (conn) => conn.exec(EGRESS_CUSTODY_CUT_SQL),
    75: (conn) => conn.exec(RESTORE_EDU_COVERAGE_SQL),
    76: (conn) => conn.exec(DEFERRED_RESULTS_SQL),
    77: (conn) =>
      conn.exec(EGRESS_CUSTODY_PUBLICATION_SQL + EGRESS_CONTROL_HEAD_SQL),
    78: (conn) => conn.exec(RESTORE_INHERITED_BINDINGS_SQL),
    79: allowLocalRestoreEntries,
    80: (conn) => conn.exec(RESTORE_SEAL_SQL + RESTORE_KEY_RETIREMENT_SQL),
    81: (conn) => conn.exec(SLIDING_SYNC_SQL),
    82: (conn) => conn.exec(LOCAL_FILTERS_SQL),
    83: (conn) => conn.exec(KEY_RETIREMENT_KIND_SQL),
    84: (conn) => conn.exec(RETIRED_SESSION_DIGESTS_SQL),
    85: (conn) => conn.exec(ADMIN_SESSIONS_SQL),
    86: (conn) => conn.exec(ADMIN_WARNING_DISMISSALS_SQL),
    87: async (conn) => {
      await conn.exec(PEER_ROSTER_SQL);
      await conn.exec(INGRESS_PEERS_SQL);
    },
    88: (conn) => conn.exec(MANAGED_TLS_MULTI_SQL),
  },
};
