import { assert, assertEquals } from '@std/assert';
import {
  captureDeviceCreationOffers,
  captureSessionBindings,
  offersAllowBinding,
} from '#engine/facade/roaming.ts';
import { hashToken, issueToken } from '#engine/tenant/auth.ts';
import { tenantAuthority } from '#engine/tenant/session-authority.ts';
import { nodeId, server, withPair } from './support/roaming-pair.ts';

Deno.test('a session needs an exact offer in inventory cuts but not in access cuts', () => {
  const offers = new Map([['local', 'local-creation']]);
  for (const legacyInventory of [true, false]) {
    assert(
      offersAllowBinding(offers, 'local', 'local-creation', legacyInventory),
    );
    assert(
      !offersAllowBinding(offers, 'local', 'stale-creation', legacyInventory),
    );
    assertEquals(
      offersAllowBinding(offers, 'shared', 'peer-creation', legacyInventory),
      !legacyInventory,
    );
  }
});

Deno.test('capture separates device creation provenance from live session bindings', async () => {
  await withPair(async (f) => {
    await f.selectAccount();
    const db = await f.home.tenant(server);
    const local = await hashToken(await issueToken(f.tenant, 'alice', 'local'));
    const shared = await hashToken(
      await issueToken(f.tenant, 'alice', 'shared'),
    );
    await db.tx(async (conn) => {
      const identity = await tenantAuthority(conn);
      assert(identity);
      const source = {
        localpart: 'alice',
        source: identity.node,
        incarnation: identity.incarnation,
      };
      // Model the already-applied peer creation separately from local issuance.
      // The HTTP pair exercises actual peer enrollment and reuse both ways.
      const [bound] = await conn.query(
        'SELECT device_incarnation FROM session_authority WHERE hash=?',
        [shared],
      );
      await conn.execute(
        'UPDATE authority_facts SET node=?,incarnation=? WHERE id=?',
        [nodeId, identity.edgeIncarnation, bound.device_incarnation],
      );
      const offers = await captureDeviceCreationOffers(conn, source);
      assertEquals(offers.map((d) => d.id), ['local']);
      const bindings = await captureSessionBindings(conn, source);
      assertEquals(
        new Map(bindings.map((s) => [s.device, s.digest])),
        new Map([
          ['local', local],
          ['shared', shared],
        ]),
      );
      assertEquals(
        bindings.find((s) => s.digest === shared)?.incarnation,
        bound.device_incarnation,
      );
      assertEquals(
        await captureSessionBindings(conn, { ...source, incarnation: 'old' }),
        [],
      );
      await conn.execute(
        "UPDATE devices SET generation=generation+100 WHERE localpart=? AND device_id='shared'",
        [source.localpart],
      );
      assertEquals(
        (await captureSessionBindings(conn, source)).map((s) => s.digest),
        [local],
      );
      await conn.execute(
        "DELETE FROM devices WHERE localpart=? AND device_id='local'",
        [source.localpart],
      );
      assertEquals(await captureDeviceCreationOffers(conn, source), []);
      assertEquals(await captureSessionBindings(conn, source), []);
    });
  });
});
