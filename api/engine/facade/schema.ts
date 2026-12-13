// Semantic operation/control storage shared by their owning server/tenant files.
// Neither importing a record nor possession of a replica grants write authority.
export const OWNER_CONTROL_SQL = `
CREATE TABLE facade_owner_controls(pairing TEXT NOT NULL,revision INTEGER NOT NULL,body_hash TEXT NOT NULL,signed_json TEXT NOT NULL,PRIMARY KEY(pairing,revision));
CREATE TABLE facade_owner_activation(pairing TEXT PRIMARY KEY NOT NULL,revision INTEGER NOT NULL,body_hash TEXT NOT NULL);
CREATE TABLE domain_operations(operation_id TEXT PRIMARY KEY NOT NULL,source TEXT NOT NULL,incarnation TEXT NOT NULL,stream TEXT NOT NULL,sequence INTEGER NOT NULL,semantic_key TEXT NOT NULL,kind TEXT NOT NULL,context_json TEXT NOT NULL,payload_hash TEXT NOT NULL,payload_json TEXT NOT NULL,applied INTEGER NOT NULL DEFAULT 0,UNIQUE(source,incarnation,stream,sequence));
CREATE INDEX domain_operations_key ON domain_operations(semantic_key);
CREATE TABLE domain_frontiers(semantic_key TEXT NOT NULL,operation_id TEXT NOT NULL REFERENCES domain_operations(operation_id),PRIMARY KEY(semantic_key,operation_id));
CREATE TABLE domain_conflicts(semantic_key TEXT NOT NULL,operation_id TEXT NOT NULL REFERENCES domain_operations(operation_id),PRIMARY KEY(semantic_key,operation_id));
`;

export const PUBLICATION_DOMAIN_SQL = `
CREATE TABLE publication_domain(singleton INTEGER PRIMARY KEY CHECK(singleton=1),node TEXT NOT NULL,incarnation TEXT NOT NULL,domain TEXT NOT NULL);
`;

export const ROAMING_CUT_SQL = `
CREATE TABLE roaming_link_cuts(pairing TEXT NOT NULL,grant_revision INTEGER NOT NULL,localpart TEXT NOT NULL,source TEXT NOT NULL,sequence INTEGER NOT NULL,signed_json TEXT NOT NULL,record_hash TEXT,bootstrap_hash TEXT,PRIMARY KEY(pairing,grant_revision,localpart,source,sequence));
`;

export const ROAMING_ACCESS_SQL = `
CREATE TABLE roaming_access_cuts(pairing TEXT NOT NULL,grant_revision INTEGER NOT NULL,localpart TEXT NOT NULL,source TEXT NOT NULL,sequence INTEGER NOT NULL,signed_json TEXT NOT NULL,record_hash TEXT,bootstrap_hash TEXT,PRIMARY KEY(pairing,grant_revision,localpart,source,sequence));
CREATE TABLE roaming_access_marks(pairing TEXT NOT NULL,grant_revision INTEGER NOT NULL,localpart TEXT NOT NULL,digest TEXT NOT NULL,kind TEXT NOT NULL,PRIMARY KEY(pairing,grant_revision,localpart,digest,kind));
CREATE TABLE roaming_access_tokens(digest TEXT PRIMARY KEY NOT NULL,pairing TEXT NOT NULL,grant_revision INTEGER NOT NULL,localpart TEXT NOT NULL,source TEXT NOT NULL,incarnation TEXT NOT NULL,device_id TEXT NOT NULL,device_incarnation TEXT NOT NULL,expires_ms INTEGER);
`;
