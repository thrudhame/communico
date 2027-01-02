// api/engine/room/migrate-evidence-waits.ts — room schema 18 -> 19 migration:
// reconstruct durable evidence-auth waits for provably incomplete rejected
// evidence from the recorded rule and immutable auth graph. Never infers
// verdicts, accepts a PDU, mutates status/refs/changes/receipt times or opens
// the room recursively.
import { redact } from '#engine/eventid.ts';
import type { Pdu } from '#engine/pdu.ts';
import { selectionPairs } from '#engine/rulebook/auth-rules.ts';
import { getRulebook, type Rulebook } from '#engine/rulebook/index.ts';
import { ruleId } from '#engine/rulebook/rule-ids.ts';
import type { Conn } from '#engine/store/db.ts';
import { declaredAuthIds } from './build.ts';
import { orderEventsDetailed } from './order.ts';
import { latestStay } from './segments.ts';
import { current as currentStateGroup, groupKey } from './state.ts';
import { AUTH_READY_SQL } from './waits.ts';

const CHUNK = 200;
const CHANGE_PAGE = 500;
const WALK_LIMIT = 100_000;

type HeldEvent = {
  id: string;
  pdu: Pdu;
  type: string;
  stateKey: string | null;
  sender: string;
  depth: number;
  originTs: number;
};

type HeldStatus = {
  standing: string;
  grounding: string;
  origin: string | null;
  receivedTs: number;
};

type DecisionRecord = {
  pos: number;
  kind: string;
  standing: string;
  grounding: string;
  reason: string | null;
  rule: string | null;
  origin: string | null;
  type: string | null;
  stateKey: string | null;
  sender: string | null;
  depth: number | null;
  originTs: number | null;
};

function validEventIdRef(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 2 &&
    value.startsWith('$') && !value.includes('\0') && !/\s/.test(value) &&
    new TextEncoder().encode(value).length <= 255;
}

function chunks<T>(items: readonly T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function parseDecision(
  pos: number,
  kind: string,
  raw: string,
): DecisionRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const data = parsed as Record<string, unknown>;
  if (
    typeof data.standing !== 'string' || typeof data.grounding !== 'string' ||
    typeof data.type !== 'string' || typeof data.sender !== 'string' ||
    typeof data.depth !== 'number' ||
    typeof data.origin_server_ts !== 'number' ||
    (data.state_key !== null && typeof data.state_key !== 'string') ||
    (data.reason !== null && data.reason !== undefined &&
      typeof data.reason !== 'string') ||
    (data.rule !== null && data.rule !== undefined &&
      typeof data.rule !== 'string') ||
    (data.origin !== null && data.origin !== undefined &&
      typeof data.origin !== 'string')
  ) {
    return null;
  }
  return {
    pos,
    kind,
    standing: data.standing,
    grounding: data.grounding,
    reason: typeof data.reason === 'string' ? data.reason : null,
    rule: typeof data.rule === 'string' ? data.rule : null,
    origin: typeof data.origin === 'string' ? data.origin : null,
    type: data.type,
    stateKey: data.state_key,
    sender: data.sender,
    depth: data.depth,
    originTs: data.origin_server_ts,
  };
}

function isPendingPlaceholder(d: DecisionRecord): boolean {
  return d.grounding === 'pending' && d.standing === 'rejected' &&
    d.reason === null && d.rule === null;
}

function isValidStructurally(
  id: string,
  event: HeldEvent,
  edges: readonly string[],
  heldEvents: ReadonlyMap<string, HeldEvent>,
  provenAbsent: ReadonlySet<string>,
  rulebook: Rulebook,
  createId: string,
  expectedRoomId: string,
): string[] | null {
  const { pdu } = event;
  const spec = rulebook.spec;
  if (pdu.type === 'm.room.create') return null;
  if (typeof pdu.room_id !== 'string' || pdu.room_id !== expectedRoomId) {
    return null;
  }
  if (spec.roomIdFromCreateEvent) {
    const derived = '$' + pdu.room_id.slice(1);
    if (derived !== createId || derived === id) return null;
  }
  if (!Array.isArray(pdu.auth_events) || pdu.auth_events.length === 0) {
    return null;
  }
  const rawAuth: string[] = [];
  const seenIds = new Set<string>();
  for (const ref of pdu.auth_events) {
    if (!validEventIdRef(ref) || ref === id || seenIds.has(ref)) return null;
    seenIds.add(ref);
    rawAuth.push(ref);
  }
  // Compare against retained ordered auth_edges after duplicate check.
  if (
    rawAuth.length !== edges.length ||
    rawAuth.some((ref, i) => edges[i] !== ref)
  ) {
    return null;
  }
  if (spec.createInAuthEvents && !seenIds.has(createId)) return null;
  const pairsRetained = selectionPairs(pdu, spec);
  let pairsRedacted: Set<string>;
  try {
    const redacted = redact(
      pdu as unknown as Record<string, unknown>,
      spec.identifier,
    ) as unknown as Pdu;
    pairsRedacted = selectionPairs(redacted, spec);
  } catch {
    return null;
  }
  if (
    rawAuth.length > pairsRetained.size || rawAuth.length > pairsRedacted.size
  ) {
    return null;
  }
  const seenPairs = new Set<string>();
  for (const depId of rawAuth) {
    const dep = heldEvents.get(depId);
    if (dep === undefined) {
      // Only a proven DB miss may be treated as absent. A node skipped by the
      // walk bound or a retained malformed row never proves absence.
      if (!provenAbsent.has(depId)) return null;
      continue;
    }
    const depPdu = dep.pdu;
    if (
      typeof depPdu.type !== 'string' || typeof depPdu.state_key !== 'string'
    ) {
      return null;
    }
    if (depPdu.type === 'm.room.create' && depId !== createId) return null;
    if (spec.authEventsSameRoom && depPdu.room_id !== pdu.room_id) return null;
    const key = depPdu.type + '\0' + depPdu.state_key;
    if (seenPairs.has(key)) return null;
    seenPairs.add(key);
    if (!pairsRetained.has(key) || !pairsRedacted.has(key)) return null;
  }
  return rawAuth;
}

export async function migrateEvidenceWaits(
  conn: Conn,
  opts: { walkLimit?: number } = {},
): Promise<void> {
  // 1. Early exit on rooms with no rejected stateless evidence.
  const candidateRows = await conn.query(
    `SELECT s.event, s.origin, s.received_ts
     FROM event_status s
     LEFT JOIN event_state st ON st.event = s.event
     WHERE s.grounding = 'evidence' AND s.standing = 'rejected'
       AND st.after_group IS NULL
     ORDER BY s.event`,
  );
  if (candidateRows.length === 0) return;

  // Read authoritative room version and accepted create from the latest stay.
  const stay = await latestStay(conn);
  if (stay === null) return;
  const group = await currentStateGroup(conn, stay.id);
  if (group === null) return;
  const createId = await groupKey(conn, group, 'm.room.create', '');
  if (createId === null) return;

  const createEvRows = await conn.query(
    'SELECT id, pdu, type FROM events WHERE id = ?',
    [createId],
  );
  const createStRows = await conn.query(
    'SELECT standing FROM event_status WHERE event = ?',
    [createId],
  );
  if (
    createEvRows.length === 0 || createStRows.length === 0 ||
    String(createEvRows[0].type) !== 'm.room.create' ||
    String(createStRows[0].standing) !== 'accepted'
  ) {
    return;
  }
  let createPdu: Pdu;
  try {
    const parsed = JSON.parse(String(createEvRows[0].pdu));
    if (
      parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
    ) {
      return;
    }
    createPdu = parsed as Pdu;
  } catch {
    return;
  }
  const version = createPdu.content?.room_version;
  if (typeof version !== 'string') return;
  let rulebook: Rulebook;
  try {
    rulebook = getRulebook(version);
  } catch {
    return;
  }
  const spec = rulebook.spec;
  const expectedRoomId = spec.roomIdFromCreateEvent
    ? '!' + createId.slice(1)
    : typeof createPdu.room_id === 'string'
    ? createPdu.room_id
    : null;
  if (expectedRoomId === null) return;

  // 2. Bounded iterative hydration of candidates and direct/transitive auth
  //    inputs: retained PDUs, statuses, state refs and ordered auth_edges.
  //    Distinguish a proven database miss (queried and absent from both events
  //    and event_status) from a node never read (walk bound) or a retained
  //    malformed row that failed decoding.
  const walkLimit = Math.max(1, opts.walkLimit ?? WALK_LIMIT);
  const candidateIds = new Set(candidateRows.map((row) => String(row.event)));
  const heldEvents = new Map<string, HeldEvent>();
  const heldStatuses = new Map<string, HeldStatus>();
  const hasStateAfter = new Set<string>();
  const heldEdges = new Map<string, string[]>();
  const queriedIds = new Set<string>();
  const malformedEvents = new Set<string>();
  const provenAbsent = new Set<string>();
  const queue = [...new Set([...candidateIds, createId])];
  const seen = new Set<string>(queue);
  for (let start = 0; start < queue.length && queriedIds.size < walkLimit;) {
    const remaining = walkLimit - queriedIds.size;
    const batch = queue.slice(start, start + Math.min(CHUNK, remaining));
    start += batch.length;
    if (batch.length === 0) break;
    const marks = batch.map(() => '?').join(',');
    const evRows = await conn.query(
      `SELECT id, pdu, type, state_key, sender, depth, origin_ts
       FROM events WHERE id IN (${marks})`,
      batch,
    );
    const stRows = await conn.query(
      `SELECT event, standing, grounding, origin, received_ts
       FROM event_status WHERE event IN (${marks})`,
      batch,
    );
    const refRows = await conn.query(
      `SELECT event FROM event_state
       WHERE event IN (${marks}) AND after_group IS NOT NULL`,
      batch,
    );
    const edgeRows = await conn.query(
      `SELECT event, auth FROM auth_edges
       WHERE event IN (${marks}) ORDER BY event, ord`,
      batch,
    );
    const evIds = new Set<string>();
    const stIds = new Set<string>();
    for (const row of refRows) hasStateAfter.add(String(row.event));
    for (const row of stRows) {
      const id = String(row.event);
      stIds.add(id);
      heldStatuses.set(id, {
        standing: String(row.standing),
        grounding: String(row.grounding),
        origin: row.origin === null ? null : String(row.origin),
        receivedTs: Number(row.received_ts),
      });
    }
    for (const row of edgeRows) {
      const evId = String(row.event);
      const list = heldEdges.get(evId) ?? [];
      list.push(String(row.auth));
      heldEdges.set(evId, list);
    }
    for (const row of evRows) {
      const id = String(row.id);
      evIds.add(id);
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(row.pdu));
      } catch {
        malformedEvents.add(id);
        continue;
      }
      if (
        parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
      ) {
        malformedEvents.add(id);
        continue;
      }
      const pdu = parsed as Pdu;
      const colType = String(row.type);
      const colStateKey = row.state_key === null ? null : String(row.state_key);
      const colSender = String(row.sender);
      const colDepth = Number(row.depth);
      const colOriginTs = Number(row.origin_ts);
      if (
        typeof pdu.type !== 'string' ||
        typeof pdu.sender !== 'string' ||
        typeof pdu.depth !== 'number' ||
        typeof pdu.origin_server_ts !== 'number' ||
        (pdu.state_key !== undefined && typeof pdu.state_key !== 'string') ||
        pdu.type !== colType ||
        (pdu.state_key ?? null) !== colStateKey ||
        pdu.sender !== colSender ||
        pdu.depth !== colDepth ||
        pdu.origin_server_ts !== colOriginTs
      ) {
        malformedEvents.add(id);
        continue;
      }
      heldEvents.set(id, {
        id,
        pdu,
        type: colType,
        stateKey: colStateKey,
        sender: colSender,
        depth: colDepth,
        originTs: colOriginTs,
      });
      if (pdu.type !== 'm.room.create') {
        const nextRefs = new Set<string>([
          ...(Array.isArray(pdu.auth_events)
            ? pdu.auth_events.filter(validEventIdRef)
            : []),
          ...(heldEdges.get(id) ?? []),
          ...declaredAuthIds(pdu, rulebook),
        ]);
        for (const ref of nextRefs) {
          if (!seen.has(ref) && seen.size < walkLimit) {
            seen.add(ref);
            queue.push(ref);
          }
        }
      }
    }
    for (const id of batch) {
      queriedIds.add(id);
      if (!evIds.has(id) && !stIds.has(id)) {
        provenAbsent.add(id);
      } else if (!heldEvents.has(id)) {
        malformedEvents.add(id);
      }
    }
  }

  // Collect all event, transition and history decisions for needed IDs in one
  // ordered paged scan of changes (changes_event omits history).
  const decisionsById = new Map<string, DecisionRecord[]>();
  const badProvenance = new Set<string>();
  let cursor = 0;
  while (true) {
    const page = await conn.query(
      `SELECT pos, kind, event, data FROM changes
       WHERE pos > ? AND kind IN ('event', 'transition', 'history')
       ORDER BY pos ASC LIMIT ?`,
      [cursor, CHANGE_PAGE],
    );
    if (page.length === 0) break;
    for (const row of page) {
      cursor = Number(row.pos);
      if (row.event === null) continue;
      const evId = String(row.event);
      if (!queriedIds.has(evId)) continue;
      const rec = parseDecision(cursor, String(row.kind), String(row.data));
      if (rec === null) {
        badProvenance.add(evId);
        continue;
      }
      const list = decisionsById.get(evId) ?? [];
      list.push(rec);
      decisionsById.set(evId, list);
    }
    if (page.length < CHANGE_PAGE) break;
  }

  // Verify provenance agreement with current status and first-writer identity.
  const provenanceOk = new Set<string>();
  for (const id of queriedIds) {
    if (badProvenance.has(id) || malformedEvents.has(id)) continue;
    const ev = heldEvents.get(id);
    const st = heldStatuses.get(id);
    const list = decisionsById.get(id);
    if (!ev || !st || !list || list.length === 0) continue;
    const latest = list[list.length - 1];
    if (
      latest.standing !== st.standing ||
      latest.grounding !== st.grounding ||
      latest.origin !== st.origin
    ) {
      continue;
    }
    let identityOk = true;
    for (const rec of list) {
      if (
        rec.type !== ev.type ||
        rec.stateKey !== ev.stateKey ||
        rec.sender !== ev.sender ||
        rec.depth !== ev.depth ||
        rec.originTs !== ev.originTs
      ) {
        identityOk = false;
        break;
      }
    }
    if (identityOk) provenanceOk.add(id);
  }

  // Check existing evidence-auth waits (if any) on held inputs.
  const existingEvAuthWaits = new Set<string>();
  for (const chunk of chunks([...queriedIds])) {
    const marks = chunk.map(() => '?').join(',');
    const rows = await conn.query(
      `SELECT DISTINCT waiting FROM waits
       WHERE kind = 'evidence-auth' AND waiting IN (${marks})`,
      chunk,
    );
    for (const row of rows) existingEvAuthWaits.add(String(row.waiting));
  }

  // 3. Structural validation of every candidate and any held rejected/formerly-
  //    rejected evidence dependency.
  const validRawAuth = new Map<string, string[]>();
  const structuralNodes: { eventId: string; pdu: Pdu }[] = [];
  for (const id of queriedIds) {
    if (!provenanceOk.has(id)) continue;
    const ev = heldEvents.get(id);
    if (!ev) continue;
    const st = heldStatuses.get(id);
    const list = decisionsById.get(id) ?? [];
    const needsCheck = candidateIds.has(id) ||
      (st?.standing === 'rejected' && st.grounding === 'evidence') ||
      list.some((d) => d.standing === 'rejected' && d.grounding === 'evidence');
    if (!needsCheck) continue;
    const rawAuth = isValidStructurally(
      id,
      ev,
      heldEdges.get(id) ?? [],
      heldEvents,
      provenAbsent,
      rulebook,
      createId,
      expectedRoomId,
    );
    if (rawAuth !== null) {
      validRawAuth.set(id, rawAuth);
      structuralNodes.push({ eventId: id, pdu: ev.pdu });
    }
  }

  // 4. Compute incomplete decisions in auth-parent order with no inference
  //    from cycles.
  const ruleSelection = ruleId(spec, 'auth.selection');
  const ruleRejected = ruleId(spec, 'auth.rejected');

  const { ordered, cyclic } = orderEventsDetailed(
    structuralNodes,
    [],
    (node) => validRawAuth.get(node.eventId) ?? [],
  );

  // Track whether each held event's rejection history is fully explained
  // (no unexplained negative) and whether it has positive recorded pending or
  // proven incomplete rejection history.
  const provenIncomplete = new Set<string>();
  const positivePendingOrIncomplete = new Set<string>();
  const noUnexplainedNegative = new Set<string>();

  // First classify non-evidence-rejected held inputs (e.g., accepted grounded
  // or pending events that never had an evidence rejection).
  for (const id of provenanceOk) {
    if (candidateIds.has(id)) continue;
    const st = heldStatuses.get(id)!;
    const list = decisionsById.get(id)!;
    const rejections = list.filter((d) => d.standing === 'rejected');
    if (rejections.length === 0) {
      if (st.standing !== 'rejected') noUnexplainedNegative.add(id);
      continue;
    }
    if (
      st.standing === 'rejected' &&
      !(st.grounding === 'pending' && !hasStateAfter.has(id))
    ) {
      // Currently rejected grounded or non-candidate rejected evidence -> veto.
      continue;
    }
    if (rejections.every(isPendingPlaceholder)) {
      noUnexplainedNegative.add(id);
      positivePendingOrIncomplete.add(id);
    }
  }

  // Walk structurally valid non-cyclic nodes in auth-parent order.
  for (const { eventId: id } of ordered) {
    if (cyclic.has(id)) continue;
    const rawAuth = validRawAuth.get(id)!;
    const st = heldStatuses.get(id)!;
    const list = decisionsById.get(id)!;
    const rejections = list.filter((d) => d.standing === 'rejected');
    if (rejections.length === 0) continue;

    // A currently grounded or stateful rejection can never be explained as
    // incomplete.
    if (
      st.standing === 'rejected' &&
      (st.grounding === 'grounded' || hasStateAfter.has(id))
    ) {
      continue;
    }

    // Check all direct dependencies for vetoes and positive pending/incomplete
    // history. Also include v12 derived create.
    const depsToCheck = spec.roomIdFromCreateEvent
      ? [...new Set([...rawAuth, createId])]
      : rawAuth;
    let depVeto = false;
    let hasPositiveDepHistory = false;
    for (const depId of depsToCheck) {
      if (!heldEvents.has(depId)) {
        // Only a proven DB miss is allowed for ruleSelection (never positive
        // history for ruleRejected). An unread node or retained malformed row
        // vetoes unconditionally.
        if (provenAbsent.has(depId)) continue;
        depVeto = true;
        break;
      }
      if (!provenanceOk.has(depId)) {
        depVeto = true;
        break;
      }
      if (!noUnexplainedNegative.has(depId)) {
        depVeto = true;
        break;
      }
      if (positivePendingOrIncomplete.has(depId)) {
        hasPositiveDepHistory = true;
      }
    }
    if (depVeto) continue;

    let allExplained = true;
    let hadIncompleteEvidence = false;
    for (const rec of rejections) {
      if (isPendingPlaceholder(rec)) continue;
      if (rec.grounding !== 'evidence' || rec.rule === 'unverifiable') {
        allExplained = false;
        break;
      }
      if (rec.reason !== 'auth') {
        allExplained = false;
        break;
      }
      if (rec.rule === ruleSelection) {
        hadIncompleteEvidence = true;
        continue;
      }
      if (rec.rule === ruleRejected) {
        if (!hasPositiveDepHistory) {
          allExplained = false;
          break;
        }
        hadIncompleteEvidence = true;
        continue;
      }
      allExplained = false;
      break;
    }
    if (!allExplained) continue;

    noUnexplainedNegative.add(id);
    if (hadIncompleteEvidence || rejections.some(isPendingPlaceholder)) {
      positivePendingOrIncomplete.add(id);
    }
    if (candidateIds.has(id) && hadIncompleteEvidence) {
      provenIncomplete.add(id);
    }
  }

  // 5. Seed evidence-auth waits from the final repairable set as 'pending',
  //    then run one update restricted to kind='evidence-auth' using the shared
  //    wait predicate so readiness reflects the final graph.
  if (provenIncomplete.size === 0) return;

  for (const id of provenIncomplete) {
    const rawAuth = validRawAuth.get(id)!;
    const st = heldStatuses.get(id)!;
    const unresolvedParents = rawAuth.filter((depId) => {
      if (provenAbsent.has(depId)) return true;
      if (provenIncomplete.has(depId)) return true;
      if (existingEvAuthWaits.has(depId)) return true;
      const depSt = heldStatuses.get(depId);
      if (!depSt || depSt.grounding === 'pending') return true;
      if (depSt.grounding === 'grounded' && !hasStateAfter.has(depId)) {
        return true;
      }
      return false;
    });
    const targets = unresolvedParents.length > 0 ? unresolvedParents : rawAuth;
    for (const missing of targets) {
      await conn.execute(
        `INSERT INTO waits(missing, waiting, kind, since, expires, state)
         VALUES(?, ?, 'evidence-auth', ?, NULL, 'pending')
         ON CONFLICT(missing, waiting, kind) DO NOTHING`,
        [missing, id, st.receivedTs],
      );
    }
  }

  await conn.execute(
    `UPDATE waits SET state = 'ready'
     WHERE kind = 'evidence-auth' AND state != 'ready'
       AND ${AUTH_READY_SQL('waits.missing')}`,
  );
}
