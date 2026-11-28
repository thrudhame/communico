import type { Context, PathfinderRequest } from '@pathfinder/pathfinder';
import { restoreBackupKeys } from '#engine/client/key-backup.ts';

export default async function (request: PathfinderRequest, context: Context) {
  return await restoreBackupKeys(
    context.state.user as string,
    request.query.get('version'),
    undefined,
    request._raw.signal,
  );
}
