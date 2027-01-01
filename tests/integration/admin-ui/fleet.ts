// Standalone after build:web and native, with the same isolated environment
// and permissions as run.sh:
// deno run --check --allow-net=127.0.0.1 --allow-env --allow-read --allow-write \
//   --allow-run=/usr/bin/chromium,"$(command -v deno)" \
//   tests/integration/admin-ui/fleet.ts "$W/log"
import { assert, assertEquals, assertNotEquals } from '@std/assert';
import {
  assertSetupPortClosed,
  freeSetupPort,
  postSetup,
  setupHomeFields,
  setupNode,
} from '#tests/helpers/setup-node.ts';
import type {
  FacadePairing,
  ReplicationProgress,
} from '#root/web/src/protocol/types.ts';
import { button, contains, openBrowser, query, waitFor } from './browser.ts';
import {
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
import { exerciseFixtures } from './fleet-fixtures.ts';

const output = Deno.args[0];
assert(output, 'Provide a proof directory');
await Deno.mkdir(output, { recursive: true });
await using home = await setupNode('home');
await using first = await setupNode('facade');
await using second = await setupNode('facade');
await using replacement = await setupNode('facade');
const setup = await home.startSetup();
const adminPort = freeSetupPort();
const origin = `http://127.0.0.1:${adminPort}`;
const created = await postSetup(setup, 'home', {
  ...setupHomeFields,
  adminPort,
});
assertEquals(created.status, 200);
await created.body?.cancel();
const cookie = created.headers.get('Set-Cookie')!.split(';')[0];
await home.process.waitLog(/admin-http: listening/);

async function admin<T>(route: string, body?: object): Promise<T> {
  const response = await fetch(`${origin}/api/v1/facade/${route}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      Origin: origin,
      Cookie: cookie,
      'Content-Type': 'application/json',
    },
    body: body && JSON.stringify(body),
  });
  assertEquals(response.status, body ? 201 : 200, route);
  return await response.json();
}

async function prepare(edge: typeof first, nodeId: string) {
  const setup = await edge.startSetup();
  const linkPort = freeSetupPort();
  const url = `https://127.0.0.1:${linkPort}`;
  const response = await postSetup(setup, 'facade/prepare', {
    serverName: setupHomeFields.serverName,
    nodeId,
    url,
    linkPort,
    acme: 'off',
  });
  assertEquals(response.status, 200);
  const { facadeCode } = await response.json();
  async function complete(homeCode: string) {
    const done = await postSetup(setup, 'facade/complete', { homeCode });
    assertEquals(done.status, 200);
    await done.body?.cancel();
    await edge.process.waitLog(/facade: link\/local admin ready/);
    await assertSetupPortClosed(setup);
  }
  return { url, facadeCode, complete };
}

async function enroll(edge: typeof first, node: string) {
  const offer = await prepare(edge, node);
  const { id, homeCode } = await admin<{ id: string; homeCode: string }>(
    'pair',
    { facadeCode: offer.facadeCode },
  );
  await offer.complete(homeCode);
  return { id, node, url: offer.url };
}

const one = await enroll(first, 'edge_1');
const two = await enroll(second, 'edge_2');

async function readFleet() {
  return (await admin<{ facade: FacadePairing[] }>('status')).facade;
}

async function waitForLink(id: string, state: 'lost' | 'connected') {
  const entry = await waitFor(
    async () => {
      const rows = await readFleet();
      const current = rows.find((row) => row.id === id);
      const connected = rows.some((row) =>
        row.id === one.id && row.link?.state === 'connected'
      );
      if (
        connected && current?.state === 'paired' &&
        current.link?.state === state
      ) {
        return current;
      }
    },
    `Home sees ${id} ${state}`,
    60_000,
  );
  assert(
    entry.incarnation && entry.link?.lastContact && entry.disk && entry.version,
  );
  console.log('Home observation:', JSON.stringify(entry));
  return { ...entry, version: entry.version, contact: entry.link.lastContact };
}

async function waitForReplication(id: string) {
  await waitFor(
    async () => {
      const { replication } = await admin<{ replication: ReplicationProgress }>(
        'replication',
      );
      return [one, { node: two.node, id }].every((binding) =>
        replication.streams.some((stream) =>
          stream.direction === 'out' && stream.peer === binding.node &&
          stream.incarnation === binding.id && stream.ready &&
          stream.applied.sequence > 0
        )
      );
    },
    'Both grants acknowledged applied records',
    60_000,
  );
}

async function liveFleet() {
  await (await home.start()).waitLog(/admin-http: listening/);
  await waitForReplication(two.id);
  const before = await waitForLink(two.id, 'connected');
  const { tls } = await admin<{ tls: { mode: string } }>('tls/status');
  assertEquals(tls.mode, 'off');
  await using browser = await openBrowser();
  const { click, expect, key } = browser;
  await browser.goto(`${origin}/`);
  await signIn(browser);
  await expect(contains(overview, count(2)));
  await showStatus(browser, count(2));
  await expect(contains('.fleet-schedule', 'Off'));
  await expect(contains('.fleet-schedule', 'Unknown'));
  await expect(`!${button('Rotate key', '.fleet-tls')}`);
  await expect(contains(`${row(two.id)} [data-label=Version]`, before.version));
  await capture(browser, output, 'live-connected');

  const frames = await browser.evaluate<number>('adminFrames.length');
  await second.process.stop();
  await assertSetupPortClosed(two.url);
  const lost = await waitForLink(two.id, 'lost');
  await expect(contains(summary, count(1)));
  await expect(contains(`${row(one.id)} .fleet-link`, 'Connected'));
  await expect(contains(`${row(two.id)} .fleet-link`, 'Lost contact'));
  await expect(contains(`${row(two.id)} [data-label="Free disk"]`, 'Last:'));
  await expect(contains(`${row(two.id)} [data-label=Version]`, 'Last:'));
  await expect(
    `adminFrames.slice(${frames}).some(frame => frame.topics?.includes('facade'))`,
  );
  await capture(browser, output, 'live-lost');
  await checkLayout(browser, 1920);
  await showOverview(browser, count(1));
  await browser.viewport(1920, 1600);
  try {
    await capture(browser, output, 'live-overview-lost');
  } finally {
    await browser.viewport(1920, 1200);
  }
  await showStatus(browser, count(1));
  await openDetails(browser, two.id);
  await expect(contains('.fleet-delivery', 'Managed TLS is off'));
  await expect(contains('.fleet-replication', 'Last known backlog'));
  await expect(contains('.fleet-report', 'Report from edge_2'));
  const peer = lost.peers?.find((entry) => entry.node === one.node);
  const report = peer
    ? `was ${
      peer.connected ? 'connected' : 'disconnected'
    } (r${peer.rosterRevision})`
    : 'Not reported';
  await expect(contains('.fleet-report', `edge_1: ${report}`));
  await capture(browser, output, 'live-lost-details');
  await checkLayout(browser, 1920);
  await closeDetails(browser, two.id, true);
  await key('Enter', 13);
  await expect(contains(`${details} .fleet-link`, 'Lost contact'));

  await (await second.start()).waitLog(/facade: link\/local admin ready/);
  const recovered = await waitForLink(two.id, 'connected');
  assertEquals(recovered.incarnation, before.incarnation);
  assert(recovered.contact > lost.contact);
  await expect(contains(summary, count(2)));
  await expect(contains(`${details} .fleet-link`, 'Connected'));
  await expect(contains(`${details} footer`, two.id));
  await capture(browser, output, 'live-recovered-details');
  await closeDetails(browser, two.id);
  await showOverview(browser, count(2));
  await showStatus(browser, count(2));
  await capture(browser, output, 'live-recovered');
  console.log('PASS live loss, open-sheet recovery, Overview and Status');

  await openDetails(browser, two.id);
  await click(button('Revoke pairing with edge_2', details));
  await expect(contains(confirmation, `Revoke edge_2 (pairing ${two.id})`));
  await capture(browser, output, 'live-confirm');
  await click(button('Cancel', confirmation));
  await expect(`!${query(confirmation)} && !!${query(details)}`);
  assertEquals(
    (await readFleet()).find((r) => r.id === two.id)?.state,
    'paired',
  );
  await click(button('Revoke pairing with edge_2', details));
  await click(button('Revoke pairing', confirmation));
  await expect(contains(summary, count(1, 1)));
  await expect(
    `!${query('dialog[open]')} && document.activeElement === ${query(summary)}`,
  );
  const history = `.fleet-history[data-pairing="${two.id}"]`;
  await expect(contains(history, 'edge_2 was revoked on'));
  await expect(`!${query(`${history} button`)} && !${query(row(two.id))}`);
  await second.process.stop();

  // Use the real pairing wizard for the replacement. Do not capture codes.
  const offer = await prepare(replacement, two.node);
  await click(button('Pair a facade', '.facade__status'));
  await browser.fill(
    '.setup-pair-sheet textarea[name=facadeCode]',
    offer.facadeCode,
  );
  await click(button('Generate Home code', '.setup-pair-sheet'));
  const homeCode = await expect<string>(
    `${query('.setup-pair-sheet textarea[readonly]')}?.value`,
    'Generated Home enrollment code',
  );
  await click(button('Close', '.setup-pair-sheet'));
  await expect(`!${query('.setup-pair-sheet')}`);
  const next = (await readFleet()).find((r) =>
    r.node === two.node && r.state !== 'revoked'
  );
  assert(next && next.state === 'pending');
  assertNotEquals(next.id, two.id);
  assert(
    !next.link && !next.disk && !next.peers && !next.pending && !next.version,
  );
  await expect(contains(`.fleet-pending[data-pairing="${next.id}"]`, 'edge_2'));
  await expect(contains(history, two.id));
  await capture(browser, output, 'live-pending');
  await offer.complete(homeCode);

  await home.process.stop();
  await expect(contains('.fleet .status-banner', 'Reconnecting'));
  await expect(contains(`${row(one.id)} .fleet-link`, 'Unknown'));
  await capture(browser, output, 'live-reconnecting');
  await (await home.start()).waitLog(/admin-http: listening/);
  await waitForReplication(next.id);
  const after = await waitForLink(next.id, 'connected');
  assertNotEquals(after.incarnation, before.incarnation);
  if (peer) {
    for (const report of after.peers ?? []) {
      assert(report.rosterRevision > peer.rosterRevision);
    }
  }
  const retired = (await readFleet()).find((r) => r.id === two.id);
  assert(retired?.state === 'revoked' && retired.retiredAt);
  assert(!retired.link && !retired.pending && !retired.peers && !retired.disk);
  await waitFor(
    () => browser.evaluate<boolean>(contains('.live-beacon', 'Live')),
    'Browser reconnected after Home restart',
    60_000,
  );
  await expect(contains(summary, count(2)));
  await expect(contains(`${row(next.id)} .fleet-link`, 'Connected'));
  await expect(contains(history, two.id));
  await expect(`!${query(row(two.id))} && !${query('.fleet-pending')}`);
  await capture(browser, output, 'live-replaced');
  await openDetails(browser, next.id);
  await expect(contains(`${details} footer`, next.id));
  await expect(`!${contains(details, two.id)}`);
  if (peer) {
    await expect(`!${contains('.fleet-report', `(r${peer.rosterRevision})`)}`);
  }
  await closeDetails(browser, next.id);
  await click(button('Replication', '.facade'));
  await expect(`!!${query('table[aria-label="Replication streams"]')}`);
  await click(button('Conflicts', '.facade'));
  await expect(`!!${query('.facade input[name=localpart]')}`);
  await click(button('Status', '.facade'));
  await expect(contains(summary, count(2)));
  await expect(`document.querySelectorAll('${table} tbody tr').length === 2`);
  assertEquals(browser.renders, []);
  console.log('PASS live revoke, same-name replacement, reconnect and tabs');
}

await liveFleet();
await exerciseFixtures(origin, output);
