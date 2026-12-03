// Authenticated own-domain adapters share exactly the C-S tenant primitives.
import { theApp } from '#engine/app.ts';
import { config } from '#engine/config.ts';
import {
  claimRequest,
  localClaim,
  localQuery,
  ownUsers,
  publicKeyRead,
  queryRequest,
} from '#engine/e2ee.ts';
import { localpartOf } from '#engine/ids.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { assertFederationEnabled } from './keydoc.ts';
import { bounded } from '#engine/tenant/e2ee.ts';
import type { Tenant } from '#engine/tenant/index.ts';

export async function queryUserKeys(body: unknown, signal?: AbortSignal) {
  assertFederationEnabled();
  const { tenant, replica } = theApp();
  const entries = queryRequest(body, config().e2ee);
  ownUsers(tenant, entries);
  return await publicKeyRead(replica?.withPublicKeyRead, signal, async () => {
    for (const [user] of entries) {
      await replica?.requireReadScope('public:' + user, true);
    }
    return await localQuery(tenant, entries, '', config().e2ee);
  });
}
export async function claimUserKeys(
  body: unknown,
  tenant: Tenant = theApp().tenant,
) {
  assertFederationEnabled();
  return await localClaim(
    tenant,
    claimRequest(body, config().e2ee),
    config().e2ee,
  );
}
export async function userDevices(user: string, signal?: AbortSignal) {
  assertFederationEnabled();
  if (!/^@[^:]+:.+$/.test(user)) {
    throw new MatrixError(400, 'M_INVALID_PARAM', 'invalid user ID');
  }
  const { tenant, replica } = theApp();
  ownUsers(tenant, [[user, []]]);
  return await publicKeyRead(replica?.withPublicKeyRead, signal, async () => {
    await replica?.requireReadScope('public:' + user);
    return await tenant.tx(async (tx) => {
      const lp = localpartOf(user);
      if (!await tx.users.exists(lp)) {
        throw new MatrixError(404, 'M_NOT_FOUND', 'no such user');
      }
      const response = await tx.e2ee.snapshot(lp, user, config().e2ee);
      bounded(response, config().e2ee.maxrequestbytes);
      return response;
    });
  });
}
