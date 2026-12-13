import type { NodeIdentity } from '#engine/facade/identity.ts';
import { type Grant, Pairings } from '#engine/facade/pairing.ts';
import type { Store } from '#engine/store/index.ts';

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
