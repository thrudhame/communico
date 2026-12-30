import { sendEvent } from '#engine/client/write.ts';
import { authenticatedRoomAuthor } from '#engine/auth-context.ts';
import { parseJson } from '#engine/operation-body.ts';
import { scheduleDelayed } from '#engine/client/delayed.ts';
import { requestedDelay } from '#engine/delayed-events.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { requestedStickyDuration } from '#engine/room/sticky.ts';

export default async function (
  request: import('@pathfinder/pathfinder').PathfinderRequest,
  context: import('@pathfinder/pathfinder').Context,
) {
  const content = await parseJson(request) as Record<string, unknown>;
  const stickyDurationMs = requestedStickyDuration(request.query);
  const local = (context.app as { sendEvent?: typeof sendEvent }).sendEvent;
  if (local === undefined) {
    const delayed = await scheduleDelayed(
      request,
      context,
      content,
      null,
      request.params.txnId as string,
    );
    if (delayed !== null) return delayed;
  } else if (requestedDelay(request.query) !== null) {
    throw new MatrixError(503, 'M_UNAVAILABLE', 'delayed send requires home');
  }
  return await (local ?? sendEvent)(
    request.params.roomId as string,
    context.state.user as string,
    request.params.type as string,
    content,
    (context.state.device as string | undefined) ?? null,
    request.params.txnId as string,
    context.state.deviceGeneration as number | undefined,
    (await authenticatedRoomAuthor(context))?.session,
    stickyDurationMs,
  );
}
