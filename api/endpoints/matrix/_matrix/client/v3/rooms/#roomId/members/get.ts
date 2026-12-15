import {
  readPositionFor,
  requireRoom,
  stateSeqAtToken,
} from '#engine/client/room.ts';
import { clientEventsForRows, memberRows } from '#engine/client/state.ts';
import { admitState } from '#engine/client/state-admission.ts';
import { memberFilters } from '#engine/client/state-request.ts';
import type { LocalRoomStateReads } from '#engine/facade/local-view.ts';
export default async function (
  request: import('@pathfinder/pathfinder').PathfinderRequest,
  context: import('@pathfinder/pathfinder').Context,
) {
  const roomId = request.params.roomId as string;
  const userId = context.state.user as string;
  const { readMembers } = context.app as Partial<LocalRoomStateReads>;
  if (readMembers) return await readMembers(roomId, userId, request.query);
  const room = await requireRoom(roomId);
  const leaveAt = await readPositionFor(userId, roomId);
  const filters = memberFilters(request.query);
  const at = await stateSeqAtToken(roomId, request.query.get('at'), leaveAt);
  const admission = await admitState(room, {
    userId,
    ...(at === null ? {} : { point: { seq: at } }),
    allowInvited: request.query.has('at'),
  });
  return {
    chunk: await clientEventsForRows(
      roomId,
      memberRows(admission.rows, filters),
      userId,
      { admission },
    ),
  };
}
