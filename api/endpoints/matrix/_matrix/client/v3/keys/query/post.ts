import { parseJson } from '#engine/operation-body.ts';
import type { Context, PathfinderRequest } from '@pathfinder/pathfinder';
import { queryKeys } from '#engine/client/e2ee.ts';
export default async function (request: PathfinderRequest, context: Context) {
  const local = (context.app as {
    queryKeys?: (
      requester: string,
      body: unknown,
    ) => ReturnType<typeof queryKeys>;
  }).queryKeys;
  const body = await parseJson(request);
  if (local !== undefined) return await local(context.state.user!, body);
  return await queryKeys(
    context.state.user!,
    body,
    request._raw.signal,
  );
}
