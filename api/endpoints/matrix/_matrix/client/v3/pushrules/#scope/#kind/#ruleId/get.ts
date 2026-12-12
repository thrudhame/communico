import { assertScopeKind } from '#engine/tenant/pushrules.ts';
import { startupRule } from '#engine/client/startup.ts';

// GET /_matrix/client/v3/pushrules/#scope/#kind/#ruleId — one rule
// (pushrules.yaml:65-129); 404 M_NOT_FOUND when absent.
export default async function (
  request: import('@pathfinder/pathfinder').PathfinderRequest,
  context: import('@pathfinder/pathfinder').Context,
) {
  assertScopeKind(
    request.params.scope as string,
    request.params.kind as string,
    'read',
  );
  return await startupRule(
    context,
    request.params.kind as string,
    request.params.ruleId as string,
  );
}
