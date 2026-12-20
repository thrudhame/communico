import {
  type AdminPage,
  adminPages,
  type AdminRoute,
} from '../client/navigation.ts';

export function parseAdminHash(hash: string): AdminRoute {
  const [path, search] = hash.replace(/^#\//, '').split('?', 2);
  const page = adminPages.find((page) => page === path) ?? 'overview';
  if (page !== 'settings') return { page };
  const params = new URLSearchParams(search);
  const section = params.get('section');
  return {
    page,
    ...(section && { section }),
    ...(params.get('filter') === 'pending' && { filter: 'pending' }),
  };
}

export function routeHref(
  page: AdminPage,
  section?: string,
  filter?: AdminRoute['filter'],
): string {
  const params = new URLSearchParams();
  if (page === 'settings') {
    if (section) params.set('section', section);
    if (filter) params.set('filter', filter);
  }
  const query = params.size ? `?${params}` : '';
  return `#/${page}${query}`;
}

export function navigateAdmin(route: AdminRoute) {
  globalThis.location.hash = routeHref(route.page, route.section, route.filter);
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
