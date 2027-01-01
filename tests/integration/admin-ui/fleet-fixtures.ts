import { assertEquals } from '@std/assert';
import type { FacadePairing, TlsStatus } from '#root/web/src/protocol/types.ts';
import { button, contains, openBrowser, query } from './browser.ts';
import {
  type Browser,
  capture,
  checkLayout,
  closeDetails,
  confirmation,
  count,
  details,
  openDetails,
  overview,
  row,
  showOverview,
  showStatus,
  signIn,
  summary,
  table,
} from './fleet-browser.ts';

// The fixture browser has a separate profile. Keep real login and navigation;
// replace only fleet reads and never forward a simulated mutation to Home.
const asOf = Date.UTC(2027, 0, 1, 14, 31);
const first: FacadePairing = {
  id: 'north',
  node: 'edge_1',
  state: 'paired',
  revision: 2,
  incarnation: 'store-1',
  asOf,
  freshForMs: 35_000,
  link: { state: 'connected', lastContact: asOf - 3000, stale: false },
  pending: { outbound: 0, inbound: 0 },
  disk: { availableBytes: 84e9, totalBytes: 120e9, observed: asOf - 8000 },
  version: '0.2.1',
  observed: asOf - 3000,
  peers: [{ node: 'edge_2', connected: false, rosterRevision: 7 }],
  roamingDuplicateTransactions: 0,
};
const lost: FacadePairing = {
  ...first,
  id: 'south',
  node: 'edge_2',
  incarnation: 'store-2',
  revision: 3,
  link: { state: 'lost', lastContact: asOf - 720_000, stale: true },
  disk: { availableBytes: 53e9, totalBytes: 100e9, observed: asOf - 721_000 },
  observed: asOf - 720_000,
  peers: [{ node: first.node, connected: true, rosterRevision: 7 }],
  pending: { outbound: 12, inbound: 3 },
  roamingDuplicateTransactions: 4,
};
const recovered: FacadePairing = {
  ...lost,
  link: { state: 'connected', lastContact: asOf - 1000, stale: false },
  disk: { ...lost.disk!, observed: asOf - 2000 },
  observed: undefined,
  peers: undefined,
};
const history: FacadePairing = {
  id: 'retired',
  node: lost.node,
  state: 'revoked',
  revision: 1,
  asOf,
  retiredAt: asOf - 86_400_000,
};
const pending: FacadePairing = {
  id: 'west',
  node: 'edge_3',
  state: 'pending',
  revision: 4,
  asOf,
  restartRequired: true,
};
const granting: FacadePairing = {
  ...pending,
  id: 'east',
  node: 'edge_4',
  state: 'granting',
  revision: 5,
  restartRequired: false,
};
const schedule = {
  nextRenewal: asOf + 7 * 86_400_000,
  nextAttempt: null,
  caRetryAt: asOf + 60_000,
  lastSuccess: asOf - 86_400_000,
  lastError: 'rateLimited',
  uncertainOrderRetries: 0,
} as const;
const inventory = {
  active: { generation: 2, spkiSha256: 'fixture' },
  pending: null,
  rotation: 'none',
  delivery: 'acknowledged',
  leaf: {
    issue: 2,
    issuer: 'fixture',
    serial: '2',
    notBefore: asOf - 86_400_000,
    expires: asOf + 30 * 86_400_000,
    fallbackRenewal: schedule.nextRenewal,
  },
} as const;
const managed: TlsStatus = {
  role: 'home',
  mode: 'production',
  name: 'haven.example',
  state: 'rateLimited',
  help: 'https://letsencrypt.org/docs/rate-limits/',
  lan: 'waiting',
  listener: { ready: false, issue: null },
  node: first.node,
  pairing: { id: first.id, state: first.state },
  link: { ready: false, lastExchange: asOf - 5000 },
  ...schedule,
  ...inventory,
  schedule: { ...schedule, state: 'retry' },
  nodes: [
    {
      node: history.node,
      pairing: { id: history.id, state: history.state },
      inventory,
    },
    {
      node: first.node,
      pairing: { id: first.id, state: first.state },
      lastExchange: asOf - 5000,
      inventory,
    },
    {
      node: lost.node,
      pairing: { id: lost.id, state: lost.state },
      lastExchange: asOf - 720_000,
      inventory: { ...inventory, delivery: 'pending' },
      error: 'link',
    },
  ],
};

const fixtureScript = `
  window.sample = { rows: [] };
  window.writes = [];
  window.WebSocket = class extends WebSocket {
    constructor(...args) {
      super(...args);
      if (new URL(this.url).pathname === '/api/v1/events') window.eventsSocket = this;
    }
  };
  window.pingFleet = () => eventsSocket.dispatchEvent(
    new MessageEvent('message', { data: JSON.stringify({ type: 'ping' }) })
  );
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const path = new URL(input, location.href).pathname;
    if (path.startsWith('/api/v1/facade/') && init?.method === 'POST') {
      writes.push(path);
      return Response.json({code: 'unexpected_write'}, {status: 409});
    }
    const { rows, tls, hold } = sample;
    const unavailable = () => Response.json(
      {code: 'unavailable', message: 'Server unavailable'}, {status: 503}
    );
    if (path === '/api/v1/facade/tls/status') {
      if (tls === undefined) return realFetch(input, init);
      return tls ? Response.json({tls}) : unavailable();
    }
    if (path !== '/api/v1/facade/status') return realFetch(input, init);
    if (hold) {
      // Deliberately finish even after cancellation to test late replies.
      window.heldSignal = init.signal;
      await new Promise(resolve => { window.releaseFleet = resolve; });
    }
    return rows ? Response.json({facade: rows}) : unavailable();
  };
`;

async function publish(
  browser: Browser,
  rows: FacadePairing[] | null,
  tls: TlsStatus | null = managed,
) {
  await browser.evaluate(
    `sample = ${JSON.stringify({ rows, tls })}; pingFleet()`,
  );
}

async function checkLateRead(browser: Browser, logout: boolean) {
  const { click, expect, evaluate } = browser;
  await evaluate('sample = { ...sample, rows: [], hold: true }; pingFleet()');
  await expect('typeof window.releaseFleet === "function"');
  if (logout) {
    await click(query('.operator-button'));
    await expect(contains('.session-row:first-child', 'This browser'));
    await click(button('Sign out', '.session-row:first-child'));
    await expect(contains('h1', 'Admin sign-in'));
  } else {
    await click(query('nav a[href="#/users"]'));
    await expect(`!!${query('table[aria-label="User directory"]')}`);
  }
  await expect('heldSignal.aborted');
  await evaluate(`sample = { ...sample, rows: null, hold: false };
    releaseFleet(); delete window.releaseFleet;
    new Promise(resolve => requestAnimationFrame(() => resolve(true)))`);
  if (logout) {
    await signIn(browser);
    await expect(contains(summary, 'Facade status unavailable'));
    await expect(`!${query(table)}`);
  } else {
    await showStatus(browser, '2 of 2 connected at ');
    await expect(contains('.fleet .status-banner', 'Refresh failed'));
    await expect(`!!${query(row(recovered.id))}`);
  }
}

async function checkOffline(browser: Browser, output: string) {
  // Exercise the browser's connectivity events separately from a real Home
  // restart (WebSocket reconnect) and an HTTP status failure (still Live).
  await browser.evaluate(`
    Object.defineProperty(navigator, 'onLine', {value: false, configurable: true});
    dispatchEvent(new Event('offline'))`);
  await browser.expect(contains('.live-beacon', 'Offline'));
  await browser.expect(contains('.fleet .status-banner', 'Offline'));
  await browser.expect(contains(summary, '2 of 2 connected at '));
  await browser.expect(contains(`${row(first.id)} .fleet-link`, 'Unknown'));
  await browser.expect(`!${button('Retry', '.fleet .status-banner')}`);
  await capture(browser, output, 'fixture-offline');
  await browser.evaluate(
    `delete navigator.onLine; dispatchEvent(new Event('online'))`,
  );
  await browser.expect(contains('.live-beacon', 'Live'));
  await browser.expect(contains(summary, count(2)));
}

async function checkNarrow(browser: Browser, output: string) {
  const older: FacadePairing = {
    ...recovered,
    disk: null,
    version: null,
    pending: { outbound: null, inbound: 0 },
  };
  await publish(browser, [first, older]);
  await browser.expect(
    contains(`${row(older.id)} [data-label=Version]`, 'Not reported'),
  );
  await browser.expect(
    contains(`${row(older.id)} [data-label="Free disk"]`, 'Not reported'),
  );
  await browser.expect(contains(`${row(older.id)} .fleet-link`, 'Connected'));
  await capture(browser, output, 'fixture-older');
  await openDetails(browser, older.id);
  await browser.expect(contains('.fleet-replication dd', 'Not reported'));
  await browser.expect(
    contains('.fleet-replication dl > div:nth-child(2) dd', 'None pending'),
  );
  await browser.expect(contains('.fleet-report', 'edge_1: Not reported'));
  await closeDetails(browser, older.id);

  const waiting: FacadePairing = {
    ...older,
    id: 'waiting',
    node: 'very_long_facade_name_that_needs_to_wrap_without_being_truncated',
    incarnation: 'store-3',
    revision: 4,
    link: { state: 'unknown', lastContact: null, stale: false },
    pending: { outbound: null, inbound: null },
  };
  const expired: FacadePairing = {
    ...waiting,
    id: 'expired',
    node: 'edge_4',
    incarnation: 'store-4',
    revision: 5,
    link: { state: 'unknown', lastContact: asOf - 61_000, stale: true },
  };
  const fifth: FacadePairing = {
    ...lost,
    id: 'last',
    node: 'edge_5',
    incarnation: 'store-5',
    revision: 6,
  };
  await publish(browser, [waiting, first, older, expired, fifth]);
  await browser.expect(contains(summary, count(2, 5)));
  await browser.expect(contains(row(waiting.id), 'Waiting for first contact'));
  await browser.expect(contains(row(expired.id), 'Reading expired'));
  await capture(browser, output, 'fixture-five');
  for (const width of [900, 390]) {
    await browser.viewport(width, width === 900 ? 1000 : 844);
    await capture(browser, output, `fixture-${width}`);
    await checkLayout(browser, width);
    await openDetails(browser, waiting.id);
    await browser.expect(contains(`${details} h2`, waiting.node));
    await capture(browser, output, `fixture-${width}-details`);
    await checkLayout(browser, width);
    await closeDetails(browser, waiting.id, true);
  }
  await browser.viewport(1920, 1200);
}

export async function exerciseFixtures(origin: string, output: string) {
  await using browser = await openBrowser(fixtureScript);
  const { expect, click, evaluate } = browser;
  await browser.goto(origin);
  await signIn(browser);
  await expect(contains(overview, 'No paired Facades'));
  await showStatus(browser, 'No paired Facades');
  await expect(contains('.fleet', 'connect your first Facade'));
  await expect(contains('.fleet-schedule', 'Off'));
  await expect(`!${query(table)} && !${button('Rotate key', '.fleet-tls')}`);
  await capture(browser, output, 'fixture-empty');

  await evaluate(`sample.rows = ${JSON.stringify([first, lost])}; pingFleet()`);
  await expect(contains(summary, count(1)));
  await expect(contains(`${row(lost.id)} .fleet-link`, 'Lost contact'));
  await expect(contains('.fleet-schedule', 'External TLS'));
  await expect(contains('.fleet-schedule', 'Unknown'));
  await capture(browser, output, 'fixture-unmanaged');

  await publish(browser, [history, first, lost]);
  await expect(contains(summary, count(1)));
  await expect(contains('.fleet-schedule', 'Production'));
  await expect(contains('.fleet-schedule', 'Next renewal'));
  await expect(contains('.fleet-schedule', 'Retrying'));
  await expect(contains('.fleet-schedule', 'rateLimited'));
  await expect(contains('.fleet-schedule', 'Home LAN listener'));
  await capture(browser, output, 'fixture-lost');
  await openDetails(browser, first.id);
  await expect(contains('.fleet-report', 'edge_2: disconnected (r7)'));
  await expect(contains('.fleet-delivery', 'Delivered'));
  await closeDetails(browser, first.id, true);
  await browser.key('Tab', 9);
  await expect(
    `document.activeElement === ${query(`${row(lost.id)} .fleet-open`)}`,
  );
  await expect(
    `getComputedStyle(document.activeElement, '::after').outlineStyle === 'solid'`,
  );
  await capture(browser, output, 'fixture-focus');
  await browser.key('Enter', 13);
  await expect(contains(`${details} .fleet-link`, 'Lost contact'));
  await expect(contains('.fleet-report', 'edge_1: was connected (r7)'));
  await expect(contains('.fleet-report', '53 GB of 100 GB'));
  await expect(contains('.fleet-delivery', 'Delivery pending'));
  await expect(`!${contains('.fleet-delivery', 'Delivered')}`);
  await capture(browser, output, 'fixture-lost-details');

  // Reverse order while the sheet is open. The selection belongs to a grant.
  await publish(browser, [recovered, first, history]);
  await expect(contains(summary, count(2)));
  await expect(contains(`${details} .fleet-link`, 'Connected'));
  await expect(contains(details, 'Catching up'));
  await expect(contains('.fleet-report', 'edge_1: Not reported'));
  await expect(contains('.fleet-replication', 'Home to edge_2'));
  await expect(contains('.fleet-replication', 'edge_2 to Home'));
  assertEquals(
    await evaluate<string[]>(
      `Array.from(document.querySelectorAll('.fleet-replication dd'), el => el.innerText)`,
    ),
    ['12 awaiting acknowledgement', '3 awaiting application', '4'],
  );
  await capture(browser, output, 'fixture-recovered-details');
  await closeDetails(browser, recovered.id);
  await expect(contains(row(recovered.id), 'Catching up'));
  await capture(browser, output, 'fixture-recovered');

  await click(button('Rotate key', '.fleet-tls'));
  await expect(
    contains(confirmation, 'shared managed TLS key for haven.example'),
  );
  await capture(browser, output, 'fixture-rotate');
  await click(button('Cancel', confirmation));
  await expect(`!${query(confirmation)}`);
  await click(button('Pair a facade', '.facade__status'));
  const draft = '.setup-pair-sheet textarea[name=facadeCode]';
  await browser.fill(draft, 'draft');
  await publish(browser, [first, recovered, pending, granting, history]);
  await expect(contains('.fleet-pending[data-pairing=west]', 'Restart Home'));
  await expect(
    contains('.fleet-pending[data-pairing=east]', 'confirm the grant'),
  );
  await expect(`${query(draft)}?.value === 'draft'`);
  await click(button('Close', '.setup-pair-sheet'));
  await expect(contains(summary, count(2)));
  await capture(browser, output, 'fixture-pending');
  await click(button('Revoke pairing', '.fleet-pending[data-pairing=west]'));
  await expect(contains(confirmation, 'Revoke edge_3 (pairing west)'));
  await publish(browser, [first, recovered, { ...pending, id: 'new-west' }]);
  await expect(`!!${query('.fleet-pending[data-pairing="new-west"]')}`);
  await expect(contains(confirmation, 'pairing west'));
  await click(button('Revoke pairing', confirmation));
  await expect(contains('.operation-error', 'Pairing changed'));
  await click(button('Cancel', confirmation));
  await expect(`!${query(confirmation)}`);

  await publish(browser, [first, lost], null);
  await expect(contains('.fleet-tls .status-banner', 'TLS refresh failed'));
  await expect(contains(summary, count(1)));
  await expect(contains(`${row(lost.id)} .fleet-link`, 'Lost contact'));
  await expect(`!${button('Rotate key', '.fleet-tls')}`);
  await capture(browser, output, 'fixture-tls-error');
  await publish(browser, null);
  await expect(contains('.fleet .status-banner', 'Refresh failed'));
  await expect(contains('.live-beacon', 'Live'));
  await expect(contains(summary, '1 of 2 connected at '));
  await expect(
    `document.querySelectorAll('${table} tr[data-link=unknown]').length === 2`,
  );
  await expect(contains(row(lost.id), 'Lost contact at '));
  await expect(contains(row(first.id), 'Connected at '));
  await expect(`!${query('.fleet-tls .status-banner')}`);
  await capture(browser, output, 'fixture-failed');
  const dated = await evaluate<string>(
    `${query(`${summary} [aria-live]`)}.textContent`,
  );
  await showOverview(browser, dated);
  await expect(contains('.overview__notices', 'Current links are unknown'));
  await capture(browser, output, 'fixture-overview-failed');
  await showStatus(browser, dated);
  await expect(contains('.fleet .status-banner', 'Refresh failed'));
  await evaluate(`sample.rows = ${JSON.stringify([first, recovered])}; true`);
  await click(button('Retry', '.fleet .status-banner'));
  await expect(contains(summary, count(2)));
  await expect(`!${query('.fleet .status-banner')}`);
  await capture(browser, output, 'fixture-restored');
  await checkOffline(browser, output);
  await checkNarrow(browser, output);
  await publish(browser, [first, recovered]);
  await expect(contains(summary, count(2)));
  await checkLateRead(browser, false);
  await publish(browser, [first, recovered]);
  await expect(contains(summary, count(2)));
  await checkLateRead(browser, true);
  await capture(browser, output, 'fixture-unavailable');
  assertEquals(await evaluate('writes'), []);
  assertEquals(browser.renders, []);
  console.log(
    'PASS fixture states, TLS, keyboard, layout, late reads and logout',
  );
}
