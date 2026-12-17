import {
  AccountSnapshots,
  exportAccountAuth,
} from '#engine/facade/accounts.ts';
import { openJournalClient } from '#engine/facade/client.ts';
import { enrolledTenant, initializeNode } from '#engine/facade/identity.ts';
import { Journal } from '#engine/facade/journal.ts';
import { enrollLink, linkHandler } from '#engine/facade/link.ts';
import { exportOwnerControl, OwnerControls } from '#engine/facade/ownership.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import { startLinkTransport } from '#engine/facade/transport.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { roomSchema } from '#engine/room/index.ts';
import { openStore } from '#engine/store/index.ts';
import { facadeTls } from './facade-tls.ts';
import { assert } from '@std/assert';
import {
  EMPTY_CUT,
  LINK_CAPABILITIES,
  LINK_SUPPORTED,
  type Stream,
} from '#engine/facade/protocol.ts';
import { RoamingCuts } from '#engine/facade/roaming.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import { hashPassword } from '#engine/tenant/users.ts';

export const server = 'logical.test';
export const nodeId = 'edge_a';
export const limits = { maxItems: 100, maxBytes: 100000 };

const oldManifest = LINK_SUPPORTED.filter(({ type }) => type !== 'roaming');
type Skew = 'legacy-home' | 'legacy-facade' | 'v4-facade';

export async function withPair<T>(
  test: (fixture: Awaited<ReturnType<typeof pair>>) => Promise<T>,
  skew?: Skew,
  storage?: { home: string; facade: string },
) {
  const fixture = await pair(skew, storage);
  try {
    return await test(fixture);
  } finally {
    await fixture.close();
  }
}

export async function pair(
  initialSkew?: Skew,
  storage?: { home: string; facade: string },
) {
  const tls = await facadeTls();
  const open = (side: 'home' | 'facade') =>
    openStore({
      dir: storage?.[side] ?? tls.dir + '/' + side,
      library: './.native/libturso_ffi.so',
      checkpointlogbytes: 65536,
      maxopenfiles: 8,
      idleseconds: 300,
    }, {
      schemas: { server: serverSchema, tenant: tenantSchema, room: roomSchema },
    });
  const home = await open('home');
  let facade = await open('facade');
  const tenant = await openTenant(home, server, { create: true });
  const node = await initializeNode(await facade.server(), server, nodeId);
  const hp = new Pairings(
    await home.server(),
    tenant.signer(),
    tenant.publicB64,
    tls.homePin,
  );
  const facadePairings = async () =>
    new Pairings(
      await facade.server(),
      node.signer(),
      node.publicKey,
      tls.facadePin,
      node,
    );
  let fp = await facadePairings();
  let skew = initialSkew;
  // Gate may load the exact pre-feature wire module from a separate archive,
  // while ordinary suite runs use the same fixture with legacy readers.
  const legacyRoot = Deno.env.get('TEST_ROAMING_LEGACY_ROOT');
  const legacy = async <T>(name: string, modern: T): Promise<T> =>
    legacyRoot
      ? (await import(`${legacyRoot}/api/engine/facade/${name}.ts`))[
        name === 'client' ? 'openJournalClient' : 'linkHandler'
      ]
      : modern;
  const legacyLink = await legacy('link', linkHandler);
  const legacyClient = await legacy('client', openJournalClient);
  const facadeJournal = async () =>
    new Journal(
      await facade.server(),
      skew === 'legacy-facade'
        ? oldManifest
        : skew === 'v4-facade'
        ? LINK_SUPPORTED.filter(({ type, version }) =>
          type !== 'roaming' || version < 5
        )
        : LINK_SUPPORTED,
    );
  let fj = await facadeJournal();
  const hj = new Journal(await home.server(), LINK_SUPPORTED);
  let deviceReceiver: ((stream: Stream) => boolean) | undefined;
  const handler = () => {
    const options = {
      server,
      node: nodeId,
      incarnation: node.incarnation,
      journal: fj,
      limits,
      pairings: () => Promise.resolve(fp),
      roamingDeviceSelection: function deviceSelection(
        _pairing: string,
        _revision: number,
        stream: Stream,
      ) {
        return deviceReceiver?.(stream) ?? false;
      },
    };
    return (skew === 'legacy-facade' ? legacyLink : linkHandler)(options);
  };
  let handle = handler();
  const listen = (port: number) =>
    startLinkTransport({
      hostname: '127.0.0.1',
      port,
      tls: tls.facade,
      authorize: (pin) => fp.allowsHome(pin),
      handle: (request, pin) => handle(request, pin),
    });
  let transport = await listen(0);
  const port = Number(new URL(transport.url).port);
  let connected = true;
  try {
    const bundle = await hp.create({
      node: nodeId,
      url: transport.url,
      facadePin: tls.facadePin,
      expires: Date.now() + 60000,
      required: [...LINK_CAPABILITIES],
    });
    await fp.accept(bundle);
    await enrollLink(hp, bundle.id, tls.home, bundle.secret);
    const connect = () =>
      (skew === 'legacy-home' ? legacyClient : openJournalClient)(
        hp,
        bundle.id,
        tls.home,
        skew === 'legacy-home' ? oldManifest : LINK_SUPPORTED,
      );
    const homeCuts = new RoamingCuts(home, tenant, hp);
    const facadeTenant = () => enrolledTenant(facade, fp, server, nodeId);
    return {
      client: await connect(),
      connect,
      home,
      hp,
      hj,
      homeCuts,
      tenant,
      node,
      facadeTenant,
      get fp() {
        return fp;
      },
      pairing: bundle.id,
      revision: (await fp.active()).body.revision,
      selectDeviceReceiver(receiver: (stream: Stream) => boolean) {
        deviceReceiver = receiver;
      },
      get facade() {
        return facade;
      },
      get fj() {
        return fj;
      },
      async facadeCuts() {
        return new RoamingCuts(facade, await facadeTenant(), fp, node);
      },
      async cut() {
        await transport.close();
        connected = false;
      },
      async resume(restart: boolean, nextSkew?: Skew) {
        skew = nextSkew;
        if (restart) {
          await facade.close();
          facade = await open('facade');
          fp = await facadePairings();
        }
        fj = await facadeJournal();
        handle = handler();
        if (!connected) {
          transport = await listen(port);
          connected = true;
        }
      },
      async selectAccount(password?: string) {
        await tenant.tx(async (tx) => {
          await tx.users.insert('alice', 'Alice');
          await tx.users.insert('bob', 'Bob');
          if (password) {
            await tx.credentials.set('alice', hashPassword(password));
          }
        });
        const ft = await facadeTenant();
        const control = await exportOwnerControl(home, tenant, hp, bundle.id);
        const client = await connect();
        await client.push(control, [control], EMPTY_CUT);
        const owners = new OwnerControls(
          await facade.server(),
          await facade.tenant(server),
          fp,
          node,
        );
        assert(await owners.apply(fj, control));
        const account = await exportAccountAuth(
          home,
          tenant,
          hp,
          bundle.id,
          'alice',
          !!password,
        );
        await client.push(account, [account], EMPTY_CUT);
        assert(
          await new AccountSnapshots(facade, ft, fp, owners).apply(fj, account),
        );
      },
      async close() {
        if (connected) await transport.close();
        await home.close();
        await facade.close();
        await tls.close();
      },
    };
  } catch (error) {
    await transport.close();
    await home.close();
    await facade.close();
    await tls.close();
    throw error;
  }
}
