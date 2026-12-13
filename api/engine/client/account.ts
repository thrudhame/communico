import type { SessionIngress } from './session-ingress.ts';
import { deactivateUser } from '#engine/tenant/users.ts';
import { captureErasureCuts } from '#engine/tenant/erasure.ts';
import type { UiaAuthorization } from '#engine/tenant/uia.ts';

export async function deactivateAccount(
  { tenant, store }: SessionIngress,
  localpart: string,
  erase: boolean,
  authorization?: UiaAuthorization,
): Promise<void> {
  await deactivateUser(
    tenant,
    localpart,
    erase ? await captureErasureCuts(store) : undefined,
    authorization,
  );
}
