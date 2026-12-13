// api/engine/tenant/filters.ts — M4 /sync filters: store/load in the
// tenant file; resolveFilter accepts a filter id OR inline JSON (a
// leading '{' distinguishes, per the spec's client guidance); the typed
// RoomFilter carries timeline.limit/types/not_types/lazy_load_members,
// state.types/not_types/lazy_load_members and include_leave. Unknown
// keys are ignored. The document validation and matching helpers are
// pure; only store/load/resolve touch the tenant file.
import type { Conn } from '#engine/store/db.ts';
export async function clearFilters(
  conn: Conn,
  localpart: string,
): Promise<void> {
  await conn.execute('DELETE FROM filters WHERE localpart=?', [localpart]);
}
import { MatrixError } from '#engine/matrix-error.ts';
import { localpartOf } from '#engine/tenant/auth.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import {
  importRegisterOperation,
  registerJson,
  type RegisterOperation,
  registerOperations,
  writeRegister,
} from '#engine/facade/registers.ts';
import type { DomainHistoryProof } from '#engine/facade/domain-control.ts';
import { tenantAuthority } from './session-authority.ts';
import { requireTenantDomainSource } from './domain-source.ts';
import { Buffer } from 'node:buffer';

function semanticKey(localpart: string, filterId: string): string {
  return JSON.stringify(['filter', localpart, filterId]);
}

function issuerOf(filterId: string): [string, string] | null {
  const match = /^f\.([A-Za-z0-9_-]+)\.([a-f0-9-]{36})$/.exec(filterId);
  if (!match) return null;
  try {
    const value = JSON.parse(
      Buffer.from(match[1], 'base64url').toString('utf8'),
    );
    if (
      Array.isArray(value) && value.length === 2 &&
      value.every((part) => typeof part === 'string' && part) &&
      Buffer.from(JSON.stringify(value)).toString('base64url') === match[1]
    ) return value as [string, string];
  } catch { /* Malformed IDs are absent, not foreign authority. */ }
  return null;
}

async function activeAccount(conn: Conn, localpart: string) {
  const [user] = await conn.query(
    'SELECT deactivated FROM users WHERE localpart=?',
    [localpart],
  );
  if (!user) throw new MatrixError(404, 'M_NOT_FOUND', 'unknown user');
  return user.deactivated !== 1;
}

/** Immutable objects reuse the semantic fact journal, but never its winner
 * selection: exactly one source dot and body may name each filter. */
export async function filterOperations(
  conn: Conn,
  localpart: string,
): Promise<RegisterOperation[]> {
  const keys = await conn.query(
    "SELECT DISTINCT semantic_key FROM domain_operations WHERE kind='filter' AND json_extract(semantic_key,'$[1]')=? ORDER BY semantic_key",
    [localpart],
  );
  const result: RegisterOperation[] = [];
  for (const row of keys) {
    result.push(...await registerOperations(conn, String(row.semantic_key)));
  }
  return result;
}

export async function captureFilterOperations(conn: Conn, localpart: string) {
  const authority = await tenantAuthority(conn);
  if (authority?.node !== 'home') {
    throw new Error('filter bootstrap requires home authority');
  }
  if (!await activeAccount(conn, localpart)) return [];
  for (
    const row of await conn.query(
      'SELECT filter_id,filter FROM filters WHERE localpart=? ORDER BY filter_id',
      [localpart],
    )
  ) {
    const key = semanticKey(localpart, String(row.filter_id));
    if ((await registerOperations(conn, key)).length) continue;
    // Pre-enrollment numeric IDs belong to home. Never reauthor an imported
    // namespaced object if its retained source fact is missing.
    if (!/^\d+$/.test(String(row.filter_id))) {
      throw new Error('filter source fact unavailable');
    }
    await writeRegister(
      conn,
      { source: authority.node, incarnation: authority.incarnation },
      key,
      'filter',
      String(row.filter),
    );
  }
  return await filterOperations(conn, localpart);
}

export async function importFilter(
  conn: Conn,
  operation: RegisterOperation,
  history?: DomainHistoryProof,
) {
  let address: unknown, body: unknown;
  try {
    address = JSON.parse(operation.semanticKey);
    body = JSON.parse(operation.payload);
  } catch {
    throw new Error('invalid filter operation');
  }
  if (
    !Array.isArray(address) || address.length !== 3 ||
    address[0] !== 'filter' ||
    typeof address[1] !== 'string' || !address[1] ||
    typeof address[2] !== 'string' ||
    operation.semanticKey !== semanticKey(address[1], address[2]) ||
    operation.kind !== 'filter' ||
    operation.sequence !== 1 || !Array.isArray(operation.context) ||
    operation.context.length !== 0
  ) throw new Error('invalid filter operation');
  const [, localpart, id] = address as string[];
  const issuer = issuerOf(id);
  if (
    issuer
      ? issuer[0] !== operation.source || issuer[1] !== operation.incarnation
      : !/^\d+$/.test(id) || operation.source !== 'home'
  ) throw new Error('invalid filter issuer');
  await requireTenantDomainSource(conn, operation, localpart, history);
  validateFilterDocument(body);
  const before = await filterById(conn, localpart, id);
  if (before !== null && registerJson(before) !== operation.payload) {
    throw new Error('immutable filter differs');
  }
  await importRegisterOperation(conn, operation);
  if (!await activeAccount(conn, localpart) || before !== null) return;
  await insertFilter(conn, localpart, id, operation.payload);
}

export interface EventFilter extends RoomEventFilter {
  lazy_load_members?: boolean;
  unread_thread_notifications?: boolean;
}

export interface RoomFilter {
  rooms?: string[];
  notRooms?: string[];
  timeline: EventFilter;
  state: EventFilter;
  includeLeave: boolean;
  presence?: EventFilter;
  accountData?: EventFilter;
  ephemeral?: EventFilter;
  roomAccountData?: EventFilter;
  eventFormat?: 'client' | 'federation';
}

export const DEFAULT_ROOM_FILTER: RoomFilter = {
  timeline: {},
  state: {},
  includeLeave: false,
  presence: {},
  accountData: {},
  ephemeral: {},
  roomAccountData: {},
  eventFormat: 'client',
};

// Validate a filter document's SHAPE at store time (spec filter.yaml at
// v1.16; Complement invalid_test.go's TestFilter): known keys must carry
// their spec'd types — presence/account_data/room and room's sub-filters
// are objects; the list fields are arrays of strings (rooms/not_rooms
// entries are room ids or aliases, senders/not_senders entries are user
// ids); limit is a non-negative integer. Unknown keys are ignored.
export function validateFilterDocument(raw: unknown): void {
  const bad = (what: string) =>
    new MatrixError(400, 'M_BAD_JSON', 'invalid filter: ' + what);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw bad('not an object');
  }
  const doc = raw as Record<string, unknown>;
  for (const key of ['presence', 'account_data', 'room']) {
    const v = doc[key];
    if (
      v !== undefined &&
      (v === null || typeof v !== 'object' || Array.isArray(v))
    ) {
      throw bad(key + ' is not an object');
    }
  }
  const room = (doc.room ?? {}) as Record<string, unknown>;
  if (
    doc.event_format !== undefined &&
    (typeof doc.event_format !== 'string' ||
      !['client', 'federation'].includes(doc.event_format))
  ) {
    throw bad('event_format');
  }
  if (
    doc.event_fields !== undefined &&
    (!Array.isArray(doc.event_fields) ||
      !doc.event_fields.every((v) => typeof v === 'string'))
  ) {
    throw bad('event_fields');
  }
  if (
    room.include_leave !== undefined && typeof room.include_leave !== 'boolean'
  ) throw bad('room.include_leave');
  for (const key of ['timeline', 'state', 'ephemeral', 'account_data']) {
    const v = room[key];
    if (
      v !== undefined &&
      (v === null || typeof v !== 'object' || Array.isArray(v))
    ) {
      throw bad('room.' + key + ' is not an object');
    }
  }
  const checkSection = (section: unknown, name: string) => {
    if (section === undefined) return;
    const s = section as Record<string, unknown>;
    for (
      const key of [
        'rooms',
        'not_rooms',
        'senders',
        'not_senders',
        'types',
        'not_types',
      ] as const
    ) {
      const v = s[key];
      if (v === undefined) continue;
      if (!Array.isArray(v)) throw bad(name + '.' + key + ' is not a list');
      for (const e of v) {
        if (typeof e !== 'string') {
          throw bad(name + '.' + key + ' entries must be strings');
        }
        if (
          (key === 'rooms' || key === 'not_rooms') &&
          !e.startsWith('!') && !e.startsWith('#')
        ) {
          throw bad(name + '.' + key + ' entry is not a room id: ' + e);
        }
        if (
          (key === 'senders' || key === 'not_senders') && !e.startsWith('@')
        ) {
          throw bad(name + '.' + key + ' entry is not a user id: ' + e);
        }
      }
    }
    if (
      s.limit !== undefined &&
      (typeof s.limit !== 'number' || !Number.isInteger(s.limit) || s.limit < 0)
    ) {
      throw bad(name + '.limit is not a non-negative integer');
    }
    for (
      const key of [
        'contains_url',
        'lazy_load_members',
        'include_redundant_members',
        'unread_thread_notifications',
      ]
    ) {
      if (s[key] !== undefined && typeof s[key] !== 'boolean') {
        throw bad(name + '.' + key + ' is not a boolean');
      }
    }
  };
  checkSection(doc.presence, 'presence');
  checkSection(doc.account_data, 'account_data');
  checkSection(room, 'room');
  for (const section of ['timeline', 'state', 'ephemeral', 'account_data']) {
    checkSection(room[section], 'room.' + section);
  }
  const timeline = room.timeline as Record<string, unknown> | undefined;
  if (
    timeline?.unread_thread_notifications !== undefined &&
    typeof timeline.unread_thread_notifications !== 'boolean'
  ) {
    throw bad('room.timeline.unread_thread_notifications is not a boolean');
  }
}

function eventFilterOf(raw: unknown): EventFilter {
  const out: EventFilter = roomEventFilterOf(raw);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.limit === 'number' && Number.isInteger(r.limit) && r.limit >= 0
  ) {
    out.limit = r.limit;
  }
  if (Array.isArray(r.types) && r.types.every((t) => typeof t === 'string')) {
    out.types = r.types as string[];
  }
  if (
    Array.isArray(r.not_types) &&
    r.not_types.every((t) => typeof t === 'string')
  ) {
    out.not_types = r.not_types as string[];
  }
  if (typeof r.lazy_load_members === 'boolean') {
    out.lazy_load_members = r.lazy_load_members;
  }
  if (typeof r.unread_thread_notifications === 'boolean') {
    out.unread_thread_notifications = r.unread_thread_notifications;
  }
  return out;
}

// Parse a filter document (already-JSON-decoded) into the typed shape.
export function roomFilterOf(raw: unknown): RoomFilter {
  validateFilterDocument(raw);
  const r = raw as Record<string, unknown>;
  const room = (r.room ?? {}) as Record<string, unknown>;
  return {
    timeline: eventFilterOf(room.timeline),
    state: eventFilterOf(room.state),
    presence: eventFilterOf(r.presence),
    accountData: eventFilterOf(r.account_data),
    ephemeral: eventFilterOf(room.ephemeral),
    roomAccountData: eventFilterOf(room.account_data),
    eventFormat: r.event_format === 'federation' ? 'federation' : 'client',
    includeLeave: room.include_leave === true,
    ...(Array.isArray(room.rooms)
      ? { rooms: room.rooms.filter((v): v is string => typeof v === 'string') }
      : {}),
    ...(Array.isArray(room.not_rooms)
      ? {
        notRooms: room.not_rooms.filter((v): v is string =>
          typeof v === 'string'
        ),
      }
      : {}),
  };
}

// --- conn-level rows (bound on TenantTx) -----------------------------------

export async function countFilters(
  conn: Conn,
  localpart: string,
): Promise<number> {
  const rows = await conn.query(
    'SELECT COUNT(*) AS n FROM filters WHERE localpart = ?',
    [localpart],
  );
  return Number(rows[0].n);
}

export async function insertFilter(
  conn: Conn,
  localpart: string,
  filterId: string,
  filter: string,
): Promise<void> {
  await conn.execute(
    'INSERT INTO filters (localpart, filter_id, filter) VALUES (?, ?, ?)',
    [localpart, filterId, filter],
  );
}

export async function filterById(
  conn: Conn,
  localpart: string,
  filterId: string,
): Promise<string | null> {
  const rows = await conn.query(
    'SELECT filter FROM filters WHERE localpart = ? AND filter_id = ?',
    [localpart, filterId],
  );
  return rows.length === 0 ? null : String(rows[0].filter);
}

// --- tenant-level behaviour --------------------------------------------------

/** Store a filter document for the user; returns the new filter_id. */
export async function storeFilter(
  tenant: Tenant,
  localpart: string,
  filter: unknown,
): Promise<string> {
  validateFilterDocument(filter);
  return await tenant.tx(async (tx) => {
    await tx.ingress.check({ kind: 'domain', localpart, feature: 'filters' });
    return await tx.filters.create(localpart, filter);
  });
}

/** The stored filter document verbatim, or null. */
export async function loadFilter(
  tenant: import('./index.ts').TenantRead,
  localpart: string,
  filterId: string,
): Promise<unknown | null> {
  const filter = await tenant.tx(async (tx) => {
    await tx.ingress.check({
      kind: 'domain-read',
      localpart,
      feature: 'filters',
    });
    return await tx.filters.read(localpart, filterId);
  });
  return filter === null ? null : JSON.parse(filter);
}

export async function createFilter(
  conn: Conn,
  localpart: string,
  filter: unknown,
): Promise<string> {
  validateFilterDocument(filter);
  if (!await activeAccount(conn, localpart)) {
    throw new MatrixError(403, 'M_USER_DEACTIVATED', 'account is deactivated');
  }
  const authority = await tenantAuthority(conn);
  const id = authority
    ? 'f.' +
      Buffer.from(JSON.stringify([authority.node, authority.incarnation]))
        .toString('base64url') +
      '.' + crypto.randomUUID()
    : String(await countFilters(conn, localpart));
  const payload = JSON.stringify(filter);
  if (authority) {
    await writeRegister(
      conn,
      { source: authority.node, incarnation: authority.incarnation },
      semanticKey(localpart, id),
      'filter',
      payload,
    );
  }
  await insertFilter(conn, localpart, id, payload);
  return id;
}

export async function readFilter(
  conn: Conn,
  localpart: string,
  id: string,
): Promise<string | null> {
  const value = await filterById(conn, localpart, id);
  if (value !== null) return value;
  const authority = await tenantAuthority(conn), issuer = issuerOf(id);
  if (
    authority && issuer &&
    (issuer[0] !== authority.node || issuer[1] !== authority.incarnation)
  ) {
    throw new MatrixError(503, 'M_UNAVAILABLE', 'filter replica unavailable');
  }
  return null;
}

// Resolve the /sync `filter` parameter: absent -> the default; a leading
// '{' -> inline JSON; otherwise a stored filter id (own user only).
export async function resolveFilter(
  tenant: import('./index.ts').TenantRead,
  userId: string,
  raw: string | null,
): Promise<RoomFilter> {
  return await resolveFilterDocument(raw, function readTenantFilter(id) {
    return loadFilter(tenant, localpartOf(userId), id);
  });
}

export async function resolveFilterDocument(
  raw: string | null,
  load: (id: string) => Promise<unknown | null>,
): Promise<RoomFilter> {
  if (raw === null || raw === '') return DEFAULT_ROOM_FILTER;
  if (raw.startsWith('{')) {
    let doc: unknown;
    try {
      doc = JSON.parse(raw);
    } catch {
      throw new MatrixError(400, 'M_BAD_JSON', 'filter is not valid JSON');
    }
    return roomFilterOf(doc);
  }
  const doc = await load(raw);
  if (doc === null) {
    throw new MatrixError(400, 'M_INVALID_PARAM', 'unknown filter: ' + raw);
  }
  return roomFilterOf(doc);
}

// RoomEventFilter (room_event_filter.yaml + event_filter.yaml at v1.16)
// as applied to a single event. rooms/not_rooms are a room-scope concern
// (search D3); this predicate covers types/senders/contains_url.
export interface RoomEventFilter {
  limit?: number;
  types?: string[];
  not_types?: string[];
  senders?: string[];
  not_senders?: string[];
  rooms?: string[];
  not_rooms?: string[];
  contains_url?: boolean;
}

export function roomEventFilterOf(raw: unknown): RoomEventFilter {
  const out: RoomEventFilter = {};
  if (raw === undefined) return out;
  validateFilterDocument({ room: { timeline: raw } });
  const r = raw as Record<string, unknown>;
  if (
    typeof r.limit === 'number' && Number.isInteger(r.limit) && r.limit >= 0
  ) {
    out.limit = r.limit;
  }
  const strList = (v: unknown): string[] | undefined =>
    Array.isArray(v) && v.every((e) => typeof e === 'string')
      ? v as string[]
      : undefined;
  const types = strList(r.types);
  if (types) out.types = types;
  const notTypes = strList(r.not_types);
  if (notTypes) out.not_types = notTypes;
  const senders = strList(r.senders);
  if (senders) out.senders = senders;
  const notSenders = strList(r.not_senders);
  if (notSenders) out.not_senders = notSenders;
  const rooms = strList(r.rooms);
  if (rooms) out.rooms = rooms;
  const notRooms = strList(r.not_rooms);
  if (notRooms) out.not_rooms = notRooms;
  if (typeof r.contains_url === 'boolean') out.contains_url = r.contains_url;
  return out;
}

export function eventMatchesRoomEventFilter(
  _row: unknown,
  pdu: { type: string; sender?: string; room_id?: string; content?: unknown },
  filter: RoomEventFilter,
): boolean {
  const checks = [
    ['types', 'not_types', pdu.type, true],
    ['senders', 'not_senders', pdu.sender, false],
    ['rooms', 'not_rooms', pdu.room_id, false],
  ] as const;
  for (const [allow, deny, value, wildcard] of checks) {
    const matches = (pattern: string) =>
      value !== undefined &&
      (wildcard ? typeGlob(value, pattern) : value === pattern);
    if (filter[deny]?.some(matches)) return false;
    if (filter[allow] !== undefined && !filter[allow]!.some(matches)) {
      return false;
    }
  }
  if (filter.contains_url !== undefined) {
    const hasUrl =
      typeof ((pdu.content ?? {}) as Record<string, unknown>).url === 'string';
    if (hasUrl !== filter.contains_url) return false;
  }
  return true;
}

/** Only '*' is special. Split-and-find avoids untrusted regex compilation and
 * exponential regex backtracking; every literal is consumed left to right. */
function typeGlob(value: string, pattern: string): boolean {
  const parts = pattern.split('*');
  if (parts.length === 1) return value === pattern;
  if (!value.startsWith(parts[0])) return false;
  let at = parts[0].length;
  for (let i = 1; i < parts.length - 1; i++) {
    const found = value.indexOf(parts[i], at);
    if (found < 0) return false;
    at = found + parts[i].length;
  }
  const last = parts[parts.length - 1];
  return value.length - last.length >= at && value.endsWith(last);
}

/** Stream envelopes without a sender stay senderless. Room context is explicit
 * metadata, not a mutation to the wire event. Apply limits after selection. */
export function filterEvents<
  T extends { type: string; sender?: string; content?: unknown },
>(events: T[], filter: EventFilter = {}, roomId?: string): T[] {
  const selected = events.filter((event) =>
    eventMatchesRoomEventFilter(null, {
      ...event,
      ...(roomId === undefined ? {} : { room_id: roomId }),
    }, filter)
  );
  return filter.limit === undefined
    ? selected
    : selected.slice(0, filter.limit);
}
