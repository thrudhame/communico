import { decodeSyncRequest } from '#engine/client/sync-request.ts';
import { resolveFilter } from '#engine/tenant/filters.ts';
import { syncFor } from '#engine/syncfeed.ts';
import { theApp } from '#engine/app.ts';
import type { StateView } from '#engine/client/state.ts';

export default async function (
  request: import('@pathfinder/pathfinder').PathfinderRequest,
  context: import('@pathfinder/pathfinder').Context,
) {
  const userId = context.state.user as string;
  const deviceId = (context.state.device as string | undefined) ?? null;
  const decoded = decodeSyncRequest(request.query);
  const local = context.app as {
    stateView?: StateView;
    syncFor?: typeof syncFor;
  };
  const filter = await resolveFilter(
    local.stateView?.tenant ?? theApp().tenant,
    userId,
    decoded.filter,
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
