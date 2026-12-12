import { assert, assertEquals } from '@std/assert';
import { pause } from '#tests/helpers/server-process.ts';

export async function until<T>(label: string, read: () => Promise<T>) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await pause(150);
  }
  throw new Error(`waiting for ${label}`);
}

export async function connectBrowser(profile: string) {
  const port = await until('Chromium debugging listener', async () => {
    try {
      return (await Deno.readTextFile(`${profile}/DevToolsActivePort`)).split(
        '\n',
      )[0];
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  });
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`))
    .json();
  const page = pages.find((page: { type: string }) => page.type === 'page');
  assert(page, 'Chromium blank page');
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () =>
      reject(new Error('Chromium debugging connection failed'));
  });
  type Result = Record<string, unknown>;
  let next = 0;
  const pending = new Map<number, (answer: Result) => void>();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    pending.get(message.id)?.(message);
  };
  function call(method: string, params?: Result): Promise<Result> {
    const id = ++next;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Chromium did not answer ${method}`));
      }, 10_000);
      pending.set(id, (answer) => {
        pending.delete(id);
        clearTimeout(timeout);
        if (answer.error) {
          reject(new Error(`${method}: ${JSON.stringify(answer.error)}`));
        } else resolve(answer.result as Result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate<T>(expression: string) {
    const answer = await call('Runtime.evaluate', {
      expression,
      returnByValue: true,
    });
    assert(!answer.exceptionDetails, JSON.stringify(answer.exceptionDetails));
    return (answer.result as { value: T }).value;
  }
  async function point(selector: string) {
    return await evaluate<{ x: number; y: number } | null>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      const r = el?.getBoundingClientRect();
      if (!r?.width || !r.height) return null;
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      return hit && el.contains(hit) ? { x, y } : null;
    })()`);
  }
  async function click(selector: string) {
    const position = await until(selector, () => point(selector));
    for (const type of ['mousePressed', 'mouseReleased']) {
      await call('Input.dispatchMouseEvent', {
        type,
        ...position,
        button: 'left',
        clickCount: 1,
      });
    }
  }
  async function login(url: string, name: string, password: string) {
    const navigation = await call('Page.navigate', { url: `${url}/#/login` });
    assert(!navigation.errorText, String(navigation.errorText));
    try {
      await click('#mx_LoginForm_username');
    } catch (error) {
      const screen = await evaluate<string>(
        'document.body.innerText.slice(0, 1500)',
      );
      throw new Error(`Element login page: ${screen}`, { cause: error });
    }
    await call('Input.insertText', { text: name });
    await click('#mx_LoginForm_password');
    await call('Input.insertText', { text: password });
    await click('form button[type="submit"]');
  }
  async function signInAfterReplacement(name: string, password: string) {
    const form = 'form:has(input[type="password"])';
    try {
      const screen = await until(
        'Element prompts for sign-in again',
        async function signInScreen() {
          if (await point('a[href="#/login"]')) return 'welcome';
          if (await point('#mx_LoginForm_username')) return 'login';
          if (await point(`${form} input[type="password"]`)) return 'soft';
        },
      );
      if (screen === 'welcome') await click('a[href="#/login"]');
      if (screen !== 'soft') {
        await click('#mx_LoginForm_username');
        await call('Input.insertText', { text: name });
        await click('#mx_LoginForm_password');
      } else await click(`${form} input[type="password"]`);
      await call('Input.insertText', { text: password });
      await click(
        screen !== 'soft'
          ? 'form button[type="submit"]'
          : `${form} .mx_AccessibleButton_kind_primary`,
      );
    } catch (error) {
      console.error(
        'Element replacement sign-in screen',
        await evaluate(
          '({ hash: location.hash, body: document.body.innerText.slice(0, 1200) })',
        ),
      );
      throw error;
    }
  }
  async function openRoom(name: string) {
    const label = `Open room ${name}`;
    try {
      await click(
        `[data-testid="room-list"] :is([aria-label=${JSON.stringify(label)}],` +
          `[aria-label^=${JSON.stringify(`${label} with `)}])`,
      );
    } catch (error) {
      console.error(
        'Element room controls',
        await evaluate(`({ text: document.body.innerText.slice(-1200),
        labels: Array.from(document.querySelectorAll('[aria-label], [data-testid]')).map(el => [el.getAttribute('aria-label'), el.getAttribute('data-testid')])
          .filter(([label, id]) => /room|later|verify|stock/i.test([label, id].join(' '))).slice(-30) })`),
      );
      throw error;
    }
  }
  async function tiles(text: string) {
    return await evaluate<{ id: string; visible: boolean }[]>(`Array.from(
      document.querySelectorAll('.mx_RoomView_MessageList [data-event-id]')
    ).filter(el => Array.from(el.querySelectorAll('.mx_EventTile_body'))
      .some(body => body.textContent.trim() === ${JSON.stringify(text)}))
    .map(el => {
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { id: el.dataset.eventId, visible: !!hit && el.contains(hit) };
    })`);
  }
  async function rendered(text: string, id: string) {
    const matches = await until(
      `visible Element tile for ${text}`,
      async () => {
        const result = await tiles(text);
        return result.some((tile) => tile.visible) && result;
      },
    ).catch(async (error) => {
      console.error(
        'Element screen',
        await evaluate(`({ hash: location.hash,
        text: document.body.innerText.slice(-1800),
        tiles: document.querySelectorAll('[data-event-id]').length })`),
      );
      throw error;
    });
    assertEquals(matches, [{ id, visible: true }]);
  }
  async function pageBack(text: string) {
    const panel = '.mx_ScrollPanel.mx_RoomView_messagePanel';
    await until(`Element pages back to ${text}`, async function wheelHistory() {
      if ((await tiles(text)).some((tile) => tile.visible)) return true;
      const position = await point(panel);
      if (position) {
        await call('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          ...position,
          deltaX: 0,
          deltaY: -525,
        });
      }
      return false;
    }).catch(async function reportHistoryPanel(error) {
      console.error(
        'Element history panel',
        await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(panel)});
        return el && { top: el.scrollTop, height: el.clientHeight,
          content: el.scrollHeight, box: el.getBoundingClientRect().toJSON() };
      })()`),
      );
      throw error;
    });
  }
  return {
    call,
    evaluate,
    login,
    signInAfterReplacement,
    openRoom,
    tiles,
    rendered,
    pageBack,
    close: () => socket.close(),
  };
}
