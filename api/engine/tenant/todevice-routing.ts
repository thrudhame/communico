// Owner-local to-device source intent. Semantic link exchange is composed by
// facade/todevice.ts; this module never opens another file or does network I/O.
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { config } from '#engine/config.ts';
import { domainOf, localpartOf } from '#engine/ids.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { Conn } from '#engine/store/db.ts';
import { nextCounter } from './accountdata.ts';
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
  type AuthorityIdentity,
  registryDevice,
  tenantAuthority,
  tenantAuthoritySources,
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

export const TO_DEVICE_RETAINED_ROUTES_SQL = `
CREATE INDEX to_device_operations_retained_route ON to_device_operations(localpart,source,incarnation,json_extract(payload_json,'$.value.routeId'),sequence) WHERE kind='route' AND json_type(payload_json,'$.value.creations') IS NOT NULL;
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
  /** Only a retained request carries an exact archive/live creation cut. */
  creations?: string[];
};
export type ArchiveDeviceView = ReadonlyMap<string, readonly string[] | null>;
export type ToDeviceIngressReceipt = {
  policy: 'legacy' | 'routed';
  messageId: string;
  messageHash: string;
  routes: ToDeviceRoute[];
  outcomes?: ToDeviceOperation[];
};
export type ArchivedIngressRouting = {
  receipt: ToDeviceIngressReceipt;
  outcomes: ToDeviceOperation[];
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
  version: 1;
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

/** Compare without admitting: disposition evidence cannot create its route. */
async function compareToDeviceAdmission(
  conn: Conn,
  origin: Origin,
  hash: string,
): Promise<'legacy' | 'routed' | null> {
  const [held] = await conn.query(
    'SELECT payload_hash,policy FROM to_device_admissions WHERE kind=? AND origin=? AND message_id=?',
    [origin.kind, origin.origin, origin.id],
  );
  if (held) {
    if (held.payload_hash !== hash) collision();
    return held.policy as 'legacy' | 'routed';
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
  return null;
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
  const held = await compareToDeviceAdmission(conn, origin, hash);
  if (held !== null) return { policy: held, fresh: false };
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

function routeOwnerSet(routes: readonly ToDeviceRoute[]): string {
  return canonicalJson(
    routes
      .map((r) => [r.owner, r.ownerIncarnation] as const)
      .sort((a, b) =>
        a[0] !== b[0]
          ? (a[0] < b[0] ? -1 : 1)
          : a[1] !== b[1]
          ? (a[1] < b[1] ? -1 : 1)
          : 0
      ),
  );
}

/** A mailbox child references the exact semantic routes committed by the
 * receiving registry. A partial import is not a new expansion authority. */
export async function captureIngressToDevice(
  conn: Pick<Conn, 'query'>,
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
  const recipients = new Set(
    messages.filter((m) => domainOf(m.user) === server).map((m) => m.user),
  );
  if (recipients.size === 0) {
    if (receipt.routes.length) collision();
  } else {
    let expectedOwners: string | undefined;
    for (const user of recipients) {
      const userRoutes = receipt.routes.filter((r) => r.recipient === user);
      const owners = routeOwnerSet(userRoutes);
      if (
        userRoutes.length < 2 ||
        userRoutes.filter((r) => r.owner === 'home').length !== 1 ||
        new Set(userRoutes.map((r) => r.owner)).size !== userRoutes.length ||
        (expectedOwners !== undefined && expectedOwners !== owners)
      ) {
        pending('complete signed semantic routes');
      }
      expectedOwners ??= owners;
    }
    if (
      receipt.routes.some((r) => !recipients.has(r.recipient)) ||
      !receipt.routes.some((r) =>
        r.owner === identity.node && r.ownerIncarnation === identity.incarnation
      )
    ) {
      pending('complete signed semantic routes');
    }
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

async function routeOutcomes(conn: Pick<Conn, 'query'>, route: ToDeviceRoute) {
  return (await conn.query(
    "SELECT payload_json FROM to_device_operations WHERE source=? AND incarnation=? AND localpart=? AND kind<>'route' AND json_extract(payload_json,'$.value.routeId')=? ORDER BY sequence",
    [route.owner, route.ownerIncarnation, route.localpart, route.routeId],
  )).map((row) => JSON.parse(String(row.payload_json)) as ToDeviceOperation);
}

export type ArchivedRouteEvidence = {
  view: string[] | null;
  outcomes: ToDeviceOperation[];
};

export async function archivedRouteEvidence(
  conn: Pick<Conn, 'query'>,
  route: ToDeviceRoute,
  view: string[] | null,
  homeIncarnation: string,
): Promise<ArchivedRouteEvidence | undefined> {
  if (route.ownerIncarnation !== homeIncarnation) return undefined;
  return { view, outcomes: await routeOutcomes(conn, route) };
}

/** An archived admission is distinct from an unevaluated envelope, including
 * when the server mailbox has not yet recorded its independently saved child. */
export async function archivedIngressRouting(
  conn: Pick<Conn, 'query'>,
  predecessor: { node: string; incarnation: string },
  origin: string,
  id: string,
  sender: string,
  type: string,
  server: string,
  messages: Message[],
): Promise<ArchivedIngressRouting | null> {
  const [admission] = await conn.query(
    "SELECT 1 FROM to_device_admissions WHERE kind='federation' AND origin=? AND message_id=?",
    [origin, id],
  );
  if (!admission) return null;
  const identity = await tenantAuthority(conn);
  if (
    identity?.node !== predecessor.node ||
    identity.incarnation !== predecessor.incarnation
  ) collision();
  const receipt = await captureIngressToDevice(
    conn,
    origin,
    id,
    sender,
    type,
    server,
    messages,
  );
  const outcomes: ToDeviceOperation[] = [];
  for (const route of receipt.routes) {
    if (
      route.owner === 'home'
        ? route.ownerIncarnation !== identity.homeIncarnation
        : route.owner !== identity.node ||
          route.ownerIncarnation !== identity.incarnation
    ) collision();
    const facts = await routeOutcomes(conn, route);
    if (
      route.owner !== 'home' && !facts.some((fact) => fact.kind === 'expansion')
    ) {
      pending('original facade expansion');
    }
    outcomes.push(...facts);
  }
  return { receipt, outcomes };
}

/** The original facade's outcomes are evidence, not new delivery work. Only
 * the existing home route may run its first expansion, in this transaction. */
export async function completeArchivedIngressRouting(
  conn: Conn,
  origin: string,
  id: string,
  sender: string,
  type: string,
  server: string,
  messages: Message[],
  proof: ArchivedIngressRouting,
  archive: ArchiveDeviceView,
): Promise<ToDeviceIngressReceipt> {
  const { receipt, outcomes } = proof;
  validateIngressToDevice(origin, id, sender, type, server, messages, receipt);
  const identity = await tenantAuthority(conn);
  if (!identity || identity.node !== 'home') pending('home owner authority');
  if (receipt.policy !== 'routed') collision();
  const admission = await admit(
    conn,
    { kind: 'federation', origin, id },
    receipt.messageHash,
    'routed',
  );
  if (admission.policy === 'legacy') return { ...receipt, outcomes };
  const results: ToDeviceOperation[] = [];
  for (const route of receipt.routes) {
    const archived = outcomes.filter((fact) =>
      fact.value.routeId === route.routeId
    );
    if (route.owner !== 'home') {
      // Do not install this selector as a route of the current facade writer.
      results.push(...archived);
      continue;
    }
    if (route.ownerIncarnation !== identity.incarnation) collision();
    const encoded = canonicalJson(route);
    const [held] = await conn.query(
      'SELECT payload_json,expanded FROM to_device_routes WHERE route_id=?',
      [route.routeId],
    );
    if (held && held.payload_json !== encoded) collision();
    if (Number(held?.expanded) !== 1) {
      if (archived.some((fact) => fact.kind === 'expansion')) {
        pending('original home expansion');
      }
      if (!held) {
        await conn.execute('INSERT INTO to_device_routes VALUES(?,?,?,0)', [
          route.routeId,
          route.localpart,
          encoded,
        ]);
      }
      const constrained = {
        ...route,
        creations: await intersectDeviceCreations(
          conn,
          route.recipient,
          archive,
        ),
      };
      // Publish the constrained recipe before its expansion on the home
      // source. The native route still has the original selector and ID.
      await appendOperation(conn, identity, route.localpart, {
        kind: 'route',
        value: constrained,
      });
      await expandRoute(conn, identity, constrained);
    }
    const current = await routeOutcomes(conn, route);
    if (
      archived.some((fact) =>
        !current.some((held) => canonicalJson(held) === canonicalJson(fact))
      )
    ) collision();
    results.push(...current);
  }
  await conn.execute(
    'INSERT INTO inbound_to_device VALUES(?,?) ON CONFLICT(origin,message_id) DO NOTHING',
    [origin, id],
  );
  return { ...receipt, outcomes: results };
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
  if (users.size === 0) {
    if (receipt.routes.length) collision();
    return;
  }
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
  let expectedOwners: string | undefined;
  for (const user of users.keys()) {
    const routes = receipt.routes.filter((route) => route.recipient === user);
    const owners = routeOwnerSet(routes);
    if (
      routes.length < 2 || routes.filter((route) =>
          route.owner === 'home'
        ).length !== 1 ||
      new Set(routes.map((route) => route.owner)).size !== routes.length ||
      (expectedOwners !== undefined && expectedOwners !== owners)
    ) collision();
    expectedOwners ??= owners;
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
  const sequence = await nextCounter(
    conn,
    canonicalJson(['to-device', identity.node, identity.incarnation]),
  );
  const body = {
    version: 1 as const,
    operationId: canonicalJson([
      identity.node,
      identity.incarnation,
      'to-device',
      sequence,
    ]),
    source: identity.node,
    incarnation: identity.incarnation,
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

/** A selector is expanded once by its destination registry, not by a stale
 * public copy. The immutable device incarnation remains the target after
 * deletion, replacement, lost responses and replay. */
async function expandRoute(
  conn: Conn,
  identity: AuthorityIdentity,
  route: ToDeviceRoute,
) {
  if (
    route.owner !== identity.node ||
    route.ownerIncarnation !== identity.incarnation
  ) return;
  const [held] = await conn.query(
    'SELECT expanded FROM to_device_routes WHERE route_id=?',
    [route.routeId],
  );
  if (!held || Number(held.expanded) === 1) return;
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
  if (user && Number(user.deactivated) === 0) {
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
          !creation || creation.node !== identity.node ||
          creation.incarnation !== identity.incarnation
        ) continue;
        if (route.creations && !route.creations.includes(creation.id)) continue;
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
        const target: ToDeviceTarget = {
          targetId: digest([route.routeId, creation.id]),
          deviceId: device.device_id,
          deviceIncarnation: creation.id,
          creation,
          event: {
            sender: route.sender,
            type: route.type,
            content: selector.content,
          },
        };
        await insertRetainedMessage(
          conn,
          {
            localpart,
            deviceId: device.device_id,
            generation: device.generation,
          },
          target.targetId,
          target.event,
        );
        await conn.execute(
          'INSERT INTO to_device_targets VALUES(?,?,?,?,?,?,?,?)',
          [
            target.targetId,
            route.routeId,
            localpart,
            target.deviceId,
            target.deviceIncarnation,
            device.generation,
            canonicalJson(target.event),
            'pending',
          ],
        );
        targets.push(target);
      }
    }
  }
  await appendOperation(conn, identity, route.localpart, {
    kind: 'expansion',
    value: { routeId: route.routeId, targets },
  });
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
  archived?: ArchiveDeviceView,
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
    const eligible = archived &&
      await intersectDeviceCreations(conn, recipient, archived);
    for (const owner of await tenantAuthoritySources(conn)) {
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
        ...(eligible ? { creations: eligible } : {}),
      };
      const encoded = canonicalJson(route);
      const [held] = await conn.query(
        'SELECT payload_json FROM to_device_routes WHERE route_id=?',
        [route.routeId],
      );
      if (held) {
        if (held.payload_json !== encoded) collision();
      } else {
        await conn.execute('INSERT INTO to_device_routes VALUES(?,?,?,0)', [
          route.routeId,
          localpart,
          encoded,
        ]);
        await appendOperation(conn, identity, localpart, {
          kind: 'route',
          value: route,
        });
      }
      await expandRoute(conn, identity, route);
    }
  }
  return true;
}

async function intersectDeviceCreations(
  conn: Conn,
  recipient: string,
  archive: ArchiveDeviceView,
): Promise<string[]> {
  const prior = archive.get(recipient);
  if (!prior?.length) return [];
  const localpart = localpartOf(recipient);
  const [user] = await conn.query(
    'SELECT deactivated FROM users WHERE localpart=?',
    [localpart],
  );
  if (!user || Number(user.deactivated) !== 0) return [];
  const archived = new Set(prior);
  const current = new Set<string>();
  for (const device of await devicesOfUser(conn, localpart)) {
    const creation = await registryDevice(conn, localpart, device.device_id);
    if (!creation || !archived.has(creation.id)) continue;
    const [mapping] = await conn.query(
      'SELECT incarnation FROM authority_devices WHERE localpart=? AND device_id=? AND generation=?',
      [localpart, device.device_id, device.generation],
    );
    if (mapping?.incarnation === creation.id) current.add(creation.id);
  }
  return [...current].sort();
}

async function expandPendingSourceRoutes(
  conn: Conn,
  localpart: string,
) {
  const identity = await tenantAuthority(conn);
  if (!identity) return null;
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
  return identity;
}

export async function captureToDeviceOperations(
  conn: Conn,
  localpart: string,
  after = 0,
): Promise<ToDeviceOperation[]> {
  if (!Number.isSafeInteger(after) || after < 0) {
    throw new TypeError('invalid to-device source cut');
  }
  const identity = await expandPendingSourceRoutes(conn, localpart);
  if (!identity) return [];
  return (await conn.query(
    'SELECT payload_json FROM to_device_operations WHERE localpart=? AND source=? AND incarnation=? AND sequence>? ORDER BY sequence',
    [localpart, identity.node, identity.incarnation, after],
  )).map((row) => JSON.parse(String(row.payload_json)) as ToDeviceOperation);
}

/** A disposition needs its recipe at the receiver, even though its wire
 * format is v1. Look up the source recipe, not the native selector: archive
 * replay can publish a constrained recipe while retaining the original selector. */
export async function captureToDeviceExport(
  conn: Conn,
  localpart: string,
  cuts: { ordinary: number; retained: number | null },
) {
  let through = Math.min(cuts.ordinary, cuts.retained ?? cuts.ordinary);
  const operations: { operation: ToDeviceOperation; retained: boolean }[] = [];
  const identity = await expandPendingSourceRoutes(conn, localpart);
  if (!identity) return { operations, through };
  for (
    const row of await conn.query(
      `SELECT fact.sequence,fact.payload_json,
        CASE WHEN fact.kind='route' THEN json_type(fact.payload_json,'$.value.creations') IS NOT NULL
        ELSE EXISTS(SELECT 1 FROM to_device_operations recipe
          WHERE recipe.localpart=fact.localpart AND recipe.source=fact.source AND recipe.incarnation=fact.incarnation
            AND recipe.kind='route' AND json_type(recipe.payload_json,'$.value.creations') IS NOT NULL
            AND json_extract(recipe.payload_json,'$.value.routeId')=json_extract(fact.payload_json,'$.value.routeId')
            AND recipe.sequence<fact.sequence) END AS retained
      FROM to_device_operations fact WHERE fact.localpart=? AND fact.source=? AND fact.incarnation=? AND fact.sequence>?
      ORDER BY fact.sequence`,
      [localpart, identity.node, identity.incarnation, through],
    )
  ) {
    through = Number(row.sequence);
    const retained = Number(row.retained) === 1;
    const after = retained ? cuts.retained : cuts.ordinary;
    if (after !== null && through > after) {
      operations.push({
        operation: JSON.parse(String(row.payload_json)) as ToDeviceOperation,
        retained,
      });
    }
  }
  return { operations, through };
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

function pendingRetainedRows(
  conn: Conn,
  device: DeviceIdentity,
  incarnation: string,
  server: string,
  limit: number,
  excluded: string[],
  held: string[] | null,
) {
  return conn.query(
    `SELECT r.route_id, j.value AS target FROM to_device_routes r
    JOIN to_device_operations o ON o.kind='expansion' AND json_extract(o.payload_json,'$.value.routeId')=r.route_id
    JOIN json_each(o.payload_json,'$.value.targets') j
    LEFT JOIN json_each(?) h ON h.value=json_extract(j.value,'$.targetId')
    WHERE json_extract(r.payload_json,'$.recipient')=? AND json_extract(j.value,'$.deviceIncarnation')=?
    AND (?=0 OR h.key IS NOT NULL)
    AND json_extract(j.value,'$.targetId') NOT IN (SELECT value FROM json_each(?))
    AND NOT EXISTS (SELECT 1 FROM to_device_targets t WHERE t.target_id=json_extract(j.value,'$.targetId'))
    AND NOT EXISTS (
      SELECT 1 FROM to_device_operations done JOIN json_each(done.payload_json,'$.value.targetIds') t
      WHERE done.kind IN ('ack','cancel') AND json_extract(done.payload_json,'$.value.routeId')=r.route_id
      AND t.value=json_extract(j.value,'$.targetId')
    )
    AND NOT EXISTS (
      SELECT 1 FROM roaming_inbox_acks a WHERE a.device=? AND a.target=json_extract(j.value,'$.targetId')
    )
    ORDER BY CAST(h.key AS INTEGER), o.rowid LIMIT ?`,
    [
      canonicalJson(held ?? []),
      '@' + device.localpart + ':' + server,
      incarnation,
      Number(held !== null),
      canonicalJson(excluded),
      incarnation,
      limit,
    ],
  );
}

export async function pendingRetainedTargets(
  conn: Conn,
  device: DeviceIdentity,
  incarnation: string,
  server: string,
  excluded: string[],
) {
  return (await pendingRetainedRows(
    conn,
    device,
    incarnation,
    server,
    1,
    excluded,
    null,
  )).length > 0;
}

/** Materialize only a retained, authenticated expansion, never run selectors
 * again on another registry. Existing end dispositions remain authoritative
 * in their retained operations/tombstones and need no inbox projection. */
export async function materializeRoamingTargets(
  conn: Conn,
  device: DeviceIdentity,
  incarnation: string,
  server: string,
  limit: number,
  held: string[] | null,
) {
  if (!limit) return;
  for (
    const row of await pendingRetainedRows(
      conn,
      device,
      incarnation,
      server,
      limit,
      [],
      held,
    )
  ) {
    const target: ToDeviceTarget = JSON.parse(String(row.target));
    await conn.execute(
      'INSERT INTO to_device_targets VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING',
      [
        target.targetId,
        String(row.route_id),
        device.localpart,
        target.deviceId,
        incarnation,
        device.generation,
        canonicalJson(target.event),
        'pending',
      ],
    );
    await insertRetainedMessage(conn, device, target.targetId, target.event);
  }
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
  const fact: AuthorityFact = {
    id: canonicalJson([node, incarnation, row.seq]),
    node,
    incarnation,
    seq: Number(row.seq),
    localpart: requiredText(row.localpart),
    kind: 'device',
    deviceId: requiredText(row.deviceId),
  };
  if (canonicalJson(fact) !== canonicalJson(raw)) collision();
  return fact;
}

/** Decode an immutable operation, not a row clone. No local generation or
 * publication position exists on this wire. */
function operationOf(
  raw: unknown,
  server: string,
  retained: boolean,
): ToDeviceOperation {
  const row = object(raw, 'to-device operation');
  const source = requiredText(row.source),
    incarnation = requiredText(row.incarnation);
  const localpart = requiredText(row.localpart), sequence = row.sequence;
  if (
    row.version !== 1 || !Number.isSafeInteger(sequence) || Number(sequence) < 1
  ) collision();
  const input = object(row.value, 'to-device operation value');
  let operation: OperationValue;
  if (row.kind === 'route') {
    const origin = object(input.origin, 'to-device origin');
    if (origin.kind !== 'client' && origin.kind !== 'federation') collision();
    if (!Array.isArray(input.selectors)) collision();
    if (!retained) limitEntries(input.selectors.length, config().e2ee.maxkeys);
    const selectors = input.selectors.map((raw) => {
      const selector = object(raw, 'to-device selector');
      const content = object(selector.content, 'to-device content');
      if (!retained) bounded(content, config().e2ee.maxkeybytes);
      return { id: requiredText(selector.id), content };
    }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    if (new Set(selectors.map(({ id }) => id)).size !== selectors.length) {
      collision();
    }
    if (
      input.creations !== undefined && (
        (!retained && origin.kind !== 'federation') ||
        !Array.isArray(input.creations) ||
        input.creations.some((item) => typeof item !== 'string') ||
        canonicalJson(input.creations) !==
          canonicalJson([...new Set(input.creations)].sort())
      )
    ) collision();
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
      ...(Array.isArray(input.creations)
        ? { creations: input.creations as string[] }
        : {}),
    };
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
  } else if (row.kind === 'expansion') {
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
    version: 1 as const,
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
  retained?: {
    kind: 'archive';
    route?: ArchivedRouteEvidence;
    dispositionRoute?: ToDeviceRoute;
  } | { kind: 'signed-cut' },
): Promise<{
  disposition: 'applied' | 'known' | 'terminal';
  receipt: {
    operationId: string;
    outcomes?: ToDeviceOperation[];
    reason?: string;
  };
}> {
  const fact = operationOf(raw, server, retained !== undefined),
    identity = await tenantAuthority(conn);
  if (!identity) pending('authority');
  const owners = await tenantAuthoritySources(conn);
  const isArchive = retained?.kind === 'archive';
  if (
    fact.source !== expected.source ||
    fact.incarnation !== expected.incarnation ||
    fact.localpart !== expected.localpart ||
    (!isArchive &&
      !owners.some((owner) =>
        owner.node === fact.source && owner.incarnation === fact.incarnation
      ))
  ) collision();
  const receipt = { operationId: fact.operationId };
  if (fact.kind === 'route') {
    await admit(conn, fact.value.origin, fact.value.admissionHash, 'routed');
  }
  const encoded = canonicalJson(fact);
  const held = await conn.query(
    'SELECT payload_json FROM to_device_operations WHERE operation_id=? OR (source=? AND incarnation=? AND sequence=?)',
    [fact.operationId, fact.source, fact.incarnation, fact.sequence],
  );
  if (held.some(({ payload_json }) => payload_json !== encoded)) collision();
  if (held.length && !isArchive) return { disposition: 'known', receipt };
  let expanded = false;
  if (fact.kind === 'route') {
    const route = fact.value;
    if (
      !owners.some((owner) =>
        owner.node === route.owner &&
        owner.incarnation === route.ownerIncarnation
      ) && !(isArchive && route.owner === fact.source &&
        route.ownerIncarnation === fact.incarnation)
    ) collision();
    const [prior] = await conn.query(
      'SELECT payload_json,expanded FROM to_device_routes WHERE route_id=?',
      [route.routeId],
    );
    if (prior) {
      if (prior.payload_json !== canonicalJson(route)) collision();
      expanded = Number(prior.expanded) === 1;
    } else {
      await conn.execute('INSERT INTO to_device_routes VALUES(?,?,?,0)', [
        route.routeId,
        route.localpart,
        canonicalJson(route),
      ]);
    }
  } else if (!held.length) {
    const originalRoute = isArchive ? retained.dispositionRoute : undefined;
    if (originalRoute) {
      if (originalRoute.routeId !== fact.value.routeId) collision();
      // A refused route is not a missing dependency if the native admission
      // already proves changed bytes under the same logical message ID.
      await compareToDeviceAdmission(
        conn,
        originalRoute.origin,
        originalRoute.admissionHash,
      );
    }
    const [row] = await conn.query(
      'SELECT payload_json FROM to_device_routes WHERE route_id=?',
      [fact.value.routeId],
    );
    if (!row) pending('route');
    const route: ToDeviceRoute = JSON.parse(String(row.payload_json));
    if (originalRoute && row.payload_json !== canonicalJson(originalRoute)) {
      collision();
    }
    if (
      route.localpart !== fact.localpart || route.owner !== fact.source ||
      route.ownerIncarnation !== fact.incarnation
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
          creation.node !== fact.source ||
          creation.incarnation !== fact.incarnation ||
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
      if (!expanded) pending('expansion');
      const expansion = JSON.parse(String(expanded.payload_json)) as Extract<
        ToDeviceOperation,
        { kind: 'expansion' }
      >;
      const targets = new Set(
        expansion.value.targets.map(({ targetId }) => targetId),
      );
      if (fact.value.targetIds.some((id) => !targets.has(id))) {
        throw new MatrixError(
          400,
          'M_BAD_JSON',
          'to-device target differs from expansion',
        );
      }
      for (const targetId of fact.value.targetIds) {
        const target = expansion.value.targets.find((target) =>
          target.targetId === targetId
        )!;
        await conn.execute(
          `DELETE FROM to_device_inbox WHERE source_id=? AND EXISTS
            (SELECT 1 FROM to_device_targets t WHERE t.target_id=? AND t.device_incarnation=?
             AND t.localpart=to_device_inbox.localpart AND t.device_id=to_device_inbox.device_id AND t.generation=to_device_inbox.generation)`,
          [targetId, targetId, target.deviceIncarnation],
        );
        await conn.execute(
          "UPDATE to_device_targets SET state=? WHERE target_id=? AND device_incarnation=? AND state='pending'",
          [fact.kind, targetId, target.deviceIncarnation],
        );
      }
    }
  }
  if (!held.length) {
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
  }
  if (fact.kind === 'route') {
    const route = fact.value;
    if (isArchive && route.owner === 'home') {
      const archive = retained.route;
      if (identity.node !== 'home' || !archive) collision();
      const current = await routeOutcomes(conn, route);
      if (
        archive.outcomes.some((original) =>
          !current.some((saved) =>
            canonicalJson(saved) === canonicalJson(original)
          )
        )
      ) collision();
      if (expanded) {
        return {
          disposition: 'known',
          receipt: { ...receipt, outcomes: current },
        };
      }
      const recipe = {
        ...route,
        creations: await intersectDeviceCreations(
          conn,
          route.recipient,
          new Map([
            [route.recipient, archive.view],
          ]),
        ),
      };
      // The retained projection recipe precedes its original-ID expansion.
      // Keep the unmodified source route as the native comparison witness.
      await appendOperation(conn, identity, fact.localpart, {
        kind: 'route',
        value: recipe,
      });
      await expandRoute(conn, identity, recipe);
      const outcomes = await routeOutcomes(conn, route);
      return archive.view === null
        ? {
          disposition: 'terminal',
          receipt: { ...receipt, outcomes, reason: 'no archived device view' },
        }
        : { disposition: 'applied', receipt: { ...receipt, outcomes } };
    }
    await expandRoute(conn, identity, route);
  }
  return { disposition: held.length ? 'known' : 'applied', receipt };
}
