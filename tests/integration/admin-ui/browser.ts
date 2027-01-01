import { assert } from '@std/assert';
import { DiagnosticCommand } from '#tests/helpers/child-diagnostics.ts';
import { bounded, pause } from '#tests/helpers/server-process.ts';

export async function waitFor<T>(
  read: () => T | Promise<T>,
  label: string,
  timeoutMs = 12_000,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await pause(25);
  }
  throw new Error(`Timed out: ${label}`);
}

export const query = (selector: string) =>
  `document.querySelector(${JSON.stringify(selector)})`;

export const contains = (selector: string, text: string) =>
  `${query(selector)}?.textContent.includes(${JSON.stringify(text)})`;

export function button(text: string, scope = 'body') {
  return `[...document.querySelectorAll(${
    JSON.stringify(`${scope} button`)
  })].find(el => el.textContent.trim() === ${JSON.stringify(text)})`;
}

export function row(table: string, text: string) {
  return `[...document.querySelectorAll(${
    JSON.stringify(`${table} tbody tr`)
  })].find(el => el.textContent.includes(${JSON.stringify(text)}))`;
}

type CdpMessage = {
  id?: number;
  method?: string;
  // CDP method results differ by command.
  // deno-lint-ignore no-explicit-any
  params?: any;
  // deno-lint-ignore no-explicit-any
  result?: any;
  error?: { message: string };
};

export async function openBrowser(initialScript?: string) {
  const root = Deno.env.get('TMPDIR');
  assert(
    root && root.startsWith('/home/'),
    'Use the disk-backed workspace TMPDIR',
  );
  const profile = await Deno.makeTempDir({
    dir: root,
    prefix: 'admin-chromium-',
  });
  const child = new DiagnosticCommand('/usr/bin/chromium', {
    args: [
      '--headless',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--hide-scrollbars',
      '--disable-background-networking',
      '--disable-breakpad',
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    stdout: 'piped',
    stderr: 'piped',
  }).spawn();
  const drains = Promise.allSettled([
    child.stdout.pipeTo(new WritableStream()),
    child.stderr.pipeTo(new WritableStream()),
  ]);
  const renders: string[] = [];
  let socket: WebSocket | undefined;
  let id = 0;
  let ended = false;
  const status = child.status.then((result) => {
    ended = true;
    return result;
  });
  const awaiting = new Map<
    number,
    PromiseWithResolvers<CdpMessage['result']>
  >();

  function receive({ data }: MessageEvent<string>) {
    const message: CdpMessage = JSON.parse(data);
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails;
      renders.push(details.exception?.description ?? details.text);
    }
    if (message.id === undefined) return;
    const pending = awaiting.get(message.id);
    if (!pending) return;
    awaiting.delete(message.id);
    if (message.error) pending.reject(new Error(message.error.message));
    else pending.resolve(message.result);
  }

  function send<T>(method: string, params?: object): Promise<T> {
    const call = ++id;
    const pending = Promise.withResolvers<T>();
    awaiting.set(call, pending);
    socket!.send(JSON.stringify({ id: call, method, params }));
    return bounded(pending.promise, 12_000).finally(() =>
      awaiting.delete(call)
    );
  }

  async function evaluate<T>(expression: string): Promise<T> {
    const reply = await send<{
      result: { value: T };
      exceptionDetails?: object;
    }>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (reply.exceptionDetails) {
      throw new Error(JSON.stringify(reply.exceptionDetails));
    }
    return reply.result.value;
  }

  function expect<T = boolean>(expression: string, label = expression) {
    return waitFor(() => evaluate<T>(expression), label);
  }

  async function click(expression: string) {
    const [x, y] = await expect<[number, number]>(
      `(() => {
      const el = ${expression};
      if (!el || el.disabled) return false;
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      return el.contains(document.elementFromPoint(x, y)) ? [x, y] : false;
    })()`,
      `clickable ${expression}`,
    );
    const pointer = { x, y, button: 'left', clickCount: 1 };
    await send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      ...pointer,
    });
    await send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      ...pointer,
    });
  }

  async function key(
    key: string,
    windowsVirtualKeyCode: number,
    modifiers = 0,
  ) {
    const fields = { key, windowsVirtualKeyCode, modifiers };
    // Chromium needs the carriage return to activate a focused native button.
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      ...fields,
      text: key === 'Enter' ? '\r' : undefined,
    });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...fields });
  }

  async function fill(selector: string, value: string) {
    await click(query(selector));
    await key('a', 65, 2);
    if (value) await send('Input.insertText', { text: value });
    else await key('Backspace', 8);
    await expect(
      `${query(selector)}?.value === ${JSON.stringify(value)}`,
      `filled ${selector}`,
    );
  }

  async function goto(url: string) {
    await send('Page.navigate', { url });
  }

  async function allowDownloads(downloadPath: string) {
    await send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath,
    });
  }

  async function chooseFile(selector: string, file: string) {
    await expect(`!!${query(selector)}`);
    const { root } = await send<{ root: { nodeId: number } }>(
      'DOM.getDocument',
    );
    const { nodeId } = await send<{ nodeId: number }>('DOM.querySelector', {
      nodeId: root.nodeId,
      selector,
    });
    assert(nodeId, `Missing file input: ${selector}`);
    await send('DOM.setFileInputFiles', { nodeId, files: [file] });
  }

  function viewport(width: number, height: number) {
    return send<void>('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }

  async function capture(path: string) {
    await evaluate('scrollTo(0, 0)');
    await send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: 410,
      y: 100,
    });
    await evaluate(
      'document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(resolve)))',
    );
    const { data } = await send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
    });
    await Deno.writeFile(path, Uint8Array.fromBase64(data));
  }

  async function close() {
    try {
      if (!ended && socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ id: ++id, method: 'Browser.close' }));
      } else if (!ended) child.kill('SIGTERM');
      await bounded(status, 5000);
    } finally {
      socket?.close();
      if (!ended) {
        child.kill('SIGKILL');
        await status;
      }
      await drains;
      await Deno.remove(profile, { recursive: true });
    }
  }

  try {
    const port = await waitFor(async () => {
      try {
        return (await Deno.readTextFile(`${profile}/DevToolsActivePort`)).split(
          '\n',
        )[0];
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }, 'Chromium CDP port');
    const tabs: { type: string; webSocketDebuggerUrl: string }[] =
      await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = tabs.find(({ type }) => type === 'page');
    assert(page);
    const client = new WebSocket(page.webSocketDebuggerUrl);
    socket = client;
    await bounded(
      new Promise((resolve, reject) => {
        client.onopen = resolve;
        client.onerror = reject;
      }),
    );
    client.onmessage = receive;
    await send('Runtime.enable');
    await send('Page.enable');
    await viewport(1920, 1200);
    // Observe real frames and CloseEvents before the application adds its listeners.
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.adminFrames = []; window.adminCloses = [];
        window.WebSocket = class extends WebSocket {
          constructor(...args) {
            super(...args);
            if (new URL(this.url).pathname === '/api/v1/events') {
              this.addEventListener('message', event => adminFrames.push(JSON.parse(event.data)));
              this.addEventListener('close', event => adminCloses.push(event.code));
            }
          }
        };`,
    });
    if (initialScript) {
      await send('Page.addScriptToEvaluateOnNewDocument', {
        source: initialScript,
      });
    }
    return {
      evaluate,
      expect,
      click,
      key,
      fill,
      goto,
      allowDownloads,
      chooseFile,
      viewport,
      capture,
      renders,
      [Symbol.asyncDispose]: close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
