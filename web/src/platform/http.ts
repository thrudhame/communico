import type { AdminFetch } from '../client/api.ts';

/** Resolve an API path next to the SPA, including behind a proxy subpath. */
export function adminUrl(path: string, page: string): URL {
  return new URL(`.${path}`, page);
}

export const browserAdminFetch: AdminFetch = function fetchAdmin(path, init) {
  return fetch(adminUrl(path, location.href), init);
};

export async function waitForLiveAdmin(page: string, signal: AbortSignal) {
  const deadline = AbortSignal.timeout(45_000);
  const wait = AbortSignal.any([signal, deadline]);
  while (!wait.aborted) {
    const response = await fetch(adminUrl('/api/v1/setup/status', page), {
      credentials: 'omit',
      signal: AbortSignal.any([wait, AbortSignal.timeout(1500)]),
    }).catch(() => null);
    if (response?.ok) {
      const status = await response.json().catch(() => null);
      if (status?.setupRequired === false) return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 350));
  }
  wait.throwIfAborted();
}
