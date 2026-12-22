import { assertEquals } from '@std/assert';
import { setConfigForTests } from '#engine/config.ts';
import {
  isRoomReplicatedForNodes,
  waitForRoomReplicaReady,
} from '#engine/facade/invite-readiness.ts';
import type { Database } from '#engine/store/db.ts';
import type { Store } from '#engine/store/index.ts';

const roomId = '!room:haven.example';
const roomScope = 'room:' + roomId;
const nodes = ['edge_1', 'edge_2'];

function acknowledged(peer: string, scope: string) {
  return {
    peer,
    scope,
    direction: 'out',
    ready: true,
    applied: { sequence: 1 },
  };
}

function pairingRegistry(
  rows: Awaited<ReturnType<Database['query']>>,
): Database {
  function unexpected(): never {
    throw new Error('Unexpected database operation');
  }
  return {
    path: 'pairing registry stub',
    query: () => Promise.resolve(rows),
    tx: unexpected,
    execute: unexpected,
    exec: unexpected,
  };
}

Deno.test('room readiness requires an outbound directory and exact room ACK', () => {
  const [peer] = nodes;
  const directory = acknowledged(peer, 'directory');
  const room = acknowledged(peer, roomScope);
  for (
    const streams of [
      [room],
      [directory],
      [directory, acknowledged(peer, 'room:!other:haven.example')],
      [directory, { ...room, direction: 'in' }],
      [directory, { ...room, ready: false }],
      [directory, { ...room, applied: { sequence: 0 } }],
    ]
  ) {
    assertEquals(isRoomReplicatedForNodes({ streams }, [peer], roomId), false);
  }
  assertEquals(
    isRoomReplicatedForNodes({ streams: [directory, room] }, [peer], roomId),
    true,
  );
});

Deno.test('room readiness requires both ACKs from every selected Facade', () => {
  const [first, second] = nodes;
  const streams = [
    acknowledged(first, 'directory'),
    acknowledged(first, roomScope),
    acknowledged(second, 'directory'),
  ];
  assertEquals(isRoomReplicatedForNodes({ streams }, nodes, roomId), false);
  streams.push(acknowledged(second, roomScope));
  assertEquals(isRoomReplicatedForNodes({ streams }, nodes, roomId), true);
});

Deno.test('a standalone Home skips the replica wait without reading the store', async () => {
  setConfigForTests({ server: { role: 'home' }, facade: { nodes: [] } });
  try {
    assertEquals(
      await waitForRoomReplicaReady({} as Store, {} as Database, roomId),
      true,
    );
  } finally {
    setConfigForTests({});
  }
});

Deno.test('a Home with only pending or unconfigured peers skips progress polling', async () => {
  const server = pairingRegistry([
    { id: 'pending', node: 'edge_1', state: 'pending', revision: 1 },
    { id: 'unconfigured', node: 'edge_other', state: 'paired', revision: 2 },
  ]);
  setConfigForTests({ server: { role: 'home' }, facade: { nodes } });
  try {
    assertEquals(
      await waitForRoomReplicaReady({} as Store, server, roomId),
      true,
    );
  } finally {
    setConfigForTests({});
  }
});

Deno.test('cancelling the wait exits even while a progress read is pending', async () => {
  const server = pairingRegistry([
    { id: 'pairing', node: 'edge_1', state: 'paired', revision: 1 },
  ]);
  const controller = new AbortController();
  const reading = Promise.withResolvers<void>();
  const rooms = Promise.withResolvers<string[]>();
  const store = {
    rooms() {
      reading.resolve();
      return rooms.promise;
    },
  } as Store;
  setConfigForTests({ server: { role: 'home' }, facade: { nodes } });
  try {
    const waiting = waitForRoomReplicaReady(store, server, roomId, {
      signal: controller.signal,
    });
    await Promise.race([reading.promise, waiting]);
    controller.abort();
    assertEquals(await waiting, false);
  } finally {
    rooms.resolve([]);
    setConfigForTests({});
  }
});
