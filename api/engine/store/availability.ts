import { abortable } from '#engine/net/abort.ts';

// A wake only asks the caller to recheck availability; it grants no resource.
// The waiter is removed even when the owner never signals availability.
export async function waitForAvailability(
  waiters: (() => void)[],
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) return await new Promise<void>((wake) => waiters.push(wake));
  const { promise, resolve } = Promise.withResolvers<void>();
  try {
    await abortable(signal, () => {
      waiters.push(resolve);
      return promise;
    });
  } finally {
    const index = waiters.indexOf(resolve);
    if (index >= 0) waiters.splice(index, 1);
  }
}
