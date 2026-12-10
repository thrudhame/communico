export type StartupPermit = { readonly active: boolean };
type ScratchPermit = StartupPermit | 'read';

type Batch = {
  permit: ScratchPermit | undefined;
  prior: Promise<void> | undefined;
  drained: PromiseWithResolvers<void>;
  calls: number;
};

/** Scratch notifications have a Store identity, not a JS caller context.
 * Let same-scope native calls overlap, but never dispatch different scopes
 * together: the callback must not borrow a recovery permit from another call. */
export class ScratchCallScope {
  private running?: Batch;
  private tail?: Batch;

  get softwareBudgetExempt(): boolean {
    const permit = this.running?.permit;
    return permit === 'read' || permit?.active === true;
  }

  async dispatch<T>(
    permit: ScratchPermit | undefined,
    native: () => Promise<T>,
  ): Promise<T> {
    let batch = this.tail;
    if (batch === undefined || batch.permit !== permit) {
      batch = this.tail = {
        permit,
        prior: batch?.drained.promise,
        drained: Promise.withResolvers<void>(),
        calls: 0,
      };
    }
    batch.calls++;
    try {
      if (batch.prior) await batch.prior;
      this.running = batch;
      return await native();
    } finally {
      if (--batch.calls === 0) {
        this.running = undefined;
        if (this.tail === batch) this.tail = undefined;
        batch.drained.resolve();
      }
    }
  }
}
