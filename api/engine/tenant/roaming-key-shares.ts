// Tenant owner: a key ID has one home-authorized history. The claimable
// material table is only a projection of that history, not an inventory copy.
import type { Conn } from '#engine/store/db.ts';
import { canonicalJson } from '#engine/canonical.ts';
import { config } from '#engine/config.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { nextCounter } from './accountdata.ts';
import { poolChanged } from './changes.ts';
import { deviceById, type DeviceIdentity } from './devices.ts';
import { materialHash as keyMaterialHash } from './e2ee.ts';
import {
  ownsDeviceRow,
  registryDevice,
  tenantAuthority,
  tenantAuthorityPeers,
} from './session-authority.ts';
import {
  commitFallbackProposal,
  type FallbackAlgorithm,
  fallbackAlgorithm,
  fallbackAlgorithmTag,
  type FallbackFact,
  type FallbackProposal,
  fallbackUse,
  heldFallback,
  importFallbackFact,
  prepareFallbackProposal,
  refreshFallbackPublication,
} from './fallback-publications.ts';

export const ROAMING_KEY_SHARES_SQL = `
CREATE TABLE roaming_key_scopes(localpart TEXT PRIMARY KEY,pairing TEXT NOT NULL,revision INTEGER NOT NULL,home TEXT NOT NULL,edge TEXT NOT NULL,ready INTEGER NOT NULL DEFAULT 0,burned INTEGER NOT NULL DEFAULT 0,probe INTEGER);
CREATE TABLE roaming_key_ids(localpart TEXT NOT NULL,device_id TEXT NOT NULL,incarnation TEXT NOT NULL,algorithm TEXT NOT NULL,key_id TEXT NOT NULL,hash TEXT NOT NULL,owner TEXT NOT NULL,state TEXT NOT NULL,allocation INTEGER,PRIMARY KEY(localpart,incarnation,algorithm,key_id));
CREATE INDEX roaming_key_allocations ON roaming_key_ids(localpart,incarnation,algorithm,owner,state,allocation);
CREATE TABLE roaming_key_pending(localpart TEXT NOT NULL,incarnation TEXT NOT NULL,algorithm TEXT NOT NULL,key_id TEXT NOT NULL,cohort INTEGER NOT NULL,json TEXT NOT NULL,PRIMARY KEY(localpart,incarnation,algorithm,key_id));
CREATE TABLE roaming_key_intents(localpart TEXT NOT NULL,pairing TEXT NOT NULL,revision INTEGER NOT NULL,pos INTEGER NOT NULL,payload TEXT NOT NULL,published INTEGER NOT NULL DEFAULT 0,device_cut INTEGER,owner_revision INTEGER,PRIMARY KEY(localpart,pairing,revision,pos));
CREATE TABLE roaming_spare_history(localpart TEXT NOT NULL,incarnation TEXT NOT NULL,algorithm TEXT NOT NULL,key_id TEXT NOT NULL,hash TEXT NOT NULL,revision INTEGER,edge_base INTEGER,PRIMARY KEY(localpart,incarnation,algorithm,key_id),UNIQUE(localpart,incarnation,algorithm,revision));
`;

export const ROAMING_KEY_STARTERS_SQL = `
CREATE TABLE roaming_key_starters(localpart TEXT NOT NULL,pairing TEXT NOT NULL,revision INTEGER NOT NULL,incarnation TEXT NOT NULL,device_id TEXT NOT NULL,probe INTEGER NOT NULL,slots INTEGER NOT NULL,reported INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(localpart,pairing,revision,incarnation));
`;

export const ROAMING_KEY_PEER_SCOPES_SQL = `
CREATE TABLE roaming_key_peer_scopes(
  localpart TEXT NOT NULL,
  pairing TEXT NOT NULL,
  revision INTEGER NOT NULL,
  home TEXT NOT NULL,
  edge_node TEXT NOT NULL,
  edge_incarnation TEXT NOT NULL,
  ready INTEGER NOT NULL DEFAULT 0,
  burned INTEGER NOT NULL DEFAULT 0,
  probe INTEGER,
  PRIMARY KEY(localpart, pairing)
);
`;

export type PeerKeyScope = {
  localpart: string;
  pairing: string;
  revision: number;
  home: string;
  edgeNode: string;
  edgeIncarnation: string;
  ready?: boolean;
  probe?: number | null;
};
export type PeerKeyScopeState = Required<PeerKeyScope> & { burned: boolean };

export type KeyScope = {
  localpart: string;
  pairing: string;
  revision: number;
  home: string;
  edge: string;
};
export type Ref = { deviceId: string; incarnation: string };
export type KeyRef = Ref & { algorithm: string; id: string; hash: string };
export type KeyFact =
  | { kind: 'bootstrap' }
  | { kind: 'probe' | 'report'; probe: number }
  | (Ref & { kind: 'probe'; probe: number; slots: number })
  | (Ref & { kind: 'report'; probe: number; slots: number })
  | (Ref & { kind: 'settle'; probe: number })
  | { kind: 'fallback'; fact: FallbackFact }
  | (Ref & { kind: 'replacement'; proposal: FallbackProposal })
  | (KeyRef & { kind: 'upload' | 'allow' | 'deny' | 'legacy' | 'used' })
  | (KeyRef & {
    kind: 'grant';
    allocation: number;
    cohort: number;
    json: string;
    probe?: number;
  });

const rowArgs = (
  scope: Pick<KeyScope, 'localpart'>,
  ref: KeyRef,
) => [scope.localpart, ref.incarnation, ref.algorithm, ref.id];
const where = 'localpart=? AND incarnation=? AND algorithm=? AND key_id=?';
const deviceArgs = (
  d: DeviceIdentity,
) => [d.localpart, d.deviceId, d.generation];
const atDevice = 'localpart=? AND device_id=? AND generation=?';
const atStarter = 'localpart=? AND pairing=? AND revision=? AND incarnation=?';
const stagedWork = new WeakMap<Conn, Map<string, KeyScope>>();

/** Only new inventory or intents in the current attempt can schedule export. */
export function stagedKeyScopes(conn: Conn): Iterable<KeyScope> {
  return stagedWork.get(conn)?.values() ?? [];
}

function recordKeyWork(conn: Conn, scope: KeyScope) {
  let staged = stagedWork.get(conn);
  if (!staged) stagedWork.set(conn, staged = new Map());
  staged.set(scope.localpart, scope);
}

async function readScope(conn: Conn, localpart: string) {
  const [row] = await conn.query(
    'SELECT * FROM roaming_key_scopes WHERE localpart=?',
    [localpart],
  );
  if (!row) return null;
  const scope = {
    localpart,
    pairing: String(row.pairing),
    revision: Number(row.revision),
    home: String(row.home),
    edge: String(row.edge),
  };
  const owner = await tenantAuthority(conn);
  const compatible = owner?.homeIncarnation === scope.home &&
    owner.edgeIncarnation === scope.edge;
  return {
    ...scope,
    ready: row.ready === 1,
    burned: row.burned === 1 || !compatible,
    isHome: owner?.node === 'home',
  };
}

export async function keyPoolScope(conn: Conn, d: DeviceIdentity) {
  const scope = await readScope(conn, d.localpart);
  if (!scope) return null;
  const ref = await registryDevice(conn, d.localpart, d.deviceId);
  const [mapping] = await conn.query(
    `SELECT incarnation FROM authority_devices WHERE ${atDevice}`,
    deviceArgs(d),
  );
  if (!ref || ref.id !== mapping?.incarnation) return null;
  const [user] = await conn.query(
    'SELECT deactivated FROM users WHERE localpart=?',
    [d.localpart],
  );
  if (user?.deactivated !== 0) return null;
  return { ...scope, incarnation: ref.id };
}

export function unavailable(): never {
  throw new MatrixError(503, 'M_UNAVAILABLE', 'roaming key owner unavailable');
}
function conflict(): never {
  throw new MatrixError(
    400,
    'M_INVALID_PARAM',
    'conflicting one-time key identity',
  );
}

async function enqueue(conn: Conn, scope: KeyScope, fact: KeyFact) {
  await conn.execute(
    'INSERT INTO roaming_key_intents(localpart,pairing,revision,pos,payload) VALUES(?,?,?,?,?)',
    [
      scope.localpart,
      scope.pairing,
      scope.revision,
      await nextCounter(conn, 'roaming_key_intent'),
      canonicalJson(fact),
    ],
  );
  recordKeyWork(conn, scope);
}

async function rememberSpare(
  conn: Conn,
  scope: KeyScope,
  incarnation: string,
  algorithm: FallbackAlgorithm,
  id: string,
  json: string,
  revision: number | null = null,
  edgeBase: number | null = null,
) {
  await conn.execute(
    'INSERT INTO roaming_spare_history VALUES(?,?,?,?,?,?,?) ON CONFLICT(localpart,incarnation,algorithm,key_id) DO NOTHING',
    [
      scope.localpart,
      incarnation,
      algorithm,
      id,
      keyMaterialHash(json),
      revision,
      edgeBase,
    ],
  );
}

function spareRef(
  scope: { home: string; incarnation: string },
  device: DeviceIdentity,
  algorithm: FallbackAlgorithm,
) {
  return {
    ...fallbackAlgorithmTag(algorithm),
    homeIncarnation: scope.home,
    deviceIncarnation: scope.incarnation,
    deviceId: device.deviceId,
  };
}

export async function uploadSharedFallback(
  conn: Conn,
  device: DeviceIdentity,
  algorithm: FallbackAlgorithm,
  id: string,
  json: string,
) {
  const scope = await keyPoolScope(conn, device);
  if (!scope) return false;
  if (scope.burned) unavailable();
  const ref = spareRef(scope, device, algorithm);
  const proposal = await prepareFallbackProposal(conn, device, ref, id, json);
  if (!proposal) {
    throw new MatrixError(
      400,
      'M_INVALID_PARAM',
      'invalid roaming fallback material',
    );
  }
  if (!scope.isHome) {
    // The ordered home stream publishes both algorithm baselines before its
    // bootstrap marker. Before then, a missing revision is not an empty pool.
    if (!scope.ready) unavailable();
    await enqueue(conn, scope, {
      kind: 'replacement',
      deviceId: device.deviceId,
      incarnation: scope.incarnation,
      proposal,
    });
    return true;
  }
  await replaceSpare(conn, scope, device, scope.incarnation, proposal, true);
  return true;
}

/** A stale observed base is valid only in the current uninterrupted edge
 * lineage. Apply already serializes the selected, authenticated v4 stream;
 * a home publication or a different exact device/algorithm starts a new line. */
export function replacementBase(
  observed: number,
  current: number,
  edgeBase: number | null,
  observedEdgeBase: number | null,
) {
  if (observed === current) {
    return { expected: current, root: edgeBase ?? observed };
  }
  if (
    observed < current && edgeBase !== null &&
    (edgeBase === observed || edgeBase === observedEdgeBase)
  ) {
    return { expected: current, root: edgeBase };
  }
  return null;
}

async function proposalBase(
  conn: Conn,
  scope: KeyScope,
  d: DeviceIdentity,
  ref: ReturnType<typeof spareRef>,
  proposal: FallbackProposal,
  local: boolean,
) {
  const current = (await heldFallback(conn, d.localpart, ref))?.revision ?? 0;
  if (local) return replacementBase(proposal.revision, current, null, null);
  const args = [scope.localpart, ref.deviceIncarnation, fallbackAlgorithm(ref)];
  const rows = await conn.query(
    'SELECT revision,edge_base FROM roaming_spare_history WHERE localpart=? AND incarnation=? AND algorithm=? AND revision IN (?,?)',
    [...args, current, proposal.revision],
  );
  return replacementBase(
    proposal.revision,
    current,
    (rows.find((row) => row.revision === current)?.edge_base as
      | number
      | null) ?? null,
    (rows.find((row) => row.revision === proposal.revision)?.edge_base as
      | number
      | null) ?? null,
  );
}

async function replaceSpare(
  conn: Conn,
  scope: KeyScope,
  d: DeviceIdentity,
  incarnation: string,
  proposal: FallbackProposal,
  local = false,
) {
  const algorithm = fallbackAlgorithm(proposal);
  const ref = spareRef({ ...scope, incarnation }, d, algorithm);
  const json = canonicalJson(proposal.key);
  const [old] = await conn.query(
    'SELECT hash FROM roaming_spare_history WHERE localpart=? AND incarnation=? AND algorithm=? AND key_id=?',
    [scope.localpart, incarnation, algorithm, proposal.id],
  );
  if (old) {
    if (old.hash !== keyMaterialHash(json) && local) conflict();
    return;
  }
  const base = await proposalBase(conn, scope, d, ref, proposal, local);
  if (!base) {
    if (local) unavailable();
    return;
  }
  const result = await commitFallbackProposal(
    conn,
    d,
    ref,
    proposal,
    base.expected,
  );
  if (typeof result === 'string') {
    if (result === 'conflict' && local) conflict();
    if (result === 'declined' && local) unavailable();
    return;
  }
  const { publication, replaced } = result;
  if (replaced) {
    await rememberSpare(
      conn,
      scope,
      incarnation,
      algorithm,
      replaced.id,
      replaced.json,
    );
  }
  await rememberSpare(
    conn,
    scope,
    incarnation,
    algorithm,
    proposal.id,
    json,
    publication.revision,
    local ? null : base.root,
  );
  await enqueue(conn, scope, { kind: 'fallback', fact: publication });
}

export async function retainSpareUse(
  conn: Conn,
  scope: KeyScope,
  fact: FallbackFact,
) {
  await enqueue(conn, scope, { kind: 'fallback', fact });
}

/** Publish the first-use bit for the exact current home-owned spare. During
 * bootstrap the same operation exports uses predating the roaming journal. */
export async function publishHomeSpareUse(
  conn: Conn,
  scope: KeyScope & { incarnation: string },
  device: DeviceIdentity,
  algorithm: FallbackAlgorithm,
) {
  const publication = await heldFallback(
    conn,
    device.localpart,
    spareRef(scope, device, algorithm),
  );
  const use = publication && fallbackUse(publication);
  if (!use) return;
  const [used] = await conn.query(
    `SELECT 1 FROM fallback_keys WHERE ${atDevice} AND algorithm=? AND key_id=? AND used=1`,
    [...deviceArgs(device), algorithm, use.id],
  );
  if (used) await retainSpareUse(conn, scope, use);
}

async function seedSpares(conn: Conn, scope: KeyScope) {
  for (
    const row of await conn.query(
      'SELECT device_id,generation FROM devices WHERE localpart=?',
      [scope.localpart],
    )
  ) {
    const d = {
      localpart: scope.localpart,
      deviceId: String(row.device_id),
      generation: Number(row.generation),
    };
    const state = await keyPoolScope(conn, d);
    if (!state?.isHome) continue;
    for (const algorithm of ['signed_curve25519', 'curve25519'] as const) {
      const publication = await refreshFallbackPublication(conn, d, {
        incarnation: state.incarnation,
        ensure: true,
        algorithm,
      });
      if (!publication) continue;
      if (publication.spare) {
        await rememberSpare(
          conn,
          scope,
          state.incarnation,
          algorithm,
          publication.spare.id,
          canonicalJson(publication.spare.key),
          publication.revision,
        );
      }
      await enqueue(conn, scope, { kind: 'fallback', fact: publication });
      await publishHomeSpareUse(conn, state, d, algorithm);
    }
  }
}

async function remember(
  conn: Conn,
  scope: KeyScope,
  ref: KeyRef,
  owner: string,
  state: string,
  allocation?: number,
) {
  return await conn.execute(
    'INSERT INTO roaming_key_ids VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING',
    [
      scope.localpart,
      ref.deviceId,
      ref.incarnation,
      ref.algorithm,
      ref.id,
      ref.hash,
      owner,
      state,
      allocation ?? null,
    ],
  );
}

// Seal the legacy owner's IDs before any peer upload can become claimable.
// No legacy material crosses the link; only the old facade owner's IDs do.
async function seedLegacy(conn: Conn, scope: KeyScope, isHome: boolean) {
  const rows = await conn.query(
    `SELECT device_id,generation,algorithm,key_id,key_json,NULL AS material_hash FROM one_time_keys WHERE localpart=?
    UNION ALL SELECT device_id,generation,algorithm,key_id,NULL,material_hash FROM key_consumptions WHERE localpart=?`,
    [scope.localpart, scope.localpart],
  );
  for (const row of rows) {
    if (
      !await ownsDeviceRow(
        conn,
        scope.localpart,
        String(row.device_id),
        Number(row.generation),
      )
    ) continue;
    const [mapping] = await conn.query(
      `SELECT incarnation FROM authority_devices WHERE ${atDevice}`,
      [scope.localpart, row.device_id, row.generation],
    );
    if (!mapping) continue;
    const ref = {
      deviceId: String(row.device_id),
      incarnation: String(mapping.incarnation),
      algorithm: String(row.algorithm),
      id: String(row.key_id),
      hash: row.material_hash === null
        ? keyMaterialHash(String(row.key_json))
        : String(row.material_hash),
    };
    if (
      await remember(
        conn,
        scope,
        ref,
        isHome ? 'home' : 'edge',
        row.key_json === null ? 'spent' : 'live',
      ) && !isHome
    ) {
      await enqueue(conn, scope, { ...ref, kind: 'legacy' });
    }
  }
}

export async function beginKeyScope(conn: Conn, scope: KeyScope) {
  const owner = await tenantAuthority(conn);
  if (
    owner?.homeIncarnation !== scope.home ||
    owner.edgeIncarnation !== scope.edge
  ) return false;
  const [existing] = await conn.query(
    'SELECT 1 FROM roaming_key_scopes WHERE localpart=?',
    [scope.localpart],
  );
  if (existing) return false;
  if (
    await conn.execute(
      'INSERT INTO roaming_key_scopes(localpart,pairing,revision,home,edge) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING',
      [
        scope.localpart,
        scope.pairing,
        scope.revision,
        scope.home,
        scope.edge,
      ],
    )
  ) {
    await registerPeerKeyScope(conn, {
      localpart: scope.localpart,
      pairing: scope.pairing,
      revision: scope.revision,
      home: scope.home,
      edgeNode: owner.edgeNode,
      edgeIncarnation: scope.edge,
      ready: false,
    });
    await seedLegacy(conn, scope, owner.node === 'home');
    if (owner.node !== 'home') {
      await enqueue(conn, scope, { kind: 'bootstrap' });
    }
    return true;
  }
  return false;
}

export async function keyScopeMatches(conn: Conn, scope: KeyScope) {
  const current = await readScope(conn, scope.localpart);
  return current && !current.burned && current.pairing === scope.pairing &&
    current.revision === scope.revision && current.home === scope.home &&
    current.edge === scope.edge;
}

// Undefined means use the unchanged owner-pinned path. Once staged, all
// uploads through either ingress must pass this identity owner.
export async function uploadSharedKeys(
  conn: Conn,
  device: DeviceIdentity,
  keys: readonly { algorithm: string; id: string; json: string }[],
  limit: number,
): Promise<boolean | undefined> {
  const scope = await keyPoolScope(conn, device);
  if (!scope) return;
  if (scope.burned) unavailable();
  if (
    scope.isHome && !scope.ready &&
    !await ownsDeviceRow(
      conn,
      device.localpart,
      device.deviceId,
      device.generation,
    )
  ) unavailable();
  let changed = false, cohort: number | undefined;
  for (const key of keys) {
    const ref = {
      deviceId: device.deviceId,
      incarnation: scope.incarnation,
      algorithm: key.algorithm,
      id: key.id,
      hash: keyMaterialHash(key.json),
    };
    const args = rowArgs(scope, ref);
    const [known] = await conn.query(
      `SELECT hash FROM roaming_key_ids WHERE ${where}`,
      args,
    );
    if (known) {
      if (known.hash !== ref.hash) conflict();
      continue;
    }
    if (!scope.isHome) {
      const [pending] = await conn.query(
        `SELECT json FROM roaming_key_pending WHERE ${where}`,
        args,
      );
      if (pending) {
        if (keyMaterialHash(String(pending.json)) !== ref.hash) conflict();
        continue;
      }
      cohort ??= await nextCounter(conn, 'key_upload');
      await conn.execute(
        'INSERT INTO roaming_key_pending VALUES(?,?,?,?,?,?)',
        [...args, cohort, key.json],
      );
      await enqueue(conn, scope, { ...ref, kind: 'upload' });
      continue;
    }
    cohort ??= await nextCounter(conn, 'key_upload');
    await remember(conn, scope, ref, 'home', 'live');
    await install(conn, device, ref, cohort, key.json);
    changed = true;
  }
  if (await occupiedKeySlots(conn, scope, device, scope.incarnation) > limit) {
    throw new MatrixError(413, 'M_TOO_LARGE', 'too many E2EE entries');
  }
  if (changed) recordKeyWork(conn, scope);
  return changed;
}

function starterArgs(scope: KeyScope, incarnation: string) {
  return [scope.localpart, scope.pairing, scope.revision, incarnation];
}

async function occupiedKeySlots(
  conn: Conn,
  scope: KeyScope,
  device: DeviceIdentity,
  incarnation: string,
) {
  const [count] = await conn.query(
    `SELECT
      (SELECT COUNT(*) FROM roaming_key_pending WHERE localpart=? AND incarnation=?) +
      (SELECT COUNT(*) FROM one_time_keys WHERE ${atDevice}) +
      (SELECT COUNT(*) FROM roaming_key_ids k
       WHERE k.localpart=? AND k.incarnation=? AND k.state='live'
         AND k.owner NOT IN ('home','edge')
         AND EXISTS(
           SELECT 1 FROM roaming_key_peer_scopes s
           WHERE s.localpart=k.localpart AND s.edge_node=k.owner
             AND s.ready=1 AND s.burned=0
             AND (
               NOT EXISTS(SELECT 1 FROM tenant_authority_peers)
               OR EXISTS(
                 SELECT 1 FROM tenant_authority_peers p
                 WHERE p.node=s.edge_node AND p.incarnation=s.edge_incarnation
               )
             )
         )) +
      COALESCE((SELECT slots FROM roaming_key_starters WHERE ${atStarter} AND reported=1),0) AS n`,
    [
      scope.localpart,
      incarnation,
      ...deviceArgs(device),
      scope.localpart,
      incarnation,
      ...starterArgs(scope, incarnation),
    ],
  );
  return Number(count.n);
}

async function install(
  conn: Conn,
  device: DeviceIdentity,
  ref: KeyRef,
  cohort: number,
  json: string,
) {
  await conn.execute('INSERT INTO one_time_keys VALUES(?,?,?,?,?,?,?)', [
    ...deviceArgs(device),
    ref.algorithm,
    ref.id,
    cohort,
    json,
  ]);
}

export async function spendSharedKey(
  conn: Conn,
  d: DeviceIdentity,
  key: { algorithm: string; id: string; hash: string },
) {
  const scope = await keyPoolScope(conn, d);
  if (!scope) return;
  const ref = { ...key, deviceId: d.deviceId, incarnation: scope.incarnation };
  if (
    !await conn.execute(
      `UPDATE roaming_key_ids SET state='spent' WHERE ${where} AND hash=? AND owner=? AND state='live'`,
      [
        ...rowArgs(scope, ref),
        ref.hash,
        scope.isHome ? 'home' : 'edge',
      ],
    )
  ) unavailable();
  if (!scope.isHome) await enqueue(conn, scope, { ...ref, kind: 'used' });
}

async function candidates(conn: Conn, localpart: string, deviceId?: string) {
  // Transfer the oldest eligible home cohort for each algorithm, leaving a
  // local key where possible. Keep at most one starter in flight or live.
  return await conn.query(
    `SELECT p.device_id,p.generation,p.algorithm,p.key_id,p.upload_pos,p.key_json,k.incarnation,k.hash
    FROM one_time_keys p JOIN authority_devices a USING(localpart,device_id,generation)
    JOIN roaming_key_ids k ON k.localpart=p.localpart AND k.incarnation=a.incarnation AND k.algorithm=p.algorithm AND k.key_id=p.key_id
    WHERE p.localpart=? AND p.device_id=COALESCE(?,p.device_id) AND k.owner='home' AND k.state='live'
    AND NOT EXISTS (SELECT 1 FROM roaming_key_ids e WHERE e.localpart=k.localpart AND e.incarnation=k.incarnation AND e.algorithm=k.algorithm AND e.owner='edge' AND e.state='live')
    AND (SELECT COUNT(*) FROM one_time_keys q WHERE q.localpart=p.localpart AND q.device_id=p.device_id AND q.generation=p.generation AND q.algorithm=p.algorithm)>1
    ORDER BY p.device_id,p.algorithm,p.upload_pos,p.key_id`,
    [localpart, deviceId ?? null],
  );
}

export async function prepareRebalance(conn: Conn, scope: KeyScope) {
  const state = await readScope(conn, scope.localpart);
  if (!state?.ready || state.burned) return;
  if (!state.isHome) {
    await reportStarters(conn, scope);
    return;
  }
  const pending = await conn.query(
    'SELECT incarnation FROM roaming_key_starters WHERE localpart=? AND pairing=? AND revision=?',
    [scope.localpart, scope.pairing, scope.revision],
  );
  const active = new Set(pending.map((row) => String(row.incarnation)));
  const requests = new Map<string, Ref & { algorithms: Set<string> }>();
  for (const row of await candidates(conn, scope.localpart)) {
    const incarnation = String(row.incarnation);
    // An outstanding request on one device does not hold the others.
    if (active.has(incarnation)) continue;
    let request = requests.get(incarnation);
    if (!request) {
      request = {
        deviceId: String(row.device_id),
        incarnation,
        algorithms: new Set(),
      };
      requests.set(incarnation, request);
    }
    request.algorithms.add(String(row.algorithm));
  }
  for (const { deviceId, incarnation, algorithms } of requests.values()) {
    const request = {
      deviceId,
      incarnation,
      probe: await nextCounter(conn, 'roaming_key_probe'),
      slots: algorithms.size,
    };
    await saveStarterProbe(conn, scope, request);
    await enqueue(conn, scope, { ...request, kind: 'probe' });
  }
}

async function saveStarterProbe(
  conn: Conn,
  scope: KeyScope,
  request: Ref & { probe: number; slots: number },
) {
  await conn.execute(
    'INSERT INTO roaming_key_starters(localpart,pairing,revision,incarnation,device_id,probe,slots) VALUES(?,?,?,?,?,?,?)',
    [
      ...starterArgs(scope, request.incarnation),
      request.deviceId,
      request.probe,
      request.slots,
    ],
  );
}

async function reportStarters(conn: Conn, scope: KeyScope) {
  const waiting = await conn.query(
    'SELECT incarnation,device_id,probe,slots FROM roaming_key_starters WHERE localpart=? AND pairing=? AND revision=? AND reported=0 ORDER BY probe',
    [scope.localpart, scope.pairing, scope.revision],
  );
  for (const row of waiting) {
    const ref = {
      deviceId: String(row.device_id),
      incarnation: String(row.incarnation),
    };
    const d = await exactDevice(conn, scope, ref);
    if (!d) continue;
    const remaining = config().e2ee.maxonetimekeys -
      await occupiedKeySlots(conn, scope, d, ref.incarnation);
    const slots = Math.min(Number(row.slots), remaining);
    if (slots <= 0) continue;
    const probe = Number(row.probe);
    // A full device leaves its request pending, without emitting new probe
    // traffic. Reserve across all algorithms before reporting any space.
    await conn.execute(
      `UPDATE roaming_key_starters SET slots=?,reported=1 WHERE ${atStarter} AND probe=?`,
      [slots, ...starterArgs(scope, ref.incarnation), probe],
    );
    await enqueue(conn, scope, { ...ref, kind: 'report', probe, slots });
  }
}

async function settleStarter(
  conn: Conn,
  scope: KeyScope,
  ref: Ref & { probe: number },
) {
  await conn.execute(
    `DELETE FROM roaming_key_starters WHERE ${atStarter} AND device_id=? AND probe=?`,
    [...starterArgs(scope, ref.incarnation), ref.deviceId, ref.probe],
  );
}

async function rebalance(
  conn: Conn,
  scope: KeyScope,
  report: Ref & { probe: number; slots: number },
) {
  const [request] = await conn.query(
    `SELECT slots FROM roaming_key_starters WHERE ${atStarter} AND device_id=? AND probe=? AND reported=0`,
    [...starterArgs(scope, report.incarnation), report.deviceId, report.probe],
  );
  if (!request) return;
  if (report.slots > Number(request.slots)) unavailable();
  await settleStarter(conn, scope, report);
  const allocated = new Set<string>();
  for (const row of await candidates(conn, scope.localpart, report.deviceId)) {
    if (allocated.size === report.slots) break;
    const ref = {
      deviceId: String(row.device_id),
      incarnation: String(row.incarnation),
      algorithm: String(row.algorithm),
      id: String(row.key_id),
      hash: String(row.hash),
    };
    if (
      ref.incarnation !== report.incarnation || allocated.has(ref.algorithm)
    ) continue;
    const d = await exactDevice(conn, scope, ref);
    if (!d) continue;
    allocated.add(ref.algorithm);
    await grantStarter(conn, scope, d, ref, report.probe, {
      cohort: Number(row.upload_pos),
      json: String(row.key_json),
    });
  }
  // Release any unused slots after all grants for this probe, in stream order.
  await enqueue(conn, scope, {
    kind: 'settle',
    deviceId: report.deviceId,
    incarnation: report.incarnation,
    probe: report.probe,
  });
}

async function grantStarter(
  conn: Conn,
  scope: KeyScope,
  d: DeviceIdentity,
  ref: KeyRef,
  probe: number,
  material: { cohort: number; json: string },
) {
  if ((await tenantAuthorityPeers(conn)).length >= 2) {
    const owner = await tenantAuthority(conn);
    if (!owner) unavailable();
    const grant = await allocatePeerOneTimeKey(
      conn,
      d,
      owner.edgeNode,
      ref.algorithm,
      scope.edge,
      ref.id,
    );
    if (!grant) unavailable();
    const { owner: _owner, ...grantFact } = grant;
    await enqueue(conn, scope, { ...grantFact, kind: 'grant', probe });
    return;
  }
  const allocation = await nextCounter(conn, 'roaming_key_allocation');
  // Source availability is fenced before this immutable intent can leave
  // the transaction. No ACK or timeout can return this ID to the source.
  await conn.execute(
    `DELETE FROM one_time_keys WHERE ${atDevice} AND algorithm=? AND key_id=?`,
    [...deviceArgs(d), ref.algorithm, ref.id],
  );
  // Fence reuploads in the legacy owner-pinned path as well.
  await conn.execute(
    'INSERT INTO key_consumptions VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING',
    [...deviceArgs(d), ref.algorithm, ref.id, ref.hash],
  );
  await conn.execute(
    `UPDATE roaming_key_ids SET owner='edge',allocation=? WHERE ${where}`,
    [allocation, ...rowArgs(scope, ref)],
  );
  await enqueue(conn, scope, {
    ...ref,
    ...material,
    kind: 'grant',
    allocation,
    probe,
  });
  await poolChanged(conn, d);
}

async function consumeStarter(
  conn: Conn,
  scope: KeyScope,
  fact: KeyRef & { probe?: number },
) {
  if (
    fact.probe !== undefined &&
    !await conn.execute(
      `UPDATE roaming_key_starters SET slots=slots-1 WHERE ${atStarter} AND device_id=? AND probe=? AND reported=1 AND slots>0`,
      [...starterArgs(scope, fact.incarnation), fact.deviceId, fact.probe],
    )
  ) unavailable();
}

async function exactDevice(conn: Conn, scope: KeyScope, ref: Ref) {
  const row = await deviceById(conn, ref.deviceId, scope.localpart);
  if (!row) return null;
  const device = {
    localpart: scope.localpart,
    deviceId: ref.deviceId,
    generation: row.generation,
  };
  const state = await keyPoolScope(conn, device);
  return state?.incarnation === ref.incarnation ? device : null;
}

/** Only the signed link owner calls this, in the tenant apply/receipt tx. */
export async function applyKeyFact(
  conn: Conn,
  scope: KeyScope,
  fromHome: boolean,
  fact: KeyFact,
) {
  const state = await readScope(conn, scope.localpart);
  if (!state || state.burned) return;
  if (fact.kind === 'bootstrap') {
    if (!state.ready) {
      await conn.execute(
        'UPDATE roaming_key_scopes SET ready=1 WHERE localpart=?',
        [scope.localpart],
      );
      const owner = await tenantAuthority(conn);
      if (owner) {
        await registerPeerKeyScope(conn, {
          localpart: scope.localpart,
          pairing: scope.pairing,
          revision: scope.revision,
          home: scope.home,
          edgeNode: owner.edgeNode,
          edgeIncarnation: scope.edge,
          ready: true,
        });
      }
      if (!fromHome) {
        await seedSpares(conn, scope);
        await enqueue(conn, scope, fact);
      }
      return true;
    }
    return;
  }
  if (fact.kind === 'probe') {
    // The report's journal position is after all locally committed upload
    // metadata and consumptions through this exact tenant transaction.
    if ('deviceId' in fact) {
      await saveStarterProbe(conn, scope, fact);
      await reportStarters(conn, scope);
    } else {
      await enqueue(conn, scope, { ...fact, kind: 'report' });
    }
    return;
  }
  if (fact.kind === 'report') {
    if ('deviceId' in fact) {
      await rebalance(conn, scope, fact);
    } else {
      // A retained legacy report establishes ordering but reserves no slots.
      await conn.execute(
        'UPDATE roaming_key_scopes SET probe=NULL WHERE localpart=? AND probe=?',
        [scope.localpart, fact.probe],
      );
    }
    return;
  }
  if (fact.kind === 'settle') {
    await settleStarter(conn, scope, fact);
    return;
  }
  if (fact.kind === 'fallback') {
    const d = await exactDevice(conn, scope, {
      deviceId: fact.fact.deviceId,
      incarnation: fact.fact.deviceIncarnation,
    });
    if (
      d &&
      await importFallbackFact(
        conn,
        scope.localpart,
        fromHome ? 'home' : (await tenantAuthority(conn))!.edgeNode,
        fact.fact,
        true,
        true,
      ) && fromHome
    ) await poolChanged(conn, d);
    return;
  }
  if (!('deviceId' in fact)) return;
  const d = await exactDevice(conn, scope, fact);
  if (fact.kind === 'replacement') {
    if (d) await replaceSpare(conn, scope, d, fact.incarnation, fact.proposal);
    return;
  }
  const args = rowArgs(scope, fact);
  if (fact.kind === 'used') {
    await conn.execute(
      `UPDATE roaming_key_ids SET state='spent' WHERE ${where} AND hash=? AND owner='edge'`,
      [...args, fact.hash],
    );
    return;
  }
  if (fact.kind === 'legacy') {
    const creation = await registryDevice(conn, scope.localpart, fact.deviceId);
    if (creation?.id === fact.incarnation && creation.node !== 'home') {
      await remember(conn, scope, fact, 'edge', 'legacy');
    }
    return;
  }
  if (fact.kind === 'upload') {
    const authorized = !!d &&
      !!await remember(conn, scope, fact, 'edge', 'live');
    if (authorized) {
      await conn.execute(
        'INSERT INTO key_consumptions VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING',
        [...deviceArgs(d), fact.algorithm, fact.id, fact.hash],
      );
    }
    const { deviceId, incarnation, algorithm, id, hash } = fact;
    await enqueue(conn, scope, {
      deviceId,
      incarnation,
      algorithm,
      id,
      hash,
      kind: authorized ? 'allow' : 'deny',
    });
    return;
  }
  if (fact.kind === 'grant') {
    if (
      d && await remember(conn, scope, fact, 'edge', 'live', fact.allocation)
    ) {
      // The home granted a key whose pending facade retry may exist. It is
      // the home version that won, and the pending copy never becomes live.
      await conn.execute(
        `DELETE FROM roaming_key_pending WHERE ${where}`,
        args,
      );
      await consumeStarter(conn, scope, fact);
      if (
        await occupiedKeySlots(conn, scope, d, fact.incarnation) >=
          config().e2ee.maxonetimekeys
      ) unavailable();
      const cohort = await nextCounter(conn, 'key_upload');
      await install(conn, d, fact, cohort, fact.json);
      await poolChanged(conn, d);
    }
    return;
  }
  if (fact.kind === 'allow' || fact.kind === 'deny') {
    const [pending] = await conn.query(
      `SELECT cohort,json FROM roaming_key_pending WHERE ${where}`,
      args,
    );
    if (!pending || keyMaterialHash(String(pending.json)) !== fact.hash) return;
    if (
      fact.kind === 'allow' && d &&
      await remember(conn, scope, fact, 'edge', 'live')
    ) {
      await install(
        conn,
        d,
        fact,
        Number(pending.cohort),
        String(pending.json),
      );
      await poolChanged(conn, d);
    }
    await conn.execute(`DELETE FROM roaming_key_pending WHERE ${where}`, args);
    if (fact.kind === 'deny') await reportStarters(conn, scope);
  }
}

/** Register one independent Home-to-facade key share without unburning or
 * changing the identity of an existing pairing. Replacing an edge incarnation
 * burns any earlier unburned scopes and live keys held by that node. */
export async function registerPeerKeyScope(
  conn: Conn,
  scope: PeerKeyScope,
): Promise<boolean> {
  const superseded = await conn.execute(
    `UPDATE roaming_key_peer_scopes SET burned=1
     WHERE localpart=? AND edge_node=? AND edge_incarnation<>? AND burned=0`,
    [scope.localpart, scope.edgeNode, scope.edgeIncarnation],
  );
  if (superseded > 0) {
    await conn.execute(
      `UPDATE roaming_key_ids SET state='burned'
       WHERE localpart=? AND owner=? AND state='live'`,
      [scope.localpart, scope.edgeNode],
    );
  }
  return await conn.execute(
    `INSERT INTO roaming_key_peer_scopes(
      localpart,pairing,revision,home,edge_node,edge_incarnation,ready,burned,probe
    ) VALUES(?,?,?,?,?,?,?,0,?)
    ON CONFLICT(localpart,pairing) DO UPDATE SET
      ready=max(roaming_key_peer_scopes.ready,excluded.ready),
      probe=coalesce(excluded.probe,roaming_key_peer_scopes.probe)
    WHERE roaming_key_peer_scopes.revision=excluded.revision
      AND roaming_key_peer_scopes.home=excluded.home
      AND roaming_key_peer_scopes.edge_node=excluded.edge_node
      AND roaming_key_peer_scopes.edge_incarnation=excluded.edge_incarnation
      AND roaming_key_peer_scopes.burned=0`,
    [
      scope.localpart,
      scope.pairing,
      scope.revision,
      scope.home,
      scope.edgeNode,
      scope.edgeIncarnation,
      Number(scope.ready ?? false),
      scope.probe ?? null,
    ],
  ) > 0;
}

export async function listPeerKeyScopes(
  conn: Conn,
  localpart: string,
): Promise<PeerKeyScopeState[]> {
  return (await conn.query(
    'SELECT * FROM roaming_key_peer_scopes WHERE localpart=? ORDER BY pairing',
    [localpart],
  )).map((row) => ({
    localpart: String(row.localpart),
    pairing: String(row.pairing),
    revision: Number(row.revision),
    home: String(row.home),
    edgeNode: String(row.edge_node),
    edgeIncarnation: String(row.edge_incarnation),
    ready: row.ready === 1,
    burned: row.burned === 1,
    probe: row.probe === null ? null : Number(row.probe),
  }));
}

export type PeerOneTimeKeyGrant = KeyRef & {
  owner: string;
  allocation: number;
  cohort: number;
  json: string;
};

const activePeerScopePredicate = `EXISTS(
  SELECT 1 FROM roaming_key_peer_scopes s
  WHERE s.localpart=k.localpart AND s.edge_node=k.owner
    AND s.ready=1 AND s.burned=0
    AND (
      NOT EXISTS(SELECT 1 FROM tenant_authority_peers)
      OR EXISTS(
        SELECT 1 FROM tenant_authority_peers p
        WHERE p.node=s.edge_node AND p.incarnation=s.edge_incarnation
      )
    )
)`;

/** Move one Home-owned key to exactly one ready, incarnation-current peer. The
 * conditional owner update is the exclusive grant fence; material leaves Home
 * in the same tx. */
export async function allocatePeerOneTimeKey(
  conn: Conn,
  device: DeviceIdentity,
  targetNode: string,
  algorithm: string,
  edgeIncarnation?: string,
  preferredKeyId?: string,
): Promise<PeerOneTimeKeyGrant | null> {
  const [scope] = await conn.query(
    `SELECT 1 FROM roaming_key_peer_scopes s
     WHERE s.localpart=? AND s.edge_node=? AND s.ready=1 AND s.burned=0
       ${edgeIncarnation === undefined ? '' : 'AND s.edge_incarnation=?'}
       AND (
         NOT EXISTS(SELECT 1 FROM tenant_authority_peers)
         OR EXISTS(
           SELECT 1 FROM tenant_authority_peers p
           WHERE p.node=s.edge_node AND p.incarnation=s.edge_incarnation
         )
       )
     LIMIT 1`,
    edgeIncarnation === undefined
      ? [device.localpart, targetNode]
      : [device.localpart, targetNode, edgeIncarnation],
  );
  if (!scope) unavailable();
  const [mapping] = await conn.query(
    `SELECT incarnation FROM authority_devices WHERE ${atDevice}`,
    deviceArgs(device),
  );
  if (!mapping) return null;
  const incarnation = String(mapping.incarnation);
  const [candidate] = await conn.query(
    `SELECT p.key_id,p.upload_pos,p.key_json,k.hash
     FROM one_time_keys p
     JOIN authority_devices a USING(localpart,device_id,generation)
     JOIN roaming_key_ids k ON k.localpart=p.localpart
       AND k.incarnation=a.incarnation AND k.algorithm=p.algorithm
       AND k.key_id=p.key_id
     WHERE p.localpart=? AND p.device_id=? AND p.generation=? AND p.algorithm=?
        AND a.incarnation=? AND k.owner='home' AND k.state='live'
        ${preferredKeyId === undefined ? '' : 'AND p.key_id=?'}
     ORDER BY p.upload_pos,p.key_id LIMIT 1`,
    [
      device.localpart,
      device.deviceId,
      device.generation,
      algorithm,
      incarnation,
      ...(preferredKeyId === undefined ? [] : [preferredKeyId]),
    ],
  );
  if (!candidate) return null;
  const ref: KeyRef = {
    deviceId: device.deviceId,
    incarnation,
    algorithm,
    id: String(candidate.key_id),
    hash: String(candidate.hash),
  };
  const allocation = await nextCounter(conn, 'roaming_key_allocation');
  if (
    !await conn.execute(
      `UPDATE roaming_key_ids SET owner=?,allocation=?
       WHERE ${where} AND owner='home' AND state='live'`,
      [targetNode, allocation, ...rowArgs(device, ref)],
    )
  ) return null;
  if (
    !await conn.execute(
      `DELETE FROM one_time_keys
       WHERE localpart=? AND device_id=? AND generation=? AND algorithm=? AND key_id=?`,
      [
        device.localpart,
        device.deviceId,
        device.generation,
        algorithm,
        ref.id,
      ],
    )
  ) unavailable();
  await conn.execute(
    'INSERT INTO key_consumptions VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING',
    [...deviceArgs(device), algorithm, ref.id, ref.hash],
  );
  await poolChanged(conn, device);
  return {
    ...ref,
    owner: targetNode,
    allocation,
    cohort: Number(candidate.upload_pos),
    json: String(candidate.key_json),
  };
}

/** Count live peer-owned keys held by active, incarnation-current peer scopes. */
export async function activePeerOneTimeKeyCounts(
  conn: Conn,
  device: DeviceIdentity,
): Promise<Record<string, number>> {
  const counts: Record<string, number> = Object.create(null);
  const [mapping] = await conn.query(
    `SELECT incarnation FROM authority_devices WHERE ${atDevice}`,
    deviceArgs(device),
  );
  if (!mapping) return counts;
  for (
    const row of await conn.query(
      `SELECT k.algorithm,COUNT(*) AS n FROM roaming_key_ids k
       WHERE k.localpart=? AND k.incarnation=? AND k.state='live'
         AND k.owner NOT IN ('home','edge')
         AND ${activePeerScopePredicate}
       GROUP BY k.algorithm`,
      [device.localpart, mapping.incarnation],
    )
  ) counts[String(row.algorithm)] = Number(row.n);
  return counts;
}

/** Report the whole claimable pool across Home, ready legacy edge, and active
 * incarnation-current peer scopes -- never just one node's local slice. */
export async function globalOneTimeKeyCounts(
  conn: Conn,
  device: DeviceIdentity,
): Promise<Record<string, number>> {
  const counts: Record<string, number> = { signed_curve25519: 0 };
  const [mapping] = await conn.query(
    `SELECT incarnation FROM authority_devices WHERE ${atDevice}`,
    deviceArgs(device),
  );
  if (!mapping) return counts;
  for (
    const row of await conn.query(
      `SELECT k.algorithm,COUNT(*) AS n FROM roaming_key_ids k
       WHERE k.localpart=? AND k.incarnation=? AND k.state='live'
         AND (
           k.owner='home'
           OR (
             k.owner='edge' AND EXISTS(
               SELECT 1 FROM roaming_key_scopes ls
               WHERE ls.localpart=k.localpart AND ls.ready=1 AND ls.burned=0
             )
           )
           OR ${activePeerScopePredicate}
         )
       GROUP BY k.algorithm`,
      [device.localpart, mapping.incarnation],
    )
  ) counts[String(row.algorithm)] = Number(row.n);
  return counts;
}

/** A restored Home must never re-grant material held by any earlier peer. */
export async function burnAllPeerKeyShares(
  conn: Conn,
  localpart?: string,
): Promise<{ scopes: number; keys: number }> {
  const atLocalpart = localpart === undefined ? '' : ' AND localpart=?';
  const args = localpart === undefined ? [] : [localpart];
  const scopes = await conn.execute(
    `UPDATE roaming_key_peer_scopes SET burned=1 WHERE burned=0${atLocalpart}`,
    args,
  );
  const keys = await conn.execute(
    `UPDATE roaming_key_ids SET state='burned'
     WHERE state='live' AND owner!='home'${atLocalpart}`,
    args,
  );
  return { scopes, keys };
}

export async function burnRestoredShares(conn: Conn) {
  await conn.execute('UPDATE roaming_key_scopes SET burned=1 WHERE burned=0');
  await conn.execute(
    'UPDATE roaming_key_peer_scopes SET burned=1 WHERE burned=0',
  );
  await conn.execute(
    "UPDATE roaming_key_ids SET state='spent' WHERE state='live'",
  );
  await conn.execute('DELETE FROM roaming_key_pending');
}
