import { parseJson } from '#engine/operation-body.ts';
import { objectParameter } from '#engine/operation.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { theApp } from '#engine/app.ts';
import { config } from '#engine/config.ts';
import { localpartOf } from '#engine/tenant/auth.ts';
import { issueLoginToken } from '#engine/tenant/login-tokens.ts';
import { PASSWORD_FLOWS, requireUia, uiaAction } from '#engine/tenant/uia.ts';
import type { Context, PathfinderRequest } from '@pathfinder/pathfinder';

/** Matrix v1.7: issue a two-minute, single-use login credential only after a
 * fresh password UIAA proof. Token issuance is Home-authoritative. */
export default async function (request: PathfinderRequest, context: Context) {
  if (config().server.role === 'facade') {
    throw new MatrixError(
      503,
      'M_UNAVAILABLE',
      'login token issuance requires home authority',
    );
  }
  const body = objectParameter(await parseJson(request), 'body');
  const caller = context.state.user as string;
  const localpart = localpartOf(caller);
  const tenant = theApp().tenant;
  const authorization = await requireUia(tenant, {
    body,
    flows: PASSWORD_FLOWS,
    caller,
    token: context.state.token,
    action: uiaAction('login.get_token', {}),
  });
  return await issueLoginToken(tenant, localpart, {
    authorization,
    now: Date.now(),
  });
}
