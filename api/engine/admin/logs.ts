const CAPACITY = 1000;
export const ADMIN_LOG_PAGE = { limit: 100, maxLimit: 500 };

// Each producer chooses a notice; it cannot attach request data, credentials,
// arbitrary exception text or configuration values to the admin log.
const NOTICES = {
  signIn: ['info', 'admin-auth', 'Admin signed in'],
  signInRejected: ['warn', 'admin-auth', 'Admin sign-in rejected'],
  signOut: ['info', 'admin-auth', 'Admin signed out'],
  signOutRejected: ['warn', 'admin-auth', 'Admin sign-out rejected'],
  configReloaded: ['info', 'config', 'Configuration reloaded'],
  configRejected: ['warn', 'config', 'Configuration reload rejected'],
  adminListening: ['info', 'server', 'Admin HTTP listener started'],
  serverReady: ['info', 'server', 'Home server listeners started'],
  serverDraining: ['info', 'server', 'Server draining'],
  serverForced: ['warn', 'server', 'Server shutdown forced'],
  serverFatal: ['error', 'server', 'Fatal server error'],
  serverStopped: ['info', 'server', 'Server store closed'],
} as const;

type Notice = typeof NOTICES[keyof typeof NOTICES];
export type AdminLogEntry = {
  seq: number;
  atMs: number;
  level: Notice[0];
  source: Notice[1];
  message: Notice[2];
};

export class AdminLogBuffer {
  readonly #entries = new Array<AdminLogEntry>(CAPACITY);
  #nextSeq = 1;

  record(notice: keyof typeof NOTICES, atMs = Date.now()): void {
    const [level, source, message] = NOTICES[notice];
    const seq = this.#nextSeq++;
    this.#entries[(seq - 1) % CAPACITY] = { seq, atMs, level, source, message };
  }

  page(after = 0, limit = ADMIN_LOG_PAGE.limit) {
    const first = Math.max(1, this.#nextSeq - CAPACITY);
    const start = Math.max(after + 1, first);
    const end = Math.min(this.#nextSeq, start + limit);
    const entries: AdminLogEntry[] = [];
    for (let seq = start; seq < end; seq++) {
      entries.push(this.#entries[(seq - 1) % CAPACITY]);
    }
    return {
      entries,
      nextAfter: entries.at(-1)?.seq ?? after,
      droppedBefore: first === 1 ? null : first,
    };
  }
}
