import { decodeSyncRequest } from '#engine/client/sync-request.ts';
import { startupFilter } from '#engine/client/startup.ts';
import { localpartOf } from '#engine/ids.ts';
import { resolveFilterDocument } from '#engine/tenant/filters.ts';
import { syncFor } from '#engine/syncfeed.ts';

export default async function (
  request: import('@pathfinder/pathfinder').PathfinderRequest,
  context: import('@pathfinder/pathfinder').Context,
) {
  const userId = context.state.user as string;
  const deviceId = (context.state.device as string | undefined) ?? null;
  const decoded = decodeSyncRequest(request.query);
  const local = context.app as {
    syncFor?: typeof syncFor;
  };
  const filter = await resolveFilterDocument(
    decoded.filter,
    function readSyncFilter(id) {
      return startupFilter(context, localpartOf(userId), id);
    },
  );
  return await (local.syncFor ?? syncFor)({
    userId,
    deviceId,
    deviceGeneration: context.state.deviceGeneration,
    signal: request._raw.signal,
    ...decoded,
    filter,
  });
}
