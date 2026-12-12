import { startupRuleset } from '#engine/client/startup.ts';

export default function (
  _request: import('@pathfinder/pathfinder').PathfinderRequest,
  context: import('@pathfinder/pathfinder').Context,
) {
  return startupRuleset(context);
}
