// Login flows list (no auth). matrix-commander probes the r0 alias of
// this exact shape (see demo/capture/endpoints-capture.md row 1).
import { config } from '#engine/config.ts';
import type { MatrixDiscovery } from '#engine/facade/versions.ts';
import type { Context, PathfinderRequest } from '@pathfinder/pathfinder';
export default async function (
  _request: PathfinderRequest,
  context: Context,
) {
  const settings = config();
  const discovery = context.app as MatrixDiscovery;
  const password = settings.server.role === 'facade' &&
      (!settings.facade.replicatecredentials ||
        !await discovery.facadePasswordLogin?.())
    ? []
    : [{ type: 'm.login.password' }];
  return {
    flows: settings.server.role === 'facade'
      ? password
      : [...password, { type: 'm.login.token', get_login_token: true }],
  };
}
