import type { AdminApi } from './api.ts';

export function createWarningsClient(api: AdminApi) {
  function list(signal?: AbortSignal) {
    return api.request('GET /warnings', { signal });
  }

  async function dismiss(id: string, signal?: AbortSignal) {
    await api.request('POST /warnings/:id/dismiss', { params: { id }, signal });
    // Dismissal is per occurrence; only a fresh list can tell whether the
    // warning is still active (for example, after a concurrent config reload).
    return await list(signal);
  }

  return { list, dismiss };
}
