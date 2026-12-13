import { assertScopeKind } from '#engine/tenant/pushrules.ts';
import { startupRule } from '#engine/client/startup.ts';

// GET /_matrix/client/v3/pushrules/#scope/#kind/#ruleId/enabled
// (pushrules.yaml:330-391) → {enabled}.
export default async function (
  request: import('@pathfinder/pathfinder').PathfinderRequest,
  context: import('@pathfinder/pathfinder').Context,
) {
  assertScopeKind(
    request.params.scope as string,
    request.params.kind as string,
    'read',
  );
  const rule = await startupRule(
    context,
    request.params.kind as string,
    request.params.ruleId as string,
  );
  return { enabled: rule.enabled };
}
