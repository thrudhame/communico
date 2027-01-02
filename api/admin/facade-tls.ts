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
  lanEnabled?: boolean;
  inventory?: TlsInventory;
  schedule?: AcmeStatus;
  error?: ErrorCause;
  nodes?: TlsObservation[];
};

export type HomeTlsAdmin = {
  tlsStatus?: () => Promise<TlsObservation>;
  rotateTls?: () => Promise<{ generation: number; spkiSha256: string }>;
};

/** Shared by the local operator transports for the given role. */
export function tlsOperations(
  role: 'home' | 'facade',
  profile: TlsProfile | undefined,
  observe?: () => Promise<TlsObservation>,
  rotate?: () => Promise<{ generation: number; spkiSha256: string }>,
  manual = false,
  resume?: () => Promise<{ resumed: boolean }>,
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
        : error === 'bindingOrStorage'
        ? 'renewalFailed'
        : !inventory?.active && !inventory?.pending
        ? 'noHomeKey'
        : !leaf
        ? 'waitingForIssuance'
        : error
        ? 'renewalFailed'
        : nextRenewal !== null && nextRenewal <= Date.now()
        ? 'renewalDue'
        : (role === 'facade' || info?.lanEnabled) && !info?.listener?.ready
        ? 'waitingForListener'
        : inventory?.delivery === 'pending'
        ? 'homeDeliveryPending'
        : 'ready';
      return {
        role,
        mode,
        state,
        name: profile?.name ?? null,
        lan: !info?.lanEnabled
          ? 'off'
          : info.listener?.ready
          ? 'ready'
          : 'waiting',
        node: info?.node ?? null,
        pairing: info?.pairing ?? null,
        link: {
          ready: info?.linkReady ?? false,
          lastExchange: info?.lastExchange ?? null,
        },
        ...(info?.nodes && { nodes: info.nodes, schedule: schedule ?? null }),
        listener: info?.listener ?? { ready: false, issue: null },
        active: inventory?.active ?? null,
        pending: inventory?.pending ?? null,
        rotation: inventory?.rotation ?? 'none',
        leaf,
        delivery: inventory?.delivery ?? 'none',
        nextRenewal,
        nextAttempt: schedule?.nextAttempt ?? null,
        caRetryAt: schedule?.caRetryAt ?? null,
        uncertainOrderRetries: schedule?.uncertainOrderRetries ?? 0,
        lastSuccess: info?.nodes
          ? schedule?.lastSuccess ?? null
          : schedule?.lastSuccess ?? info?.lastExchange ?? null,
        lastError: error,
        help: error === 'userActionRequired'
          ? 'https://letsencrypt.org/repository/'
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
    ...(role === 'facade' && {
      '/v1/facade/tls/resume': () => {
        if (!profile || !resume) {
          throw new AdminError(
            'TLS_DISABLED',
            'managed TLS issuance unavailable',
            409,
          );
        }
        return resume();
      },
    }),
  };
}
