// Import and authenticate only digest authority from an exact applied cut.
// Replicated access digests never enter the issuer's refresh token tables.
import type { Conn } from '#engine/store/db.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { DomainBinding } from '#engine/facade/domain-control.ts';
import type { Stream } from '#engine/facade/protocol.ts';
import { nextCounter } from './accountdata.ts';
import { deviceById } from './devices.ts';
import type { DeviceIdentity } from './devices.ts';
import type { RoomAuthor } from './roaming-room-admission.ts';
import type { ClientReceipt, PublicDeviceEdit } from './roaming-devices.ts';
import type { AccessTokenRow } from './auth.ts';
import { confirmAccessToken } from './auth.ts';
import { orderRoomAuthorityBlock } from './roaming-room-fence.ts';
import {
  type AuthorityFact,
  installSessionAuthority,
  nextAuthorityPosition,
  registryDevice,
  retainedSessionAuthority,
  type SessionFact,
  tenantAuthority,
} from './session-authority.ts';

type Scope = Pick<DomainBinding, 'pairing' | 'grantRevision' | 'localpart'>;
const scope = (s: Scope) => [s.pairing, s.grantRevision, s.localpart];
type Mark = 'issued' | 'use' | 'seal' | 'peer-seal' | 'restore';

function requireLiveExpiry(expires: number | null): void {
  if (expires !== null && expires <= Date.now()) {
    throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'access token expired', {
      errcode: 'M_UNKNOWN_TOKEN',
      error: 'access token expired',
      soft_logout: true,
    });
  }
}

/** Expiry is mandatory once the issuing digest enters a roaming cut. Keep
 * preexisting informational expiry behavior for purely local sessions. */
export async function requireIssuedRoamingExpiry(conn: Conn, digest: string) {
  const [row] = await conn.query(
    `SELECT t.expires_ms FROM access_tokens t WHERE t.token=? AND t.expires_ms IS NOT NULL
      AND EXISTS (SELECT 1 FROM roaming_access_marks m WHERE m.localpart=t.localpart
        AND m.digest=t.token AND m.kind='issued')`,
    [digest],
  );
  if (row) requireLiveExpiry(Number(row.expires_ms));
}

/** Withhold materialized replicas and issuer-held digests previously exported
 * on a roaming cut. An archive or a repeated cut cannot lift this hold. */
export async function withholdRestoredRoamingAccess(conn: Conn) {
  await conn.execute(`INSERT INTO roaming_access_marks
    SELECT pairing,grant_revision,localpart,digest,'restore' FROM roaming_access_tokens
    WHERE true ON CONFLICT DO NOTHING`);
  await conn.execute(`INSERT INTO roaming_access_marks
    SELECT DISTINCT c.pairing,c.grant_revision,c.localpart,json_extract(s.value,'$.digest'),'restore'
    FROM (SELECT * FROM roaming_access_cuts UNION ALL SELECT * FROM roaming_device_cuts) c
    JOIN json_each(c.signed_json,'$.body.state.sessions') s
    JOIN access_tokens t ON t.token=json_extract(s.value,'$.digest') AND t.localpart=c.localpart
    WHERE c.bootstrap_hash IS NULL ON CONFLICT DO NOTHING`);
  // Count distinct digests already on hold as well as newly marked ones, so
  // restoring a second archive of the same tenant reports the same hold.
  const [held] = await conn.query(
    "SELECT COUNT(DISTINCT digest) AS count FROM roaming_access_marks WHERE kind='restore'",
  );
  return { disposition: 'withheld', heldDigests: Number(held.count) } as const;
}

export async function requireRestoredRoamingAccess(
  conn: Conn,
  digest: string,
  refresh: boolean,
) {
  const [held] = await conn.query(
    `SELECT 1 FROM roaming_access_marks m
    WHERE kind='restore' AND digest=${
      refresh ? '(SELECT access_token FROM refresh_tokens WHERE token=?)' : '?'
    } LIMIT 1`,
    [digest],
  );
  if (held) {
    throw new MatrixError(
      401,
      'M_UNKNOWN_TOKEN',
      'roaming session awaits restore reconciliation',
      {
        errcode: 'M_UNKNOWN_TOKEN',
        error: 'roaming session awaits restore reconciliation',
        soft_logout: true,
      },
    );
  }
}

export type AccessPublication = {
  wait(signal?: AbortSignal): Promise<
    {
      accepted: ReadonlySet<string>;
      sealed: ReadonlySet<string>;
      used: ReadonlySet<string>;
    } | null
  >;
};
export type PreparedRoamingAccess = {
  accepts(conn: Conn, scope: Scope): Promise<boolean>;
  admitRoomEvent?(
    conn: Conn,
    author: RoomAuthor,
    eventId: string,
  ): Promise<void>;
  editDevice?(
    conn: Conn,
    device: DeviceIdentity,
    edit: PublicDeviceEdit,
  ): Promise<boolean>;
  transactionResult?(
    conn: Conn,
    device: DeviceIdentity,
    endpoint: string,
    txn: string,
    payload: string,
    peerOnly?: boolean,
  ): Promise<string | null>;
  retainTransaction?(
    conn: Conn,
    device: DeviceIdentity,
    result: Omit<ClientReceipt, 'deviceId' | 'deviceIncarnation'>,
  ): Promise<void>;
  reuseDevice?(
    conn: Conn,
    localpart: string,
    deviceId: string,
  ): Promise<string | null>;
  stage?(conn: Conn, localpart: string): Promise<AccessPublication | null>;
  seal?(
    conn: Conn,
    localpart: string,
    digest: string,
  ): Promise<AccessPublication | null>;
  reconcile?(conn: Conn): Promise<readonly Stream[]>;
};
export type RoamingAccessAuthority = {
  inbox?: import('./roaming-inbox.ts').InboxAdmission;
  prepare(): Promise<PreparedRoamingAccess | undefined>;
  wake(streams: readonly Stream[]): void;
  requireTransactionCut?(device: DeviceIdentity): Promise<void>;
};

export async function markRoamingAccess(
  conn: Conn,
  s: Scope,
  digest: string,
  kind: Mark,
) {
  return await conn.execute(
    'INSERT INTO roaming_access_marks VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING',
    [...scope(s), digest, kind],
  );
}

async function marked(conn: Conn, s: Scope, digest: string, kind: Mark) {
  const [row] = await conn.query(
    'SELECT 1 FROM roaming_access_marks WHERE pairing=? AND grant_revision=? AND localpart=? AND digest=? AND kind=?',
    [...scope(s), digest, kind],
  );
  return !!row;
}

export async function roamingAccessByHash(
  conn: Conn,
  digest: string,
): Promise<(AccessTokenRow & Scope) | null> {
  const [row] = await conn.query(
    `SELECT t.*,d.generation FROM roaming_access_tokens t
    JOIN tenant_authority a ON a.singleton=1 AND
      ((a.node='home' AND t.source=a.edge_node AND t.incarnation=a.edge_incarnation) OR
       (a.node=a.edge_node AND t.source='home' AND t.incarnation=a.home_incarnation) OR
       EXISTS (SELECT 1 FROM tenant_authority_peers p
         WHERE p.node=t.source AND p.incarnation=t.incarnation))
    JOIN facade_owner_activation o ON o.pairing=t.pairing
    JOIN facade_owner_controls c ON c.pairing=o.pairing AND c.revision=o.revision
      AND json_extract(c.signed_json,'$.body.grantRevision')=t.grant_revision
    JOIN authority_devices d ON d.localpart=t.localpart AND d.device_id=t.device_id
      AND d.incarnation=t.device_incarnation
    JOIN devices v ON v.localpart=d.localpart AND v.device_id=d.device_id AND v.generation=d.generation
    WHERE t.digest=?`,
    [digest],
  );
  if (!row) return null;
  const s = {
    pairing: String(row.pairing),
    grantRevision: Number(row.grant_revision),
    localpart: String(row.localpart),
  };
  const expires = row.expires_ms === null ? null : Number(row.expires_ms);
  requireLiveExpiry(expires);
  if (await marked(conn, s, digest, 'peer-seal')) {
    throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'refresh candidate replaced');
  }
  return {
    ...s,
    token: digest,
    device_id: String(row.device_id),
    generation: Number(row.generation),
    expires_ms: expires,
  };
}

export async function confirmRoamingAccess(
  conn: Conn,
  digest: string,
  requireWrite?: () => void,
  admission?: PreparedRoamingAccess,
) {
  if (!admission) return false;
  const imported = await roamingAccessByHash(conn, digest);
  if (
    !imported || await marked(conn, imported, digest, 'use') ||
    !await admission.accepts(conn, imported)
  ) return false;
  requireWrite?.();
  return await markRoamingAccess(conn, imported, digest, 'use') > 0;
}

async function concurrentCreations(
  conn: Conn,
  localpart: string,
  incoming: readonly AuthorityFact[],
) {
  const identity = await tenantAuthority(conn);
  if (!identity) return [];
  const local = (await conn.query(
    "SELECT payload FROM authority_facts WHERE localpart=? AND node=? AND incarnation=? AND kind='device' ORDER BY seq",
    [localpart, identity.node, identity.incarnation],
  )).map(({ payload }) => JSON.parse(String(payload)) as AuthorityFact);
  const first = new Map<string, AuthorityFact>();
  for (const fact of local) {
    if (!first.has(fact.deviceId!)) first.set(fact.deviceId!, fact);
  }
  const conflicts = new Map<
    string,
    { incarnation: string; winner: string; reason: string }
  >();
  for (const peer of incoming) {
    if (peer.kind !== 'device') continue;
    const own = first.get(peer.deviceId!);
    if (!own || own.node === peer.node) continue;
    const [home, edge] = own.node === 'home' ? [own, peer] : [peer, own];
    // A creation can only be minted if the issuer has not learned another
    // issuer's creation for this ID (reuse binds the observed incarnation).
    // Retain that conflict on the owning apply receipt without exposing names,
    // keys or token digests. The creation facts themselves remain immutable.
    if (!conflicts.has(edge.id)) {
      conflicts.set(edge.id, {
        incarnation: edge.id,
        winner: home.id,
        reason: 'concurrent-device-id',
      });
    }
  }
  return [...conflicts.values()];
}

export type RoomRetirementCut = {
  homeIncarnation: string;
  homeSequence: number;
};

/** Only the home-owned inbound application of this exact losing creation can
 * establish the retirement. The same disposition may recur in later cuts. */
export async function readRoomRetirement(
  conn: Pick<Conn, 'query'>,
  creation: Pick<AuthorityFact, 'id' | 'node' | 'incarnation'>,
): Promise<RoomRetirementCut | null | undefined> {
  const [row] = await conn.query(
    `SELECT d.value IS NOT NULL AS stamped,
      json_extract(a.result_json,'$.roomRetirement.homeIncarnation') AS home_incarnation,
      json_extract(a.result_json,'$.roomRetirement.homeSequence') AS home_sequence
    FROM facade_link_applications a
    JOIN json_each(a.result_json,'$.retired') r
    LEFT JOIN json_each(a.result_json,'$.roomRetirement.devices') d ON d.value=?
    WHERE a.peer=? AND a.source=? AND a.incarnation=?
      AND json_extract(a.result_json,'$.kind')='roaming-cut'
      AND json_extract(r.value,'$.incarnation')=?
      AND json_extract(r.value,'$.reason')='concurrent-device-id'
    ORDER BY stamped DESC LIMIT 1`,
    [
      creation.id,
      creation.node,
      creation.node,
      creation.incarnation,
      creation.id,
    ],
  );
  if (!row) return undefined;
  if (!row.stamped) return null; // Retirement without proof of its home order.
  return {
    homeIncarnation: String(row.home_incarnation),
    homeSequence: Number(row.home_sequence),
  };
}

/** Retain the first retirement with the exact incoming apply receipt, not at
 * creation, journal ACK or a later suffix. The fence also covers cases where
 * a different authority stream has already installed the creation facts. */
async function stampRoomRetirement(
  conn: Conn,
  view: DomainBinding,
  retired: readonly { incarnation: string }[],
) {
  if (!retired.length) return;
  const home = await tenantAuthority(conn);
  if (home?.node !== 'home') return;
  const devices: string[] = [];
  for (const item of retired) {
    const held = await readRoomRetirement(conn, {
      id: item.incarnation,
      node: view.source,
      incarnation: view.incarnation,
    });
    if (held === undefined) devices.push(item.incarnation);
  }
  if (!devices.length) return;
  orderRoomAuthorityBlock(conn);
  return {
    devices,
    homeIncarnation: home.incarnation,
    homeSequence: await nextAuthorityPosition(conn, home),
  };
}

export async function applyRoamingAccess(
  conn: Conn,
  view: DomainBinding,
  state: {
    authority: { facts: AuthorityFact[]; uses: string[]; seals: string[] };
    devices: { id: string; incarnation: string; name: string | null }[];
    sessions: {
      digest: string;
      device: string;
      incarnation: string;
      expires: number | null;
      barriers: string[];
    }[];
  },
) {
  const { localpart, source, incarnation } = view;
  const retired = await concurrentCreations(
    conn,
    localpart,
    state.authority.facts,
  );
  const roomRetirement = await stampRoomRetirement(conn, view, retired);
  const sessions: SessionFact[] = state.sessions.map((s) => ({
    hash: s.digest,
    node: source,
    incarnation,
    localpart,
    deviceId: s.device,
    deviceIncarnation: s.incarnation,
    barriers: s.barriers,
    refresh: false,
    accessHash: null,
    nextHash: null,
    revision: 1,
  }));
  await installSessionAuthority(
    conn,
    localpart,
    {
      facts: state.authority.facts,
      sessions,
    },
    undefined,
    { reuseLocalDevice: true },
  );
  for (const offer of state.devices) {
    const registered = await registryDevice(conn, localpart, offer.id);
    if (
      registered?.id !== offer.incarnation || registered.node !== source ||
      registered.incarnation !== incarnation
    ) continue;
    const [deleted] = await conn.query(
      "SELECT 1 FROM authority_facts WHERE localpart=? AND ((kind='delete' AND json_extract(payload,'$.target')=?) OR kind='deactivate') LIMIT 1",
      [localpart, offer.incarnation],
    );
    if (deleted || await deviceById(conn, offer.id, localpart)) continue;
    const generation = await nextCounter(conn, 'device_generation');
    await conn.execute(
      'INSERT INTO devices(device_id,localpart,generation,display_name) VALUES(?,?,?,?)',
      [offer.id, localpart, generation, offer.name],
    );
    await conn.execute(
      'INSERT INTO authority_devices VALUES(?,?,?,?) ON CONFLICT(localpart,device_id) DO UPDATE SET incarnation=excluded.incarnation,generation=excluded.generation',
      [localpart, offer.id, offer.incarnation, generation],
    );
  }
  for (const s of state.sessions) {
    const values = [
      s.digest,
      ...scope(view),
      source,
      incarnation,
      s.device,
      s.incarnation,
      s.expires,
    ];
    const [previous] = await conn.query(
      'SELECT * FROM roaming_access_tokens WHERE digest=?',
      [s.digest],
    );
    if (!previous) {
      await conn.execute(
        'INSERT INTO roaming_access_tokens VALUES(?,?,?,?,?,?,?,?,?)',
        values,
      );
    } else if (
      [
        previous.digest,
        previous.pairing,
        previous.grant_revision,
        previous.localpart,
        previous.source,
        previous.incarnation,
        previous.device_id,
        previous.device_incarnation,
        previous.expires_ms,
      ].some((value, i) => value !== values[i])
    ) {
      throw new MatrixError(
        409,
        'M_CONFLICT',
        'roaming access binding changed',
      );
    }
  }
  const identity = await tenantAuthority(conn);
  for (const d of state.authority.uses) {
    const [issued] = await conn.query(
      'SELECT 1 FROM session_authority WHERE hash=? AND localpart=? AND node=? AND incarnation=? AND refresh=0',
      [d, localpart, identity?.node ?? '', identity?.incarnation ?? ''],
    );
    if (!issued) continue;
    await confirmAccessToken(conn, d);
  }
  const sealed: string[] = [];
  const used: string[] = [];
  for (const d of state.authority.seals) {
    const [bound] = await conn.query(
      'SELECT 1 FROM roaming_access_tokens WHERE digest=? AND pairing=? AND grant_revision=? AND localpart=? AND source=? AND incarnation=?',
      [d, ...scope(view), source, incarnation],
    );
    if (!bound) continue;
    if (await marked(conn, view, d, 'use')) {
      used.push(d);
      continue;
    }
    await markRoamingAccess(conn, view, d, 'peer-seal');
    sealed.push(d);
  }
  // Attest what this receiver can actually authenticate in this same
  // transaction. Applying a cut is not itself acceptance of its candidates.
  const accepted: string[] = [];
  for (const { digest } of state.sessions) {
    try {
      await requireRestoredRoamingAccess(conn, digest, false);
      if (
        await retainedSessionAuthority(conn, digest, false) &&
        await roamingAccessByHash(conn, digest)
      ) accepted.push(digest);
    } catch (error) {
      if (!(error instanceof MatrixError) || error.status !== 401) throw error;
    }
  }
  return {
    accepted,
    sealed,
    used,
    ...(retired.length ? { retired } : {}),
    ...(roomRetirement ? { roomRetirement } : {}),
  };
}
