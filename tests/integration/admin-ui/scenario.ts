import { assert, assertEquals } from '@std/assert';
import { parse } from '@std/toml';
import {
  configTestName,
  openConfigServer,
} from '#tests/helpers/config-server.ts';
import type { ReportsPage, Room } from '#root/web/src/protocol/types.ts';
import {
  button,
  contains,
  openBrowser,
  query,
  row,
  waitFor,
} from './browser.ts';

const output = Deno.args[0];
const password = 'admin-ui-fixture-password';
const id = (localpart: string) => `@${localpart}:${configTestName}`;
const settingsRow = (key: string) => `[data-setting="${key}"]`;
const visibleDialog = 'dialog[open]:modal:not(.user-details)';
const federationPeers = 'table[aria-label="Federation peers"]';
const federationBlocks = 'table[aria-label="Federation blocks"]';
const directory = 'table[aria-label="User directory"]';
const roomsTable = 'table[aria-label="Rooms"]';

await using server = await openConfigServer({
  admin: true,
  env: { COMMUNICO_MEDIA_MAXBYTES: '52428800' },
});
const address = server.admin;
assert(address !== null && address.startsWith('http://127.0.0.1:'));
const origin: string = address;

async function request<T>(
  url: string,
  status: number,
  method = 'GET',
  body?: unknown,
  headers?: Record<string, string>,
): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: {
      ...headers,
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assertEquals(response.status, status, `${method} ${url}: ${text}`);
  return JSON.parse(text);
}

function matrix<T>(
  path: string,
  method: string,
  fields?: unknown,
  token?: string,
  status = 200,
) {
  return request<T>(
    `${server.matrix}/_matrix/client/v3/${path}`,
    status,
    method,
    fields,
    token ? { Authorization: `Bearer ${token}` } : undefined,
  );
}

async function register(username: string, displayName: string) {
  const body = { username, password };
  const { session } = await matrix<{ session: string }>(
    'register',
    'POST',
    body,
    undefined,
    401,
  );
  const result = await matrix<{ access_token: string }>(
    'register',
    'POST',
    { ...body, auth: { type: 'm.login.dummy', session } },
  );
  await matrix(
    `profile/${encodeURIComponent(id(username))}/displayname`,
    'PUT',
    {
      displayname: displayName,
    },
    result.access_token,
  );
  return result.access_token;
}

function loginDevice(
  username: string,
  device: string,
  label: string,
  secret = password,
) {
  return matrix<{ access_token: string }>('login', 'POST', {
    type: 'm.login.password',
    identifier: { type: 'm.id.user', user: username },
    password: secret,
    device_id: device,
    initial_device_display_name: label,
  });
}

const operator = await register('alice', 'Mira Chen');
await register('bob', 'Jonah Ross');
await register('inez', 'Inez Park');
await register('sam', 'Sam Lee');
await register('theo', 'Theo Bell');
const badOrigin = await request<{ code: string }>(
  `${origin}/api/v1/session`,
  403,
  'POST',
  {
    username: 'alice',
    password,
    use: 'cookie',
  },
  { Origin: 'http://untrusted.example' },
);
assertEquals(badOrigin.code, 'origin_not_allowed');
const { token } = await request<{ token: string }>(
  `${origin}/api/v1/session`,
  201,
  'POST',
  {
    username: 'bob',
    password,
    use: 'bearer',
  },
  { Origin: origin },
);

function admin<T>(path: string, method = 'GET', body?: unknown, status = 200) {
  return request<T>(`${origin}/api/v1/${path}`, status, method, body, {
    Authorization: `Bearer ${token}`,
    Origin: origin,
  });
}

const seedPeers = [
  ['bay.example', 'Family'],
  ['dune.example', 'Workshop'],
  ['fir.example', 'Home'],
  ['isle.example', 'Studio'],
  ['kelp.example', 'Neighbors'],
  ['tide.example', 'Friends'],
];
for (const [name, note] of seedPeers) {
  await admin('federation/peers', 'POST', {
    name,
    note,
    trust: 'ca',
    port: 8448,
  }, 201);
}

await using browser = await openBrowser();
const { click, fill, expect, evaluate, key } = browser;

async function nav(path: string, title: string) {
  await click(query(`nav a[href="#/${path}"]`));
  await expect(contains('h1', title));
}

async function dialog(title: string) {
  const selector = title === 'User details'
    ? '.user-details[open]:modal'
    : visibleDialog;
  await expect(contains(`${selector} h2`, title));
}

function submit(label: string) {
  return click(button(label, visibleDialog));
}

async function chooseOption(label: string, value: string) {
  const select = query(`select[aria-label="${label}"]`);
  await expect(`!!${select}`);
  const index = await evaluate<number>(
    `[...${select}.options].findIndex(option => option.value === ${
      JSON.stringify(value)
    })`,
  );
  assert(index >= 0);
  await evaluate(`${select}.focus()`);
  await key('Home', 36);
  for (let step = 0; step < index; step++) await key('ArrowDown', 40);
  await expect(`${select}.value === ${JSON.stringify(value)}`);
}

async function geometry(selects = false) {
  const measurements = await evaluate<{
    sides: { name: string; inline: number; block: number; padding: number }[];
    chevrons: number[][];
  }>(`(() => {
    const px = value => Number.parseFloat(value);
    const sides = [...document.querySelectorAll('.pill, .button:not(.icon-button), .nav-row')]
      .filter(el => el.getBoundingClientRect().width && el.innerText.trim())
      .map(el => {
        const box = el.getBoundingClientRect(), css = getComputedStyle(el);
        const range = document.createRange();
        range.selectNodeContents(el);
        const contents = range.getBoundingClientRect();
        const left = contents.left - box.left, right = box.right - contents.right;
        const top = contents.top - box.top, bottom = box.bottom - contents.bottom;
        return {
          name: el.textContent.trim(),
          inline: el.matches('.nav-row') ? Math.abs(px(css.paddingLeft) - px(css.paddingRight)) : Math.abs(left - right),
          block: Math.abs(top - bottom),
          padding: Math.min(left, right),
        };
      });
    const chevrons = [...document.querySelectorAll('.select__chevron')].map(slot => {
      const box = slot.getBoundingClientRect(), icon = slot.firstElementChild.getBoundingClientRect();
      return [box.width, box.height, icon.left - box.left, box.right - icon.right, icon.top - box.top, box.bottom - icon.bottom];
    });
    return { sides, chevrons };
  })()`);
  assert(measurements.sides.length >= 8);
  if (selects) assert(measurements.chevrons.length > 0);
  for (const { name, inline, block, padding } of measurements.sides) {
    assert(
      inline <= 1 && block <= 1 && padding > 0,
      `Padding ${name}: ${inline} / ${block} / ${padding}`,
    );
  }
  for (const [width, height, ...spaces] of measurements.chevrons) {
    assert(width > 0 && Math.abs(width - height) <= 1);
    assert(
      Math.max(...spaces) - Math.min(...spaces) <= 1,
      `Chevron: ${spaces}`,
    );
  }
  console.log(
    `PASS geometry: ${measurements.chevrons.length} square chevron slots, ${measurements.sides.length} symmetric controls`,
  );
}

async function rowMenuGeometry(table: string) {
  const differences = await evaluate<number[]>(
    `[...document.querySelectorAll(${
      JSON.stringify(`${table} summary`)
    })].map(menu => {
    const row = menu.closest('tr').getBoundingClientRect();
    const control = menu.getBoundingClientRect();
    return Math.abs((row.top + row.bottom) / 2 - (control.top + control.bottom) / 2);
  })`,
  );
  assert(
    differences.length > 0 && differences.every((gap) => gap <= 1),
    `Row menu center offsets: ${differences}`,
  );
  console.log(`PASS geometry: ${differences.length} row menus centered`);
}

await browser.goto(`${origin}/`);
await fill('.sign-in input[name=username]', 'alice');
await fill('.sign-in input[name=password]', password);
await expect(contains('.sign-in', configTestName));
await expect(contains('.sign-in__form', `:${configTestName}`));
const passwordField = query('.sign-in input[name=password]');
await expect(`${passwordField}.type === 'password'`);
await browser.capture(`${output}/admin-sign-in.png`);
await click(button('Show', '.sign-in'));
await expect(`${passwordField}.type === 'text'`);
await click(button('Hide', '.sign-in'));
await expect(`${passwordField}.type === 'password'`);
await click(button('Sign in', '.sign-in'));
await expect(contains('.live-beacon', 'Live'));
const session = await evaluate<{ user: { userId: string } }>(
  "fetch('/api/v1/session').then(r => r.json())",
);
assertEquals(session.user.userId, id('alice'));
assertEquals(
  await evaluate("document.cookie.includes('communico_admin_session')"),
  false,
);
await expect(contains('.overview-hero', 'Server online'));
await expect(
  `${query('.overview-hero img')}.complete && ${
    query('.overview-hero img')
  }.naturalWidth > 0`,
);
await expect("document.querySelectorAll('.storage-meter').length === 2");
await expect(contains('.overview__connections', '6 peers'));
await expect(contains('.overview__connections', 'No paired Facades'));
await expect(contains('.overview__connections', 'Off'));
await expect(contains('.overview__notices', 'Media cache has no size limit'));
await browser.capture(`${output}/overview.png`);
await click(query('button[aria-label="Dismiss media cache warning"]'));
await expect(
  `!${contains('.overview__notices', 'Media cache has no size limit')}`,
);
assertEquals(await evaluate("fetch('/api/v1/warnings').then(r => r.json())"), {
  warnings: [],
});
console.log(
  'PASS cookie sign-in, rejected foreign Origin, overview artwork, storage, connections and persisted warning dismissal',
);

async function checkAdminSessions() {
  await using other = await openBrowser();
  async function signInWithMatrixId() {
    await other.fill('.sign-in input[name=username]', id('alice'));
    await other.fill('.sign-in input[name=password]', password);
    await other.click(button('Sign in', '.sign-in'));
    await other.expect(contains('.overview-hero', 'Server online'));
  }
  await other.goto(origin);
  await signInWithMatrixId();
  await other.click(query('.operator-button'));
  await other.expect(contains('.session-row:first-child', 'This browser'));
  await other.click(button('Sign out', '.session-row:first-child'));
  await other.expect(contains('h1', 'Admin sign-in'));
  await other.expect(`fetch('/api/v1/status').then(r => r.status === 401)`);
  await expect(`fetch('/api/v1/status').then(r => r.ok)`);
  await signInWithMatrixId();
  await click(query('.operator-button'));
  await dialog('Admin sessions');
  await expect(`document.querySelectorAll('.session-row').length === 2`);
  await expect(contains('.session-row:first-child', 'This browser'));
  await expect(`Array.from(document.querySelectorAll('.session-row')).every(
    row => row.innerText.includes('Last used') && row.innerText.includes('Expires')
  )`);
  const labels = await evaluate<number[][]>(
    `[...document.querySelectorAll('.session-row__details > span')].map(label =>
      [label.clientWidth, label.clientHeight, label.scrollWidth])`,
  );
  assertEquals(labels.length, 2);
  for (const [width, height, scrollWidth] of labels) {
    assert(
      width > 0 && height > 0 && scrollWidth <= width,
      `Session label: ${width} x ${height}, scroll width ${scrollWidth}`,
    );
  }
  await browser.capture(`${output}/admin-sessions.png`);
  await click(query('.session-row:last-child button'));
  await click(button('Cancel', '.confirm-dialog__actions'));
  await expect(`!${query('.confirm-dialog__actions')}`);
  await other.expect(`fetch('/api/v1/status').then(r => r.ok)`);
  await click(query('.session-row:last-child button'));
  await click(query('.confirm-dialog__actions button:last-child'));
  await expect(`document.querySelectorAll('.session-row').length === 1`);
  await other.expect(`fetch('/api/v1/status').then(r => r.status === 401)`);
  await other.expect(contains('h1', 'Admin sign-in'));
  assertEquals(other.renders, []);
  await expect(`fetch('/api/v1/status').then(r => r.ok)`);
  await click(query('button[aria-label="Close Admin sessions"]'));
  await expect(`!${query('dialog[open]')}`);
  console.log(
    'PASS full Matrix ID sign-in, current sign-out and other-session revocation',
  );
}

await checkAdminSessions();
await nav('settings', 'Settings');
await chooseOption('Section', 'media');
const cache = `${settingsRow('media.cache.maxbytes')} input`;
const workers = `${settingsRow('media.thumbnailworkers')} input`;
const mediaRoot = `${settingsRow('media.root')} input`;
await expect(
  contains(settingsRow('media.maxbytes'), 'COMMUNICO_MEDIA_MAXBYTES'),
);
await fill(cache, '8192');
await fill(workers, '4');
await click(button('Save changes', '.settings'));
await expect(`!${query('.settings-review')}`);
await expect(`!${query('.settings-restart')}`);
const parseDisk = async () => parse(await Deno.readTextFile(server.path));
const disk = (await parseDisk()).media as {
  cache: { maxbytes: number };
  thumbnailworkers: number;
  root?: string;
};
assertEquals(disk.cache.maxbytes, 8192);
assertEquals(disk.thumbnailworkers, 4);
const initialRoot = await evaluate<string>(`${query(mediaRoot)}.value`);
await fill(mediaRoot, `${initialRoot}-next`);
await click(button('Save changes', '.settings'));
await expect(
  contains(settingsRow('media.root'), `Active: ${JSON.stringify(initialRoot)}`),
);
await expect(
  `${query(mediaRoot)}.value === ${JSON.stringify(`${initialRoot}-next`)}`,
);
await expect(contains('.settings-restart__item', 'media.root'));
const preEdit = await evaluate<number>('adminFrames.length');
const valid = await Deno.readTextFile(server.path);
assert(valid.includes('8192'));
await server.replace(valid.replace('8192', '16384'));
await expect(
  `adminFrames.slice(${preEdit}).some(frame => frame.topics?.includes('config'))`,
);
await expect(`${query(cache)}.value === '16384'`);
await geometry(true);
await browser.capture(`${output}/settings-media.png`);
console.log(
  'PASS live and restart settings saved; external TOML edit arrives by WebSocket and updates the visible field',
);

await nav('users', 'Users');
await expect(row(directory, 'Mira Chen'));
await click(query(`button[aria-label="User details for ${id('alice')}"]`));
await dialog('User details');
await expect(
  `${button('Deactivate user', '.user-details')}?.disabled === true`,
);
await click(query('button[aria-label="Close User details"]'));
await click(button('Create user', '.users'));
await dialog('Create user');
await fill(`${visibleDialog} input[name=username]`, 'lena');
await fill(`${visibleDialog} input[name=displayName]`, 'Lena Ortiz');
await fill(`${visibleDialog} input[name=password]`, password);
await submit('Create user');
await expect(row(directory, 'Lena Ortiz'));
await click(button('Create user', '.users'));
await fill(`${visibleDialog} input[name=username]`, 'lena');
await fill(`${visibleDialog} input[name=password]`, password);
await submit('Create user');
await expect(contains(`${visibleDialog} [role=alert]`, 'already exists'));
await submit('Cancel');
const phone = await loginDevice('lena', 'KPQWXT', 'Phone');
const laptop = await loginDevice('lena', 'ABTNYZ', 'Laptop');
await fill('input[aria-label="Search users"]', 'Lena Ortiz');
await expect(
  `${row(directory, 'Lena Ortiz')} && !${row(directory, 'Mira Chen')}`,
);
await fill('input[aria-label="Search users"]', '');
await expect(row(directory, 'Mira Chen'));
await geometry();
await click(query(`button[aria-label="User details for ${id('lena')}"]`));
await dialog('User details');
await expect(contains('.user-details', 'KPQWXT'));
await expect(contains('.user-details', 'ABTNYZ'));
await expect(
  `getComputedStyle(${query('.user-details')}).backdropFilter !== 'none'`,
);
await expect(row(directory, 'Lena Ortiz'));
await browser.capture(`${output}/users.png`);
await click(query('button[aria-label="Revoke KPQWXT"]'));
await dialog('Revoke Matrix device');
await submit('Revoke device');
await expect(`!${contains('.user-details', 'KPQWXT')}`);
await matrix('account/whoami', 'GET', undefined, phone.access_token, 401);

await click(button('Reset password', '.user-details'));
await dialog('Reset password');
await expect(`${query(`${visibleDialog} input[name=logout]`)}.checked`);
const newPassword = 'admin-ui-reset-fixture-password';
await fill(`${visibleDialog} input[name=password]`, newPassword);
await submit('Reset password');
await expect(contains('.user-details', 'No Matrix devices'));
await matrix('account/whoami', 'GET', undefined, laptop.access_token, 401);
await loginDevice('lena', 'RENEWED', 'New phone', newPassword);
await click(button('Deactivate user', '.user-details'));
await dialog('Deactivate user');
await submit('Deactivate user');
await expect(contains('.user-details', 'Deactivated'));
await expect(`${button('Reset password', '.user-details')}?.disabled === true`);
await click(query('button[aria-label="Close User details"]'));
await expect(`!${row(directory, id('lena'))}`);
await click(query('.users input[type=checkbox]'));
await expect(
  `${row(directory, id('lena'))}?.textContent.includes('Deactivated')`,
);
console.log(
  'PASS users: create, duplicate inline, search, frosted detail, revoke device, reset password, deactivate and self-deactivation guard',
);

await nav('federation', 'Federation');
await expect(row(federationPeers, 'tide.example'));
await rowMenuGeometry(federationPeers);
await browser.capture(`${output}/federation.png`);
await click(button('Add peer', '.federation'));
await dialog('Add peer');
await fill(`${visibleDialog} input[name=name]`, 'lookout.example');
await fill(`${visibleDialog} input[name=port]`, '8448');
await submit('Add peer');
await expect(row(federationPeers, 'lookout.example'));
await click(query('summary[aria-label="Actions for lookout.example"]'));
await click(button('Remove peer', 'details[open]'));
await dialog('Remove peer');
await submit('Remove peer');
await expect(`!${row(federationPeers, 'lookout.example')}`);
await click(button('Blocks', '.federation'));
await click(button('Add block', '.federation'));
await dialog('Add block');
await fill(`${visibleDialog} input[name=pattern]`, 'blocked.example');
await submit('Add block');
await expect(row(federationBlocks, 'blocked.example'));
await click(query('summary[aria-label="Actions for blocked.example"]'));
await click(button('Remove block', 'details[open]'));
await dialog('Remove block');
await submit('Remove block');
await expect(`!${row(federationBlocks, 'blocked.example')}`);
const preBlock = await evaluate<number>('adminFrames.length');
await admin('federation/blocks', 'POST', { pattern: 'external.example' }, 201);
await expect(
  `adminFrames.slice(${preBlock}).some(frame => frame.topics?.includes('federation'))`,
);
await expect(row(federationBlocks, 'external.example'));
await click(button('Pending', '.federation'));
await expect(query('table[aria-label="Pending federation peers"]'));
await click(button('Server keys', '.federation'));
await expect(query('table[aria-label="Server keys"]'));
await click(button('Outbox', '.federation'));
await expect(query('table[aria-label="Federation outbox"]'));
console.log(
  'PASS federation: add/remove peers and blocks, external WS refresh and five tabs',
);

const { room_id: drop } = await matrix<{ room_id: string }>(
  'createRoom',
  'POST',
  {},
  operator,
);
const { room_id: purge } = await matrix<{ room_id: string }>(
  'createRoom',
  'POST',
  {},
  operator,
);
const leave = `rooms/${encodeURIComponent(purge)}`;
await matrix(`${leave}/leave`, 'POST', {}, operator);
await matrix(`${leave}/forget`, 'POST', {}, operator);
await waitFor(
  async () =>
    (await admin<{ rooms: Room[] }>('rooms?purgeable=true')).rooms.some(
      (room) => room.room_id === purge,
    ),
  'Matrix forget makes room purgeable',
);
await nav('rooms', 'Rooms');
await expect(row(roomsTable, drop));
await rowMenuGeometry(roomsTable);
await click(query(`summary[aria-label="Actions for ${drop}"]`));
await click(button('Drop room', 'details[open]'));
await dialog('Drop room');
await submit('Drop room');
await expect(`!${row(roomsTable, drop)}`);
await click(query('.rooms input[type=checkbox]'));
await expect(row(roomsTable, purge));
await click(button('Purge rooms', '.rooms'));
await dialog('Purge rooms');
await fill(`${visibleDialog} input[name=age]`, '86400000');
await submit('Purge rooms');
await expect(`!${query(visibleDialog)}`);
assert(
  (await admin<{ rooms: Room[] }>('rooms?purgeable=true')).rooms.some((room) =>
    room.room_id === purge
  ),
);
await click(button('Purge rooms', '.rooms'));
await dialog('Purge rooms');
await submit('Purge rooms');
await expect(contains(roomsTable, 'No rooms match'));
assertEquals((await admin<{ rooms: Room[] }>('rooms')).rooms, []);
console.log(
  'PASS rooms: Matrix leave/forget fixture, confirmed drop, purgeable filter, age cutoff and no-age purge',
);

await matrix(`users/${encodeURIComponent(id('bob'))}/report`, 'POST', {
  reason: 'Review account',
}, operator);
await nav('reports', 'Reports');
await expect(contains('.reports__report', 'Review account'));
await expect(contains('.reports', 'never decrypts encrypted room content'));
await chooseOption('Report kind', 'room');
await expect(contains('.reports__list', 'No reports match'));
await chooseOption('Report kind', 'user');
await click(button('Resolve', '.reports'));
await dialog('Resolve report');
await fill(`${visibleDialog} textarea`, 'Reviewed in Chromium');
await submit('Resolve');
await expect(contains('.reports__list', 'No reports match'));
await click(button('Resolved', '.reports'));
await expect(contains('.reports__report', 'Reviewed in Chromium'));
assertEquals(
  (await admin<ReportsPage>('reports?status=resolved')).reports[0].resolution,
  'Reviewed in Chromium',
);
await geometry(true);
console.log(
  'PASS reports: status and kind filters, confirmed resolution, visible note and encryption explanation',
);

await nav('facade', 'Facade & TLS');
await expect(contains('.facade__status', 'No paired Facades'));
await expect(contains('.fleet', 'connect your first Facade'));
await expect(contains('.fleet-tls', 'Shared TLS'));
await expect(contains('.fleet-schedule dt', 'Managed TLS'));
await expect(contains('.fleet-schedule dd', 'Off'));
await expect(`!${query('.fleet-delivery')} && !${query('.fleet tbody')}`);
await expect(`!${contains('.fleet-schedule', 'Next renewal')}`);
const unconfigured = await admin<{ tls: { leaf: null; nextRenewal: null } }>(
  'facade/tls/status',
);
assertEquals(unconfigured.tls.leaf, null);
assertEquals(unconfigured.tls.nextRenewal, null);
assertEquals(await evaluate(`!!${button('Rotate key', '.facade')}`), false);
await click(button('Replication', '.facade'));
await expect(query('table[aria-label="Replication sources"]'));
await expect(query('table[aria-label="Replication streams"]'));
await click(button('Conflicts', '.facade'));
await fill('.facade input[name=localpart]', 'alice');
await fill('.facade input[name=type]', 'm.tag');
await click(button('Look up conflicts', '.facade'));
await expect(query('table[aria-label="Conflict alternatives"]'));
for (const kind of ['profile', 'push-rules']) {
  await chooseOption('Conflict kind', kind);
  await click(button('Look up conflicts', '.facade'));
  await expect(query('table[aria-label="Conflict alternatives"]'));
}
console.log(
  'PASS facade: status, unconfigured TLS, source/stream progress and all three conflict queries',
);

await nav('logs', 'Logs');
await expect(contains('.logs__following', 'Following'));
await expect(contains('.logs table', 'config'));
await geometry(true);
const beforeDemotion = await Deno.readTextFile(server.path);
const quote = JSON.stringify(id('alice'));
const demoted = beforeDemotion.replace(
  new RegExp(`(?:${quote}|'${id('alice')}'),\\s*`),
  '',
);
assert(beforeDemotion !== demoted);
await server.replace(demoted);
await expect('adminCloses.includes(4401)');
await expect(contains('h1', 'Admin sign-in'));
await expect(`!${query('.admin-shell')}`);
assertEquals(browser.renders, []);
console.log(
  'PASS log tail and real WebSocket 4401 sign-out on live admin.users demotion',
);
console.log('ADMIN UI E2E OK');
