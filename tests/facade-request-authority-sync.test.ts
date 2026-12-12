import { assertEquals } from '@std/assert';
import { closeApp, openReplicaApp } from '#engine/app.ts';
import { setConfigForTests } from '#engine/config.ts';
import {
  AuthLinkHealth,
  FacadeAuth,
  facadeAuthRequest,
} from '#engine/facade/auth.ts';
import { DirectoryReplicas } from '#engine/facade/directory.ts';
import { DomainOperations } from '#engine/facade/domain.ts';
import { enrolledTenant } from '#engine/facade/identity.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import { keyStore } from '#engine/federation/keys.ts';
import { createRoom } from '#engine/room/create.ts';
import { roomSchema } from '#engine/room/index.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { Conn } from '#engine/store/db.ts';
import { openStore, type Store } from '#engine/store/index.ts';
import { syncFor } from '#engine/syncfeed.ts';
import { DEFAULT_ROOM_FILTER } from '#engine/tenant/filters.ts';
import { tenantSchema } from '#engine/tenant/index.ts';
import { fixture } from './support/facade-device-link-fixture.ts';

Deno.test('request authority is captured once for an initial sync across three rooms', async function initialSyncAuthorityReads() {
  const f = await fixture();
  const query = Conn.prototype.query;
  let edge: Store | undefined;
  try {
    const exporter = new DomainOperations(f.home, f.ht, f.hp);
    const importer = new DomainOperations(f.edge, f.et, f.fp, f.node);
    for (const record of await exporter.bootstrap('alice', f.bundle.id)) {
      await f.ej.receive('home', [record]);
      await importer.apply(f.ej, record);
    }
    await f.edge.close();
    edge = await openStore({
      dir: `${f.dir}/edge`,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 8,
      idleseconds: 300,
    }, {
      schemas: { server: serverSchema, tenant: tenantSchema, room: roomSchema },
    });
    setConfigForTests({
      server: { name: 'logical.test', role: 'facade' },
      facade: { phase: 'f2', nodeid: 'edge_a' },
      encryption: { allowunencryptedcreation: true },
    });
    const server = await edge.server();
    const pairings = new Pairings(
      server,
      f.node.signer(),
      f.node.publicKey,
      'b'.repeat(64),
      f.node,
    );
    const ingress = new FacadeAuth(
      server,
      pairings,
      f.node,
      new AuthLinkHealth({ notify: 'websocket', pollseconds: 1 }),
      {
        replicatecredentials: false,
        allowstaleauth: false,
        authmaxstalehours: 0,
      },
    );
    const tenant = await enrolledTenant(
      edge,
      pairings,
      'logical.test',
      'edge_a',
      ingress,
    );
    const directory = new DirectoryReplicas(
      server,
      pairings,
      tenant.serverName,
    );
    const app = await openReplicaApp(edge, tenant, {
      requireReadScope: (scope, absent) =>
        directory.requireReadScope(scope, absent),
      prepareReadRoomScope: (room, absent) =>
        directory.prepareReadRoomScope(room, absent),
      requireScope: (scope, absent) => directory.requireScope(scope, absent),
      prepareRoomScope: (room, absent) =>
        directory.prepareRoomScope(room, absent),
      signer: f.node.signer(),
      keys: keyStore(server, { signer: f.node.signer() }),
      publicRooms: () => Promise.resolve(false),
      keyDocument: () => Promise.reject(new Error('unused')),
    });
    const userId = '@alice:logical.test';
    const rooms = [];
    for (const name of ['One', 'Two', 'Three']) {
      rooms.push(
        (await createRoom(
          app.store,
          { creator: userId, name },
          f.node.signer(),
        )).roomId,
      );
    }
    let grants = 0;
    let pairingReads = 0;
    Conn.prototype.query = function countSyncAuthority(sql, values) {
      if (
        sql ===
          "SELECT state,grant_json FROM facade_pairings WHERE id=? AND side='facade'"
      ) grants++;
      if (
        sql ===
          "SELECT * FROM facade_pairings WHERE side='facade' AND state='paired'"
      ) pairingReads++;
      return query.call(this, sql, values);
    };
    const sync = facadeAuthRequest<Deno.NetAddr>(async function initialSync() {
      return Response.json(
        await syncFor({
          userId,
          deviceId: null,
          since: null,
          timeoutMs: 0,
          filter: DEFAULT_ROOM_FILTER,
          fullState: false,
        }),
      );
    });
    const response = await sync(
      new Request('http://logical.test/_matrix/client/v3/sync'),
      {
        remoteAddr: { transport: 'tcp', hostname: '127.0.0.1', port: 1 },
        completed: Promise.resolve(),
      },
    );
    const syncBody = await response.json();
    assertEquals(Object.keys(syncBody.rooms.join).sort(), rooms.sort());
    assertEquals([grants, pairingReads], [1, 1]);
  } finally {
    Conn.prototype.query = query;
    await closeApp();
    await edge?.close();
    await f.close();
    setConfigForTests({});
  }
});
