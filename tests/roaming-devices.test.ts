import { assert, assertEquals } from '@std/assert';
import { config } from '#engine/config.ts';
import {
  deviceIdentity,
  replayTransaction,
  transactionPayload,
  transactionSubmission,
} from '#engine/tenant/txns.ts';
import { deleteDevices, updateDeviceName } from '#engine/tenant/devices.ts';
import { validateUpload } from '#engine/tenant/e2ee.ts';
import { publicDeviceKeys } from '#engine/tenant/device-operations.ts';
import {
  other,
  type RoamingHttp,
  sides,
  withRoamingHttp,
} from './support/roaming-http.ts';
import { createRoom } from '#engine/room/create.ts';
import { openRoom } from '#engine/room/index.ts';
import { exportReplicaRoom, importReplicaRoom } from '#engine/room/replica.ts';
import { acceptLocal } from '#engine/room/ingest.ts';
import { setRoomHooks } from '#engine/room/hooks.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
  verifyJson,
} from '#engine/signing-primitives.js';
import { redact } from '#engine/eventid.ts';
import type { KeyResolver } from '#engine/room/deps.ts';
import { project } from '#engine/server/project.ts';
import { registerRoom } from '#engine/server/registry.ts';

async function login(f: RoamingHttp, side: typeof sides[number], id: string) {
  const staged = f.waitForStage(side);
  const pending = f.login(side, id);
  await Promise.race([staged, pending]);
  await f.transfer(side);
  const result = await pending;
  assertEquals(result.status, 200);
  assert(typeof result.body.access_token === 'string');
  return result.body.access_token;
}

async function sharedRoom(f: RoamingHttp) {
  const self = f.home.tenant.serverName;
  const user = '@alice:' + self;
  const { roomId } = await createRoom(
    f.home.store,
    { creator: user },
    f.home.tenant.signer(),
  );
  const home = await openRoom(f.home.store, roomId);
  const keys: KeyResolver = {
    async verifyEventSignature({ server, keyId, roomVersion, pdu }) {
      const found = sides.map((side) => f[side].tenant).find((tenant) =>
        tenant.serverName === server && tenant.keyId === keyId
      );
      if (!found) return false;
      const signed = redact(
        pdu as unknown as Record<string, unknown>,
        roomVersion,
      );
      delete signed.event_id;
      signed.signatures = pdu.signatures;
      return await verifyJson(
        signed,
        server,
        keyId,
        await importPublicKeyFromRaw(matrixBase64(found.publicB64, 32)),
      );
    },
  };
  const manifest = await exportReplicaRoom(home, self);
  await importReplicaRoom(f.edge.store, manifest, { self, keys });
  return {
    self,
    user,
    roomId,
    home,
    edge: await openRoom(f.edge.store, roomId),
    keys,
  };
}

Deno.test('connected switch retries the original signed room transaction', async () => {
  setRoomHooks({ project, register: registerRoom, enroll: () => {} });
  await withRoamingHttp(async (f) => {
    const deviceId = 'TXN';
    await login(f, 'home', deviceId);
    const room = await sharedRoom(f);
    const endpoint = {
      kind: 'send',
      roomId: room.roomId,
      eventType: 'm.room.message',
    } as const;
    const content = { msgtype: 'm.text', body: 'original result' };
    const payload = transactionPayload(content);
    const send = async (
      side: typeof sides[number],
      origin_server_ts: number,
    ) => {
      const { tenant } = f[side];
      const device = await deviceIdentity(tenant, 'alice', deviceId);
      const replay = await replayTransaction(
        tenant,
        device,
        endpoint,
        'stable-txn',
        payload,
      );
      if (replay !== null) return replay;
      const submission = transactionSubmission(
        tenant,
        device,
        endpoint,
        'stable-txn',
        payload,
      )!;
      const result = await acceptLocal(
        room[side],
        {
          type: endpoint.eventType,
          sender: room.user,
          content,
          origin_server_ts,
        },
        tenant.signer(),
        submission,
      );
      assertEquals(result.standing, 'accepted');
      return result.eventId;
    };
    const original = await send('home', 20);
    await f.transfer('home');
    const retry = await send('edge', 10);
    assertEquals(retry, original);
  }, true);
});

for (const first of sides) {
  Deno.test(`roaming exact ID: home wins concurrent enrollment when ${first} sends first`, async () => {
    await withRoamingHttp(async (f) => {
      const id = 'EXACT_COLLISION';
      await f.disconnect();
      const tokens = await Promise.all(sides.map(async (side) => {
        const result = await f.login(side, id);
        assertEquals(result.status, 200);
        assert(typeof result.body.access_token === 'string');
        assertEquals(
          (await f.call(side, 'account/whoami', result.body.access_token))
            .status,
          200,
        );
        return result.body.access_token;
      }));
      const incarnation = async (side: typeof sides[number]) => {
        const db = await f[side].store.tenant('logical.test');
        const [row] = await db.query(
          'SELECT incarnation FROM authority_devices WHERE localpart=? AND device_id=?',
          ['alice', id],
        );
        assert(typeof row?.incarnation === 'string');
        return row.incarnation;
      };
      const winner = await incarnation('home');
      const loser = await incarnation('edge');
      assert(winner !== loser);
      await f.reconnect();
      await f.transfer(first);
      await f.transfer(other(first));
      await f.transfer(first);
      for (const side of sides) {
        assertEquals(await incarnation(side), winner);
        assertEquals(
          (await f.call(side, 'account/whoami', tokens[0])).status,
          200,
        );
        const retired = await f.call(side, 'account/whoami', tokens[1]);
        assertEquals(retired.status, 401);
        assertEquals(retired.body.errcode, 'M_UNKNOWN_TOKEN');
        assertEquals(retired.body.soft_logout, true);
        const db = await f[side].store.tenant('logical.test');
        assertEquals(
          (await db.query('SELECT kind FROM authority_facts WHERE id=?', [
            loser,
          ]))[0]?.kind,
          'device',
        );
        const dispositions = await db.query(
          `SELECT DISTINCT
          json_extract(retired.value, '$.winner') AS winner,
          json_extract(retired.value, '$.reason') AS reason
          FROM facade_link_applications a JOIN json_each(a.result_json, '$.retired') retired
          WHERE json_extract(retired.value, '$.incarnation')=?`,
          [loser],
        );
        assertEquals(dispositions, [{
          winner,
          reason: 'concurrent-device-id',
        }]);
      }
    }, true);
  });
}

for (const creator of sides) {
  const writer = other(creator);
  Deno.test(`roaming ${creator} device: peer rename and public keys converge, concurrent deletion wins`, async () => {
    await withRoamingHttp(async (f) => {
      const id = 'ROAMING';
      const token = await login(f, creator, id);
      const device = await deviceIdentity(f[writer].tenant, 'alice', id);
      const rename = (side: typeof sides[number], name: string) =>
        updateDeviceName(f[side].tenant, 'alice', id, name);
      const name = async (side: typeof sides[number]) =>
        (await f[side].tenant.tx((tx) => tx.devices.byId(id, 'alice')))
          ?.display_name;
      assertEquals((await f.call(writer, 'account/whoami', token)).status, 200);
      assertEquals(await rename(writer, 'peer name'), true);
      const key = {
        user_id: '@alice:logical.test',
        device_id: id,
        algorithms: [],
        keys: { ['ed25519:' + id]: 'public-device-key' },
        signatures: {},
      };
      await f[writer].tenant.tx((tx) =>
        tx.e2ee.upload(
          device,
          validateUpload({ device_keys: key }, key.user_id, id, config().e2ee),
        )
      );
      await f.transfer(writer);
      await f.transfer('home');
      for (const side of sides) {
        assertEquals(await name(side), 'peer name');
        const keys = await (await f[side].store.tenant('logical.test'))
          .tx((conn) => publicDeviceKeys(conn, 'alice'));
        assert(keys !== null);
        assertEquals(keys.map((row) => JSON.parse(row.key_json)), [key]);
      }

      await f.disconnect();
      await deleteDevices(f[creator].tenant, 'alice', [id]);
      assertEquals(await rename(writer, 'stale name'), true);
      await f.reconnect();
      await f.transfer(writer);
      await f.transfer(creator);
      await f.transfer(writer);
      for (const side of sides) {
        assertEquals(await name(side), undefined);
        assertEquals((await f.call(side, 'account/whoami', token)).status, 401);
      }
    }, true);
  });
}
