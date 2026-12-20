import type { AdminFetch } from '../client/api.ts';

/** Resolve an API path next to the SPA, including behind a proxy subpath. */
export function adminUrl(path: string, page: string): URL {
  return new URL(`.${path}`, page);
}

export const browserAdminFetch: AdminFetch = function fetchAdmin(path, init) {
  return fetch(adminUrl(path, location.href), init);
};
