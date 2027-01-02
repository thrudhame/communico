// api/engine/room/schema.ts - room schema v5 (design R1-R11): immutable
// events and their edges, mutable status, immutable state groups with
// bounded delta chains, event-state refs, publications, segments and
// positions, extremities, waits and the change log. The store owns the id
// row and the meta table; this provider owns everything else. `materialize`
// is the only writer of the state-group/publication/pointer tables (R7).
import type { SchemaProvider } from '#engine/store/create.ts';
import { rebuildTopology, TOPOLOGY_SQL } from './topology.ts';
import { REMOTE_BATCHES_SQL } from './remote-batches.ts';
import { EVENT_SIGNATURES_SQL } from './signatures.ts';
import { initializeCompletion } from './completion.ts';
import { MEMBERSHIP_RECEIPTS_SQL } from './membership-receipts.ts';
import { JOIN_OBSERVATIONS_SQL } from './join-observations.ts';
import {
  REPLICA_APPLICATIONS_SQL,
  REPLICA_RESULT_SQL,
} from './replica-applications.ts';
import { STAY_START_SQL } from './stay-proof.ts';
import { STICKY_EVENTS_SQL } from './sticky.ts';
import { migrateEvidenceWaits } from './migrate-evidence-waits.ts';

export const ROOM_SCHEMA_SQL = `
CREATE TABLE events(
  id TEXT PRIMARY KEY NOT NULL,
  pdu TEXT NOT NULL,
  type TEXT NOT NULL,
  state_key TEXT,
  sender TEXT NOT NULL,
  depth INTEGER NOT NULL,
  origin_ts INTEGER NOT NULL
);
CREATE INDEX events_type ON events(type, state_key);
CREATE INDEX events_sender ON events(sender);
CREATE INDEX events_depth ON events(depth);
CREATE INDEX events_origin_ts ON events(origin_ts);

CREATE TABLE event_status(
  event TEXT PRIMARY KEY NOT NULL REFERENCES events(id),
  standing TEXT NOT NULL,
  grounding TEXT NOT NULL,
  origin TEXT,
  received_ts INTEGER NOT NULL
);

CREATE TABLE prev_edges(
  event TEXT NOT NULL REFERENCES events(id),
  prev TEXT NOT NULL,
  ord INTEGER NOT NULL,
  PRIMARY KEY(event, prev)
);
CREATE INDEX prev_edges_reverse ON prev_edges(prev, event);

CREATE TABLE auth_edges(
  event TEXT NOT NULL REFERENCES events(id),
  auth TEXT NOT NULL,
  ord INTEGER NOT NULL,
  PRIMARY KEY(event, auth)
);
CREATE INDEX auth_edges_reverse ON auth_edges(auth, event);

CREATE TABLE state_groups(
  id INTEGER PRIMARY KEY,
  parent INTEGER REFERENCES state_groups(id),
  depth INTEGER NOT NULL,
  fingerprint TEXT NOT NULL UNIQUE
);

CREATE TABLE state_entries(
  grp INTEGER NOT NULL REFERENCES state_groups(id),
  type TEXT NOT NULL,
  state_key TEXT NOT NULL,
  event TEXT,
  PRIMARY KEY(grp, type, state_key)
);

CREATE TABLE event_state(
  event TEXT PRIMARY KEY NOT NULL REFERENCES events(id),
  before_group INTEGER REFERENCES state_groups(id),
  after_group INTEGER REFERENCES state_groups(id),
  provenance TEXT NOT NULL,
  CHECK(provenance IN ('dag', 'imported', 'none')),
  CHECK((before_group IS NULL) = (provenance = 'none')),
  CHECK((before_group IS NULL) = (after_group IS NULL))
);

CREATE TABLE segments(
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  prev INTEGER REFERENCES segments(id),
  opened_by TEXT REFERENCES events(id),
  opening_group INTEGER REFERENCES state_groups(id),
  current_group INTEGER REFERENCES state_groups(id),
  status TEXT NOT NULL
);

CREATE TABLE positions(
  segment INTEGER NOT NULL REFERENCES segments(id),
  offset INTEGER NOT NULL,
  event TEXT NOT NULL REFERENCES events(id),
  PRIMARY KEY(segment, offset)
);
CREATE UNIQUE INDEX positions_event ON positions(event);

CREATE TABLE extremities(
  stay INTEGER NOT NULL REFERENCES segments(id),
  event TEXT NOT NULL REFERENCES events(id),
  PRIMARY KEY(stay, event)
);

CREATE TABLE waits(
  missing TEXT NOT NULL,
  waiting TEXT NOT NULL,
  kind TEXT NOT NULL,
  since INTEGER NOT NULL,
  expires INTEGER,
  state TEXT NOT NULL,
  PRIMARY KEY(missing, waiting, kind)
);
CREATE INDEX waits_waiting ON waits(waiting);
CREATE INDEX waits_expires ON waits(expires);

CREATE TABLE changes(
  pos INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  event TEXT,
  data TEXT NOT NULL
);

CREATE TABLE publications(
  stay INTEGER NOT NULL REFERENCES segments(id),
  change_pos INTEGER NOT NULL REFERENCES changes(pos),
  grp INTEGER NOT NULL REFERENCES state_groups(id),
  PRIMARY KEY(stay, change_pos)
);
`;

const CHANGE_INDEX_SQL = `
CREATE INDEX changes_event ON changes(event, pos) WHERE kind IN ('event', 'transition');
CREATE INDEX changes_redaction_target ON changes(json_extract(data, '$.target'), pos) WHERE kind = 'redaction';
CREATE INDEX publications_change ON publications(change_pos, grp);
CREATE INDEX segments_opener ON segments(opened_by, id) WHERE kind = 'stay' AND opening_group IS NOT NULL;
`;

const PUBLICATION_KEYS_SQL = `
CREATE TABLE publication_keys(
  type TEXT NOT NULL,
  state_key TEXT NOT NULL,
  change_pos INTEGER NOT NULL REFERENCES changes(pos),
  event TEXT REFERENCES events(id),
  sender TEXT,
  PRIMARY KEY(type,state_key,change_pos)
);
`;

const ANNOTATION_INDEX_SQL = `
CREATE INDEX events_annotation_target ON events(
  json_extract(pdu, '$.content."m.relates_to".event_id'), sender, type,
  json_extract(pdu, '$.content."m.relates_to".key')
) WHERE json_extract(pdu, '$.content."m.relates_to".rel_type')='m.annotation';
`;

const WAIT_READY_SQL = `
CREATE INDEX waits_ready ON waits(state, since, waiting, missing, kind);
UPDATE waits SET state='ready' WHERE
  (kind='redaction' AND EXISTS(SELECT 1 FROM events WHERE id=waits.missing)) OR
  (kind='prev' AND EXISTS(SELECT 1 FROM event_status WHERE event=waits.missing AND grounding='grounded'));
`;

const HASH_REDACTION_SQL =
  'ALTER TABLE events ADD COLUMN hash_redacted INTEGER NOT NULL DEFAULT 0;';

const HOME_PDU_SQL = 'ALTER TABLE event_signatures ADD COLUMN home_pdu TEXT';
const ROAMING_APPLIED_SQL = `
CREATE TABLE roaming_room_applied(
  event TEXT PRIMARY KEY NOT NULL REFERENCES events(id),
  proof TEXT NOT NULL,
  home_incarnation TEXT NOT NULL,
  home_sequence INTEGER NOT NULL
);
`;

export const roomSchema: SchemaProvider = {
  version: 19,
  apply: async (db) => {
    await db.exec(
      ROOM_SCHEMA_SQL + TOPOLOGY_SQL + CHANGE_INDEX_SQL + PUBLICATION_KEYS_SQL +
        ANNOTATION_INDEX_SQL + REMOTE_BATCHES_SQL + WAIT_READY_SQL +
        EVENT_SIGNATURES_SQL + HASH_REDACTION_SQL + HOME_PDU_SQL + ';' +
        MEMBERSHIP_RECEIPTS_SQL + JOIN_OBSERVATIONS_SQL +
        REPLICA_APPLICATIONS_SQL + REPLICA_RESULT_SQL + STAY_START_SQL +
        ROAMING_APPLIED_SQL + STICKY_EVENTS_SQL,
    );
    await db.tx(initializeCompletion, { mode: 'deferred' });
  },
  migrations: {
    18: migrateEvidenceWaits,
    17: (conn) => conn.exec(STICKY_EVENTS_SQL),
    16: (conn) => conn.exec(ROAMING_APPLIED_SQL),
    15: (conn) => conn.exec(STAY_START_SQL),
    14: (conn) => conn.exec(REPLICA_RESULT_SQL),
    13: (conn) => conn.exec(REPLICA_APPLICATIONS_SQL),
    12: (conn) => conn.exec(JOIN_OBSERVATIONS_SQL),
    11: (conn) => conn.exec(MEMBERSHIP_RECEIPTS_SQL),
    10: (conn) => conn.exec(HOME_PDU_SQL),
    9: (conn) => conn.exec(HASH_REDACTION_SQL),
    8: (conn) => conn.exec(EVENT_SIGNATURES_SQL),
    7: initializeCompletion,
    6: (conn) => conn.exec(WAIT_READY_SQL),
    5: (conn) => conn.exec(REMOTE_BATCHES_SQL),
    4: async (conn) => {
      await conn.exec(ANNOTATION_INDEX_SQL);
    },
    1: async (conn) => {
      await conn.exec(TOPOLOGY_SQL);
      await rebuildTopology(conn);
    },
    2: async (conn) => {
      await conn.exec(CHANGE_INDEX_SQL);
    },
    3: async (conn) => {
      // Released v3 rooms have no delayed commands. New scheduling captures
      // its cut after this upgrade, so only future publications are needed.
      await conn.exec(PUBLICATION_KEYS_SQL);
    },
  },
};
