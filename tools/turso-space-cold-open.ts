import { assert, assertEquals } from '@std/assert';

/** Compare the actual SQL result without dumping megabytes of fixture data. */
export function assertColdOpenRows(
  actual: readonly Record<string, unknown>[],
  acknowledged: readonly { id: unknown; payload: unknown }[],
): void {
  assertEquals(actual.length, acknowledged.length, 'ACK_LOST cold row count');
  for (const [index, row] of actual.entries()) {
    assertEquals(row.id, acknowledged[index].id, `ACK_LOST cold row ${index}`);
    assert(
      row.payload === acknowledged[index].payload,
      `ACK_LOST cold payload ${index}`,
    );
  }
}
