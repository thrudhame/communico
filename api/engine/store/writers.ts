type Turn = { exclusive: boolean; leave(): void };

/** Admission before any write-capable snapshot, owned by one Db. */
export class Writers {
  private optimistic = 0;
  private exclusive = false;
  private readonly pending = new Set<() => void>();
  private readonly counters = { queued: 0, waitMs: 0, holdMs: 0 };

  stats() {
    return { ...this.counters };
  }

  enter(signal?: AbortSignal): Turn | Promise<Turn> {
    signal?.throwIfAborted();
    if (this.exclusive || this.pending.size) return this.enqueue(signal);
    this.optimistic++;
    return {
      exclusive: false,
      leave: () => {
        this.optimistic--;
        this.drain();
      },
    };
  }

  // On conflict, call before leaving the optimistic turn, so no writer can
  // take another optimistic snapshot between rollback and closing admission.
  enqueue(signal?: AbortSignal): Promise<Turn> {
    signal?.throwIfAborted();
    const ready = Promise.withResolvers<Turn>();
    const queued = performance.now();
    const abort = () => {
      this.pending.delete(wake);
      ready.reject(signal!.reason);
      this.drain();
    };
    const wake = () => {
      signal?.removeEventListener('abort', abort);
      this.exclusive = true;
      const started = performance.now();
      this.counters.waitMs += started - queued;
      ready.resolve({
        exclusive: true,
        leave: () => {
          this.counters.holdMs += performance.now() - started;
          this.exclusive = false;
          this.drain();
        },
      });
    };
    this.counters.queued++;
    this.pending.add(wake);
    signal?.addEventListener('abort', abort, { once: true });
    this.drain();
    return ready.promise;
  }

  private drain(): void {
    if (this.optimistic || this.exclusive) return;
    const first = this.pending.values().next().value;
    if (!first) return;
    this.pending.delete(first);
    first();
  }
}
