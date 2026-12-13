import type { RoomRead } from '#engine/room/index.ts';
import type { PublicationRead } from '#engine/server/read.ts';
import type { CapturedQuery } from '#engine/store/inspect.ts';
import type { StoredInvite } from '#engine/federation/invites.ts';
import type { Pdu } from '#engine/pdu.ts';

export type SlidingRoomRead = {
  server: CapturedQuery;
  room(id: string): Promise<RoomRead | null>;
  feed: PublicationRead;
  departure(invite: StoredInvite): Promise<Pdu | null>;
};
