import { assert, assertEquals } from '@std/assert';
import { parse } from '@std/toml';
import type { BackupStatus } from '#root/web/src/protocol/types.ts';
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
  waitFor,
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

async function submitWhileLocked(
  page: Awaited<ReturnType<typeof openBrowser>>,
  label: string,
  action: string,
) {
  // Hold the actual request so the check cannot race a fast local server.
  const path = JSON.stringify(`/api/v1/setup/${action}`);
  await page.evaluate(`(() => {
    const live = window.fetch;
    window.fetch = (request, options) => {
      const url = new URL(request, location.href);
      if (url.pathname !== ${path}) return live(request, options);
      window.fetch = live;
      return new Promise(resolve => {
        window.releaseSetup = () => {
          delete window.releaseSetup;
          resolve(live(request, options));
        };
      });
    };
  })()`);
  await page.click(button(label));
  await page.expect(
    `!!window.releaseSetup && !!${query('form[aria-busy=true]')}`,
    `${action}: submission in progress`,
  );
  try {
    assertEquals(
      await page.evaluate(`(() => {
        const fields = document.querySelector('form').querySelectorAll(
          'input, select, textarea:not([readonly]), .setup-tiers button'
        );
        return fields.length > 0 && [...fields].every(el => el.matches(':disabled'));
      })()`),
      true,
      `${action}: editable setup controls are disabled during submission`,
    );
    if (action === 'facade/complete') {
      assert(await page.evaluate(`!!${query('.setup-copy:enabled')}`));
    }
  } finally {
    await page.evaluate('window.releaseSetup()');
  }
}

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
await browser.expect(contains('h1', 'Ready to start Home'));
await browser.expect(contains('body', `@mira:${setupDomain}`));
await browser.expect(
  contains('details:not([open]) summary', 'Advanced settings'),
);
await browser.capture(`${output}/setup-home-settings.png`);
await browser.click(query('details summary'));
await browser.click(button('5 GiB'));
await browser.expect(`${query('#setup-cache')}.value === '5'`);
await browser.fill('input[name="adminPort"]', '65536');
await browser.click(query('details summary'));
await browser.click(button('Finish & start server'));
await browser.expect(
  `!!${query('details[open] input[name=adminPort]:invalid')}`,
);
await browser.fill('input[name="adminPort"]', String(adminPort));
await browser.click(query('details summary'));
await browser.expect(contains('body', `:${adminPort}`));
await submitWhileLocked(browser, 'Finish & start server', 'home');
await waitFor(
  () =>
    browser.evaluate<boolean>(`location.origin === ${JSON.stringify(admin)}`),
  'Home starts and navigates to the configured Admin listener',
  60_000,
);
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

async function checkRecommendedLayout(provider: string) {
  await browser.expect(
    `(() => {
      const sheet = document.querySelector('dialog[open]');
      const submit = sheet?.querySelector('button[type=submit]');
      if (!submit || submit.textContent.trim() !== 'Enable automatic backups') return false;
      const rect = sheet.getBoundingClientRect();
      const controls = sheet.querySelectorAll('h2, input, select, summary, button');
      // Chromium can report layout boxes for fields inside closed details.
      const recommended = [...controls].filter(el =>
        el.matches('summary') || !el.closest('details:not([open])'));
      return submit.checkVisibility() && sheet.scrollWidth <= sheet.clientWidth &&
        sheet.scrollHeight <= sheet.clientHeight &&
        recommended.every(el => {
          const box = el.getBoundingClientRect();
          return el.checkVisibility() && box.left >= rect.left && box.right <= rect.right &&
            box.top >= rect.top && box.bottom <= rect.bottom;
        });
    })()`,
    `${provider}: the recommended form and action fit together on desktop`,
  );
}

async function checkBucketPicker(
  page: Awaited<ReturnType<typeof openBrowser>>,
  mode: 'backup' | 'restore',
) {
  const picker = mode === 'backup'
    ? 'select[name=kind]'
    : 'select[name=restoreKind]';
  const path = mode === 'backup'
    ? '/api/v1/backups/b2/buckets'
    : '/api/v1/setup/restore/b2/buckets';
  // Stub only the provider exchange. No live account is required and the
  // local destination created below still exercises the real writer.
  await page.evaluate(`(() => {
    const live = window.fetch;
    window.fetch = (request, options) => {
      const url = new URL(request, location.href);
      if (url.pathname !== ${
    JSON.stringify(path)
  }) return live(request, options);
      window.fetch = live;
      const {applicationKeyId, applicationKey} = JSON.parse(options.body);
      const code = new Headers(options.headers).get('X-Communico-Recovery-Code');
      if (options.method !== 'POST' || applicationKeyId !== 'sample-id' ||
        applicationKey !== 'sample-key' ||
        code !== (document.querySelector('[name=recoveryCode]')?.value ?? null)) {
        return Promise.resolve(new Response(null, {status: 400}));
      }
      return Promise.resolve(Response.json({
        endpoint: 'https://s3.us-west-004.backblazeb2.com',
        region: 'us-west-004', buckets: ['haven-backups'], namePrefix: 'haven/'
      }));
    };
  })()`);
  const select = query(picker);
  await page.expect(`!!${select}`);
  const index = await page.evaluate<number>(
    `[...${select}.options].findIndex(option => option.textContent.includes('Backblaze B2'))`,
  );
  assert(index > 0);
  await page.evaluate(`${select}.focus()`);
  await page.key('Home', 36);
  for (let i = 0; i < index; ++i) await page.key('ArrowDown', 40);
  await page.fill('input[name=applicationKeyId]', 'sample-id');
  await page.fill('input[name=applicationKey]', 'sample-key');
  await page.click(button('Find buckets'));
  const bucket = query('option[value="haven-backups"]');
  await page.expect(`!!${bucket}`);
  await page.expect(`${query('input[name=prefix]')}?.value === 'haven/'`);
  await page.evaluate(`${query('select[name=bucket]')}.focus()`);
  await page.key('End', 35);
  await page.expect(`${bucket}.selected`);
  if (mode === 'backup') {
    await checkRecommendedLayout('Backblaze B2');
    await page.capture(`${output}/setup-b2-bucket.png`);
  }
  await page.fill('input[name=applicationKey]', 'another-key');
  await page.expect(`!${bucket}`);
  await page.evaluate(`${select}.focus()`);
  await page.key('Home', 36);
  await page.expect(`${select}.value === 'local'`);
  await page.expect(`!${query('input[name=applicationKey]')}`);
}

function backupStatus() {
  return browser.evaluate<BackupStatus>(
    `fetch('/api/v1/backups/status').then(r => r.json())`,
  );
}

async function checkBackupAndRecovery() {
  const downloads = `${home.dir}/downloads`;
  const repository = `${home.dir}/repository`;
  await Deno.mkdir(downloads);
  await Deno.mkdir(repository);
  await browser.allowDownloads(downloads);
  await browser.expect(contains('body', 'Protect your Home server'));
  await browser.expect(contains('.live-beacon', 'Live'));
  await browser.capture(`${output}/setup-checklist.png`);
  await browser.click(query('main a[href="#/backups"]'));
  await browser.click(button('Create recovery kit'));
  const kit = `${downloads}/communico-recovery-kit.txt`;
  await waitFor(async () => {
    try {
      return (await Deno.stat(kit)).size > 0;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }, 'the recovery kit was saved to disk');
  await browser.chooseFile('dialog[open] input[type=file]', kit);
  await browser.expect(`!${query('dialog[open]')}`);
  await browser.expect(contains('body', 'Recovery kit confirmed'));
  await browser.click(button('Add destination'));
  await checkRecommendedLayout('Local path');
  await browser.capture(`${output}/setup-destination.png`);
  await checkBucketPicker(browser, 'backup');
  // A repository overlapping the live store must fail writer verification.
  await browser.fill('dialog[open] input[name=root]', `${home.dir}/store`);
  await browser.click(button('Enable automatic backups'));
  await browser.expect(
    contains('dialog[open] [role=alert]', 'writer check failed'),
  );
  assertEquals((await backupStatus()).destinations, []);
  await browser.fill('dialog[open] input[name=root]', repository);
  await browser.click(button('Enable automatic backups'));
  await browser.expect(`!${query('dialog[open]')}`);
  await browser.click(query('nav a[aria-label="Overview"]'));
  const protectedCut = await waitFor(
    () =>
      browser.evaluate<string>(
        `${query('.overview time[datetime]')}?.dateTime`,
      ),
    'Overview shows the first verified automatic backup without reloading',
    120_000,
  );
  const status = await backupStatus();
  assertEquals(status.destinations.length, 1);
  const [destination] = status.destinations;
  const { runtime, schedule, retention } = destination;
  assertEquals(runtime.lastError, null);
  assert(destination.enabled && schedule.enabled);
  assertEquals(schedule.rule, { kind: 'interval', intervalMinutes: 15 });
  assertEquals(
    [
      retention.recent,
      retention.hourly,
      retention.daily,
      retention.weekly,
      retention.monthly,
    ],
    [10, 0, 7, 4, 6],
  );
  assertEquals(status.catalog.length, 1);
  const [point] = status.catalog;
  const { pointId } = point;
  assertEquals(protectedCut, point.cutAt);
  assertEquals(point.kind, 'automatic');
  assertEquals(point.destinationId, destination.id);
  assertEquals(point.epoch, status.anchor?.epoch);
  assertEquals(pointId, runtime.lastProtectedPointId);
  assertEquals(pointId, runtime.lastReceipt?.pointId);
  assert(point.storageCheckedAt);
  await browser.expect(contains('body', 'Only on this machine'));
  await browser.capture(`${output}/setup-backup-health.png`);

  await using replacement = await setupNode('home');
  const url = await replacement.startSetup();
  const [, code] = await replacement.process.waitLog(
    /setup: recovery bootstrap code: (\S+)/,
  );
  await using restore = await openBrowser();
  await restore.goto(url);
  await restore.click(
    `[...document.querySelectorAll('.setup-choice')].find(el => el.innerText.includes('Restore from backup'))`,
  );
  await restore.click(button('Restore from backup'));
  const picker = 'input[type=file][name=recoveryKit]';
  await restore.expect(`${query(picker)}?.accept.includes('.txt')`);
  await restore.expect(`${query(picker)}.accept.includes('.json')`);
  await restore.chooseFile(picker, kit);
  await restore.expect(contains('body', 'communico-recovery-kit.txt'));
  await restore.fill('input[name=recoveryCode]', code);
  await checkBucketPicker(restore, 'restore');
  await restore.fill('input[placeholder="/mnt/backups/communico"]', repository);
  await submitWhileLocked(restore, 'Inspect backup', 'restore/inspect');
  const pointSelect = query('select[name=pointId]');
  await restore.expect(`${pointSelect}?.value === ${JSON.stringify(pointId)}`);
  assertEquals(await restore.evaluate(`${pointSelect}.title`), pointId);
  assertEquals(
    await restore.evaluate(`${pointSelect}.selectedOptions[0].text`),
    pointId,
  );
  await restore.expect(contains('body', 'Admin sign-in'));
  await restore.expect(`${query('button[type=submit]')}.disabled`);
  assertEquals(point.counts.accounts, 1);
  await restore.expect(
    `[...document.querySelectorAll('.setup-restore-summary > div')].some(row =>
      row.querySelector('dt')?.textContent === 'Account databases' &&
      row.querySelector('dd')?.textContent === '1')`,
  );
  await restore.expect(
    `[...document.querySelectorAll('.setup-field')].some(field =>
      field.querySelector('strong')?.textContent === 'Configuration categories' &&
      field.querySelector('small')?.textContent === 'store')`,
  );
  await restore.capture(`${output}/setup-restore-preview.png`);
  const fenced = `[...document.querySelectorAll('.setup-toggle')].find(
    label => label.textContent.includes('I confirm the old server')
  )?.querySelector('input')`;
  await restore.fill('textarea', `@mira:${setupDomain}`);
  await restore.click(fenced);
  await restore.expect(`${fenced}.checked`);
  await restore.click(button('Back'));
  await restore.click(button('Inspect backup'));
  await restore.expect(
    contains('.setup-restore-meta', 'Verified recovery point'),
  );
  await restore.expect(`${fenced} && !${fenced}.checked`);
  await restore.expect(
    `[...document.querySelectorAll('.setup-toggle')].some(label =>
      label.textContent.includes('I reviewed the Matrix identity') &&
      label.querySelector('input:required:not(:checked)'))`,
  );
  await restore.expect(`${query('button[type=submit]')}.disabled`);
  assertEquals(
    await restore.evaluate(`${query('textarea')}.value`),
    `@mira:${setupDomain}`,
  );
  assertEquals(restore.renders, []);
  console.log(
    'Home: downloaded kit confirmed, automatic backup checked, identical point inspected on fresh setup',
  );
}

await checkBackupAndRecovery();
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
await submitWhileLocked(edge, 'Continue to pairing', 'facade/prepare');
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
await submitWhileLocked(edge, 'Complete & start facade', 'facade/complete');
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
