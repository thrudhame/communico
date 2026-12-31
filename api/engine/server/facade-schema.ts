// Server-owned protocol continuity. Payloads do not expire with federation_txns.
export const FACADE_LEGACY_RECORDS_SQL = `
CREATE TABLE facade_records(peer TEXT NOT NULL,direction TEXT NOT NULL,source TEXT NOT NULL,incarnation TEXT NOT NULL,stream TEXT NOT NULL,sequence INTEGER NOT NULL,operation_id TEXT NOT NULL,hash TEXT NOT NULL,record_json TEXT NOT NULL,bytes INTEGER NOT NULL,result_json TEXT,PRIMARY KEY(peer,direction,source,incarnation,stream,sequence),UNIQUE(peer,direction,source,incarnation,operation_id));
CREATE INDEX facade_records_pending ON facade_records(peer,direction,source,incarnation,stream,sequence);
`;

export const FACADE_JOURNAL_SQL = `
CREATE TABLE facade_node(singleton INTEGER PRIMARY KEY NOT NULL CHECK(singleton=1),server_name TEXT NOT NULL,node_id TEXT NOT NULL,incarnation TEXT NOT NULL,key_id TEXT NOT NULL,public_key TEXT NOT NULL,private_key TEXT NOT NULL,created_ms INTEGER NOT NULL);
CREATE TABLE facade_streams(peer TEXT NOT NULL,direction TEXT NOT NULL CHECK(direction IN ('in','out')),source TEXT NOT NULL,incarnation TEXT NOT NULL,stream TEXT NOT NULL,received INTEGER NOT NULL DEFAULT 0,received_hash TEXT NOT NULL DEFAULT '',applied INTEGER NOT NULL DEFAULT 0,applied_hash TEXT NOT NULL DEFAULT '',PRIMARY KEY(peer,direction,source,incarnation,stream));
${FACADE_LEGACY_RECORDS_SQL}
CREATE TABLE facade_export_acks(peer TEXT NOT NULL,source TEXT NOT NULL,incarnation TEXT NOT NULL,stream TEXT NOT NULL,received INTEGER NOT NULL,received_hash TEXT NOT NULL,applied INTEGER NOT NULL,applied_hash TEXT NOT NULL,PRIMARY KEY(peer,source,incarnation,stream));
`;

const FACADE_RECORD_METADATA =
  `(id INTEGER PRIMARY KEY,peer TEXT NOT NULL,direction TEXT NOT NULL,source TEXT NOT NULL,incarnation TEXT NOT NULL,stream TEXT NOT NULL,sequence INTEGER NOT NULL,operation_id TEXT NOT NULL,hash TEXT NOT NULL,bytes INTEGER NOT NULL,result_bytes INTEGER)`;

// Stage the narrow keys within the migration transaction. A table rename
// would also reserialize unrelated triggers in the native schema catalog.
export const FACADE_RECORD_PAYLOADS_SQL = `
CREATE TABLE facade_record_payloads(id INTEGER PRIMARY KEY,record_json TEXT NOT NULL,result_json TEXT);
CREATE TABLE facade_records_narrow${FACADE_RECORD_METADATA};
INSERT INTO facade_record_payloads(id,record_json,result_json)
  SELECT rowid,record_json,result_json FROM facade_records;
INSERT INTO facade_records_narrow(id,peer,direction,source,incarnation,stream,sequence,operation_id,hash,bytes,result_bytes)
  SELECT rowid,peer,direction,source,incarnation,stream,sequence,operation_id,hash,bytes,length(CAST(result_json AS BLOB)) FROM facade_records;
DROP TABLE facade_records;
CREATE TABLE facade_records${FACADE_RECORD_METADATA};
INSERT INTO facade_records SELECT * FROM facade_records_narrow;
DROP TABLE facade_records_narrow;
CREATE UNIQUE INDEX facade_records_sequence ON facade_records(peer,direction,source,incarnation,stream,sequence);
CREATE UNIQUE INDEX facade_records_operation ON facade_records(peer,direction,source,incarnation,operation_id);
`;

export const FACADE_PENDING_STATUS_SQL = `
ALTER TABLE facade_records ADD COLUMN affects_presence_status INTEGER NOT NULL DEFAULT 0;
UPDATE facade_records SET affects_presence_status=1 WHERE peer='home' AND direction='in' AND source='home'
  AND stream GLOB 'domain:*' AND id IN (
    SELECT id FROM facade_record_payloads
    WHERE json_extract(record_json,'$.payload.body.kind')='domain-bootstrap'
       OR json_extract(record_json,'$.payload.body.operation.kind')='presence-status'
  );
CREATE INDEX facade_records_pending_status ON facade_records(peer,direction,source,incarnation,stream,sequence)
  WHERE affects_presence_status=1;
`;

export const FACADE_PAIRING_SQL = `
CREATE TABLE facade_control(singleton INTEGER PRIMARY KEY NOT NULL CHECK(singleton=1),revision INTEGER NOT NULL);
INSERT INTO facade_control(singleton,revision) VALUES(1,0);
CREATE TABLE facade_pairings(id TEXT PRIMARY KEY NOT NULL,side TEXT NOT NULL CHECK(side IN ('home','facade')),node TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','granting','paired','revoked')),context_json TEXT NOT NULL,transcript_json TEXT,grant_json TEXT,receipt_json TEXT,revocation_json TEXT,revision INTEGER NOT NULL DEFAULT 0);
CREATE INDEX facade_pairings_node ON facade_pairings(node,state);
`;

export const RUNTIME_IDENTITY_SQL = `
CREATE TABLE runtime_identity(singleton INTEGER PRIMARY KEY NOT NULL CHECK(singleton=1),role TEXT NOT NULL CHECK(role IN ('home','facade')),server_name TEXT NOT NULL,node_id TEXT NOT NULL,initialized INTEGER NOT NULL CHECK(initialized IN (0,1)));
`;

export const FACADE_KEY_RETIREMENT_SQL = `
ALTER TABLE facade_pairings ADD COLUMN retired_ms INTEGER;
`;

export const FACADE_KEY_ROSTER_SQL = `
CREATE TABLE facade_key_roster(singleton INTEGER PRIMARY KEY NOT NULL CHECK(singleton=1),revision INTEGER NOT NULL,roster_json TEXT,last_home_ms INTEGER,document_json TEXT,issued_ms INTEGER);
INSERT INTO facade_key_roster(singleton,revision) VALUES(1,0);
`;

export const FACADE_SCOPES_SQL = `
CREATE TABLE facade_exports(peer TEXT NOT NULL,incarnation TEXT NOT NULL,scope TEXT NOT NULL,source_cut INTEGER NOT NULL,PRIMARY KEY(peer,incarnation,scope));
CREATE TABLE facade_scopes(incarnation TEXT NOT NULL,scope TEXT NOT NULL,source_cut INTEGER NOT NULL,ready INTEGER NOT NULL CHECK(ready IN (0,1)),pending_hash TEXT,PRIMARY KEY(incarnation,scope));
`;

export const FACADE_INGRESS_SQL = `
CREATE TABLE facade_ingress(origin TEXT NOT NULL,txn_id TEXT NOT NULL,input_hash TEXT NOT NULL,evidence_json TEXT NOT NULL,bytes INTEGER NOT NULL,pairing TEXT NOT NULL,revision INTEGER NOT NULL,source TEXT NOT NULL,incarnation TEXT NOT NULL,response_json TEXT,record_sequence INTEGER,record_hash TEXT,PRIMARY KEY(origin,txn_id));
CREATE TABLE facade_ingress_children(origin TEXT NOT NULL,txn_id TEXT NOT NULL,kind TEXT NOT NULL,child_key TEXT NOT NULL,result_json TEXT NOT NULL,PRIMARY KEY(origin,txn_id,kind,child_key));
CREATE TABLE facade_ingress_collisions(origin TEXT NOT NULL,txn_id TEXT NOT NULL,input_hash TEXT NOT NULL,evidence_json TEXT NOT NULL,PRIMARY KEY(origin,txn_id,input_hash));
`;

// Old pending admissions always retain their original F1-home expansion policy.
export const FACADE_INGRESS_PHASE_SQL = `
ALTER TABLE facade_ingress ADD COLUMN ingress_phase TEXT NOT NULL DEFAULT 'f1' CHECK(ingress_phase IN ('f1','f2'));
`;

export const FACADE_INGRESS_POLICY_SQL = `
ALTER TABLE facade_ingress ADD COLUMN policies_indexed INTEGER NOT NULL DEFAULT 0;
CREATE TABLE facade_ingress_edu_policy(origin TEXT NOT NULL,message_id TEXT NOT NULL,payload_hash TEXT NOT NULL,phase TEXT NOT NULL CHECK(phase IN ('f1','f2')),PRIMARY KEY(origin,message_id));
`;

export const PEER_OPERATIONS_SQL = `
CREATE TABLE facade_peer_operations(
  origin TEXT NOT NULL, incarnation TEXT NOT NULL, operation_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL, applied INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(origin,incarnation,operation_id)
);
`;

export const PEER_ROSTER_SQL = `
CREATE TABLE facade_peer_roster(
  singleton INTEGER PRIMARY KEY NOT NULL CHECK(singleton=1),
  revision INTEGER NOT NULL,
  roster_json TEXT NOT NULL,
  signature TEXT NOT NULL,
  updated_ms INTEGER NOT NULL
);
`;

export const INGRESS_PEERS_SQL = `
CREATE TABLE facade_ingress_peers(
  origin TEXT NOT NULL,
  txn_id TEXT NOT NULL,
  peer TEXT NOT NULL,
  pairing TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  revision INTEGER NOT NULL,
  ingress_phase TEXT NOT NULL CHECK(ingress_phase IN ('f1','f2')),
  PRIMARY KEY(origin, txn_id, peer, pairing)
);
`;

// No private bytes or certificate payload in the database. The live pointers
// resolve to digest-addressed files in the separately protected local store.
export const FACADE_TLS_SQL = `
CREATE TABLE facade_tls_state(server TEXT NOT NULL,node TEXT NOT NULL,pairing TEXT NOT NULL,incarnation TEXT NOT NULL,environment TEXT NOT NULL CHECK(environment IN ('production','staging')),grant_hash TEXT NOT NULL,revision INTEGER NOT NULL,latest_key INTEGER,pending_key INTEGER,installed_issue INTEGER,key_acked INTEGER,chain_acked INTEGER,PRIMARY KEY(server,node,pairing,incarnation,environment));
CREATE TABLE facade_tls_keys(server TEXT NOT NULL,node TEXT NOT NULL,pairing TEXT NOT NULL,incarnation TEXT NOT NULL,environment TEXT NOT NULL,generation INTEGER NOT NULL,key_id TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(server,node,pairing,incarnation,generation));
CREATE TABLE facade_tls_issues(server TEXT NOT NULL,node TEXT NOT NULL,pairing TEXT NOT NULL,incarnation TEXT NOT NULL,environment TEXT NOT NULL,issue INTEGER NOT NULL,generation INTEGER NOT NULL,chain_digest TEXT NOT NULL,acknowledged INTEGER NOT NULL DEFAULT 0 CHECK(acknowledged IN (0,1)),PRIMARY KEY(server,node,pairing,incarnation,issue));
`;

export const MANAGED_TLS_MULTI_SQL = `
ALTER TABLE facade_tls_state ADD COLUMN acme_thumbprint TEXT;
`;

export const FACADE_ACME_SQL = `
CREATE TABLE facade_acme_accounts(environment TEXT PRIMARY KEY CHECK(environment IN ('production','staging')), directory TEXT NOT NULL, key_digest TEXT NOT NULL, account_url TEXT, orders_url TEXT, retry_ms INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, problem TEXT, paused INTEGER NOT NULL DEFAULT 0);
CREATE TABLE facade_acme_bindings(pairing TEXT NOT NULL, environment TEXT NOT NULL, grant_hash TEXT NOT NULL, work_json TEXT NOT NULL, PRIMARY KEY(pairing,environment));
`;

export const AUTHORITY_GENERATION_SQL = `
CREATE TABLE facade_authority_generation(
  singleton INTEGER PRIMARY KEY NOT NULL CHECK(singleton=1),
  generation INTEGER NOT NULL,
  reconcile_pending INTEGER NOT NULL DEFAULT 0
);
INSERT INTO facade_authority_generation(singleton, generation, reconcile_pending) VALUES(1, 0, 0);
CREATE TABLE facade_peer_generations(pairing TEXT PRIMARY KEY NOT NULL,generation INTEGER NOT NULL,reconciled_after_restore INTEGER NOT NULL DEFAULT 1);
`;
