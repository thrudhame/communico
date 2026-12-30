import type { Conn } from '#engine/store/db.ts';
import { purgeRestoredKeyPools } from './e2ee.ts';
import { forgetRestoredDeliveries } from './todevice.ts';
import { resetRestoredPositions } from './sliding-sync.ts';
import { quarantineRestoredSchedules } from './delayed-events.ts';
import { withholdRestoredFallbacks } from './fallback-publications.ts';
import { withholdRestoredRoamingAccess } from './roaming-access.ts';
import { burnRestoredShares } from './roaming-key-shares.ts';
import { withholdRestoredInboxReceipts } from './roaming-inbox.ts';
import { clearRestoredLoginTokens } from './login-tokens.ts';

// Called only inside a private candidate's owning tenant transaction.
export async function sanitizeRestoredTenant(conn: Conn) {
  const pools = await purgeRestoredKeyPools(conn);
  await burnRestoredShares(conn);
  await withholdRestoredFallbacks(conn);
  const roamingAccess = await withholdRestoredRoamingAccess(conn);
  const inboxReceipts = await forgetRestoredDeliveries(conn);
  await withholdRestoredInboxReceipts(conn);
  const sliding = await resetRestoredPositions(conn);
  const quarantinedDelayedEvents = await quarantineRestoredSchedules(conn);
  const loginTokens = await clearRestoredLoginTokens(conn);
  return {
    ...pools,
    loginTokens,
    inboxReceipts,
    ...sliding,
    quarantinedDelayedEvents,
    roamingAccess,
  };
}
