// tests/room-schema.test.ts - the provider's tables land on
// create, the recorded version opens and mismatches refuse.
import { assertEquals, assertRejects } from '@std/assert';
import { roomSchema } from '#engine/room/schema.ts';
import { openStore } from '#engine/store/index.ts';
import { historicalRoomSchema } from '#tests/fixtures/room-schema-history.ts';

const config = (dir: string) => ({
  dir,
  library: './.native/libturso_ffi.so',
  checkpointlogbytes: 65536,
  maxopenfiles: 8,
  idleseconds: 300,
});

const TABLES = [
  'events',
  'event_signatures',
  'event_status',
  'event_topology',
  'prev_edges',
  'auth_edges',
  'state_groups',
  'state_entries',
  'event_state',
  'publications',
  'publication_keys',
  'segments',
  'positions',
  'extremities',
  'waits',
  'changes',
  'remote_batches',
  'completion_state',
  'completion_receipts',
  'membership_receipts',
  'local_join_observations',
  'membership_receipt_wires',
  'sticky_events',
  'sticky_cursor',
];

const INDEXES = [
  'events_type',
  'events_sender',
  'events_depth',
  'events_origin_ts',
  'events_annotation_target',
  'prev_edges_reverse',
  'auth_edges_reverse',
  'positions_event',
  'waits_waiting',
  'waits_expires',
  'waits_ready',
  'changes_event',
  'changes_redaction_target',
  'publications_change',
  'segments_opener',
  'completion_receipts_through',
  'sticky_events_expires',
];

Deno.test('room schema: v11 membership receipt upgrade preserves events and matches fresh creation', async () => {
  const dir = await Deno.makeTempDir();
  let store = await openStore(config(dir), {
    schemas: { room: historicalRoomSchema(11) },
  });
  try {
    const old = await store.room('!membership-upgrade:test', { create: true });
    assertEquals(
      await old.query(
        "SELECT name FROM sqlite_master WHERE name='membership_receipts'",
      ),
      [],
    );
    await old.execute(
      "INSERT INTO events(id,pdu,type,sender,depth,origin_ts) VALUES('$old','{}','test','@a:test',1,1)",
    );
    await store.close();
    store = await openStore(config(dir), { schemas: { room: roomSchema } });
    const upgraded = await store.room('!membership-upgrade:test');
    const fresh = await store.room('!membership-fresh:test', { create: true });
    const schema =
      "SELECT name,sql FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE '__turso%' ORDER BY name";
    assertEquals(await upgraded.query(schema), await fresh.query(schema));
    assertEquals(await upgraded.query('SELECT id,pdu FROM events'), [{
      id: '$old',
      pdu: '{}',
    }]);
    assertEquals(await upgraded.query('SELECT * FROM membership_receipts'), []);
    assertEquals(await upgraded.query('SELECT v FROM meta'), [{
      v: String(roomSchema.version),
    }]);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('room schema: v8 signature overlay upgrade preserves base events and matches fresh creation', async () => {
  const dir = await Deno.makeTempDir();
  let store = await openStore(config(dir), {
    schemas: {
      room: historicalRoomSchema(8),
    },
  });
  try {
    const old = await store.room('!old:test', { create: true });
    await old.execute(
      "INSERT INTO events(id,pdu,type,sender,depth,origin_ts) VALUES('$old','{}','test','@a:test',1,1)",
    );
    await old.execute(
      "INSERT INTO completion_receipts VALUES('$old',0,'accepted')",
    );
    const completion = await old.query('SELECT * FROM completion_state');
    await store.close();
    store = await openStore(config(dir), { schemas: { room: roomSchema } });
    const upgraded = await store.room('!old:test');
    const fresh = await store.room('!fresh:test', { create: true });
    const schema =
      "SELECT name,sql FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE '__turso%' ORDER BY name";
    assertEquals(await upgraded.query(schema), await fresh.query(schema));
    assertEquals(await upgraded.query('SELECT id,pdu FROM events'), [{
      id: '$old',
      pdu: '{}',
    }]);
    assertEquals(await upgraded.query('SELECT * FROM event_signatures'), []);
    assertEquals(await upgraded.query('SELECT hash_redacted FROM events'), [{
      hash_redacted: 0,
    }]);
    assertEquals(
      await upgraded.query('SELECT * FROM completion_state'),
      completion,
    );
    assertEquals(await upgraded.query('SELECT * FROM completion_receipts'), [{
      event: '$old',
      through: 0,
      basis: 'accepted',
    }]);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('room schema: v9 receipt provenance upgrade preserves immutable events and signature overlays', async () => {
  const dir = await Deno.makeTempDir();
  let store = await openStore(config(dir), {
    schemas: {
      room: historicalRoomSchema(9),
    },
  });
  try {
    const old = await store.room('!receipt:test', { create: true });
    await old.execute(
      "INSERT INTO events(id,pdu,type,sender,depth,origin_ts) VALUES('$old','{}','test','@a:test',1,1)",
    );
    await old.execute("INSERT INTO event_signatures VALUES('$old','{}')");
    await store.close();
    store = await openStore(config(dir), { schemas: { room: roomSchema } });
    const upgraded = await store.room('!receipt:test');
    assertEquals(
      await upgraded.query('SELECT id,pdu,hash_redacted FROM events'),
      [{ id: '$old', pdu: '{}', hash_redacted: 0 }],
    );
    assertEquals(await upgraded.query('SELECT * FROM event_signatures'), [{
      event: '$old',
      signatures: '{}',
      home_pdu: null,
    }]);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('room schema: v10 upgrade retains base bytes and internal evidence without inventing a home copy', async () => {
  const dir = await Deno.makeTempDir();
  let store = await openStore(config(dir), {
    schemas: {
      room: historicalRoomSchema(10),
    },
  });
  try {
    const old = await store.room('!wire:test', { create: true });
    await old.execute(
      "INSERT INTO events(id,pdu,type,sender,depth,origin_ts) VALUES('$old','{}','test','@a:test',1,1)",
    );
    await old.execute("INSERT INTO event_signatures VALUES('$old','{}')");
    await store.close();
    store = await openStore(config(dir), { schemas: { room: roomSchema } });
    const upgraded = await store.room('!wire:test');
    assertEquals(await upgraded.query('SELECT id,pdu FROM events'), [{
      id: '$old',
      pdu: '{}',
    }]);
    assertEquals(await upgraded.query('SELECT * FROM event_signatures'), [{
      event: '$old',
      signatures: '{}',
      home_pdu: null,
    }]);
    const fresh = await store.room('!fresh-wire:test', { create: true });
    const schema =
      "SELECT name,sql FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE '__turso%' ORDER BY name";
    assertEquals(await upgraded.query(schema), await fresh.query(schema));
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('room schema: v17 sticky event upgrade preserves events and matches fresh creation', async () => {
  const dir = await Deno.makeTempDir();
  let store = await openStore(config(dir), {
    schemas: { room: historicalRoomSchema(17) },
  });
  try {
    const old = await store.room('!sticky-upgrade:test', { create: true });
    assertEquals(
      await old.query(
        "SELECT name FROM sqlite_master WHERE name='sticky_events'",
      ),
      [],
    );
    await old.execute(
      "INSERT INTO events(id,pdu,type,sender,depth,origin_ts) VALUES('$old','{}','test','@a:test',1,1)",
    );
    await store.close();
    store = await openStore(config(dir), { schemas: { room: roomSchema } });
    const upgraded = await store.room('!sticky-upgrade:test');
    const fresh = await store.room('!sticky-fresh:test', { create: true });
    const schema =
      "SELECT name,sql FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE '__turso%' ORDER BY name";
    assertEquals(await upgraded.query(schema), await fresh.query(schema));
    assertEquals(await upgraded.query('SELECT id,pdu FROM events'), [{
      id: '$old',
      pdu: '{}',
    }]);
    assertEquals(await upgraded.query('SELECT * FROM sticky_events'), []);
    assertEquals(await upgraded.query('SELECT v FROM meta'), [{
      v: String(roomSchema.version),
    }]);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('room schema: tables and indexes land on create, version recorded', async () => {
  const dir = await Deno.makeTempDir();
  try {
    const store = await openStore(config(dir), {
      schemas: { room: roomSchema },
    });
    const room = await store.room('!r:test', { create: true });
    const tables = await room.query(
      `SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`,
    );
    const names = tables.map((row) => row.name);
    for (const name of [...TABLES, 'id', 'meta']) {
      assertEquals(names.includes(name), true, `missing table ${name}`);
    }
    const indexes = await room.query(
      `SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name`,
    );
    for (const name of INDEXES) {
      assertEquals(
        indexes.some((row) => row.name === name),
        true,
        `missing index ${name}`,
      );
    }
    assertEquals(await room.query('SELECT v FROM meta'), [{
      v: String(roomSchema.version),
    }]);
    await store.close();
    const again = await openStore(config(dir), {
      schemas: { room: roomSchema },
    });
    await again.room('!r:test');
    await again.close();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('room schema: the empty provider refuses a room file and vice versa', async () => {
  const dir = await Deno.makeTempDir();
  try {
    const store = await openStore(config(dir), {
      schemas: { room: roomSchema },
    });
    await store.room('!r:test', { create: true });
    await store.close();
    const plain = await openStore(config(dir));
    await assertRejects(
      () => plain.room('!r:test'),
      Error,
      'schema version mismatch',
    );
    await plain.close();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('room schema: v3 upgrade preserves old data and starts the future publication-key journal', async () => {
  const dir = await Deno.makeTempDir();
  let store = await openStore(config(dir), {
    schemas: {
      room: historicalRoomSchema(3),
    },
  });
  try {
    const room = await store.room('!upgrade:test', { create: true });
    await room.execute(
      "INSERT INTO events(id,pdu,type,sender,depth,origin_ts) VALUES('$old','{}','test','@a:test',1,1)",
    );
    await store.close();
    store = await openStore(config(dir), { schemas: { room: roomSchema } });
    const upgraded = await store.room('!upgrade:test');
    assertEquals(await upgraded.query('SELECT id FROM events'), [{
      id: '$old',
    }]);
    assertEquals(await upgraded.query('SELECT * FROM publication_keys'), []);
    assertEquals(await upgraded.query('SELECT v FROM meta'), [{
      v: String(roomSchema.version),
    }]);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('room schema: v4 annotation index upgrade preserves events and uses target/key lookup', async () => {
  const dir = await Deno.makeTempDir();
  let store = await openStore(config(dir), {
    schemas: {
      room: historicalRoomSchema(4),
    },
  });
  const pdu = JSON.stringify({
    content: {
      'm.relates_to': {
        event_id: '$target',
        rel_type: 'm.annotation',
        key: 'yes',
      },
    },
  });
  try {
    const room = await store.room('!annotation-upgrade:test', { create: true });
    await room.execute(
      "INSERT INTO events(id,pdu,type,sender,depth,origin_ts) VALUES('$reaction',?,'m.reaction','@a:test',1,1)",
      [pdu],
    );
    await store.close();
    store = await openStore(config(dir), { schemas: { room: roomSchema } });
    const upgraded = await store.room('!annotation-upgrade:test');
    assertEquals(await upgraded.query('SELECT id,pdu FROM events'), [{
      id: '$reaction',
      pdu,
    }]);
    const plan = await upgraded.query(
      `EXPLAIN QUERY PLAN SELECT id FROM events
      WHERE sender=? AND type=? AND json_extract(pdu, '$.content."m.relates_to".event_id')=?
      AND json_extract(pdu, '$.content."m.relates_to".rel_type')='m.annotation'
      AND json_extract(pdu, '$.content."m.relates_to".key')=?`,
      ['@a:test', 'm.reaction', '$target', 'yes'],
    );
    assertEquals(
      plan.some((row) =>
        String(row.detail).includes('events_annotation_target')
      ),
      true,
      JSON.stringify(plan),
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('room schema: v5 adds durable remote batch receipts without changing events', async () => {
  const dir = await Deno.makeTempDir();
  let store = await openStore(config(dir), {
    schemas: {
      room: historicalRoomSchema(5),
    },
  });
  try {
    const room = await store.room('!receipt-upgrade:test', { create: true });
    await room.execute(
      "INSERT INTO events(id,pdu,type,sender,depth,origin_ts) VALUES('$old','{}','test','@a:test',1,1)",
    );
    await store.close();
    store = await openStore(config(dir), { schemas: { room: roomSchema } });
    const upgraded = await store.room('!receipt-upgrade:test');
    assertEquals(await upgraded.query('SELECT id FROM events'), [{
      id: '$old',
    }]);
    assertEquals(await upgraded.query('SELECT * FROM remote_batches'), []);
    assertEquals(await upgraded.query('SELECT v FROM meta'), [{
      v: String(roomSchema.version),
    }]);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('room schema: v6 admits eligible retained dependencies into the indexed retry queue', async () => {
  const dir = await Deno.makeTempDir();
  let store = await openStore(config(dir), {
    schemas: {
      room: historicalRoomSchema(6),
    },
  });
  try {
    const room = await store.room('!wait-upgrade:test', { create: true });
    await room.tx(async (conn) => {
      for (const id of ['$grounded', '$pending']) {
        await conn.execute(
          "INSERT INTO events(id,pdu,type,sender,depth,origin_ts) VALUES(?,'{}','test','@a:test',1,1)",
          [id],
        );
        await conn.execute(
          "INSERT INTO event_status VALUES(?,'accepted',?,NULL,1)",
          [id, id === '$grounded' ? 'grounded' : 'pending'],
        );
      }
      for (
        const [missing, waiting, kind] of [
          ['$grounded', '$child', 'prev'],
          ['$pending', '$held', 'prev'],
          ['$pending', '$redaction', 'redaction'],
          ['$absent', '$unrelated', 'prev'],
        ]
      ) {
        await conn.execute("INSERT INTO waits VALUES(?,?,?,1,NULL,'pending')", [
          missing,
          waiting,
          kind,
        ]);
      }
    });
    await store.close();
    store = await openStore(config(dir), { schemas: { room: roomSchema } });
    const upgraded = await store.room('!wait-upgrade:test');
    assertEquals(
      await upgraded.query(
        "SELECT waiting FROM waits WHERE state='ready' ORDER BY waiting",
      ),
      [{ waiting: '$child' }, { waiting: '$redaction' }],
    );
    const plan = await upgraded.query(
      "EXPLAIN QUERY PLAN SELECT * FROM waits WHERE state='ready' ORDER BY since,waiting,missing,kind",
    );
    assertEquals(
      plan.some((row) => String(row.detail).includes('waits_ready')),
      true,
      JSON.stringify(plan),
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
