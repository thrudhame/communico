import type { Conn } from '#engine/store/db.ts';

/** A restored backup must never reinstate an operator's old login. */
export async function clearRestoredAdminSessions(conn: Conn): Promise<void> {
  await conn.execute('DELETE FROM admin_sessions');
}
