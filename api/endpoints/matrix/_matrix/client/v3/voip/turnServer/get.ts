import { turnServer } from '#engine/turn.ts';
import { localStartup } from '#engine/client/startup.ts';

export default function (
  _request: import('@pathfinder/pathfinder').PathfinderRequest,
  context: import('@pathfinder/pathfinder').Context,
) {
  return localStartup(context) ? {} : turnServer(context.state.user as string);
}
