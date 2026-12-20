import type { ConflictSelector } from '../protocol/types.ts';
import type { AdminApi } from './api.ts';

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

  function tlsStatus(signal?: AbortSignal) {
    return api.request('GET /facade/tls/status', { signal });
  }

  function rotateTls(signal?: AbortSignal) {
    return api.request('POST /facade/tls/rotate', { signal });
  }

  return { status, replication, conflicts, revoke, tlsStatus, rotateTls };
}
