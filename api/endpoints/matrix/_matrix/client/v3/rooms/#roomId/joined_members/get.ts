import { theApp } from '#engine/app.ts';
import { requireRoom, stateAtSeq } from '#engine/client/room.ts';
import { membershipOf } from '#engine/server/read.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import {
  clientEventsForRows,
  joinedMemberProfiles,
} from '#engine/client/state.ts';
import type { LocalRoomStateReads } from '#engine/facade/local-view.ts';
export default async function (
  request: import('@pathfinder/pathfinder').PathfinderRequest,
  context: import('@pathfinder/pathfinder').Context,
) {
  const roomId = request.params.roomId as string;
  const userId = context.state.user as string;
  const { readJoinedMembers } = context.app as Partial<LocalRoomStateReads>;
  if (readJoinedMembers) return await readJoinedMembers(roomId, userId);
  await requireRoom(roomId);
  if (
    (await membershipOf(theApp().server, roomId, userId))?.membership !== 'join'
  ) throw new MatrixError(403, 'M_FORBIDDEN', 'not joined to ' + roomId);
  return joinedMemberProfiles(
    await clientEventsForRows(
      roomId,
      await stateAtSeq(roomId, null),
      userId,
    ),
  );
}
