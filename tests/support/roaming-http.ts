import { assert } from '@std/assert';
import { pathfinder } from '@pathfinder/pathfinder';
import type { SessionIngress } from '#engine/client/session-ingress.ts';
import { AuthLinkHealth, FacadeAuth } from '#engine/facade/auth.ts';
import { RoamingCuts } from '#engine/facade/roaming.ts';
import { ReplicaReadiness } from '#engine/facade/readiness.ts';
import { openTenant } from '#engine/tenant/index.ts';
import type { AccessPublication } from '#engine/tenant/roaming-access.ts';
import { limits, nodeId, server, withPair } from './roaming-pair.ts';

export const password = 'roaming-fixture-password';
export const sides = ['home', 'edge'] as const;
export type Side = typeof sides[number];
export const other = (side: Side): Side => side === 'home' ? 'edge' : 'home';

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
    async call(route: string, token?: string, body?: unknown) {
      const response = await fetch(
        `http://127.0.0.1:${listener.addr.port}/_matrix/client/${
          route.startsWith('unstable/') ? route : 'v3/' + route
        }`,
        {
          method: body === undefined ? 'GET' : 'POST',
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
) {
  await withPair(async (pair) => {
    const fixture = await compose(pair, devices);
    try {
      await test(fixture);
    } finally {
      await fixture.close();
    }
  });
}

async function compose(
  f: Parameters<Parameters<typeof withPair>[0]>[0],
  devices?: true,
) {
  await f.selectAccount(password);
  const selection = {
    pairing: f.pairing,
    selected: new Set(['alice']),
    devices,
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

  const receive = async (side: Side) => {
    await cuts[side].publish(f.pairing);
    if (side === 'home') {
      const prior = await f.hj.acknowledged(nodeId, forward);
      const page = await f.hj.page(
        nodeId,
        'out',
        forward,
        prior.received.sequence,
        limits,
      );
      if (page.records.length) {
        await client.push(forward, page.records, prior.applied);
      }
    } else {
      const prior = await f.hj.heads(nodeId, 'in', reverse);
      const page = await client.pull(reverse, prior.received.sequence);
      await cuts.home.verify(f.pairing, page.records);
      if (page.records.length) await f.hj.receive(nodeId, page.records);
    }
  };
  const apply = async (side: Side) => {
    const { journal, peer, binding } = side === 'home'
      ? { journal: f.fj, peer: 'home', binding: forward }
      : { journal: f.hj, peer: nodeId, binding: reverse };
    while (
      (await journal.heads(peer, 'in', binding)).received.sequence >
        (await journal.heads(peer, 'in', binding)).applied.sequence
    ) {
      assert(await cuts[other(side)].apply(journal, binding, f.pairing));
    }
  };
  const ack = async (side: Side) => {
    if (side === 'home') {
      const prior = await f.hj.acknowledged(nodeId, forward);
      const result = await client.push(forward, [], prior.applied);
      await f.hj.ack(
        nodeId,
        forward,
        result.received,
        result.applied,
        result.results,
      );
    } else {
      const prior = await f.fj.acknowledged('home', reverse);
      await client.ack(
        reverse,
        await f.hj.acknowledgement(nodeId, reverse, prior.applied, limits),
      );
    }
    readiness[side].applied(f.pairing, stream);
  };
  const transfer = async (side: Side) => {
    await receive(side);
    await apply(side);
    await ack(side);
  };
  for (const side of sides) {
    await cuts[side].pin(f.pairing, 'alice');
    await transfer(side);
  }

  const facadeAuth = new FacadeAuth(
    await f.facade.server(),
    f.fp,
    f.node,
    health,
    {
      replicatecredentials: true,
      allowstaleauth: true,
      authmaxstalehours: 1,
    },
  );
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
      wake: function traceRoamingWake(streams?: readonly typeof forward[]) {
        wakes.push({ side, streams });
      },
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
      ...(side === 'edge' ? { ingress: facadeAuth } : {}),
      roaming: {
        ...authority,
        async prepare() {
          const prepared = await authority.prepare();
          return {
            ...prepared,
            stage: async (...args) => hold(await prepared.stage(...args)),
            seal: async (...args) => hold(await prepared.seal(...args)),
          };
        },
      },
    });
    return { tenant, store, server: await store.server() };
  };
  const home = await ingress('home');
  const edge = await ingress('edge');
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
    async disconnect() {
      await f.cut();
      connection.abort();
    },
    async reconnect() {
      await f.resume(false);
      client = await f.connect();
      await client.hello();
      connection = new AbortController();
      health.connected(f.pairing, connection.signal);
    },
    fence() {
      fenced = true;
      for (const side of sides) readiness[side].bindingChanged();
    },
    home,
    edge,
    pair: f,
    close: async () => {
      for (const side of sides) readiness[side].close();
      connection.abort();
      await Promise.all(sides.map((side) => listeners[side].close()));
    },
  };
}
