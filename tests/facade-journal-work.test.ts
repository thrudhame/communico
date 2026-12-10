import { assert, assertEquals } from '@std/assert';
import { DirectoryReplicas } from '#engine/facade/directory.ts';
import { initializeNode } from '#engine/facade/identity.ts';
import { Journal } from '#engine/facade/journal.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import type { LinkRecord } from '#engine/facade/protocol.ts';
import { exportPeerPolicy } from '#engine/federation/policy-replica.ts';
import { presenceStatusReady } from '#engine/server/presence-operations.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { Turso } from '#engine/store/ffi.ts';
import { openStore } from '#engine/store/index.ts';
import { DiagnosticCommand } from '#tests/helpers/child-diagnostics.ts';

Deno.test('journal native work: exact reads ignore retained large payloads', async function journalLookupWork() {
  const dir = await Deno.makeTempDir({ prefix: 'journal-work-' });
  const store = await openStore({
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  }, { schemas: { server: serverSchema } });
  try {
    const db = await store.server();
    const incarnation = 'era';
    const user = '@alice:logical.test';
    const stream = 'domain:' + user;
    const peer = 'edge';
    const manifest = {
      server: 'logical.test',
      rooms: [],
      users: [],
      cuts: {},
      directory: { aliases: [], publication: [], forgotten: [] },
      policy: await db.tx(exportPeerPolicy, { readOnly: true }),
      publicRooms: true,
    };
    const node = await initializeNode(db, manifest.server, 'edge_a');
    await db.execute(
      "INSERT INTO runtime_identity VALUES(1,'facade','logical.test','edge_a',1)",
    );
    await db.execute("INSERT INTO facade_owner_activation VALUES(?,1,'hash')", [
      incarnation,
    ]);
    const pairings = new Pairings(
      db,
      node.signer(),
      node.publicKey,
      '1'.repeat(64),
    );
    const directory = new DirectoryReplicas(db, pairings, manifest.server);
    const journal = new Journal(db, [{ type: 'control', version: 1 }]);
    const base = { source: 'home', incarnation, type: 'control', version: 1 };
    const records: LinkRecord[] = [];
    const padding = 'x'.repeat(16_384);
    for (let i = 0; i < 256; i++) {
      records.push(
        await journal.append(peer, {
          ...base,
          stream,
          operationId: `domain-${i}`,
          payload: {
            body: { kind: i === 0 ? 'domain-bootstrap' : 'other' },
            padding,
          },
        }),
      );
    }
    await journal.receive('home', records);
    await journal.complete('home', { ...base, stream }, records[0], true);
    const dirRecord = await journal.append(peer, {
      ...base,
      stream: 'directory',
      operationId: 'directory-1',
      payload: { view: manifest },
    });
    await journal.receive('home', [dirRecord]);
    await journal.complete('home', dirRecord, dirRecord, null);
    for (const scope of ['directory', 'presence-status:' + user]) {
      await db.execute(
        'INSERT INTO facade_scopes(incarnation,scope,source_cut,ready,pending_hash) VALUES(?,?,1,1,NULL)',
        [incarnation, scope],
      );
    }

    const queries: {
      name: string;
      sql: string;
      values: unknown;
      returned: number;
    }[] = [];
    let name = '';
    const query = Turso.prototype.query;
    Turso.prototype.query = async function (...args) {
      const rows = await query.apply(this, args);
      if (
        args[1].includes('FROM facade_records') ||
        args[1].includes('JOIN facade_records')
      ) {
        queries.push({
          name,
          sql: args[1],
          values: args[2],
          returned: rows.length,
        });
      }
      return rows;
    };
    try {
      name = 'record';
      assertEquals(await journal.result('home', 'in', records[0], records[0]), {
        result: true,
      });
      name = 'next';
      assertEquals(await journal.next('home', { ...base, stream }), records[1]);
      name = 'operation';
      assertEquals(await journal.append(peer, records[255]), records[255]);
      name = 'directory';
      assertEquals(await directory.pairedSnapshot(incarnation), manifest);
      name = 'presence';
      assertEquals(await presenceStatusReady(db, user), true);
    } finally {
      Turso.prototype.query = query;
    }
    assertEquals(queries.map((probe) => [probe.name, probe.returned]), [
      ['record', 1],
      ['next', 1],
      ['operation', 1],
      ['directory', 1],
      ['presence', 1],
    ]);

    // This companion uses the pinned Turso core's native counter without
    // adding a metrics ABI or instrumenting the production library.
    const native = Deno.env.get('FACADE_JOURNAL_WORK_NATIVE');
    if (native) {
      const archive = dir + '/archive';
      const snapshot = await store.snapshot(archive);
      const file = snapshot.files.find((file) => file.kind === 'server');
      assert(file);
      const input = dir + '/queries.json';
      await Deno.writeTextFile(input, JSON.stringify(queries));
      const result = await new DiagnosticCommand(native, {
        args: [archive + '/' + file.path, input],
        stdout: 'inherit',
        stderr: 'inherit',
      }).output();
      assertEquals(result.code, 0, 'native journal work');
    }
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
