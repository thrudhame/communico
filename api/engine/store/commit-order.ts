type Waiter = {
  immediate: boolean;
  grant(): void;
};

// Per physical file. A native immediate BEGIN must not scan peers while
// COMMIT (including a read-only commit) or a connect-time read is finishing.
export class CommitOrder {
  private readonly pending = new Set<Waiter>();
  private sharing = 0;
  private starting = false;

  shared<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.run(false, fn, signal);
  }

  immediate<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.run(true, fn, signal);
  }

  private async run<T>(
    immediate: boolean,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (!this.pending.size && this.tryReserve(immediate)) {
      // Same-turn cancellation can still win before dispatch.
      await Promise.resolve();
    } else {
      // Resume in the requester's async context, never the releasing owner's.
      await this.enqueue(immediate, signal);
    }
    try {
      signal?.throwIfAborted();
      // Once dispatched, even cancellation must wait for native settlement.
      return await fn();
    } finally {
      if (immediate) this.starting = false;
      else this.sharing--;
      this.drain();
    }
  }

  private tryReserve(immediate: boolean): boolean {
    if (this.starting || (immediate && this.sharing)) return false;
    if (immediate) this.starting = true;
    else this.sharing++;
    return true;
  }

  private enqueue(immediate: boolean, signal?: AbortSignal): Promise<void> {
    const ready = Promise.withResolvers<void>();
    const waiter = {
      immediate,
      grant() {
        signal?.removeEventListener('abort', abort);
        ready.resolve();
      },
    };
    const abort = () => {
      if (!this.pending.delete(waiter)) return;
      ready.reject(signal!.reason);
      this.drain();
    };
    this.pending.add(waiter);
    signal?.addEventListener('abort', abort, { once: true });
    return ready.promise;
  }

  private drain(): void {
    for (const waiter of this.pending) {
      if (!this.tryReserve(waiter.immediate)) return;
      this.pending.delete(waiter);
      waiter.grant();
    }
  }
}
