import { assert, assertEquals, assertRejects } from '@std/assert';
import { deleteDevices } from '#engine/tenant/devices.ts';
import { RoamingCuts } from '#engine/facade/roaming.ts';
import { authorityPublication } from '#engine/facade/authority-publication.ts';
import { Conn } from '#engine/store/db.ts';
import { StoragePressureError } from '#engine/store/pressure.ts';
import { acknowledgeOnRoomReset } from '#engine/client/sync-publication.ts';
import { LinkError } from '#engine/facade/protocol.ts';
import { deviceIdentity } from '#engine/tenant/txns.ts';
import { inboxDevice, scopeKey } from '#engine/tenant/roaming-inbox.ts';
import { roamingInboxRestoreInventory } from '#engine/tenant/restore-work.ts';
import {
  insertRetainedMessage,
  pendingRoamingMessages,
} from '#engine/tenant/todevice.ts';
import { other, withRoamingHttp } from './support/roaming-http.ts';
import {
  bindPair,
  exchangeTargets,
  lastReceipt,
  loginDevice,
  markers,
  replayTenant,
  slideInbox,
  submit,
  syncInbox,
} from './support/roaming-inbox.ts';

Deno.test('v5 wakes name newly committed inbox work only and do not change the request authority epoch', async () => {
  await withRoamingHttp(
    async (f) => {
      await bindPair(f);
      const token = await loginDevice(f, 'home', 'PHONE');
      await submit(f, 'home', 'retained');
      await f.disconnect();
      const { store, tenant, server } = f.home;
      const db = await store.tenant(tenant.serverName);
      const authority = authorityPublication(server);
      const epoch = authority.epoch;
      const inboxStream = {
        ...f.streams.home,
        stream: `roaming:v5:${f.pair.revision}:@alice:${tenant.serverName}`,
      };
      f.wakes.length = 0;
      const issued = await syncInbox(f, 'home', token);
      assertEquals(markers(issued), ['retained']);
      assertEquals(f.wakes, [{ side: 'home', streams: [inboxStream] }]);
      assertEquals(
        lastReceipt(await syncInbox(f, 'home', token)),
        lastReceipt(issued),
      );
      assertEquals(f.wakes.length, 1);
      const published: unknown[] = [];
      function trace(streams: readonly typeof inboxStream[]) {
        published.push(streams);
      }
      assertEquals(await f.cuts.home.publish(f.pair.pairing, trace), true);
      assertEquals(published, [[inboxStream]]);
      await db.execute('UPDATE roaming_inbox_facts SET published=0');
      assertEquals(await f.cuts.home.publish(f.pair.pairing, trace), false);
      assertEquals(published.length, 1);
      assertEquals(authority.epoch, epoch);
      assertEquals(
        markers(await syncInbox(f, 'home', token, lastReceipt(issued))),
        [],
      );
      assertEquals(f.wakes, [
        { side: 'home', streams: [inboxStream] },
        { side: 'home', streams: [inboxStream] },
      ]);
      const inventory = await roamingInboxRestoreInventory(db);
      assertEquals(
        inventory.receipts.map(({ confirmed, targets }) => ({
          confirmed,
          targets,
        })),
        [
          { confirmed: 1, targets: 1 },
        ],
      );
      assertEquals(inventory.facts.map(({ kind }) => kind), [
        'issued',
        'confirmed',
      ]);
      assertEquals(inventory.acknowledgements.length, 1);
      assertEquals(authority.epoch, epoch);
    },
    true,
    undefined,
    true,
  );
});

Deno.test('classic roaming sync retains pending delivery when its connected request cannot be committed', async () => {
  await withRoamingHttp(
    async (f) => {
      await bindPair(f);
      const token = await loginDevice(f, 'home', 'PHONE');
      await submit(f, 'home', 'pending');
      const execute = Conn.prototype.execute;
      let refused = 0;
      Conn.prototype.execute = function refuseRequest(sql, values) {
        if (
          sql.startsWith('INSERT INTO roaming_inbox_facts') &&
          String(values?.[1]).includes('"kind":"request"')
        ) {
          refused++;
          throw new StoragePressureError();
        }
        return execute.call(this, sql, values);
      };
      let deferred;
      try {
        deferred = await syncInbox(f, 'home', token);
        assertEquals(markers(deferred), []);
        assertEquals(refused, 1);
      } finally {
        Conn.prototype.execute = execute;
      }
      const delivered = await syncInbox(
        f,
        'home',
        token,
        lastReceipt(deferred),
      );
      assertEquals(markers(delivered), ['pending']);
      assertEquals(
        markers(await syncInbox(f, 'home', token, lastReceipt(delivered))),
        [],
      );
    },
    true,
    undefined,
    true,
  );
});

Deno.test('inbox review: an unrelated active grant does not use the selected inbox accounts', async () => {
  await withRoamingHttp(
    async ({ pair }) => {
      const publisher = new RoamingCuts(
        pair.home,
        pair.tenant,
        pair.hp,
        undefined,
        {
          pairing: 'other-pairing',
          selected: new Set(['not-exported']),
          inbox: true,
        },
      );
      assertEquals(await publisher.publish(pair.pairing), false);
    },
    true,
    undefined,
    true,
  );
});

Deno.test('inbox review: only deliverable work keeps a roaming poll relevant', async () => {
  await withRoamingHttp(
    async (f) => {
      await bindPair(f);
      const token = await loginDevice(f, 'home', 'PHONE');
      await submit(f, 'home', 'returned');
      const issued = await slideInbox(f, 'home', token);
      assertEquals(markers(issued), ['returned']);
      const db = await f.home.store.tenant(f.home.tenant.serverName);
      const d = await deviceIdentity(f.home.tenant, 'alice', 'PHONE');
      const probe = (connection: string) =>
        db.tx((conn) =>
          pendingRoamingMessages(
            conn,
            d,
            {
              pairing: f.pair.pairing,
              revision: f.pair.revision,
              localpart: 'alice',
            },
            { kind: 'sliding', connection, token: lastReceipt(issued) },
            f.home.tenant.serverName,
          ), { readOnly: true });
      assertEquals(await probe('other'), true);
      assertEquals(await probe('encryption'), false);
      assertEquals(await db.query('SELECT target FROM roaming_inbox_acks'), []);
      await submit(f, 'home', 'new');
      assertEquals(await probe('encryption'), true);
      assertEquals(
        markers(
          await slideInbox(f, 'home', token, { since: lastReceipt(issued) }),
        ),
        ['new'],
      );
    },
    true,
    undefined,
    true,
  );
});

Deno.test('inbox final review: retained targets project only to fill the selected page', async () => {
  await withRoamingHttp(
    async (f) => {
      await bindPair(f);
      const token = await loginDevice(f, 'home', 'PHONE');
      for (const marker of ['first', 'second', 'third']) {
        await submit(
          f,
          'home',
          marker,
        );
      }
      await exchangeTargets(f, false); // Retained history from before inbox selection.
      const db = await f.edge.store.tenant(f.edge.tenant.serverName);
      const projected = () =>
        db.query(
          "SELECT json_extract(event_json,'$.content.marker') AS marker FROM to_device_targets ORDER BY rowid",
        );
      assertEquals(await projected(), []);
      const first = await slideInbox(f, 'edge', token, { limit: 1 });
      assertEquals(markers(first), ['first']);
      assertEquals(await projected(), [{ marker: 'first' }]);
      const second = await slideInbox(f, 'edge', token, {
        since: lastReceipt(first),
        limit: 1,
      });
      assertEquals(markers(second), ['second']);
      assertEquals(await projected(), [{ marker: 'first' }, {
        marker: 'second',
      }]);
      const third = await slideInbox(f, 'edge', token, {
        since: lastReceipt(second),
      });
      assertEquals(markers(third), ['third']);
    },
    true,
    undefined,
    true,
  );
});

Deno.test('inbox final review: pre-tenant replay is valid only before acknowledged intake', async () => {
  const absent = () => Promise.reject(new Deno.errors.NotFound('tenant'));
  assertEquals(await replayTenant(absent, false), null);
  await assertRejects(
    () => replayTenant(absent, true),
    Error,
    'ACK_LOST roaming intake power-phone',
  );
  await assertRejects(
    () => replayTenant(() => Promise.reject(new Error('corrupt')), false),
    Error,
    'corrupt',
  );
});

Deno.test('inbox final review: identical unacknowledged pages reuse the issued receipt', async () => {
  await withRoamingHttp(
    async (f) => {
      await bindPair(f);
      const token = await loginDevice(f, 'home', 'PHONE');
      await submit(f, 'home', 'first');
      await submit(f, 'home', 'second');
      const page = await slideInbox(f, 'home', token, { limit: 1 });
      const again = await slideInbox(f, 'home', token, { limit: 1 });
      assertEquals(markers(page), ['first']);
      assertEquals(markers(again), ['first']);
      assertEquals(lastReceipt(again), lastReceipt(page));
      const other = await slideInbox(f, 'home', token, {
        limit: 1,
        connection: 'other',
      });
      assert(lastReceipt(other) !== lastReceipt(page));
      const ordinary = await syncInbox(f, 'home', token);
      const retry = await syncInbox(f, 'home', token);
      assertEquals(markers(retry), ['first']);
      assertEquals(lastReceipt(retry), lastReceipt(ordinary));
      const db = await f.home.store.tenant(f.home.tenant.serverName);
      const count = () =>
        db.query(
          "SELECT count(*) n FROM roaming_inbox_facts WHERE json_extract(fact,'$.kind')='issued'",
        );
      assertEquals(await count(), [{ n: 3 }]);
      assertEquals(
        await db.query('SELECT count(*) n FROM roaming_inbox_receipts'),
        [{ n: 3 }],
      );
      const next = await slideInbox(f, 'home', token, {
        since: lastReceipt(again),
      });
      assertEquals(markers(next), ['second']);
      assert(lastReceipt(next) !== lastReceipt(page));
    },
    true,
    undefined,
    true,
  );
});

for (const mode of ['ordinary', 'sliding'] as const) {
  Deno.test(`inbox review: ${mode} room reset survives an unavailable portable ACK`, async () => {
    await withRoamingHttp(
      async (f) => {
        await bindPair(f);
        const token = await loginDevice(f, 'home', 'PHONE');
        await submit(f, 'home', 'unacknowledged');
        await exchangeTargets(f);
        const issued = mode === 'ordinary'
          ? await syncInbox(f, 'home', token)
          : await slideInbox(f, 'home', token);
        assertEquals(markers(issued), ['unacknowledged']);
        await f.holdInbox();
        f.fence();
        const receipt = lastReceipt(issued);
        const reset = mode === 'ordinary'
          ? await syncInbox(f, 'edge', token, receipt)
          : await slideInbox(f, 'edge', token, {
            pos: String(issued.body.pos),
            since: receipt,
          });
        assertEquals(reset.status, 400, JSON.stringify(reset.body));
        assertEquals(reset.body.errcode, 'M_UNKNOWN_POS');
        for (const side of [f.home, f.edge]) {
          const db = await side.store.tenant(side.tenant.serverName);
          assertEquals(
            await db.query('SELECT target FROM roaming_inbox_acks'),
            [],
          );
        }
      },
      true,
      undefined,
      true,
    );
  });

  Deno.test(`inbox review: ${mode} room reset survives a retired pairing`, async () => {
    await withRoamingHttp(
      async (f) => {
        await bindPair(f);
        const token = await loginDevice(f, 'home', 'PHONE');
        await submit(f, 'home', 'unacknowledged');
        await exchangeTargets(f);
        const issued = mode === 'ordinary'
          ? await syncInbox(f, 'edge', token)
          : await slideInbox(f, 'edge', token);
        assertEquals(markers(issued), ['unacknowledged']);
        await f.holdInbox();
        const inbox = f.home.tenant.roamingInbox;
        assert(inbox);
        const seen: string[] = [];
        // Authentication precedes the reset's optional inbox grant. Retire
        // between them to exercise the grant, not the authentication failure.
        const retireBeforeInboxWindow: typeof inbox = Object.assign(
          async function retireBeforeInboxWindow(
            ...args: Parameters<typeof inbox>
          ) {
            await f.pair.hp.revoke(f.pair.pairing);
            seen.push('retired');
            return await inbox(...args);
          },
          inbox,
        );
        Object.defineProperty(f.home.tenant, 'roamingInbox', {
          value: retireBeforeInboxWindow,
        });
        const receipt = lastReceipt(issued);
        const reset = mode === 'ordinary'
          ? await syncInbox(f, 'home', token, receipt)
          : await slideInbox(f, 'home', token, {
            pos: String(issued.body.pos),
            since: receipt,
          });
        assertEquals(seen, ['retired']);
        assertEquals(reset.status, 400, JSON.stringify(reset.body));
        assertEquals(reset.body.errcode, 'M_UNKNOWN_POS');
        for (const side of [f.home, f.edge]) {
          const db = await side.store.tenant(side.tenant.serverName);
          assertEquals(
            await db.query('SELECT target FROM roaming_inbox_acks'),
            [],
          );
        }
      },
      true,
      undefined,
      true,
    );
  });
}

Deno.test('inbox room reset propagates an identity mismatch for a non-retired grant', async () => {
  await withRoamingHttp(
    async (f) => {
      await bindPair(f);
      await loginDevice(f, 'home', 'PHONE');
      const device = await deviceIdentity(f.home.tenant, 'alice', 'PHONE');
      const { hp, pairing } = f.pair;
      const binding = await hp.connection(pairing);
      Object.defineProperty(hp, 'connection', {
        value: function incompletePairing() {
          return Promise.resolve({ ...binding, state: 'granting' });
        },
      });
      const error = await assertRejects(
        () =>
          acknowledgeOnRoomReset(f.home, device, undefined, undefined, {
            kind: 'ordinary',
            token: 'unused-receipt',
          }),
        LinkError,
        'inactive roaming grant',
      );
      assertEquals(error.code, 'LINK_IDENTITY_MISMATCH');
    },
    true,
    undefined,
    true,
  );
});

Deno.test('inbox review: connected handovers leave no live request rows once issued receipts are returned', async () => {
  await withRoamingHttp(
    async (f) => {
      await bindPair(f);
      const token = await loginDevice(f, 'home', 'PHONE');
      await submit(f, 'home', 'first');
      await exchangeTargets(f);
      const page = await slideInbox(f, 'edge', token);
      assertEquals(markers(page), ['first']);
      assertEquals(
        markers(
          await slideInbox(f, 'home', token, { since: lastReceipt(page) }),
        ),
        [],
      );
      assertEquals(markers(await syncInbox(f, 'edge', token)), []);
      for (const side of [f.home, f.edge]) {
        const db = await side.store.tenant(side.tenant.serverName);
        const requests = await db.query(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='roaming_inbox_requests'",
        );
        if (requests.length) {
          assertEquals(
            await db.query('SELECT id FROM roaming_inbox_requests'),
            [],
          );
        }
      }
    },
    true,
    undefined,
    true,
  );
});

Deno.test('inbox review: a missing held suffix cannot stall available material', async () => {
  await withRoamingHttp(
    async (f) => {
      await bindPair(f);
      const token = await loginDevice(f, 'home', 'PHONE');
      await submit(f, 'home', 'held');
      assertEquals(markers(await syncInbox(f, 'home', token)), ['held']);
      assertEquals(markers(await syncInbox(f, 'edge', token)), []);
      // Seed an already-admitted local inbox row. This deliberately does not
      // advance the independent selector stream carrying the missing target.
      const edgeDb = await f.edge.store.tenant(f.edge.tenant.serverName);
      const device = await deviceIdentity(f.edge.tenant, 'alice', 'PHONE');
      const homeDb = await f.home.store.tenant(f.home.tenant.serverName);
      const [{ source_id }] = await homeDb.query(
        'SELECT source_id FROM to_device_inbox',
      );
      // Start from the owner projection of a held issue whose independently
      // transferred material is still outstanding on this ingress.
      await edgeDb.tx(async (conn) => {
        const incarnation = await inboxDevice(conn, device);
        const scope = scopeKey({
          pairing: f.pair.pairing,
          revision: f.pair.revision,
          localpart: 'alice',
        });
        await conn.execute(
          'UPDATE roaming_inbox_windows SET page=? WHERE scope=? AND device=?',
          [JSON.stringify([source_id]), scope, incarnation],
        );
        assertEquals(
          await conn.query(
            'SELECT page FROM roaming_inbox_windows WHERE scope=? AND device=?',
            [scope, incarnation],
          ),
          [{ page: JSON.stringify([source_id]) }],
        );
      }, { mode: 'immediate' });
      await edgeDb.tx(
        (conn) =>
          insertRetainedMessage(conn, device, 'local-available', {
            type: 'm.test',
            sender: '@sender:origin.test',
            content: { marker: 'available' },
          }),
        { mode: 'immediate' },
      );
      const available = await slideInbox(f, 'edge', token, { limit: 1 });
      assertEquals(markers(available), ['available']);
      await exchangeTargets(f);
      const recovered = await slideInbox(f, 'edge', token, {
        since: lastReceipt(available),
      });
      assertEquals(markers(recovered), ['held']);
      assertEquals(
        markers(
          await slideInbox(f, 'edge', token, { since: lastReceipt(recovered) }),
        ),
        [],
      );
      assertEquals(markers(await syncInbox(f, 'home', token)), []);
    },
    true,
    undefined,
    true,
  );
});

for (const first of ['home', 'edge'] as const) {
  Deno.test(`roaming ${first} issue survives delivery switch without losing the exact target`, async () => {
    await withRoamingHttp(
      async (f) => {
        await bindPair(f);
        const token = await loginDevice(f, first, 'ROAM');
        await submit(f, first, 'retained');
        await exchangeTargets(f);
        // Both stores hold durable copies. Switch before the first delivery.
        const second = other(first);
        const initial = first === 'home'
          ? await slideInbox(f, second, token)
          : await syncInbox(f, second, token);
        assertEquals(
          markers(initial),
          ['retained'],
          'switched ingress must see the retained target',
        );
        const receipt = lastReceipt(initial);
        const returned = first === 'home'
          ? await slideInbox(f, first, token, {
            pos: String(initial.body.pos),
            since: receipt,
          })
          : await syncInbox(f, first, token, receipt);
        assertEquals(returned.status, 400);
        assertEquals(returned.body.errcode, 'M_UNKNOWN_POS');
        assertEquals(
          markers(await syncInbox(f, first, token)),
          [],
          'matching receipt before room reset must prevent reissue',
        );
      },
      true,
      undefined,
      true,
    );
  });
}

Deno.test('roaming receipts acknowledge exact page members, not a connection, foreign position or empty page', async () => {
  await withRoamingHttp(
    async (f) => {
      await bindPair(f);
      const login = await loginDevice(f, 'home', 'PHONE');
      const second = await loginDevice(f, 'edge', 'TABLET');
      await submit(f, 'home', 'first');
      await submit(f, 'home', 'second');
      await exchangeTargets(f);
      const page = await slideInbox(f, 'home', login, { limit: 1 });
      assertEquals(markers(page), ['first']);
      const since = lastReceipt(page);
      const empty = await slideInbox(f, 'edge', login, { since, limit: 0 });
      assertEquals(markers(empty), []);
      assertEquals(
        markers(
          await slideInbox(f, 'edge', login, { since: lastReceipt(empty) }),
        ),
        ['first'],
      );
      assertEquals(
        markers(
          await slideInbox(f, 'edge', login, { since, connection: 'wrong' }),
        ),
        ['first'],
      );
      assertEquals(
        markers(await slideInbox(f, 'edge', login, { since: since + 'x' })),
        ['first'],
      );
      const next = await slideInbox(f, 'edge', login, { since });
      assertEquals(markers(next), ['second']);
      assertEquals(markers(await syncInbox(f, 'home', second)), [
        'first',
        'second',
      ]);
      await slideInbox(f, 'home', login, {
        since: lastReceipt(next),
        pos: String(next.body.pos),
      });
      assertEquals(markers(await syncInbox(f, 'home', login)), []);
    },
    true,
    undefined,
    true,
  );
});

Deno.test('zero-limit roaming sliding sync publishes a position while the inbox is fenced', async () => {
  await withRoamingHttp(
    async (f) => {
      await bindPair(f);
      const token = await loginDevice(f, 'home', 'PHONE');
      await submit(f, 'home', 'retained');
      const issued = await slideInbox(f, 'home', token);
      assertEquals(markers(issued), ['retained']);
      await f.holdInbox();
      const db = await f.home.store.tenant(f.home.tenant.serverName);
      async function inboxState() {
        return {
          facts: await db.query(
            'SELECT fact FROM roaming_inbox_facts ORDER BY pos',
          ),
          legacyAcks: await db.query('SELECT * FROM device_ack'),
        };
      }
      const before = await inboxState();
      f.fence();
      const empty = await slideInbox(f, 'home', token, {
        pos: String(issued.body.pos),
        since: lastReceipt(issued),
        limit: 0,
      });
      assertEquals(markers(empty), []);
      assert(
        typeof empty.body.pos === 'string' &&
          empty.body.pos !== issued.body.pos,
      );
      assert(lastReceipt(empty) !== lastReceipt(issued));
      assertEquals(await inboxState(), before);
    },
    true,
    undefined,
    true,
  );
});

Deno.test('disconnected switch replays unconfirmed copies and retains new targets through received and applied reopen', async () => {
  await withRoamingHttp(
    async (f) => {
      await bindPair(f);
      const token = await loginDevice(f, 'home', 'PHONE');
      await submit(f, 'home', 'unconfirmed');
      await exchangeTargets(f);
      await f.disconnect();
      // Discard one real response. The other ingress has the retained copy.
      assertEquals(markers(await syncInbox(f, 'home', token)), ['unconfirmed']);
      const reread = await slideInbox(f, 'edge', token);
      assertEquals(markers(reread), ['unconfirmed']);
      assertEquals(
        markers(
          await slideInbox(f, 'edge', token, { since: lastReceipt(reread) }),
        ),
        [],
      );
      await submit(f, 'home', 'home-offline');
      await submit(f, 'edge', 'edge-offline');
      const lan = await syncInbox(f, 'home', token);
      assertEquals(markers(lan), ['unconfirmed', 'home-offline']);
      await f.holdInbox();
      await f.reconnect();
      await exchangeTargets(f);
      await f.receive('home', 5);
      await f.disconnect();
      await f.reconnect(true);
      await f.apply('home', 5);
      await f.disconnect();
      await f.reconnect(true);
      await f.ack('home', 5);
      f.resumeInbox();
      const reset = await syncInbox(f, 'edge', token, lastReceipt(lan));
      assertEquals(reset.body.errcode, 'M_UNKNOWN_POS');
      const outstanding = await syncInbox(f, 'edge', token);
      assertEquals(markers(outstanding), ['edge-offline']);
      assertEquals(
        markers(await syncInbox(f, 'edge', token, lastReceipt(outstanding))),
        [],
      );
      assertEquals(markers(await syncInbox(f, 'home', token)), []);
    },
    true,
    undefined,
    true,
  );
});

Deno.test('simultaneous ingress attempts cannot move an unacknowledged page into two new connected deliveries', async () => {
  await withRoamingHttp(
    async (f) => {
      await bindPair(f);
      const token = await loginDevice(f, 'home', 'PHONE');
      await submit(f, 'home', 'racing');
      await exchangeTargets(f);
      const competing = await Promise.all([
        syncInbox(f, 'home', token),
        slideInbox(f, 'edge', token),
      ]);
      assert(competing.every((r) => r.status === 200 || r.status === 503));
      const winners = competing.flatMap((r, i) =>
        r.status === 200 && markers(r).length ? [i] : []
      );
      assertEquals(winners.length, 1);
      const winner = winners[0], since = lastReceipt(competing[winner]);
      if (winner === 0) await syncInbox(f, 'edge', token, since);
      else await slideInbox(f, 'home', token, { since });
      assertEquals(markers(await syncInbox(f, 'home', token)), []);
      assertEquals(markers(await syncInbox(f, 'edge', token)), []);
    },
    true,
    undefined,
    true,
  );
});

Deno.test('retired receipt and frozen target never attach to a replacement device ID', async () => {
  await withRoamingHttp(
    async (f) => {
      await bindPair(f);
      const old = await loginDevice(f, 'home', 'PHONE');
      await submit(f, 'home', 'old-incarnation', 'PHONE');
      await exchangeTargets(f);
      const issued = await slideInbox(f, 'edge', old);
      assertEquals(markers(issued), ['old-incarnation']);
      await deleteDevices(f.home.tenant, 'alice', ['PHONE']);
      await f.transfer('home');
      assertEquals(
        (await slideInbox(f, 'edge', old, { since: lastReceipt(issued) }))
          .status,
        401,
      );
      const fresh = await loginDevice(f, 'home', 'PHONE');
      await submit(f, 'home', 'fresh-incarnation', 'PHONE');
      await exchangeTargets(f);
      assertEquals(
        markers(
          await slideInbox(f, 'edge', fresh, { since: lastReceipt(issued) }),
        ),
        ['fresh-incarnation'],
      );
    },
    true,
    undefined,
    true,
  );
});
