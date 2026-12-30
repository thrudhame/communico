import { decodeSyncRequest } from '#engine/client/sync-request.ts';
import { sessionIngress } from '#engine/client/session-ingress.ts';
import { startupFilter } from '#engine/client/startup.ts';
import { localpartOf } from '#engine/ids.ts';
import { resolveFilterDocument } from '#engine/tenant/filters.ts';
import { syncFor } from '#engine/syncfeed.ts';
import { hashToken } from '#engine/tenant/auth.ts';
import type { PortableTokenPayload } from '#engine/tenant/portable-tokens.ts';

export default async function (
  request: import('@pathfinder/pathfinder').PathfinderRequest,
  context: import('@pathfinder/pathfinder').Context,
) {
  const userId = context.state.user as string;
  const deviceId = (context.state.device as string | undefined) ?? null;
  const decoded = decodeSyncRequest(request.query);
  const local = context.app as {
    syncFor?: (
      input: Parameters<typeof syncFor>[0],
    ) => ReturnType<typeof syncFor>;
  };
  const filter = await resolveFilterDocument(
    decoded.filter,
    function readSyncFilter(id) {
      return startupFilter(context, localpartOf(userId), id);
    },
  );
  const input = {
    userId,
    deviceId,
    deviceGeneration: context.state.deviceGeneration,
    portableToken: context.state.portableToken as
      | PortableTokenPayload
      | undefined,
    signal: request._raw.signal,
    ...decoded,
    filter,
  };
  if (local.syncFor) return await local.syncFor(input);
  return await syncFor({
    ...input,
    session: await hashToken(context.state.token as string),
  }, sessionIngress(context));
}
