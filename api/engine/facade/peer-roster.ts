import { canonicalJson } from '#engine/canonical.ts';
import type { Database } from '#engine/store/db.ts';
import { savedPeerRoster, verifyPeerRoster } from './control.ts';
import type { Grant } from './pairing.ts';
import { LinkError, signedPeerRosterOf } from './protocol.ts';

export { savedPeerRoster };
export { publishPeerRoster as buildSignedPeerRoster } from './control.ts';

export function mismatch(): never {
  throw new LinkError('LINK_IDENTITY_MISMATCH', 'peer not authorized', 403);
}

export async function savePeerRoster(db: Database, grant: Grant, raw: unknown) {
  const { server, home, id } = grant.body.transcript.body.context;
  const signed = signedPeerRosterOf(raw);
  const roster = await verifyPeerRoster(
    signed,
    server,
    home.keyId,
    home.publicKey,
  );
  const encoded = canonicalJson(roster);
  return await db.tx(async (conn) => {
    const [active] = await conn.query(
      "SELECT grant_json FROM facade_pairings WHERE id=? AND side='facade' AND state='paired'",
      [id],
    );
    if (active?.grant_json !== canonicalJson(grant)) mismatch();
    const [held] = await conn.query(
      'SELECT revision,roster_json FROM facade_peer_roster WHERE singleton=1',
    );
    if (held && Number(held.revision) >= roster.revision) {
      if (
        Number(held.revision) === roster.revision &&
        held.roster_json !== encoded
      ) mismatch();
      return false;
    }
    await conn.execute(
      `INSERT INTO facade_peer_roster(singleton,revision,roster_json,signature,updated_ms)
      VALUES(1,?,?,?,?) ON CONFLICT(singleton) DO UPDATE SET revision=excluded.revision,
      roster_json=excluded.roster_json,signature=excluded.signature,updated_ms=excluded.updated_ms`,
      [
        roster.revision,
        encoded,
        signed.signatures[server][home.keyId],
        Date.now(),
      ],
    );
    return true;
  });
}
