import type { ReportsQuery } from '../protocol/types.ts';
import type { AdminApi } from './api.ts';

export function createRoomsClient(api: AdminApi) {
  function list(purgeable?: boolean, signal?: AbortSignal) {
    return api.request('GET /rooms', { query: { purgeable }, signal });
  }

  function drop(roomId: string, signal?: AbortSignal) {
    return api.request('POST /rooms/:roomId/drop', {
      params: { roomId },
      signal,
    });
  }

  // The server subtracts olderThanMs from its current time.
  function purge(olderThanMs?: number | null, signal?: AbortSignal) {
    return api.request('POST /rooms/purge', { body: { olderThanMs }, signal });
  }

  function reports(query?: ReportsQuery, signal?: AbortSignal) {
    return api.request('GET /reports', { query, signal });
  }

  function resolveReport(id: number, resolution: string, signal?: AbortSignal) {
    return api.request('POST /reports/:id/resolve', {
      params: { id },
      body: { resolution },
      signal,
    });
  }

  return { list, drop, purge, reports, resolveReport };
}
