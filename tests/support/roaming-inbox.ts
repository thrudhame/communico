import { assert, assertEquals } from '@std/assert';
import { ToDeviceOperations } from '#engine/facade/todevice.ts';
import { EMPTY_CUT } from '#engine/facade/protocol.ts';
import { bindRole } from '#engine/facade/role.ts';
import { config } from '#engine/config.ts';
import { DomainOperations } from '#engine/facade/domain.ts';
import type { RoamingHttp, Side } from './roaming-http.ts';

export const sliding = 'unstable/org.matrix.simplified_msc3575/sync';
type Reply = Awaited<ReturnType<RoamingHttp['call']>>;

/** The crash oracle permits a not-yet-created tenant only before intake. */
export async function replayTenant<T>(open: () => Promise<T>, intake: boolean) {
  try {
    return await open();
  } catch (cause) {
    if (!(cause instanceof Deno.errors.NotFound)) throw cause;
    assertEquals(intake, false, 'ACK_LOST roaming intake power-phone');
    return null;
  }
}

export const syncInbox = (
  f: RoamingHttp,
  side: Side,
  token: string,
  since?: string,
) =>
  f.call(
    side,
    'sync?set_presence=offline' + (since ? '&since=' + since : ''),
    token,
  );
export const slideInbox = (
  f: RoamingHttp,
  side: Side,
  token: string,
  options: {
    pos?: string;
    since?: string;
    limit?: number;
    connection?: string;
  } = {},
) =>
  f.call(side, sliding + (options.pos ? '?pos=' + options.pos : ''), token, {
    conn_id: options.connection ?? 'encryption',
    extensions: {
      to_device: { enabled: true, since: options.since, limit: options.limit },
    },
  });

export function markers(reply: Reply): string[] {
  assertEquals(reply.status, 200, JSON.stringify(reply.body));
  const extensions = reply.body.extensions as typeof reply.body | undefined;
  const page = (extensions ?? reply.body).to_device as {
    events: { content: { marker: string } }[];
  };
  return page.events.map(({ content }) => content.marker);
}

export function lastReceipt(reply: Reply): string {
  const extensions = reply.body.extensions as typeof reply.body | undefined;
  const value = extensions
    ? (extensions.to_device as typeof reply.body).next_batch
    : reply.body.next_batch;
  assert(typeof value === 'string');
  return value;
}

export async function loginDevice(f: RoamingHttp, side: Side, device: string) {
  const stage = f.waitForStage(side);
  const login = f.login(side, device);
  await Promise.race([stage, login]);
  await f.transfer(side);
  const result = await login;
  assertEquals(result.status, 200, JSON.stringify(result.body));
  assert(typeof result.body.access_token === 'string');
  return result.body.access_token;
}

export async function bindPair(f: RoamingHttp) {
  const server = f.home.tenant.serverName;
  await bindRole(f.home.store, { role: 'home', server, node: '' });
  await bindRole(f.edge.store, {
    role: 'facade',
    server,
    node: f.pair.node.node,
  });
  const { pair, home, edge } = f;
  const receiver = new DomainOperations(
    edge.store,
    edge.tenant,
    pair.fp,
    pair.node,
  );
  for (
    const domain of await new DomainOperations(home.store, home.tenant, pair.hp)
      .bootstrap('alice', pair.pairing, 2)
  ) {
    await pair.client.push(domain, [domain], EMPTY_CUT);
    await receiver.apply(pair.fj, domain);
  }
}

export async function submit(
  f: RoamingHttp,
  side: Side,
  marker: string,
  recipient = '*',
) {
  const server = f.home.tenant.serverName;
  // The federation child and C-S sender use this same durable routing owner.
  // Original origin and message IDs remain independent of inbox receipt IDs.
  await f[side].tenant.tx((tx) =>
    tx.toDevice.receive(
      'origin.test',
      marker,
      '@sender:origin.test',
      'm.test',
      server,
      [{ user: '@alice:' + server, id: recipient, content: { marker } }],
      config().e2ee,
    )
  );
}

export async function exchangeTargets(f: RoamingHttp, projectInbox = true) {
  const { pair, home, edge } = f;
  const client = await pair.connect();
  await client.hello();
  const operations = {
    home: new ToDeviceOperations(
      home.store,
      home.tenant,
      pair.hp,
      undefined,
      projectInbox && home.tenant.roamingInbox
        ? (account) => account === 'alice'
        : undefined,
    ),
    edge: new ToDeviceOperations(
      edge.store,
      edge.tenant,
      pair.fp,
      pair.node,
      projectInbox && edge.tenant.roamingInbox
        ? (account) => account === 'alice'
        : undefined,
    ),
  };
  const stream = 'to-device:@alice:' + home.tenant.serverName;
  const homeStream = { source: 'home', incarnation: pair.pairing, stream };
  const edgeStream = {
    source: pair.node.node,
    incarnation: pair.node.incarnation,
    stream,
  };
  for (let round = 0; round < 2; round++) {
    await operations.home.export('alice', pair.pairing);
    const sent = await pair.fj.heads('home', 'in', homeStream);
    const page = await pair.hj.page(
      pair.node.node,
      'out',
      homeStream,
      sent.received.sequence,
      {
        maxItems: 128,
        maxBytes: 1048576,
      },
    );
    if (page.records.length) {
      await client.push(homeStream, page.records, EMPTY_CUT);
    }
    while (
      await operations.edge.apply(pair.fj, homeStream, pair.pairing)
    ) { /* drain */ }
    await operations.edge.export('alice', pair.pairing);
    const received = await pair.hj.heads(pair.node.node, 'in', edgeStream);
    const reverse = await client.pull(edgeStream, received.received.sequence);
    if (reverse.records.length) {
      await pair.hj.receive(pair.node.node, reverse.records);
    }
    while (
      await operations.home.apply(pair.hj, edgeStream, pair.pairing)
    ) { /* drain */ }
  }
}
