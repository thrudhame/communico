import type { Context, PathfinderRequest } from '@pathfinder/pathfinder';
import { theApp } from '#engine/app.ts';
import authorizeClient, { authenticatedDevice } from '#engine/auth-context.ts';
import { sessionIngress } from '#engine/client/session-ingress.ts';
import { userProfile } from '#engine/client/profile.ts';
import { localpartOf } from '#engine/ids.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { getAccountData } from '#engine/tenant/accountdata.ts';
import type { DeviceIdentity } from '#engine/tenant/devices.ts';
import { loadFilter, storeFilter } from '#engine/tenant/filters.ts';
import { checkProfileKey, type Profile } from '#engine/tenant/profiles.ts';
import { getRule, ruleIn, rulesetFor } from '#engine/tenant/pushrules.ts';

export type LocalStartup = {
  profile(localpart: string): Promise<Profile | null>;
  accountData: OmitTenant<typeof getAccountData>;
  ruleset: OmitTenant<typeof rulesetFor>;
  loadFilter(
    device: DeviceIdentity | null,
    localpart: string,
    id: string,
  ): Promise<unknown | null>;
  storeFilter(device: DeviceIdentity, doc: unknown): Promise<string>;
};

type OmitTenant<F> = F extends (tenant: never, ...args: infer A) => infer R
  ? (...args: A) => R
  : never;

export function localStartup(context: Context): LocalStartup | undefined {
  return (context.app as { localStartup?: LocalStartup }).localStartup;
}

export async function startupProfile(
  request: PathfinderRequest,
  context: Context,
  key?: string,
) {
  const userId = request.params.userId as string;
  const local = localStartup(context);
  if (local === undefined) {
    if (key !== undefined) checkProfileKey(key);
    return await userProfile(userId);
  }
  await authorizeClient(request, context);
  if (userId !== context.state.user) {
    throw new MatrixError(
      403,
      'M_FORBIDDEN',
      'only your own profile is available during restore',
    );
  }
  if (key !== undefined) checkProfileKey(key);
  const profile = await local.profile(localpartOf(userId));
  if (profile === null) {
    throw new MatrixError(404, 'M_NOT_FOUND', 'unknown user');
  }
  return profile;
}

export function startupAccountData(
  context: Context,
  room: string,
  type: string,
) {
  const user = localpartOf(context.state.user as string);
  return localStartup(context)?.accountData(user, room, type) ??
    getAccountData(theApp().tenant, user, room, type);
}

export function startupRuleset(context: Context) {
  const user = localpartOf(context.state.user as string);
  return localStartup(context)?.ruleset(user) ??
    rulesetFor(theApp().tenant, user);
}

export async function startupRule(context: Context, kind: string, id: string) {
  const user = localpartOf(context.state.user as string);
  const local = localStartup(context);
  if (local === undefined) {
    return await getRule(theApp().tenant, user, kind, id);
  }
  return ruleIn(await local.ruleset(user), kind, id);
}

export function startupFilter(context: Context, localpart: string, id: string) {
  return localStartup(context)?.loadFilter(
    authenticatedDevice(context),
    localpart,
    id,
  ) ??
    loadFilter(sessionIngress(context).tenant, localpart, id);
}

export function createStartupFilter(context: Context, doc: unknown) {
  const local = localStartup(context);
  if (local === undefined) {
    return storeFilter(
      theApp().tenant,
      localpartOf(context.state.user as string),
      doc,
    );
  }
  const device = authenticatedDevice(context);
  if (device === null) {
    throw new MatrixError(
      403,
      'M_FORBIDDEN',
      'a device is required for local filters',
    );
  }
  return local.storeFilter(device, doc);
}
