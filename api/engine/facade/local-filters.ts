import type { Conn } from '#engine/store/db.ts';
import type { DeviceIdentity } from '#engine/tenant/devices.ts';
import { validateFilterDocument } from '#engine/tenant/filters.ts';

export const LOCAL_FILTERS_SQL = `
CREATE TABLE facade_local_filters (
  id TEXT PRIMARY KEY,
  restore_id TEXT NOT NULL,
  localpart TEXT NOT NULL,
  device TEXT NOT NULL,
  generation INTEGER NOT NULL,
  document TEXT NOT NULL
);`;

export function isLocalFilter(id: string) {
  return id.startsWith('restore.');
}

export async function storeLocalFilter(
  conn: Conn,
  restoreId: string,
  device: DeviceIdentity,
  doc: unknown,
) {
  validateFilterDocument(doc);
  const id = 'restore.' + crypto.randomUUID();
  await conn.execute(
    'INSERT INTO facade_local_filters(id,restore_id,localpart,device,generation,document) VALUES(?,?,?,?,?,?)',
    [
      id,
      restoreId,
      device.localpart,
      device.deviceId,
      device.generation,
      JSON.stringify(doc),
    ],
  );
  return id;
}

export async function loadLocalFilter(
  conn: Conn,
  restoreId: string,
  device: DeviceIdentity,
  id: string,
) {
  const [row] = await conn.query(
    'SELECT document FROM facade_local_filters WHERE id=? AND restore_id=? AND localpart=? AND device=? AND generation=?',
    [id, restoreId, device.localpart, device.deviceId, device.generation],
  );
  return row === undefined ? null : JSON.parse(String(row.document));
}
