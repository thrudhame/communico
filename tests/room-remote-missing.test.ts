// tests/room-remote-missing.test.ts — the missing-prev recovery ladder
// (3c-1): the get_missing_events request shape (earliest = our
// extremities), answers landing live in depth order, pending + waits and
// the resume driver, the /state_ids + /event pack with the imported
// boundary, the chase naming the gap tip BEHIND a held event, the
// terminal format drop (no fallthrough) and the corrupted auth chain.
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from '@std/assert';
import type { Pdu } from '#engine/pdu.ts';
import type { RemoteDeps } from '#engine/room/deps.ts';
import { type Room, roomSchema } from '#engine/room/index.ts';
import { ingestRemote } from '#engine/room/remote.ts';
import { ingestInTx } from '#engine/room/ingest.ts';
import { buildInTx } from '#engine/room/build.ts';
import { openStore, type Store } from '#engine/store/index.ts';
import { genesis } from './fixtures/genesis.ts';
import { authAt } from './fixtures/auth.ts';
import { testRemoteServer } from './fixtures/signer.ts';
import { UpstreamHttpError } from '#engine/net/upstream-error.ts';
import {
  fakeFetcher,
  fakeKeyResolver,
  makeRemoteServer,
  remoteEvent,
} from './fixtures/remote.ts';

const config = (dir: string) => ({
  dir,
  library: './.native/libturso_ffi.so',
  checkpointlogbytes: 65536,
  maxopenfiles: 8,
  idleseconds: 300,
});

async function withStore(
  fn: (store: Store) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  const store = await openStore(config(dir), {
    schemas: { room: roomSchema },
  });
  try {
    await fn(store);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function setup(
  store: Store,
  opts: {
    roomId?: string;
    deps?: Partial<RemoteDeps>;
    fetch?: Parameters<typeof fakeFetcher>[0];
  } = {},
) {
  const g = await genesis(store, {
    roomId: opts.roomId ?? '!missing:test',
    joinRule: 'public',
  });
  const server = await makeRemoteServer('remote.test');
  const user = '@rudy:remote.test';
  const { fetcher, calls } = fakeFetcher(opts.fetch ?? {});
  const deps: RemoteDeps = {
    keys: fakeKeyResolver(server),
    fetcher,
    self: g.signer.serverName,
    limits: { waitMs: 0, limit: 10, budgetMs: 8000 },
    ungroundedMs: 3_600_000,
    ...opts.deps,
  };
  const join = await remoteEvent(g.roomId, server, '11', {
    type: 'm.room.member',
    sender: user,
    state_key: user,
    content: { membership: 'join' },
    prev_events: [g.tipId],
    auth_events: await authAt(g.room, {
      type: 'm.room.member',
      sender: user,
      state_key: user,
      content: { membership: 'join' },
    }, g.tipId),
    origin_server_ts: 100,
  });
  const joined = await ingestRemote(g.room, [join], server.name, deps);
  assertEquals(joined[0].outcome, 'accepted');
  return { g, server, user, deps, calls, joinId: String(join.event_id) };
}

async function msg(
  s: Setup,
  body: string,
  prevIds: string[],
  depth: number,
): Promise<Pdu> {
  return await remoteEvent(s.g.roomId, s.server, '11', {
    type: 'm.room.message',
    sender: s.user,
    content: { msgtype: 'm.text', body },
    prev_events: prevIds,
    auth_events: await authAt(s.g.room, {
      type: 'm.room.message',
      sender: s.user,
      content: {},
    }, s.joinId),
    depth,
    origin_server_ts: 1000 + depth,
  });
}

async function frontierOf(room: Room): Promise<string[]> {
  return await room.tx(async (tx) => {
    const stay = await tx.segments.openStay();
    return stay === null ? [] : await tx.extremities.frontier(stay.id);
  });
}

async function ancestryFixture(store: Store) {
  const s = await setup(store);
  const held: Pdu[] = [];
  let previous = '$ancestry-unavailable';
  for (let n = 0; n < 8; n++) {
    const event = await msg(s, 'held ancestry ' + n, [previous], 100 + n);
    held.push(event);
    previous = event.event_id!;
  }
  assertEquals(
    (await ingestRemote(s.g.room, held, s.server.name, {
      ...s.deps,
      limits: { ...s.deps.limits, budgetMs: 0 },
    })).map((o) => o.outcome),
    Array(held.length).fill('pending'),
  );
  const pulled = await msg(s, 'shared pulled parent', [previous], 200);
  const batch = [];
  for (let n = 0; n < 4; n++) {
    batch.push(await msg(s, 'sibling ' + n, [pulled.event_id!], 201 + n));
  }
  const recording = fakeFetcher({ missingEvents: [pulled] });
  s.deps.fetcher = recording.fetcher;
  return { ...s, held, pulled, batch, recording };
}

Deno.test('ancestry owner: a long retained pending chain reaches its deepest boundary without recursive stack growth', async () => {
  await withStore(async (store) => {
    const s = await setup(store);
    const count = 12000;
    const bottom = '$long-chain-unavailable';
    // Seed retained graph metadata in the real native room file. Recovery reads
    // immutable edges, not these PDUs; the boundary sentinel stops before ingest.
    const db = await store.room(s.g.roomId);
    await db.tx(async (tx) => {
      for (let start = 0; start < count; start += 100) {
        const ids = Array.from(
          { length: Math.min(100, count - start) },
          (_, i) => start + i,
        );
        await tx.execute(
          'INSERT INTO events(id,pdu,type,state_key,sender,depth,origin_ts) VALUES ' +
            ids.map(() => '(?,?,?,NULL,?,?,?)').join(','),
          ids.flatMap((
            i,
          ) => [
            '$long-chain-' + i,
            '{}',
            'm.room.message',
            s.user,
            i + 100,
            1000,
          ]),
        );
        await tx.execute(
          'INSERT INTO prev_edges(event,prev,ord) VALUES ' +
            ids.map(() => '(?,?,0)').join(','),
          ids.flatMap((
            i,
          ) => [
            '$long-chain-' + i,
            i === 0 ? bottom : '$long-chain-' + (i - 1),
          ]),
        );
        await tx.execute(
          'INSERT INTO event_status(event,standing,grounding,origin,received_ts) VALUES ' +
            ids.map(() => "(?,'rejected','pending',?,1000)").join(','),
          ids.flatMap((i) => ['$long-chain-' + i, s.server.name]),
        );
      }
    });
    const pulled = await msg(s, 'after retained chain', [
      '$long-chain-' + (count - 1),
    ], count + 100);
    const pushed = await msg(
      s,
      'new delivery',
      [pulled.event_id!],
      count + 101,
    );
    const recording = fakeFetcher({ missingEvents: [pulled] });
    const deepest = new Error('deepest retained boundary reached');
    recording.fetcher.stateIds = (_room, at) => {
      assertEquals(at, bottom);
      throw deepest;
    };
    const error = await assertRejects(() =>
      ingestRemote(s.g.room, [pushed], s.server.name, {
        ...s.deps,
        fetcher: recording.fetcher,
        // The fixture's disk capture is not a recursion-depth or product limit.
        limits: { ...s.deps.limits, budgetMs: 120000 },
      })
    );
    assertStrictEquals(error, deepest);
    assertEquals(
      await s.g.room.tx((tx) => tx.events.get(pushed.event_id!)),
      null,
    );
    assertEquals(await frontierOf(s.g.room), [s.joinId]);
  });
});

Deno.test('ancestry owner: siblings share direct-parent supply and failed boundary attempts', async () => {
  await withStore(async (store) => {
    const s = await ancestryFixture(store);
    const out = await ingestRemote(s.g.room, s.batch, s.server.name, s.deps);
    assertEquals(out.map((o) => o.outcome), Array(4).fill('pending'));
    assertEquals(out.map((o) => o.error), Array(4).fill(null));
    assertEquals(s.recording.calls.missingEvents.length, 1);
    assertEquals(
      s.recording.calls.stateIds.length,
      new Set(s.recording.calls.stateIds).size,
    );
    assertEquals(s.recording.calls.stateIds.length, s.held.length + 2);
    assertEquals(await frontierOf(s.g.room), [s.joinId]);
  });
});

Deno.test('ancestry owner: sibling recovery does not rehydrate the held ancestor prefix', async () => {
  await withStore(async (store) => {
    const s = await ancestryFixture(store);
    const held = new Set(s.held.map((pdu) => pdu.event_id!));
    const original = s.g.room.tx.bind(s.g.room);
    let reads = 0;
    s.g.room.tx = (fn) =>
      original((tx) => {
        const get = tx.events.get;
        tx.events.get = (id) => {
          if (held.has(id)) reads++;
          return get(id);
        };
        return fn(tx);
      });
    try {
      const out = await ingestRemote(s.g.room, s.batch, s.server.name, s.deps);
      assertEquals(out.map((o) => o.outcome), Array(4).fill('pending'));
      assert(
        reads <= held.size,
        `${reads} held PDU reads for ${held.size} ancestors`,
      );
    } finally {
      s.g.room.tx = original;
    }
  });
});

Deno.test('ancestry owner: a parent arriving during a boundary read invalidates missing facts', async () => {
  await withStore(async (store) => {
    const s = await setup(store);
    const parent = await msg(s, 'arrives while fetching', [s.joinId], 100);
    const pulled = await msg(
      s,
      'pulled above arrival',
      [parent.event_id!],
      101,
    );
    const child = await msg(s, 'pushed above arrival', [pulled.event_id!], 102);
    const recording = fakeFetcher({ missingEvents: [pulled] });
    s.deps.fetcher = recording.fetcher;
    const reads: string[] = [];
    recording.fetcher.stateIds = async (_room, at) => {
      reads.push(at);
      if (at === parent.event_id) {
        assertEquals(
          (await ingestRemote(s.g.room, [parent], s.server.name, {
            ...s.deps,
            limits: { ...s.deps.limits, budgetMs: 0 },
          }))[0].outcome,
          'accepted',
        );
      }
      return null;
    };
    const out = await ingestRemote(s.g.room, [child], s.server.name, s.deps);
    assertEquals(out[0].outcome, 'accepted');
    assertEquals(reads, [parent.event_id!]);
    assertEquals(await frontierOf(s.g.room), [child.event_id!]);
  });
});

Deno.test('ancestry owner: later pulled supply invalidates an earlier failed ancestry result', async () => {
  await withStore(async (store) => {
    const s = await setup(store);
    const far = await msg(s, 'new recoverable far', [s.joinId], 100);
    const parent = await msg(s, 'supplied later', [far.event_id!], 101);
    const first = await msg(s, 'first pulled', [parent.event_id!], 102);
    const second = await msg(s, 'second pulled', [parent.event_id!], 103);
    const recording = fakeFetcher({
      stateIds: new Map([[far.event_id!, {
        pduIds: [s.g.createId, s.joinId],
        authChainIds: [],
      }]]),
      event: new Map([[far.event_id!, far]]),
    });
    let replies = 0;
    recording.fetcher.missingEvents = () =>
      Promise.resolve(++replies === 1 ? [] : [parent]);
    s.deps.fetcher = recording.fetcher;
    const out = await ingestRemote(
      s.g.room,
      [first, second],
      s.server.name,
      s.deps,
      'pulled',
    );
    assertEquals(out.map((o) => o.outcome), ['accepted', 'accepted']);
    assertEquals(recording.calls.stateIds, [
      parent.event_id!,
      first.event_id!,
      far.event_id!,
    ]);
    assertEquals(
      await frontierOf(s.g.room),
      [first.event_id!, second.event_id!].sort(),
    );
  });
});

for (const source of ['fetch', 'verify']) {
  Deno.test(
    'missing: local ' + source +
      ' faults propagate without publishing pending evidence',
    async () => {
      await withStore(async (store) => {
        const s = await setup(store);
        const parent = await msg(s, 'missing-parent', [s.joinId], 50);
        const pushed = await msg(s, 'pushed', [String(parent.event_id)], 51);
        const fault = new Error('local missing ' + source);
        s.deps.fetcher.missingEvents = () => {
          if (source === 'fetch') throw fault;
          return Promise.resolve([parent]);
        };
        const keys = s.deps.keys;
        s.deps.keys = {
          verifyEventSignature: (args) => {
            if (args.pdu.content.body === 'missing-parent') throw fault;
            return keys.verifyEventSignature(args);
          },
        };
        assertStrictEquals(
          await assertRejects(() =>
            ingestRemote(s.g.room, [pushed], s.server.name, s.deps)
          ),
          fault,
        );
        assertEquals(await frontierOf(s.g.room), [s.joinId]);
        assertEquals(
          await s.g.room.tx((tx) => tx.events.get(String(pushed.event_id))),
          null,
        );
      });
    },
  );
}

Deno.test('missing: complete pushed batches need no recovery, including rejected and redaction parents', async (t) => {
  for (const kind of ['message', 'rejected', 'redaction']) {
    await t.step(kind, async () => {
      await withStore(async (store) => {
        const s = await setup(store);
        const parent = await remoteEvent(s.g.roomId, s.server, '11', {
          type: kind === 'rejected'
            ? 'm.room.power_levels'
            : kind === 'redaction'
            ? 'm.room.redaction'
            : 'm.room.message',
          sender: s.user,
          ...(kind === 'rejected' ? { state_key: '' } : {}),
          content: kind === 'redaction' ? { redacts: '$unknown' } : {},
          prev_events: [s.joinId],
          auth_events: await authAt(s.g.room, {
            type: kind === 'rejected'
              ? 'm.room.power_levels'
              : kind === 'redaction'
              ? 'm.room.redaction'
              : 'm.room.message',
            sender: s.user,
            content: {},
            ...(kind === 'rejected' ? { state_key: '' } : {}),
          }, s.joinId),
          depth: 100,
          origin_server_ts: 200,
        });
        const left = await msg(s, 'left', [String(parent.event_id)], 101);
        const right = await msg(s, 'right', [String(parent.event_id)], 102);
        const tip = await msg(s, 'merge', [
          String(left.event_id),
          String(right.event_id),
        ], 103);
        // Wire order is not dependency order; receipts retain input order.
        const batch = [tip, right, parent, left];
        const out = await ingestRemote(s.g.room, batch, s.server.name, s.deps);
        assertEquals(
          out.map((o) => o.eventId),
          batch.map((p) => String(p.event_id)),
        );
        assertEquals(out.map((o) => o.outcome), [
          'accepted',
          'accepted',
          kind === 'rejected' ? 'rejected' : 'accepted',
          'accepted',
        ]);
        assertEquals(s.calls.missingEvents, []);
        assertEquals(s.calls.stateIds, []);
        assertEquals(s.calls.event, []);
        assertEquals(s.calls.eventAuth, []);
        assertEquals(await frontierOf(s.g.room), [String(tip.event_id)]);
        await s.g.room.tx(async (tx) => {
          for (const pdu of batch) {
            assertEquals(
              (await tx.events.getStatus(String(pdu.event_id)))?.grounding,
              'grounded',
            );
          }
          if (kind === 'redaction') {
            assertEquals(
              (await tx.waits.of(String(parent.event_id))).map((w) => w.kind),
              ['redaction'],
            );
          }
        });
      });
    });
  }
});

Deno.test('missing: pushed parents cannot lend state recovery permission to a batch', async () => {
  await withStore(async (store) => {
    const s = await setup(store);
    const far = await msg(s, 'far', [s.joinId], 100);
    const parent = await msg(s, 'parent', [String(far.event_id)], 101);
    const tip = await msg(s, 'tip', [String(parent.event_id)], 102);
    const recording = fakeFetcher({
      stateIds: new Map([[String(far.event_id), {
        pduIds: [s.g.createId, s.joinId],
        authChainIds: [],
      }]]),
      event: new Map([[String(far.event_id), far]]),
    });
    s.deps.fetcher = recording.fetcher;
    const out = await ingestRemote(
      s.g.room,
      [tip, parent],
      s.server.name,
      s.deps,
    );
    assertEquals(out.map((o) => o.outcome), ['pending', 'pending']);
    assertEquals(out[0].error, null); // the child supplied its own direct parent
    assert(out[1].error?.includes('prev_events')); // the parent withheld its prev
    // The child already supplied its direct pushed parent. Only that parent
    // needs a missing-events read; neither may import withheld pushed state.
    assertEquals(recording.calls.missingEvents.length, 1);
    assertEquals(recording.calls.stateIds, []);
    assertEquals(recording.calls.event, []);
    assertEquals(await frontierOf(s.g.room), [s.joinId]);
  });
});

Deno.test('missing: request shape (earliest = our extremities); answers land live in depth order', async () => {
  await withStore(async (store) => {
    const s = await setup(store, { roomId: '!m1:test' });
    const p0 = await msg(s, 'p0', [s.joinId], 50);
    const p1 = await msg(s, 'p1', [String(p0.event_id)], 51);
    const recording = fakeFetcher({
      missingEvents: [p1, p0], // deliberately out of order
    });
    s.deps.fetcher = recording.fetcher;
    const pushed = await msg(s, 'pushed', [String(p1.event_id)], 52);
    const outcomes = await ingestRemote(
      s.g.room,
      [pushed],
      s.server.name,
      s.deps,
    );
    assertEquals(outcomes[0].outcome, 'accepted');
    // the request shape: one call, earliest = our extremities, latest =
    // the pushed event, limit = missinglimit
    assertEquals(recording.calls.missingEvents.length, 1);
    assertEquals(recording.calls.missingEvents[0].latest, [
      String(pushed.event_id),
    ]);
    assertEquals(recording.calls.missingEvents[0].earliest, [s.joinId]);
    assertEquals(recording.calls.missingEvents[0].limit, 10);
    // positions prove the ingest order: p0, p1, pushed
    const offsets = await s.g.room.tx(async (tx) => {
      const at = async (id: string) =>
        (await tx.segments.positionOf(id))?.offset ?? null;
      return {
        p0: await at(String(p0.event_id)),
        p1: await at(String(p1.event_id)),
        pushed: await at(String(pushed.event_id)),
      };
    });
    assert(
      offsets.p0 !== null && offsets.p1 !== null && offsets.pushed !== null,
    );
    assert(offsets.p0 < offsets.p1 && offsets.p1 < offsets.pushed);
    assertEquals(await frontierOf(s.g.room), [String(pushed.event_id)]);
  });
});

for (
  const answer of [
    'empty',
    'partial',
    'unavailable',
    'shared-gap',
    'nested-shared-gap',
    'parent-first-shared-gap',
  ]
) {
  Deno.test(
    'missing: pushed own prevs must be supplied before state recovery: ' +
      answer,
    async () => {
      await withStore(async (store) => {
        const s = await setup(store);
        const withheld = await msg(s, 'withheld', [s.joinId], 50);
        const returned = await msg(s, 'returned', [
          answer.endsWith('shared-gap') ? withheld.event_id! : s.joinId,
        ], 51);
        const pushed = await msg(s, 'pushed', [
          withheld.event_id!,
          returned.event_id!,
        ], 52);
        const recording = fakeFetcher({
          missingEvents: answer === 'partial' || answer.endsWith('shared-gap')
            ? [returned]
            : [],
          stateIds: new Map([[withheld.event_id!, {
            pduIds: [s.g.createId, s.joinId],
            authChainIds: [],
          }]]),
          event: new Map([[withheld.event_id!, withheld]]),
        });
        if (answer === 'unavailable') {
          recording.fetcher.missingEvents = () => {
            throw new UpstreamHttpError(503, 'federation');
          };
        }
        s.deps.fetcher = recording.fetcher;
        const child = await msg(s, 'nested child', [pushed.event_id!], 53);
        const batch = answer === 'nested-shared-gap'
          ? [child, pushed]
          : answer === 'parent-first-shared-gap'
          ? [pushed, child]
          : [pushed];
        const outcomes = await ingestRemote(
          s.g.room,
          batch,
          s.server.name,
          s.deps,
        );
        const out = outcomes.find((result) =>
          result.eventId === pushed.event_id
        )!;
        assertEquals(recording.calls.stateIds, []);
        assertEquals(recording.calls.event, []);
        assertEquals(out.outcome, 'pending');
        assert(out.error?.includes('prev_events'));
        if (batch.length === 2) {
          const childOut = outcomes.find((result) =>
            result.eventId === child.event_id
          )!;
          assertEquals(childOut.outcome, 'pending');
          assertEquals(childOut.error, null);
        }
        await s.g.room.tx(async (tx) => {
          assertEquals(await tx.events.get(withheld.event_id!), null);
          assertEquals(await tx.state.eventStateAfter(pushed.event_id!), null);
          assertEquals(await tx.segments.positionOf(pushed.event_id!), null);
        });
      });
    },
  );
}

Deno.test('missing: later batch replies replace stale parent-unavailability verdicts', async () => {
  await withStore(async (store) => {
    const s = await setup(store);
    const far = await msg(s, 'unresolved ancestor', [s.joinId], 50);
    const parent = await msg(s, 'later supplied parent', [far.event_id!], 51);
    const first = await msg(s, 'first pushed', [parent.event_id!], 52);
    const otherParent = await msg(s, 'other parent', [s.joinId], 53);
    const second = await msg(s, 'second pushed', [otherParent.event_id!], 54);
    const latestCalls: string[][] = [];
    s.deps.fetcher.missingEvents = (_room, _earliest, latest) => {
      latestCalls.push([...latest]);
      return Promise.resolve(
        latest.includes(second.event_id!) ? [parent, otherParent] : [],
      );
    };
    const out = await ingestRemote(
      s.g.room,
      [first, second],
      s.server.name,
      s.deps,
    );
    assertEquals(latestCalls, [[first.event_id!], [second.event_id!]]);
    assertEquals(out.map((result) => result.outcome), ['pending', 'accepted']);
    assertEquals(out[0].error, null);
    await s.g.room.tx(async (tx) => {
      assertEquals(
        (await tx.events.getStatus(parent.event_id!))?.grounding,
        'pending',
      );
      assertEquals(
        (await tx.events.getStatus(first.event_id!))?.grounding,
        'pending',
      );
      assertEquals(await tx.state.eventStateAfter(first.event_id!), null);
      assertEquals(await tx.segments.positionOf(first.event_id!), null);
      assertEquals(await tx.events.get(far.event_id!), null);
    });
    assertEquals(await frontierOf(s.g.room), [second.event_id!]);
  });
});

Deno.test('missing: batch-wide supplied ancestry recovery is independent of input order', async (t) => {
  for (const reversed of [false, true]) {
    await t.step(reversed ? 'supplier first' : 'supplier last', async () => {
      await withStore(async (store) => {
        const s = await setup(store);
        const far = await msg(s, 'recoverable ancestor', [s.joinId], 50);
        const parent = await msg(
          s,
          'later supplied parent',
          [far.event_id!],
          51,
        );
        const first = await msg(s, 'first pushed', [parent.event_id!], 52);
        const otherParent = await msg(s, 'other parent', [s.joinId], 53);
        const second = await msg(
          s,
          'supplier pushed',
          [otherParent.event_id!],
          54,
        );
        const recording = fakeFetcher({
          stateIds: new Map([[far.event_id!, {
            pduIds: [s.g.createId, s.joinId],
            authChainIds: [],
          }]]),
          event: new Map([[far.event_id!, far]]),
        });
        const latestCalls: string[][] = [];
        recording.fetcher.missingEvents = (_room, _earliest, latest) => {
          latestCalls.push([...latest]);
          return Promise.resolve(
            latest.includes(second.event_id!) ? [parent, otherParent] : [],
          );
        };
        s.deps.fetcher = recording.fetcher;
        const batch = reversed ? [second, first] : [first, second];
        const out = await ingestRemote(s.g.room, batch, s.server.name, s.deps);
        assertEquals(out.map((result) => result.outcome), [
          'accepted',
          'accepted',
        ]);
        assertEquals(out.map((result) => result.error), [null, null]);
        // A supplier-first answer already supplies the other input's direct
        // parent. Do not fetch its held ancestry again through that input.
        assertEquals(
          latestCalls,
          (reversed ? [second] : batch).map((pdu) => [pdu.event_id!]),
        );
        assertEquals(recording.calls.stateIds, [far.event_id!]);
        assertEquals(recording.calls.event, [far.event_id!]);
        await s.g.room.tx(async (tx) => {
          for (const pdu of [far, parent, first, otherParent, second]) {
            assertEquals(
              (await tx.events.getStatus(pdu.event_id!))?.grounding,
              'grounded',
            );
            assert(await tx.state.eventStateAfter(pdu.event_id!) !== null);
            assert(await tx.segments.positionOf(pdu.event_id!) !== null);
          }
        });
        assertEquals(
          await frontierOf(s.g.room),
          [first.event_id!, second.event_id!].sort(),
        );
      });
    });
  }
});

Deno.test('missing: budget exhausted → pending + wait; the later arrival resumes it', async () => {
  await withStore(async (store) => {
    const s = await setup(store, {
      roomId: '!m2:test',
      deps: { limits: { waitMs: 0, limit: 10, budgetMs: 0 } },
    });
    const parent = await msg(s, 'parent', [s.joinId], 50);
    const orphan = await msg(s, 'orphan', [String(parent.event_id)], 51);
    const first = await ingestRemote(s.g.room, [orphan], s.server.name, s.deps);
    assertEquals(first[0].outcome, 'pending');
    await s.g.room.tx(async (tx) => {
      const status = await tx.events.getStatus(String(orphan.event_id));
      assertEquals(status?.standing, 'rejected');
      assertEquals(status?.grounding, 'pending');
      const waits = await tx.waits.of(String(orphan.event_id));
      assertEquals(waits.map((w) => w.missing), [String(parent.event_id)]);
      assertEquals(waits[0].kind, 'prev');
      // no position while pending
      assertEquals(await tx.segments.positionOf(String(orphan.event_id)), null);
    });
    // the parent arrives (its own batch) — the resume driver re-runs the
    // orphan after the lock releases
    const second = await ingestRemote(
      s.g.room,
      [parent],
      s.server.name,
      s.deps,
    );
    assertEquals(second[0].outcome, 'accepted');
    await s.g.room.tx(async (tx) => {
      const status = await tx.events.getStatus(String(orphan.event_id));
      assertEquals(status?.standing, 'accepted');
      assertEquals(status?.grounding, 'grounded');
      assert((await tx.segments.positionOf(String(orphan.event_id))) !== null);
      assertEquals((await tx.waits.of(String(orphan.event_id))).length, 0);
      // the grounding transition is on the change log (R11)
      const transitions = (await tx.changes.after(0, 500)).filter((c) =>
        c.kind === 'transition' && c.event === String(orphan.event_id)
      );
      assertEquals(transitions.length, 1);
      const data = JSON.parse(transitions[0].data) as {
        from: { grounding: string };
        grounding: string;
      };
      assertEquals(data.from.grounding, 'pending');
      assertEquals(data.grounding, 'grounded');
    });
    assertEquals(await frontierOf(s.g.room), [String(orphan.event_id)]);
  });
});

for (const ordinaryFirst of [false, true]) {
  Deno.test(`missing: a pending resident join completes its retained observation (ordinary first: ${ordinaryFirst})`, async () => {
    await withStore(async (store) => {
      const s = await setup(store, {
        roomId: '!m-join:test',
        deps: { limits: { waitMs: 0, limit: 10, budgetMs: 0 } },
      });
      const parent = await msg(s, 'parent', [s.joinId], 50);
      const local = '@lena:remote.test';
      const member = {
        type: 'm.room.member',
        sender: local,
        state_key: local,
        content: { membership: 'join' },
      };
      const join = await remoteEvent(s.g.roomId, s.server, '11', {
        ...member,
        prev_events: [String(parent.event_id)],
        auth_events: await authAt(s.g.room, member, s.joinId),
        depth: 51,
        origin_server_ts: 1051,
      });
      const eventId = String(join.event_id);
      const observation = {
        user: local,
        source: null,
        incarnation: null,
        observed: [],
      };
      const observed = () =>
        s.g.room.tx(async (tx) =>
          (await tx.changes.after(0, 500)).filter((c) =>
            c.kind === 'rejoin-observation' && c.event === eventId
          ).map((c) => JSON.parse(c.data))
        );
      if (ordinaryFirst) {
        const ordinary = await ingestRemote(
          s.g.room,
          [join],
          s.server.name,
          s.deps,
        );
        assertEquals(ordinary[0].outcome, 'pending');
      }
      const first = await ingestRemote(s.g.room, [join], s.server.name, {
        ...s.deps,
        localJoin: { eventId, userId: local, observation },
      });
      assertEquals(first[0].outcome, 'pending');
      assertEquals(await observed(), []);
      // The resume driver grounds it without the resident call's context.
      const second = await ingestRemote(
        s.g.room,
        [parent],
        s.server.name,
        s.deps,
      );
      assertEquals(second[0].outcome, 'accepted');
      await s.g.room.tx(async (tx) =>
        assertEquals(await tx.events.getStatus(eventId), {
          ...(await tx.events.getStatus(eventId))!,
          standing: 'accepted',
          grounding: 'grounded',
        })
      );
      assertEquals(await observed(), [observation]);
    });
  });
}

Deno.test('missing: a retained local join completes its observation when another path stores it first', async () => {
  await withStore(async (store) => {
    const g = await genesis(store, {
      roomId: '!m-race:test',
      joinRule: 'public',
    });
    const user = '@lena:' + g.signer.serverName;
    const observation = { user, source: null, incarnation: null, observed: [] };
    const pdu = await g.room.tx(async (tx) => {
      const built = await buildInTx(tx, g.roomId, {
        type: 'm.room.member',
        sender: user,
        state_key: user,
        content: { membership: 'join' },
      }, g.signer);
      await tx.joinObservations.retain(
        String(built.event_id),
        user,
        observation,
      );
      return built;
    });
    // A receipt-return race: a non-submission path commits the prepared join.
    const result = await g.room.tx((tx) =>
      ingestInTx(tx, g.roomId, pdu, {
        remote: {
          origin: g.signer.serverName,
          self: g.signer.serverName,
          oversized: false,
          ungroundedMs: 0,
        },
      })
    );
    assertEquals([result.standing, result.grounding], ['accepted', 'grounded']);
    assertEquals(
      await g.room.tx(async (tx) =>
        (await tx.changes.after(0, 500)).filter((c) =>
          c.kind === 'rejoin-observation' && c.event === result.eventId
        ).map((c) => JSON.parse(c.data))
      ),
      [observation],
    );
  });
});

Deno.test('missing: a re-sent orphan is accepted once its prev has arrived (TestUnrejectRejectedEvents shape)', async () => {
  await withStore(async (store) => {
    const s = await setup(store, {
      roomId: '!m3:test',
      deps: { limits: { waitMs: 0, limit: 10, budgetMs: 0 } },
    });
    const parent = await msg(s, 'parent', [s.joinId], 50);
    const orphan = await msg(s, 'orphan', [String(parent.event_id)], 51);
    const first = await ingestRemote(s.g.room, [orphan], s.server.name, s.deps);
    assertEquals(first[0].outcome, 'pending');
    const parentOut = await ingestRemote(
      s.g.room,
      [parent],
      s.server.name,
      s.deps,
    );
    assertEquals(parentOut[0].outcome, 'accepted');
    // the resume driver re-evaluated the orphan the moment its parent
    // landed; the re-sent copy is therefore the grounded receipt (ruling
    // B — a redelivery is never a second write), and the event is
    // accepted either way
    const again = await ingestRemote(s.g.room, [orphan], s.server.name, s.deps);
    assertEquals(again[0].outcome, 'known');
    const status = await s.g.room.tx((tx) =>
      tx.events.getStatus(String(orphan.event_id))
    );
    assertEquals(status?.standing, 'accepted');
    assertEquals(status?.grounding, 'grounded');
  });
});

Deno.test('missing: /state_ids + /event packs the gap tip with its fetched state; evidence is never state-at-event', async () => {
  await withStore(async (store) => {
    const s = await setup(store, { roomId: '!m4:test' });
    // the gap tip: a member join for zoe, whom we never saw, citing a
    // prev that is genuinely absent — its before-state can only be the
    // remote's answer (R5 imported, G1)
    const zoe = await remoteEvent(s.g.roomId, s.server, '11', {
      type: 'm.room.member',
      sender: '@zoe:remote.test',
      state_key: '@zoe:remote.test',
      content: { membership: 'join' },
      prev_events: ['$zoe-parent-we-never-held'],
      auth_events: await authAt(s.g.room, {
        type: 'm.room.member',
        sender: '@zoe:remote.test',
        state_key: '@zoe:remote.test',
        content: { membership: 'join' },
      }, s.joinId),
      depth: 50,
      origin_server_ts: 150,
    });
    // the state at zoe: the room's full current state (held) plus a
    // topic we do NOT hold
    const localServer = await testRemoteServer();
    s.deps.keys = fakeKeyResolver(s.server, localServer);
    const topic = await remoteEvent(s.g.roomId, localServer, '11', {
      type: 'm.room.topic',
      sender: s.g.creator,
      state_key: '',
      content: { topic: 'on the wire' },
      prev_events: [s.joinId],
      auth_events: await authAt(s.g.room, {
        type: 'm.room.topic',
        sender: s.g.creator,
        state_key: '',
        content: { topic: 'on the wire' },
      }, s.joinId),
      depth: 49,
      origin_server_ts: 140,
    });
    const stateIds = await s.g.room.tx(async (tx) => {
      const stay = await tx.segments.openStay();
      const group = await tx.state.current(stay!.id);
      const ids = [...(await tx.state.groupMap(group!)).values()];
      return ids;
    });
    const pulled = await msg(s, 'pulled', [String(zoe.event_id)], 51);
    const recording = fakeFetcher({
      missingEvents: [pulled],
      stateIds: new Map([[String(zoe.event_id), {
        pduIds: [...stateIds, String(topic.event_id)],
        authChainIds: [s.g.createId],
      }]]),
      event: new Map([
        [String(zoe.event_id), zoe],
        [String(topic.event_id), topic],
      ]),
    });
    s.deps.fetcher = recording.fetcher;
    const pushed = await msg(s, 'pushed', [String(pulled.event_id)], 52);
    const outcomes = await ingestRemote(
      s.g.room,
      [pushed],
      s.server.name,
      s.deps,
    );
    assertEquals(outcomes[0].outcome, 'accepted');
    // the /state_ids call named the gap tip
    assertEquals(recording.calls.stateIds, [String(zoe.event_id)]);
    await s.g.room.tx(async (tx) => {
      // the gap tip landed LIVE with the imported boundary (R5, G1)
      const status = await tx.events.getStatus(String(zoe.event_id));
      assertEquals(status?.standing, 'accepted');
      assertEquals(status?.grounding, 'grounded');
      const before = await tx.state.eventStateBefore(String(zoe.event_id));
      assert(before !== null && before.provenance === 'imported');
      const beforeMap = await tx.state.groupMap(before.group);
      // the fetched topic is in the boundary
      assertEquals(
        beforeMap.get('m.room.topic\0'),
        String(topic.event_id),
      );
      // evidence: bytes held, no state refs, no position — never an
      // answer to "state at" (G2)
      const evStatus = await tx.events.getStatus(String(topic.event_id));
      assertEquals(evStatus?.grounding, 'evidence');
      assertEquals(
        await tx.state.eventStateAfter(String(topic.event_id)),
        null,
      );
      assertEquals(
        await tx.segments.positionOf(String(topic.event_id)),
        null,
      );
    });
    // and the pushed event grounds against the packed tip
    assertEquals(
      await frontierOf(s.g.room),
      [s.joinId, String(pushed.event_id)].sort(),
    );
    // a PDU citing the evidence event as prev does NOT ground on it
    const citing = await msg(s, 'cites evidence', [String(topic.event_id)], 52);
    const second = await ingestRemote(s.g.room, [citing], s.server.name, {
      ...s.deps,
      limits: { waitMs: 0, limit: 10, budgetMs: 0 },
    });
    assertEquals(second[0].outcome, 'pending');
  });
});

Deno.test('missing: a pulled event with its own missing prev — the chase names the gap tip BEHIND it', async () => {
  await withStore(async (store) => {
    const s = await setup(store, { roomId: '!m5:test' });
    const far = await msg(s, 'far', [s.joinId], 50);
    const near = await msg(s, 'near', [String(far.event_id)], 51);
    const recording = fakeFetcher({
      missingEvents: [near],
      stateIds: new Map([[String(far.event_id), {
        pduIds: [s.g.createId, s.joinId],
        authChainIds: [],
      }]]),
      event: new Map([[String(far.event_id), far]]),
    });
    s.deps.fetcher = recording.fetcher;
    const pushed = await msg(s, 'pushed', [String(near.event_id)], 52);
    const outcomes = await ingestRemote(
      s.g.room,
      [pushed],
      s.server.name,
      s.deps,
    );
    // the chain grounds through the packed far tip: far (imported), then
    // near, then pushed — all in one batch in depth order
    assertEquals(outcomes[0].outcome, 'accepted');
    // /state_ids named the FAR event (the gap tip), never the held near
    assert(recording.calls.stateIds.includes(String(far.event_id)));
    assert(!recording.calls.stateIds.includes(String(near.event_id)));
    await s.g.room.tx(async (tx) => {
      for (
        const id of [far.event_id, near.event_id, pushed.event_id].map(String)
      ) {
        const status = await tx.events.getStatus(id);
        assertEquals(status?.grounding, 'grounded', id);
        assertEquals(status?.standing, 'accepted', id);
      }
      // far's own prev is held — its before-state resolved from the
      // parent it cites, not the fetched boundary (P15)
      const before = await tx.state.eventStateBefore(String(far.event_id));
      assert(before !== null && before.provenance === 'dag');
    });
    assertEquals(await frontierOf(s.g.room), [String(pushed.event_id)]);
  });
});

for (
  const supplied of ['answer', 'held', 'pulled-input', 'one-answer'] as const
) {
  Deno.test(
    'missing: pulled boundary fallback survives unavailable older ancestry: ' +
      supplied,
    async () => {
      await withStore(async (store) => {
        const s = await setup(store);
        if (supplied === 'one-answer') s.deps.limits.limit = 1;
        const far = await msg(s, 'far pulled', ['$unavailable-older'], 50);
        const near = await msg(s, 'near pulled', [far.event_id!], 51);
        const pushed = await msg(s, 'pushed child', [near.event_id!], 52);
        if (supplied === 'held') {
          await ingestRemote(s.g.room, [far], s.server.name, {
            ...s.deps,
            limits: { ...s.deps.limits, budgetMs: 0 },
          });
        }
        const stateIds = await s.g.room.tx(async (tx) => {
          const stay = await tx.segments.openStay();
          return [
            ...(await tx.state.groupMap((await tx.state.current(stay!.id))!))
              .values(),
          ];
        });
        const recording = fakeFetcher({
          missingEvents: supplied === 'answer'
            ? [near, far]
            : supplied === 'one-answer'
            ? [far]
            : [near],
          stateIds: new Map([[far.event_id!, {
            pduIds: stateIds,
            authChainIds: [],
          }]]),
          event: new Map([[far.event_id!, far]]),
        });
        s.deps.fetcher = recording.fetcher;
        const out = await ingestRemote(
          s.g.room,
          supplied === 'pulled-input'
            ? [far]
            : supplied === 'one-answer'
            ? [near]
            : [pushed],
          s.server.name,
          s.deps,
          supplied === 'pulled-input' ? 'pulled' : 'pushed',
        );
        assertEquals(out[0].outcome, 'accepted');
        assertEquals(out[0].error, null);
        assertEquals(recording.calls.stateIds, [
          '$unavailable-older',
          far.event_id!,
        ]);
        await s.g.room.tx(async (tx) => {
          assertEquals(
            (await tx.events.getStatus(far.event_id!))?.grounding,
            'grounded',
          );
          assertEquals(
            (await tx.state.eventStateBefore(far.event_id!))?.provenance,
            'imported',
          );
          assertEquals(await tx.events.get('$unavailable-older'), null);
          if (supplied !== 'pulled-input') {
            assertEquals(
              (await tx.events.getStatus(
                supplied === 'one-answer' ? near.event_id! : pushed.event_id!,
              ))?.grounding,
              'grounded',
            );
            assertEquals(
              (await tx.state.eventStateBefore(near.event_id!))?.provenance,
              'dag',
            );
          }
        });
      });
    },
  );
}

Deno.test('missing: cancellation during cached ancestry validation starts no next native phase', async () => {
  await withStore(async (store) => {
    const s = await setup(store);
    const far = await msg(s, 'cached boundary', ['$unavailable-older'], 50);
    const near = await msg(s, 'pulled parent', [far.event_id!], 51);
    const pushed = await msg(s, 'pushed child', [near.event_id!], 52);
    const stateIds = await s.g.room.tx(async (tx) => {
      const stay = (await tx.segments.openStay())!;
      return [
        ...(await tx.state.groupMap((await tx.state.current(stay.id))!))
          .values(),
      ];
    });
    const recording = fakeFetcher({
      missingEvents: [near, far],
      stateIds: new Map([[far.event_id!, {
        pduIds: stateIds,
        authChainIds: [],
      }]]),
      event: new Map([[far.event_id!, far]]),
    });
    const controller = new AbortController();
    const transaction = s.g.room.tx.bind(s.g.room);
    let validationReads = 0, afterAbortReads = 0;
    s.g.room.tx = (fn) =>
      transaction(async (tx) => {
        const after = tx.state.eventStateAfter.bind(tx.state);
        tx.state.eventStateAfter = async (id) => {
          // Observe the actual cached-boundary owner, not a snapshot refresh
          // that has a separate cancellation contract and runs earlier.
          const validating = new Error().stack?.includes(
            'invalidRecoveryAncestry',
          );
          if (controller.signal.aborted) afterAbortReads++;
          const result = await after(id);
          if (validating && id === far.event_id) {
            validationReads++;
            controller.abort();
          }
          return result;
        };
        const prevs = tx.events.prevsOf.bind(tx.events);
        tx.events.prevsOf = async (id) => {
          if (controller.signal.aborted) afterAbortReads++;
          return await prevs(id);
        };
        return await fn(tx);
      });
    await assertRejects(() =>
      ingestRemote(s.g.room, [pushed], s.server.name, {
        ...s.deps,
        fetcher: recording.fetcher,
        signal: controller.signal,
      }), DOMException);
    assertEquals(
      validationReads,
      1,
      'the real cached-boundary validation was reached',
    );
    assertEquals(afterAbortReads, 0, 'cancellation owns the next native phase');
    s.g.room.tx = transaction;
    assertEquals(
      await transaction((tx) => tx.events.get(pushed.event_id!)),
      null,
    );
  });
});

for (
  const boundary of [
    'unavailable',
    'incomplete',
    'unauthorized',
    'local-fault',
  ] as const
) {
  Deno.test(
    'missing: pulled boundary fallback does not invent state: ' + boundary,
    async () => {
      await withStore(async (store) => {
        const s = await setup(store);
        const far = await msg(s, 'far pulled', ['$unavailable-older'], 50);
        const near = await msg(s, 'near pulled', [far.event_id!], 51);
        const pushed = await msg(s, 'pushed child', [near.event_id!], 52);
        const stateIds = await s.g.room.tx(async (tx) => {
          const stay = await tx.segments.openStay();
          return [
            ...(await tx.state.groupMap((await tx.state.current(stay!.id))!))
              .values(),
          ];
        });
        const recording = fakeFetcher({
          missingEvents: [far, near],
          stateIds: new Map(
            boundary === 'unavailable' ? [] : [[far.event_id!, {
              pduIds: boundary === 'incomplete'
                ? [...stateIds, '$missing-state']
                : boundary === 'unauthorized'
                ? stateIds.filter((id) => id !== s.g.createId)
                : stateIds,
              authChainIds: [],
            }]],
          ),
          event: new Map([[far.event_id!, far]]),
        });
        const fault = new Error('local boundary read fault');
        const state = recording.fetcher.stateIds;
        const attempts: string[] = [];
        recording.fetcher.stateIds = (room, id, via) => {
          attempts.push(id);
          if (boundary === 'local-fault' && id === far.event_id) throw fault;
          return state(room, id, via);
        };
        s.deps.fetcher = recording.fetcher;
        if (boundary === 'local-fault') {
          assertStrictEquals(
            await assertRejects(() =>
              ingestRemote(s.g.room, [pushed], s.server.name, s.deps)
            ),
            fault,
          );
        } else {
          const out = await ingestRemote(
            s.g.room,
            [pushed],
            s.server.name,
            s.deps,
          );
          assertEquals(out[0].outcome, 'pending');
          assertEquals(out[0].error, null);
        }
        assert(attempts.includes(far.event_id!));
        assert(!attempts.includes(pushed.event_id!));
        assertEquals(await frontierOf(s.g.room), [s.joinId]);
        await s.g.room.tx(async (tx) => {
          assertEquals(await tx.state.eventStateAfter(pushed.event_id!), null);
          assertEquals(await tx.segments.positionOf(pushed.event_id!), null);
        });
      });
    },
  );
}

Deno.test('missing: pulled boundary fallback prefers deeper available ancestry', async () => {
  await withStore(async (store) => {
    const s = await setup(store);
    const deep = await msg(s, 'deep available', [s.joinId], 49);
    const far = await msg(s, 'far pulled', [deep.event_id!], 50);
    const near = await msg(s, 'near pulled', [far.event_id!], 51);
    const pushed = await msg(s, 'pushed child', [near.event_id!], 52);
    const recording = fakeFetcher({
      missingEvents: [far, near],
      stateIds: new Map([[deep.event_id!, {
        pduIds: [s.g.createId, s.joinId],
        authChainIds: [],
      }]]),
      event: new Map([[deep.event_id!, deep]]),
    });
    s.deps.fetcher = recording.fetcher;
    assertEquals(
      (await ingestRemote(s.g.room, [pushed], s.server.name, s.deps))[0]
        .outcome,
      'accepted',
    );
    assertEquals(recording.calls.stateIds, [deep.event_id!]);
    await s.g.room.tx(async (tx) => {
      assertEquals(
        (await tx.state.eventStateBefore(far.event_id!))?.provenance,
        'dag',
      );
      assertEquals(
        (await tx.events.getStatus(deep.event_id!))?.grounding,
        'grounded',
      );
    });
  });
});

Deno.test('missing: a format-dropped answer event is terminal — no /state_ids fallthrough (the BadJSON case)', async () => {
  await withStore(async (store) => {
    const s = await setup(store, { roomId: '!m6:test' });
    // a bad event: signed fine, then its content gains a float — the
    // format check rejects it before any signature check
    const bad = await msg(s, 'bad', [s.joinId], 50);
    bad.content.score = 1.5;
    const recording = fakeFetcher({
      missingEvents: [bad],
      stateIds: new Map(),
    });
    s.deps.fetcher = recording.fetcher;
    const pushed = await msg(s, 'pushed', [String(bad.event_id)], 51);
    const outcomes = await ingestRemote(
      s.g.room,
      [pushed],
      s.server.name,
      s.deps,
    );
    // no /state_ids for the dropped event, in this chain or ever here
    assertEquals(recording.calls.stateIds, []);
    // the bad event is NOT stored (G10: stored bytes are verified bytes);
    // the dependent waits as pending
    assertEquals(outcomes[0].outcome, 'pending');
    assertEquals(
      await s.g.room.tx((tx) => tx.events.get(String(bad.event_id))),
      null,
    );
    const status = await s.g.room.tx((tx) =>
      tx.events.getStatus(String(pushed.event_id))
    );
    assertEquals(status?.grounding, 'pending');
  });
});

Deno.test('missing: later child after bad JSON retains the trusted frontier when recovery replies are malformed or absent', async () => {
  await withStore(async (store) => {
    const s = await setup(store);
    const bad = await msg(s, 'invalid float', [s.joinId], 50);
    bad.content.bad_val = 1.1;
    const good = await msg(s, 'Message 2', [String(bad.event_id)], 51);
    const next = await msg(s, 'Message 3', [String(good.event_id)], 52);
    const initial = fakeFetcher({ missingEvents: [bad] });
    s.deps.fetcher = initial.fetcher;
    assertEquals(
      (await ingestRemote(s.g.room, [good], s.server.name, s.deps))[0].outcome,
      'pending',
    );
    assertEquals(initial.calls.stateIds, []);
    assertEquals(initial.calls.missingEvents[0].earliest, [s.joinId]);
    assertEquals(initial.calls.missingEvents[0].latest, [
      String(good.event_id),
    ]);
    // Complement's second handler returns {}, which decodes as no events.
    // Held pending bytes do not grant state recovery for the new pushed PDU.
    const missing: { earliest: string[]; latest: string[] }[] = [];
    const stateIds: string[] = [];
    s.deps.fetcher.missingEvents = (_room, earliest, latest) => {
      missing.push({ earliest: [...earliest], latest: [...latest] });
      return Promise.resolve([]);
    };
    s.deps.fetcher.stateIds = (_room, event) => {
      stateIds.push(event);
      throw new UpstreamHttpError(404, 'federation');
    };
    assertEquals(
      (await ingestRemote(s.g.room, [next], s.server.name, s.deps))[0].outcome,
      'pending',
    );
    assertEquals(missing, [{
      earliest: [s.joinId],
      latest: [String(next.event_id)],
    }]);
    assertEquals(stateIds, []);
    assertEquals(await frontierOf(s.g.room), [s.joinId]);
    await s.g.room.tx(async (tx) => {
      assertEquals(await tx.events.get(String(bad.event_id)), null);
      for (const id of [good.event_id, next.event_id].map(String)) {
        assertEquals((await tx.events.getStatus(id))?.grounding, 'pending');
        assertEquals(await tx.state.eventStateAfter(id), null);
        assertEquals(await tx.segments.positionOf(id), null);
      }
    });
  });
});

for (const supplied of [false, true]) {
  Deno.test(
    'missing: corrupt ancestry cannot fall through to a nearer boundary: ' +
      supplied,
    async () => {
      await withStore(async (store) => {
        const s = await setup(store);
        const far = await msg(
          s,
          'corrupt boundary',
          supplied ? ['$unavailable'] : [s.joinId],
          50,
        );
        const near = await msg(
          s,
          'nearer supplied parent',
          [far.event_id!],
          51,
        );
        const pushed = await msg(s, 'pushed child', [near.event_id!], 52);
        const stateIds = await s.g.room.tx(async (tx) => {
          const stay = await tx.segments.openStay();
          return [
            ...(await tx.state.groupMap((await tx.state.current(stay!.id))!))
              .values(),
          ];
        });
        const recording = fakeFetcher({
          missingEvents: supplied ? [far, near] : [near],
          stateIds: new Map([
            [far.event_id!, {
              pduIds: stateIds,
              authChainIds: ['$unfetchable-auth'],
            }],
            // Even a complete nearer snapshot must not hide a known corrupt
            // ancestor. Fallback is for unavailable ancestry, not failed auth.
            [near.event_id!, { pduIds: stateIds, authChainIds: [] }],
          ]),
          event: new Map([[far.event_id!, far], ['$unfetchable-auth', null]]),
        });
        s.deps.fetcher = recording.fetcher;
        const out = await ingestRemote(
          s.g.room,
          [pushed],
          s.server.name,
          s.deps,
        );
        assertEquals(
          recording.calls.stateIds,
          supplied ? ['$unavailable', far.event_id!] : [far.event_id!],
        );
        assertEquals(out[0].outcome, 'pending');
        assertEquals(out[0].error, null);
        assertEquals(await frontierOf(s.g.room), [s.joinId]);
        await s.g.room.tx(async (tx) => {
          assertEquals(
            (await tx.events.getStatus(far.event_id!))?.standing,
            'rejected',
          );
          assertEquals(
            (await tx.events.getStatus(far.event_id!))?.grounding,
            'evidence',
          );
          for (const pdu of [far, near, pushed]) {
            assertEquals(await tx.state.eventStateAfter(pdu.event_id!), null);
            assertEquals(await tx.segments.positionOf(pdu.event_id!), null);
          }
        });
      });
    },
  );
}

Deno.test('missing: corrupt supplied parent is never reported as withheld', async () => {
  await withStore(async (store) => {
    const s = await setup(store);
    const parent = await msg(
      s,
      'supplied corrupt boundary',
      ['$unavailable'],
      50,
    );
    const pushed = await msg(s, 'pushed child', [parent.event_id!], 51);
    const recording = fakeFetcher({
      missingEvents: [parent],
      event: new Map([['$unfetchable-auth', null]]),
      stateIds: new Map([[parent.event_id!, {
        pduIds: [s.g.createId, s.joinId],
        authChainIds: ['$unfetchable-auth'],
      }]]),
    });
    s.deps.fetcher = recording.fetcher;
    const out = await ingestRemote(s.g.room, [pushed], s.server.name, s.deps);
    assertEquals(out[0].outcome, 'pending');
    assertEquals(out[0].error, null);
    await s.g.room.tx(async (tx) => {
      assertEquals(
        (await tx.events.getStatus(parent.event_id!))?.grounding,
        'evidence',
      );
      assertEquals(
        (await tx.events.getStatus(parent.event_id!))?.standing,
        'rejected',
      );
      assertEquals(await tx.state.eventStateAfter(pushed.event_id!), null);
      assertEquals(await tx.segments.positionOf(pushed.event_id!), null);
    });
  });
});

Deno.test('missing: cached fallbacks cannot hide later discovered corrupt ancestry', async (t) => {
  for (const reverse of [false, true]) {
    await t.step(reverse ? 'reverse inputs' : 'forward inputs', async () => {
      await withStore(async (store) => {
        const s = await setup(store);
        const right = await msg(s, 'later corrupt boundary', [
          '$unavailable-right',
        ], 49);
        const farContent = {
          membership: 'join',
          displayname: 'later supplied ancestor',
        };
        const far = await remoteEvent(s.g.roomId, s.server, '11', {
          type: 'm.room.member',
          sender: s.user,
          state_key: s.user,
          content: farContent,
          prev_events: [right.event_id!],
          auth_events: await authAt(s.g.room, {
            type: 'm.room.member',
            sender: s.user,
            state_key: s.user,
            content: farContent,
          }, s.joinId),
          depth: 50,
          origin_server_ts: 1050,
        });
        const left = await msg(s, 'left fallback', [far.event_id!], 51);
        const first = await msg(s, 'first pushed', [left.event_id!], 53);
        const second = await msg(s, 'second pushed', [right.event_id!], 54);
        const stateIds = await s.g.room.tx(async (tx) => {
          const stay = await tx.segments.openStay();
          return [
            ...(await tx.state.groupMap((await tx.state.current(stay!.id))!))
              .values(),
          ];
        });
        let farRequests = 0;
        const recording = fakeFetcher({
          event: new Map([[far.event_id!, far], ['$unfetchable-auth', null]]),
        });
        recording.fetcher.missingEvents = (_room, _earliest, latest) =>
          Promise.resolve(latest.includes(first.event_id!) ? [left] : [right]);
        recording.fetcher.stateIds = (_room, id) => {
          if (id === far.event_id) {
            farRequests++;
            throw new UpstreamHttpError(404, 'federation');
          }
          if ([left.event_id, right.event_id].includes(id)) {
            return Promise.resolve({
              // The first complete state pack supplies the far event's unknown
              // prev edge. A distinct later tip then reveals its corruption;
              // incomplete/corrupt packs need not publish their evidence.
              pduIds: id === left.event_id
                ? [...stateIds.filter((id) => id !== s.joinId), far.event_id!]
                : stateIds,
              authChainIds: id === right.event_id ? ['$unfetchable-auth'] : [],
            });
          }
          throw new UpstreamHttpError(404, 'federation');
        };
        s.deps.fetcher = recording.fetcher;
        const batch = reverse ? [second, first] : [first, second];
        const out = await ingestRemote(s.g.room, batch, s.server.name, s.deps);
        assertEquals(farRequests, 1);
        assertEquals(out.map((result) => result.outcome), [
          'pending',
          'pending',
        ]);
        assertEquals(out.map((result) => result.error), [null, null]);
        assertEquals(await frontierOf(s.g.room), [s.joinId]);
        await s.g.room.tx(async (tx) => {
          assertEquals(
            (await tx.events.getStatus(right.event_id!))?.standing,
            'rejected',
          );
          for (const pdu of [far, left, right, first, second]) {
            assertEquals(await tx.state.eventStateAfter(pdu.event_id!), null);
            assertEquals(await tx.segments.positionOf(pdu.event_id!), null);
          }
        });
      });
    });
  }
});

Deno.test('missing: verified gap bytes remain supplied when their state is incomplete', async () => {
  await withStore(async (store) => {
    const s = await setup(store);
    const parent = await msg(s, 'verified parent', ['$unavailable'], 50);
    const near = await msg(s, 'pulled near', [parent.event_id!], 51);
    const first = await msg(s, 'first pushed', [near.event_id!], 52);
    const second = await msg(s, 'second pushed', [parent.event_id!], 53);
    const recording = fakeFetcher({
      stateIds: new Map([[parent.event_id!, {
        pduIds: [s.g.createId, s.joinId, '$missing-state'],
        authChainIds: [],
      }]]),
      event: new Map([[parent.event_id!, parent]]),
    });
    recording.fetcher.missingEvents = (_room, _earliest, latest) =>
      Promise.resolve(latest.includes(first.event_id!) ? [near] : []);
    s.deps.fetcher = recording.fetcher;
    const out = await ingestRemote(
      s.g.room,
      [first, second],
      s.server.name,
      s.deps,
    );
    assertEquals(out.map((result) => result.outcome), ['pending', 'pending']);
    assertEquals(out.map((result) => result.error), [null, null]);
    assertEquals(await frontierOf(s.g.room), [s.joinId]);
  });
});

Deno.test('missing: an unfetchable auth chain stores the gap tip rejected as evidence — it grounds nothing', async () => {
  await withStore(async (store) => {
    const s = await setup(store, { roomId: '!m7:test' });
    const far = await msg(s, 'far', [s.joinId], 50);
    const pulled = await msg(s, 'pulled', [String(far.event_id)], 51);
    const recording = fakeFetcher({
      missingEvents: [pulled],
      stateIds: new Map([[String(far.event_id), {
        pduIds: [s.g.createId],
        authChainIds: ['$unfetchable'],
      }]]),
      event: new Map([
        [String(far.event_id), far],
        ['$unfetchable', null],
      ]),
    });
    s.deps.fetcher = recording.fetcher;
    const pushed = await msg(s, 'pushed', [String(pulled.event_id)], 52);
    const outcomes = await ingestRemote(
      s.g.room,
      [pushed],
      s.server.name,
      s.deps,
    );
    // TestCorruptedAuthChain: the tip must not become accepted — a
    // standing rejected record, never grounding (requirements §4.2 R5)
    assertEquals(outcomes[0].outcome, 'pending');
    // Its direct parent WAS divulged by missing-events. Failed auth behind
    // that pulled parent is not a missing-parent refusal of the pushed PDU.
    assertEquals(outcomes[0].error, null);
    await s.g.room.tx(async (tx) => {
      const status = await tx.events.getStatus(String(far.event_id));
      assertEquals(status?.standing, 'rejected');
      assertEquals(status?.grounding, 'evidence');
      assertEquals(await tx.state.eventStateAfter(String(far.event_id)), null);
    });
  });
});

Deno.test('missing: an auth-chain event that fails its own auth check is stored rejected as evidence', async () => {
  await withStore(async (store) => {
    const s = await setup(store, { roomId: '!m8:test' });
    const far = await msg(s, 'far', [s.joinId], 50);
    const pulled = await msg(s, 'pulled', [String(far.event_id)], 51);
    // a state event whose declared auth events are unresolvable — it
    // fails checkAuthChain (rule 2.2) under the lock
    const shady = await remoteEvent(s.g.roomId, s.server, '11', {
      type: 'm.room.topic',
      sender: '@zoe:remote.test',
      state_key: '',
      content: { topic: 'shady' },
      prev_events: [s.joinId],
      auth_events: ['$nonexistent'],
      depth: 49,
      origin_server_ts: 140,
    });
    const recording = fakeFetcher({
      missingEvents: [pulled],
      stateIds: new Map([[String(far.event_id), {
        pduIds: [s.g.createId, s.joinId],
        authChainIds: [String(shady.event_id)],
      }]]),
      event: new Map([
        [String(far.event_id), far],
        [String(shady.event_id), shady],
      ]),
    });
    s.deps.fetcher = recording.fetcher;
    const pushed = await msg(s, 'pushed', [String(pulled.event_id)], 52);
    const outcomes = await ingestRemote(
      s.g.room,
      [pushed],
      s.server.name,
      s.deps,
    );
    assertEquals(outcomes[0].outcome, 'accepted');
    const status = await s.g.room.tx((tx) =>
      tx.events.getStatus(String(shady.event_id))
    );
    assertEquals(status?.standing, 'rejected');
    assertEquals(status?.grounding, 'evidence');
  });
});

Deno.test('missing: a wait for an unknown redaction target is applied when the target arrives', async () => {
  await withStore(async (store) => {
    const s = await setup(store, { roomId: '!m9:test' });
    const target = await msg(s, 'target', [s.joinId], 50);
    // a remote redaction for a target we do not hold: accepted, waits
    const redaction = await remoteEvent(s.g.roomId, s.server, '11', {
      type: 'm.room.redaction',
      sender: s.user,
      content: { redacts: String(target.event_id) },
      prev_events: [s.joinId],
      auth_events: await authAt(s.g.room, {
        type: 'm.room.redaction',
        sender: s.user,
        content: {},
      }, s.joinId),
      depth: 51,
      origin_server_ts: 160,
    });
    const first = await ingestRemote(
      s.g.room,
      [redaction],
      s.server.name,
      s.deps,
    );
    assertEquals(first[0].outcome, 'accepted');
    await s.g.room.tx(async (tx) => {
      const waits = await tx.waits.of(String(redaction.event_id));
      assertEquals(waits.length, 1);
      assertEquals(waits[0].kind, 'redaction');
      // no effect yet
      const effects = (await tx.changes.after(0, 500)).filter((c) =>
        c.kind === 'redaction'
      );
      assertEquals(effects.length, 0);
    });
    // the target arrives — the effect lands (the sender may redact his
    // own event: matching sender domains)
    const second = await ingestRemote(
      s.g.room,
      [target],
      s.server.name,
      s.deps,
    );
    assertEquals(second[0].outcome, 'accepted');
    await s.g.room.tx(async (tx) => {
      assertEquals((await tx.waits.of(String(redaction.event_id))).length, 0);
      const effects = (await tx.changes.after(0, 500)).filter((c) =>
        c.kind === 'redaction' && c.event === String(redaction.event_id)
      );
      assertEquals(effects.length, 1);
      assertEquals(
        (JSON.parse(effects[0].data) as { target: string }).target,
        String(target.event_id),
      );
    });
  });
});
