import type { AdminApi } from './api.ts';
import { createFacadeClient } from './facade.ts';
import { createFederationClient } from './federation.ts';
import { createWarningsClient } from './warnings.ts';
import type {
  AdminWarning,
  EventTopic,
  ServerStatus,
  SettingsView,
  Storage,
} from '../protocol/types.ts';

export function storageFigures(storage: Storage) {
  return {
    storeBytes: storage.store.bytes,
    cacheBytes: storage.media.remote.bytes + storage.media.thumbnail.bytes,
    volumeBytes: storage.filesystem?.totalBytes ?? 0,
  };
}

export type OverviewState = {
  status?: ServerStatus;
  storage?: ReturnType<typeof storageFigures>;
  warnings?: AdminWarning[];
  config?: Pick<SettingsView, 'restartRequired' | 'pendingRestart'>;
  peers?: number;
  pairings?: number;
  tls?: string;
  statusUnavailable?: boolean;
  warningsBusy?: boolean;
  error?: string;
};

const tlsLabels: Record<string, string> = {
  off: 'Off',
  manual: 'Manual',
  production: 'Production',
  staging: 'Staging',
  revoked: 'Revoked',
  waitingForPairing: 'Waiting for pairing',
  expired: 'Expired',
  rateLimited: 'Rate limited',
  paused: 'Paused',
  renewalFailed: 'Renewal failed',
  noHomeKey: 'Waiting for home key',
  waitingForIssuance: 'Waiting for issuance',
  renewalDue: 'Renewal due',
  waitingForListener: 'Waiting for listener',
  homeDeliveryPending: 'Delivery pending',
  ready: 'Active',
};

export function createOverview(
  api: AdminApi,
  publish: (state: OverviewState) => void,
  explain: (error: unknown) => string,
) {
  const warnings = createWarningsClient(api);
  const federation = createFederationClient(api);
  const facade = createFacadeClient(api);
  const reads = new Map<string, AbortController>();
  const failures = new Map<string, string>();
  let state: OverviewState = {};
  let dismissal: AbortController | undefined;
  let warningsInvalidated = false;
  let active = false;

  function update(patch: OverviewState) {
    state = { ...state, ...patch, error: failures.values().next().value };
    publish(state);
  }

  async function read(
    key: keyof OverviewState,
    load: (signal: AbortSignal) => Promise<OverviewState>,
  ) {
    reads.get(key)?.abort();
    const controller = new AbortController();
    reads.set(key, controller);
    try {
      const patch = await load(controller.signal);
      if (controller.signal.aborted) return;
      failures.delete(key);
      update(patch);
    } catch (error) {
      if (controller.signal.aborted) return;
      failures.set(key, explain(error));
      update({
        [key]: undefined,
        ...(key === 'status' && { statusUnavailable: true }),
      });
    } finally {
      if (reads.get(key) === controller) reads.delete(key);
    }
  }

  function refresh(topics?: readonly EventTopic[]) {
    if (!active) return;
    if (!topics) {
      void read('status', async (signal) => ({
        status: (await api.status(signal)).status,
        statusUnavailable: false,
      }));
    }
    if (!topics || topics.includes('storage')) {
      void read('storage', async (signal) => ({
        storage: storageFigures((await api.storage(signal)).storage),
      }));
    }
    if (!topics || topics.includes('warnings')) {
      if (dismissal) warningsInvalidated = true;
      else void read('warnings', warnings.list);
    }
    if (!topics || topics.includes('config')) {
      void read('config', async (signal) => {
        const { restartRequired, pendingRestart } = await api.request(
          'GET /config',
          { signal },
        );
        return { config: { restartRequired, pendingRestart } };
      });
    }
    if (!topics || topics.includes('federation')) {
      void read('peers', async (signal) => ({
        peers: (await federation.peers(signal)).peers.length,
      }));
    }
    if (!topics || topics.includes('facade')) {
      void read('pairings', async (signal) => ({
        pairings: (await facade.status(signal)).facade.length,
      }));
    }
    if (!topics || topics.includes('facade') || topics.includes('config')) {
      void read('tls', async (signal) => ({
        tls: tlsLabels[(await facade.tlsStatus(signal)).tls.state] ?? 'Unknown',
      }));
    }
  }

  function invalidateStatus() {
    reads.get('status')?.abort();
    if (active || state.status) {
      update({ status: undefined, statusUnavailable: true });
    }
  }

  async function dismissWarning(id: AdminWarning['id']) {
    if (!active || dismissal) return;
    const controller = new AbortController();
    dismissal = controller;
    reads.get('warnings')?.abort();
    failures.delete('warnings');
    update({ warningsBusy: true });
    try {
      const next = await warnings.dismiss(id, controller.signal);
      if (!controller.signal.aborted) update(next);
    } catch (error) {
      if (!controller.signal.aborted) failures.set('warnings', explain(error));
    } finally {
      if (dismissal === controller) {
        dismissal = undefined;
        update({ warningsBusy: false });
        if (warningsInvalidated) refresh(['warnings']);
        warningsInvalidated = false;
      }
    }
  }

  function start() {
    active = true;
    refresh();
  }

  function stop() {
    active = false;
    // A dismissal already sent can finish even if the operator navigates away.
    for (const controller of reads.values()) controller.abort();
    reads.clear();
  }

  function clear() {
    stop();
    dismissal?.abort();
    dismissal = undefined;
    warningsInvalidated = false;
    failures.clear();
    state = {};
    update({});
  }

  return { start, stop, clear, refresh, invalidateStatus, dismissWarning };
}
