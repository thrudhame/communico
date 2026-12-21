import type { ConflictSelector, TlsStatus } from '../protocol/types.ts';
import type { AdminApi } from './api.ts';

export const tlsStateLabels: Record<TlsStatus['state'], string> = {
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

export function createFacadeClient(api: AdminApi) {
  function status(signal?: AbortSignal) {
    return api.request('GET /facade/status', { signal });
  }

  function replication(scopes?: readonly string[], signal?: AbortSignal) {
    return api.request('GET /facade/replication', {
      query: { scopes: scopes?.length ? scopes.join(',') : undefined },
      signal,
    });
  }

  function conflicts(query: ConflictSelector, signal?: AbortSignal) {
    return api.request('GET /facade/conflicts', { query, signal });
  }

  function revoke(pairing: string, signal?: AbortSignal) {
    return api.request('POST /facade/revoke', { body: { pairing }, signal });
  }

  function pair(facadeCode: string, signal?: AbortSignal) {
    return api.request('POST /facade/pair', { body: { facadeCode }, signal });
  }

  function tlsStatus(signal?: AbortSignal) {
    return api.request('GET /facade/tls/status', { signal });
  }

  function rotateTls(signal?: AbortSignal) {
    return api.request('POST /facade/tls/rotate', { signal });
  }

  return { status, replication, conflicts, revoke, pair, tlsStatus, rotateTls };
}
