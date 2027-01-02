// Home-owned truth. Keep this outside the portable Worker import graph.
export const COMMONS_REFUSAL_SQL = `
ALTER TABLE commons_jobs ADD COLUMN refused_attempt INTEGER;
ALTER TABLE commons_jobs ADD COLUMN resume_attempt INTEGER;
`;

export const COMMONS_HOME_SQL = `
ALTER TABLE outbox ADD COLUMN capacity_bytes INTEGER;
ALTER TABLE outbox ADD COLUMN commons_incarnation TEXT;
ALTER TABLE outbox ADD COLUMN commons_missing_data INTEGER;
CREATE TABLE commons_binding(singleton INTEGER PRIMARY KEY CHECK(singleton=1),home TEXT NOT NULL,origin TEXT NOT NULL,generation TEXT NOT NULL,certificate TEXT NOT NULL,publication_head INTEGER NOT NULL DEFAULT 0,received INTEGER NOT NULL DEFAULT 0,applied INTEGER NOT NULL DEFAULT 0,acknowledged INTEGER NOT NULL DEFAULT 0);
CREATE TABLE commons_destinations(destination TEXT PRIMARY KEY NOT NULL);
CREATE TABLE commons_selections(destination TEXT PRIMARY KEY NOT NULL,txn_id TEXT NOT NULL,body_digest TEXT NOT NULL,pdu_rows TEXT NOT NULL,edu_sources TEXT NOT NULL,digest TEXT NOT NULL,prepared_digest TEXT);
CREATE TABLE commons_publications(revision INTEGER PRIMARY KEY NOT NULL,publication TEXT NOT NULL,digest TEXT NOT NULL,room_generations TEXT NOT NULL,state TEXT NOT NULL);
CREATE TABLE commons_jobs(destination TEXT NOT NULL,txn_id TEXT NOT NULL,generation TEXT NOT NULL,job TEXT NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,result TEXT,diagnostic TEXT,PRIMARY KEY(destination,txn_id));
CREATE INDEX commons_jobs_action ON commons_jobs(state,destination,txn_id);
CREATE TABLE commons_incoming(position INTEGER PRIMARY KEY NOT NULL,generation TEXT NOT NULL,origin TEXT NOT NULL,txn_id TEXT NOT NULL,input_hash TEXT NOT NULL,replay_identity TEXT NOT NULL,revision INTEGER NOT NULL,obligation TEXT,state TEXT NOT NULL,UNIQUE(origin,txn_id));
CREATE TABLE commons_children(position INTEGER NOT NULL,child TEXT NOT NULL,operation TEXT NOT NULL,generation INTEGER NOT NULL,indexes TEXT NOT NULL,result TEXT,state TEXT NOT NULL,PRIMARY KEY(position,child));
CREATE TABLE commons_retired_rows(destination TEXT NOT NULL,txn_id TEXT NOT NULL,room TEXT NOT NULL,pos INTEGER NOT NULL,event TEXT NOT NULL,added_ms INTEGER NOT NULL,room_generation TEXT NOT NULL,incarnation TEXT NOT NULL,PRIMARY KEY(destination,txn_id,room,pos,event,added_ms,incarnation));
CREATE TABLE commons_retired_rooms(room TEXT NOT NULL,generation TEXT NOT NULL,PRIMARY KEY(room,generation));
CREATE TABLE commons_delivery_status(destination TEXT PRIMARY KEY NOT NULL,status TEXT NOT NULL);
`;
