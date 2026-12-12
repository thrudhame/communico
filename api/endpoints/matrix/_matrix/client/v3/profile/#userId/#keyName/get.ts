import { startupProfile } from '#engine/client/startup.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { Context, PathfinderRequest } from '@pathfinder/pathfinder';

export default async function (request: PathfinderRequest, context: Context) {
  const key = request.params.keyName as string;
  const profile = await startupProfile(request, context, key);
  if (!Object.hasOwn(profile, key)) {
    throw new MatrixError(404, 'M_NOT_FOUND', 'profile field not found');
  }
  return { [key]: profile[key] };
}
