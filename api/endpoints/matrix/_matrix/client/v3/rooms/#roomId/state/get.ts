import {
  readPositionFor,
  requireRoom,
  stateAtSeq,
} from '#engine/client/room.ts';
import { clientEventsForRows } from '#engine/client/state.ts';
import type { LocalRoomStateReads } from '#engine/facade/local-view.ts';

export default async function (
  request: import('@pathfinder/pathfinder').PathfinderRequest,
  context: import('@pathfinder/pathfinder').Context,
) {
  const roomId = request.params.roomId as string;
  const userId = context.state.user as string;
  const { readRoomState } = context.app as Partial<LocalRoomStateReads>;
  if (readRoomState) return await readRoomState(roomId, userId);
  await requireRoom(roomId);
  const at = await readPositionFor(userId, roomId);
  const rows = await stateAtSeq(roomId, at);
  return await clientEventsForRows(roomId, rows, userId);
}
