// Admission provenance lives alongside the causal authority, not in Matrix
// unsigned fields, room projection positions, or event timestamps.
import { canonicalJson } from '#engine/canonical.ts';
import type { DomainBinding } from '#engine/facade/domain-control.ts';
import {
  cutOf,
  integer,
  LinkError,
  object,
  text,
} from '#engine/facade/protocol.ts';
import type { Conn } from '#engine/store/db.ts';
import type { DeviceIdentity } from './devices.ts';
import {
  type AuthorityFact,
  nextAuthorityPosition,
  registryDevice,
  tenantAuthority,
} from './session-authority.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { AppliedAdmission } from '#engine/room/index.ts';

export function roomAdmissionOf(raw: unknown) {
  const proof = object(raw);
  return {
    deviceId: text(proof.deviceId),
    deviceIncarnation: text(proof.deviceIncarnation),
    position: integer(proof.position, 1),
    home: cutOf(proof.home),
  };
}
export type RoomAdmission = ReturnType<typeof roomAdmissionOf>;

export async function recordRoomAdmission(
  conn: Conn,
  binding: DomainBinding,
  device: DeviceIdentity,
  eventId: string,
) {
  const key = [binding.pairing, binding.grantRevision, eventId];
  const [held] = await conn.query(
    'SELECT 1 FROM roaming_room_admissions WHERE pairing=? AND grant_revision=? AND event_id=?',
    key,
  );
  if (held) return;
  const [cut] = await conn.query(
    `SELECT sequence,record_hash FROM roaming_device_cuts
    WHERE pairing=? AND grant_revision=? AND localpart=? AND source='home' AND bootstrap_hash IS NOT NULL
    ORDER BY sequence DESC LIMIT 1`,
    [...key.slice(0, 2), device.localpart],
  );
  const current = await registryDevice(conn, device.localpart, device.deviceId);
  const identity = await tenantAuthority(conn);
  const [mapping] = await conn.query(
    'SELECT incarnation FROM authority_devices WHERE localpart=? AND device_id=? AND generation=?',
    [device.localpart, device.deviceId, device.generation],
  );
  if (!cut || !identity) {
    throw new MatrixError(
      503,
      'M_UNAVAILABLE',
      'room admission awaits home authority',
    );
  }
  if (!current || current.id !== mapping?.incarnation) {
    throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'device no longer exists');
  }
  const proof: RoomAdmission = {
    deviceId: device.deviceId,
    deviceIncarnation: current.id,
    position: await nextAuthorityPosition(conn, identity),
    home: { sequence: Number(cut.sequence), hash: String(cut.record_hash) },
  };
  await conn.execute('INSERT INTO roaming_room_admissions VALUES(?,?,?,?)', [
    ...key,
    canonicalJson(proof),
  ]);
}

export async function roomBlockReason(
  conn: Conn,
  binding: Pick<
    DomainBinding,
    'pairing' | 'grantRevision' | 'localpart' | 'source' | 'incarnation'
  >,
  proof: RoomAdmission,
  prior?: AppliedAdmission,
): Promise<'post-block' | 'concurrent' | null> {
  const [cut] = await conn.query(
    `SELECT signed_json FROM roaming_device_cuts
    WHERE pairing=? AND grant_revision=? AND localpart=? AND source='home' AND sequence=? AND record_hash=?`,
    [
      binding.pairing,
      binding.grantRevision,
      binding.localpart,
      proof.home.sequence,
      proof.home.hash,
    ],
  );
  if (!cut) {
    throw new LinkError(
      'LINK_UNAVAILABLE',
      'room admission home cut is not known',
      503,
    );
  }
  const state = JSON.parse(String(cut.signed_json)).body.state;
  const observed = new Set<string>(
    state.authority.facts.map((fact: AuthorityFact) => fact.id),
  );
  const facts =
    (await conn.query('SELECT payload FROM authority_facts WHERE localpart=?', [
      binding.localpart,
    ]))
      .map(({ payload }) => JSON.parse(String(payload)) as AuthorityFact);
  const creation = facts.find((fact) =>
    fact.id === proof.deviceIncarnation && fact.kind === 'device' &&
    fact.deviceId === proof.deviceId
  );
  if (!creation) {
    throw new LinkError(
      'LINK_UNAVAILABLE',
      'room admission device incarnation is not known',
      503,
    );
  }
  if (
    !(observed.has(creation.id) ||
      (creation.node === binding.source &&
        creation.incarnation === binding.incarnation &&
        creation.seq < proof.position))
  ) {
    throw new LinkError(
      'LINK_BAD_RECORD',
      'room admission did not observe its device incarnation',
      400,
    );
  }
  let concurrent = false;
  for (const fact of facts) {
    if (
      fact.kind !== 'deactivate' && fact.kind !== 'barrier' &&
      !(fact.kind === 'delete' && fact.target === creation.id)
    ) continue;
    if (observed.has(fact.id)) return 'post-block';
    if (
      fact.node === binding.source && fact.incarnation === binding.incarnation
    ) {
      if (fact.seq <= proof.position) return 'post-block';
      // Same facade admission order: this block already follows the event.
      continue;
    }
    // This block's durable local authority position cuts the effective room
    // commits. The room can only persist its exact witness while that snapshot
    // still owns native commit admission, including first file publication.
    if (
      fact.node === 'home' && prior?.homeIncarnation === fact.incarnation &&
      prior.homeSequence < fact.seq
    ) continue;
    concurrent = true;
  }
  return concurrent ? 'concurrent' : null;
}
