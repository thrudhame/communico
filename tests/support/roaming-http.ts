import { assert } from '@std/assert';
import { pathfinder } from '@pathfinder/pathfinder';
import type { SessionIngress } from '#engine/client/session-ingress.ts';
import { AuthLinkHealth, FacadeAuth } from '#engine/facade/auth.ts';
import type { Journal } from '#engine/facade/journal.ts';
import { RoamingCuts } from '#engine/facade/roaming.ts';
import { ReplicaReadiness } from '#engine/facade/readiness.ts';
import {
  bindRoamingAuthority,
  openTenant,
  type Tenant,
} from '#engine/tenant/index.ts';
import type { AccessPublication } from '#engine/tenant/roaming-access.ts';
import { limits, nodeId, server, withPair } from './roaming-pair.ts';
import { createInboxPump } from './roaming-inbox-pump.ts';

export const password = 'roaming-fixture-password';
export const sides = ['home', 'edge'] as const;
export type Side = typeof sides[number];
export const other = (side: Side): Side => side === 'home' ? 'edge' : 'home';

export function bindDisconnectedRoaming(
  tenant: Tenant,
  journal: Journal,
  cuts: RoamingCuts,
) {
  const readiness = new ReplicaReadiness({
    canDeliver: () => false,
    onDeliveryLoss: () => () => {},
  });
  bindRoamingAuthority(
    tenant,
    cuts.admission({
      journal,
      readiness,
      status: () => 'disconnected',
      wake: () => {},
    }),
  );
}

export async function listen(sessionIngress: SessionIngress) {
  const handle = await pathfinder({
    roots: ['api/endpoints/matrix/'],
    app: { sessionIngress },
  });
  const listener = Deno.serve({
    hostname: '127.0.0.1',
    port: 0,
    onListen: () => {},
  }, handle);
  return {
    close: () => listener.shutdown(),
    async call(
      route: string,
      token?: string,
      body?: unknown,
      method = body === undefined ? 'GET' : 'POST',
    ) {
      const response = await fetch(
        `http://127.0.0.1:${listener.addr.port}/_matrix/client/${
          route.startsWith('unstable/') ? route : 'v3/' + route
        }`,
        {
          method,
          headers: {
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(body === undefined
              ? {}
              : { 'content-type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(10000),
        },
      );
      return {
        status: response.status,
        body: await response.json() as Record<string, unknown>,
      };
    },
  };
}

export type RoamingHttp = Parameters<Parameters<typeof withRoamingHttp>[0]>[0];

export async function withRoamingHttp(
  test: (fixture: Awaited<ReturnType<typeof compose>>) => Promise<void>,
  devices?: true,
  keys?: true | 'deferred',
  inbox?: true,
  storage?: Parameters<typeof withPair>[2],
) {
  await withPair(
    async (pair) => {
      const fixture = await compose(pair, devices, keys, inbox);
      try {
        await test(fixture);
      } finally {
        await fixture.close();
      }
    },
    undefined,
    storage,
  );
}

async function compose(
  f: Parameters<Parameters<typeof withPair>[0]>[0],
  devices?: true,
  keys?: true | 'deferred',
  inbox?: true,
) {
  await f.selectAccount(password);
  const selection = {
    pairing: f.pairing,
    selected: new Set(['alice']),
    devices,
    keys: keys === true ? true as const : undefined,
    inbox,
  };
  const cuts = {
    home: new RoamingCuts(f.home, f.tenant, f.hp, undefined, selection),
    edge: new RoamingCuts(
      f.facade,
      await f.facadeTenant(),
      f.fp,
      f.node,
      selection,
    ),
  };
  const stream = `roaming:v${devices ? 3 : 2}:${f.revision}:@alice:${server}`;
  f.selectDeviceReceiver(function edgeDeviceSelection(stream) {
    return cuts.edge.deviceSelection(f.pairing, f.revision, stream);
  });
  const forward = { source: 'home', incarnation: f.pairing, stream };
  const reverse = { source: nodeId, incarnation: f.node.incarnation, stream };
  const health = new AuthLinkHealth({ notify: 'sse', pollseconds: 30 });
  let connection = new AbortController();
  health.connected(f.pairing, connection.signal);
  let fenced = false;
  let client = f.client;
  const readiness = {
    home: new ReplicaReadiness(health),
    edge: new ReplicaReadiness(health),
  };
  // Count committed publications, not wake hints from reconciliation.
  const staged = {
    home: { count: 0, next: Promise.withResolvers<void>() },
    edge: { count: 0, next: Promise.withResolvers<void>() },
  };
  const wakes: { side: Side; streams?: readonly typeof forward[] }[] = [];
  await client.hello();

  const bindingOf = (side: Side, key: boolean | 5) => {
    const binding = side === 'home' ? forward : reverse;
    return key
      ? {
        ...binding,
        stream: `roaming:v${key === 5 ? 5 : 4}:${f.revision}:@alice:${server}`,
      }
      : binding;
  };
  const receive = async (side: Side, key: boolean | 5 = false) => {
    const binding = bindingOf(side, key);
    await cuts[side].publish(f.pairing);
    if (side === 'home') {
      const prior = await f.hj.acknowledged(nodeId, binding);
      const page = await f.hj.page(
        nodeId,
        'out',
        binding,
        prior.received.sequence,
        limits,
      );
      if (page.records.length) {
        await client.push(binding, page.records, prior.applied);
      }
    } else {
      const prior = await f.hj.heads(nodeId, 'in', binding);
      const page = await client.pull(binding, prior.received.sequence);
      await cuts.home.verify(f.pairing, page.records);
      if (page.records.length) await f.hj.receive(nodeId, page.records);
    }
  };
  const apply = async (side: Side, key: boolean | 5 = false) => {
    const { journal, peer } = side === 'home'
      ? { journal: f.fj, peer: 'home' }
      : { journal: f.hj, peer: nodeId };
    const binding = bindingOf(side, key);
    while (
      (await journal.heads(peer, 'in', binding)).received.sequence >
        (await journal.heads(peer, 'in', binding)).applied.sequence
    ) {
      assert(await cuts[other(side)].apply(journal, binding, f.pairing));
    }
  };
  const ack = async (side: Side, key: boolean | 5 = false) => {
    const binding = bindingOf(side, key);
    if (side === 'home') {
      const prior = await f.hj.acknowledged(nodeId, binding);
      const result = await client.push(binding, [], prior.applied);
      await f.hj.ack(
        nodeId,
        binding,
        result.received,
        result.applied,
        result.results,
      );
    } else {
      const prior = await f.fj.acknowledged('home', binding);
      await client.ack(
        binding,
        await f.hj.acknowledgement(nodeId, binding, prior.applied, limits),
      );
    }
    readiness[other(side)].applied(f.pairing, binding.stream);
    if (!key) readiness[side].applied(f.pairing, stream);
  };
  const transfer = async (side: Side) => {
    await receive(side);
    await apply(side);
    await ack(side);
  };
  const drainInbox = async (side: Side) => {
    await receive(side, 5);
    await apply(side, 5);
    await ack(side, 5);
  };
  let automatic = true;
  const { wake: wakeInbox, idle: waitInbox, quiesce: quiesceInbox } =
    createInboxPump(
      () => !!inbox && automatic && !connection.signal.aborted,
      async function sweepInbox() {
        await drainInbox('home');
        await drainInbox('edge');
        await drainInbox('home');
      },
    );
  for (const side of sides) {
    await cuts[side].pin(f.pairing, 'alice');
    await transfer(side);
  }

  const ingress = async (side: Side) => {
    const store = side === 'home' ? f.home : f.facade;
    const authority = cuts[side].admission({
      journal: side === 'home' ? f.hj : f.fj,
      readiness: readiness[side],
      status: () =>
        fenced
          ? 'fenced'
          : connection.signal.aborted
          ? 'disconnected'
          : 'connected',
      wake: function traceRoamingWake(streams: readonly typeof forward[]) {
        wakes.push({ side, streams });
        if (streams.some((stream) => stream.stream.startsWith('roaming:v5:'))) {
          wakeInbox();
        }
      },
      inboxLink: () => connection.signal,
      peerReceiptHead: async (stream, received) => {
        const source = other(side);
        await cuts[source].publish(f.pairing);
        return side === 'home'
          ? (await client.pull(stream, received.sequence)).head
          : (await f.hj.page(nodeId, 'out', stream, received.sequence, limits))
            .head;
      },
    });
    const hold = (publication: AccessPublication | null) =>
      publication && ({
        wait: (signal?: AbortSignal) => {
          const stage = staged[side];
          stage.count++;
          stage.next.resolve();
          stage.next = Promise.withResolvers<void>();
          return publication.wait(signal);
        },
      });
    const tenant = await openTenant(store, server, {
      ...(side === 'edge'
        ? {
          ingress: new FacadeAuth(
            await f.facade.server(),
            f.fp,
            f.node,
            health,
            {
              replicatecredentials: true,
              allowstaleauth: true,
              authmaxstalehours: 1,
            },
          ),
        }
        : {}),
      roaming: {
        ...authority,
        async prepare() {
          const prepared = await authority.prepare();
          if (!prepared) return undefined;
          return {
            ...prepared,
            stage: async (...args) =>
              hold(await prepared.stage?.(...args) ?? null),
            seal: async (...args) =>
              hold(await prepared.seal?.(...args) ?? null),
          };
        },
      },
    });
    return { tenant, store, server: await store.server() };
  };
  const home = await ingress('home');
  let edge = await ingress('edge');
  const listeners = { home: await listen(home), edge: await listen(edge) };
  return {
    call: (side: Side, ...args: Parameters<typeof listeners.home.call>) =>
      listeners[side].call(...args),
    login: (side: Side, deviceId: string, refresh = false, user = 'alice') =>
      listeners[side].call('login', undefined, {
        type: 'm.login.password',
        identifier: { type: 'm.id.user', user },
        password,
        device_id: deviceId,
        refresh_token: refresh,
      }),
    async waitForStage(side: Side, ahead = 1) {
      const stage = staged[side];
      const wanted = stage.count + ahead;
      while (stage.count < wanted) await stage.next.promise;
    },
    receive,
    apply,
    ack,
    transfer,
    cuts,
    wakes,
    streams: { home: forward, edge: reverse },
    keyStreams: {
      home: bindingOf('home', true),
      edge: bindingOf('edge', true),
    },
    selectKeys() {
      selection.keys = true;
    },
    drainInbox,
    async holdInbox() {
      automatic = false;
      await waitInbox();
    },
    resumeInbox() {
      automatic = true;
      wakeInbox();
    },
    async reconcile() {
      for (const side of ['edge', 'home'] as const) {
        await cuts[side].pin(f.pairing, 'alice');
        await transfer(side);
      }
      if (selection.keys) {
        for (const side of ['edge', 'home', 'edge', 'home'] as const) {
          await receive(side, true);
          await apply(side, true);
          await ack(side, true);
        }
      }
    },
    async disconnect() {
      await quiesceInbox(async () => {
        await f.cut();
        connection.abort();
      });
    },
    async reconnect(reopen = false) {
      if (reopen) await listeners.edge.close();
      await f.resume(reopen);
      if (reopen) {
        cuts.edge = new RoamingCuts(
          f.facade,
          await f.facadeTenant(),
          f.fp,
          f.node,
          selection,
        );
        edge = await ingress('edge');
        listeners.edge = await listen(edge);
      }
      client = await f.connect();
      await client.hello();
      connection = new AbortController();
      health.connected(f.pairing, connection.signal);
      wakeInbox();
    },
    fence() {
      fenced = true;
      for (const side of sides) readiness[side].bindingChanged();
    },
    home,
    get edge() {
      return edge;
    },
    pair: f,
    close: async () => {
      try {
        await waitInbox();
      } finally {
        for (const side of sides) readiness[side].close();
        connection.abort();
        await Promise.all(sides.map((side) => listeners[side].close()));
      }
    },
  };
}
