import { startupProfile } from '#engine/client/startup.ts';
import type { Context, PathfinderRequest } from '@pathfinder/pathfinder';

// GET /_matrix/client/v3/profile/{userId}/displayname — spec v1.11.
// Public read; the key is omitted when unset ({} response). The
// remote lookup follows the shared held-member lookup policy.
export default async function (request: PathfinderRequest, context: Context) {
  const profile = await startupProfile(request, context);
  return profile.displayname !== undefined
    ? { displayname: profile.displayname }
    : {};
}
