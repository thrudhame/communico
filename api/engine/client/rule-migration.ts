// The old live-ingest push-rule hooks, consumed from durable room changes.
// A separate watermark prevents later traffic from re-copying a rule the
// user deleted. Startup completes an interrupted tenant-first migration.
import { openRoom } from '#engine/room/index.ts';
import { localpartOf } from '#engine/ids.ts';
import { onProjected } from '#engine/server/project.ts';
import { listRooms } from '#engine/server/registry.ts';
import { advance, get } from '#engine/store/watermark.ts';
import { roomSource } from '#engine/store/projection-sources.ts';
import type { Store } from '#engine/store/index.ts';
import type { RoomLease } from '#engine/store/generation.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import { migrateRoomRules } from '#engine/tenant/pushrules.ts';
export async function reconcileRoomRules(
  store: Store,
  tenant: Tenant,
  roomId: string,
  target?: number,
  lease?: RoomLease,
) {
  const room = await openRoom(store, roomId, { lease }),
    server = await store.server(),
    source = roomSource('client-room-rules', room.lease);
  const through = target ?? await room.tx((tx) => tx.changes.head());
  for (;;) {
    const mark = await get(server, source),
      batch = await room.tx(async (tx) =>
        (await tx.changes.after(mark, 500)).filter((change) =>
          change.pos <= through
        )
      );
    if (batch.length === 0) return;
    for (const change of batch) {
      if (
        (change.kind !== 'event' && change.kind !== 'transition') ||
        change.event === null
      ) continue;
      const data = JSON.parse(change.data) as {
        standing?: string;
        grounding?: string;
        offset?: number | null;
      };
      if (
        data.standing !== 'accepted' || data.grounding !== 'grounded' ||
        data.offset == null
      ) continue;
      const row = await room.tx((tx) => tx.events.get(change.event!));
      if (row === null) continue;
      const pdu = JSON.parse(row.pdu), content = pdu.content ?? {};
      if (
        pdu.type === 'm.room.tombstone' &&
        typeof content.replacement_room === 'string'
      ) await migrateRoomRules(tenant, roomId, content.replacement_room);
      if (
        pdu.type === 'm.room.create' &&
        typeof content.predecessor?.room_id === 'string'
      ) await migrateRoomRules(tenant, content.predecessor.room_id, roomId);
      if (
        pdu.type === 'm.room.member' && content.membership === 'join' &&
        typeof pdu.state_key === 'string' &&
        pdu.state_key.endsWith(':' + tenant.serverName)
      ) {
        const create = await room.tx(async (tx) => {
          const at = await tx.state.eventStateAfter(row.id);
          const id = at === null
            ? null
            : await tx.state.groupKey(at.group, 'm.room.create', '');
          const found = id === null ? null : await tx.events.get(id);
          return found === null ? null : JSON.parse(found.pdu);
        });
        const predecessor = create?.content?.predecessor?.room_id;
        if (typeof predecessor === 'string') {
          await migrateRoomRules(
            tenant,
            predecessor,
            roomId,
            localpartOf(pdu.state_key),
          );
        }
      }
    }
    await server.tx((tx) => advance(tx, source, batch[batch.length - 1].pos));
  }
}
export async function installRuleMigration(store: Store, tenant: Tenant) {
  const dispose = onProjected((owner, room, through, lease) =>
    owner === store
      ? reconcileRoomRules(store, tenant, room, through, lease)
      : undefined
  );
  try {
    for (const room of await listRooms(store)) {
      await reconcileRoomRules(store, tenant, room);
    }
    return dispose;
  } catch (e) {
    dispose();
    throw e;
  }
}
