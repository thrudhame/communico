import type { Conn, Database } from '#engine/store/db.ts';
import { domainOf } from '#engine/ids.ts';
import { nextDeviceSeq } from '#engine/server/device-notices.ts';
import { invalidateDeviceCache } from '#engine/server/remote-devices.ts';
import { reconcileDeviceSubscriptions } from '#engine/server/device-federation.ts';
export {
  nextDeviceSeq,
  publishDeviceChange,
} from '#engine/server/device-notices.ts';

export type TrackingScope = 'sync' | 'keys';
export type DeviceLists = { changed: string[]; left: string[] };

// Restore recovery is a full audience invalidation, not a numeric history delta.
export async function deviceListSnapshot(
  server: Pick<Database, 'tx'>,
  observer: string,
  scope: TrackingScope,
  to: number,
): Promise<DeviceLists> {
  return await server.tx(async (tx) => {
    const rows = await tx.query(
      'SELECT subject,MAX(CASE WHEN end_seq IS NULL OR end_seq>? THEN 1 ELSE 0 END) AS active FROM device_tracking WHERE observer=? AND scope=? AND start_seq<=? GROUP BY subject ORDER BY subject',
      [to, observer, scope, to],
    );
    const changed = new Set([observer]);
    const left: string[] = [];
    for (const row of rows) {
      const subject = String(row.subject);
      if (Number(row.active) === 1) changed.add(subject);
      else if (subject !== observer) left.push(subject);
    }
    return { changed: [...changed].sort(), left };
  });
}

/** Both client surfaces deliberately track the all-room superset at published cuts. */
export async function reconcileDeviceRoom(
  tx: Conn,
  room: string,
  members: string[],
  encrypted: boolean,
  encryptionEvent: string | null,
  position: number,
  localServers: string[],
): Promise<void> {
  const priorRoom = (await tx.query(
    'SELECT encrypted,publication_pos FROM e2ee_rooms WHERE room=?',
    [room],
  ))[0];
  if (priorRoom && Number(priorRoom.publication_pos) >= position) return;
  const old =
    (await tx.query('SELECT user FROM e2ee_room_members WHERE room=?', [room]))
      .map((r) => String(r.user));
  const affected = [...new Set([...old, ...members])].sort();
  const oldSet = new Set(old);
  const newSet = new Set(members);
  const moved = affected.filter((user) =>
    oldSet.has(user) !== newSet.has(user)
  );
  await tx.execute(
    'INSERT INTO e2ee_rooms VALUES(?,?,?,?) ON CONFLICT(room) DO UPDATE SET encrypted=excluded.encrypted,encryption_event=excluded.encryption_event,publication_pos=excluded.publication_pos',
    [room, encrypted ? 1 : 0, encryptionEvent, position],
  );
  for (const user of moved) {
    if (newSet.has(user)) {
      await tx.execute('INSERT INTO e2ee_room_members VALUES(?,?)', [
        room,
        user,
      ]);
    } else {
      await tx.execute(
        'DELETE FROM e2ee_room_members WHERE room=? AND user=?',
        [room, user],
      );
    }
  }
  // A newly joined local user also starts tracking their own devices. This is
  // an invalidation, not a fabricated key mutation, and never sends self left.
  if (members.length > 1) {
    for (const user of moved) {
      if (!newSet.has(user) || !localServers.includes(domainOf(user)!)) {
        continue;
      }
      const seq = await nextDeviceSeq(tx);
      for (const scope of ['sync', 'keys']) {
        await tx.execute('INSERT INTO device_notices VALUES(?,?,?,?,?)', [
          seq,
          user,
          user,
          scope,
          'join',
        ]);
      }
    }
  }
  for (const scope of ['sync', 'keys']) {
    // Encryption changes do not change the all-room relationship. Avoid even
    // enumerating unchanged pairs on ordinary publications or encryption edits.
    const pairs = new Map<string, Set<string>>();
    const add = (observer: string, subject: string) => {
      if (!pairs.has(observer)) pairs.set(observer, new Set());
      pairs.get(observer)!.add(subject);
    };
    for (const user of moved) {
      for (const peer of affected) {
        if (user === peer) continue;
        add(user, peer);
        add(peer, user);
      }
    }
    for (const [observer, subjects] of pairs) {
      for (const subject of subjects) {
        const prior = await tx.query(
          'SELECT start_seq FROM device_tracking WHERE observer=? AND subject=? AND scope=? AND end_seq IS NULL',
          [observer, subject, scope],
        );
        const shared = await tx.query(
          'SELECT 1 FROM e2ee_room_members a JOIN e2ee_room_members b ON a.room=b.room WHERE a.user=? AND b.user=? LIMIT 1',
          [observer, subject],
        );
        if (Boolean(prior.length) === Boolean(shared.length)) continue;
        if (scope === 'keys' && localServers.includes(domainOf(observer)!)) {
          await invalidateDeviceCache(tx, subject);
        }
        const seq = await nextDeviceSeq(tx);
        if (shared.length) {
          await tx.execute('INSERT INTO device_tracking VALUES(?,?,?,?,NULL)', [
            observer,
            subject,
            scope,
            seq,
          ]);
        } else {
          await tx.execute(
            'UPDATE device_tracking SET end_seq=? WHERE observer=? AND subject=? AND scope=? AND end_seq IS NULL',
            [seq, observer, subject, scope],
          );
        }
        await tx.execute('INSERT INTO device_notices VALUES(?,?,?,?,?)', [
          seq,
          observer,
          subject,
          scope,
          shared.length ? 'join' : 'leave',
        ]);
      }
    }
  }
  if (moved.length) {
    await reconcileDeviceSubscriptions(tx, affected, localServers);
  }
}

/** Both consumers read the captured audience and relationship at their bounded end cut. */
export async function deviceListsBetween(
  server: Pick<Database, 'tx'>,
  observer: string,
  from: number,
  to: number,
  scope: TrackingScope,
): Promise<DeviceLists> {
  return await server.tx(async (tx) => {
    const notices = await tx.query(
      'SELECT DISTINCT subject,kind FROM device_notices WHERE observer=? AND scope=? AND seq>? AND seq<=? ORDER BY subject',
      [observer, scope, from, to],
    );
    const result: DeviceLists = { changed: [], left: [] };
    const kinds = new Map<string, Set<string>>();
    for (const row of notices) {
      const subject = String(row.subject);
      if (!kinds.has(subject)) kinds.set(subject, new Set());
      kinds.get(subject)!.add(String(row.kind));
    }
    for (const [subject, reasons] of kinds) {
      const activeAt = async (predicate: TrackingScope) =>
        subject === observer ||
        (await tx.query(
            'SELECT 1 FROM device_tracking WHERE observer=? AND subject=? AND scope=? AND start_seq<=? AND (end_seq IS NULL OR end_seq>?) LIMIT 1',
            [observer, subject, predicate, to, to],
          )).length > 0;
      const active = await activeAt(scope);
      // Both tracking transitions and mutations use the all-room audience.
      if (
        reasons.has('private') ||
        (reasons.has('join') && active) ||
        (reasons.has('change') && await activeAt('keys'))
      ) result.changed.push(subject);
      if (reasons.has('leave') && !active) result.left.push(subject);
    }
    return result;
  });
}

export async function deviceStreamMax(server: Database): Promise<number> {
  const rows = await server.query(
    "SELECT value FROM counters WHERE name='devices'",
  );
  return rows.length ? Number(rows[0].value) : 0;
}
