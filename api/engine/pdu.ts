// api/engine/pdu.ts — the v11 Persistent Data Unit shape (F0).
// Event PDU shape shared by every consumer. event_id is DERIVED
// (eventIdFor over the redacted PDU) and never inside the hashed body.
// room_id is optional: a v12 m.room.create carries none (v12.md:98-101);
// every other event has one.
export interface Pdu {
  type: string;
  room_id?: string;
  sender: string;
  content: Record<string, unknown>;
  state_key?: string;
  prev_events: string[];
  auth_events: string[];
  depth: number;
  // Our authored PDUs carry this; received PDUs may omit it.
  origin?: string;
  origin_server_ts: number;
  hashes: { sha256: string };
  signatures: Record<string, Record<string, string>>;
  // ≤10 redaction events carry the target id top-level (pdu_v6.yaml
  // :27-30); v11+ moves it under content (v11.md:70-81).
  redacts?: string;
  msc4354_sticky?: { duration_ms: number };
  unsigned?: Record<string, unknown>;
  event_id?: string;
}
