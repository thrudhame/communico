// Device incarnations, issuer-bound session recovery and remove-wins facts.
// The tenant transaction owns these together with the existing materializations.
import { canonicalJson } from '#engine/canonical.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { Conn } from '#engine/store/db.ts';
import type { Row } from '#engine/store/ffi.ts';
import type { SessionAttempt } from './ingress.ts';
import type { PortableTokenPayload } from './portable-tokens.ts';
import { nextCounter } from '#engine/tenant/accountdata.ts';
import { deleteDevice } from '#engine/tenant/devices.ts';
import { appendImportedKeyNotice } from '#engine/tenant/changes.ts';
import { recordTenantProjection } from '#engine/tenant/hooks.ts';
import {
  captureLegacyPusherOperations,
  deletePushersForToken,
} from '#engine/tenant/pushers.ts';
import { deactivateUserRows } from '#engine/tenant/users.ts';
import type { ErasureCut } from '#engine/room/state.ts';
import { authUnavailable } from '#engine/tenant/account-auth.ts';
import { orderRoomAuthorityBlock } from './roaming-room-fence.ts';
import {
  requireIssuedRoamingExpiry,
  requireRestoredRoamingAccess,
  roamingAccessByHash,
} from './roaming-access.ts';
import {
  legacySignatures,
  type RemoteSignatureCuts,
  retainLegacySignatures,
} from '#engine/tenant/signature-bootstrap.ts';

export const SESSION_AUTHORITY_SQL = `
CREATE TABLE tenant_authority(singleton INTEGER PRIMARY KEY CHECK(singleton=1),node TEXT NOT NULL,incarnation TEXT NOT NULL,home_incarnation TEXT NOT NULL,edge_node TEXT NOT NULL,edge_incarnation TEXT NOT NULL);
CREATE TABLE authority_facts(id TEXT PRIMARY KEY NOT NULL,node TEXT NOT NULL,incarnation TEXT NOT NULL,seq INTEGER NOT NULL,localpart TEXT NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL,UNIQUE(node,incarnation,seq));
CREATE INDEX authority_facts_account ON authority_facts(localpart,kind);
CREATE TABLE authority_devices(localpart TEXT NOT NULL,device_id TEXT NOT NULL,incarnation TEXT NOT NULL,generation INTEGER NOT NULL,PRIMARY KEY(localpart,device_id));
CREATE TABLE session_authority(hash TEXT PRIMARY KEY NOT NULL,node TEXT NOT NULL,incarnation TEXT NOT NULL,localpart TEXT NOT NULL,device_id TEXT,device_incarnation TEXT,barriers TEXT NOT NULL,refresh INTEGER NOT NULL,access_hash TEXT,next_hash TEXT,revision INTEGER NOT NULL);
`;

export const AUTHORITY_CREATION_EVIDENCE_SQL = `
CREATE TABLE authority_creation_evidence(id TEXT PRIMARY KEY NOT NULL,payload TEXT NOT NULL);
`;

export const TENANT_AUTHORITY_PEERS_SQL = `
CREATE TABLE tenant_authority_peers(node TEXT NOT NULL,incarnation TEXT NOT NULL,PRIMARY KEY(node, incarnation));
`;

export type AuthorityPeer = { node: string; incarnation: string };
export type AuthorityIdentity = {
  node: string;
  incarnation: string;
  homeIncarnation: string;
  edgeNode: string;
  edgeIncarnation: string;
};
export type AuthorityFact = {
  id: string;
  node: string;
  incarnation: string;
  seq: number;
  localpart: string;
  kind: 'device' | 'delete' | 'revoke' | 'barrier' | 'deactivate';
  deviceId?: string;
  target?: string;
  erase?: boolean;
};
export type SessionFact = {
  hash: string;
  node: string;
  incarnation: string;
  localpart: string;
  deviceId: string | null;
  deviceIncarnation: string | null;
  barriers: string[];
  refresh: boolean;
  accessHash: string | null;
  nextHash: string | null;
  revision: number;
};

export function ownerUnavailable(): never {
  throw new MatrixError(
    503,
    'M_UNAVAILABLE',
    'operation owner unavailable at this ingress',
  );
}
function invalid(soft = false): never {
  throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'session authority revoked', {
    errcode: 'M_UNKNOWN_TOKEN',
    error: 'session authority revoked',
    ...(soft ? { soft_logout: true } : {}),
  });
}
export async function tenantAuthority(
  conn: Pick<Conn, 'query'>,
): Promise<AuthorityIdentity | null> {
  const [row] = await conn.query(
    'SELECT * FROM tenant_authority WHERE singleton=1',
  );
  return row
    ? {
      node: String(row.node),
      incarnation: String(row.incarnation),
      homeIncarnation: String(row.home_incarnation),
      edgeNode: String(row.edge_node),
      edgeIncarnation: String(row.edge_incarnation),
    }
    : null;
}

export async function tenantAuthorityPeers(
  conn: Pick<Conn, 'query'>,
): Promise<AuthorityPeer[]> {
  return (await conn.query(
    'SELECT node,incarnation FROM tenant_authority_peers ORDER BY node,incarnation',
  )).map((row) => ({
    node: String(row.node),
    incarnation: String(row.incarnation),
  }));
}

/** Home plus every currently enrolled edge, with the legacy columns as the
 * upgrade-compatible fallback before the first v69 activation. */
export async function tenantAuthoritySources(
  conn: Pick<Conn, 'query'>,
): Promise<AuthorityPeer[]> {
  const identity = await tenantAuthority(conn);
  if (!identity) return [];
  const sources: AuthorityPeer[] = [{
    node: 'home',
    incarnation: identity.homeIncarnation,
  }];
  const seen = new Set<string>();
  for (
    const peer of [
      ...await tenantAuthorityPeers(conn),
      { node: identity.edgeNode, incarnation: identity.edgeIncarnation },
    ]
  ) {
    const key = canonicalJson(peer);
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push(peer);
  }
  return sources;
}

function samePeer(a: AuthorityPeer, b: AuthorityPeer) {
  return a.node === b.node && a.incarnation === b.incarnation;
}

export function acceptsTenantAuthority(
  held: AuthorityIdentity | null,
  identity: AuthorityIdentity,
  retiredEdgeIncarnations?: ReadonlySet<string>,
  edgePeers: readonly AuthorityPeer[] = [],
): boolean {
  if (!edgePeers.length) {
    return !held || canonicalJson(held) === canonicalJson(identity) ||
      (identity.node === 'home' && held.node === identity.node &&
        held.incarnation === identity.incarnation &&
        held.homeIncarnation === identity.homeIncarnation &&
        held.edgeNode === identity.edgeNode &&
        retiredEdgeIncarnations?.has(held.edgeIncarnation) === true);
  }
  const selected = {
    node: identity.edgeNode,
    incarnation: identity.edgeIncarnation,
  };
  const nodes = new Set<string>();
  if (
    edgePeers.some((peer) => {
      if (!peer.node || peer.node === 'home' || nodes.has(peer.node)) {
        return true;
      }
      nodes.add(peer.node);
      return false;
    }) || !edgePeers.some((peer) => samePeer(peer, selected))
  ) return false;
  if (!held) return true;
  if (
    held.node !== identity.node ||
    held.incarnation !== identity.incarnation ||
    held.homeIncarnation !== identity.homeIncarnation
  ) return false;
  const previous = {
    node: held.edgeNode,
    incarnation: held.edgeIncarnation,
  };
  const current = edgePeers.find((peer) => peer.node === previous.node);
  return !current || samePeer(current, previous) ||
    (identity.node === 'home' &&
      retiredEdgeIncarnations?.has(held.edgeIncarnation) === true);
}

export async function activateTenantAuthority(
  conn: Conn,
  identity: AuthorityIdentity,
  remoteSignatureCuts?: RemoteSignatureCuts,
  retiredEdgeIncarnations?: ReadonlySet<string>,
  edgePeers: readonly AuthorityPeer[] = [],
): Promise<void> {
  const held = await tenantAuthority(conn);
  const heldPeers = held && edgePeers.length
    ? await tenantAuthorityPeers(conn)
    : [];
  if (
    !acceptsTenantAuthority(
      held,
      identity,
      retiredEdgeIncarnations,
      edgePeers,
    )
  ) ownerUnavailable();
  for (const previous of heldPeers) {
    const current = edgePeers.find((peer) => peer.node === previous.node);
    if (
      current && current.incarnation !== previous.incarnation &&
      retiredEdgeIncarnations?.has(previous.incarnation) !== true
    ) ownerUnavailable();
  }
  if (held && canonicalJson(held) !== canonicalJson(identity)) {
    // This selects the active remote writer, not a new device creation or
    // session issuer. All previously committed authority facts stay intact.
    // In a multi-control the first legacy edge stays put while it remains active.
    const previous = {
      node: held.edgeNode,
      incarnation: held.edgeIncarnation,
    };
    const keepLegacy = edgePeers.length > 0 &&
      edgePeers.some((peer) => samePeer(peer, previous));
    if (!keepLegacy) {
      await conn.execute(
        'UPDATE tenant_authority SET edge_node=?,edge_incarnation=? WHERE singleton=1',
        [identity.edgeNode, identity.edgeIncarnation],
      );
    }
  }
  if (!held) {
    const signatures = identity.node === 'home'
      ? await legacySignatures(conn, remoteSignatureCuts)
      : [];
    await conn.execute('INSERT INTO tenant_authority VALUES(1,?,?,?,?,?)', [
      identity.node,
      identity.incarnation,
      identity.homeIncarnation,
      identity.edgeNode,
      identity.edgeIncarnation,
    ]);
    // Only home may assign pre-enrollment local devices. A facade's public
    // replicas are never converted into mutable device/session authority.
    if (identity.node === 'home') {
      for (
        const row of await conn.query(
          'SELECT localpart,device_id,generation FROM devices',
        )
      ) {
        await recordDeviceCreation(
          conn,
          String(row.localpart),
          String(row.device_id),
          Number(row.generation),
        );
      }
      for (
        const row of await conn.query(
          'SELECT token,localpart,device_id FROM access_tokens',
        )
      ) {
        await recordSession(
          conn,
          String(row.token),
          String(row.localpart),
          row.device_id === null ? null : String(row.device_id),
        );
      }
      for (
        const row of await conn.query(
          'SELECT token,localpart,device_id,access_token,next_token FROM refresh_tokens',
        )
      ) {
        await recordSession(
          conn,
          String(row.token),
          String(row.localpart),
          row.device_id === null ? null : String(row.device_id),
          String(row.access_token),
        );
        if (row.next_token !== null) {
          await recordRefreshReplacement(
            conn,
            String(row.token),
            String(row.next_token),
            String(row.access_token),
          );
        }
      }
    }
    await retainLegacySignatures(conn, signatures);
  }
  if (edgePeers.length) {
    await conn.execute('DELETE FROM tenant_authority_peers');
    for (const peer of edgePeers) {
      await conn.execute('INSERT INTO tenant_authority_peers VALUES(?,?)', [
        peer.node,
        peer.incarnation,
      ]);
    }
  }
  if (identity.node === 'home') await captureLegacyPusherOperations(conn);
}

export async function accountBarriers(
  conn: Conn,
  localpart: string,
): Promise<string[]> {
  return (await conn.query(
    "SELECT id FROM authority_facts WHERE localpart=? AND kind='barrier' ORDER BY id",
    [localpart],
  )).map((row) => String(row.id));
}

async function append(
  conn: Conn,
  localpart: string,
  content: Pick<AuthorityFact, 'kind' | 'deviceId' | 'target' | 'erase'>,
): Promise<AuthorityFact | null> {
  const identity = await tenantAuthority(conn);
  if (!identity) return null;
  if (content.kind !== 'device') orderRoomAuthorityBlock(conn);
  const seq = await nextAuthorityPosition(conn, identity);
  const fact: AuthorityFact = {
    id: canonicalJson([identity.node, identity.incarnation, seq]),
    node: identity.node,
    incarnation: identity.incarnation,
    seq,
    localpart,
    ...content,
  };
  await conn.execute('INSERT INTO authority_facts VALUES(?,?,?,?,?,?,?)', [
    fact.id,
    fact.node,
    fact.incarnation,
    seq,
    localpart,
    fact.kind,
    canonicalJson(fact),
  ]);
  return fact;
}

export function nextAuthorityPosition(conn: Conn, identity: AuthorityIdentity) {
  return nextCounter(
    conn,
    'authority:' + identity.node + ':' + identity.incarnation,
  );
}

export async function registryDevice(
  conn: Pick<Conn, 'query'>,
  localpart: string,
  deviceId: string,
): Promise<AuthorityFact | null> {
  const rows = await conn.query(
    "SELECT payload FROM authority_facts WHERE localpart=? AND kind='device'",
    [localpart],
  );
  return registryDeviceFromFacts(
    rows.map((row) => JSON.parse(String(row.payload)) as AuthorityFact),
    deviceId,
  );
}

function registryDeviceFromFacts(
  facts: readonly AuthorityFact[],
  deviceId: string,
) {
  const candidates = facts.filter((fact) =>
    fact.kind === 'device' && fact.deviceId === deviceId
  );
  candidates.sort((a, b) =>
    (a.node === 'home' ? 0 : 1) - (b.node === 'home' ? 0 : 1) ||
    (a.node < b.node ? -1 : a.node > b.node ? 1 : 0) ||
    (a.incarnation < b.incarnation
      ? -1
      : a.incarnation > b.incarnation
      ? 1
      : 0) ||
    b.seq - a.seq
  );
  return candidates[0] ?? null;
}

/** A sibling can serve a replicated generation, never the owner's private pool. */
export async function siblingDevice(
  conn: Conn,
  localpart: string,
  deviceId: string,
  generation: number,
) {
  const identity = await tenantAuthority(conn);
  if (!identity || identity.node === 'home') return false;
  const creation = await registryDevice(conn, localpart, deviceId);
  if (
    !creation || creation.node === identity.node || creation.node === 'home'
  ) {
    return false;
  }
  const [row] = await conn.query(
    `SELECT 1 FROM authority_devices d JOIN tenant_authority_peers p
     ON p.node=? AND p.incarnation=? WHERE d.localpart=? AND d.device_id=?
     AND d.generation=? AND d.incarnation=?`,
    [
      creation.node,
      creation.incarnation,
      localpart,
      deviceId,
      generation,
      creation.id,
    ],
  );
  return !!row;
}

export async function assertDeviceOwner(
  conn: Conn,
  localpart: string,
  deviceId: string,
): Promise<void> {
  const identity = await tenantAuthority(conn);
  if (!identity) return;
  const device = await registryDevice(conn, localpart, deviceId);
  if (
    device &&
    (device.node !== identity.node ||
      device.incarnation !== identity.incarnation)
  ) ownerUnavailable();
}

/** A replica row may be removed locally, but it cannot emit an owner's
 * public change. Test the exact row mapping, even when a newer winner exists. */
export async function ownsDeviceRow(
  conn: Conn,
  localpart: string,
  deviceId: string,
  generation: number,
): Promise<boolean> {
  const identity = await tenantAuthority(conn);
  if (!identity) return true;
  const [mapping] = await conn.query(
    'SELECT f.node,f.incarnation FROM authority_devices d JOIN authority_facts f ON f.id=d.incarnation WHERE d.localpart=? AND d.device_id=? AND d.generation=?',
    [localpart, deviceId, generation],
  );
  return mapping?.node === identity.node &&
    mapping.incarnation === identity.incarnation;
}

export async function recordDeviceCreation(
  conn: Conn,
  localpart: string,
  deviceId: string,
  generation: number,
): Promise<void> {
  if (!await tenantAuthority(conn)) return;
  await assertDeviceOwner(conn, localpart, deviceId);
  const fact = await append(conn, localpart, { kind: 'device', deviceId });
  await conn.execute(
    'INSERT INTO authority_devices VALUES(?,?,?,?) ON CONFLICT(localpart,device_id) DO UPDATE SET incarnation=excluded.incarnation,generation=excluded.generation',
    [localpart, deviceId, fact!.id, generation],
  );
}

export async function recordDeviceDeletion(
  conn: Conn,
  localpart: string,
  deviceId: string,
): Promise<void> {
  const device = await registryDevice(conn, localpart, deviceId);
  if (!device) return;
  if (
    !(await conn.query(
      "SELECT id FROM authority_facts WHERE kind='delete' AND localpart=? AND json_extract(payload,'$.target')=?",
      [localpart, device.id],
    )).length
  ) {
    await append(conn, localpart, {
      kind: 'delete',
      deviceId,
      target: device.id,
    });
  }
}

export async function recordRevocation(
  conn: Conn,
  hash: string,
  portableLocalpart?: string,
): Promise<void> {
  const [session] = await conn.query(
    'SELECT localpart FROM session_authority WHERE hash=?',
    [hash],
  );
  const localpart = session?.localpart === undefined
    ? portableLocalpart
    : String(session.localpart);
  if (localpart === undefined) return;
  if (
    !(await conn.query(
      "SELECT id FROM authority_facts WHERE kind='revoke' AND localpart=? AND json_extract(payload,'$.target')=?",
      [localpart, hash],
    )).length
  ) {
    await append(conn, localpart, {
      kind: 'revoke',
      target: hash,
    });
  }
}

/** Revoke observed sessions and device incarnations, not the account: a
 * blanket barrier would also revoke the caller whose password change survives. */
export async function recordOtherSessionRevocations(
  conn: Conn,
  localpart: string,
  keepHash: string | null,
  keepDevice: string | null,
): Promise<void> {
  const view = await captureSessionAuthority(conn, localpart);
  for (const session of view.sessions) {
    if (
      keepHash !== null &&
      (session.hash === keepHash ||
        (session.refresh && session.accessHash === keepHash))
    ) continue;
    await recordRevocation(conn, session.hash);
  }
  for (
    const deviceId of new Set(
      view.facts.filter((fact) => fact.kind === 'device').map((fact) =>
        fact.deviceId!
      ),
    )
  ) {
    if (deviceId !== keepDevice) {
      await recordDeviceDeletion(conn, localpart, deviceId);
    }
  }
}

export async function recordLogoutBarrier(
  conn: Conn,
  localpart: string,
): Promise<void> {
  await append(conn, localpart, { kind: 'barrier' });
}

export async function recordDeactivation(
  conn: Conn,
  localpart: string,
  erase: boolean,
): Promise<void> {
  const prior = await conn.query(
    "SELECT payload FROM authority_facts WHERE localpart=? AND kind='deactivate'",
    [localpart],
  );
  if (
    !prior.length ||
    (erase && !prior.some((row) => JSON.parse(String(row.payload)).erase))
  ) {
    await append(conn, localpart, { kind: 'deactivate', erase });
  }
}

export async function recordSession(
  conn: Conn,
  hash: string,
  localpart: string,
  deviceId: string | null,
  accessHash: string | null = null,
  reusedIncarnation?: string,
): Promise<void> {
  const identity = await tenantAuthority(conn);
  if (!identity) return;
  let deviceIncarnation: string | null = null;
  if (deviceId !== null) {
    if (reusedIncarnation === undefined) {
      await assertDeviceOwner(conn, localpart, deviceId);
    }
    const [mapping] = await conn.query(
      'SELECT incarnation FROM authority_devices WHERE localpart=? AND device_id=?',
      [localpart, deviceId],
    );
    if (!mapping) ownerUnavailable();
    if (
      reusedIncarnation !== undefined &&
      (mapping.incarnation !== reusedIncarnation ||
        (await registryDevice(conn, localpart, deviceId))?.id !==
          reusedIncarnation)
    ) {
      ownerUnavailable();
    }
    deviceIncarnation = String(mapping.incarnation);
  }
  const [access] = accessHash === null
    ? []
    : await conn.query('SELECT barriers FROM session_authority WHERE hash=?', [
      accessHash,
    ]);
  if (accessHash !== null && !access) invalid();
  const barriers = access
    ? String(access.barriers)
    : canonicalJson(await accountBarriers(conn, localpart));
  await conn.execute(
    'INSERT INTO session_authority VALUES(?,?,?,?,?,?,?,?,?,NULL,1) ON CONFLICT(hash) DO NOTHING',
    [
      hash,
      identity.node,
      identity.incarnation,
      localpart,
      deviceId,
      deviceIncarnation,
      barriers,
      accessHash === null ? 0 : 1,
      accessHash,
    ],
  );
}

export async function recordRefreshReplacement(
  conn: Conn,
  hash: string,
  nextHash: string,
  accessHash: string,
): Promise<void> {
  await conn.execute(
    'UPDATE session_authority SET next_hash=?,access_hash=?,revision=revision+1 WHERE hash=?',
    [nextHash, accessHash, hash],
  );
}

/** Validate retained provenance and terminal facts without granting execution
 * at this ingress. Foreign session copies remain recovery-only material. */
export async function retainedSessionAuthority(
  conn: Conn,
  hash: string,
  refresh: boolean,
) {
  const [session] = await conn.query(
    'SELECT * FROM session_authority WHERE hash=? AND refresh=?',
    [hash, refresh ? 1 : 0],
  );
  if (!session) return null;
  const facts =
    (await conn.query('SELECT payload FROM authority_facts WHERE localpart=?', [
      session.localpart,
    ]))
      .map((row) => JSON.parse(String(row.payload)) as AuthorityFact);
  const [account] = await conn.query(
    'SELECT deactivated FROM users WHERE localpart=?',
    [session.localpart],
  );
  return validateRetainedSession(session, facts, account?.deactivated === 1);
}

function validateRetainedSession(
  session: Row,
  facts: readonly AuthorityFact[],
  deactivated: boolean,
) {
  if (
    deactivated || facts.some((fact) =>
      fact.kind === 'deactivate' ||
      (fact.kind === 'revoke' && fact.target === session.hash)
    )
  ) invalid();
  const observed = JSON.parse(String(session.barriers)) as string[];
  if (
    facts.some((fact) => fact.kind === 'barrier' && !observed.includes(fact.id))
  ) invalid();
  if (session.device_id !== null) {
    const current = registryDeviceFromFacts(facts, String(session.device_id));
    if (!current || current.id !== session.device_incarnation) {
      invalid(current?.node === 'home' && session.node !== 'home');
    }
    if (
      facts.some((fact) => fact.kind === 'delete' && fact.target === current.id)
    ) invalid();
  }
  return session;
}

export type PortableSessionBinding = {
  generation: number | null;
  deviceIncarnation: string | null;
  accessHash: string | null;
};

/** Validate a cryptographically verified token against the authority present in
 * this exact attempt. A missing session row is sufficient for access recovery,
 * never for refresh: rotation needs the replicated access-hash binding. */
export async function portableSessionAuthority(
  conn: Conn,
  hash: string,
  claims: PortableTokenPayload,
): Promise<PortableSessionBinding | null> {
  const refresh = claims.kind === 'refresh';
  const [session] = await conn.query(
    'SELECT * FROM session_authority WHERE hash=?',
    [hash],
  );
  if (refresh && !session) return null;
  if (
    session &&
    (session.refresh !== (refresh ? 1 : 0) ||
      session.node !== claims.node ||
      session.localpart !== claims.localpart ||
      session.device_id !== claims.deviceId)
  ) invalid();
  // A foreign refresh candidate with a successor is spent. The issuer's local
  // refresh_tokens retry window keeps its existing, deliberately wider rules.
  if (refresh && session.next_hash !== null) invalid();
  const facts = (await conn.query(
    'SELECT payload FROM authority_facts WHERE localpart=?',
    [claims.localpart],
  )).map((row) => JSON.parse(String(row.payload)) as AuthorityFact);
  const [account] = await conn.query(
    'SELECT deactivated FROM users WHERE localpart=?',
    [claims.localpart],
  );
  if (!account) return null;
  if (!session && facts.some((fact) => fact.kind === 'barrier')) {
    // Without the session's observed barrier set there is no safe ordering
    // proof. Fail closed until that session authority replicates.
    invalid();
  }
  const current = claims.deviceId === null ? null : registryDeviceFromFacts(
    facts,
    claims.deviceId,
  );
  // A same-ID creation by another issuer is a different device incarnation.
  // The portable payload has no incarnation field, so only the issuer's own
  // replicated creation can stand in for a not-yet-replicated session row.
  if (!session && claims.deviceId !== null && current?.node !== claims.node) {
    invalid();
  }
  const retained = session ?? {
    hash,
    node: claims.node,
    incarnation: '',
    localpart: claims.localpart,
    device_id: claims.deviceId,
    device_incarnation: current?.id ?? null,
    barriers: '[]',
    refresh: refresh ? 1 : 0,
    access_hash: null,
    next_hash: null,
    revision: 1,
  };
  validateRetainedSession(retained, facts, account.deactivated === 1);
  const deviceIncarnation = claims.deviceId === null
    ? null
    : String(retained.device_incarnation ?? current?.id ?? '');
  if (claims.deviceId !== null && !deviceIncarnation) return null;
  if (refresh && retained.access_hash === null) return null;
  if (claims.deviceId === null) {
    return {
      generation: null,
      deviceIncarnation: null,
      accessHash: retained.access_hash === null
        ? null
        : String(retained.access_hash),
    };
  }
  const [mapping] = await conn.query(
    `SELECT a.generation FROM authority_devices a
     JOIN devices d ON d.localpart=a.localpart AND d.device_id=a.device_id
       AND d.generation=a.generation
     WHERE a.localpart=? AND a.device_id=? AND a.incarnation=?`,
    [claims.localpart, claims.deviceId, deviceIncarnation],
  );
  if (!mapping) return null;
  return {
    generation: Number(mapping.generation),
    deviceIncarnation,
    accessHash: retained.access_hash === null
      ? null
      : String(retained.access_hash),
  };
}

/** Attempt-local batch input, not a second admission policy or a persistent cache. */
export async function captureRetainedSessionAuthorities(
  conn: Conn,
  hashes: readonly string[],
) {
  const sessions = new Map((await conn.query(
    'SELECT s.* FROM json_each(?) selected JOIN session_authority s ON s.hash=CAST(selected.value AS TEXT)',
    [JSON.stringify([...new Set(hashes)])],
  )).map((row) => [String(row.hash), row]));
  const users = JSON.stringify([
    ...new Set([...sessions.values()].map((row) => String(row.localpart))),
  ]);
  const facts = new Map<string, AuthorityFact[]>();
  for (
    const row of await conn.query(
      'SELECT f.localpart,f.payload FROM json_each(?) selected JOIN authority_facts f ON f.localpart=CAST(selected.value AS TEXT)',
      [users],
    )
  ) {
    const lp = String(row.localpart);
    const group = facts.get(lp) ?? [];
    group.push(JSON.parse(String(row.payload)) as AuthorityFact);
    facts.set(lp, group);
  }
  const accounts = new Map((await conn.query(
    'SELECT u.localpart,u.deactivated FROM json_each(?) selected JOIN users u ON u.localpart=CAST(selected.value AS TEXT)',
    [users],
  )).map((row) => [String(row.localpart), row.deactivated === 1]));
  return (hash: string, refresh: boolean) => {
    const session = sessions.get(hash);
    if (!session || session.refresh !== (refresh ? 1 : 0)) return null;
    const lp = String(session.localpart);
    return validateRetainedSession(
      session,
      facts.get(lp) ?? [],
      accounts.get(lp) ?? false,
    );
  };
}

export function assertSessionAuthorityOwner(
  identity: AuthorityIdentity | null,
  session: Row | null,
) {
  if (
    identity && session &&
    (session.node !== identity.node ||
      session.incarnation !== identity.incarnation)
  ) ownerUnavailable();
}

export type SessionRetirement =
  | { side: 'home'; retired: ReadonlyMap<string, ReadonlySet<string>> }
  | {
    side: 'facade';
    sealedReplacement: string;
    archiveDenial?: SessionAttempt;
  };

/** The caller captures server-owned proof before entering the tenant. Missing
 * authority is not retirement; a sealed archive can prove denial without
 * installing a session. */
export async function retiredPredecessorSession(
  conn: Conn,
  identity: AuthorityIdentity | null,
  hash: string,
  refresh: boolean,
  proof: SessionRetirement,
) {
  if (proof.side === 'home') {
    if (refresh || identity?.node !== 'home' || !proof.retired.size) {
      return false;
    }
    const [session] = await conn.query(
      'SELECT node,incarnation FROM session_authority WHERE hash=? AND refresh=0',
      [hash],
    );
    return !!session &&
      proof.retired.get(String(session.node))?.has(
          String(session.incarnation),
        ) === true;
  }
  if (
    proof.archiveDenial?.hash === hash &&
    proof.archiveDenial.refresh === refresh
  ) return true;
  if (!identity || identity.node !== identity.edgeNode) return false;
  const rows = await conn.query(
    `SELECT 1 FROM session_authority s
       JOIN facade_owner_activation a
       JOIN facade_owner_controls c
         ON c.pairing=a.pairing AND c.revision=a.revision AND c.body_hash=a.body_hash
       JOIN json_each(c.signed_json,'$.body.retiredEdgeIncarnations') retired
       WHERE a.pairing=? AND s.hash=? AND s.refresh=? AND s.node=? AND s.incarnation<>?
         AND retired.value=s.incarnation
         AND json_extract(c.signed_json,'$.body.nodes[0].incarnation')=?
         AND json_extract(c.signed_json,'$.body.nodes[1].node')=?
         AND json_extract(c.signed_json,'$.body.nodes[1].incarnation')=?`,
    [
      proof.sealedReplacement,
      hash,
      refresh ? 1 : 0,
      identity.node,
      identity.incarnation,
      identity.homeIncarnation,
      identity.edgeNode,
      identity.edgeIncarnation,
    ],
  );
  return rows.length > 0;
}

export async function requireSessionAuthority(
  conn: Conn,
  hash: string,
  refresh: boolean,
  retirement?: SessionRetirement,
  portableToken?: PortableTokenPayload | null,
): Promise<void> {
  const identity = await tenantAuthority(conn);
  if (
    retirement &&
    await retiredPredecessorSession(
      conn,
      identity,
      hash,
      refresh,
      retirement,
    )
  ) {
    invalid();
  }
  if (!identity) return;
  await requireRestoredRoamingAccess(conn, hash, refresh);
  const session = await retainedSessionAuthority(conn, hash, refresh);
  if (session && !refresh && await roamingAccessByHash(conn, hash)) return;
  if (
    session && !refresh && portableToken &&
    session.node === portableToken.node &&
    session.localpart === portableToken.localpart &&
    session.device_id === portableToken.deviceId &&
    (portableToken.expiresAt === null || Date.now() < portableToken.expiresAt)
  ) return;
  if (
    session && refresh &&
    (session.node !== identity.node ||
      session.incarnation !== identity.incarnation) &&
    (await tenantAuthorityPeers(conn)).length >= 2
  ) {
    if (session.next_hash !== null) invalid();
    const sources = await tenantAuthoritySources(conn);
    if (
      sources.some((source) =>
        source.node === session.node &&
        source.incarnation === session.incarnation
      )
    ) return;
  }
  // Unknown digests retain the normal lookup's null/401.
  assertSessionAuthorityOwner(identity, session);
  if (session && !refresh) await requireIssuedRoamingExpiry(conn, hash);
}

export async function captureSessionAuthority(
  conn: Conn,
  localpart: string,
): Promise<{ facts: AuthorityFact[]; sessions: SessionFact[] }> {
  return {
    facts: (await conn.query(
      `SELECT f.payload FROM authority_facts f WHERE f.localpart=? AND NOT (
        f.kind='delete' AND EXISTS (
          SELECT 1 FROM authority_creation_evidence e WHERE e.id=json_extract(f.payload,'$.target')
        )
      ) ORDER BY f.node,f.incarnation,f.seq`,
      [localpart],
    )).map((row) => JSON.parse(String(row.payload))),
    sessions: (await conn.query(
      'SELECT * FROM session_authority WHERE localpart=? ORDER BY hash',
      [localpart],
    )).map((row) => ({
      hash: String(row.hash),
      node: String(row.node),
      incarnation: String(row.incarnation),
      localpart: String(row.localpart),
      deviceId: row.device_id === null ? null : String(row.device_id),
      deviceIncarnation: row.device_incarnation === null
        ? null
        : String(row.device_incarnation),
      barriers: JSON.parse(String(row.barriers)),
      refresh: row.refresh === 1,
      accessHash: row.access_hash === null ? null : String(row.access_hash),
      nextHash: row.next_hash === null ? null : String(row.next_hash),
      revision: Number(row.revision),
    })),
  };
}

function collision(): never {
  throw new MatrixError(409, 'M_UNKNOWN', 'authority fact collision');
}

async function historicalCreation(conn: Conn, id: string) {
  const [held] = await conn.query(
    'SELECT payload FROM authority_creation_evidence WHERE id=?',
    [id],
  );
  return held ? String(held.payload) : undefined;
}

/** Store verified missing deletion closure without making it an authority
 * candidate. Keep it separate from the compatible v1 current authority cut. */
export async function retainArchivedDeletionCreation(
  conn: Conn,
  deletion: AuthorityFact,
  creation: AuthorityFact,
): Promise<boolean> {
  validateSessionAuthority(deletion.localpart, {
    facts: [creation, deletion],
    sessions: [],
  }, { complete: true });
  if (
    deletion.kind !== 'delete' || creation.kind !== 'device' ||
    deletion.target !== creation.id
  ) return false;
  const encoded = canonicalJson(creation);
  const [live] = await conn.query(
    'SELECT payload FROM authority_facts WHERE id=?',
    [creation.id],
  );
  if (live) return live.payload === encoded;
  if (
    creation.node !== deletion.node ||
    creation.incarnation !== deletion.incarnation
  ) return false;
  const held = await historicalCreation(conn, creation.id);
  if (held !== undefined) return held === encoded;
  await conn.execute('INSERT INTO authority_creation_evidence VALUES(?,?)', [
    creation.id,
    encoded,
  ]);
  return true;
}

/** Decode before either comparing or installing authority. Complete home cuts
 * carry their own dependencies; reverse cuts may refer to retained home facts. */
export function validateSessionAuthority(
  localpart: string,
  raw: unknown,
  options: {
    sources?: readonly { node: string; incarnation: string }[];
    complete?: boolean;
    pairedRecovery?: boolean;
  } = {},
): { facts: AuthorityFact[]; sessions: SessionFact[] } {
  const object = (value: unknown) =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!object(raw)) collision();
  const view = raw as { facts: AuthorityFact[]; sessions: SessionFact[] };
  if (
    !Array.isArray(view.facts) || !Array.isArray(view.sessions) ||
    canonicalJson(Object.keys(view).sort()) !==
      canonicalJson(['facts', 'sessions'])
  ) collision();
  const validSource = (node: string, incarnation: string) =>
    typeof node === 'string' && node.length > 0 &&
    typeof incarnation === 'string' && incarnation.length > 0 &&
    (!options.sources ||
      options.sources.some((source) =>
        source.node === node && source.incarnation === incarnation
      ));
  const digest = (value: unknown): value is string =>
    typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  const facts = new Map<string, AuthorityFact>();
  for (const fact of view.facts) {
    if (
      !object(fact) || !validSource(fact.node, fact.incarnation) ||
      fact.localpart !== localpart || !Number.isSafeInteger(fact.seq) ||
      fact.seq < 1 ||
      fact.id !== canonicalJson([fact.node, fact.incarnation, fact.seq])
    ) collision();
    const common = {
      id: fact.id,
      node: fact.node,
      incarnation: fact.incarnation,
      seq: fact.seq,
      localpart,
    };
    let expected: AuthorityFact;
    switch (fact.kind) {
      case 'device':
        if (typeof fact.deviceId !== 'string' || !fact.deviceId) collision();
        expected = { ...common, kind: 'device', deviceId: fact.deviceId };
        break;
      case 'delete':
        if (
          typeof fact.deviceId !== 'string' || !fact.deviceId ||
          typeof fact.target !== 'string' || !fact.target
        ) collision();
        expected = {
          ...common,
          kind: 'delete',
          deviceId: fact.deviceId,
          target: fact.target,
        };
        break;
      case 'revoke':
        if (!digest(fact.target)) collision();
        expected = { ...common, kind: 'revoke', target: fact.target };
        break;
      case 'barrier':
        expected = { ...common, kind: 'barrier' };
        break;
      case 'deactivate':
        if (typeof fact.erase !== 'boolean') collision();
        expected = { ...common, kind: 'deactivate', erase: fact.erase };
        break;
      default:
        collision();
    }
    if (
      canonicalJson(fact) !== canonicalJson(expected) ||
      (facts.has(fact.id) &&
        canonicalJson(facts.get(fact.id)) !== canonicalJson(fact))
    ) collision();
    facts.set(fact.id, fact);
  }
  const sessions = new Map<string, SessionFact>();
  for (const session of view.sessions) {
    if (
      !object(session) || !validSource(session.node, session.incarnation) ||
      session.localpart !== localpart || !digest(session.hash) ||
      typeof session.refresh !== 'boolean' ||
      !Number.isSafeInteger(session.revision) || session.revision < 1 ||
      !Array.isArray(session.barriers) || session.barriers.some((id) =>
        typeof id !== 'string'
      ) ||
      canonicalJson(session.barriers) !==
        canonicalJson([...new Set(session.barriers)].sort()) ||
      (session.deviceId !== null &&
        (typeof session.deviceId !== 'string' || !session.deviceId)) ||
      (session.deviceIncarnation !== null &&
        typeof session.deviceIncarnation !== 'string') ||
      (session.deviceId === null) !== (session.deviceIncarnation === null) ||
      (session.refresh
        ? !digest(session.accessHash)
        : session.accessHash !== null) ||
      (session.nextHash !== null &&
        (!session.refresh || !digest(session.nextHash))) ||
      canonicalJson(Object.keys(session).sort()) !== canonicalJson([
          'hash',
          'node',
          'incarnation',
          'localpart',
          'deviceId',
          'deviceIncarnation',
          'barriers',
          'refresh',
          'accessHash',
          'nextHash',
          'revision',
        ].sort()) ||
      (sessions.has(session.hash) &&
        canonicalJson(sessions.get(session.hash)) !== canonicalJson(session))
    ) collision();
    sessions.set(session.hash, session);
    if (options.complete) {
      const device = session.deviceIncarnation === null
        ? undefined
        : facts.get(session.deviceIncarnation);
      if (
        (session.deviceId !== null &&
          !matchesSessionDevice(session, device, options.pairedRecovery)) ||
        session.barriers.some((id) => facts.get(id)?.kind !== 'barrier')
      ) collision();
    }
  }
  if (
    options.complete && view.facts.some((fact) =>
      fact.kind === 'delete' &&
      (facts.get(fact.target!)?.kind !== 'device' ||
        facts.get(fact.target!)?.deviceId !== fact.deviceId)
    )
  ) collision();
  return view;
}

function matchesSessionDevice(
  session: SessionFact,
  device: AuthorityFact | undefined,
  pairedRecovery = false,
  receiver?: AuthorityIdentity,
): boolean {
  if (
    device?.kind !== 'device' || device.localpart !== session.localpart ||
    device.deviceId !== session.deviceId
  ) return false;
  if (
    device.node === session.node && device.incarnation === session.incarnation
  ) return true;
  // Protected recovery can reference either enrolled owner. The caller still
  // verifies the sources; installing this evidence never issues credentials.
  if (pairedRecovery) {
    return device.node !== session.node &&
      (device.node === 'home' || session.node === 'home');
  }
  // The negotiated access stream may only reuse the receiver's own creation.
  return !!receiver && !session.refresh && device.node === receiver.node &&
    device.incarnation === receiver.incarnation;
}

export async function installSessionAuthority(
  conn: Conn,
  localpart: string,
  view: { facts: AuthorityFact[]; sessions: SessionFact[] },
  erasureCuts?: Record<string, ErasureCut>,
  options: {
    retiredEdgeIncarnations?: readonly string[];
    pairedRecovery?: boolean;
    reuseLocalDevice?: boolean;
  } = {},
): Promise<void> {
  const identity = await tenantAuthority(conn);
  if (!identity) ownerUnavailable();
  const sources = [
    ...await tenantAuthoritySources(conn),
    // Only authenticated complete home account snapshots can supply these.
    // Reverse admission and token/device ownership use the active identity.
    ...(options.retiredEdgeIncarnations ?? []).map((incarnation) => ({
      node: identity.edgeNode,
      incarnation,
    })),
  ];
  validateSessionAuthority(localpart, view, {
    sources,
  });
  const [beforeNews] = await conn.query(
    "SELECT value FROM counters WHERE name='e2ee_changes'",
  );
  let changed = false, publicChanged = false;
  const facts = new Map((await conn.query(
    'SELECT id,payload FROM authority_facts WHERE localpart=?',
    [localpart],
  )).map((row) => [String(row.id), String(row.payload)]));
  for (const fact of view.facts) {
    const payload = canonicalJson(fact);
    let old = facts.get(fact.id);
    if (old === undefined) {
      // IDs are global across accounts. Only new local facts need this lookup;
      // retained immutable facts were already validated at their admission cut.
      const [other] = await conn.query(
        'SELECT payload FROM authority_facts WHERE id=?',
        [fact.id],
      );
      if (other) old = String(other.payload);
    }
    if (old !== undefined) {
      if (old !== payload) collision();
      continue;
    }
    const history = await historicalCreation(conn, fact.id);
    if (history !== undefined) {
      if (history !== payload) collision();
      continue;
    }
    changed = true;
    if (fact.kind !== 'device') orderRoomAuthorityBlock(conn);
    publicChanged ||= fact.kind === 'device' ||
      (fact.kind === 'delete' &&
        !await historicalCreation(conn, fact.target!)) ||
      fact.kind === 'deactivate';
    await conn.execute(
      'INSERT INTO authority_facts VALUES(?,?,?,?,?,?,?)',
      [
        fact.id,
        fact.node,
        fact.incarnation,
        fact.seq,
        localpart,
        fact.kind,
        payload,
      ],
    );
    facts.set(fact.id, payload);
  }
  const sessions = new Map((await conn.query(
    'SELECT * FROM session_authority WHERE localpart=?',
    [localpart],
  )).map((row) => [String(row.hash), row]));
  for (const session of view.sessions) {
    const old = sessions.get(session.hash) ?? (await conn.query(
      'SELECT * FROM session_authority WHERE hash=?',
      [session.hash],
    ))[0];
    if (session.deviceId !== null) {
      const device = facts.get(session.deviceIncarnation!);
      if (!device) collision();
      const fact = JSON.parse(device) as AuthorityFact;
      const pairedRecovery = options.pairedRecovery && sources.some(
        (source) =>
          source.node === fact.node && source.incarnation === fact.incarnation,
      );
      if (
        !matchesSessionDevice(
          session,
          fact,
          pairedRecovery,
          options.reuseLocalDevice ? identity : undefined,
        )
      ) collision();
    }
    for (const barrier of session.barriers) {
      const fact = facts.get(barrier);
      if (
        !fact || (JSON.parse(fact) as AuthorityFact).kind !== 'barrier'
      ) collision();
    }
    const immutable = [
      session.node,
      session.incarnation,
      localpart,
      session.deviceId,
      session.deviceIncarnation,
      canonicalJson(session.barriers),
      session.refresh ? 1 : 0,
    ];
    if (old) {
      if (
        canonicalJson([
          old.node,
          old.incarnation,
          old.localpart,
          old.device_id,
          old.device_incarnation,
          old.barriers,
          old.refresh,
        ]) !== canonicalJson(immutable)
      ) collision();
      if (Number(old.revision) > session.revision) continue;
      if (Number(old.revision) === session.revision) {
        if (
          old.access_hash !== session.accessHash ||
          old.next_hash !== session.nextHash
        ) {
          if (
            session.refresh && old.next_hash !== null &&
            session.nextHash !== null &&
            (await tenantAuthorityPeers(conn)).length >= 2
          ) {
            // Concurrent foreign refresh rotations on two healthy facades both
            // spend the same refresh token. Converge deterministically on the
            // lexically smaller successor so replication never stalls with 409.
            const keepOld = canonicalJson([old.next_hash, old.access_hash]) <=
              canonicalJson([session.nextHash, session.accessHash]);
            if (keepOld) continue;
            await conn.execute(
              'UPDATE session_authority SET access_hash=?,next_hash=?,revision=? WHERE hash=?',
              [
                session.accessHash,
                session.nextHash,
                session.revision,
                session.hash,
              ],
            );
            sessions.set(session.hash, {
              hash: session.hash,
              node: session.node,
              incarnation: session.incarnation,
              localpart,
              device_id: session.deviceId,
              device_incarnation: session.deviceIncarnation,
              barriers: canonicalJson(session.barriers),
              refresh: session.refresh ? 1 : 0,
              access_hash: session.accessHash,
              next_hash: session.nextHash,
              revision: session.revision,
            });
            continue;
          }
          collision();
        }
        continue;
      }
      if (
        !session.refresh ||
        (old.next_hash !== null && session.nextHash === null)
      ) collision();
      // Only protected recovery metadata changes. Foreign records never enter
      // access_tokens/refresh_tokens or become independently usable sessions.
      await conn.execute(
        'UPDATE session_authority SET access_hash=?,next_hash=?,revision=? WHERE hash=?',
        [session.accessHash, session.nextHash, session.revision, session.hash],
      );
    } else {
      await conn.execute(
        'INSERT INTO session_authority VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        [
          session.hash,
          ...immutable,
          session.accessHash,
          session.nextHash,
          session.revision,
        ],
      );
    }
    sessions.set(session.hash, {
      hash: session.hash,
      node: session.node,
      incarnation: session.incarnation,
      localpart,
      device_id: session.deviceId,
      device_incarnation: session.deviceIncarnation,
      barriers: canonicalJson(session.barriers),
      refresh: session.refresh ? 1 : 0,
      access_hash: session.accessHash,
      next_hash: session.nextHash,
      revision: session.revision,
    });
  }
  for (const payload of facts.values()) {
    const deletion = JSON.parse(payload) as AuthorityFact;
    if (deletion.kind !== 'delete') continue;
    const target = facts.get(deletion.target!) ??
      await historicalCreation(conn, deletion.target!);
    if (
      !target ||
      (JSON.parse(target) as AuthorityFact).kind !== 'device' ||
      (JSON.parse(target) as AuthorityFact).localpart !== localpart ||
      (JSON.parse(target) as AuthorityFact).deviceId !==
        deletion.deviceId
    ) collision();
  }
  for (
    const mapping of await conn.query(
      'SELECT a.* FROM authority_devices a JOIN devices d ON d.localpart=a.localpart AND d.device_id=a.device_id WHERE a.localpart=?',
      [localpart],
    )
  ) {
    const winner = await registryDevice(
      conn,
      localpart,
      String(mapping.device_id),
    );
    const deleted = await conn.query(
      "SELECT id FROM authority_facts WHERE localpart=? AND kind='delete' AND json_extract(payload,'$.target')=?",
      [localpart, mapping.incarnation],
    );
    if (winner?.id !== mapping.incarnation || deleted.length) {
      await deleteDevice(conn, String(mapping.device_id), localpart, false);
    }
  }
  if (
    (await conn.query(
      "SELECT id FROM authority_facts WHERE localpart=? AND kind='deactivate'",
      [localpart],
    )).length
  ) {
    const [tenant] = await conn.query('SELECT server_name FROM tenant');
    const erase = (await conn.query(
      "SELECT id FROM authority_facts WHERE localpart=? AND kind='deactivate' AND json_extract(payload,'$.erase')=1",
      [localpart],
    )).length > 0;
    if (
      erase && erasureCuts === undefined &&
      !(await conn.query(
        'SELECT localpart FROM erased_users WHERE localpart=?',
        [localpart],
      )).length
    ) authUnavailable();
    await deactivateUserRows(
      conn,
      String(tenant.server_name),
      localpart,
      erase ? erasureCuts : undefined,
      true,
    );
  }
  // Replica revocation must also cancel issuer-local push/refresh work. Keeping
  // only an HTTP gate would leave already registered workers authorized.
  for (const table of ['access_tokens', 'refresh_tokens']) {
    for (
      const row of await conn.query(
        `SELECT token FROM ${table} WHERE localpart=?`,
        [localpart],
      )
    ) {
      const hash = String(row.token);
      try {
        // Only definitive revocation removes rows here. A restored roaming
        // session that is withheld, but not revoked, must remain recoverable.
        await retainedSessionAuthority(conn, hash, table === 'refresh_tokens');
      } catch (error) {
        if (!(error instanceof MatrixError) || error.status !== 401) {
          throw error;
        }
        if (table === 'access_tokens') {
          await deletePushersForToken(conn, hash, false);
          await conn.execute(
            'DELETE FROM refresh_tokens WHERE access_token=?',
            [hash],
          );
        }
        await conn.execute(`DELETE FROM ${table} WHERE token=?`, [hash]);
      }
    }
  }
  if (changed) {
    const [afterNews] = await conn.query(
      "SELECT value FROM counters WHERE name='e2ee_changes'",
    );
    if (
      publicChanged &&
      Number(afterNews?.value ?? 0) === Number(beforeNews?.value ?? 0)
    ) {
      const [tenant] = await conn.query('SELECT server_name FROM tenant');
      await appendImportedKeyNotice(
        conn,
        localpart,
        '@' + localpart + ':' + tenant.server_name,
        true,
      );
    } else {
      // Local deletion/deactivation already retained its own key intent; all
      // authority changes still need durable discovery for cancelled owner work.
      await recordTenantProjection(conn);
    }
  }
}
