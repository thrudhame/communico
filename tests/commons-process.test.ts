import { assert, assertEquals } from '@std/assert';
import { startTimedProcess } from '#tests/integration/commons/process.ts';
import { fromFileUrl } from '@std/path';

const fixture = fromFileUrl(
  new URL('./integration/commons/process-fixture.py', import.meta.url),
);

function startFixture(root: string, mode: string) {
  return startTimedProcess('python3', [fixture, mode, root], root + '/log');
}

async function waitForFile(path: string) {
  const deadline = Date.now() + 10000;
  for (;;) {
    try {
      return await Deno.readTextFile(path);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    if (Date.now() >= deadline) throw new Error('child did not become ready');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
async function exited(pid: number) {
  try {
    const status = await Deno.readTextFile(`/proc/${pid}/status`);
    return /^State:\s+Z/m.test(status);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return true;
    throw error;
  }
}

async function waitForExit(pid: number) {
  const deadline = Date.now() + 10000;
  while (!await exited(pid)) {
    if (Date.now() >= deadline) throw new Error('parent did not exit');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

Deno.test('Commons lab process group: ordinary TERM joins exit and drains both pipes', async () => {
  const root = await Deno.makeTempDir();
  const child = startFixture(root, 'ordinary');
  try {
    const pid = Number(await waitForFile(root + '/ready'));
    const [first, second] = await Promise.all([child.stop(), child.stop()]);
    assertEquals(first, second);
    assertEquals(first.code, 0);
    assert(await exited(pid));
    assert((await Deno.readTextFile(root + '/log.stdout')).includes('stopped'));
    assert((await Deno.readTextFile(root + '/log.stderr')).includes('drained'));
  } finally {
    await child.stop();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('Commons lab process group: stubborn descendants die with timeout escalation and pipes complete', async () => {
  const root = await Deno.makeTempDir();
  const child = startFixture(root, 'stubborn');
  try {
    await waitForFile(root + '/ready');
    const leader = Number(await waitForFile(root + '/leader'));
    const descendant = Number(await waitForFile(root + '/descendant'));
    const status = await child.stop();
    assertEquals(status.code, 137);
    assert(await exited(leader));
    assert(await exited(descendant));
    assert(
      (await Deno.readTextFile(root + '/log.stdout')).includes(
        'descendant-stdout',
      ),
    );
    assert(
      (await Deno.readTextFile(root + '/log.stderr')).includes(
        'descendant-stderr',
      ),
    );
  } finally {
    await child.stop();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('Commons lab process group: responsive parent exits but stubborn child holds both pipes until group KILL', async () => {
  const root = await Deno.makeTempDir();
  const child = startFixture(root, 'mixed');
  try {
    const parent = Number(await waitForFile(root + '/ready'));
    const descendant = Number(await waitForFile(root + '/descendant'));
    const stopped = child.stop();
    await waitForFile(root + '/parent-exited');
    await waitForExit(parent);
    assertEquals((await stopped).code, 137);
    assert(await exited(descendant));
    assert(
      (await Deno.readTextFile(root + '/log.stdout')).includes(
        'descendant-stdout',
      ),
    );
    assert(
      (await Deno.readTextFile(root + '/log.stderr')).includes(
        'descendant-stderr',
      ),
    );
    assert((await Deno.readTextFile(root + '/log.stdout')).includes('stopped'));
  } finally {
    await child.stop();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('Commons lab process group: spontaneous parent exit keeps the guard alive for stubborn adopted children', async () => {
  const root = await Deno.makeTempDir();
  const child = startFixture(root, 'spontaneous');
  try {
    const parent = Number(await waitForFile(root + '/ready'));
    const descendant = Number(await waitForFile(root + '/descendant'));
    await waitForFile(root + '/parent-exited');
    await waitForExit(parent);
    // No stop initiated: orphan detection must arm timeout's own grace period.
    assertEquals((await child.status).code, 137);
    await child.stop();
    assert(await exited(descendant));
    assert(
      (await Deno.readTextFile(root + '/log.stdout')).includes(
        'descendant-stdout',
      ),
    );
    assert(
      (await Deno.readTextFile(root + '/log.stderr')).includes(
        'descendant-stderr',
      ),
    );
  } finally {
    await child.stop();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('Commons lab process group: natural nonzero and signal exit codes survive without stop', async () => {
  for (const [mode, code] of [['nonzero', 7], ['signal', 138]] as const) {
    const root = await Deno.makeTempDir();
    const child = startFixture(root, mode);
    try {
      const parent = Number(await waitForFile(root + '/ready'));
      assertEquals((await child.status).code, code);
      const [first, second] = await Promise.all([child.stop(), child.stop()]);
      assertEquals(first.code, code);
      assertEquals(first, second);
      assert(await exited(parent));
      assert(
        (await Deno.readTextFile(root + '/log.stdout')).includes(
          mode + '-stdout',
        ),
      );
      assert(
        (await Deno.readTextFile(root + '/log.stderr')).includes(
          mode + '-stderr',
        ),
      );
    } finally {
      await child.stop();
      await Deno.remove(root, { recursive: true });
    }
  }
});
