// A room's durable drop change is the recovery source until cleanup finishes.
// Server cleanup commits before unlinking that source. Startup replay is safe
// at every intermediate point and never resurrects a dropped room's projection.
import type { Store } from '#engine/store/index.ts';
import { recordRefusal } from '#engine/federation/sender.ts';
import { listRejectIntents } from '#engine/federation/invites.ts';
import type { ReviewIntent } from '#engine/federation/sender.ts';
import { roomEdges } from '#engine/room/edges.ts';
import { roomStickyHeads } from '#engine/room/sticky.ts';
import { advance } from '#engine/store/watermark.ts';
import { reconcileDeviceRoom } from '#engine/server/e2ee.ts';
import { removeNotificationFacts } from '#engine/server/notifications.ts';
import { openRoom } from '#engine/room/index.ts';
import { get } from '#engine/store/watermark.ts';
import { reconcileRoomCompletions } from '#engine/tenant/completion.ts';
import { settleDroppedRoomStages } from '#engine/facade/scopes.ts';
import { completionService } from '#engine/server/completion.ts';
import { retireCommonsRoom } from '#engine/server/delivery.ts';
import {
  roomProjectionSources,
  roomSource,
} from '#engine/store/projection-sources.ts';

export type Removal = { why: string; intents: ReviewIntent[] };

export async function finishRoomRemoval(
  store: Store,
  roomId: string,
  removal: Removal,
  position: number | null,
): Promise<number> {
  let completed = null;
  try {
    const room = await openRoom(store, roomId);
    const state = await room.tx((tx) => tx.completion.state());
    const published = await get(
      await store.server(),
      roomSource('room', roomId),
    );
    completed = {
      roomId,
      generation: state.generation,
      through: Math.min(state.completedThrough, published),
    };
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  // The room lifecycle lock prevents a new accepted submission while these
  // tenant transactions reconcile markers. Never unlink outstanding causal work.
  for (const tenant of await store.tenants()) {
    await (await store.tenant(tenant)).tx((tx) =>
      reconcileRoomCompletions(tx, roomId, completed)
    );
  }
  if (completed !== null) {
    completionService(store).settleRemovedGeneration(completed);
  }
  const generation = await store.retireRoom(
    roomId,
    completed === null ? null : completed.generation,
  );
  const db = await store.server();
  const localServers = await store.tenants();
  const settled = await db.tx(async (tx) => {
    await retireCommonsRoom(
      tx,
      roomId,
      generation,
    );
    await settleDroppedRoomStages(tx, roomId);
    await reconcileDeviceRoom(
      tx,
      roomId,
      [],
      false,
      null,
      Number.MAX_SAFE_INTEGER,
      localServers,
    );
    await tx.execute('DELETE FROM e2ee_rooms WHERE room=?', [roomId]);
    await removeNotificationFacts(tx, { room: roomId });
    for (const { prefix, dropReplay } of Object.values(roomProjectionSources)) {
      if (!dropReplay) {
        await tx.execute('DELETE FROM watermarks WHERE source=?', [
          prefix + roomId,
        ]);
      }
    }
    const rows = await tx.query(
      "SELECT destination, count(*) AS n FROM outbox WHERE room = ? AND state = 'pending' GROUP BY destination",
      [roomId],
    );
    const byDestination = new Map(
      rows.map((r) => [String(r.destination), Number(r.n)]),
    );
    const invites = await tx.query(
      'SELECT destination,count(*) AS n FROM federation_invite_attempts WHERE room_id=? GROUP BY destination',
      [roomId],
    );
    for (const row of invites) {
      const destination = String(row.destination);
      byDestination.set(
        destination,
        (byDestination.get(destination) ?? 0) + Number(row.n),
      );
    }
    const pending = await tx.query(
      "SELECT job_id,status FROM prejoin_jobs WHERE room_id=? AND status IN ('rejecting','attempting','failed-attempt','failed-retract')",
      [roomId],
    );
    for (const row of pending) {
      const intent = removal.intents.find((i) =>
        i.id ===
          (String(row.status).includes('attempt')
              ? 'knock-attempt:'
              : 'reject-invite:') +
            String(row.job_id)
      );
      if (intent === undefined) {
        throw new Error('room removal missing prejoin delivery owner');
      }
      byDestination.set(
        intent.destination,
        (byDestination.get(intent.destination) ?? 0) + 1,
      );
    }
    let count = 0;
    for (const [destination, n] of byDestination) {
      await recordRefusal(tx, destination, {
        code: null,
        errcode: null,
        error: removal.why,
        txnId: null,
      }, n);
      count += n;
    }
    for (
      const table of [
        'event_index',
        'receipt_dag_edges',
        'receipt_dag_nodes',
        'receipt_membership_events',
        'feed',
        'memberships',
        'redactions',
        'relations',
        'search',
        'outbox',
        'forgotten',
      ]
    ) {
      await tx.execute(`DELETE FROM ${table} WHERE room = ?`, [roomId]);
    }
    for (
      const table of [
        'receipts',
        'aliases',
        'directory',
        'visibility',
        'prejoin_memberships',
        'prejoin_jobs',
        'federation_invite_attempts',
        'rooms',
      ]
    ) {
      await tx.execute(`DELETE FROM ${table} WHERE room_id = ?`, [roomId]);
    }
    // Keep the drop as the next replay item until its source file is gone.
    if (position !== null) {
      await advance(tx, roomSource('room', roomId), position - 1);
    }
    return count;
  });
  await store.removeRoom(roomId);
  roomEdges.forgetOwner(store);
  roomStickyHeads.forgetOwner(store);
  await db.execute('DELETE FROM watermarks WHERE source = ?', [
    roomSource('room', roomId),
  ]);
  return settled;
}

export async function removalIntents(
  store: Store,
  self: string,
  live: ReviewIntent[] | null,
) {
  return live === null
    ? await listRejectIntents(await store.server(), self)
    : live;
}
