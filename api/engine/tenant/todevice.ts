// Inbox, send receipts and issued acknowledgments belong to the tenant file.
import type { Conn } from '#engine/store/db.ts';
import {
  inboxDevice,
  type InboxReceipt,
  type InboxScope,
  type InboxWindow,
  receiptHash,
  roamingPage,
  scopeKey,
  unconfirmedTargets,
} from './roaming-inbox.ts';
import {
  materializeRoamingTargets,
  pendingRetainedTargets,
} from './todevice-routing.ts';
import { changedColumns } from '#engine/store/changed.ts';
import type { DeviceIdentity } from '#engine/tenant/devices.ts';
import { deviceById, devicesOfUser } from '#engine/tenant/devices.ts';
import {
  bounded,
  current,
  type Json,
  type KeyLimits,
  limitEntries,
  object,
} from '#engine/tenant/e2ee.ts';
import { nextCounter } from '#engine/tenant/accountdata.ts';
import { domainOf, localpartOf } from '#engine/ids.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { hashToken } from '#engine/tenant/auth.ts';
import { registryDevice, tenantAuthority } from './session-authority.ts';
import {
  encodeStreamToken,
  formatPosition,
  type StreamToken,
} from '#engine/client/tokens.ts';
import { encodeEnvelope } from '#engine/federation-envelope.ts';
import {
  acknowledgeToDeviceTargets,
  checkToDeviceReplay,
  routeToDeviceMessages,
} from './todevice-routing.ts';

const args = (d: DeviceIdentity) => [d.localpart, d.deviceId, d.generation];

// Old issued tokens lose deletion authority after restore. Retained messages and
// genuinely committed acknowledgments are not discarded or inferred anew.
export function forgetRestoredDeliveries(conn: Conn): Promise<number> {
  return conn.execute('DELETE FROM sync_deliveries');
}
export type Message = { user: string; id: string; content: Json };
/** Like Synapse, only a sole '*' selector expands the owning registry. Mixed
 * maps use literal device IDs, never entry-order-dependent overlapping fanout. */
export function targetSelectors(messages: Message[]) {
  const counts = new Map<string, number>();
  for (const message of messages) {
    counts.set(message.user, (counts.get(message.user) ?? 0) + 1);
  }
  return messages.map((message) => ({
    ...message,
    wildcard: message.id === '*' && counts.get(message.user) === 1,
  }));
}
export type DeliveryPolicy = { enabled: boolean; maxBytes: number };
export function validateMessages(body: unknown, limits: KeyLimits): Message[] {
  bounded(body, limits.maxrequestbytes);
  const messages = object(object(body, 'body').messages, 'messages');
  const result: Message[] = [];
  for (const [user, devices] of Object.entries(messages)) {
    if (!/^@[^:]+:.+$/.test(user)) {
      throw new MatrixError(400, 'M_BAD_JSON', 'invalid recipient');
    }
    for (const [id, value] of Object.entries(object(devices, 'devices'))) {
      if (!id.length) {
        throw new MatrixError(400, 'M_BAD_JSON', 'invalid device');
      }
      const content = object(value, 'content');
      bounded(content, limits.maxkeybytes);
      result.push({ user, id, content });
    }
  }
  limitEntries(result.length, limits.maxkeys);
  return result;
}

export async function inboxHead(conn: Conn): Promise<number> {
  const rows = await conn.query(
    "SELECT value FROM counters WHERE name='to_device'",
  );
  return rows.length ? Number(rows[0].value) : 0;
}
export async function insertMessage(
  conn: Conn,
  d: DeviceIdentity,
  source: string,
  event: Json,
  limits: KeyLimits,
): Promise<void> {
  bounded([event], limits.maxrequestbytes);
  await insertRetainedMessage(conn, d, source, event);
}

/** Retained selectors have already passed admission. Mutable request limits
 * must not revoke their delivery or make unrelated auth bootstrap roll back. */
export async function insertRetainedMessage(
  conn: Conn,
  d: DeviceIdentity,
  source: string,
  event: Json,
): Promise<void> {
  const owner = args(d);
  if (
    (await conn.query(
      'SELECT 1 FROM to_device_inbox WHERE localpart=? AND device_id=? AND generation=? AND source_id=?',
      [...owner, source],
    )).length
  ) return;
  // Like Synapse, retain inbox rows until their issued receipt is acknowledged
  // or this device incarnation is deleted. Remote-intent admission budgets do
  // not bound a receiving device's durable inbox. Actual I/O errors still abort
  // the caller's whole transaction, including its route expansion and receipt.
  const pos = await nextCounter(conn, 'to_device');
  await conn.execute('INSERT INTO to_device_inbox VALUES(?,?,?,?,?,?)', [
    ...owner,
    pos,
    source,
    JSON.stringify(event),
  ]);
}

export async function sendMessages(
  conn: Conn,
  d: DeviceIdentity,
  server: string,
  type: string,
  txn: string,
  source: string,
  messages: Message[],
  limits: KeyLimits,
  delivery: DeliveryPolicy,
  admitSender: () => Promise<void> = () => current(conn, d),
): Promise<void> {
  await admitSender();
  const receipt = [...args(d), type, txn];
  if (
    (await conn.query(
      'SELECT 1 FROM to_device_transactions WHERE localpart=? AND device_id=? AND generation=? AND event_type=? AND txn_id=?',
      receipt,
    )).length
  ) return;
  const routed = await routeToDeviceMessages(
    conn,
    { kind: 'client', origin: server, id: source },
    '@' + d.localpart + ':' + server,
    type,
    server,
    messages,
    limits,
    d.localpart,
  );
  let fanout = 0;
  const remote = new Map<string, Record<string, Record<string, Json>>>();
  for (const m of targetSelectors(messages)) {
    const destination = domainOf(m.user);
    if (destination !== server) {
      let users = remote.get(destination);
      if (!users) {
        users = Object.create(null);
        remote.set(destination, users!);
      }
      if (!Object.hasOwn(users!, m.user)) users![m.user] = Object.create(null);
      users![m.user][m.id] = m.content;
      continue;
    }
    if (routed) continue;
    const lp = localpartOf(m.user);
    const targets = m.wildcard
      ? await devicesOfUser(conn, lp)
      : [await deviceById(conn, m.id, lp)];
    for (const target of targets) {
      if (target === null) continue;
      limitEntries(++fanout, limits.maxkeys);
      await insertMessage(
        conn,
        {
          localpart: lp,
          deviceId: target.device_id,
          generation: target.generation,
        },
        source,
        { sender: '@' + d.localpart + ':' + server, type, content: m.content },
        limits,
      );
    }
  }
  for (const [destination, users] of remote) {
    if (!delivery.enabled) {
      throw new MatrixError(403, 'M_FORBIDDEN', 'federation is disabled');
    }
    const sender = '@' + d.localpart + ':' + server;
    const content = { sender, type, message_id: source, messages: users };
    // Use the widest interoperable timestamp so every accepted EDU fits alone.
    bounded(
      JSON.parse(
        encodeEnvelope(server, Number.MAX_SAFE_INTEGER, [], [{
          edu_type: 'm.direct_to_device',
          content,
        }]),
      ),
      delivery.maxBytes,
    );
    bounded(content, limits.maxrequestbytes);
    const pending = await conn.query(
      'SELECT COUNT(*) AS n FROM to_device_intents',
    );
    limitEntries(Number(pending[0].n) + 1, limits.maxinboxmessages);
    const own = await conn.query(
      'SELECT COUNT(*) AS n FROM to_device_intents WHERE sender=?',
      [sender],
    );
    limitEntries(Number(own[0].n) + 1, limits.maxkeys);
    const peer = await conn.query(
      'SELECT COUNT(*) AS n FROM to_device_intents WHERE destination=?',
      [destination],
    );
    // One failed peer must not occupy the entire tenant allowance, even if
    // its configured cap exceeds the total. Existing accepted rows stay put.
    limitEntries(
      Number(peer[0].n) + 1,
      Math.min(
        limits.maxdestinationmessages,
        Math.max(0, limits.maxinboxmessages - 1),
      ),
    );
    await conn.execute(
      'INSERT INTO to_device_intents(source_id,destination,payload,sender) VALUES(?,?,?,?)',
      [
        source + ':' + destination,
        destination,
        JSON.stringify(content),
        sender,
      ],
    );
  }
  await conn.execute(
    'INSERT INTO to_device_transactions VALUES(?,?,?,?,?)',
    receipt,
  );
}

/** The receiving tenant owns logical dedup and captured device expansion together. */
export async function receiveMessages(
  conn: Conn,
  origin: string,
  id: string,
  sender: string,
  type: string,
  server: string,
  messages: Message[],
  limits: KeyLimits,
  policy?: 'legacy',
  archived?: import('./todevice-routing.ts').ArchiveDeviceView,
): Promise<void> {
  if (
    (await conn.query(
      'SELECT 1 FROM inbound_to_device WHERE origin=? AND message_id=?',
      [origin, id],
    )).length
  ) {
    await checkToDeviceReplay(conn, origin, id, sender, type, server, messages);
    return;
  }
  const routed = await routeToDeviceMessages(
    conn,
    { kind: 'federation', origin, id },
    sender,
    type,
    server,
    messages,
    limits,
    undefined,
    policy,
    archived,
  );
  if (routed) {
    await conn.execute('INSERT INTO inbound_to_device VALUES(?,?)', [
      origin,
      id,
    ]);
    return;
  }
  const identity = await tenantAuthority(conn);
  if (identity && identity.node !== 'home') {
    throw new MatrixError(
      503,
      'M_UNAVAILABLE',
      'legacy to-device delivery requires home owner',
    );
  }
  for (const m of targetSelectors(messages)) {
    if (domainOf(m.user) !== server) continue;
    const lp = localpartOf(m.user);
    const targets = m.wildcard
      ? await devicesOfUser(conn, lp)
      : [await deviceById(conn, m.id, lp)];
    for (const target of targets) {
      if (target === null) continue;
      if (identity) {
        const creation = await registryDevice(conn, lp, target.device_id);
        if (
          !creation || creation.node !== 'home' ||
          creation.incarnation !== identity.incarnation
        ) continue;
      }
      // Wire entries are sender-bounded before this transaction. Wildcard
      // expansion belongs to the local device owner, not that wire budget.
      await insertMessage(
        conn,
        {
          localpart: lp,
          deviceId: target.device_id,
          generation: target.generation,
        },
        JSON.stringify(['federation', origin, id]),
        { sender, type, content: m.content },
        limits,
      );
    }
  }
  await conn.execute('INSERT INTO inbound_to_device VALUES(?,?)', [origin, id]);
}

/** Only an issued full token for this incarnation can advance the durable ack. */
export async function acknowledge(
  conn: Conn,
  d: DeviceIdentity,
  since: StreamToken | null,
  sourceChanged?: () => void,
): Promise<number> {
  await current(conn, d);
  if (since !== null) {
    const pools = await conn.query(
      "SELECT value FROM counters WHERE name='key_pools'",
    );
    if (since.kSeq > (pools.length ? Number(pools[0].value) : 0)) {
      throw new MatrixError(400, 'M_INVALID_PARAM', 'future key-pool token');
    }
    if (since.mSeq > await inboxHead(conn)) {
      throw new MatrixError(400, 'M_INVALID_PARAM', 'future inbox token');
    }
  }
  return await acknowledgeIssued(
    conn,
    d,
    since === null ? null : await hashToken(encodeStreamToken(since)),
    sourceChanged,
  );
}

// A sliding position is never a delivery receipt. Even another connection's
// genuine receipt has a different domain, while both protocols share one ack.
const slidingReceipt = (connection: string, token: string) =>
  JSON.stringify(['sliding-sync', connection, token]);

export async function acknowledgeSliding(
  conn: Conn,
  d: DeviceIdentity,
  connection: string,
  since: string | null,
  sourceChanged?: () => void,
): Promise<number> {
  await current(conn, d);
  return await acknowledgeIssued(
    conn,
    d,
    since === null ? null : await hashToken(slidingReceipt(connection, since)),
    sourceChanged,
  );
}

async function acknowledgeIssued(
  conn: Conn,
  d: DeviceIdentity,
  tokenHash: string | null,
  sourceChanged?: () => void,
): Promise<number> {
  const owner = args(d);
  const ack = await issuedAck(conn, d, tokenHash);
  if (await acknowledgeToDeviceTargets(conn, d, ack)) sourceChanged?.();
  await conn.execute(
    `INSERT INTO device_ack VALUES(?,?,?,?) ON CONFLICT(localpart,device_id,generation) DO UPDATE SET msg_pos=excluded.msg_pos WHERE ${
      changedColumns('device_ack', 'msg_pos')
    }`,
    [...owner, ack],
  );
  await conn.execute(
    'DELETE FROM to_device_inbox WHERE localpart=? AND device_id=? AND generation=? AND msg_pos<=?',
    [...owner, ack],
  );
  await conn.execute(
    'DELETE FROM sync_deliveries WHERE localpart=? AND device_id=? AND generation=? AND to_msg_pos<=?',
    [...owner, ack],
  );
  return ack;
}

// Polling can inspect the exact issued-receipt boundary without consuming it.
async function issuedAck(
  conn: Conn,
  d: DeviceIdentity,
  tokenHash: string | null,
) {
  const owner = args(d);
  const rows = await conn.query(
    'SELECT msg_pos FROM device_ack WHERE localpart=? AND device_id=? AND generation=?',
    owner,
  );
  let ack = rows.length ? Number(rows[0].msg_pos) : 0;
  if (tokenHash !== null) {
    const proof = await conn.query(
      'SELECT to_msg_pos FROM sync_deliveries WHERE localpart=? AND device_id=? AND generation=? AND token_hash=?',
      [...owner, tokenHash],
    );
    if (proof.length) ack = Math.max(ack, Number(proof[0].to_msg_pos));
  }
  return ack;
}

export async function pendingSliding(
  conn: Conn,
  d: DeviceIdentity,
  connection: string,
  since: string | null,
  limit: number,
): Promise<boolean> {
  await current(conn, d);
  if (limit === 0) return false;
  const ack = await issuedAck(
    conn,
    d,
    since === null ? null : await hashToken(slidingReceipt(connection, since)),
  );
  return (await conn.query(
    'SELECT 1 FROM to_device_inbox WHERE localpart=? AND device_id=? AND generation=? AND msg_pos>? LIMIT 1',
    [...args(d), ack],
  )).length > 0;
}

export async function pendingMessages(
  conn: Conn,
  d: DeviceIdentity,
  since: StreamToken | null = null,
): Promise<boolean> {
  const ack = await issuedAck(
    conn,
    d,
    since === null ? null : await hashToken(encodeStreamToken(since)),
  );
  return (await conn.query(
    'SELECT 1 FROM to_device_inbox WHERE localpart=? AND device_id=? AND generation=? AND msg_pos>? LIMIT 1',
    [...args(d), ack],
  )).length > 0;
}

export async function pendingRoamingMessages(
  conn: Conn,
  d: DeviceIdentity,
  scope: InboxScope,
  receipt: InboxReceipt | null,
  server: string,
) {
  const incarnation = await inboxDevice(conn, d);
  if (!incarnation) return false;
  const excluded = receipt
    ? await unconfirmedTargets(
      conn,
      scopeKey(scope),
      incarnation,
      receiptHash(receipt),
    ) ?? []
    : [];
  // Held membership only determines replay order. It does not change what is eligible.
  return (await roamingRows(conn, d, [], 1, excluded)).length > 0 ||
    await pendingRetainedTargets(conn, d, incarnation, server, excluded);
}

/** Read and persist the issued cut in one transaction before HTTP can return it. */
export async function deliverMessages(
  conn: Conn,
  d: DeviceIdentity,
  token: StreamToken,
  limits: KeyLimits,
  limit = 100,
): Promise<{ events: Json[]; token: StreamToken }> {
  const page = await inboxPage(conn, d, limits, limit);
  const next = { ...token, mSeq: page.cut };
  await recordDelivery(
    conn,
    d,
    page,
    await hashToken(encodeStreamToken(next)),
    limits,
  );
  return { events: page.events, token: next };
}

export async function deliverSliding(
  conn: Conn,
  d: DeviceIdentity,
  connection: string,
  limit: number,
  limits: KeyLimits,
  domain?: string,
): Promise<{ events: Json[]; nextBatch: string }> {
  const page = await inboxPage(conn, d, limits, limit);
  const payload = crypto.randomUUID();
  const nextBatch = domain === undefined
    ? payload
    : formatPosition(domain, payload);
  await recordDelivery(
    conn,
    d,
    page,
    await hashToken(slidingReceipt(connection, nextBatch)),
    limits,
  );
  return { events: page.events, nextBatch };
}

/** Selected devices never invoke either legacy scalar ACK adapter. One
 * exact-membership path owns publication for both client protocols. */
export async function deliverRoaming<T>(
  conn: Conn,
  d: DeviceIdentity,
  window: InboxWindow,
  receipt: InboxReceipt | null,
  server: string,
  limits: KeyLimits,
  take: number,
  token: (cut: number, nonce: string) => { value: T; receipt: InboxReceipt },
) {
  const limit = Math.min(take, 100);
  const publication = await roamingPage(
    conn,
    d,
    window,
    limit > 0 ? receipt : null,
  );
  const rows = limit === 0 ? [] : await projectRoamingPage(
    conn,
    d,
    window.device,
    server,
    publication.held,
    limit,
  );
  const events: Json[] = [], targets: string[] = [];
  let cut = 0;
  for (const row of rows) {
    const event = JSON.parse(String(row.event_json));
    if (
      events.length &&
      new TextEncoder().encode(JSON.stringify([...events, event])).length >
        limits.maxrequestbytes
    ) break;
    events.push(event);
    targets.push(String(row.source_id));
    cut = Math.max(cut, Number(row.msg_pos));
  }
  const next = await publication.issue((nonce) => token(cut, nonce), targets);
  return { events, next };
}

/** Project only material that might contribute to the selected page. Held
 * members take priority, otherwise fill any room after existing inbox rows. */
async function projectRoamingPage(
  conn: Conn,
  device: DeviceIdentity,
  incarnation: string,
  server: string,
  held: string[],
  limit: number,
) {
  if (held.length) {
    await materializeRoamingTargets(
      conn,
      device,
      incarnation,
      server,
      limit,
      held,
    );
    const rows = await roamingRows(conn, device, held, limit, []);
    if (rows.some((row) => held.includes(String(row.source_id)))) return rows;
  }
  const rows = await roamingRows(conn, device, [], limit, []);
  if (rows.length === limit) return rows;
  await materializeRoamingTargets(
    conn,
    device,
    incarnation,
    server,
    limit - rows.length,
    null,
  );
  return await roamingRows(conn, device, [], limit, []);
}

/** Replay a held page unchanged when possible. If none of its remaining
 * members is present, other material can progress without erasing the page. */
async function roamingRows(
  conn: Conn,
  d: DeviceIdentity,
  held: string[],
  limit: number,
  excluded: string[],
) {
  if (held.length) {
    const replay = await conn.query(
      `SELECT i.msg_pos,i.source_id,i.event_json FROM json_each(?) j JOIN to_device_inbox i ON i.source_id=j.value
      WHERE i.localpart=? AND i.device_id=? AND i.generation=? ORDER BY CAST(j.key AS INTEGER) LIMIT ?`,
      [JSON.stringify(held), ...args(d), limit],
    );
    if (replay.length) return replay;
  }
  return conn.query(
    `SELECT i.msg_pos,i.source_id,i.event_json FROM to_device_inbox i
    WHERE i.localpart=? AND i.device_id=? AND i.generation=?
    AND i.source_id NOT IN (SELECT value FROM json_each(?))
    ORDER BY i.msg_pos LIMIT ?`,
    [...args(d), JSON.stringify(excluded), limit],
  );
}

/** Room reset rejects its position separately, after an exact portable
 * receipt (if any) is checked at the normal authenticated commit boundary. */
export async function confirmRoamingReceipt(
  conn: Conn,
  d: DeviceIdentity,
  window: InboxWindow,
  receipt: InboxReceipt,
) {
  await roamingPage(conn, d, window, receipt);
}

async function inboxPage(
  conn: Conn,
  d: DeviceIdentity,
  limits: KeyLimits,
  requestedLimit: number,
) {
  await current(conn, d);
  if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 0) {
    throw new MatrixError(400, 'M_INVALID_PARAM', 'invalid to-device limit');
  }
  const limit = Math.min(requestedLimit, 100);
  const owner = args(d);
  const head = await inboxHead(conn);
  const acks = await conn.query(
    'SELECT msg_pos FROM device_ack WHERE localpart=? AND device_id=? AND generation=?',
    owner,
  );
  const ack = acks.length ? Number(acks[0].msg_pos) : 0;
  // A zero-size page cannot authorize deletion of any pending message.
  if (limit === 0) return { events: [] as Json[], cut: ack, ack };
  const rows = await conn.query(
    'SELECT msg_pos,event_json FROM to_device_inbox WHERE localpart=? AND device_id=? AND generation=? AND msg_pos<=? ORDER BY msg_pos LIMIT ?',
    [...owner, head, limit],
  );
  const events: Json[] = [];
  let cut = head;
  for (const row of rows) {
    const event = JSON.parse(String(row.event_json));
    // A valid individual message always fits. Aggregate responses are byte-limited too.
    if (
      events.length &&
      new TextEncoder().encode(JSON.stringify([...events, event])).length >
        limits.maxrequestbytes
    ) {
      cut = Number(rows[events.length - 1].msg_pos);
      break;
    }
    events.push(event);
  }
  if (events.length === limit) cut = Number(rows[limit - 1].msg_pos);
  return { events, cut, ack };
}

async function recordDelivery(
  conn: Conn,
  d: DeviceIdentity,
  page: { cut: number; ack: number },
  hash: string,
  limits: KeyLimits,
) {
  const owner = args(d);
  if (page.cut > page.ack) {
    await conn.execute(
      'INSERT INTO sync_deliveries VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING',
      [...owner, hash, page.cut],
    );
    // The just-issued token survives even when several proofs have the same cut.
    // Evicted tokens replay from the durable ack, never acknowledge unseen data.
    const obsolete = await conn.query(
      'SELECT token_hash FROM sync_deliveries WHERE localpart=? AND device_id=? AND generation=? AND token_hash!=? ORDER BY to_msg_pos DESC,token_hash LIMIT -1 OFFSET ?',
      [...owner, hash, Math.max(0, limits.maxkeys - 1)],
    );
    for (const proof of obsolete) {
      await conn.execute(
        'DELETE FROM sync_deliveries WHERE localpart=? AND device_id=? AND generation=? AND token_hash=?',
        [...owner, String(proof.token_hash)],
      );
    }
  }
}
