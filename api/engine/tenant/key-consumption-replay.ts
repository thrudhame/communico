import { canonicalJson } from '#engine/canonical.ts';
import type { ArchiveFact, ReplayResult } from '#engine/facade/restore-log.ts';
import type { CapturedQuery } from '#engine/store/inspect.ts';
import type { Row } from '#engine/store/ffi.ts';
import type { Conn } from '#engine/store/db.ts';
import { poolChanged } from './changes.ts';
import { materialHash } from './e2ee.ts';
import type { AuthorityFact } from './session-authority.ts';

export const RETAINED_KEY_CONSUMPTIONS_SQL = `
CREATE TABLE retained_key_consumptions(localpart TEXT NOT NULL,device_id TEXT NOT NULL,creation TEXT NOT NULL,algorithm TEXT NOT NULL,key_id TEXT NOT NULL,material_hash TEXT NOT NULL,PRIMARY KEY(localpart,device_id,creation,algorithm,key_id));
`;

export type ArchivedKeyConsumption = {
  locator: string[];
  bytes: string;
  creation: string | null;
};

export function keyConsumptionEntryId(
  server: string,
  key: readonly string[],
): string {
  return 'device:consumption:' + JSON.stringify([server, ...key.slice(1)]);
}

export function keyConsumptionArchiveFact(
  server: string,
  row: Row,
): ArchiveFact {
  const { audit_rowid: _, ...consumption } = row;
  const key = [
    String(row.localpart),
    String(row.device_id),
    String(row.generation),
    String(row.algorithm),
    String(row.key_id),
  ];
  return {
    id: keyConsumptionEntryId(server, ['key_consumptions', ...key]),
    family: 'device',
    resource: JSON.stringify([server, ...key.slice(0, 2)]),
    key: ['key_consumptions', ...key],
    bytes: JSON.stringify(consumption),
  };
}

/** Numeric generations join only inside the old tenant. Local authority and
 * the immutable mutation log also cover an already-replaced generation. */
export async function readArchivedKeyConsumption(
  db: CapturedQuery,
  server: string,
  source: string,
  incarnation: string,
  locator: readonly string[],
): Promise<ArchivedKeyConsumption | null> {
  if (locator.length !== 6 || locator[0] !== 'key_consumptions') return null;
  const [, localpart, deviceId, rawGeneration, algorithm, keyId] = locator;
  const generation = Number(rawGeneration);
  if (!Number.isSafeInteger(generation) || generation < 1) return null;
  const [row] = await db.query(
    'SELECT * FROM key_consumptions WHERE localpart=? AND device_id=? AND generation=? AND algorithm=? AND key_id=?',
    [localpart, deviceId, generation, algorithm, keyId],
  );
  if (!row) return null;
  const fact = keyConsumptionArchiveFact(server, row);
  if (canonicalJson(fact.key) !== canonicalJson(locator)) return null;
  const rows = await db.query(
    `SELECT f.payload FROM authority_facts f JOIN (
       SELECT incarnation AS id FROM authority_devices WHERE localpart=? AND device_id=? AND generation=?
       UNION SELECT json_extract(payload,'$.operation.deviceIncarnation') AS id FROM e2ee_changes
         WHERE localpart=? AND device_id=? AND generation=?
     ) c ON c.id=f.id WHERE f.localpart=? AND f.kind='device'`,
    [
      localpart,
      deviceId,
      generation,
      localpart,
      deviceId,
      generation,
      localpart,
    ],
  );
  const creation = rows.length === 1
    ? JSON.parse(String(rows[0].payload)) as AuthorityFact
    : null;
  const owned = creation?.deviceId === deviceId &&
    creation.localpart === localpart && creation.node === source &&
    creation.incarnation === incarnation &&
    creation.id === canonicalJson([source, incarnation, creation.seq]);
  return {
    locator: [...locator],
    bytes: fact.bytes,
    creation: owned ? creation.id : null,
  };
}

/** Compare under the native key-pool transaction. Numeric generations only
 * join evidence inside one store. Never install key material or a creation. */
export async function retainKeyConsumption(
  conn: Conn,
  fact: ArchivedKeyConsumption & { creation: string },
): Promise<{ result: ReplayResult; changed: boolean }> {
  const [, localpart, deviceId, , algorithm, keyId] = fact.locator;
  const { material_hash: hash } = JSON.parse(fact.bytes);
  const key = [localpart, deviceId, fact.creation, algorithm, keyId];
  const receipt = {
    creation: fact.creation,
    algorithm,
    keyId,
    materialHash: hash,
    cohort: 'unavailable',
  };
  const [active] = await conn.query(
    `SELECT a.generation FROM authority_devices a JOIN devices d
       ON d.localpart=a.localpart AND d.device_id=a.device_id
       AND d.generation=a.generation WHERE a.localpart=? AND a.device_id=? AND a.incarnation=?`,
    key.slice(0, 3),
  );
  const known = await conn.query(
    `SELECT material_hash FROM retained_key_consumptions
       WHERE localpart=? AND device_id=? AND creation=? AND algorithm=? AND key_id=?
     UNION ALL SELECT k.material_hash FROM key_consumptions k WHERE k.localpart=?
       AND k.device_id=? AND k.algorithm=? AND k.key_id=? AND (k.generation=? OR EXISTS (
         SELECT 1 FROM e2ee_changes c WHERE c.localpart=k.localpart AND c.device_id=k.device_id
         AND c.generation=k.generation AND json_extract(c.payload,'$.operation.deviceIncarnation')=?))`,
    [
      ...key,
      localpart,
      deviceId,
      algorithm,
      keyId,
      active?.generation ?? null,
      fact.creation,
    ],
  );
  const pool = [
    localpart,
    deviceId,
    active?.generation ?? null,
    algorithm,
    keyId,
  ];
  const [available] = active
    ? await conn.query(
      'SELECT key_json FROM one_time_keys WHERE localpart=? AND device_id=? AND generation=? AND algorithm=? AND key_id=?',
      pool,
    )
    : [];
  if (
    known.some((row) => row.material_hash !== hash) ||
    (available && materialHash(String(available.key_json)) !== hash)
  ) {
    return {
      result: {
        disposition: 'refused',
        receipt: { ...receipt, reason: 'key material differs' },
      },
      changed: false,
    };
  }
  if (!known.length) {
    await conn.execute(
      'INSERT INTO retained_key_consumptions VALUES(?,?,?,?,?,?)',
      [...key, hash],
    );
  }
  if (active) {
    await conn.execute(
      'INSERT INTO key_consumptions VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING',
      [
        ...pool,
        hash,
      ],
    );
    if (available) {
      await conn.execute(
        'DELETE FROM one_time_keys WHERE localpart=? AND device_id=? AND generation=? AND algorithm=? AND key_id=?',
        pool,
      );
      await poolChanged(conn, {
        localpart,
        deviceId,
        generation: Number(active.generation),
      });
    }
  }
  return {
    result: {
      disposition: available || !known.length ? 'applied' : 'known',
      receipt,
    },
    changed: !!available,
  };
}
