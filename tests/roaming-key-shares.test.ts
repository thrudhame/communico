import {
  assert,
  assertEquals,
  assertObjectMatch,
  assertRejects,
  assertThrows,
} from '@std/assert';
import { authorityPublication } from '#engine/facade/authority-publication.ts';
import { DeviceOperations } from '#engine/facade/devices.ts';
import { DomainOperations } from '#engine/facade/domain.ts';
import { EMPTY_CUT, type Stream } from '#engine/facade/protocol.ts';
import { config, setConfigForTests } from '#engine/config.ts';
import { localClaim } from '#engine/e2ee.ts';
import { authenticateRequest } from '#engine/federation/auth.ts';
import { claimUserKeys } from '#engine/federation/e2ee.ts';
import { PendingContacts } from '#engine/federation/pending-contacts.ts';
import type { KeyStore } from '#engine/federation/keys.ts';
import { bindRole } from '#engine/facade/role.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { Conn } from '#engine/store/db.ts';
import { StoragePressureError } from '#engine/store/pressure.ts';
import { archivedDeviceFacts } from '#engine/tenant/device-replay.ts';
import { validatePoolKey } from '#engine/tenant/e2ee.ts';
import {
  fallbackFactOf,
  fallbackProposalOf,
  fallbackUse,
} from '#engine/tenant/fallback-publications.ts';
import { sanitizeRestoredTenant } from '#engine/tenant/restore.ts';
import { restoredTenantWork } from '#engine/tenant/restore-work.ts';
import { replacementBase } from '#engine/tenant/roaming-key-shares.ts';
import { onTenantStream } from '#engine/tenant/streams.ts';
import {
  b64encodeStd,
  exportPublicKeyRaw,
  generateSigningKeypair,
  signJson,
} from '#engine/signing-primitives.js';
import {
  type RoamingHttp,
  type Side,
  withRoamingHttp,
} from './support/roaming-http.ts';

const id = 'ROAM';
const algorithm = 'signed_curve25519';
const fakePublic = () =>
  b64encodeStd(crypto.getRandomValues(new Uint8Array(32)));
type Json = Record<string, unknown>;

Deno.test('fallback use identifies the exact published algorithm and revision', () => {
  const publication = {
    kind: 'publication' as const,
    algorithm: 'curve25519' as const,
    deviceId: id,
    deviceIncarnation: 'device-incarnation',
    homeIncarnation: 'home-incarnation',
    revision: 12,
    spare: { id: 'same-id', key: fakePublic() },
  };
  const use = fallbackUse(publication);
  assert(use);
  assertEquals(use.id, publication.spare.id);
  assertEquals(use.kind, 'used');
  assertEquals(use.algorithm, 'curve25519');
  assertEquals(use.revision, 12);
  assertEquals(fallbackUse({ ...publication, spare: null }), null);
});

Deno.test('fallback review: replacement base distinguishes current edge lineage from home changes', () => {
  assertEquals(replacementBase(11, 11, null, null), { expected: 11, root: 11 });
  assertEquals(replacementBase(11, 14, 11, null), { expected: 14, root: 11 });
  assertEquals(replacementBase(12, 14, 11, 11), { expected: 14, root: 11 });
  assertEquals(replacementBase(12, 14, 13, 11), null);
  assertEquals(replacementBase(12, 14, null, 11), null);
  assertEquals(replacementBase(15, 14, 11, 11), null);
});

Deno.test('fallback review: only v4 can decode a plain fallback and the tag fixes the format', () => {
  const user = '@alice:example.test';
  const proposal = {
    algorithm: 'curve25519',
    revision: 1,
    id: 'plain',
    key: fakePublic(),
  } as const;
  const fact = {
    algorithm: proposal.algorithm,
    deviceId: id,
    deviceIncarnation: 'device',
    homeIncarnation: 'home',
    revision: 2,
    kind: 'publication',
    spare: { id: proposal.id, key: proposal.key },
  } as const;
  assertEquals(fallbackFactOf(fact, user, true), fact);
  assertThrows(() => fallbackFactOf(fact, user), MatrixError);
  assertEquals(fallbackProposalOf(proposal, user, id), proposal);
  assertThrows(() =>
    fallbackProposalOf({ ...proposal, key: 'too short' }, user, id)
  );
  assertThrows(
    () => fallbackProposalOf({ ...proposal, algorithm: 'other' }, user, id),
    MatrixError,
  );
});

Deno.test('intrinsic pool key validation preserves canonical material', () => {
  assertEquals(validatePoolKey('curve25519:plain', 'public'), {
    algorithm: 'curve25519',
    id: 'plain',
    json: '"public"',
  });
  assertEquals(
    validatePoolKey(algorithm + ':signed', {
      signatures: { '@a:test': { 'ed25519:A': 'sig' } },
      key: 'public',
    }),
    {
      algorithm,
      id: 'signed',
      json: '{"key":"public","signatures":{"@a:test":{"ed25519:A":"sig"}}}',
    },
  );
  assertThrows(
    () => validatePoolKey(algorithm + ':signed', { key: 'public' }),
    MatrixError,
  );
  assertThrows(() => validatePoolKey(':id', 'public'), MatrixError);
});

async function device(f: RoamingHttp, legacyFallbacks: Json = {}) {
  const stage = f.waitForStage('home');
  const login = f.login('home', id);
  await Promise.race([stage, login]);
  await f.transfer('home');
  const session = await login;
  assertEquals(session.status, 200);
  assert(typeof session.body.access_token === 'string');
  const token = session.body.access_token;
  const user = '@alice:' + f.home.tenant.serverName;
  await bindRole(f.home.store, {
    role: 'home',
    server: f.home.tenant.serverName,
    node: '',
  });
  await bindRole(f.edge.store, {
    role: 'facade',
    server: f.home.tenant.serverName,
    node: f.pair.node.node,
  });
  const domain = new DomainOperations(
    f.edge.store,
    f.edge.tenant,
    f.pair.fp,
    f.pair.node,
  );
  for (
    const record of await new DomainOperations(
      f.home.store,
      f.home.tenant,
      f.pair.hp,
    ).bootstrap('alice', f.pair.pairing, 2)
  ) {
    await f.pair.client.push(record, [record], EMPTY_CUT);
    await domain.apply(f.pair.fj, record);
  }
  const pair = await generateSigningKeypair() as CryptoKeyPair;
  const peer = await generateSigningKeypair() as CryptoKeyPair;
  const signing = 'ed25519:' + id;
  async function sign<T extends Json>(json: T) {
    await signJson(json, user, signing, pair.privateKey);
    return json;
  }
  async function upload(side: Side, payload: Json) {
    return await f.call(side, 'keys/upload', token, payload);
  }
  async function claim(side: Side, alg = algorithm, federation = false) {
    const content = { one_time_keys: { [user]: { [id]: alg } } };
    const { status, body } = federation
      ? { status: 200, body: await signedClaim(side, content) }
      : await f.call(side, 'keys/claim', token, content);
    assertEquals(status, 200);
    const keys = body.one_time_keys as Record<string, Record<string, Json>>;
    return {
      ids: Object.keys(keys[user]?.[id] ?? {}),
      keys: keys[user]?.[id] ?? {},
      failures: body.failures,
    };
  }
  async function signedClaim(side: Side, content: Json) {
    const { server, tenant } = f[side];
    const destination = tenant.serverName, origin = 'claim-peer.test';
    const method = 'POST', uri = '/_matrix/federation/v1/user/keys/claim';
    const keyId = 'ed25519:claims';
    const request: Json = { method, uri, origin, destination, content };
    await signJson(request, origin, keyId, peer.privateKey);
    const sig =
      (request.signatures as Record<string, Record<string, string>>)[origin][
        keyId
      ];
    const contacts = new PendingContacts(server);
    try {
      // The fixture supplies only discovery of the signed peer's public key.
      const unexpected = () => {
        throw new Error('unexpected key service');
      };
      const keys: KeyStore = {
        getVerifyKey: (name: string, key: string) => {
          assertEquals([name, key], [origin, keyId]);
          return Promise.resolve(peer.publicKey);
        },
        acquireKeyDoc: unexpected,
        listServerKeys: unexpected,
        listKeyChanges: unexpected,
        acceptKeyChange: unexpected,
        forgetServerKeys: unexpected,
      };
      assertEquals(
        await authenticateRequest({ server, keys, contacts }, destination, {
          method,
          uri,
          authorization:
            `X-Matrix origin="${origin}",destination="${destination}",key="${keyId}",sig="${sig}"`,
          body: new TextEncoder().encode(JSON.stringify(content)),
        }),
        origin,
      );
      return await claimUserKeys(content, tenant);
    } finally {
      await contacts.close();
    }
  }
  async function uploadOtks(side: Side, names: string[]) {
    return await upload(side, {
      one_time_keys: Object.fromEntries(
        await Promise.all(names.map(async (name) => [
          algorithm + ':' + name,
          await sign({ key: fakePublic() }),
        ])),
      ),
    });
  }
  async function publishSpare() {
    const { pair } = f;
    const source = new DeviceOperations(f.home.store, f.home.tenant, pair.hp);
    const target = new DeviceOperations(
      f.edge.store,
      f.edge.tenant,
      pair.fp,
      pair.node,
    );
    for (
      const record of await source.exportChanges('alice', pair.pairing, true)
    ) {
      if (record.type !== 'device-fallback') continue;
      await pair.client.push(record, [record], EMPTY_CUT);
      assert(await target.apply(pair.fj, record, pair.pairing));
    }
  }
  const spare = algorithm + ':spare';
  assertEquals(
    (await upload('home', {
      device_keys: await sign({
        user_id: user,
        device_id: id,
        algorithms: ['m.olm.v1.curve25519-aes-sha2'],
        keys: {
          [signing]: b64encodeStd(await exportPublicKeyRaw(pair.publicKey)),
          ['curve25519:' + id]: fakePublic(),
        },
      }),
      fallback_keys: {
        [spare]: await sign({ key: fakePublic(), fallback: true }),
        ...legacyFallbacks,
      },
    })).status,
    200,
  );
  await publishSpare();
  return { upload, claim, uploadOtks, spare, sign, token };
}

Deno.test('fallback review: facade replacements on one observed generation arrive in order', async () => {
  await withRoamingHttp(
    async (f) => {
      const d = await device(f);
      await f.reconcile();
      async function rotate(side: Side, name: string) {
        const keyId = algorithm + ':' + name;
        assertEquals(
          (await d.upload(side, {
            fallback_keys: {
              [keyId]: await d.sign({ key: fakePublic(), fallback: true }),
            },
          })).status,
          200,
        );
        return keyId;
      }
      await f.disconnect();
      await rotate('edge', 'first');
      const latest = await rotate('edge', 'second');
      await f.reconnect();
      await f.reconcile();
      assertEquals((await d.claim('home')).ids, [latest]);
      assertEquals((await d.claim('edge')).ids, [latest]);

      await f.disconnect();
      await rotate('edge', 'stale-first');
      const home = await rotate('home', 'home-wins');
      await rotate('edge', 'stale-second');
      await f.reconnect();
      await f.reconcile();
      assertEquals((await d.claim('edge')).ids, [home]);
      assertEquals((await d.claim('home')).ids, [home]);
    },
    true,
    true,
  );
});

Deno.test('fallback review: scope start cannot accept changed material under a legacy spare ID', async () => {
  await withRoamingHttp(
    async (f) => {
      const d = await device(f);
      // Publish starts the local home scope. Do not apply/ack the peer's
      // bootstrap: home still holds the pre-v4 spare without roaming history.
      f.selectKeys();
      await f.receive('home', true);
      const original = await d.claim('home');
      assertEquals(original.ids, [d.spare]);
      const changed = await d.upload('home', {
        fallback_keys: {
          [d.spare]: await d.sign({ key: fakePublic(), fallback: true }),
        },
      });
      assertEquals([changed.status, changed.body.errcode], [
        400,
        'M_INVALID_PARAM',
      ]);
      await f.reconcile();
      assertEquals((await d.claim('edge')).keys, original.keys);
    },
    true,
    'deferred',
  );
});

Deno.test('fallback final review: facade cannot accept a rotation before the home baseline', async () => {
  await withRoamingHttp(
    async (f) => {
      const id = 'curve25519:replacement';
      const key = fakePublic();
      const d = await device(f, { 'curve25519:initial': fakePublic() });
      f.selectKeys();
      await f.receive('edge', true); // Stage v4 at edge without applying bootstrap.
      const upload = () => d.upload('edge', { fallback_keys: { [id]: key } });
      const early = await upload();
      assertEquals([early.status, early.body.errcode], [503, 'M_UNAVAILABLE']);
      await f.reconcile();
      assertEquals((await upload()).status, 200);
      await f.reconcile();
      assertEquals((await d.claim('home', 'curve25519')).keys, { [id]: key });
    },
    true,
    'deferred',
  );
});

Deno.test('fallback final review: home use is published for both early and ready claims', async () => {
  await withRoamingHttp(
    async (f) => {
      const plain = 'curve25519:initial';
      const d = await device(f, { [plain]: fakePublic() });
      const unused = async () => {
        const result = await f.call(
          'edge',
          'sync?set_presence=offline',
          d.token,
        );
        assertEquals(result.status, 200);
        return result.body.device_unused_fallback_key_types;
      };
      assertEquals((await d.claim('home', 'curve25519')).ids, [plain]);
      f.selectKeys();
      await f.reconcile();
      assertEquals(await unused(), [algorithm]);
      assertEquals((await d.claim('home')).ids, [d.spare]);
      await f.reconcile();
      assertEquals(await unused(), []);
      const rotated = algorithm + ':rotated';
      assertEquals(
        (await d.upload('home', {
          fallback_keys: {
            [rotated]: await d.sign({ key: fakePublic(), fallback: true }),
          },
        })).status,
        200,
      );
      await f.reconcile();
      assertEquals(await unused(), [algorithm]);
      assertEquals((await d.claim('edge')).ids, [rotated]);
    },
    true,
    'deferred',
  );
});

Deno.test('fallback review: plain Curve25519 spare is reusable alongside the signed spare', async () => {
  await withRoamingHttp(
    async (f) => {
      const plain = 'curve25519';
      const previous = plain + ':spare'; // The signed ID has the same suffix.
      const material = fakePublic();
      const d = await device(f, { [previous]: material });
      await f.reconcile();
      async function unused(side: Side) {
        const { status, body } = await f.call(
          side,
          'sync?set_presence=offline',
          d.token,
        );
        assertEquals(status, 200);
        return body.device_unused_fallback_key_types;
      }
      assertEquals(await unused('edge'), [plain, algorithm]);
      await f.disconnect();
      assertEquals((await d.claim('edge', plain)).keys, {
        [previous]: material,
      });
      assertEquals((await d.claim('edge', plain, true)).keys, {
        [previous]: material,
      });
      assertEquals(await unused('edge'), [algorithm]);
      const next = plain + ':next';
      const replacement = fakePublic();
      assertEquals(
        (await d.upload('edge', { fallback_keys: { [next]: replacement } }))
          .status,
        200,
      );
      await f.reconnect();
      await f.reconcile();
      assertEquals(await unused('home'), [plain, algorithm]);
      assertEquals((await d.claim('edge', plain)).keys, {
        [next]: replacement,
      });
      await f.reconcile();
      assertEquals(await unused('home'), [algorithm]);
      assertEquals((await d.claim('home', plain, true)).keys, {
        [next]: replacement,
      });
      assertEquals((await d.claim('home')).ids, [d.spare]);
      const server = f.edge.tenant.serverName;
      const db = await f.edge.store.tenant(server);
      const facts = await archivedDeviceFacts(
        db,
        server,
        f.pair.node.node,
        f.pair.node.incarnation,
      );
      assertEquals(
        facts.filter(({ key }) => key[0] === 'fallback_use_intents').length,
        0,
        'an archived v4-only use must not enter the legacy replay lane',
      );
      const { facade } = await restoredTenantWork(db, 0, new Map(), server);
      assertObjectMatch(facade, {
        roamingKeys: {
          spareUses: [
            { algorithm: plain, key_id: 'spare' },
            { algorithm: plain, key_id: 'next' },
          ],
        },
      });
    },
    true,
    true,
  );
});

Deno.test('roaming gives each side disjoint OTKs offline, then rebalances on reconnect', async () => {
  const enabled = config().federation.enabled;
  setConfigForTests({ federation: { enabled: true } });
  try {
    await withRoamingHttp(
      async (f) => {
        const d = await device(f);
        assertEquals(
          (await d.uploadOtks('home', ['older-1', 'older-2'])).status,
          200,
        );
        await f.reconcile();
        await f.disconnect();
        const [home, edge, s2sHome, s2sEdge] = await Promise.all([
          d.claim('home'),
          d.claim('edge'),
          d.claim('home', algorithm, true),
          d.claim('edge', algorithm, true),
        ]);
        const used = [home, edge, s2sHome, s2sEdge].flatMap((claim) =>
          claim.ids
        ).filter((key) => key !== d.spare);
        assertEquals(
          [...edge.ids, ...s2sEdge.ids].filter((key) => key !== d.spare),
          [algorithm + ':older-1'],
          'the facade must receive the oldest starter share',
        );
        assertEquals(used.length, 2);
        assertEquals(
          new Set(used),
          new Set([
            algorithm + ':older-1',
            algorithm + ':older-2',
          ]),
          'both starters must be claimed exactly once',
        );
        assertEquals(home.failures, {});
        assertEquals(edge.failures, {});
        for (const side of ['home', 'edge'] as const) {
          assertEquals((await d.claim(side)).ids, [d.spare]);
        }
        assertEquals(
          (await d.uploadOtks('home', ['refill-1', 'refill-2'])).status,
          200,
        );
        assertEquals((await d.claim('edge')).ids, [d.spare]);
        await f.reconnect();
        await f.reconcile();
        assertEquals(
          new Set([
            ...(await d.claim('edge')).ids,
            ...(await d.claim('home')).ids,
          ]),
          new Set([algorithm + ':refill-1', algorithm + ':refill-2']),
        );
      },
      true,
      true,
    );
  } finally {
    setConfigForTests({ federation: { enabled } });
  }
});

Deno.test('roaming counts only locally claimable cohorts and sync sees exact fallback replacement and use', async () => {
  await withRoamingHttp(
    async (f) => {
      const d = await device(f);
      await f.reconcile();
      const rotating = algorithm + ':rotated';
      const newSpare = await d.sign({ key: fakePublic(), fallback: true });
      const ordinary = (side: Side, since?: string) =>
        f.call(
          side,
          'sync?set_presence=offline&timeout=1000' +
            (since ? '&since=' + encodeURIComponent(since) : ''),
          d.token,
        );
      const sliding = async (side: Side, pos?: string) => {
        const { status, body } = await f.call(
          side,
          'unstable/org.matrix.simplified_msc3575/sync?set_presence=offline&timeout=1000' +
            (pos ? '&pos=' + encodeURIComponent(pos) : ''),
          d.token,
          { conn_id: 'keys', extensions: { e2ee: { enabled: true } } },
        );
        assertEquals(status, 200);
        const extensions = body.extensions as { e2ee: Json };
        return { e2ee: extensions.e2ee, pos: body.pos as string };
      };
      await f.disconnect();
      assertEquals((await d.uploadOtks('edge', ['older'])).status, 200);
      assertEquals((await d.uploadOtks('edge', ['a-newer'])).status, 200);
      assertEquals((await ordinary('edge')).body.device_one_time_keys_count, {
        [algorithm]: 0,
      });
      assertEquals((await d.claim('edge')).ids, [d.spare]);
      const before = await ordinary('home');
      const beforeSliding = await sliding('edge');
      assertEquals(
        (await d.upload('edge', { fallback_keys: { [rotating]: newSpare } }))
          .status,
        200,
      );
      await f.reconnect();
      await f.reconcile();
      const [homeDelta, edgeDelta] = await Promise.all([
        ordinary('home', before.body.next_batch as string),
        sliding('edge', beforeSliding.pos),
      ]);
      assertEquals(homeDelta.status, 200);
      assertEquals(
        homeDelta.body.device_unused_fallback_key_types,
        [algorithm],
      );
      assertEquals(edgeDelta.e2ee.device_one_time_keys_count, {
        [algorithm]: 2,
      });
      assertEquals(edgeDelta.e2ee.device_unused_fallback_key_types, [
        algorithm,
      ]);
      assertEquals((await d.claim('edge')).ids, [algorithm + ':older']);
      assertEquals((await d.claim('edge')).ids, [algorithm + ':a-newer']);
      assertEquals((await d.claim('edge')).ids, [rotating]);
      assertEquals(
        (await ordinary('edge')).body.device_unused_fallback_key_types,
        [],
      );
      await f.reconcile();
      assertEquals(
        (await ordinary('home')).body.device_unused_fallback_key_types,
        [],
      );
      assertEquals((await d.claim('home')).ids, [rotating]);
    },
    true,
    true,
  );
});

Deno.test('an authenticated starter grant does not re-enter the upload size policy', async () => {
  await withRoamingHttp(
    async (f) => {
      const d = await device(f);
      await f.reconcile();
      const key = await d.sign({
        key: fakePublic(),
        padding: 'x'.repeat(2048),
      });
      const starter = algorithm + ':before-limit';
      assertEquals(
        (await d.upload('home', {
          one_time_keys: { [starter]: key },
        })).status,
        200,
      );
      assertEquals((await d.uploadOtks('home', ['retained'])).status, 200);
      const previous = config().e2ee.maxkeybytes;
      try {
        // Apply a record already admitted by home. The new local limit still
        // rejects an equally sized fresh upload.
        setConfigForTests({ e2ee: { maxkeybytes: 1024 } });
        assertEquals(
          (await d.upload('edge', {
            one_time_keys: { [algorithm + ':new-upload']: key },
          })).status,
          413,
        );
        await f.reconcile();
      } finally {
        setConfigForTests({ e2ee: { maxkeybytes: previous } });
      }
      await f.disconnect();
      assertEquals((await d.claim('edge')).ids, [starter]);
    },
    true,
    true,
  );
});

Deno.test('roaming starter waits for Edge capacity and reserves the available slot', async function roamingStarterCapacity() {
  const previous = config().e2ee.maxonetimekeys;
  setConfigForTests({ e2ee: { maxonetimekeys: 2 } });
  try {
    await withRoamingHttp(
      async function exerciseStarterCapacity(f) {
        const d = await device(f);
        await f.reconcile();
        const plain = 'curve25519';
        assertEquals(
          (await d.upload('edge', {
            one_time_keys: {
              [`${plain}:first`]: fakePublic(),
              [`${plain}:second`]: fakePublic(),
            },
          })).status,
          200,
        );
        await f.reconcile();
        assertEquals(
          (await d.uploadOtks('home', ['first', 'retained'])).status,
          200,
        );
        await f.reconcile();
        const rotated = `${algorithm}:capacity-spare`;
        assertEquals(
          (await d.upload('edge', {
            fallback_keys: {
              [rotated]: await d.sign({ key: fakePublic(), fallback: true }),
            },
          })).status,
          200,
          'a full pool must still accept a fallback-only upload',
        );
        assertEquals(
          (await d.upload('home', {})).body.one_time_key_counts,
          { [algorithm]: 2 },
          'Home keeps both keys until Edge reserves capacity',
        );
        assertEquals((await d.claim('edge')).ids, [d.spare]);
        assertEquals((await d.claim('edge', plain)).ids, [`${plain}:first`]);
        await f.receive('edge', true);
        await f.apply('edge', true); // Home receives the newly reserved slot.
        await f.ack('edge', true);
        await f.disconnect();
        await f.reconnect(true); // Reopen Edge while the grant is in flight.
        assertEquals(
          (await d.upload('edge', {
            one_time_keys: { [`${plain}:would-fill`]: fakePublic() },
          })).status,
          413,
          'a concurrent upload cannot use the reserved slot',
        );
        assertEquals((await d.claim('home')).ids, [`${algorithm}:retained`]);
        await f.reconcile();
        assertEquals((await d.claim('edge')).ids, [`${algorithm}:first`]);
        assertEquals((await d.claim('edge', plain)).ids, [`${plain}:second`]);

        await f.reconcile(); // Home learns Edge spent the previous starter.
        assertEquals(
          (await d.uploadOtks('home', ['next', 'stay'])).status,
          200,
        );
        await f.receive('home', true);
        await f.apply('home', true); // Edge reserves another slot.
        await f.ack('home', true);
        assertEquals((await d.claim('home')).ids, [`${algorithm}:next`]);
        await f.reconcile(); // No starter remains eligible; settle the offer.
        assertEquals(
          (await d.upload('edge', {
            one_time_keys: {
              [`${plain}:new-first`]: fakePublic(),
              [`${plain}:new-second`]: fakePublic(),
            },
          })).status,
          200,
          'an unused reservation must release its slot',
        );
      },
      true,
      true,
    );
  } finally {
    setConfigForTests({ e2ee: { maxonetimekeys: previous } });
  }
});

Deno.test('roaming grant is fenced at source before apply and ambiguous restored copies are burned', async () => {
  await withRoamingHttp(
    async (f) => {
      const d = await device(f);
      await f.reconcile();
      assertEquals(
        (await d.uploadOtks('home', ['first', 'second'])).status,
        200,
      );
      await f.receive('home', true);
      await f.apply('home', true); // Deliver probe; retain exact reverse report.
      await f.ack('home', true);
      await f.receive('edge', true);
      await f.apply('edge', true); // Source transfer commits here.
      await f.ack('edge', true);
      await f.receive('home', true); // Received on disk, not applied.
      await f.disconnect();
      assertEquals((await d.claim('home')).ids, [algorithm + ':second']);
      assertEquals((await d.claim('edge')).ids, [d.spare]);
      await f.reconnect(true);
      let syncWakes = 0;
      const stop = onTenantStream(function observeGrant(store, tenant, source) {
        if (
          store === f.edge.store && tenant === f.edge.tenant.serverName &&
          source === 'replica'
        ) syncWakes++;
      });
      try {
        await f.apply('home', true); // Apply, then lose the ACK.
        assertEquals(syncWakes, 1, 'the installed pool must wake local sync');
      } finally {
        stop();
      }
      await f.disconnect();
      assertEquals((await d.claim('edge')).ids, [algorithm + ':first']);
      await f.reconnect(true);
      await f.receive('home', true);
      await f.apply('home', true);
      await f.ack('home', true);
      assertEquals((await d.claim('edge')).ids, [d.spare]);
      assertEquals((await d.uploadOtks('home', ['burn', 'stay'])).status, 200);
      await f.reconcile();
      const server = f.edge.tenant.serverName;
      const edge = await f.edge.store.tenant(server);
      assertEquals((await d.uploadOtks('edge', ['pending'])).status, 200);
      const archivedWork = await restoredTenantWork(edge, 0, new Map(), server);
      assertObjectMatch(archivedWork.facade, {
        roamingKeys: {
          scopes: [{ localpart: 'alice', burned: 0 }],
          pending: [{
            localpart: 'alice',
            algorithm,
            key_id: 'pending',
          }],
        },
      });
      const restored = await edge.tx(sanitizeRestoredTenant);
      assertEquals(restored.oneTimeKeys, 1);
      const work = await restoredTenantWork(edge, 0, new Map(), server);
      assertObjectMatch(work.facade, {
        roamingKeys: {
          scopes: [{ localpart: 'alice', burned: 1 }],
          pending: [],
        },
      });
      assertEquals(
        await edge.query(
          'SELECT state FROM roaming_key_ids WHERE key_id=?',
          ['burn'],
        ),
        [{ state: 'spent' }],
      );
      assertEquals(
        await edge.query(
          'SELECT confirmed FROM fallback_publications WHERE device_id=? AND spare_json IS NOT NULL',
          [id],
        ),
        [{ confirmed: 0 }],
      );
      const result = await localClaim(
        f.edge.tenant,
        [[`@alice:${server}`, { [id]: algorithm }]],
        config().e2ee,
        {},
      );
      assertEquals(result.one_time_keys, {});
      assertEquals(
        (result.failures as Record<string, Json>)[server]?.errcode,
        'M_UNAVAILABLE',
      );
      assertEquals((await d.claim('home')).ids, [algorithm + ':stay']);
    },
    true,
    true,
  );
});

Deno.test('v4 reconciles durable export despite refused pointer repair without another wake', async function roamingKeyExportPressure() {
  await withRoamingHttp(
    async function exerciseKeyExport(f) {
      await device(f);
      f.selectKeys();
      const { fj, pairing } = f.pair;
      const stream = f.keyStreams.edge;
      const db = await f.edge.store.tenant(f.edge.tenant.serverName);
      const wakes: (readonly Stream[])[] = [];
      function wake(streams: readonly Stream[]) {
        wakes.push(streams);
      }
      const pin = 'UPDATE roaming_key_intents SET device_cut';
      const pointer = 'UPDATE roaming_key_intents SET published';
      const begin = 'INSERT INTO roaming_key_scopes';
      const original = Conn.prototype.execute;
      const refused = new StoragePressureError();
      let refuse = [pin];
      Conn.prototype.execute = function refuseKeyWrite(sql, values) {
        return refuse.some((prefix) => sql.startsWith(prefix))
          ? Promise.reject(refused)
          : original.call(this, sql, values);
      };
      try {
        assertEquals(
          await assertRejects(() => f.cuts.edge.publish(pairing, wake)),
          refused,
        );
        assertEquals(
          (await fj.heads('home', 'out', stream)).received,
          EMPTY_CUT,
        );
        assertEquals(wakes, []);
        refuse = [pointer];
        assertEquals(await f.cuts.edge.publish(pairing, wake), true);
        assertEquals(
          (await fj.heads('home', 'out', stream)).received.sequence,
          1,
        );
        assertEquals(wakes, [[stream]]);
        refuse = [begin, pin, pointer];
        assertEquals(await f.cuts.edge.publish(pairing, wake), false);
        assertEquals(
          await db.query('SELECT published FROM roaming_key_intents'),
          [
            { published: 0 },
          ],
        );
      } finally {
        Conn.prototype.execute = original;
      }
      assertEquals(await f.cuts.edge.publish(pairing, wake), false);
      assertEquals(wakes, [[stream]]);
      assertEquals(
        await db.query('SELECT published FROM roaming_key_intents'),
        [
          { published: 1 },
        ],
      );
    },
    true,
    'deferred',
  );
});

Deno.test('v4 publishes the queued suffix despite refused pointer repair', async function roamingKeyExportSuffix() {
  await withRoamingHttp(
    async function exerciseKeyExportSuffix(f) {
      const d = await device(f);
      await f.reconcile();
      assertEquals(
        (await f.call('edge', 'account/whoami', d.token)).status,
        200,
      );
      await f.transfer('edge');
      const { fj, pairing } = f.pair;
      const stream = f.keyStreams.edge;
      const before = (await fj.heads('home', 'out', stream)).received.sequence;
      const names = Array.from({ length: 129 }, (_, i) => `suffix-${i}`);
      assertEquals((await d.uploadOtks('edge', names)).status, 200);

      const wakes: (readonly Stream[])[] = [];
      function wake(streams: readonly Stream[]) {
        wakes.push(streams);
      }
      const original = Conn.prototype.execute;
      const refused = new StoragePressureError();
      let attempts = 0;
      Conn.prototype.execute = function refuseKeyPointers(sql, values) {
        if (sql.startsWith('UPDATE roaming_key_intents SET published')) {
          attempts++;
          assert(
            attempts <= names.length,
            'publication revisited the same batch',
          );
          return Promise.reject(refused);
        }
        return original.call(this, sql, values);
      };
      try {
        assert(await f.cuts.edge.publish(pairing, wake));
        assertEquals(
          (await fj.heads('home', 'out', stream)).received.sequence,
          before + names.length,
        );
        assertEquals(attempts, names.length);
        attempts = 0;
        assertEquals(await f.cuts.edge.publish(pairing, wake), false);
        assertEquals(attempts, names.length);
      } finally {
        Conn.prototype.execute = original;
      }
      assertEquals(wakes, [[stream]]);
      assertEquals(await f.cuts.edge.publish(pairing, wake), false);
      const db = await f.edge.store.tenant(f.edge.tenant.serverName);
      assertEquals(
        await db.query('SELECT pos FROM roaming_key_intents WHERE published=0'),
        [],
      );
      assertEquals(wakes, [[stream]]);
    },
    true,
    true,
  );
});

Deno.test('v4 bootstrap publishes authority and its reply only at the owning commit', async function roamingKeyAuthorityCommit() {
  await withRoamingHttp(
    async function exerciseKeyAuthority(f) {
      const d = await device(f);
      f.selectKeys();
      const { hj, node, pairing } = f.pair;
      const { home, edge } = f.keyStreams;
      const epoch = authorityPublication(f.home.server);
      const edgeEpoch = authorityPublication(f.edge.server);
      const seen = [epoch.epoch, edgeEpoch.epoch];
      await f.receive('edge', true);
      assertEquals(edgeEpoch.epoch, seen[1] + 1);
      assertEquals(epoch.epoch, seen[0]);
      const wakes: (readonly Stream[])[] = [];
      function apply() {
        return f.cuts.home.apply(hj, edge, pairing, function wake(streams) {
          wakes.push(streams);
        });
      }
      const finish = hj.finishTenantStage;
      const refused = new StoragePressureError();
      hj.finishTenantStage = function refuseCompletion() {
        return Promise.reject(refused);
      };
      try {
        assertEquals(await assertRejects(apply), refused);
        assertEquals(epoch.epoch, seen[0] + 1);
        assertEquals(epoch.pending, 0);
        assertEquals(
          (await hj.heads(node.node, 'in', edge)).applied,
          EMPTY_CUT,
        );
        assertEquals(wakes, [[home]]);
      } finally {
        hj.finishTenantStage = finish;
      }
      assert(await apply());
      assertEquals(epoch.epoch, seen[0] + 1);
      assertEquals(wakes, [[home]]);
      await f.reconcile();
      // Authenticated use can create an independent v3 first-use cut.
      assertEquals(
        (await f.call('edge', 'account/whoami', d.token)).status,
        200,
      );
      const accepted = edgeEpoch.epoch;
      f.wakes.length = 0;
      const key = await d.sign({ key: fakePublic() });
      const upload = { one_time_keys: { [algorithm + ':new']: key } };
      assertEquals((await d.upload('edge', upload)).status, 200);
      assertEquals(f.wakes, [{ side: 'edge', streams: [edge] }]);
      assertEquals((await d.upload('edge', upload)).status, 200);
      assertEquals(f.wakes, [{ side: 'edge', streams: [edge] }]);
      assertEquals(edgeEpoch.epoch, accepted);
    },
    true,
    'deferred',
  );
});

Deno.test('roaming retains disconnected facade uploads but never mints duplicate IDs', async () => {
  await withRoamingHttp(
    async (f) => {
      const d = await device(f);
      await f.reconcile();
      await f.disconnect();
      const same = algorithm + ':same', changed = algorithm + ':changed';
      const original = await d.sign({ key: fakePublic() });
      assertEquals(
        (await d.upload('home', {
          one_time_keys: { [same]: original, [changed]: original },
        })).status,
        200,
      );
      const localOnly = algorithm + ':local';
      const pending = await d.upload('edge', {
        one_time_keys: {
          [same]: original,
          [changed]: await d.sign({ key: fakePublic() }),
          [localOnly]: await d.sign({ key: fakePublic() }),
        },
      });
      assertEquals(pending.status, 200, 'facade retains unproven uploads');
      assertEquals(pending.body.one_time_key_counts, { [algorithm]: 0 });
      // Throw away both HTTP-claimed keys as if their responses were lost.
      assertEquals(
        new Set([
          ...(await d.claim('home')).ids,
          ...(await d.claim('home')).ids,
        ]),
        new Set([same, changed]),
      );
      assertEquals((await d.claim('edge')).ids, [d.spare]);
      await f.reconnect();
      await f.reconcile();
      assertEquals((await d.claim('home')).ids, [d.spare]);
      assertEquals((await d.claim('edge')).ids, [localOnly]);
      assertEquals((await d.claim('edge')).ids, [d.spare]);
      assertEquals(
        (await d.upload('home', { one_time_keys: { [same]: original } }))
          .status,
        200,
      );
      assertEquals((await d.claim('home')).ids, [d.spare]);
    },
    true,
    true,
  );
});
