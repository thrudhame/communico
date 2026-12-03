import { assert, assertEquals, assertRejects } from '@std/assert';
import { createHash } from 'node:crypto';
import { canonicalJson } from '#engine/canonical.ts';
import { openStore } from '#engine/store/index.ts';
import { openTenant, tenantSchema } from '#engine/tenant/index.ts';
import { registerUser } from '#engine/tenant/users.ts';
import {
  deleteDevices,
  deviceById,
  getDevice,
  listDevices,
  renameDevice,
  updateDeviceName,
  upsertDevice,
} from '#engine/tenant/devices.ts';
import {
  captureDeviceOperations,
  type DeviceOperation,
} from '#engine/tenant/device-source.ts';
import {
  deviceCreationConflictPredecessors,
  mergeDeviceFacts,
} from '#engine/tenant/device-fact-merge.ts';
import {
  activateTenantAuthority,
  type AuthorityFact,
  captureSessionAuthority,
  deviceRegistryMerge,
  installSessionAuthority,
  registryDevice,
  routingDeviceCreations,
} from '#engine/tenant/session-authority.ts';
import * as operations from '#engine/tenant/device-operations.ts';
import { config } from '#engine/config.ts';
import { validateUpload } from '#engine/tenant/e2ee.ts';
import { deviceIdentity } from '#engine/tenant/txns.ts';
import { whois } from '#engine/tenant/whois.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import type { IngressAuthority } from '#engine/tenant/ingress.ts';
import {
  activateRestoreAuthor,
  RestoreAuthorProof,
} from '#engine/facade/restore-author.ts';
import { fixture as pairedFixture } from './support/facade-device-link-fixture.ts';

const expected = {
  source: 'edge',
  incarnation: 'edge-store',
  localpart: 'alice',
};
async function fixture(node: 'home' | 'edge') {
  const dir = await Deno.makeTempDir({ prefix: 'facade-device-operations-' });
  const store = await openStore({
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  }, { schemas: { tenant: tenantSchema } });
  const tenant = await openTenant(store, 'logical.test', { create: true });
  await registerUser(tenant, {
    localpart: 'alice',
    password: 'pw',
    accessToken: null,
  });
  const db = await store.tenant('logical.test');
  await db.tx((conn) =>
    activateTenantAuthority(conn, {
      node,
      incarnation: node + '-store',
      homeIncarnation: 'home-store',
      edgeNode: 'edge',
      edgeIncarnation: 'edge-store',
    })
  );
  return {
    db,
    tenant,
    withIngress: (ingress: IngressAuthority) =>
      openTenant(store, 'logical.test', { ingress }),
    async close() {
      await store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}
function rehash(op: DeviceOperation): DeviceOperation {
  const { payloadHash: _hash, ...body } = op;
  return {
    ...body,
    payloadHash: createHash('sha256').update(canonicalJson(body)).digest('hex'),
  };
}

Deno.test('restored device registry and wildcard use causal successors, not archived sequence numbers', async () => {
  const f = await fixture('home');
  try {
    await f.db.tx(async (conn) => {
      const device = (node: string, incarnation: string, seq: number) => ({
        id: canonicalJson([node, incarnation, seq]),
        node,
        incarnation,
        seq,
        localpart: 'alice',
        kind: 'device' as const,
        deviceId: 'PHONE',
      });
      const archived = device('edge', 'edge-store', 40);
      const restored = {
        ...device('edge', 'restore-00000000000000000000000000000001', 11),
        predecessors: [archived.id],
      };
      const home = { ...device('home', 'home-store', 1), predecessors: [] };
      const retain = (fact: AuthorityFact) =>
        conn.execute(
          'INSERT INTO authority_facts VALUES(?,?,?,?,?,?,?)',
          [
            fact.id,
            fact.node,
            fact.incarnation,
            fact.seq,
            fact.localpart,
            fact.kind,
            canonicalJson(fact),
          ],
        );
      await retain(restored);
      await retain(archived);
      assertEquals(
        (await registryDevice(conn, 'alice', 'PHONE'))?.id,
        restored.id,
      );
      assertEquals(
        (await routingDeviceCreations(conn, 'alice')).map(({ id }) => id),
        [restored.id],
      );
      await retain(home);
      assertEquals((await registryDevice(conn, 'alice', 'PHONE'))?.id, home.id);
      assertEquals(
        (await routingDeviceCreations(conn, 'alice')).map(({ id }) => id),
        [home.id],
      );
      assertEquals(
        (await deviceRegistryMerge(conn, 'alice', 'PHONE')).conflicts,
        [
          { fact: restored, reason: 'concurrent-home-wins' },
        ],
      );
      assertEquals(
        (await conn.query('SELECT payload FROM authority_facts WHERE id=?', [
          restored.id,
        ]))[0]?.payload,
        canonicalJson(restored),
      );
    });
  } finally {
    await f.close();
  }
});

Deno.test('conflict resolution requires home and complete competing roots without a winner', () => {
  const root = (id: string, seq: number, node = 'edge') => ({
    id,
    seq,
    node,
    incarnation: `${node}-store`,
    predecessors: [] as string[],
  });
  const roots = [root('b', 1), root('a', 2)];
  const unresolved = mergeDeviceFacts(roots);
  assertEquals(deviceCreationConflictPredecessors('home', unresolved), [
    'a',
    'b',
  ]);
  assertEquals(deviceCreationConflictPredecessors('edge', unresolved), null);
  const incomplete = mergeDeviceFacts([
    ...roots,
    { ...root('pending', 3), predecessors: ['b', 'missing'] },
  ]);
  assert(incomplete.pending);
  assertEquals(incomplete.frontier, unresolved.frontier);
  assertEquals(deviceCreationConflictPredecessors('home', incomplete), null);
  assertEquals(
    deviceCreationConflictPredecessors('home', mergeDeviceFacts([])),
    null,
  );
  const assigned = mergeDeviceFacts([...roots, root('c', 1, 'home')]);
  assertEquals(deviceCreationConflictPredecessors('home', assigned), null);
});

Deno.test('only fresh home device creation resolves a complete unresolved frontier', async () => {
  const home = await fixture('home'), edge = await fixture('edge');
  try {
    const facts = [1, 2].map((seq): AuthorityFact => ({
      id: canonicalJson(['edge', 'edge-store', seq]),
      node: 'edge',
      incarnation: 'edge-store',
      seq,
      localpart: 'alice',
      kind: 'device',
      deviceId: 'PHONE',
      predecessors: [],
    }));
    for (const { db } of [home, edge]) {
      await db.tx(async (conn) => {
        await installSessionAuthority(conn, 'alice', { facts, sessions: [] });
        assertEquals(await registryDevice(conn, 'alice', 'PHONE'), null);
        assertEquals(await routingDeviceCreations(conn, 'alice'), []);
        assertEquals(await deviceById(conn, 'PHONE', 'alice'), null);
      });
      const blocked = await assertRejects(
        () => db.tx((conn) => renameDevice(conn, 'PHONE', 'alice', 'rename')),
        MatrixError,
      );
      assertEquals(blocked.status, 503);
    }
    const blocked = await assertRejects(
      () => upsertDevice(edge.tenant, 'alice', 'PHONE', 'facade'),
      MatrixError,
    );
    assertEquals(blocked.status, 503);

    await upsertDevice(home.tenant, 'alice', 'PHONE', 'home resolution');
    const resolution = await home.db.tx(async (conn) => {
      const { winner, pending } = await deviceRegistryMerge(
        conn,
        'alice',
        'PHONE',
      );
      assert(!pending);
      assert(winner);
      assertEquals(winner.node, 'home');
      assertEquals(winner.predecessors, facts.map(({ id }) => id).sort());
      assertEquals(
        (await routingDeviceCreations(conn, 'alice')).map(({ id }) => id),
        [winner.id],
      );
      assertEquals(
        (await deviceById(conn, 'PHONE', 'alice'))?.display_name,
        'home resolution',
      );
      const held = (await captureSessionAuthority(conn, 'alice')).facts;
      for (const fact of facts) {
        assertEquals(held.find(({ id }) => id === fact.id), fact);
      }
      return winner;
    });
    await edge.db.tx(async (conn) => {
      await installSessionAuthority(conn, 'alice', {
        facts: [resolution],
        sessions: [],
      });
      assertEquals(await registryDevice(conn, 'alice', 'PHONE'), resolution);
      assertEquals(await deviceById(conn, 'PHONE', 'alice'), null);
    });
  } finally {
    await home.close();
    await edge.close();
  }
});

async function setup() {
  const home = await fixture('home'), edge = await fixture('edge');
  await upsertDevice(home.tenant, 'alice', 'LAN', 'home device');
  await upsertDevice(edge.tenant, 'alice', 'PHONE', 'outside device');
  await updateDeviceName(edge.tenant, 'alice', 'PHONE', 'new name');
  const device = await deviceIdentity(edge.tenant, 'alice', 'PHONE');
  await edge.tenant.tx((tx) =>
    tx.e2ee.upload(
      device,
      validateUpload(
        {
          device_keys: {
            user_id: '@alice:logical.test',
            device_id: 'PHONE',
            algorithms: [],
            keys: { 'ed25519:PHONE': 'owner-key' },
            signatures: {},
          },
          one_time_keys: { 'curve25519:private': 'never-export-pool' },
        },
        '@alice:logical.test',
        'PHONE',
        config().e2ee,
      ),
    )
  );
  const facts = await edge.db.tx((conn) =>
    captureSessionAuthority(conn, 'alice')
  );
  const captured = await edge.db.tx((conn) =>
    captureDeviceOperations(conn, 'alice')
  );
  return {
    home,
    edge,
    facts,
    captured,
    async close() {
      await home.close();
      await edge.close();
    },
  };
}

Deno.test('restored public device update supersedes its exact archived predecessor', async () => {
  const f = await pairedFixture();
  try {
    const home = await f.home.tenant('logical.test');
    const edge = await f.edge.tenant('logical.test');
    await upsertDevice(f.et, 'alice', 'PHONE', 'original');
    await updateDeviceName(f.et, 'alice', 'PHONE', 'archived name');
    const authority = await edge.tx((conn) =>
      captureSessionAuthority(conn, 'alice')
    );
    await home.tx((conn) => installSessionAuthority(conn, 'alice', authority));
    const archived = await edge.tx(async (conn) =>
      (await captureDeviceOperations(conn, 'alice')).filter((op) =>
        op.deviceId === 'PHONE'
      )
    );
    assertEquals(archived.length, 2);
    const proof = await RestoreAuthorProof.sign(
      await f.fp.active(),
      '1'.repeat(32),
      f.node,
    );
    const incarnation = proof.signed.body.incarnation;
    await edge.tx((conn) => activateRestoreAuthor(conn, proof));
    await updateDeviceName(f.et, 'alice', 'PHONE', 'restored name');
    const restored = await edge.tx(async (conn) => {
      const op = (await captureDeviceOperations(conn, 'alice')).find((op) =>
        op.deviceId === 'PHONE' && op.incarnation === incarnation
      );
      assert(op);
      return op;
    });
    assertEquals(restored.predecessors, [archived[1].operationId]);
    const accept = (op: DeviceOperation) =>
      home.tx((conn) =>
        operations.importDeviceOperation(conn, op, {
          source: f.node.node,
          incarnation: op.incarnation,
          localpart: 'alice',
        })
      );
    const refused = await assertRejects(() => accept(restored), MatrixError);
    assertEquals(refused.status, 409);
    assertEquals(refused.message, 'M_UNKNOWN: device operation collision');
    await home.tx((conn) => activateRestoreAuthor(conn, proof));
    await accept(restored);
    const phone = () =>
      home.tx(async (conn) =>
        (await operations.publicDeviceValues(conn, 'alice')).find((op) =>
          op.deviceId === 'PHONE'
        )
      );
    assertEquals(await phone(), undefined);
    for (const op of [...archived].reverse()) await accept(op);
    assertEquals((await phone())?.operationId, restored.operationId);
    assertEquals((await phone())?.value?.displayName, 'restored name');
  } finally {
    await f.close();
  }
});

Deno.test('restore review: public device reads wait for the missing value predecessor', async () => {
  const f = await setup();
  try {
    const predecessor = f.captured[0], latest = f.captured.at(-1)!;
    const successor = rehash({
      ...latest,
      predecessors: [predecessor.operationId],
    });
    await f.home.db.tx(async (conn) => {
      await installSessionAuthority(conn, 'alice', f.facts);
      await operations.importDeviceOperation(conn, successor, expected);
    });
    await f.home.db.tx(async (conn) => {
      assert(
        !(await operations.publicDeviceValues(conn, 'alice')).some((d) =>
          d.deviceId === 'PHONE'
        ),
      );
      for (
        const read of [
          operations.publicDeviceMetadata,
          operations.publicDeviceKeys,
        ]
      ) {
        const error = await assertRejects(
          () => read(conn, 'alice'),
          MatrixError,
        );
        assertEquals(error.status, 503);
      }
      await operations.importDeviceOperation(conn, predecessor, expected);
      assert(
        (await operations.publicDeviceMetadata(conn, 'alice'))?.some((d) =>
          d.device_id === 'PHONE'
        ),
      );
      assert(
        (await operations.publicDeviceKeys(conn, 'alice'))?.some((d) =>
          d.device_id === 'PHONE'
        ),
      );
    });
  } finally {
    await f.close();
  }
});

Deno.test('restore review: session installation needs the combined device predecessor graph', async () => {
  const f = await setup();
  try {
    const predecessor = f.facts.facts.find(({ kind }) => kind === 'device')!;
    const seq = Math.max(...f.facts.facts.map(({ seq }) => seq)) + 1;
    const successor = {
      ...predecessor,
      id: canonicalJson([predecessor.node, predecessor.incarnation, seq]),
      seq,
      predecessors: [predecessor.id],
    };
    const partial = { facts: [successor], sessions: [] };
    await assertRejects(() =>
      f.home.db.tx((conn) => installSessionAuthority(conn, 'alice', partial))
    );
    await f.home.db.tx(async (conn) => {
      assertEquals(await registryDevice(conn, 'alice', 'PHONE'), null);
      await installSessionAuthority(conn, 'alice', f.facts);
      await installSessionAuthority(conn, 'alice', partial);
      assertEquals(
        (await registryDevice(conn, 'alice', 'PHONE'))?.id,
        successor.id,
      );
    });
  } finally {
    await f.close();
  }
});

Deno.test('F2 public device owner retains immutable operations without importing execution authority', async () => {
  const f = await setup();
  try {
    await f.home.db.tx((conn) =>
      installSessionAuthority(conn, 'alice', f.facts)
    );
    for (const op of [...f.captured].reverse()) {
      await f.home.db.tx((conn) =>
        operations.importDeviceOperation(conn, op, expected)
      );
    }
    for (const op of f.captured) {
      await f.home.db.tx((conn) =>
        operations.importDeviceOperation(conn, op, expected)
      );
    }
    const view = await f.home.db.tx((conn) =>
      operations.publicDeviceValues(conn, 'alice')
    );
    assertEquals(view.map((op) => [op.deviceId, op.value?.displayName]), [[
      'LAN',
      'home device',
    ], ['PHONE', 'new name']]);
    assertEquals(
      view.find((op) => op.deviceId === 'PHONE')?.value?.keys?.keys,
      { 'ed25519:PHONE': 'owner-key' },
    );
    assertEquals(JSON.stringify(view).includes('never-export-pool'), false);
    assertEquals(
      (await f.home.db.query(
        'SELECT device_id FROM devices ORDER BY device_id',
      )).map((row) => row.device_id),
      ['LAN'],
    );
    for (
      const table of [
        'one_time_keys',
        'fallback_keys',
        'access_tokens',
        'refresh_tokens',
      ]
    ) assertEquals(await f.home.db.query('SELECT * FROM ' + table), []);
    assertEquals(
      (await f.home.db.query('SELECT * FROM device_operations')).length,
      f.captured.length,
    );
    const local = await f.home.db.tx((conn) =>
      captureDeviceOperations(conn, 'alice')
    );
    assert(
      local.every((op) => op.source === 'home'),
      'imported intent is never reauthored',
    );
    await assertRejects(
      () =>
        f.home.db.tx((conn) =>
          operations.importDeviceOperation(
            conn,
            rehash({
              ...f.captured[0],
              value: { displayName: 'substituted', keys: null },
            }),
            expected,
          )
        ),
      Error,
      'device operation collision',
    );
  } finally {
    await f.close();
  }
});

Deno.test('F2 device metadata reads include foreign devices without execution authority', async (t) => {
  const f = await setup();
  try {
    await f.home.db.tx((conn) =>
      installSessionAuthority(conn, 'alice', f.facts)
    );
    for (const op of f.captured) {
      await f.home.db.tx((conn) =>
        operations.importDeviceOperation(conn, op, expected)
      );
    }
    await t.step('list uses merged metadata', async () => {
      assertEquals(await listDevices(f.home.tenant, 'alice'), [
        { device_id: 'LAN', display_name: 'home device' },
        { device_id: 'PHONE', display_name: 'new name' },
      ]);
    });
    await t.step('get uses merged metadata', async () => {
      assertEquals(await getDevice(f.home.tenant, 'alice', 'PHONE'), {
        device_id: 'PHONE',
        display_name: 'new name',
      });
      assertEquals(await getDevice(f.home.tenant, 'alice', 'missing'), null);
    });
    await t.step(
      'whois includes foreign metadata without foreign sessions',
      async () => {
        assertEquals(
          await whois(
            f.home.tenant,
            '@alice:logical.test',
            '@alice:logical.test',
          ),
          {
            user_id: '@alice:logical.test',
            devices: { LAN: { sessions: [] }, PHONE: { sessions: [] } },
          },
        );
      },
    );
    await t.step(
      'partial foreign bootstrap is unavailable, not a complete list',
      async () => {
        await assertRejects(
          () => listDevices(f.edge.tenant, 'alice'),
          Error,
          'key bootstrap unavailable',
        );
        await assertRejects(
          () =>
            whois(f.edge.tenant, '@alice:logical.test', '@alice:logical.test'),
          Error,
          'key bootstrap unavailable',
        );
      },
    );
    await t.step('both rename bodies enforce the same owner', async () => {
      for (const name of [undefined, 'foreign rename']) {
        await assertRejects(
          () => updateDeviceName(f.home.tenant, 'alice', 'PHONE', name),
          Error,
          'operation owner unavailable at this ingress',
        );
      }
      assertEquals(await updateDeviceName(f.home.tenant, 'alice', 'LAN'), true);
      assertEquals(await getDevice(f.home.tenant, 'alice', 'LAN'), {
        device_id: 'LAN',
        display_name: 'home device',
      });
    });
    assertEquals(
      (await f.home.db.query('SELECT device_id FROM devices')).map((row) =>
        row.device_id
      ),
      ['LAN'],
    );
    for (
      const table of [
        'one_time_keys',
        'fallback_keys',
        'access_tokens',
        'refresh_tokens',
      ]
    ) {
      assertEquals(await f.home.db.query('SELECT * FROM ' + table), []);
    }
  } finally {
    await f.close();
  }
});

Deno.test('F2 whois authorizes before local target account admission', async () => {
  const f = await fixture('home');
  const admitted: string[] = [];
  try {
    const tenant = await f.withIngress({
      check(_conn, intent) {
        if (intent.kind === 'account') {
          admitted.push(intent.localpart);
          throw new MatrixError(
            503,
            'M_UNAVAILABLE',
            'target account unavailable',
          );
        }
        return Promise.resolve();
      },
    });
    await assertRejects(
      () => whois(tenant, '@alice:logical.test', '@other:elsewhere'),
      MatrixError,
      'not permitted to inspect this user',
    );
    await assertRejects(
      () => whois(tenant, '@remote:elsewhere', '@remote:elsewhere'),
      MatrixError,
      'can only inspect a local user',
    );
    assertEquals(admitted, []);
    await assertRejects(
      () => whois(tenant, '@alice:logical.test', '@alice:logical.test'),
      MatrixError,
      'target account unavailable',
    );
    assertEquals(admitted, ['alice']);
  } finally {
    await f.close();
  }
});

Deno.test('F2 public device owner needs authentic matching incarnation facts before retaining material', async () => {
  const f = await setup();
  try {
    await assertRejects(
      () =>
        f.home.db.tx((conn) =>
          operations.importDeviceOperation(conn, f.captured[0], expected)
        ),
      Error,
      'device operation awaits incarnation',
    );
    assertEquals(await f.home.db.query('SELECT * FROM device_operations'), []);
    await f.home.db.tx((conn) =>
      installSessionAuthority(conn, 'alice', f.facts)
    );
    for (
      const op of [
        rehash({ ...f.captured[0], source: 'home' }),
        rehash({ ...f.captured[0], localpart: 'bob' }),
        rehash({ ...f.captured[0], deviceId: 'ANOTHER' }),
        { ...f.captured[0], payloadHash: '0'.repeat(64) },
        rehash({
          ...f.captured[0],
          value: {
            displayName: null,
            keys: { user_id: '@mallory:logical.test', device_id: 'PHONE' },
          },
        }),
        { ...f.captured[0], pool: { secret: true } },
      ]
    ) {
      await assertRejects(
        () =>
          f.home.db.tx((conn) =>
            operations.importDeviceOperation(conn, op, expected)
          ),
        Error,
      );
    }
    assertEquals(await f.home.db.query('SELECT * FROM device_operations'), []);
    await assertRejects(
      () =>
        f.home.db.tx(async (conn) => {
          await operations.importDeviceOperation(conn, f.captured[0], expected);
          throw new Error('abort');
        }),
      Error,
      'abort',
    );
    assertEquals(await f.home.db.query('SELECT * FROM device_operations'), []);
  } finally {
    await f.close();
  }
});

Deno.test('F2 returned local device history cannot substitute a tombstone under an existing source identity', async () => {
  const f = await setup();
  try {
    const [local] = await f.home.db.tx((conn) =>
      captureDeviceOperations(conn, 'alice')
    );
    await assertRejects(
      () =>
        f.home.db.tx((conn) =>
          operations.importDeviceOperation(
            conn,
            rehash({ ...local, value: null }),
            local,
          )
        ),
      Error,
      'device operation collision',
    );
    assertEquals(
      (await f.home.db.tx((conn) =>
        operations.publicDeviceValues(conn, 'alice')
      )).map((op) => op.deviceId),
      ['LAN'],
    );
    assertEquals(await f.home.db.query('SELECT * FROM device_operations'), []);
  } finally {
    await f.close();
  }
});

Deno.test('F2 public device owner removes stale generations, collision losers and deleted incarnations in every order', async () => {
  const f = await setup();
  try {
    await deleteDevices(f.edge.tenant, 'alice', ['PHONE']);
    await upsertDevice(f.edge.tenant, 'alice', 'PHONE', 'replacement');
    const all = await f.edge.db.tx((conn) =>
      captureDeviceOperations(conn, 'alice')
    );
    const facts = await f.edge.db.tx((conn) =>
      captureSessionAuthority(conn, 'alice')
    );
    await f.home.db.tx((conn) => installSessionAuthority(conn, 'alice', facts));
    for (const op of [...all].reverse()) {
      await f.home.db.tx((conn) =>
        operations.importDeviceOperation(conn, op, expected)
      );
    }
    let view = await f.home.db.tx((conn) =>
      operations.publicDeviceValues(conn, 'alice')
    );
    assertEquals(
      view.find((op) => op.deviceId === 'PHONE')?.value?.displayName,
      'replacement',
    );
    assertEquals(await getDevice(f.home.tenant, 'alice', 'PHONE'), {
      device_id: 'PHONE',
      display_name: 'replacement',
    });
    await upsertDevice(f.home.tenant, 'alice', 'COLLISION', 'home wins');
    await upsertDevice(f.edge.tenant, 'alice', 'COLLISION', 'edge loses');
    const collisionFacts = await f.edge.db.tx((conn) =>
      captureSessionAuthority(conn, 'alice')
    );
    await f.home.db.tx((conn) =>
      installSessionAuthority(conn, 'alice', collisionFacts)
    );
    const collisionOps = await f.edge.db.tx((conn) =>
      captureDeviceOperations(conn, 'alice')
    );
    for (const op of collisionOps) {
      await f.home.db.tx((conn) =>
        operations.importDeviceOperation(conn, op, expected)
      );
    }
    view = await f.home.db.tx((conn) =>
      operations.publicDeviceValues(conn, 'alice')
    );
    assertEquals(
      view.find((op) => op.deviceId === 'COLLISION')?.value?.displayName,
      'home wins',
    );
    assertEquals(await getDevice(f.home.tenant, 'alice', 'COLLISION'), {
      device_id: 'COLLISION',
      display_name: 'home wins',
    });
    await deleteDevices(f.edge.tenant, 'alice', ['PHONE']);
    const deleted = await f.edge.db.tx((conn) =>
      captureDeviceOperations(conn, 'alice')
    );
    for (const op of [...deleted].reverse()) {
      await f.home.db.tx((conn) =>
        operations.importDeviceOperation(conn, op, expected)
      );
    }
    assertEquals(
      (await f.home.db.tx((conn) =>
        operations.publicDeviceValues(conn, 'alice')
      )).some((op) => op.deviceId === 'PHONE'),
      false,
      'public tombstone wins even before the next auth exchange',
    );
    assertEquals(await getDevice(f.home.tenant, 'alice', 'PHONE'), null);
    for (const op of all) {
      await f.home.db.tx((conn) =>
        operations.importDeviceOperation(conn, op, expected)
      );
    }
    assertEquals(
      (await f.home.db.tx((conn) =>
        operations.publicDeviceValues(conn, 'alice')
      )).some((op) => op.deviceId === 'PHONE'),
      false,
    );
  } finally {
    await f.close();
  }
});
