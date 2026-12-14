import { parseJson } from '#engine/operation-body.ts';
import type { Context, PathfinderRequest } from '@pathfinder/pathfinder';
import { claimKeys } from '#engine/client/e2ee.ts';
import { sessionIngress } from '#engine/client/session-ingress.ts';
export default async function (request: PathfinderRequest, context: Context) {
  return await claimKeys(
    context.state.user!,
    await parseJson(request),
    sessionIngress(context).tenant,
  );
}
