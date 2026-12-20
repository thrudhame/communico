import type { Config } from '#engine/config.ts';
import type { Database } from '#engine/store/db.ts';
import { AdminHttpError } from './errors.ts';

const MEDIA_WARNING = 'media_cache_unlimited';

export function mediaCacheWarning(
  { maxbytes, remote, thumbnail }: Config['media']['cache'],
) {
  if (maxbytes !== 0 || (remote.maxbytes !== 0 && thumbnail.maxbytes !== 0)) {
    return null;
  }
  return {
    id: MEDIA_WARNING,
    fingerprint: `${maxbytes}:${remote.maxbytes}:${thumbnail.maxbytes}`,
    message:
      'Remote originals or thumbnails can grow without a configured byte limit.',
    settings: [
      'media.cache.maxbytes',
      'media.cache.remote.maxbytes',
      'media.cache.thumbnail.maxbytes',
    ],
  };
}

// Dismissals belong to an occurrence of a warning. On a live transition, retire
// the old fingerprint even if the cap changes back before the next API read.
export class AdminWarnings {
  #warning: ReturnType<typeof mediaCacheWarning>;
  #initial: string | null | undefined;
  #stale = new Set<string>();
  #tail = Promise.resolve();

  constructor(private readonly db: Database, cfg: Config) {
    this.#warning = mediaCacheWarning(cfg.media.cache);
    this.#initial = this.#warning?.fingerprint ?? null;
  }

  update(cfg: Config): void {
    const warning = mediaCacheWarning(cfg.media.cache);
    void this.#ordered(this.#applyWarning.bind(this, warning)).catch(
      function report(error) {
        console.error('admin warning dismissal cleanup failed:', error);
      },
    );
  }

  list(userId: string) {
    return this.#ordered(this.#listWarnings.bind(this, userId));
  }

  dismiss(userId: string, id: string, nowMs: number): Promise<void> {
    return this.#ordered(this.#dismissWarning.bind(this, userId, id, nowMs));
  }

  settled(): Promise<void> {
    return this.#tail;
  }

  #ordered<T>(run: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(run);
    this.#tail = result.then(settled, settled);
    return result;
    function settled() {}
  }

  async #applyWarning(warning: ReturnType<typeof mediaCacheWarning>) {
    if (warning?.fingerprint === this.#warning?.fingerprint) return;
    if (this.#warning) this.#stale.add(this.#warning.fingerprint);
    this.#warning = warning;
    await this.#reconcile();
  }

  async #listWarnings(userId: string) {
    await this.#reconcile();
    const warning = this.#warning;
    if (!warning) return [];
    const rows = await this.db.query(
      'SELECT 1 FROM admin_warning_dismissals WHERE user_id=? AND warning_id=? AND fingerprint=?',
      [userId, warning.id, warning.fingerprint],
    );
    return rows.length ? [] : [warning];
  }

  async #dismissWarning(userId: string, id: string, nowMs: number) {
    await this.#reconcile();
    const warning = this.#warning;
    if (!warning || warning.id !== id) {
      throw new AdminHttpError(404, 'not_found', 'Active warning not found');
    }
    await this.db.tx(async function persistDismissal(conn) {
      await conn.execute(
        `INSERT INTO admin_warning_dismissals(user_id,warning_id,fingerprint,dismissed_at_ms)
         VALUES(?,?,?,?) ON CONFLICT(user_id,warning_id) DO UPDATE SET
         fingerprint=excluded.fingerprint,dismissed_at_ms=excluded.dismissed_at_ms
         WHERE admin_warning_dismissals.fingerprint<>excluded.fingerprint`,
        [userId, id, warning.fingerprint, nowMs],
      );
    });
  }

  async #reconcile(): Promise<void> {
    const initial = this.#initial;
    const stale = [...this.#stale];
    if (initial === undefined && !stale.length) return;
    await this.db.tx(async function removeOldDismissals(conn) {
      if (initial === null) {
        await conn.execute(
          'DELETE FROM admin_warning_dismissals WHERE warning_id=?',
          [MEDIA_WARNING],
        );
      } else if (initial !== undefined) {
        await conn.execute(
          'DELETE FROM admin_warning_dismissals WHERE warning_id=? AND fingerprint<>?',
          [
            MEDIA_WARNING,
            initial,
          ],
        );
      }
      for (const fingerprint of stale) {
        await conn.execute(
          'DELETE FROM admin_warning_dismissals WHERE warning_id=? AND fingerprint=?',
          [MEDIA_WARNING, fingerprint],
        );
      }
    });
    this.#initial = undefined;
    for (const fingerprint of stale) this.#stale.delete(fingerprint);
  }
}
