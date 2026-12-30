import { config } from '#engine/config.ts';
import { slidingSync } from '#engine/sliding-sync/index.ts';
import { slidingSyncRequest } from '#engine/sliding-sync/request.ts';
import { parseJson } from '#engine/operation-body.ts';
import { sessionIngress } from '#engine/client/session-ingress.ts';
import { hashToken } from '#engine/tenant/auth.ts';
import type { PortableTokenPayload } from '#engine/tenant/portable-tokens.ts';

export default async function (
  request: import('@pathfinder/pathfinder').PathfinderRequest,
  context: import('@pathfinder/pathfinder').Context,
) {
  const local = context.app as {
    slidingSync?: (
      input: Parameters<typeof slidingSync>[0],
    ) => ReturnType<typeof slidingSync>;
  };
  const input = {
    userId: context.state.user as string,
    deviceId: (context.state.device as string | undefined) ?? null,
    generation: context.state.deviceGeneration,
    portableToken: context.state.portableToken as
      | PortableTokenPayload
      | undefined,
    request: slidingSyncRequest(
      await parseJson(request),
      request.query,
      config().slidingsync.maxtimeoutms,
    ),
    signal: request._raw.signal,
  };
  if (local.slidingSync) return await local.slidingSync(input);
  return await slidingSync(
    {
      ...input,
      session: await hashToken(context.state.token as string),
    },
    undefined,
    sessionIngress(context),
  );
}
