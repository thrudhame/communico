import type { AcmeStatus } from '#engine/tls/acme.ts';
import type { TlsInventory } from '#engine/tls/custody.ts';
import type { TlsProfile } from '#engine/tls/wire.ts';
import { AdminError, type Operation } from './protocol.ts';

type ErrorCause =
  | NonNullable<AcmeStatus['lastError']>
  | 'challengeBind'
  | 'bind'
  | 'drain'
  | 'material'
  | 'link';
export type TlsObservation = {
  node?: string;
  pairing?: { id: string; state: string };
  linkReady?: boolean;
  lastExchange?: number;
  listener?: { ready: boolean; issue: number | null };
  inventory?: TlsInventory;
  schedule?: AcmeStatus;
  error?: ErrorCause;
};

/** Only the two Unix socket composition roots mount these operations. */
export function tlsOperations(
  role: 'home' | 'facade',
  profile: TlsProfile | undefined,
  observe?: () => Promise<TlsObservation>,
  rotate?: () => Promise<{ generation: number; spkiSha256: string }>,
  manual = false,
): Record<string, Operation> {
  return {
    '/v1/facade/tls/status': async () => {
      const info = profile && observe ? await observe() : undefined;
      const { inventory, schedule } = info ?? {};
      const leaf = inventory?.leaf ?? null;
      const error = schedule?.lastError ?? info?.error ?? null;
      const nextRenewal = schedule?.nextRenewal ?? leaf?.fallbackRenewal ??
        null;
      const mode = profile?.environment ?? (manual ? 'manual' : 'off');
      const state = !profile
        ? mode
        : info?.pairing?.state === 'revoked'
        ? 'revoked'
        : info?.pairing?.state !== 'paired'
        ? 'waitingForPairing'
        : leaf && leaf.expires <= Date.now()
        ? 'expired'
        : error === 'rateLimited'
        ? 'rateLimited'
        : schedule?.state === 'paused'
        ? 'paused'
        : !inventory?.active && !inventory?.pending
        ? 'noHomeKey'
        : !leaf
        ? 'waitingForIssuance'
        : error
        ? 'renewalFailed'
        : nextRenewal !== null && nextRenewal <= Date.now()
        ? 'renewalDue'
        : role === 'facade' && !info?.listener?.ready
        ? 'waitingForListener'
        : inventory?.delivery === 'pending'
        ? 'homeDeliveryPending'
        : 'ready';
      return {
        role,
        mode,
        state,
        name: profile?.name ?? null,
        lan: 'off',
        node: info?.node ?? null,
        pairing: info?.pairing ?? null,
        link: {
          ready: info?.linkReady ?? false,
          lastExchange: info?.lastExchange ?? null,
        },
        listener: info?.listener ?? { ready: false, issue: null },
        active: inventory?.active ?? null,
        pending: inventory?.pending ?? null,
        rotation: inventory?.active && inventory.pending
          ? 'staged'
          : inventory?.active && inventory.active.generation > 1
          ? inventory.delivery === 'acknowledged' ? 'applied' : 'delivering'
          : 'none',
        leaf,
        delivery: inventory?.delivery ?? 'none',
        nextRenewal,
        nextAttempt: schedule?.nextAttempt ?? null,
        caRetryAt: schedule?.caRetryAt ?? null,
        lastSuccess: schedule?.lastSuccess ?? info?.lastExchange ?? null,
        lastError: error,
        help: error === 'userActionRequired'
          ? 'https://letsencrypt.org/docs/terms-of-service/'
          : error === 'rateLimited'
          ? 'https://letsencrypt.org/docs/rate-limits/'
          : null,
      };
    },
    ...(role === 'home' && {
      '/v1/facade/tls/rotate': () => {
        if (!profile || !rotate) {
          throw new AdminError(
            'TLS_DISABLED',
            'managed TLS rotation unavailable',
            409,
          );
        }
        return rotate();
      },
    }),
  };
}
