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
  readRoomRetirement,
  type RoomRetirementCut,
} from './roaming-access.ts';
import {
  type AuthorityFact,
  nextAuthorityPosition,
  registryDevice,
  retainedSessionAuthority,
  tenantAuthority,
} from './session-authority.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { AppliedAdmission } from '#engine/room/index.ts';
import type { Pdu } from '#engine/pdu.ts';
import { redact } from '#engine/eventid.ts';
import type { PublicKey } from '#engine/facade/pairing.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
  verifyJson,
} from '#engine/signing-primitives.js';

// A union of verified signatures is evidence, not a choice of author. For
// our logical-local senders the home author can establish its own authority;
// a facade-only receipt must verify against the exact enrolled key.
export async function facadeRoomAuthor(
  pdu: Pdu,
  self: string,
  home: PublicKey,
  facade: PublicKey,
  version: () => Promise<string>,
): Promise<boolean> {
  if (!Object.hasOwn(pdu.signatures?.[self] ?? {}, facade.keyId)) return false;
  const signed = redact(
    pdu as unknown as Record<string, unknown>,
    await version(),
  );
  delete signed.event_id;
  signed.signatures = pdu.signatures;
  const valid = async ({ keyId, publicKey }: PublicKey) => {
    if (!Object.hasOwn(pdu.signatures?.[self] ?? {}, keyId)) return false;
    return await verifyJson(
      signed,
      self,
      keyId,
      await importPublicKeyFromRaw(matrixBase64(publicKey, 32)),
    );
  };
  return await valid(facade) && !await valid(home);
}

export function roomAdmissionOf(raw: unknown) {
  const proof = object(raw);
  const session = text(proof.session);
  if (!/^[0-9a-f]{64}$/.test(session)) {
    throw new LinkError('LINK_BAD_RECORD', 'invalid room session digest', 400);
  }
  return {
    session,
    deviceId: text(proof.deviceId),
    deviceIncarnation: text(proof.deviceIncarnation),
    position: integer(proof.position, 1),
    home: cutOf(proof.home),
  };
}
export type RoomAdmission = ReturnType<typeof roomAdmissionOf>;
export type RoomAuthor = { device: DeviceIdentity; session: string };

export async function recordRoomAdmission(
  conn: Conn,
  binding: DomainBinding,
  { device, session }: RoomAuthor,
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
  const token = await retainedSessionAuthority(conn, session, false);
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
  if (
    !current || current.id !== mapping?.incarnation ||
    token?.device_incarnation !== current.id ||
    token.localpart !== device.localpart
  ) {
    throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'device no longer exists');
  }
  const proof: RoomAdmission = {
    session,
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
): Promise<'post-block' | 'concurrent' | 'concurrent-device-id' | null> {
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
  const [session] = await conn.query(
    'SELECT localpart,device_id,device_incarnation,barriers FROM session_authority WHERE hash=? AND refresh=0',
    [proof.session],
  );
  if (!creation || !session) {
    throw new LinkError(
      'LINK_UNAVAILABLE',
      'room admission device or session is not known',
      503,
    );
  }
  if (
    session.localpart !== binding.localpart ||
    session.device_id !== proof.deviceId ||
    session.device_incarnation !== proof.deviceIncarnation
  ) {
    throw new LinkError(
      'LINK_BAD_RECORD',
      'room admission session mismatch',
      400,
    );
  }
  const barriers = new Set<string>(JSON.parse(String(session.barriers)));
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
      fact.kind !== 'deactivate' &&
      !(fact.kind === 'barrier' && !barriers.has(fact.id)) &&
      !(fact.kind === 'revoke' && fact.target === proof.session) &&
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
  if (
    creation.node !== 'home' &&
    facts.some((fact) =>
      fact.node === 'home' && fact.kind === 'device' &&
      fact.deviceId === proof.deviceId
    )
  ) {
    const reason = roomRetirementReason(
      await readRoomRetirement(conn, creation),
      prior,
    );
    if (reason) return reason;
  }
  return concurrent ? 'concurrent' : null;
}

export function roomRetirementReason(
  cut: RoomRetirementCut | null | undefined,
  prior?: Pick<AppliedAdmission, 'homeIncarnation' | 'homeSequence'>,
): 'concurrent-device-id' | null {
  if (cut === undefined) return null;
  if (
    cut && prior?.homeIncarnation === cut.homeIncarnation &&
    prior.homeSequence < cut.homeSequence
  ) return null;
  return 'concurrent-device-id';
}
