// The recorder goes through the same HTTP and authenticated link consumers as
// the native roaming fixture. The cold verifier has no client bearer or token.
import { assert, assertEquals } from '@std/assert';
import { Journal } from '#engine/facade/journal.ts';
import { LINK_SUPPORTED } from '#engine/facade/protocol.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { openStore } from '#engine/store/index.ts';
import { tenantSchema } from '#engine/tenant/index.ts';
import { receiptHash } from '#engine/tenant/roaming-inbox.ts';
import { withRoamingHttp } from '#tests/support/roaming-http.ts';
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
} from '#tests/support/roaming-inbox.ts';
import { nodeId, server } from '#tests/support/roaming-pair.ts';

type Fact = {
  step: 'intake' | 'issue' | 'delivery' | 'pending';
  id: number;
  receipt?: string;
  pairing?: string;
  revision?: number;
};
export const roamingMarks = 4;

export async function recordRoaming(
  facade: string,
  home: string,
  ack: (fact: Fact) => Promise<void>,
) {
  await withRoamingHttp(
    async (f) => {
      await bindPair(f);
      const phone = await loginDevice(f, 'edge', 'PHONE');
      const tablet = await loginDevice(f, 'home', 'TABLET');
      await f.disconnect();
      await submit(f, 'edge', 'power-phone', 'PHONE');
      await ack({ step: 'intake', id: 1 });
      const offline = await slideInbox(f, 'edge', phone);
      assertEquals(markers(offline), ['power-phone']);
      // No receipt returned. A disconnected retry may replay.
      assertEquals(markers(await slideInbox(f, 'edge', phone)), [
        'power-phone',
      ]);
      await f.reconnect();
      await exchangeTargets(f);
      const issued = await slideInbox(f, 'edge', phone);
      assertEquals(markers(issued), ['power-phone']);
      const since = lastReceipt(issued);
      const receipt = receiptHash({
        kind: 'sliding',
        connection: 'encryption',
        token: since,
      });
      await ack({ step: 'issue', id: 2, receipt });
      const reset = await slideInbox(f, 'home', phone, {
        pos: String(issued.body.pos),
        since,
      });
      assertEquals(reset.body.errcode, 'M_UNKNOWN_POS');
      assertEquals(markers(await syncInbox(f, 'edge', phone)), []);
      await ack({
        step: 'delivery',
        id: 3,
        receipt,
        pairing: f.pair.pairing,
        revision: f.pair.revision,
      });
      await f.disconnect();
      await submit(f, 'home', 'power-tablet', 'TABLET');
      assertEquals(markers(await syncInbox(f, 'home', tablet)), [
        'power-tablet',
      ]);
      await ack({ step: 'pending', id: 4 });
    },
    true,
    undefined,
    true,
    { home, facade },
  );
}

const open = (dir: string) =>
  openStore({
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  }, { schemas: { tenant: tenantSchema, server: serverSchema } });

export async function verifyRoaming(
  facade: string,
  home: string,
  ledger: string,
  count: number,
) {
  const expected = (await Deno.readTextFile(ledger)).trim().split('\n').filter(
    Boolean,
  ).map((line) => JSON.parse(line) as Fact).slice(0, count);
  assertEquals(expected.length, count);
  const intake = expected.some((f) => f.step === 'intake');
  try {
    await Deno.stat(facade);
  } catch (cause) {
    if (!(cause instanceof Deno.errors.NotFound)) throw cause;
    assertEquals(intake, false, 'ACK_LOST roaming intake power-phone');
    return;
  }
  const store = await open(facade);
  try {
    const db = await replayTenant(() => store.tenant(server), intake);
    if (!db) return;
    assertEquals(Object.values((await db.query('PRAGMA integrity_check'))[0]), [
      'ok',
    ]);
    const targets = await db.query(
      "SELECT target_id,device_incarnation,state FROM to_device_targets WHERE json_extract(event_json,'$.content.marker')='power-phone'",
    );
    if (intake) {
      assertEquals(targets.length, 1, 'ACK_LOST roaming intake power-phone');
    }
    for (const target of targets) {
      const [tombstone] = await db.query(
        'SELECT 1 FROM roaming_inbox_acks WHERE device=? AND target=?',
        [String(target.device_incarnation), String(target.target_id)],
      );
      if (tombstone) {
        const proof = await db.query(
          'SELECT 1 FROM roaming_inbox_receipts r JOIN json_each(r.targets) j WHERE r.device=? AND r.confirmed=1 AND j.value=?',
          [String(target.device_incarnation), String(target.target_id)],
        );
        assert(proof.length > 0, 'ACK_WITHOUT_ISSUED_PROOF power-phone');
      }
    }
    for (const fact of expected.filter((f) => f.receipt)) {
      const [proof] = await db.query(
        'SELECT targets,confirmed FROM roaming_inbox_receipts WHERE receipt=?',
        [fact.receipt!],
      );
      assertEquals(
        JSON.parse(String(proof?.targets ?? '[]')),
        targets.map((target) => String(target.target_id)),
        'ACK_LOST roaming receipt power-phone',
      );
      if (fact.step === 'delivery') {
        assertEquals(
          proof.confirmed,
          1,
          'ACK_LOST roaming confirmation power-phone',
        );
        assertEquals(targets[0].state, 'ack');
        assertEquals(
          (await db.query('SELECT 1 FROM to_device_inbox WHERE source_id=?', [
            String(targets[0].target_id),
          ])).length,
          0,
          'confirmed target can replay',
        );
        const journal = new Journal(await store.server(), LINK_SUPPORTED);
        const stream = {
          source: 'home',
          incarnation: fact.pairing!,
          stream: `roaming:v5:${fact.revision}:@alice:${server}`,
        };
        assert(
          (await journal.heads('home', 'in', stream)).applied.sequence > 0,
          'connected reconciliation cut not durable',
        );
      }
    }
  } finally {
    await store.close();
  }
  if (expected.some((f) => f.step === 'pending')) {
    const surviving = await open(home);
    try {
      const db = await surviving.tenant(server);
      const pending = await db.query(
        `SELECT state FROM to_device_targets t JOIN to_device_inbox i ON i.source_id=t.target_id
        WHERE json_extract(t.event_json,'$.content.marker')='power-tablet'`,
      );
      assertEquals(
        pending,
        [{ state: 'pending' }],
        'outside pending target lost',
      );
      const journal = new Journal(await surviving.server(), LINK_SUPPORTED);
      assert(
        (await journal.streams(nodeId, 'in')).some((stream) =>
          stream.stream.startsWith('roaming:v5:')
        ),
      );
    } finally {
      await surviving.close();
    }
  }
}
