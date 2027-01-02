import { assertEquals, assertRejects } from '@std/assert';
import { recoveryPack } from '#engine/room/recovery-pack.ts';
import { replicaEventReads } from '#engine/room/replica-import.ts';
import { fetchBoundaryEvents } from '#engine/room/boundary-fetch.ts';
import type { EventRead } from '#engine/room/deps.ts';
import { fakeKeyResolver } from './fixtures/remote.ts';
import {
  fakeFetcher,
  makeRemoteServer,
  remoteEvent,
} from './fixtures/remote.ts';

Deno.test('retained fetch adapter: canceled local hits propagate cancellation', async () => {
  const room = '!retained:test';
  const peer = await makeRemoteServer('remote.test');
  const event = await remoteEvent(room, peer, '11', {
    type: 'm.room.message',
    sender: '@a:remote.test',
    content: {},
    prev_events: [],
    auth_events: [],
  });
  const fallback = fakeFetcher({});
  const fetcher = recoveryPack(
    {
      version: 1,
      roomId: room,
      roomVersion: '11',
      events: [event],
      boundaries: [],
    },
    room,
    fallback.fetcher,
  );
  const reason = new Error('canceled retained read');
  await assertRejects(
    () =>
      fetcher.event(
        event.event_id!,
        peer.name,
        room,
        AbortSignal.abort(reason),
      ),
    Error,
    reason.message,
  );
  assertEquals(fallback.calls.event, []);
});

Deno.test('retained fetch adapters: hits, typed fallback, wrong rooms and closed misses', async () => {
  const room = '!retained:test';
  const peer = await makeRemoteServer('remote.test');
  const event = await remoteEvent(room, peer, '11', {
    type: 'm.room.message',
    sender: '@a:remote.test',
    content: {},
    prev_events: [],
    auth_events: [],
  });
  const id = event.event_id!;
  const fallback = fakeFetcher({});
  let calls = 0;
  let next: EventRead = { kind: 'unavailable' };
  const signal = new AbortController().signal;
  fallback.fetcher.eventResult = (_id, _via, actualRoom, actualSignal) => {
    calls++;
    assertEquals(actualSignal, signal);
    assertEquals(actualRoom === room || actualRoom === '!wrong:test', true);
    return Promise.resolve(next);
  };
  fallback.fetcher.event = () => {
    throw new Error('nullable fallback must not run');
  };
  const fetcher = recoveryPack(
    {
      version: 1,
      roomId: room,
      roomVersion: '11',
      events: [event],
      boundaries: [{ eventId: id, state: [], authChain: [] }],
    },
    room,
    fallback.fetcher,
  );
  assertEquals(await fetcher.eventResult(id, peer.name, room, signal), {
    kind: 'found',
    pdu: event,
  });
  assertEquals(await fetcher.event(id, peer.name, room, signal), event);
  assertEquals(calls, 0);
  assertEquals(await fetcher.eventResult('$missing', peer.name, room, signal), {
    kind: 'unavailable',
  });
  assertEquals(calls, 1);
  assertEquals(await fetcher.event(id, peer.name, '!wrong:test', signal), null);
  assertEquals(calls, 2);
  for (
    const result of [
      { kind: 'absent' },
      { kind: 'invalid' },
      { kind: 'found', pdu: event },
    ] as EventRead[]
  ) {
    next = result;
    const before = calls;
    assertEquals(
      await fetcher.eventResult('$fallback', peer.name, room, signal),
      result,
    );
    assertEquals(calls, before + 1);
  }
  const forwarded: AbortSignal[] = [];
  fallback.fetcher.eventAuth = (_room, _id, _via, actualSignal) => {
    forwarded.push(actualSignal!);
    return Promise.resolve(null);
  };
  fallback.fetcher.missingEvents = (
    _room,
    _earliest,
    _latest,
    _limit,
    _via,
    actualSignal,
  ) => {
    forwarded.push(actualSignal!);
    return Promise.resolve([]);
  };
  await fetcher.eventAuth('!wrong:test', id, peer.name, signal);
  await fetcher.missingEvents('!wrong:test', [], [id], 10, peer.name, signal);
  assertEquals(forwarded, [signal, signal]);
  const reason = new Error('canceled adapter');
  const canceled = AbortSignal.abort(reason);
  const reads = [
    () => fetcher.eventResult(id, peer.name, room, canceled),
    () => fetcher.stateIds(room, id, peer.name, canceled),
    () => fetcher.state(room, id, peer.name, canceled),
    () => fetcher.eventAuth(room, id, peer.name, canceled),
    () => fetcher.missingEvents(room, [], [id], 10, peer.name, canceled),
  ];
  for (const read of reads) {
    await assertRejects(async () => await read(), Error, reason.message);
  }
  const pack = new Map([[id, event]]);
  const closed = replicaEventReads(pack, room);
  assertEquals(await closed.eventResult(id, peer.name, room), {
    kind: 'found',
    pdu: event,
  });
  assertEquals(await closed.event(id, peer.name, room), event);
  assertEquals(await closed.eventResult('$missing', peer.name, room), {
    kind: 'unavailable',
  });
  assertEquals(await closed.event('$missing', peer.name, room), null);
  assertEquals(await closed.eventResult(id, peer.name, '!wrong:test'), {
    kind: 'unavailable',
  });
  for (const read of [closed.eventResult, closed.event]) {
    await assertRejects(
      () => read(id, peer.name, room, canceled),
      Error,
      reason.message,
    );
  }
  assertEquals(
    await replicaEventReads(
      new Map([[id, { ...event, room_id: '!wrong:test' }]]),
      room,
    ).eventResult(id, peer.name, room),
    { kind: 'invalid' },
  );
  assertEquals(
    await replicaEventReads(
      new Map([[id, { ...event, event_id: '$wrong' }]]),
      room,
    ).eventResult(id, peer.name, room),
    { kind: 'invalid' },
  );
});

for (const source of ['bulk', 'individual'] as const) {
  for (const keyStatus of ['key-unavailable', 'invalid', 'verified'] as const) {
    Deno.test(`boundary retrieval: ${source} ${keyStatus} retains verification provenance`, async () => {
      const room = '!boundary:test';
      const peer = await makeRemoteServer('remote.test');
      const event = await remoteEvent(room, peer, '11', {
        type: 'm.room.topic',
        state_key: '',
        sender: '@a:remote.test',
        content: {},
        prev_events: [],
        auth_events: [],
      });
      const id = event.event_id!;
      const keys = fakeKeyResolver(peer);
      keys.eventSignatureStatus = () => Promise.resolve(keyStatus);
      const fake = fakeFetcher({
        ...(source === 'bulk'
          ? {
            state: new Map([['$tip', { state: [event], authChain: [event] }]]),
          }
          : {}),
        event: new Map([[id, event]]),
      });
      const result = await fetchBoundaryEvents([id], 1, {
        roomId: room,
        at: '$tip',
        via: peer.name,
        version: '11',
        fetcher: fake.fetcher,
        keys,
        concurrency: 1,
        active: () => true,
        read: (op) => op(),
      });
      assertEquals(result?.events.has(id), keyStatus === 'verified');
      assertEquals(result?.unresolved.has(id), keyStatus === 'key-unavailable');
      assertEquals(result?.invalid.has(id), keyStatus === 'invalid');
      assertEquals(
        fake.calls.event.length,
        source === 'bulk' && keyStatus === 'verified' ? 0 : 1,
      );
    });
  }
}

Deno.test('boundary retrieval: a valid individual fallback clears unavailable bulk keys', async () => {
  const room = '!fallback:test';
  const peer = await makeRemoteServer('remote.test');
  const event = await remoteEvent(room, peer, '11', {
    type: 'm.room.topic',
    state_key: '',
    sender: '@a:remote.test',
    content: {},
    prev_events: [],
    auth_events: [],
  });
  const id = event.event_id!;
  const fake = fakeFetcher({
    state: new Map([['$tip', { state: [event], authChain: [] }]]),
    event: new Map([[id, event]]),
  });
  let attempts = 0;
  const keys = fakeKeyResolver(peer);
  keys.eventSignatureStatus = () =>
    Promise.resolve(++attempts === 1 ? 'key-unavailable' : 'verified');
  const result = await fetchBoundaryEvents([id], 1, {
    roomId: room,
    at: '$tip',
    via: peer.name,
    version: '11',
    fetcher: fake.fetcher,
    keys,
    concurrency: 1,
    active: () => true,
    read: (op) => op(),
  });
  assertEquals(result?.events.has(id), true);
  assertEquals(result?.unresolved.size, 0);
  assertEquals(result?.invalid.size, 0);
  assertEquals(fake.calls.event, [id]);
});

Deno.test('boundary retrieval: identity mismatch is invalid and cancellation/local failures propagate', async () => {
  const room = '!identity:test';
  const peer = await makeRemoteServer('remote.test');
  const event = await remoteEvent(room, peer, '11', {
    type: 'm.room.topic',
    state_key: '',
    sender: '@a:remote.test',
    content: {},
    prev_events: [],
    auth_events: [],
  });
  const fake = fakeFetcher({ event: new Map([['$wrong-id', event]]) });
  const options = {
    roomId: room,
    at: '$tip',
    via: peer.name,
    version: '11',
    fetcher: fake.fetcher,
    keys: fakeKeyResolver(peer),
    concurrency: 1,
    active: () => true,
    read: <T>(op: () => Promise<T | null>) => op(),
  };
  const result = await fetchBoundaryEvents(['$wrong-id'], 1, options);
  assertEquals(result?.events.size, 0);
  assertEquals([...result!.invalid], ['$wrong-id']);
  const fault = new Error('local read failed');
  fake.fetcher.eventResult = () => Promise.reject(fault);
  await assertRejects(
    () => fetchBoundaryEvents(['$wrong-id'], 1, options),
    Error,
    fault.message,
  );
  const reason = new Error('boundary canceled');
  await assertRejects(
    () =>
      fetchBoundaryEvents(['$wrong-id'], 1, {
        ...options,
        signal: AbortSignal.abort(reason),
      }),
    Error,
    reason.message,
  );
});
