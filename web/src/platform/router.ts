import {
  type AdminPage,
  adminPages,
  type AdminRoute,
} from '../client/navigation.ts';

export function parseAdminHash(hash: string): AdminRoute {
  const [path, search] = hash.replace(/^#\//, '').split('?', 2);
  const page = adminPages.find((page) => page === path) ?? 'overview';
  const section = page === 'settings' &&
    new URLSearchParams(search).get('section');
  return section ? { page, section } : { page };
}

export function routeHref(page: AdminPage, section?: string): string {
  const query = page === 'settings' && section
    ? `?${new URLSearchParams({ section })}`
    : '';
  return `#/${page}${query}`;
}

export function watchAdminHash(
  onRoute: (route: AdminRoute) => void,
  browser: Pick<
    Window,
    'location' | 'addEventListener' | 'removeEventListener'
  > = window,
) {
  function readRoute() {
    onRoute(parseAdminHash(browser.location.hash));
  }
  browser.addEventListener('hashchange', readRoute);
  readRoute();
  return function unwatch() {
    browser.removeEventListener('hashchange', readRoute);
  };
}
