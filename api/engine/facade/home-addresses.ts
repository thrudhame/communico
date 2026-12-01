import type { Database } from '#engine/store/db.ts';
import {
  addressIdentity,
  bindHomeAddresses,
} from '#engine/net/outbound-policy.ts';

function addressOf(raw: string): string {
  const address = addressIdentity(raw);
  if (address === null) throw new Error('invalid home link address');
  return address;
}

export class HomeAddresses {
  private readonly home = new Set<string>();
  private readonly recorded = new Set<string>();
  private readonly pending = new Map<string, Promise<void>>();

  constructor(private readonly db: Database) {
    bindHomeAddresses(db, (ip) => this.home.has(ip));
  }

  async load(): Promise<void> {
    for (
      const row of await this.db.query(
        'SELECT address FROM facade_home_addresses',
      )
    ) {
      const address = addressOf(String(row.address));
      this.home.add(address);
      this.recorded.add(address);
    }
  }

  // Publish the denial synchronously before joining the durable write, so a
  // concurrent DNS result cannot race the first authenticated observation.
  observe(raw: string): Promise<void> {
    const address = addressOf(raw);
    this.home.add(address);
    if (this.recorded.has(address)) return Promise.resolve();
    let work = this.pending.get(address);
    if (work === undefined) {
      work = this.db.execute(
        'INSERT INTO facade_home_addresses(address) VALUES (?) ON CONFLICT DO NOTHING',
        [address],
      ).then(() => {
        this.recorded.add(address);
      }).finally(() => this.pending.delete(address));
      this.pending.set(address, work);
    }
    return work;
  }
}
