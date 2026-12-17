import type { Grant, Pairings } from '#engine/facade/pairing.ts';
import type { ManagedTls } from '#engine/tls/custody.ts';
import type { ManagedHttps } from './managed-https.ts';

export type ServingAuthority = {
  custody: ManagedTls;
  grant: Grant;
  pairings: Pairings;
};

function wait(signal: AbortSignal, ms = 250) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

export function followManagedMaterial(
  https: ManagedHttps,
  current: () => Promise<ServingAuthority | undefined>,
  ready: () => boolean,
  report: (cause: 'material') => void,
  appliedCut: () => void = () => {},
  readCut: () => void = () => {},
) {
  const controller = new AbortController();
  const { signal } = controller;
  async function follow() {
    while (!signal.aborted) {
      try {
        const authority = await current();
        if (authority) {
          const { custody, grant, pairings } = authority;
          await pairings.tlsTransfer(grant, async function followGrant(lease) {
            let applied = 0;
            while (!lease.aborted) {
              let retry = false;
              try {
                if (ready()) {
                  const cut = await custody.serving(grant, applied, lease);
                  readCut();
                  if (cut) {
                    if (await https.replace(cut, lease)) {
                      applied = cut.issue;
                      appliedCut();
                    } else retry = true;
                  }
                }
              } catch {
                if (!lease.aborted) report('material');
              }
              await wait(lease, retry ? 5000 : 250);
            }
          }, signal);
        }
      } catch {
        if (!signal.aborted) report('material');
      }
      await wait(signal);
    }
  }
  const running = follow();
  let closing: Promise<void> | undefined;
  return function close() {
    return closing ??= (async () => {
      await https.close().finally(() => controller.abort());
      await running;
    })();
  };
}
