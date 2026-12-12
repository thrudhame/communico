import { MatrixError } from '#engine/matrix-error.ts';
import { lookupRoom, readPositionFor } from '#engine/client/room.ts';
import { type HistoryReadView, messages } from '#engine/client/timeline.ts';
import { decodeMessagesRequest } from '#engine/client/timeline-request.ts';
export default async function (
  request: import('@pathfinder/pathfinder').PathfinderRequest,
  context: import('@pathfinder/pathfinder').Context,
) {
  const roomId = request.params.roomId as string;
  const history =
    (context.app as { historyReadView?: HistoryReadView }).historyReadView;
  const userId = context.state.user as string;
  const deviceId = (context.state.device as string | undefined) ?? null;
  if (history !== undefined) {
    return await messages({
      roomId,
      userId,
      deviceId,
      leaveAt: null,
      ...decodeMessagesRequest(request.query),
    }, history);
  }
  if (await lookupRoom(roomId) === null) {
    throw new MatrixError(
      403,
      'M_FORBIDDEN',
      'You are not a member of the room',
    );
  }
  const leaveAt = await readPositionFor(userId, roomId);
  const decoded = decodeMessagesRequest(request.query);
  return await messages({
    roomId,
    userId,
    deviceId,
    leaveAt,
    ...decoded,
  });
}
