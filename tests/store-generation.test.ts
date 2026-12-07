import { assertEquals, assertStrictEquals } from '@std/assert';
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
