// Owner-local to-device source intent. Semantic link exchange is composed by
// facade/todevice.ts; this module never opens another file or does network I/O.
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { config } from '#engine/config.ts';
import { LinkError } from '#engine/facade/protocol.ts';
import {
  localAuthorIncarnation,
  localAuthorIncarnations,
  selectedAuthorMatches,
} from '#engine/facade/restore-author.ts';
import { domainOf, localpartOf } from '#engine/ids.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { Conn } from '#engine/store/db.ts';
import { nextCounter } from './accountdata.ts';
import { validDevicePredecessors } from './device-fact-merge.ts';
import { type DeviceIdentity, devicesOfUser } from './devices.ts';
import {
  bounded,
  type Json,
  type KeyLimits,
  limitEntries,
  object,
} from './e2ee.ts';
import {
  type AuthorityFact,
  authorityFactOwnerMatches,
  type AuthorityIdentity,
  registryDevice,
  routingDeviceCreations,
  tenantAuthority,
} from './session-authority.ts';
import {
  insertRetainedMessage,
  type Message,
  targetSelectors,
} from './todevice.ts';

export const TO_DEVICE_ROUTING_SQL = `
CREATE TABLE to_device_admissions(kind TEXT NOT NULL,origin TEXT NOT NULL,message_id TEXT NOT NULL,payload_hash TEXT NOT NULL,PRIMARY KEY(kind,origin,message_id));
CREATE TABLE to_device_operations(operation_id TEXT PRIMARY KEY NOT NULL,source TEXT NOT NULL,incarnation TEXT NOT NULL,sequence INTEGER NOT NULL,localpart TEXT NOT NULL,kind TEXT NOT NULL,payload_hash TEXT NOT NULL,payload_json TEXT NOT NULL,UNIQUE(source,incarnation,sequence));
CREATE INDEX to_device_operations_source ON to_device_operations(localpart,source,incarnation,sequence);
CREATE TABLE to_device_routes(route_id TEXT PRIMARY KEY NOT NULL,localpart TEXT NOT NULL,payload_json TEXT NOT NULL,expanded INTEGER NOT NULL);
CREATE INDEX to_device_routes_pending ON to_device_routes(expanded,localpart);
CREATE TABLE to_device_targets(target_id TEXT PRIMARY KEY NOT NULL,route_id TEXT NOT NULL,localpart TEXT NOT NULL,device_id TEXT NOT NULL,device_incarnation TEXT NOT NULL,generation INTEGER NOT NULL,event_json TEXT NOT NULL,state TEXT NOT NULL);
CREATE INDEX to_device_targets_device ON to_device_targets(localpart,device_id,generation,state);
`;

export const TO_DEVICE_ADMISSION_POLICY_SQL = `
ALTER TABLE to_device_admissions ADD COLUMN policy TEXT NOT NULL DEFAULT 'routed' CHECK(policy IN ('legacy','routed'));
`;

export const TO_DEVICE_ROUTE_LOOKUPS_SQL = `
CREATE INDEX to_device_routes_origin ON to_device_routes(json_extract(payload_json,'$.origin.kind'),json_extract(payload_json,'$.origin.origin'),json_extract(payload_json,'$.origin.id'));
CREATE INDEX to_device_routes_pending_owner ON to_device_routes(expanded,localpart,json_extract(payload_json,'$.owner'),json_extract(payload_json,'$.ownerIncarnation'));
CREATE INDEX to_device_routes_pending_recipient ON to_device_routes(expanded,json_extract(payload_json,'$.recipient'),json_extract(payload_json,'$.owner'),json_extract(payload_json,'$.ownerIncarnation'));
`;

export const TO_DEVICE_RESTORE_SQL = `
ALTER TABLE to_device_routes ADD COLUMN restore_pending INTEGER NOT NULL DEFAULT 0;
ALTER TABLE account_auth_publications ADD COLUMN incarnation TEXT;
ALTER TABLE account_auth_publications ADD COLUMN recovered_digests TEXT NOT NULL DEFAULT '[]';
CREATE INDEX to_device_routes_recipient ON to_device_routes(json_extract(payload_json,'$.recipient'),json_extract(payload_json,'$.owner'));
CREATE INDEX to_device_operations_route ON to_device_operations(json_extract(payload_json,'$.value.routeId'));
CREATE TABLE to_device_restore_accounts(incarnation TEXT NOT NULL,localpart TEXT NOT NULL,PRIMARY KEY(incarnation,localpart));
CREATE TABLE to_device_restore_outcomes(incarnation TEXT NOT NULL,route_id TEXT NOT NULL,replayed INTEGER NOT NULL,unavailable INTEGER NOT NULL,unrecoverable INTEGER NOT NULL,PRIMARY KEY(incarnation,route_id));
`;

type Origin = { kind: 'client' | 'federation'; origin: string; id: string };
export type ToDeviceRoute = {
  routeId: string;
  origin: Origin;
  admissionHash: string;
  localpart: string;
  recipient: string;
  owner: string;
  ownerIncarnation: string;
  sender: string;
  type: string;
  selectors: { id: string; content: Json }[];
  // Absent only on historical routes. [] is an authoritative empty decision.
  recipients?: AuthorityFact[];
};
export type ToDeviceIngressReceipt = {
  policy: 'legacy' | 'routed';
  messageId: string;
  messageHash: string;
  routes: ToDeviceRoute[];
};
export type ToDeviceTarget = {
  targetId: string;
  deviceId: string;
  deviceIncarnation: string;
  event: Json;
  creation?: AuthorityFact;
};
type OperationValue =
  | { kind: 'route'; value: ToDeviceRoute }
  | {
    kind: 'expansion';
    value: { routeId: string; targets: ToDeviceTarget[] };
  }
  | {
    kind: 'ack';
    value: { routeId: string; targetIds: string[] };
  }
  | {
    kind: 'cancel';
    value: { routeId: string; targetIds: string[] };
  };
export type ToDeviceOperation = OperationValue & {
  version: 1 | 2;
  operationId: string;
  source: string;
  incarnation: string;
  sequence: number;
  localpart: string;
  payloadHash: string;
};

function digest(value: unknown) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}
function collision(): never {
  throw new MatrixError(
    400,
    'M_BAD_JSON',
    'to-device operation identity changed',
  );
}

export function toDeviceMessageHash(
  sender: string,
  type: string,
  server: string,
  messages: Message[],
) {
  return digest({
    sender,
    type,
    server,
    messages: [...messages].sort((a, b) => {
      const left = canonicalJson([a.user, a.id]),
        right = canonicalJson([b.user, b.id]);
      return left < right ? -1 : left > right ? 1 : 0;
    }),
  });
}

/** One logical receipt owns the hash and expansion policy across direct receive,
 * semantic import and old F1 receipts. A legacy receipt has no recoverable old
 * hash; bind its first retained evidence without ever expanding it again. */
async function admit(
  conn: Conn,
  origin: Origin,
  hash: string,
  policy: 'legacy' | 'routed',
): Promise<{ policy: 'legacy' | 'routed'; fresh: boolean }> {
  const [held] = await conn.query(
    'SELECT payload_hash,policy FROM to_device_admissions WHERE kind=? AND origin=? AND message_id=?',
    [origin.kind, origin.origin, origin.id],
  );
  if (held) {
    if (held.payload_hash !== hash) collision();
    return { policy: held.policy as 'legacy' | 'routed', fresh: false };
  }
  // Earlier semantic readers retained route hashes but not the logical receipt.
  // Compare those as well, including routes for a different recipient.
  for (
    const row of await conn.query(
      "SELECT payload_json FROM to_device_routes WHERE json_extract(payload_json,'$.origin.kind')=? AND json_extract(payload_json,'$.origin.origin')=? AND json_extract(payload_json,'$.origin.id')=?",
      [origin.kind, origin.origin, origin.id],
    )
  ) {
    if (
      (JSON.parse(String(row.payload_json)) as ToDeviceRoute).admissionHash !==
        hash
    ) collision();
  }
  if (
    origin.kind === 'federation' && (await conn.query(
      'SELECT 1 FROM inbound_to_device WHERE origin=? AND message_id=?',
      [origin.origin, origin.id],
    )).length
  ) policy = 'legacy';
  await conn.execute(
    'INSERT INTO to_device_admissions(kind,origin,message_id,payload_hash,policy) VALUES(?,?,?,?,?)',
    [
      origin.kind,
      origin.origin,
      origin.id,
      hash,
      policy,
    ],
  );
  return { policy, fresh: true };
}

export async function checkToDeviceReplay(
  conn: Conn,
  origin: string,
  id: string,
  sender: string,
  type: string,
  server: string,
  messages: Message[],
): Promise<void> {
  await admit(
    conn,
    { kind: 'federation', origin, id },
    toDeviceMessageHash(sender, type, server, messages),
    'legacy',
  );
}

/** A mailbox child references the exact semantic routes committed by the
 * receiving registry. A partial import is not a new expansion authority. */
export async function captureIngressToDevice(
  conn: Conn,
  origin: string,
  id: string,
  sender: string,
  type: string,
  server: string,
  messages: Message[],
): Promise<ToDeviceIngressReceipt> {
  const identity = await tenantAuthority(conn);
  if (!identity) pending('receiving owner authority');
  const messageHash = toDeviceMessageHash(sender, type, server, messages);
  const [admission] = await conn.query(
    "SELECT payload_hash,policy FROM to_device_admissions WHERE kind='federation' AND origin=? AND message_id=?",
    [origin, id],
  );
  if (!admission || admission.payload_hash !== messageHash) collision();
  const receipt: ToDeviceIngressReceipt = {
    policy: admission.policy as ToDeviceIngressReceipt['policy'],
    messageId: id,
    messageHash,
    routes: [],
  };
  if (receipt.policy === 'legacy') return receipt;
  const rows = await conn.query(
    "SELECT payload_json,expanded FROM to_device_routes WHERE json_extract(payload_json,'$.origin.kind')='federation' AND json_extract(payload_json,'$.origin.origin')=? AND json_extract(payload_json,'$.origin.id')=? ORDER BY route_id",
    [origin, id],
  );
  receipt.routes = rows.map((row) => JSON.parse(String(row.payload_json)));
  if (
    receipt.routes.length !== new Set(
          messages.filter((m) => domainOf(m.user) === server).map((m) =>
            m.user
          ),
        ).size * 2
  ) {
    pending('complete signed semantic routes');
  }
  validateIngressToDevice(origin, id, sender, type, server, messages, receipt);
  for (const row of rows) {
    const route: ToDeviceRoute = JSON.parse(String(row.payload_json));
    if (
      route.owner === identity.node &&
      (route.ownerIncarnation !== identity.incarnation ||
        Number(row.expanded) !== 1)
    ) {
      pending('receiving owner expansion');
    }
  }
  return receipt;
}

/** Home validates the frozen manifest against original authenticated input.
 * It never derives new owners from the current control or runs the full EDU. */
function validateIngressToDevice(
  origin: string,
  id: string,
  sender: string,
  type: string,
  server: string,
  messages: Message[],
  receipt: ToDeviceIngressReceipt,
) {
  if (
    !receipt || receipt.messageId !== id ||
    receipt.messageHash !==
      toDeviceMessageHash(sender, type, server, messages) ||
    !['legacy', 'routed'].includes(receipt.policy) ||
    !Array.isArray(receipt.routes)
  ) collision();
  if (receipt.policy === 'legacy') {
    if (receipt.routes.length) collision();
    return;
  }
  const users = new Map<string, Message[]>();
  for (const message of messages) {
    if (domainOf(message.user) !== server) continue;
    const selected = users.get(message.user) ?? [];
    selected.push(message);
    users.set(message.user, selected);
  }
  if (receipt.routes.length !== users.size * 2) collision();
  const seen = new Set<string>();
  for (const route of receipt.routes) {
    const selected = users.get(route.recipient);
    if (
      !selected || seen.has(route.routeId) ||
      route.origin.kind !== 'federation' || route.origin.origin !== origin ||
      route.origin.id !== id || route.admissionHash !== receipt.messageHash ||
      route.sender !== sender || route.type !== type ||
      route.localpart !== localpartOf(route.recipient) ||
      !route.owner || !route.ownerIncarnation ||
      route.routeId !==
        digest([route.origin, route.recipient, {
          node: route.owner,
          incarnation: route.ownerIncarnation,
        }]) ||
      canonicalJson(route.selectors) !==
        canonicalJson(
          selected.map(({ id, content }) => ({ id, content }))
            .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        )
    ) collision();
    seen.add(route.routeId);
  }
  for (const user of users.keys()) {
    const routes = receipt.routes.filter((route) => route.recipient === user);
    if (
      routes.length !== 2 || routes.filter((route) =>
          route.owner === 'home'
        ).length !== 1 ||
      new Set(routes.map((route) => route.owner)).size !== 2
    ) collision();
  }
}

export async function completeIngressToDevice(
  conn: Conn,
  origin: string,
  id: string,
  sender: string,
  type: string,
  server: string,
  messages: Message[],
  receipt: ToDeviceIngressReceipt,
): Promise<void> {
  validateIngressToDevice(origin, id, sender, type, server, messages, receipt);
  const identity = await tenantAuthority(conn);
  if (!identity || identity.node !== 'home') pending('home owner authority');
  if (receipt.policy !== 'routed') collision();
  if (!receipt.routes.length) {
    await admit(
      conn,
      { kind: 'federation', origin, id },
      receipt.messageHash,
      'routed',
    );
  }
  const [admission] = await conn.query(
    "SELECT payload_hash,policy FROM to_device_admissions WHERE kind='federation' AND origin=? AND message_id=?",
    [origin, id],
  );
  if (!admission) pending('signed semantic routes');
  if (admission.payload_hash !== receipt.messageHash) collision();
  if (
    admission.policy === 'legacy' && !(await conn.query(
      'SELECT 1 FROM inbound_to_device WHERE origin=? AND message_id=?',
      [origin, id],
    )).length
  ) pending('original legacy completion');
  for (const route of receipt.routes) {
    const [held] = await conn.query(
      'SELECT payload_json,expanded FROM to_device_routes WHERE route_id=?',
      [route.routeId],
    );
    if (!held) pending('signed semantic routes');
    if (canonicalJson(route) !== held.payload_json) collision();
    if (
      route.owner === 'home' &&
      (route.ownerIncarnation !== identity.incarnation ||
        Number(held.expanded) !== 1)
    ) {
      pending('home owner expansion');
    }
  }
  await conn.execute(
    'INSERT INTO inbound_to_device VALUES(?,?) ON CONFLICT(origin,message_id) DO NOTHING',
    [origin, id],
  );
}

async function appendOperation(
  conn: Conn,
  identity: AuthorityIdentity,
  localpart: string,
  operation: OperationValue,
): Promise<ToDeviceOperation> {
  const incarnation = await localAuthorIncarnation(
    conn,
    identity.node,
    identity.incarnation,
  );
  const sequence = await nextCounter(
    conn,
    canonicalJson(['to-device', identity.node, incarnation]),
  );
  const version = operation.kind === 'route' && operation.value.recipients
    ? 2
    : 1;
  const body = {
    version: version as ToDeviceOperation['version'],
    operationId: canonicalJson([
      identity.node,
      incarnation,
      'to-device',
      sequence,
    ]),
    source: identity.node,
    incarnation,
    sequence,
    localpart,
    ...operation,
  };
  const fact: ToDeviceOperation = { ...body, payloadHash: digest(body) };
  await conn.execute(
    'INSERT INTO to_device_operations VALUES(?,?,?,?,?,?,?,?)',
    [
      fact.operationId,
      fact.source,
      fact.incarnation,
      fact.sequence,
      fact.localpart,
      fact.kind,
      fact.payloadHash,
      canonicalJson(fact),
    ],
  );
  return fact;
}

function targetFor(route: ToDeviceRoute, creation: AuthorityFact) {
  const selector = route.selectors.find(({ id }) => id === creation.deviceId) ??
    (route.selectors.length === 1 && route.selectors[0].id === '*'
      ? route.selectors[0]
      : undefined);
  if (!selector) return;
  return {
    targetId: digest([route.routeId, creation.id]),
    deviceId: creation.deviceId!,
    deviceIncarnation: creation.id,
    creation,
    event: {
      sender: route.sender,
      type: route.type,
      content: selector.content,
    },
  } satisfies ToDeviceTarget;
}

async function queueTarget(
  conn: Conn,
  route: ToDeviceRoute,
  target: ToDeviceTarget,
  generation: number,
) {
  const localpart = localpartOf(route.recipient);
  await insertRetainedMessage(
    conn,
    { localpart, deviceId: target.deviceId, generation },
    target.targetId,
    target.event,
  );
  await conn.execute('INSERT INTO to_device_targets VALUES(?,?,?,?,?,?,?,?)', [
    target.targetId,
    route.routeId,
    localpart,
    target.deviceId,
    target.deviceIncarnation,
    generation,
    canonicalJson(target.event),
    'pending',
  ]);
}

/** Delivery may validate a frozen device, but never substitutes a new one. */
async function expandRoute(
  conn: Conn,
  identity: AuthorityIdentity,
  route: ToDeviceRoute,
  fresh = false,
) {
  if (
    route.owner !== identity.node ||
    route.ownerIncarnation !== identity.incarnation
  ) return;
  const [held] = await conn.query(
    'SELECT expanded,restore_pending FROM to_device_routes WHERE route_id=?',
    [route.routeId],
  );
  if (!held || Number(held.expanded) === 1 || held.restore_pending) return;
  if (!fresh && identity.node !== 'home') {
    const author = await localAuthorIncarnation(
      conn,
      identity.node,
      identity.incarnation,
    );
    if (
      author !== identity.incarnation &&
      (!route.recipients || !(await conn.query(
        'SELECT 1 FROM to_device_restore_accounts WHERE incarnation=? AND localpart=?',
        [author, localpartOf(route.recipient)],
      )).length)
    ) return;
  }
  const [admission] = await conn.query(
    'SELECT policy FROM to_device_admissions WHERE kind=? AND origin=? AND message_id=?',
    [route.origin.kind, route.origin.origin, route.origin.id],
  );
  if (admission?.policy === 'legacy') {
    await conn.execute(
      'UPDATE to_device_routes SET expanded=1 WHERE route_id=?',
      [route.routeId],
    );
    return;
  }
  const localpart = localpartOf(route.recipient);
  if (
    identity.node !== 'home' && !(await conn.query(
      'SELECT 1 FROM account_auth_snapshots WHERE localpart=?',
      [localpart],
    )).length
  ) return; // Missing scope is pending, never proof of absence.
  const targets: ToDeviceTarget[] = [];
  const [user] = await conn.query(
    'SELECT deactivated FROM users WHERE localpart=?',
    [localpart],
  );
  const cancelled: string[] = [];
  if (route.recipients) {
    const active = user && Number(user.deactivated) === 0
      ? new Map((await routingDeviceCreations(conn, localpart)).map((fact) => [
        fact.id,
        fact,
      ]))
      : new Map<string, AuthorityFact>();
    for (const creation of route.recipients) {
      const target = targetFor(route, creation);
      if (!target) collision();
      targets.push(target);
      const [mapped] = await conn.query(
        'SELECT generation FROM authority_devices WHERE localpart=? AND device_id=? AND incarnation=?',
        [localpart, target.deviceId, target.deviceIncarnation],
      );
      const held = active.get(creation.id);
      if (held && canonicalJson(held) !== canonicalJson(creation)) collision();
      if (!held || !mapped) cancelled.push(target.targetId);
      else await queueTarget(conn, route, target, Number(mapped.generation));
    }
  } else if (user && Number(user.deactivated) === 0) {
    const devices = await devicesOfUser(conn, localpart);
    for (
      const selector of targetSelectors(route.selectors.map((selector) => ({
        ...selector,
        user: route.recipient,
      })))
    ) {
      for (const device of devices) {
        if (!selector.wildcard && device.device_id !== selector.id) continue;
        const creation = await registryDevice(
          conn,
          localpart,
          device.device_id,
        );
        if (
          !creation ||
          !await authorityFactOwnerMatches(
            conn,
            creation,
            identity.node,
            identity.incarnation,
          )
        ) continue;
        if (
          (await conn.query(
            "SELECT 1 FROM authority_facts WHERE localpart=? AND kind='delete' AND json_extract(payload,'$.target')=?",
            [localpart, creation.id],
          )).length
        ) continue;
        const [mapping] = await conn.query(
          'SELECT incarnation FROM authority_devices WHERE localpart=? AND device_id=? AND generation=?',
          [localpart, device.device_id, device.generation],
        );
        if (mapping?.incarnation !== creation.id) continue;
        const target = targetFor(route, creation);
        if (!target) collision();
        await queueTarget(conn, route, target, device.generation);
        targets.push(target);
      }
    }
  }
  await appendOperation(conn, identity, route.localpart, {
    kind: 'expansion',
    value: { routeId: route.routeId, targets },
  });
  if (cancelled.length) {
    await appendOperation(conn, identity, route.localpart, {
      kind: 'cancel',
      value: { routeId: route.routeId, targetIds: cancelled.sort() },
    });
  }
  await conn.execute(
    'UPDATE to_device_routes SET expanded=1 WHERE route_id=?',
    [route.routeId],
  );
}

/** Called in the existing send/receive transaction before its receipt commits.
 * Remote destinations remain the existing reliable-EDU/egress owner's work. */
export async function routeToDeviceMessages(
  conn: Conn,
  origin: Origin,
  sender: string,
  type: string,
  server: string,
  messages: Message[],
  limits: KeyLimits,
  sourceLocalpart?: string,
  policy?: 'legacy',
): Promise<boolean> {
  const identity = await tenantAuthority(conn);
  const admissionHash = toDeviceMessageHash(sender, type, server, messages);
  const admission = await admit(
    conn,
    origin,
    admissionHash,
    identity && policy !== 'legacy' ? 'routed' : 'legacy',
  );
  if (!identity || admission.policy === 'legacy') return false;
  // Imported selectors remain the durable obligation. A second ingress cannot
  // reconstruct a new destination set from its current registry/control map.
  if (!admission.fresh) {
    if (origin.kind === 'federation') {
      const covered = new Set<string>();
      for (
        const row of await conn.query(
          "SELECT payload_json,expanded FROM to_device_routes WHERE json_extract(payload_json,'$.origin.kind')=? AND json_extract(payload_json,'$.origin.origin')=? AND json_extract(payload_json,'$.origin.id')=?",
          [origin.kind, origin.origin, origin.id],
        )
      ) {
        const route: ToDeviceRoute = JSON.parse(String(row.payload_json));
        if (
          route.owner === identity.node &&
          route.ownerIncarnation === identity.incarnation &&
          Number(row.expanded) === 1
        ) covered.add(route.recipient);
      }
      // One imported recipient proves the message hash, not completion of all
      // receiving-owner work. Keep a direct retry pending until its original
      // routes actually arrive and apply; never rebuild from current control.
      for (const message of messages) {
        if (domainOf(message.user) === server && !covered.has(message.user)) {
          pending('retained recipient routes');
        }
      }
    }
    return true;
  }
  const users = new Map<string, Message[]>();
  for (const message of messages) {
    if (domainOf(message.user) !== server) continue;
    // Enforce new-request admission once, before retaining the route. Deferred
    // destination expansion must not recheck a later receiver configuration.
    bounded(
      [{ sender, type, content: message.content }],
      limits.maxrequestbytes,
    );
    let selected = users.get(message.user);
    if (!selected) users.set(message.user, selected = []);
    selected.push(message);
  }
  for (const [recipient, selected] of users) {
    const localpart = sourceLocalpart ?? localpartOf(recipient);
    const [user] = await conn.query(
      'SELECT deactivated FROM users WHERE localpart=?',
      [localpartOf(recipient)],
    );
    const candidates = Number(user?.deactivated) === 1
      ? []
      : await routingDeviceCreations(conn, localpartOf(recipient));
    for (
      const owner of [
        { node: 'home', incarnation: identity.homeIncarnation },
        { node: identity.edgeNode, incarnation: identity.edgeIncarnation },
      ]
    ) {
      const route: ToDeviceRoute = {
        routeId: digest([origin, recipient, owner]),
        origin,
        admissionHash,
        localpart,
        recipient,
        owner: owner.node,
        ownerIncarnation: owner.incarnation,
        sender,
        type,
        selectors: selected.map(({ id, content }) => ({ id, content }))
          .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      };
      route.recipients = [];
      for (const fact of candidates) {
        if (
          targetFor(route, fact) &&
          await authorityFactOwnerMatches(
            conn,
            fact,
            owner.node,
            owner.incarnation,
          )
        ) {
          route.recipients.push(fact);
        }
      }
      const encoded = canonicalJson(route);
      const [held] = await conn.query(
        'SELECT payload_json FROM to_device_routes WHERE route_id=?',
        [route.routeId],
      );
      if (held) {
        if (held.payload_json !== encoded) collision();
      } else {
        await conn.execute(
          'INSERT INTO to_device_routes(route_id,localpart,payload_json,expanded) VALUES(?,?,?,0)',
          [
            route.routeId,
            localpart,
            encoded,
          ],
        );
        await appendOperation(conn, identity, localpart, {
          kind: 'route',
          value: route,
        });
      }
      await expandRoute(conn, identity, route, true);
    }
  }
  return true;
}

export async function captureToDeviceOperations(
  conn: Conn,
  localpart: string,
  cuts: ReadonlyMap<string, number> = new Map(),
): Promise<ToDeviceOperation[]> {
  const identity = await tenantAuthority(conn);
  if (!identity) return [];
  for (
    const row of await conn.query(
      "SELECT payload_json FROM to_device_routes WHERE expanded=0 AND localpart=? AND json_extract(payload_json,'$.owner')=? AND json_extract(payload_json,'$.ownerIncarnation')=?",
      [localpart, identity.node, identity.incarnation],
    )
  ) {
    await expandRoute(
      conn,
      identity,
      JSON.parse(String(row.payload_json)),
    );
  }
  const rows = [];
  for (
    const author of await localAuthorIncarnations(
      conn,
      identity.node,
      identity.incarnation,
    )
  ) {
    const after = cuts.get(author) ?? 0;
    if (!Number.isSafeInteger(after) || after < 0) {
      throw new TypeError('invalid to-device source cut');
    }
    rows.push(
      ...await conn.query(
        'SELECT rowid AS admitted,payload_json FROM to_device_operations WHERE localpart=? AND source=? AND incarnation=? AND sequence>? ORDER BY sequence',
        [localpart, identity.node, author, after],
      ),
    );
  }
  // A disposition can follow an expansion in a different author namespace.
  rows.sort((a, b) => Number(a.admitted) - Number(b.admitted));
  return rows.map((row) =>
    JSON.parse(String(row.payload_json)) as ToDeviceOperation
  );
}

/** Auth readiness discharges the recipient's dependency, regardless of which
 * sender owns the retained route stream. Expansion keeps its original identity
 * and is atomic with the snapshot installation; an expanded selector is final. */
export async function resumePendingToDeviceRoutes(
  conn: Conn,
  recipient: string,
): Promise<void> {
  // A freshness-only auth renewal must not revisit semantic authority when
  // there is no pending recipient work. This probe is an indexed existence
  // check, not a scan/parse of foreign retained payloads.
  if (
    !(await conn.query(
      "SELECT 1 FROM to_device_routes WHERE expanded=0 AND json_extract(payload_json,'$.recipient')=? LIMIT 1",
      [recipient],
    )).length
  ) return;
  const identity = await tenantAuthority(conn);
  if (!identity) return;
  const pending = await conn.query(
    "SELECT payload_json FROM to_device_routes WHERE expanded=0 AND json_extract(payload_json,'$.recipient')=? AND json_extract(payload_json,'$.owner')=? AND json_extract(payload_json,'$.ownerIncarnation')=?",
    [recipient, identity.node, identity.incarnation],
  );
  if (!pending.length) return;
  for (const row of pending) {
    await expandRoute(
      conn,
      identity,
      JSON.parse(String(row.payload_json)),
    );
  }
}

/** Publication positions are local. Only the exact targets in the actually
 * issued prefix become exportable ACK facts, in the transaction deleting them. */
export async function acknowledgeToDeviceTargets(
  conn: Conn,
  device: DeviceIdentity,
  cut: number,
): Promise<boolean> {
  const identity = await tenantAuthority(conn);
  if (!identity) return false;
  const rows = await conn.query(
    "SELECT t.target_id,t.route_id,r.payload_json FROM to_device_inbox i JOIN to_device_targets t ON t.target_id=i.source_id JOIN to_device_routes r ON r.route_id=t.route_id WHERE i.localpart=? AND i.device_id=? AND i.generation=? AND i.msg_pos<=? AND t.state='pending'",
    [device.localpart, device.deviceId, device.generation, cut],
  );
  return await finishTargets(conn, identity, rows, 'ack');
}

/** Lifecycle removal cancels its old incarnation's obligations; it is never a
 * client ACK and can never attach accepted material to a replacement device. */
export async function cancelToDeviceTargets(
  conn: Conn,
  localpart: string,
  deviceId: string,
): Promise<void> {
  const identity = await tenantAuthority(conn);
  if (!identity) return;
  const rows = await conn.query(
    "SELECT t.target_id,t.route_id,r.payload_json FROM to_device_targets t JOIN to_device_routes r ON r.route_id=t.route_id WHERE t.localpart=? AND t.device_id=? AND t.state='pending'",
    [localpart, deviceId],
  );
  await finishTargets(conn, identity, rows, 'cancel');
}

async function finishTargets(
  conn: Conn,
  identity: AuthorityIdentity,
  rows: Record<string, unknown>[],
  kind: 'ack' | 'cancel',
): Promise<boolean> {
  const routes = new Map<string, { route: ToDeviceRoute; ids: string[] }>();
  for (const row of rows) {
    const route: ToDeviceRoute = JSON.parse(String(row.payload_json));
    if (
      route.owner !== identity.node ||
      route.ownerIncarnation !== identity.incarnation
    ) continue;
    let group = routes.get(route.routeId);
    if (!group) routes.set(route.routeId, group = { route, ids: [] });
    group.ids.push(String(row.target_id));
  }
  for (const { route, ids } of routes.values()) {
    for (const id of ids) {
      await conn.execute(
        "UPDATE to_device_targets SET state=? WHERE target_id=? AND state='pending'",
        [kind, id],
      );
    }
    await appendOperation(conn, identity, route.localpart, {
      kind,
      value: { routeId: route.routeId, targetIds: ids.sort() },
    });
  }
  return routes.size > 0;
}

function requiredText(value: unknown): string {
  if (typeof value !== 'string' || !value) collision();
  return value;
}

/** The destination attests the exact creation it expanded. A sender may deliver
 * to a local account outside its own replicated scope; learning that disposition
 * must not require importing the recipient's account/session authority. */
function creationOf(raw: unknown): AuthorityFact {
  const row = object(raw, 'to-device target creation');
  const node = requiredText(row.node),
    incarnation = requiredText(row.incarnation);
  if (
    row.kind !== 'device' || !Number.isSafeInteger(row.seq) ||
    Number(row.seq) < 1
  ) collision();
  const id = canonicalJson([node, incarnation, row.seq]);
  const predecessors = row.predecessors;
  if (
    Object.hasOwn(row, 'predecessors') &&
    !validDevicePredecessors(predecessors, id)
  ) collision();
  const fact: AuthorityFact = {
    id,
    node,
    incarnation,
    seq: Number(row.seq),
    localpart: requiredText(row.localpart),
    kind: 'device',
    deviceId: requiredText(row.deviceId),
    ...(predecessors ? { predecessors: predecessors as string[] } : {}),
  };
  if (canonicalJson(fact) !== canonicalJson(raw)) collision();
  return fact;
}

/** Decode an immutable operation, not a row clone. No local generation or
 * publication position exists on this wire. */
function operationOf(raw: unknown, server: string): ToDeviceOperation {
  const row = object(raw, 'to-device operation');
  const source = requiredText(row.source),
    incarnation = requiredText(row.incarnation);
  const localpart = requiredText(row.localpart), sequence = row.sequence;
  if (
    (row.version !== 1 && row.version !== 2) ||
    !Number.isSafeInteger(sequence) || Number(sequence) < 1
  ) collision();
  const input = object(row.value, 'to-device operation value');
  let operation: OperationValue;
  if (row.kind === 'route') {
    const origin = object(input.origin, 'to-device origin');
    if (origin.kind !== 'client' && origin.kind !== 'federation') collision();
    if (!Array.isArray(input.selectors)) collision();
    limitEntries(input.selectors.length, config().e2ee.maxkeys);
    const selectors = input.selectors.map((raw) => {
      const selector = object(raw, 'to-device selector');
      const content = object(selector.content, 'to-device content');
      bounded(content, config().e2ee.maxkeybytes);
      return { id: requiredText(selector.id), content };
    }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    if (new Set(selectors.map(({ id }) => id)).size !== selectors.length) {
      collision();
    }
    const value: ToDeviceRoute = {
      routeId: requiredText(input.routeId),
      origin: {
        kind: origin.kind,
        origin: requiredText(origin.origin),
        id: requiredText(origin.id),
      },
      admissionHash: requiredText(input.admissionHash),
      localpart,
      recipient: requiredText(input.recipient),
      owner: requiredText(input.owner),
      ownerIncarnation: requiredText(input.ownerIncarnation),
      sender: requiredText(input.sender),
      type: requiredText(input.type),
      selectors,
    };
    if (row.version === 2) {
      if (!Array.isArray(input.recipients)) collision();
      value.recipients = input.recipients.map(creationOf)
        .sort((a, b) => a.deviceId! < b.deviceId! ? -1 : 1);
      if (
        new Set(value.recipients.map((fact) => fact.deviceId)).size !==
          value.recipients.length ||
        value.recipients.some((fact) =>
          fact.node !== value.owner ||
          fact.localpart !== localpartOf(value.recipient) ||
          !targetFor(value, fact)
        )
      ) collision();
    }
    if (
      !/^[a-f0-9]{64}$/.test(value.admissionHash) ||
      !/^@[^:]+:.+$/.test(value.recipient) ||
      domainOf(value.recipient) !== server ||
      !/^@[^:]+:.+$/.test(value.sender) ||
      domainOf(value.sender) !== value.origin.origin ||
      (value.origin.kind === 'client'
        ? value.origin.origin !== server ||
          localpartOf(value.sender) !== localpart
        : localpartOf(value.recipient) !== localpart) ||
      value.routeId !==
        digest([value.origin, value.recipient, {
          node: value.owner,
          incarnation: value.ownerIncarnation,
        }])
    ) collision();
    operation = { kind: 'route', value };
  } else if (row.version !== 1) collision();
  else if (row.kind === 'expansion') {
    if (!Array.isArray(input.targets)) collision();
    const targets = input.targets.map((raw) => {
      const target = object(raw, 'to-device target');
      const event = object(target.event, 'to-device event');
      // This is evidence of an already-admitted selector, checked against its
      // retained route below, not a new request under the receiver's limits.
      return {
        targetId: requiredText(target.targetId),
        deviceId: requiredText(target.deviceId),
        deviceIncarnation: requiredText(target.deviceIncarnation),
        event,
        ...(Object.hasOwn(target, 'creation')
          ? { creation: creationOf(target.creation) }
          : {}),
      };
    });
    if (
      new Set(targets.map(({ targetId }) => targetId)).size !== targets.length
    ) collision();
    operation = {
      kind: 'expansion',
      value: { routeId: requiredText(input.routeId), targets },
    };
  } else if (row.kind === 'ack' || row.kind === 'cancel') {
    if (!Array.isArray(input.targetIds)) collision();
    const targetIds = input.targetIds.map(requiredText).sort();
    if (new Set(targetIds).size !== targetIds.length || !targetIds.length) {
      collision();
    }
    operation = {
      kind: row.kind,
      value: { routeId: requiredText(input.routeId), targetIds },
    };
  } else collision();
  const body = {
    version: row.version as ToDeviceOperation['version'],
    operationId: canonicalJson([source, incarnation, 'to-device', sequence]),
    source,
    incarnation,
    sequence: Number(sequence),
    localpart,
    ...operation,
  };
  const fact: ToDeviceOperation = { ...body, payloadHash: digest(body) };
  if (canonicalJson(fact) !== canonicalJson(raw)) collision();
  return fact;
}

function pending(message: string): never {
  throw new MatrixError(
    503,
    'M_UNAVAILABLE',
    'to-device operation awaits ' + message,
  );
}

/** The authenticated adapter supplies the current source. Retain foreign
 * expansion/ACK facts as evidence only; only this file's own registry can insert
 * or delete its inbox. Fact, local expansion and local source intent share the
 * caller's transaction, so a link ACK cannot outrun destination application. */
export async function importToDeviceOperation(
  conn: Conn,
  raw: unknown,
  expected: { source: string; incarnation: string; localpart: string },
  server: string,
  restoreRecipient?: string,
): Promise<void> {
  const fact = operationOf(raw, server), identity = await tenantAuthority(conn);
  if (!identity) pending('authority');
  const owners = [{ node: 'home', incarnation: identity.homeIncarnation }, {
    node: identity.edgeNode,
    incarnation: identity.edgeIncarnation,
  }];
  const authorOwner = owners.find(({ node }) => node === fact.source);
  if (
    fact.source !== expected.source ||
    fact.incarnation !== expected.incarnation ||
    fact.localpart !== expected.localpart ||
    !authorOwner ||
    !await selectedAuthorMatches(
      conn,
      authorOwner.node,
      authorOwner.incarnation,
      fact.incarnation,
    )
  ) collision();
  if (fact.kind === 'route') {
    if (
      restoreRecipient && (fact.value.recipient !== restoreRecipient ||
        fact.value.owner !== identity.node)
    ) collision();
    await admit(conn, fact.value.origin, fact.value.admissionHash, 'routed');
  }
  const encoded = canonicalJson(fact);
  const [held] = await conn.query(
    'SELECT payload_json FROM to_device_operations WHERE operation_id=? OR (source=? AND incarnation=? AND sequence=?)',
    [fact.operationId, fact.source, fact.incarnation, fact.sequence],
  );
  if (held) {
    if (held.payload_json !== encoded) collision();
    if (restoreRecipient && fact.kind === 'route') {
      await conn.execute(
        'UPDATE to_device_routes SET restore_pending=1 WHERE route_id=? AND expanded=0',
        [fact.value.routeId],
      );
    }
    return;
  }
  if (fact.kind === 'route') {
    const route = fact.value;
    if (
      !owners.some((owner) =>
        owner.node === route.owner &&
        owner.incarnation === route.ownerIncarnation
      )
    ) collision();
    for (const creation of route.recipients ?? []) {
      if (
        !await authorityFactOwnerMatches(
          conn,
          creation,
          route.owner,
          route.ownerIncarnation,
        )
      ) collision();
    }
    const [prior] = await conn.query(
      'SELECT payload_json FROM to_device_routes WHERE route_id=?',
      [route.routeId],
    );
    if (prior) {
      if (prior.payload_json !== canonicalJson(route)) collision();
      if (restoreRecipient) {
        await conn.execute(
          'UPDATE to_device_routes SET restore_pending=1 WHERE route_id=? AND expanded=0',
          [route.routeId],
        );
      }
    } else {
      await conn.execute(
        'INSERT INTO to_device_routes(route_id,localpart,payload_json,expanded,restore_pending) VALUES(?,?,?,0,?)',
        [
          route.routeId,
          route.localpart,
          canonicalJson(route),
          Number(restoreRecipient !== undefined),
        ],
      );
    }
  } else {
    const [row] = await conn.query(
      'SELECT payload_json FROM to_device_routes WHERE route_id=?',
      [fact.value.routeId],
    );
    if (!row) pending('route');
    const route: ToDeviceRoute = JSON.parse(String(row.payload_json));
    if (
      restoreRecipient && (route.recipient !== restoreRecipient ||
        route.owner !== identity.node)
    ) collision();
    if (
      route.localpart !== fact.localpart || route.owner !== fact.source ||
      route.ownerIncarnation !== authorOwner.incarnation
    ) {
      throw new MatrixError(
        400,
        'M_BAD_JSON',
        'to-device disposition differs from destination owner',
      );
    }
    const [expanded] = await conn.query(
      "SELECT payload_json FROM to_device_operations WHERE kind='expansion' AND json_extract(payload_json,'$.value.routeId')=?",
      [route.routeId],
    );
    if (fact.kind === 'expansion') {
      if (
        route.recipients && canonicalJson(fact.value.targets) !==
          canonicalJson(
            route.recipients.map((creation) => targetFor(route, creation)),
          )
      ) {
        collision();
      }
      if (
        expanded &&
        canonicalJson(
            (JSON.parse(String(expanded.payload_json)) as ToDeviceOperation)
              .value,
          ) !== canonicalJson(fact.value)
      ) collision();
      const devices = new Set<string>();
      for (const target of fact.value.targets) {
        const selector = route.selectors.find(({ id }) =>
          id === target.deviceId
        ) ??
          (route.selectors.length === 1 && route.selectors[0].id === '*'
            ? route.selectors[0]
            : undefined);
        const event = {
          sender: route.sender,
          type: route.type,
          content: selector?.content,
        };
        if (
          !selector || devices.has(target.deviceId) ||
          target.targetId !==
            digest([route.routeId, target.deviceIncarnation]) ||
          canonicalJson(event) !== canonicalJson(target.event)
        ) {
          throw new MatrixError(
            400,
            'M_BAD_JSON',
            'to-device target differs from selector',
          );
        }
        devices.add(target.deviceId);
        const [heldCreation] = await conn.query(
          "SELECT node,incarnation,payload FROM authority_facts WHERE id=? AND localpart=? AND kind='device'",
          [target.deviceIncarnation, localpartOf(route.recipient)],
        );
        // Old retained source facts can use an already authenticated creation;
        // new expansions carry it as immutable disposition evidence only.
        const creation = target.creation ?? (heldCreation
          ? creationOf(JSON.parse(String(heldCreation.payload)))
          : undefined);
        if (!creation) pending('target incarnation');
        if (
          creation.id !== target.deviceIncarnation ||
          creation.localpart !== localpartOf(route.recipient) ||
          !await authorityFactOwnerMatches(
            conn,
            creation,
            route.owner,
            route.ownerIncarnation,
          ) ||
          creation.deviceId !== target.deviceId ||
          (heldCreation &&
            canonicalJson(creation) !==
              canonicalJson(JSON.parse(String(heldCreation.payload))))
        ) {
          throw new MatrixError(
            400,
            'M_BAD_JSON',
            'to-device target differs from destination registry',
          );
        }
      }
    } else {
      const targets = new Set(
        originalTargets(route, expanded)?.map(({ targetId }) => targetId),
      );
      if (!expanded && !route.recipients) pending('expansion');
      if (fact.value.targetIds.some((id) => !targets.has(id))) {
        throw new MatrixError(
          400,
          'M_BAD_JSON',
          'to-device target differs from expansion',
        );
      }
    }
  }
  await conn.execute(
    'INSERT INTO to_device_operations VALUES(?,?,?,?,?,?,?,?)',
    [
      fact.operationId,
      fact.source,
      fact.incarnation,
      fact.sequence,
      fact.localpart,
      fact.kind,
      fact.payloadHash,
      encoded,
    ],
  );
  if (fact.kind === 'route' && !restoreRecipient) {
    await expandRoute(conn, identity, fact.value);
  }
}

function originalTargets(
  route: ToDeviceRoute,
  expanded?: Record<string, unknown>,
) {
  if (expanded) {
    const fact = JSON.parse(String(expanded.payload_json)) as Extract<
      ToDeviceOperation,
      { kind: 'expansion' }
    >;
    return fact.value.targets;
  }
  return route.recipients?.map((creation) => targetFor(route, creation)!);
}

/** An archived prefix cannot be observed by a client until its receipts have
 * been reconciled. Keep the immutable targets; allocate new inbox positions on
 * publication so an offline sync cannot acknowledge past the withheld work. */
export async function prepareToDeviceRestore(conn: Conn, owner: string) {
  await conn.execute(
    "UPDATE to_device_routes SET restore_pending=1 WHERE json_extract(payload_json,'$.owner')=? AND restore_pending=0",
    [owner],
  );
  await conn.execute(`DELETE FROM to_device_inbox WHERE source_id IN (
    SELECT t.target_id FROM to_device_targets t JOIN to_device_routes r ON r.route_id=t.route_id WHERE r.restore_pending=1
  )`);
}

/** Material held by the home tenant, including edge-authored facts. */
export async function toDeviceRestoreEvidence(
  conn: Conn,
  recipient: string,
  owner: string,
): Promise<ToDeviceOperation[]> {
  return (await conn.query(
    `SELECT o.payload_json FROM to_device_routes r
    JOIN to_device_operations o ON json_extract(o.payload_json,'$.value.routeId')=r.route_id
    WHERE json_extract(r.payload_json,'$.recipient')=? AND json_extract(r.payload_json,'$.owner')=?`,
    [recipient, owner],
  )).map((row) => JSON.parse(String(row.payload_json)));
}

/** A missing projection is final only once its exact authority is known, or
 * the account is terminal. Route/expansion evidence authenticates a target,
 * but is not a substitute for installing its creation in the registry. */
export function requireRestoreTargetDisposition(
  accountActive: boolean,
  creationKnown: boolean,
) {
  if (accountActive && !creationKnown) {
    throw new LinkError(
      'LINK_UNAVAILABLE',
      'to-device restore awaits target creation',
      503,
    );
  }
}

/** Called only at the authenticated end of the recipient's historical cut.
 * No current registry lookup is allowed to decide who originally received it. */
export async function reconcileToDeviceRestore(
  conn: Conn,
  recipient: string,
  pairing: string,
  incarnation: string,
  owner: string,
) {
  const localpart = localpartOf(recipient);
  if (
    (await conn.query(
      'SELECT 1 FROM to_device_restore_accounts WHERE incarnation=? AND localpart=?',
      [incarnation, localpart],
    )).length
  ) return;
  const [auth] = await conn.query(
    'SELECT incarnation FROM account_auth_publications WHERE localpart=? AND pairing=?',
    [localpart, pairing],
  );
  if (auth?.incarnation !== incarnation) {
    throw new LinkError(
      'LINK_UNAVAILABLE',
      'to-device restore awaits issuer recovery',
      503,
    );
  }
  const active = new Set(
    (await routingDeviceCreations(conn, localpart)).map(({ id }) => id),
  );
  const [user] = await conn.query(
    'SELECT deactivated FROM users WHERE localpart=?',
    [localpart],
  );
  const accountActive = Boolean(user && Number(user.deactivated) === 0);
  const rows = await conn.query(
    `SELECT payload_json FROM to_device_routes WHERE restore_pending=1
    AND json_extract(payload_json,'$.recipient')=? AND json_extract(payload_json,'$.owner')=?`,
    [recipient, owner],
  );
  for (const row of rows) {
    const route = JSON.parse(String(row.payload_json)) as ToDeviceRoute;
    const evidence = await conn.query(
      "SELECT kind,payload_json FROM to_device_operations WHERE json_extract(payload_json,'$.value.routeId')=? AND kind<>'route'",
      [route.routeId],
    );
    const targets = originalTargets(
      route,
      evidence.find((fact) => fact.kind === 'expansion'),
    );
    const terminal = new Map<string, 'ack' | 'cancel'>();
    for (const fact of evidence) {
      const op = JSON.parse(String(fact.payload_json)) as ToDeviceOperation;
      if (op.kind === 'ack' || op.kind === 'cancel') {
        for (const id of op.value.targetIds) terminal.set(id, op.kind);
      }
    }
    let replayed = 0, unavailable = 0;
    for (const target of targets ?? []) {
      const [prior] = await conn.query(
        'SELECT state FROM to_device_targets WHERE target_id=?',
        [target.targetId],
      );
      const proof = terminal.get(target.targetId);
      if (proof || (prior && prior.state !== 'pending')) {
        if (proof && prior?.state === 'pending') {
          await conn.execute(
            'UPDATE to_device_targets SET state=? WHERE target_id=?',
            [proof, target.targetId],
          );
        }
        continue;
      }
      const [device] = await conn.query(
        `SELECT a.generation FROM authority_devices a JOIN devices d
         ON d.localpart=a.localpart AND d.device_id=a.device_id AND d.generation=a.generation
         WHERE a.localpart=? AND a.device_id=? AND a.incarnation=?`,
        [localpart, target.deviceId, target.deviceIncarnation],
      );
      if (
        !accountActive || !device ||
        !active.has(target.deviceIncarnation)
      ) {
        const [creation] = accountActive
          ? await conn.query(
            "SELECT 1 FROM authority_facts WHERE id=? AND localpart=? AND kind='device'",
            [target.deviceIncarnation, localpart],
          )
          : [];
        requireRestoreTargetDisposition(accountActive, Boolean(creation));
        unavailable++;
        continue;
      }
      if (prior) {
        await conn.execute('DELETE FROM to_device_targets WHERE target_id=?', [
          target.targetId,
        ]);
      }
      await queueTarget(conn, route, target, Number(device.generation));
      replayed++;
    }
    await conn.execute(
      'INSERT INTO to_device_restore_outcomes VALUES(?,?,?,?,?)',
      [
        incarnation,
        route.routeId,
        replayed,
        unavailable,
        Number(targets === undefined),
      ],
    );
    await conn.execute(
      'UPDATE to_device_routes SET restore_pending=0,expanded=1 WHERE route_id=?',
      [route.routeId],
    );
  }
  await conn.execute('INSERT INTO to_device_restore_accounts VALUES(?,?)', [
    incarnation,
    localpart,
  ]);
  await resumePendingToDeviceRoutes(conn, recipient);
}

export async function toDeviceRestoreStatus(conn: Conn, incarnation: string) {
  const [row] = await conn.query(
    'SELECT COALESCE(SUM(replayed),0) AS replayed,COALESCE(SUM(unavailable),0) AS unavailable,COALESCE(SUM(unrecoverable),0) AS unrecoverable FROM to_device_restore_outcomes WHERE incarnation=?',
    [incarnation],
  );
  return {
    replayed: Number(row.replayed),
    unavailable: Number(row.unavailable),
    unrecoverable: Number(row.unrecoverable),
  };
}
