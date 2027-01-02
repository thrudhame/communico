import { assertEquals } from '@std/assert';
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import type { NodeIdentity } from '#engine/facade/identity.ts';
import { type Grant, Pairings, type Receipt } from '#engine/facade/pairing.ts';
import type { Store } from '#engine/store/index.ts';

const PEER_ROSTER_VERSION = 88;

/** Only pre-roster Homes need the Facade's signed receipt seeded directly. */
export async function confirmFixturePairing(
  home: Store,
  version: number,
  hp: Pairings,
  id: string,
  grant: Grant,
  receipt: Receipt,
) {
  if (version >= PEER_ROSTER_VERSION) return hp.confirm(id, receipt);
  assertEquals(grant.body.transcript.body.context.id, id);
  assertEquals(receipt.body.pairing, id);
  assertEquals(
    receipt.body.grantHash,
    createHash('sha256').update(canonicalJson(grant)).digest('hex'),
  );
  assertEquals(
    await (await home.server()).execute(
      `UPDATE facade_pairings SET state='paired',receipt_json=?
       WHERE id=? AND side='home' AND state='granting'
         AND receipt_json IS NULL AND revision=? AND grant_json=?`,
      [
        canonicalJson(receipt),
        id,
        grant.body.revision,
        canonicalJson(grant),
      ],
    ),
    1,
  );
}

/** The current grant consumer needs a migrated facade. Run it in a current
 * fixture store, then seed only its signed completion in the historical one. */
export async function completeHistoricalPairing(
  historical: Store,
  openCurrent: () => Promise<Store>,
  node: NodeIdentity,
  facadePin: string,
  homePin: string,
  id: string,
  grant: Grant,
) {
  const target = await historical.server();
  const current = await openCurrent();
  try {
    const db = await current.server();
    const [pending] = await target.query(
      'SELECT node,context_json,transcript_json FROM facade_pairings WHERE id=?',
      [id],
    );
    await db.execute(
      "INSERT INTO facade_pairings(id,side,node,state,context_json,transcript_json) VALUES(?,'facade',?,'pending',?,?)",
      [id, pending.node, pending.context_json, pending.transcript_json],
    );
    const receipt = await new Pairings(
      db,
      node.signer(),
      node.publicKey,
      facadePin,
      node,
    ).complete(id, grant, homePin);
    const [paired] = await db.query(
      'SELECT grant_json,receipt_json,revision FROM facade_pairings WHERE id=?',
      [id],
    );
    await target.tx(async function seedHistoricalCompletion(conn) {
      await conn.execute(
        'UPDATE facade_control SET revision=? WHERE singleton=1',
        [paired.revision],
      );
      await conn.execute(
        "UPDATE facade_pairings SET state='paired',grant_json=?,receipt_json=?,revision=? WHERE id=?",
        [paired.grant_json, paired.receipt_json, paired.revision, id],
      );
    });
    return receipt;
  } finally {
    await current.close();
  }
}
