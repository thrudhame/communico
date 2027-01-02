import { assert, assertEquals } from '@std/assert';
import { setupHomeFields } from '#tests/helpers/setup-node.ts';
import { button, contains, type openBrowser, query } from './browser.ts';

export type Browser = Awaited<ReturnType<typeof openBrowser>>;
export const summary = '.facade__status > .fleet-heading h2';
export const overview =
  '.overview__connections a[href="#/facade"] .connection-row__value';
export const table = 'table[aria-label="Paired Facades"]';
export const details = 'dialog.fleet-details[open]';
export const confirmation = 'dialog[open]:modal:not(.fleet-details)';
export const row = (id: string) => `${table} tr[data-pairing="${id}"]`;
export const count = (connected: number, paired = 2) =>
  `${connected} of ${paired} connected to Home`;

export async function signIn(browser: Browser) {
  await browser.fill('.sign-in input[name=username]', setupHomeFields.username);
  await browser.fill('.sign-in input[name=password]', setupHomeFields.password);
  await browser.click(button('Sign in', '.sign-in'));
  await browser.expect(contains('.live-beacon', 'Live'));
}

export async function showStatus(browser: Browser, expected: string) {
  await browser.click(query('nav a[href="#/facade"]'));
  await browser.expect(contains(summary, expected));
}

export async function showOverview(browser: Browser, expected: string) {
  await browser.click(query('nav a[href="#/overview"]'));
  await browser.expect(contains(overview, expected));
}

export async function openDetails(browser: Browser, id: string) {
  // Hit the middle of the row, away from the text on its button.
  await browser.click(query(row(id)));
  await browser.expect(
    `!!${query(`${details} .fleet-details__body[data-pairing="${id}"]`)}`,
  );
  await browser.expect(
    `document.activeElement === ${query(`${details} .sheet__close`)}`,
  );
  await browser.expect(`!!${query(`${row(id)}[aria-current=true]`)}`);
}

export async function closeDetails(
  browser: Browser,
  id: string,
  escape = false,
) {
  if (escape) await browser.key('Escape', 27);
  else await browser.click(query(`${details} .sheet__close`));
  await browser.expect(
    `!${query(details)} && document.activeElement === ${
      query(`${row(id)} .fleet-open`)
    }`,
  );
}

export async function capture(browser: Browser, output: string, name: string) {
  await browser.capture(`${output}/${name}.png`);
  assertEquals(browser.renders, [], name);
  console.log(`Captured ${name}`);
}

export async function checkLayout(browser: Browser, width: number) {
  const layout = await browser.evaluate<{
    width: number;
    overflow: string[];
    rail: number;
    bar: number;
    left: number[];
    right: number[];
    centers: number[];
    columns: number[];
    rows: number[];
    sheet?: number;
    homeLink?: { gap: number; centerDelta: number };
    directions?: { text: string; lines: number; fits: boolean }[];
    colors: string[][];
    labels: string[];
  }>(`(() => {
    const box = selector => document.querySelector(selector).getBoundingClientRect();
    const all = selector => Array.from(document.querySelectorAll(selector));
    const heading = box('${summary}');
    const action = box('.facade__status > .fleet-heading button');
    const table = box('${table}');
    const sheet = document.querySelector('${details}')?.getBoundingClientRect();
    const center = rect => (rect.top + rect.bottom) / 2;
    const label = sheet && box('${details} .fleet-details__link .operation-note');
    const status = sheet && box('${details} .fleet-link');
    const rows = all('.fleet tbody tr');
    const node = document.querySelector('${details} h2')?.textContent;
    const terms = all('${details} .fleet-replication dt');
    function reading(direction) {
      const term = terms.find(dt => dt.textContent === direction);
      const value = term?.nextElementSibling;
      if (!value?.matches('dd')) throw new Error('Missing reading: ' + direction);
      const range = document.createRange();
      range.selectNodeContents(value);
      return {
        text: value.textContent,
        lines: range.getClientRects().length,
        fits: value.scrollWidth <= value.clientWidth,
      };
    }
    return {
      width: innerWidth,
      overflow: all('html, .fleet, .fleet .data-table, .fleet-open, .fleet-details, .fleet-details__body')
        .filter(el => el.scrollWidth > el.clientWidth)
        .map(el => el.className || el.tagName),
      rail: box('.rail').width, bar: box('.topbar').height,
      left: [box('.screen-title h1').left, box('.operation-tabs [aria-pressed=true]').left,
        heading.left, table.left],
      right: [action.right, table.right, sheet?.right ?? table.right],
      centers: [center(heading), center(action)],
      columns: all('.fleet th').map(th => th.getBoundingClientRect().width * 100 / table.width),
      rows: rows.map(row => row.getBoundingClientRect().height),
      sheet: sheet?.width,
      directions: sheet && innerWidth !== 1920
        ? ['Home to ' + node, node + ' to Home'].map(reading)
        : undefined,
      homeLink: sheet && {
        gap: status.left - label.right,
        centerDelta: center(status) - center(label),
      },
      colors: rows.map(row => [row.dataset.link, getComputedStyle(row).backgroundColor,
        getComputedStyle(row.querySelector('.fleet-link')).color]),
      labels: all('.fleet tbody tr:first-child td[data-label]').map(cell => {
        const content = getComputedStyle(cell, '::before').content;
        return content === 'attr(data-label)' ? JSON.stringify(cell.dataset.label) : content;
      }),
    };
  })()`);
  console.log('Geometry and link colors:', JSON.stringify(layout));
  assertEquals(layout.width, width);
  assertEquals(layout.overflow, []);
  if (layout.sheet !== undefined) {
    assert(layout.homeLink && layout.homeLink.gap > 0);
    assert(Math.abs(layout.homeLink.centerDelta) < 1);
  }
  if (width === 1920) {
    assertEquals([layout.rail, layout.bar], [384, 92]);
    assert(layout.left.every((x) => Math.abs(x - 440) < 1));
    assert(layout.right.every((x) => Math.abs(x - 1864) < 1));
    assert(Math.abs(layout.centers[0] - layout.centers[1]) < 1);
    assertEquals(layout.columns.map(Math.round), [15, 24, 21, 19, 16, 5]);
    if (layout.sheet) assert(Math.abs(layout.sheet - 0.39 * width) < 1);
  } else {
    assertEquals(layout.labels, [
      '"Home link"',
      '"Last contact"',
      '"Free disk"',
      '"Version"',
    ]);
    if (layout.sheet !== undefined) {
      assert(layout.sheet < width);
      const reading = { text: 'Not reported', lines: 1, fits: true };
      assertEquals(layout.directions, [reading, reading]);
    }
  }
}
