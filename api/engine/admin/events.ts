export type AdminEventTopic =
  | 'federation'
  | 'rooms'
  | 'reports'
  | 'facade'
  | 'config'
  | 'users'
  | 'storage'
  | 'backups'
  | 'warnings';

export type AdminEvent =
  | { type: 'changed'; topic: AdminEventTopic }
  | { type: 'revokeSession'; sessionId: string }
  | { type: 'revokeUser'; userId: string }
  | { type: 'shutdown' };

type Subscriber = (event: AdminEvent) => void | Promise<void>;

export class AdminEventBus {
  readonly bootId = crypto.randomUUID();
  readonly #subscribers = new Set<Subscriber>();
  #closing?: Promise<void>;

  get closed(): boolean {
    return this.#closing !== undefined;
  }

  subscribe(fn: Subscriber): () => void {
    this.#subscribers.add(fn);
    return () => this.#subscribers.delete(fn);
  }

  emit(topic: AdminEventTopic): void {
    this.#notify({ type: 'changed', topic });
  }

  revokeSession(sessionId: string): void {
    this.#notify({ type: 'revokeSession', sessionId });
  }

  revokeUser(userId: string): void {
    this.#notify({ type: 'revokeUser', userId });
  }

  close(): Promise<void> {
    if (!this.#closing) {
      const subscribers = [...this.#subscribers];
      this.#subscribers.clear();
      this.#closing = Promise.resolve().then(async function closeSubscribers() {
        await Promise.all(subscribers.map((fn) => fn({ type: 'shutdown' })));
      });
    }
    return this.#closing;
  }

  #notify(event: Exclude<AdminEvent, { type: 'shutdown' }>): void {
    for (const fn of this.#subscribers) fn(event);
  }
}
