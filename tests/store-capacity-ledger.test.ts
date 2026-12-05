import { assertEquals } from '@std/assert';
import {
  type Allocation,
  CapacityLedger,
} from '#engine/store/capacity-ledger.ts';

function file(device: string, inode: bigint, bytes: number): Allocation {
  return {
    device,
    physicalDevice: device,
    inode,
    bytes,
    links: 2n,
    directory: false,
    symlink: false,
  };
}

Deno.test('checkpoint observation counts linked backing once without changing settled allocation', () => {
  const ledger = new CapacityLedger();
  ledger.set('/db', file('store', 1n, 4096));
  ledger.set('/alias', file('store', 1n, 4096));
  ledger.set('/media', file('media', 2n, 4096));
  const sample = new Map<string, Allocation | undefined>([
    ['/alias', undefined],
    ['/db', file('store', 1n, 8192)],
    ['/db-wal', file('store', 3n, 4096)],
  ]);
  assertEquals(ledger.observedUsed(sample, 'store'), 12288);
  assertEquals(ledger.observedUsed(sample, 'media'), 4096);
  assertEquals(ledger.observedUsed(sample), 16384);
  assertEquals(ledger.used('store'), 4096);
  assertEquals(ledger.total, 8192);
  assertEquals(ledger.paths.size, 3);
});
