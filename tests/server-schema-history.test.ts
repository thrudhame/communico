import { assertEquals } from '@std/assert';
import { serverSchema } from '#engine/server/schema.ts';
import { openStore } from '#engine/store/index.ts';
import { historicalServerSchema } from './fixtures/server-schema-history.ts';

Deno.test('room upgrade intent migration crosses v56 to v57 before current-schema equivalence', async () => {
  const root = await Deno.makeTempDir({ prefix: 'upgrade-schema-' });
  const settings = (name: string) => ({
    dir: root + '/' + name,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  });
  let old = await openStore(settings('old'), {
    schemas: { server: historicalServerSchema(56) },
  });
  const fresh = await openStore(settings('fresh'), {
    schemas: { server: serverSchema },
  });
  try {
    assertEquals(
      await (await old.server()).query(
        "SELECT name FROM sqlite_master WHERE name='room_upgrades'",
      ),
      [],
    );
    await old.close();
    // Pin the historical boundary separately: later append-only migrations must
    // not change what the room-upgrade migration installed at v57.
    old = await openStore(settings('old'), {
      schemas: {
        server: {
          ...historicalServerSchema(57),
          migrations: serverSchema.migrations,
        },
      },
    });
    assertEquals(
      await (await old.server()).query(
        "SELECT v FROM meta WHERE k='schema_version'",
      ),
      [{ v: '57' }],
    );
    assertEquals(
      await (await old.server()).query('SELECT * FROM room_upgrades'),
      [],
    );
    await old.close();
    old = await openStore(settings('old'), {
      schemas: { server: serverSchema },
    });
    const sql =
      "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '__turso%' ORDER BY type,name";
    assertEquals(
      await (await old.server()).query(sql),
      await (await fresh.server()).query(sql),
    );
    assertEquals(
      await (await old.server()).query('SELECT * FROM room_upgrades'),
      [],
    );
    assertEquals(
      await (await old.server()).query(
        "SELECT v FROM meta WHERE k='schema_version'",
      ),
      [{ v: String(serverSchema.version) }],
    );
  } finally {
    await old.close();
    await fresh.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('notification room retirement appends to v57 with fresh-schema equivalence', async () => {
  const root = await Deno.makeTempDir({
    prefix: 'notification-retirement-schema-',
  });
  const settings = (name: string) => ({
    dir: root + '/' + name,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  });
  let old = await openStore(settings('old'), {
    schemas: { server: historicalServerSchema(57) },
  });
  const fresh = await openStore(settings('fresh'), {
    schemas: { server: serverSchema },
  });
  try {
    assertEquals(
      await (await old.server()).query(
        "SELECT name FROM sqlite_master WHERE name='notification_retired_rooms'",
      ),
      [],
    );
    await (await old.server()).execute(
      "INSERT INTO room_upgrades VALUES('!old:test','@alice:test','!new:test','{}',0)",
    );
    await old.close();
    old = await openStore(settings('old'), {
      schemas: { server: serverSchema },
    });
    const db = await old.server();
    const sql =
      "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '__turso%' ORDER BY type,name";
    assertEquals(await db.query(sql), await (await fresh.server()).query(sql));
    assertEquals(
      await db.query('SELECT * FROM notification_retired_rooms'),
      [],
    );
    assertEquals((await db.query('SELECT * FROM room_upgrades')).length, 1);
    await db.execute(
      "INSERT INTO notification_retired_rooms VALUES('!removed:test')",
    );
    await old.close();
    old = await openStore(settings('old'), {
      schemas: { server: serverSchema },
    });
    assertEquals(
      await (await old.server()).query(
        'SELECT * FROM notification_retired_rooms',
      ),
      [{ room: '!removed:test' }],
    );
  } finally {
    await old.close();
    await fresh.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('presence migrations append after v58 and retain historical rows without inventing observations', async () => {
  const root = await Deno.makeTempDir({ prefix: 'presence-schema-' });
  const settings = (name: string) => ({
    dir: root + '/' + name,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  });
  const openOld = (version: number) =>
    openStore(settings('old'), {
      schemas: {
        server: {
          ...historicalServerSchema(version),
          migrations: serverSchema.migrations,
        },
      },
    });
  let old = await openOld(58);
  const fresh = await openStore(settings('fresh'), {
    schemas: { server: serverSchema },
  });
  const observations =
    "SELECT name FROM sqlite_master WHERE name='presence_observations'";
  const presence = {
    user_id: '@old:test',
    presence: 'online',
    status_msg: 'retained',
    last_active_ms: 123,
    seq: 5,
    remote_received_ms: 0,
  };
  try {
    const at58 = await old.server();
    assertEquals(
      (await at58.query('PRAGMA table_info(presence)')).map((row) => row.name),
      ['user_id', 'presence', 'status_msg', 'last_active_ms', 'seq'],
    );
    assertEquals(await at58.query(observations), []);
    await at58.execute(
      "INSERT INTO presence VALUES('@old:test','online','retained',123,5)",
    );
    await at58.execute(
      "INSERT INTO notification_retired_rooms VALUES('!retired:test')",
    );
    await old.close();
    old = await openOld(59);
    const at59 = await old.server();
    assertEquals(await at59.query('SELECT * FROM presence'), [presence]);
    assertEquals(await at59.query(observations), []);
    await old.close();
    old = await openOld(60);
    const at60 = await old.server();
    assertEquals(await at60.query('SELECT * FROM presence'), [presence]);
    assertEquals(await at60.query('SELECT * FROM presence_observations'), []);
    assertEquals(await at60.query('SELECT * FROM notification_retired_rooms'), [
      { room: '!retired:test' },
    ]);
    assertEquals(
      await at60.query("SELECT v FROM meta WHERE k='schema_version'"),
      [{ v: '60' }],
    );
    await old.close();
    old = await openStore(settings('old'), {
      schemas: { server: serverSchema },
    });
    const current = await old.server();
    assertEquals(await current.query('SELECT * FROM presence'), [presence]);
    assertEquals(
      await current.query('SELECT * FROM presence_observations'),
      [],
    );
    assertEquals(
      await current.query("SELECT v FROM meta WHERE k='schema_version'"),
      [{ v: String(serverSchema.version) }],
    );
    const schema =
      "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '__turso%' ORDER BY type,name";
    assertEquals(
      await current.query(schema),
      await (await fresh.server()).query(schema),
    );
  } finally {
    await old.close();
    await fresh.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('historical server fixture seeds fixed v35 without borrowing later schema objects', async () => {
  const root = await Deno.makeTempDir({ prefix: 'server-schema-history-' });
  const settings = (name: string) => ({
    dir: root + '/' + name,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  });
  const old = await openStore(settings('historical'), {
    schemas: { server: historicalServerSchema(35) },
  });
  const current = await openStore(settings('current'), {
    schemas: { server: serverSchema },
  });
  try {
    const database = await old.server();
    assertEquals(
      await database.query("SELECT v FROM meta WHERE k='schema_version'"),
      [{ v: '35' }],
    );
    assertEquals(
      await database.query(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='feed_event'",
      ),
      [],
    );
    // Reconstructing the full chain must agree with the independent current
    // apply owner, rather than accidentally omitting a base-table change.
    await old.close();
    const upgraded = await openStore(settings('historical'), {
      schemas: { server: serverSchema },
    });
    try {
      const sql =
        "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '__turso%' ORDER BY type,name";
      assertEquals(
        await (await upgraded.server()).query(sql),
        await (await current.server()).query(sql),
      );
    } finally {
      await upgraded.close();
    }
  } finally {
    await old.close();
    await current.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('outbound invite attempt migration appends to v48 with fresh-schema equivalence', async () => {
  const root = await Deno.makeTempDir();
  const settings = (name: string) => ({
    dir: root + '/' + name,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  });
  let old = await openStore(settings('old'), {
    schemas: { server: historicalServerSchema(48) },
  });
  const fresh = await openStore(settings('fresh'), {
    schemas: { server: serverSchema },
  });
  try {
    assertEquals(
      await (await old.server()).query(
        "SELECT name FROM sqlite_master WHERE name='federation_invite_attempts'",
      ),
      [],
    );
    await old.close();
    old = await openStore(settings('old'), {
      schemas: { server: serverSchema },
    });
    const sql =
      "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '__turso%' ORDER BY type,name";
    assertEquals(
      await (await old.server()).query(sql),
      await (await fresh.server()).query(sql),
    );
    assertEquals(
      await (await old.server()).query(
        'SELECT * FROM federation_invite_attempts',
      ),
      [],
    );
  } finally {
    await old.close();
    await fresh.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('inbound membership receipt migration appends to v49 without invented receipts', async () => {
  const root = await Deno.makeTempDir();
  const settings = (name: string) => ({
    dir: root + '/' + name,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  });
  let old = await openStore(settings('old'), {
    schemas: { server: historicalServerSchema(49) },
  });
  const fresh = await openStore(settings('fresh'), {
    schemas: { server: serverSchema },
  });
  try {
    assertEquals(
      await (await old.server()).query(
        "SELECT name FROM sqlite_master WHERE name='membership_operations'",
      ),
      [],
    );
    await old.close();
    old = await openStore(settings('old'), {
      schemas: { server: serverSchema },
    });
    const sql =
      "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '__turso%' ORDER BY type,name";
    assertEquals(
      await (await old.server()).query(sql),
      await (await fresh.server()).query(sql),
    );
    assertEquals(
      await (await old.server()).query('SELECT * FROM membership_operations'),
      [],
    );
  } finally {
    await old.close();
    await fresh.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('managed TLS thumbprint is absent at v88 and additive at v89', async () => {
  const root = await Deno.makeTempDir({ prefix: 'managed-tls-schema-' });
  const settings = {
    dir: root,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  };
  let old = await openStore(settings, {
    schemas: { server: historicalServerSchema(88) },
  });
  try {
    assertEquals(
      (await (await old.server()).query('PRAGMA table_info(facade_tls_state)'))
        .some((row) => row.name === 'acme_thumbprint'),
      false,
    );
    await old.close();
    old = await openStore(settings, { schemas: { server: serverSchema } });
    assertEquals(
      (await (await old.server()).query('PRAGMA table_info(facade_tls_state)'))
        .some((row) => row.name === 'acme_thumbprint'),
      true,
    );
    assertEquals(
      await (await old.server()).query(
        "SELECT v FROM meta WHERE k='schema_version'",
      ),
      [{ v: String(serverSchema.version) }],
    );
  } finally {
    await old.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('peer roster, ingress observations, managed TLS, authority generation and peer operations append at v88-v91 with fresh-schema equivalence', async () => {
  const root = await Deno.makeTempDir({ prefix: 'multi-facade-schema-' });
  const settings = (name: string) => ({
    dir: root + '/' + name,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  });
  let old = await openStore(settings('old'), {
    schemas: { server: historicalServerSchema(87) },
  });
  const fresh = await openStore(settings('fresh'), {
    schemas: { server: serverSchema },
  });
  try {
    const added = [
      'facade_peer_roster',
      'facade_ingress_peers',
      'facade_peer_generations',
      'facade_peer_operations',
    ];
    for (const table of [...added, 'facade_authority_generation']) {
      assertEquals(
        await (await old.server()).query(
          "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
          [table],
        ),
        [],
      );
    }
    await old.close();
    old = await openStore(settings('old'), {
      schemas: { server: serverSchema },
    });
    const sql =
      "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '__turso%' ORDER BY type,name";
    assertEquals(
      await (await old.server()).query(sql),
      await (await fresh.server()).query(sql),
    );
    assertEquals(
      await (await old.server()).query(
        "SELECT v FROM meta WHERE k='schema_version'",
      ),
      [{ v: String(serverSchema.version) }],
    );
    assertEquals(
      (await (await old.server()).query('PRAGMA table_info(facade_tls_state)'))
        .some((row) => row.name === 'acme_thumbprint'),
      true,
    );
    for (const table of added) {
      assertEquals(
        await (await old.server()).query(`SELECT * FROM ${table}`),
        [],
      );
    }
    assertEquals(
      await (await old.server()).query(
        'SELECT * FROM facade_authority_generation',
      ),
      [{ singleton: 1, generation: 0, reconcile_pending: 0 }],
    );
  } finally {
    await old.close();
    await fresh.close();
    await Deno.remove(root, { recursive: true });
  }
});
