// Server-owned learned state. Network recovery never holds a storage transaction.
import type { Conn, Database } from '#engine/store/db.ts';
import type { DeviceDelta, DeviceSnapshot } from '#engine/e2ee-remote.ts';
import {
  bounded,
  type Json,
  type KeyLimits,
  limitEntries,
} from '#engine/e2ee-wire.ts';
import { UpstreamError } from '#engine/net/upstream-error.ts';
import {
  nextDeviceSeq,
  publishDeviceChange,
} from '#engine/server/device-notices.ts';
import { eventStreamTx } from '#engine/server/stream.ts';
import { keyView } from '#engine/e2ee-key-view.ts';
import { canonicalJson } from '#engine/canonical.ts';
import { changedColumns } from '#engine/store/changed.ts';
import { classifyDeviceDelta } from '#engine/server/remote-device-effect.ts';
import { domainOf } from '#engine/ids.ts';
import {
  type PublicSigning,
  signingViews,
  verifiedPublicSigning,
} from '#engine/e2ee-public-signing.ts';

async function signingState(
  tx: Conn,
  user: string,
): Promise<{ revision: number; keys: PublicSigning }> {
  const row = (await tx.query(
    'SELECT revision,payload FROM remote_signing_keys WHERE user_id=?',
    [user],
  ))[0];
  return row
    ? { revision: Number(row.revision), keys: JSON.parse(String(row.payload)) }
    : { revision: 0, keys: {} };
}
// Same above-store, non-reentrant mutex discipline as room/lock.ts. Only local
// commit/recheck work runs here, never origin discovery or network requests.
const signingLocks = new Map<string, Promise<void>>();
async function serializeSigning<T>(
  db: Database,
  user: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = JSON.stringify([db.path, user]);
  const previous = signingLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => mine);
  signingLocks.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (signingLocks.get(key) === tail) signingLocks.delete(key);
  }
}
/** Recheck a learned target revision without holding a server transaction over tenant work. */
export function withRemoteSigningState<T>(
  db: Database,
  user: string,
  fn: (state: { revision: number; keys: PublicSigning }) => Promise<T>,
): Promise<T> {
  return serializeSigning(
    db,
    user,
    async () => fn(await db.tx((tx) => signingState(tx, user))),
  );
}
/** Pin several learned signing cuts in deterministic mutex order. The callback
 * runs above storage: no server transaction is held over another file's work. */
export function withRemoteSigningStates<T>(
  db: Database,
  users: string[],
  fn: (
    states: ReadonlyMap<string, { revision: number; keys: PublicSigning }>,
  ) => Promise<T>,
): Promise<T> {
  const ordered = [...new Set(users)].sort();
  const states = new Map<string, { revision: number; keys: PublicSigning }>();
  const next = (index: number): Promise<T> =>
    index === ordered.length
      ? fn(states)
      : withRemoteSigningState(db, ordered[index], (state) => {
        states.set(ordered[index], state);
        return next(index + 1);
      });
  return next(0);
}
async function writeSigning(
  tx: Conn,
  user: string,
  keys: PublicSigning,
): Promise<boolean> {
  const prior = await signingState(tx, user);
  if (canonicalJson(prior.keys) === canonicalJson(keys)) return false;
  await tx.execute(
    'INSERT INTO remote_signing_keys VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET revision=excluded.revision,payload=excluded.payload',
    [user, prior.revision + 1, canonicalJson(keys)],
  );
  return true;
}

/** EDU and authoritative snapshot writes share this transaction-owned revision. */
export async function acceptSigningUpdate(
  db: Database,
  user: string,
  supplied: PublicSigning,
  limits: KeyLimits,
  localServer: string,
): Promise<void> {
  await serializeSigning(db, user, () =>
    eventStreamTx(db, async (tx) => {
      if (
        !(await tx.query(
          "SELECT 1 FROM device_tracking WHERE subject=? AND scope='keys' AND end_seq IS NULL AND substr(observer,instr(observer,':')+1)=? LIMIT 1",
          [user, localServer],
        )).length
      ) return;
      const prior = await signingState(tx, user);
      const keys = await verifiedPublicSigning(
        supplied,
        user,
        limits,
        prior.keys,
      );
      if (await writeSigning(tx, user, keys)) await notify(tx, user);
    }));
}

/** Invalidate learned device completeness in a private restore candidate. */
export async function invalidateRestoredDeviceCaches(
  tx: Conn,
): Promise<number> {
  const [{ count }] = await tx.query(
    'SELECT COUNT(*) AS count FROM remote_device_users',
  );
  // Learned keys remain for comparison/trust continuity but cannot answer a
  // query until a fresh authoritative snapshot establishes completeness.
  await tx.execute(
    "UPDATE remote_device_users SET anchor=NULL,stale=1,revision=revision+1,seen='[]',retry_at=0,failures=0",
  );
  await tx.execute(
    'INSERT INTO device_recovery_requests SELECT user_id FROM remote_device_users WHERE 1 ON CONFLICT DO NOTHING',
  );
  return Number(count);
}

type State = {
  anchor: string | null;
  stale: boolean;
  revision: number;
  seen: string[];
};
/** A relationship boundary also invalidates any in-flight snapshot generation. */
export async function invalidateDeviceCache(
  tx: Conn,
  user: string,
): Promise<void> {
  await tx.execute('DELETE FROM device_recovery_requests WHERE user_id=?', [
    user,
  ]);
  await tx.execute(
    'UPDATE remote_device_users SET stale=1,revision=revision+1,retry_at=0 WHERE user_id=?',
    [user],
  );
}
async function state(tx: Conn, user: string): Promise<State | null> {
  const r =
    (await tx.query('SELECT * FROM remote_device_users WHERE user_id=?', [
      user,
    ]))[0];
  if (!r) return null;
  return {
    anchor: r.anchor === null ? null : String(r.anchor),
    stale: Number(r.stale) === 1,
    revision: Number(r.revision),
    seen: JSON.parse(String(r.seen)),
  };
}
async function writeState(tx: Conn, user: string, s: State): Promise<void> {
  await tx.execute(
    'UPDATE remote_device_users SET anchor=?,stale=?,revision=?,seen=? WHERE user_id=?',
    [
      s.anchor,
      s.stale ? 1 : 0,
      s.revision,
      JSON.stringify(s.seen),
      user,
    ],
  );
}
async function notify(tx: Conn, user: string): Promise<void> {
  await publishDeviceChange(tx, await nextDeviceSeq(tx), user);
}

// Delta and authoritative-list publication share semantic key comparison. Old
// JSON may use another property order; completeness/causal progress is separate.
async function writeDeviceKey(
  tx: Conn,
  user: string,
  id: string,
  key: Json,
  previous: Json | undefined,
): Promise<void> {
  const encoded = canonicalJson(key);
  if (previous !== undefined && canonicalJson(previous) === encoded) return;
  await tx.execute(
    `INSERT INTO remote_device_keys VALUES(?,?,?)
     ON CONFLICT(user_id,device_id) DO UPDATE SET key_json=excluded.key_json
     WHERE ${changedColumns('remote_device_keys', 'key_json')}`,
    [user, id, encoded],
  );
}

async function applyDeviceDelta(
  tx: Conn,
  d: DeviceDelta,
  limits: KeyLimits,
): Promise<void> {
  const keys = new Map<string, Json>((await tx.query(
    'SELECT device_id,key_json FROM remote_device_keys WHERE user_id=?',
    [d.user],
  )).map((r) => [String(r.device_id), JSON.parse(String(r.key_json))]));
  const previous = keys.get(d.id);
  const effect = applyDeviceEffect(keys, d);
  const signing = (await signingState(tx, d.user)).keys;
  limitEntries(keys.size + Object.keys(signing).length, limits.maxkeys);
  bounded({ devices: [...keys.values()], signing }, limits.maxrequestbytes);

  // Persist only a publishable view. On overflow, recovery still compares
  // against the material clients could query before the cache became stale.
  if (effect.removedDevice !== null) {
    await tx.execute(
      'DELETE FROM remote_device_keys WHERE user_id=? AND device_id=?',
      [d.user, effect.removedDevice],
    );
  } else if ('key' in effect) {
    await writeDeviceKey(tx, d.user, d.id, effect.key, previous);
  }
}
/** Only predecessors applied to this complete view establish continuity. */
export function isProvablyNextDeviceUpdate(
  s: Pick<State, 'stale' | 'seen'>,
  d: Pick<DeviceDelta, 'prev' | 'stream'>,
  superseded: boolean,
): boolean {
  return !s.stale && !superseded && d.prev.length > 0 &&
    d.prev.every((p) => p !== d.stream && s.seen.includes(p));
}

function applyDeviceEffect(keys: Map<string, Json>, d: DeviceDelta) {
  const effect = classifyDeviceDelta(d, keys.get(d.id));
  if (effect.removedDevice !== null) keys.delete(effect.removedDevice);
  else if ('key' in effect) keys.set(d.id, effect.key);
  return effect;
}

/** Store exact identities, not replayable EDUs. A predecessor is evidence
 * against a snapshot at that ID, never evidence for applying a delta. */
async function observeDeviceStream(
  tx: Conn,
  user: string,
  stream: string,
  superseded: boolean,
): Promise<void> {
  await tx.execute(
    `INSERT INTO remote_device_stream_history VALUES(?,?,?,?)
     ON CONFLICT(user_id,stream) DO UPDATE SET
       observed=max(observed,excluded.observed), superseded=max(superseded,excluded.superseded)
     WHERE observed<excluded.observed OR superseded<excluded.superseded`,
    [user, stream, superseded ? 0 : 1, superseded ? 1 : 0],
  );
}

async function deviceStreamHistory(tx: Conn, user: string, stream: string) {
  return (await tx.query(
    'SELECT observed,superseded FROM remote_device_stream_history WHERE user_id=? AND stream=?',
    [user, stream],
  ))[0];
}

/** The caller has already checked origin and the current all-room subscription. */
export async function acceptDeviceDelta(
  db: Database,
  d: DeviceDelta,
  limits: KeyLimits,
  localServer?: string,
): Promise<void> {
  await eventStreamTx(db, async (tx) => {
    if (
      localServer !== undefined && !(await tx.query(
        "SELECT 1 FROM device_tracking WHERE subject=? AND scope='keys' AND end_seq IS NULL AND substr(observer,instr(observer,':')+1)=? LIMIT 1",
        [d.user, localServer],
      )).length
    ) return;
    await tx.execute(
      "INSERT INTO remote_device_users VALUES(?,NULL,1,0,0,0,'[]') ON CONFLICT DO NOTHING",
      [d.user],
    );
    const s = (await state(tx, d.user))!;
    const history = d.prev.length
      ? await deviceStreamHistory(tx, d.user, d.stream)
      : undefined;
    // Empty predecessors always invalidate, even when they reuse an ID. A
    // redelivery while stale also fences an overlapping fetch.
    if (
      !s.stale && d.prev.length &&
      (history?.observed || s.seen.includes(d.stream))
    ) return;
    if (d.prev.length) {
      await observeDeviceStream(tx, d.user, d.stream, false);
      for (const prev of d.prev) {
        if (prev !== d.stream) {
          await observeDeviceStream(tx, d.user, prev, true);
        }
      }
    }
    s.revision++;
    if (isProvablyNextDeviceUpdate(s, d, Boolean(history?.superseded))) {
      // Cache overflow is invalidation, never a truncated authoritative list.
      try {
        await applyDeviceDelta(tx, d, limits);
        const next = [...s.seen, d.stream];
        for (const superseded of next.slice(0, -limits.maxkeys)) {
          await observeDeviceStream(tx, d.user, superseded, true);
        }
        s.anchor = d.stream;
        s.seen = next.slice(-limits.maxkeys);
      } catch (error) {
        if (!(error instanceof UpstreamError && error.context.resourceLimit)) {
          throw error;
        }
        s.stale = true;
      }
    } else s.stale = true;
    if (s.stale) {
      await tx.execute(
        'INSERT INTO device_recovery_requests VALUES(?) ON CONFLICT DO NOTHING',
        [d.user],
      );
    }
    await writeState(tx, d.user, s);
    // A gapped update only invalidates the cache. Recovery publishes changed
    // material and its notice together; announcing the hint here would let
    // sync report this update twice, including before the keys are queryable.
    if (!s.stale) await notify(tx, d.user);
  });
}

export type RecoveryCut = {
  user: string;
  revision: number;
  signingRevision: number;
};
/** Membership creates dormant stale state; only explicit demand or a hint activates retry. */
export async function requestDeviceRecovery(
  db: Database,
  user: string,
): Promise<void> {
  await db.tx(async (tx) => {
    await tx.execute(
      'INSERT INTO device_recovery_requests SELECT user_id FROM remote_device_users WHERE user_id=? AND stale=1 ON CONFLICT DO NOTHING',
      [user],
    );
  });
}
export async function recoveryCut(
  db: Database,
  user: string,
): Promise<RecoveryCut | null> {
  return await db.tx(async (tx) => {
    const s = await state(tx, user);
    return s?.stale
      ? {
        user,
        revision: s.revision,
        signingRevision: (await signingState(tx, user)).revision,
      }
      : null;
  });
}

/** A complete origin response started after all observations is the new base.
 * Stream IDs are opaque: exact earlier cuts disqualify a response, but an
 * unfamiliar ID (or the same current ID after a late hint) need not increase. */
async function isCurrentDeviceSnapshot(
  tx: Conn,
  s: State,
  cut: RecoveryCut,
  snapshot: DeviceSnapshot,
): Promise<boolean> {
  if (
    !s.stale || s.revision !== cut.revision || snapshot.user !== cut.user ||
    (s.anchor !== snapshot.stream && s.seen.includes(snapshot.stream))
  ) return false;
  const history = await deviceStreamHistory(tx, cut.user, snapshot.stream);
  // Signing EDUs have an independent revision and must not be overwritten.
  return !history?.superseded &&
    (await signingState(tx, cut.user)).revision === cut.signingRevision;
}

/** Atomically replace the view; a stale response never becomes a replay base. */
export async function installDeviceSnapshot(
  db: Database,
  cut: RecoveryCut,
  snapshot: DeviceSnapshot,
  limits: KeyLimits,
): Promise<boolean> {
  const signing = await verifiedPublicSigning(
    snapshot.signing,
    snapshot.user,
    limits,
  );
  return await serializeSigning(
    db,
    cut.user,
    () =>
      eventStreamTx(db, async (tx) => {
        const s = await state(tx, cut.user);
        if (
          !s || !await isCurrentDeviceSnapshot(tx, s, cut, snapshot)
        ) return false;
        const keys = new Map(
          snapshot.devices.filter((d) => d.key !== null).map((
            d,
          ) => [d.id, d.key!]),
        );
        limitEntries(keys.size + Object.keys(signing).length, limits.maxkeys);
        bounded(
          { devices: Object.fromEntries(keys), signing },
          limits.maxrequestbytes,
        );
        const previous = new Map<string, Json>((await tx.query(
          'SELECT device_id,key_json FROM remote_device_keys WHERE user_id=?',
          [cut.user],
        )).map((r) => [String(r.device_id), JSON.parse(String(r.key_json))]));
        const signingChanged = await writeSigning(tx, cut.user, signing);
        const changed = signingChanged ||
          canonicalJson(Object.fromEntries(previous)) !==
            canonicalJson(Object.fromEntries(keys));
        for (const id of previous.keys()) {
          if (keys.has(id)) continue;
          await tx.execute(
            'DELETE FROM remote_device_keys WHERE user_id=? AND device_id=?',
            [cut.user, id],
          );
        }
        for (const [id, key] of keys) {
          await writeDeviceKey(tx, cut.user, id, key, previous.get(id));
        }
        for (const older of s.seen) {
          if (older !== snapshot.stream) {
            await observeDeviceStream(tx, cut.user, older, true);
          }
        }
        await observeDeviceStream(tx, cut.user, snapshot.stream, false);
        s.anchor = snapshot.stream;
        s.seen = [snapshot.stream];
        s.stale = false;
        await writeState(tx, cut.user, s);
        await tx.execute(
          'DELETE FROM device_recovery_requests WHERE user_id=?',
          [
            cut.user,
          ],
        );
        await tx.execute(
          'UPDATE remote_device_users SET retry_at=0,failures=0 WHERE user_id=? AND (retry_at!=0 OR failures!=0)',
          [cut.user],
        );
        if (changed) {
          await notify(tx, cut.user);
        }
        return true;
      }),
  );
}

type RemoteKeyCut = {
  revision: number | null;
  signingRevision: number | null;
  cached: Json | null;
  mode: 'stale' | 'direct' | 'cached';
};

async function remoteKeyMode(
  tx: Conn,
  user: string,
  requester: string,
  s: State | null,
): Promise<RemoteKeyCut['mode']> {
  if (!s) return 'direct';
  if (!s.stale) return 'cached';
  const tracked = await tx.query(
    "SELECT 1 FROM device_tracking WHERE subject=? AND scope='keys' AND end_seq IS NULL AND substr(observer,instr(observer,':')+1)=? LIMIT 1",
    [user, domainOf(requester)],
  );
  // Leaving the last shared room retires the cache. A direct query in that
  // case reads the origin, not the dormant (still invalidated) view.
  return tracked.length ? 'stale' : 'direct';
}

/** Recheck after origin/overlay reads. A direct query may only answer for an
 * untracked user and a cached answer must still have the observed fresh cut. */
export async function requireCurrentRemoteKeyCuts(
  db: Database,
  requester: string,
  cuts: ReadonlyMap<string, RemoteKeyCut>,
): Promise<void> {
  await db.tx(async (tx) => {
    for (const [user, cut] of cuts) {
      const s = await state(tx, user);
      if (
        (s?.revision ?? null) !== cut.revision ||
        cut.mode === 'stale' ||
        await remoteKeyMode(tx, user, requester, s) !== cut.mode
      ) {
        throw new UpstreamError('validation', {
          phase: 'e2ee-device-recovery',
          reason: 'device list changed or is stale',
        });
      }
    }
  });
}

/** A consumed claim is never retried. If its captured revision changed, only
 * the current complete view can establish that the claimed device remains. */
export async function filterRemoteClaimKeys(
  db: Database,
  cuts: ReadonlyMap<string, RemoteKeyCut>,
  claimed: Json,
): Promise<{ keys: Json; count: number }> {
  return await db.tx(async (tx) => {
    const keys: Json = Object.create(null);
    let count = 0;
    for (const [user, devices] of Object.entries(claimed)) {
      const current = await state(tx, user);
      if ((current?.revision ?? null) === cuts.get(user)!.revision) {
        keys[user] = devices;
        count += Object.keys(devices as Json).length;
        continue;
      }
      if (!current || current.stale) continue;
      const kept: Json = Object.create(null);
      for (
        const { device_id } of await tx.query(
          'SELECT device_id FROM remote_device_keys WHERE user_id=?',
          [user],
        )
      ) {
        const id = String(device_id);
        if (!Object.hasOwn(devices as Json, id)) continue;
        kept[id] = (devices as Json)[id];
        count++;
      }
      if (Object.keys(kept).length) keys[user] = kept;
    }
    return { keys, count };
  });
}

/** Capture the device cut for queries and consuming claims. A claim (null
 * query IDs) must come from the origin, but cannot bypass the stale fence. */
export async function remoteKeyCut(
  db: Database,
  user: string,
  queryIds: string[] | null,
  requester: string,
): Promise<RemoteKeyCut> {
  return await db.tx((tx) => readRemoteKeyCut(tx, user, queryIds, requester));
}

export async function readRemoteKeyCut(
  tx: Conn,
  user: string,
  queryIds: string[] | null,
  requester: string,
): Promise<RemoteKeyCut> {
  const s = await state(tx, user);
  const mode = await remoteKeyMode(tx, user, requester, s);
  if (s === null || mode !== 'cached' || queryIds === null) {
    return {
      revision: s?.revision ?? null,
      signingRevision: null,
      cached: null,
      mode,
    };
  }
  const keys = await deviceKeys(tx, user, queryIds, requester);
  const signing = await signingState(tx, user);
  return {
    revision: s.revision,
    signingRevision: signing.revision,
    mode,
    cached: {
      device_keys: { [user]: keys },
      ...signingViews(signing.keys, user, requester),
    },
  };
}

async function deviceKeys(
  tx: Conn,
  user: string,
  ids: string[],
  requester: string,
): Promise<Json> {
  const keys: Json = Object.create(null);
  for (
    const row of await tx.query(
      'SELECT device_id,key_json FROM remote_device_keys WHERE user_id=? ORDER BY device_id',
      [user],
    )
  ) {
    const id = String(row.device_id);
    if (!ids.length || ids.includes(id)) {
      keys[id] = keyView(JSON.parse(String(row.key_json)), user, requester);
    }
  }
  return keys;
}

/** Only complete stream-anchored state can answer a client query. */
export async function cachedDeviceKeys(
  db: Database,
  user: string,
  ids: string[],
  requester: string,
): Promise<Json | null> {
  return await db.tx(async (tx) => {
    const s = await state(tx, user);
    if (s === null || s.stale) return null;
    return await deviceKeys(tx, user, ids, requester);
  });
}
