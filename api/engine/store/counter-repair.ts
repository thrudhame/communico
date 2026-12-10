import type { Conn } from './db.ts';

/** The migration's internal SELECT supplies (counter name, stored ceiling).
 * Empty streams keep their implicit zero, and a higher allocator is untouched. */
export async function repairCounterCeilings(
  conn: Conn,
  ceilings: string,
): Promise<void> {
  await conn.execute(`
    INSERT INTO counters(name,value)
    SELECT name,MAX(ceiling) FROM (${ceilings}) WHERE ceiling>0 GROUP BY name
    ON CONFLICT(name) DO UPDATE SET value=excluded.value WHERE counters.value<excluded.value
  `);
}
