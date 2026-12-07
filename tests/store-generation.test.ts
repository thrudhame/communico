import { assertEquals, assertNotMatch, assertStrictEquals } from '@std/assert';
import {
  currentGeneration,
  storedRoomLease,
} from '#engine/store/generation.ts';
import { roomSource } from '#engine/store/projection-sources.ts';

Deno.test('currentGeneration selects original native room leases on main', () => {
  const generation = currentGeneration({});
  assertStrictEquals(generation, currentGeneration({}));
  const roomId = '!native:example.org';
  assertEquals(generation.room(roomId), {
    roomId,
    fileId: roomId,
    projectionId: roomId,
  });
  assertEquals(generation.rooms([roomId]), [roomId]);
  assertEquals(generation.rooms([]), []);
  assertEquals(generation.projectedRooms([roomId]), [generation.room(roomId)]);
  assertEquals(generation.projectedRooms([]), []);
  assertEquals(storedRoomLease(roomId), generation.room(roomId));
});

Deno.test('equal room positions in distinct leases have distinct sources', () => {
  const primary = currentGeneration({}).room('!native:example.org');
  const other = { ...primary, fileId: 'other-file', projectionId: 'other' };
  assertEquals(roomSource('room', primary), 'room:!native:example.org');
  assertEquals(roomSource('room', other), 'room:other');
  assertEquals(roomSource('push-context', other), 'push-context:other');
  assertEquals(roomSource('receipt-graph', other), 'receipt-graph:other');
});

Deno.test('native link placement keeps pairing and node incarnation distinct', () => {
  const generation = currentGeneration({});
  const identity = {
    pairing: 'enrollment',
    node: 'edge',
    nodeIncarnation: 'edge-boot-independent',
  };
  const facade = generation.linkPlacement({ ...identity, side: 'facade' });
  const home = generation.linkPlacement({ ...identity, side: 'home' });
  assertEquals(facade.inbound, {
    peer: 'home',
    source: 'home',
    incarnation: identity.pairing,
  });
  assertEquals(home.inbound, { peer: 'edge', ...facade.outbound });
  assertEquals(home.outbound, {
    source: 'home',
    incarnation: identity.pairing,
  });
  assertEquals(facade.outbound, {
    source: 'edge',
    incarnation: identity.nodeIncarnation,
  });
});

Deno.test('client consumers leave native publication SQL to the server owner', async () => {
  for (const area of ['client', 'sliding-sync']) {
    const directory = new URL(`../api/engine/${area}/`, import.meta.url);
    for await (const entry of Deno.readDir(directory)) {
      if (!entry.isFile || !entry.name.endsWith('.ts')) continue;
      assertNotMatch(
        await Deno.readTextFile(new URL(entry.name, directory)),
        /\b(?:FROM|JOIN)\s+(?:feed|event_index|memberships|prejoin_memberships|presence|presence_observations)\b/i,
        `${area}/${entry.name} must use the publication read owner`,
      );
    }
  }
});
