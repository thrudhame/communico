import { assert, assertEquals } from '@std/assert';
import { parse } from '@std/toml';
import {
  assertSetupPortClosed,
  freeSetupPort,
  setupDomain,
  setupNode,
} from '#tests/helpers/setup-node.ts';
import {
  button,
  contains,
  openBrowser,
  query,
} from '#tests/integration/admin-ui/browser.ts';

const output = Deno.args[0];
await using home = await setupNode('home');
const setup = await home.startSetup();
const adminPort = freeSetupPort();
const admin = `http://127.0.0.1:${adminPort}`;
await using browser = await openBrowser(`(() => {
  if (location.origin !== ${JSON.stringify(setup)}) return;
  const fetchLive = window.fetch.bind(window);
  window.setupRequests = [];
  window.fetch = (request, options) => {
    const path = new URL(request, location.href).pathname;
    window.setupRequests.push(path);
    if (path === '/api/v1/setup/status' && window.setupRequests.length === 1) {
      return Promise.resolve(new Response('temporarily unavailable', { status: 503 }));
    }
    return fetchLive(request, options);
  };
})()`);

await browser.goto(setup);
await browser.expect(contains('[role="status"]', 'Could not check Communico'));
assertEquals(await browser.evaluate(`window.setupRequests`), [
  '/api/v1/setup/status',
]);
await browser.click(button('Retry connection'));
await browser.expect(contains('h1', 'Welcome to Communico'));
await browser.expect(contains('.setup-step', 'Step 1 of 4'));
await browser.capture(`${output}/setup-welcome-lighthouse.png`);
await browser.click(button('Set up Home server'));
await browser.expect(contains('h1', 'Your Matrix domain'));
await browser.fill('input[name="serverName"]', setupDomain);
await browser.expect(
  `${query('input[name="publicUrl"]')}.value === 'https://${setupDomain}'`,
);
await browser.click(button('Continue'));
await browser.expect(contains('h1', 'First admin account'));
await browser.fill('input[name="username"]', 'mira');
await browser.fill('input[name="displayName"]', 'Mira Chen');
await browser.fill('input[name="password"]', 'x');
await browser.fill('input[name="confirmation"]', 'y');
await browser.expect(contains('.setup-feedback', 'Passwords do not match.'));
await browser.fill('input[name="confirmation"]', 'x');
await browser.click(button('Review settings'));
await browser.expect(contains('h1', 'Essential settings'));
await browser.capture(`${output}/setup-home-settings.png`);
await browser.click(button('5 GiB'));
await browser.expect(`${query('#setup-cache')}.value === '5'`);
await browser.fill('input[name="adminPort"]', String(adminPort));
await browser.click(button('Finish & start server'));
await browser.expect(`location.origin === ${JSON.stringify(admin)}`);
await browser.expect(contains('h1', 'Overview'));
await browser.expect(contains('body', 'Mira Chen'));
assertEquals(
  await browser.evaluate(
    `fetch('/api/v1/status').then(r => r.json()).then(r => r.status.server)`,
  ),
  setupDomain,
);
assertEquals(
  await browser.evaluate(`document.cookie.includes('communico_admin')`),
  false,
);
const homeConfig = parse(await Deno.readTextFile(home.config));
assertEquals(homeConfig.encryption, { allowunencryptedcreation: false });
assertEquals(homeConfig.media, { cache: { maxbytes: 5 * 1024 ** 3 } });
await assertSetupPortClosed(setup);
console.log(
  'Home: wizard saved settings, Admin Overview opened with the initial cookie, setup listener closed',
);

await using facade = await setupNode('facade');
const edgeSetup = await facade.startSetup();
const linkPort = freeSetupPort();
await using edge = await openBrowser();
await edge.goto(edgeSetup);
await edge.expect(contains('.setup-step', 'Step 1 of 3'));
await edge.click(button('Set up Facade node'));
await edge.expect(contains('h1', 'Facade details'));
await edge.fill('input[name="facadeDomain"]', setupDomain);
await edge.fill('input[name="facadeUrl"]', 'https://edge.haven.example:8443');
await edge.expect(
  `document.getAnimations().every(animation => animation.playState === 'finished')`,
);
await edge.evaluate('document.activeElement.blur()');
await edge.capture(`${output}/setup-facade-buoy.png`);
await edge.fill('input[name="facadeUrl"]', `https://127.0.0.1:${linkPort}`);
await edge.fill('input[name="linkPort"]', String(linkPort));
await edge.click(
  `[...document.querySelectorAll('.setup-segments label')].find(label => label.textContent.trim() === 'Off')`,
);
await edge.click(button('Continue to pairing'));
await edge.expect(contains('h1', 'Pair with Home'));
const facadeCode = await edge.expect<string>(
  `${query('textarea[readonly]')}?.value`,
);
assert(facadeCode.startsWith('communico-facade-v1:'));
await edge.click(button('Copy code'));
await edge.expect(
  `!!(${button('Copied')} || ${button('Selected - copy manually')})`,
);

await browser.click(query('nav a[href="#/facade"]'));
await browser.expect(contains('h1', 'Facade & TLS'));
await browser.click(button('Pair a facade'));
await browser.expect(contains('dialog[open] h2', 'Pair a facade'));
await browser.expect(
  `(() => {
  const sheet = ${query('dialog[open]')};
  const panel = sheet.getBoundingClientRect();
  const code = sheet.querySelector('textarea').getBoundingClientRect();
  const warning = sheet.querySelector('.setup-warning').getBoundingClientRect();
  return code.left - panel.left >= 20 &&
    Math.abs(code.left - panel.left - (panel.right - code.right)) < 1 &&
    panel.bottom - warning.bottom >= 20;
})()`,
  'Pairing sheet has equal left and right insets and a padded footer',
);
await browser.capture(`${output}/setup-home-pair-sheet.png`);
await browser.fill('textarea[name="facadeCode"]', facadeCode);
await browser.click(button('Generate Home code'));
const pairingOutcome = await browser.expect<string>(
  `${query('dialog[open] [role="alert"]')}?.textContent || ` +
    `(${query('dialog[open] textarea[readonly]')}?.value && 'ready')`,
  'Home pairing outcome',
);
assertEquals(pairingOutcome, 'ready');
await browser.expect(
  contains('dialog[open]', 'Restart Home to start the link'),
);
const homeCode = await browser.expect<string>(
  `${query('dialog[open] textarea[readonly]')}?.value`,
);
assert(homeCode.startsWith('communico-home-v1:'));
await browser.click(button('Copy code', 'dialog[open]'));
await browser.expect(
  `!!(${button('Copied', 'dialog[open]')} || ${
    button('Selected - copy manually', 'dialog[open]')
  })`,
);
await edge.fill('textarea[name="homeCode"]', homeCode);
await edge.click(button('Complete & start facade'));
await edge.expect(contains('h1', 'Facade is live'));
await facade.process.waitLog(/facade: link\/local admin ready/);
await assertSetupPortClosed(edgeSetup);
const edgeConfig = parse(await Deno.readTextFile(facade.config));
assertEquals(edgeConfig.server, { role: 'facade', name: setupDomain });
const { pairfile, phase, replicatecredentials, allowstaleauth } = edgeConfig
  .facade as {
    pairfile: string;
    phase: string;
    replicatecredentials: boolean;
    allowstaleauth: boolean;
  };
assertEquals({ phase, replicatecredentials, allowstaleauth }, {
  phase: 'f2',
  replicatecredentials: true,
  allowstaleauth: true,
});
assertEquals((await Deno.stat(pairfile)).mode! & 0o777, 0o600);
const pairedHomeConfig = parse(await Deno.readTextFile(home.config)).facade as {
  phase: string;
  outbound: string;
};
assertEquals(pairedHomeConfig.phase, 'f2');
assertEquals(pairedHomeConfig.outbound, 'facade');

const restarted = await home.start();
await restarted.waitLog(/admin-http: listening/);
await browser.expect(
  `fetch('/api/v1/facade/status').then(r => r.json()).then(body =>
  body.facade?.some(pair => pair.node === 'edge_1' && pair.state === 'paired')
)`,
  'Home and Facade complete the real mTLS enrollment',
);
const [, port] = await facade.process.waitLog(
  /Listening on http:\/\/(?:0\.0\.0\.0|localhost|\[::\]):(\d+)/,
);
const versions = await fetch(
  `http://127.0.0.1:${port}/_matrix/client/versions`,
);
assertEquals(versions.status, 200);
assert(Array.isArray((await versions.json()).versions));
assertEquals(browser.renders, []);
assertEquals(edge.renders, []);
console.log(
  'Facade: Buoy wizard paired through Home Admin UI, setup listener closed, and headless Matrix ingress came online',
);
console.log('SETUP WIZARD E2E OK');
