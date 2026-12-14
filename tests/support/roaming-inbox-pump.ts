/** Drives the fixture's v5 link, never the production link. */
export function createInboxPump(
  eligible: () => boolean,
  drain: () => Promise<void>,
) {
  let pumping: Promise<void> | undefined, kick = false;
  let failure: { error: unknown } | undefined;
  let suspended = 0;
  function canDrain() {
    return !suspended && eligible();
  }
  function wake() {
    if (!canDrain() || failure) return;
    kick = true;
    pumping ??= Promise.resolve().then(run);
  }
  async function run() {
    try {
      while (kick && canDrain()) {
        kick = false;
        await drain();
      }
    } catch (error) {
      failure = { error };
    } finally {
      // No promise-chain gap between checking the kick and releasing ownership.
      pumping = undefined;
    }
  }
  async function idle() {
    while (pumping) await pumping;
    if (failure) throw failure.error;
  }
  async function quiesce(operation: () => Promise<void>) {
    suspended++;
    try {
      await idle();
      await operation();
    } finally {
      suspended--;
    }
  }
  return { wake, idle, quiesce };
}
