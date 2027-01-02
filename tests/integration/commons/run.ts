import { assert, assertEquals, assertRejects } from '@std/assert';
import { createServer, request as httpsRequest } from 'node:https';
import type { TLSSocket } from 'node:tls';
import { Buffer } from 'node:buffer';
import { X509Certificate } from 'node:crypto';
import * as esbuild from 'esbuild';
import { buildCommons } from '#root/commons/build.ts';
import { PRIVATE_PREFIX, requestTarget } from '#root/commons/protocol.ts';
import { signFederationRequest } from '#engine/federation/request-signature.ts';
import {
  createSignedJob,
  sha256,
  type SignedJob,
  signedJobDigest,
} from '#engine/commons/job.ts';
import { signJson } from '#engine/signing-primitives.js';
import {
  COMMONS_ROOM,
  commonsDocument,
  commonsSigner,
} from '#tests/fixtures/commons.ts';
import {
  makeRemoteServer,
  remoteEvent,
  wireOf,
} from '#tests/fixtures/remote.ts';
import { facadeTls } from '#tests/support/facade-tls.ts';
import { startTimedProcess } from '#tests/integration/commons/process.ts';
import { runRefusalRecovery } from '#tests/integration/commons/refusal.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => resolve = r);
  return { promise, resolve };
}
async function until<T>(
  description: string,
  read: () => Promise<T>,
  accepts: (value: T) => boolean,
  signal?: AbortSignal,
): Promise<T> {
  const deadline = Date.now() + 75_000;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const value = await read();
      if (accepts(value)) return value;
    } catch {
      // Readiness/recovery waits are bounded, never speed assertions.
    }
    if (Date.now() >= deadline) throw new Error('waiting for ' + description);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
export function freePort(): number {
  const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const port = listener.addr.port;
  listener.close();
  return port;
}
export async function startCell(root: string, port: number, run: number) {
  const child = startTimedProcess('celld', [
    'dev',
    root,
    '--no-watch',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
  ], `${root}/process-${run}`);
  const startup = new AbortController();
  child.status.then((status) =>
    startup.abort(new Error('celld exited: ' + status.code))
  );
  try {
    await until('celld ready', () =>
      fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(1000),
      }), (response) => {
      response.body?.cancel();
      return response.status === 404;
    }, startup.signal);
  } catch (error) {
    await child.stop();
    throw error;
  }
  return { stop: child.stop, pid: child.pid, root };
}
type Tls = Awaited<ReturnType<typeof facadeTls>>;
type Identity = Tls['home'];
export function certificateFingerprint(cert: string): string {
  return new X509Certificate(cert).fingerprint256.replaceAll(':', '')
    .toLowerCase();
}
export async function privateProxy(
  tls: Tls,
  cellPort: number,
  hop: string,
) {
  const server = createServer({
    cert: tls.facade.cert,
    key: tls.facade.key,
    ca: tls.home.ca,
    requestCert: true,
    rejectUnauthorized: true,
  }, async function proxyHome(req, res) {
    try {
      const socket = req.socket as TLSSocket;
      const pin = socket.getPeerCertificate().fingerprint256?.replaceAll(
        ':',
        '',
      ).toLowerCase();
      if (!socket.authorized || pin !== certificateFingerprint(tls.home.cert)) {
        res.writeHead(403).end();
        return;
      }
      if (
        !req.url?.startsWith(PRIVATE_PREFIX) ||
        (req.method !== 'POST' &&
          !(req.method === 'GET' && req.url === PRIVATE_PREFIX + 'status'))
      ) {
        res.writeHead(404).end();
        return;
      }
      const parts: Uint8Array[] = [];
      let bytes = 0;
      for await (const part of req) {
        const chunk = Buffer.from(part);
        bytes += chunk.length;
        if (bytes > 8 * 1024 * 1024) {
          res.writeHead(413).end();
          return;
        }
        parts.push(chunk);
      }
      const result = await fetch(`http://127.0.0.1:${cellPort}${req.url}`, {
        method: req.method,
        headers: {
          'x-lab-hop': hop,
          'content-type': 'application/json',
          'x-commons-generation': String(
            req.headers['x-commons-generation'] ?? '',
          ),
        },
        body: req.method === 'GET' ? undefined : Buffer.concat(parts),
        signal: AbortSignal.timeout(10_000),
      });
      res.writeHead(result.status, { 'content-type': 'application/json' });
      res.end(Buffer.from(await result.arrayBuffer()));
    } catch {
      res.writeHead(503).end();
    }
  });
  server.requestTimeout = 15_000;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      }),
  };
}
export function homeRequest(
  port: number,
  identity: Identity | null,
  ca: string[],
  operation: string,
  fields: Record<string, unknown> = {},
  method: 'POST' | 'GET' = 'POST',
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({
      hostname: '127.0.0.1',
      port,
      path: PRIVATE_PREFIX + operation,
      method,
      ca,
      cert: identity?.cert,
      key: identity?.key,
      agent: false,
      headers: {
        'content-type': 'application/json',
        'x-commons-generation': String(fields.generation ?? 'lab-pair-1'),
      },
    }, (response) => {
      const parts: Uint8Array[] = [];
      let size = 0;
      response.on('data', (chunk: Uint8Array) => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) {
          req.destroy(new Error('private response too large'));
        } else parts.push(chunk);
      });
      response.on('end', () => {
        try {
          const raw = Buffer.concat(parts).toString();
          resolve({
            status: response.statusCode!,
            body: raw ? JSON.parse(raw) : {},
          });
        } catch (error) {
          reject(error);
        }
      });
      response.on('error', reject);
    });
    req.setTimeout(
      15_000,
      () => req.destroy(new Error('Home request timeout')),
    );
    req.on('error', reject);
    req.end(
      method === 'GET'
        ? undefined
        : JSON.stringify({ generation: 'lab-pair-1', ...fields }),
    );
  });
}
function identityOf(job: SignedJob) {
  return { destination: job.destination, txnId: job.txnId };
}

export async function runLab() {
  const scratch = Deno.env.get('TMPDIR');
  if (!scratch || scratch === '/tmp' || scratch.startsWith('/tmp/')) {
    throw new Error('disk-backed TMPDIR required');
  }
  const root = await Deno.makeTempDir({ dir: scratch, prefix: 'commons-lab-' });
  const tls = [await facadeTls(), await facadeTls()];
  const pairings = ['lab-pair-a', 'lab-pair-b'];
  const delegatedHosts = new Map(
    ['a.test', 'b.test', 'c.test'].map((server) => [
      server,
      'delegate-' + crypto.randomUUID() + '.lab.test',
    ]),
  );
  assert(
    certificateFingerprint(tls[0].home.cert) !==
      certificateFingerprint(tls[1].home.cert),
  );
  const aPort = freePort(), bPort = freePort();
  const hops = [
    crypto.randomUUID() + crypto.randomUUID(),
    crypto.randomUUID() + crypto.randomUUID(),
  ];
  const firstCommitted = deferred<void>();
  const releaseLostAnswer = deferred<void>();
  const requests: { destination: string; txn: string; exact: string }[] = [];
  let open = false;
  let firstVerdict: unknown;
  let refuseOperator = true;
  const transport = Deno.serve({
    hostname: '127.0.0.1',
    port: 0,
    onListen() {},
  }, async function interpose(request) {
    const destination = request.headers.get('x-lab-destination')!;
    assertEquals(
      request.headers.get('x-lab-approved-host'),
      delegatedHosts.get(destination),
    );
    const uri = requestTarget(request.url);
    const body = await request.text();
    const authorization = request.headers.get('authorization')!;
    const txn = decodeURIComponent(
      new URL(request.url).pathname.split('/').at(-1)!,
    );
    requests.push({
      destination,
      txn,
      exact: await sha256(
        JSON.stringify({ method: request.method, uri, body, authorization }),
      ),
    });
    if (txn === 'operator-refusal' && refuseOperator) {
      return new Response('refused'.repeat(11000), { status: 403 });
    }
    if (destination === 'c.test') return Response.json({ pdus: {} });
    if (destination !== 'b.test') return new Response(null, { status: 403 });
    if (firstVerdict !== undefined && !open) {
      return new Response(null, { status: 503 });
    }
    const result = await fetch(`http://127.0.0.1:${bPort}${uri}`, {
      method: 'PUT',
      headers: { authorization, 'content-type': 'application/json' },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    const bytes = await result.text();
    if (firstVerdict === undefined && txn === 'one' && result.status === 200) {
      firstVerdict = JSON.parse(bytes);
      firstCommitted.resolve();
      // Keep the committed 200 away from A until its process is gone.
      await releaseLostAnswer.promise;
      return new Response(null, { status: 503 });
    }
    return new Response(bytes, { status: result.status });
  });
  const cells: Awaited<ReturnType<typeof startCell>>[] = [];
  const proxies: Awaited<ReturnType<typeof privateProxy>>[] = [];
  try {
    await buildCommons();
    await buildCommons(
      'tests/integration/commons/lab.ts',
      'dist/commons-lab/worker.js',
    );
    esbuild.stop();
    const now = Date.now();
    const a = await makeRemoteServer('a.test');
    const b = await makeRemoteServer('b.test');
    const snapshot = async function snapshot(remote: typeof a) {
      const doc = await commonsDocument(remote);
      doc.valid_until_ts = now + 86400_000;
      await signJson(doc, remote.name, remote.keyId, remote.kp.privateKey);
      return {
        server: remote.name,
        doc,
        fetched: now,
        until: doc.valid_until_ts,
      };
    };
    const [aKeys, bKeys] = await Promise.all([snapshot(a), snapshot(b)]);
    const pdu = await remoteEvent(COMMONS_ROOM, a, '11', {
      type: 'm.room.encrypted',
      sender: '@alice:a.test',
      origin_server_ts: now,
      content: {
        algorithm: 'm.megolm.v1.aes-sha2',
        ciphertext: 'commons-lab-opaque',
      },
      prev_events: ['$parent'],
      auth_events: ['$create', '$member'],
    });
    const signer = commonsSigner(a);
    const make = async function make(
      destination: string,
      txnId: string,
      withEvent = false,
    ) {
      const job = await createSignedJob(signer, {
        destination,
        txnId,
        body: JSON.stringify({
          origin: 'a.test',
          origin_server_ts: now,
          pdus: withEvent ? [wireOf(pdu)] : [],
          edus: withEvent
            ? [{
              edu_type: 'm.direct_to_device',
              content: {
                sender: '@alice:a.test',
                message_id: 'lab-olm-1',
                type: 'm.room.encrypted',
                messages: {},
              },
            }]
            : [],
        }),
      });
      return { job, digest: await signedJobDigest(job) };
    };
    const jobs = [
      await make('b.test', 'one', true),
      await make('b.test', 'two'),
      await make('c.test', 'independent'),
    ];
    const roots = [root + '/a', root + '/b'];
    const configs: Record<string, unknown>[] = [];
    for (const [index, server] of ['a.test', 'b.test'].entries()) {
      await Deno.mkdir(roots[index]);
      await Deno.copyFile(
        'dist/commons-lab/worker.js',
        roots[index] + '/worker.js',
      );
      const config = {
        name: 'commons-' + index,
        main: 'worker.js',
        no_bundle: true,
        compatibility_date: '2026-11-14',
        durable_objects: {
          bindings: [{ name: 'COMMONS', class_name: 'LabCommonsObject' }],
        },
        migrations: [{ tag: 'v1', new_sqlite_classes: ['LabCommonsObject'] }],
        vars: {
          SERVER: server,
          FEDERATION_HOST: delegatedHosts.get(server)!,
          PRIVATE_HOST: 'link.' + server,
          HOME_PIN: certificateFingerprint(tls[index].home.cert),
          GENERATION: pairings[index],
          MAX_TRANSACTION_BYTES: '1048576',
          MAX_PRIVATE_BYTES: '8388608',
          MAX_OBLIGATION_BYTES: '6291456',
          MAX_RESPONSE_BYTES: '65536',
          MAX_STORED_BYTES: '67108864',
          LAB_HOP: hops[index],
          LAB_TRANSPORT: 'http://127.0.0.1:' + transport.addr.port,
        },
      };
      configs.push(config);
      await Deno.writeTextFile(
        roots[index] + '/wrangler.json',
        JSON.stringify(config),
      );
      cells.push(await startCell(roots[index], index === 0 ? aPort : bPort, 1));
      proxies.push(
        await privateProxy(
          tls[index],
          index === 0 ? aPort : bPort,
          hops[index],
        ),
      );
    }
    const home = (
      index: number,
      op: string,
      fields: Record<string, unknown> = {},
    ) =>
      homeRequest(
        proxies[index].port,
        tls[index].home,
        tls[index].home.ca,
        op,
        {
          generation: pairings[index],
          ...fields,
        },
      );
    const ok = async function ok(
      index: number,
      op: string,
      fields: Record<string, unknown> = {},
    ) {
      const result = await home(index, op, fields);
      assertEquals(result.status, 200, op + ': ' + JSON.stringify(result.body));
      return result.body;
    };
    const scope = {
      roomId: COMMONS_ROOM,
      roomVersion: '11',
      allowedOrigins: ['a.test'],
      revision: 1,
      from: now,
      until: now + 86400_000,
    };
    await ok(0, 'publish', {
      publication: {
        revision: 1,
        home: aKeys,
        peers: [bKeys],
        rooms: [],
        routes: ['b.test', 'c.test'].map((server) => ({
          server,
          host: delegatedHosts.get(server)!,
        })),
      },
    });
    await ok(1, 'publish', {
      publication: {
        revision: 1,
        home: bKeys,
        peers: [aKeys],
        rooms: [scope],
        routes: [{ server: 'a.test', host: delegatedHosts.get('a.test')! }],
      },
    });
    const servedKey = await fetch(
      `http://127.0.0.1:${bPort}/_matrix/key/v2/server`,
      {
        signal: AbortSignal.timeout(10_000),
      },
    );
    assertEquals(servedKey.status, 200);
    assertEquals(await servedKey.json(), bKeys.doc);
    const getStatus = await homeRequest(
      proxies[0].port,
      tls[0].home,
      tls[0].home.ca,
      'status',
      { generation: pairings[0] },
      'GET',
    );
    assertEquals(getStatus.status, 200);
    assertEquals(getStatus.body.budgets, {
      transaction: 1048576,
      private: 8388608,
      obligation: 6291456,
      response: 65536,
      stored: 67108864,
    });
    assertEquals(
      (getStatus.body.publication as { revision: number }).revision,
      1,
    );
    // Actual production browser ESM, not just the TypeScript router.
    const production = await import(
      new URL('../../../dist/commons/worker.js', import.meta.url).href
    );
    const productionEnv = { ...(configs[0].vars as object) };
    const prodDiscovery = await production.default.fetch(
      new Request('https://a.test/.well-known/matrix/server'),
      productionEnv,
    );
    assertEquals(await prodDiscovery.json(), {
      'm.server': delegatedHosts.get('a.test') + ':443',
    });
    const prodSpoof = await production.default.fetch(
      new Request('https://link.a.test' + PRIVATE_PREFIX + 'status', {
        method: 'POST',
        body: '{}',
        headers: { 'x-lab-hop': hops[0] },
      }),
      productionEnv,
    );
    assertEquals(prodSpoof.status, 403);
    for (const index of [0, 1]) {
      const fields = { generation: pairings[index] };
      await assertRejects(() =>
        homeRequest(
          proxies[index].port,
          null,
          tls[index].home.ca,
          'status',
          fields,
        )
      );
      assertEquals(
        (await homeRequest(
          proxies[index].port,
          tls[index].wrong,
          tls[index].home.ca,
          'status',
          fields,
        )).status,
        403,
      );
      // Trust the target server's CA, but present the other enrolled Home's
      // otherwise valid credential. Neither household accepts the other.
      await assertRejects(() =>
        homeRequest(
          proxies[index].port,
          tls[1 - index].home,
          tls[index].home.ca,
          'status',
          fields,
        )
      );
      assertEquals(
        (await home(index, 'status', {
          generation: pairings[1 - index],
        })).status,
        400,
      );
    }
    assertEquals(
      (await home(0, 'status', { generation: 'old-pair' })).status,
      400,
    );
    const publicSpoof = await fetch(
      `http://127.0.0.1:${aPort}${PRIVATE_PREFIX}status`,
      {
        method: 'POST',
        body: '{}',
        headers: {
          host: 'link.a.test',
          'x-lab-hop': 'guessed',
          'x-commons-operation': 'status',
        },
      },
    );
    assertEquals(publicSpoof.status, 403);
    await publicSpoof.body?.cancel();
    const tampered = {
      ...jobs[0].job,
      body: jobs[0].job.body.replace(
        'commons-lab-opaque',
        'changed-without-signing',
      ),
    };
    assertEquals(
      (await home(0, 'submit', {
        job: tampered,
        digest: await signedJobDigest(tampered),
      })).status,
      401,
    );
    assertEquals(
      (await home(0, 'submit', {
        ...jobs[0],
        digest: 'wrong',
      })).status,
      400,
    );
    const receipt = await ok(0, 'submit', jobs[0]);
    assertEquals(receipt.kind, 'commons-handoff');
    await Promise.race([
      firstCommitted.promise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('no first admission')), 20_000)
      ),
    ]);
    await ok(0, 'submit', jobs[1]);
    await ok(0, 'submit', jobs[2]);
    // Existing custody must not depend on today's active Home signing key.
    const rolledKeys = await snapshot(await makeRemoteServer('a.test'));
    await ok(0, 'publish', {
      publication: {
        revision: 2,
        home: rolledKeys,
        peers: [bKeys],
        rooms: [],
        routes: ['b.test', 'c.test'].map((server) => ({
          server,
          host: delegatedHosts.get(server)!,
        })),
      },
    });
    assertEquals((await ok(0, 'submit', jobs[0])).kind, 'commons-handoff');
    await until(
      'independent destination answer',
      () =>
        ok(0, 'result', { ...identityOf(jobs[2].job), digest: jobs[2].digest }),
      (value) => value.state === 'answered',
    );
    const before = await ok(0, 'status');
    assertEquals(requests.filter((r) => r.txn === 'two'), []);
    const firstPage = await ok(1, 'pull');
    const items = firstPage.items as {
      position: number;
      obligation: Record<string, unknown>;
    }[];
    assertEquals(items.length, 1);
    assertEquals(items[0].obligation.verifiedEventIds, [pdu.event_id]);
    assertEquals((items[0].obligation.edus as unknown[]).length, 1);
    assertEquals(firstVerdict, { pdus: { [pdu.event_id!]: {} } });
    await cells[0].stop();
    await cells[1].stop();
    releaseLostAnswer.resolve();
    cells[0] = await startCell(roots[0], aPort, 2);
    cells[1] = await startCell(roots[1], bPort, 2);
    assertEquals(
      await ok(1, 'pull'),
      firstPage,
      'cold restart retains one exact obligation',
    );
    open = true;
    for (const job of jobs.slice(0, 2)) {
      const answer = await until(
        'recovered Matrix result ' + job.job.txnId,
        () => ok(0, 'result', { ...identityOf(job.job), digest: job.digest }),
        (value) => value.state === 'answered',
      );
      if (job.job.txnId === 'one') {
        assertEquals(answer.result, { status: 200, body: firstVerdict });
      }
    }
    const oneRequests = requests.filter((r) => r.txn === 'one');
    assert(oneRequests.length >= 2);
    assertEquals(new Set(oneRequests.map((r) => r.exact)).size, 1);
    assert(
      requests.findIndex((r) => r.txn === 'two') >
        requests.findLastIndex((r) => r.txn === 'one'),
    );
    assertEquals(
      (await home(1, 'ack', { through: 2 })).status,
      400,
      'cannot ACK unissued concurrent second arrival',
    );
    await ok(1, 'ack', { through: 1 });
    const secondPage = await ok(1, 'pull');
    assertEquals((secondPage.items as { position: number }[])[0].position, 2);
    assertEquals(
      (secondPage.items as { obligation: { identity: { txnId: string } } }[])[0]
        .obligation.identity.txnId,
      'two',
    );
    const direct = async function direct(job: SignedJob) {
      return await fetch(`http://127.0.0.1:${bPort}${job.uri}`, {
        method: 'PUT',
        headers: { authorization: job.authorization },
        body: job.body,
        signal: AbortSignal.timeout(10_000),
      });
    };
    const replay = await direct(jobs[0].job);
    assertEquals(replay.status, 200);
    assertEquals(await replay.json(), firstVerdict);
    const concurrent = await make('b.test', 'concurrent');
    const arrival = await direct(concurrent.job);
    assertEquals(arrival.status, 200);
    await arrival.body?.cancel();
    await ok(1, 'ack', { through: 2 });
    const thirdPage = await ok(1, 'pull');
    assertEquals((thirdPage.items as { position: number }[])[0].position, 3);
    assertEquals(
      (thirdPage.items as { obligation: { identity: { txnId: string } } }[])[0]
        .obligation.identity.txnId,
      'concurrent',
    );
    await ok(1, 'ack', { through: 3 });
    assertEquals((await ok(1, 'pull')).items, []);
    for (const job of jobs) {
      await ok(0, 'settle', { ...identityOf(job.job), digest: job.digest });
    }
    await ok(0, 'settle', {
      ...identityOf(jobs[0].job),
      digest: jobs[0].digest,
    });
    await ok(0, 'submit', jobs[0]);
    const idle = await ok(0, 'status');
    assertEquals(idle.alarm, null);
    assertEquals(idle.heads, []);
    assertEquals((await ok(1, 'status')).alarm, null);
    // Real runtime storage failure: lower only the lab deployment's budget,
    // retain its root, prove a 503 creates no obligation or stream gap.
    await cells[1].stop();
    const bVars = configs[1].vars as Record<string, string>;
    bVars.MAX_STORED_BYTES = '1024';
    await Deno.writeTextFile(
      roots[1] + '/wrangler.json',
      JSON.stringify(configs[1]),
    );
    cells[1] = await startCell(roots[1], bPort, 3);
    const failed = await make('b.test', 'storage-failure');
    const refused = await direct(failed.job);
    assertEquals(refused.status, 503);
    await refused.body?.cancel();
    assertEquals((await ok(1, 'status')).received, 3);
    assertEquals((await ok(1, 'pull')).items, []);
    await cells[1].stop();
    bVars.MAX_STORED_BYTES = '67108864';
    await Deno.writeTextFile(
      roots[1] + '/wrangler.json',
      JSON.stringify(configs[1]),
    );
    cells[1] = await startCell(roots[1], bPort, 4);
    const repaired = await direct(failed.job);
    assertEquals(repaired.status, 200);
    await repaired.body?.cancel();
    const recoveredPage = await ok(1, 'pull');
    assertEquals(
      (recoveredPage.items as { position: number }[])[0].position,
      4,
    );
    await ok(1, 'ack', { through: 4 });
    const bareJob = await make('b.test', 'bare-query');
    const bareUri = bareJob.job.uri + '?';
    const authorization = await signFederationRequest(signer, {
      method: 'PUT',
      uri: bareUri,
      destination: 'b.test',
      body: new TextEncoder().encode(bareJob.job.body),
    });
    const bare = await fetch(`http://127.0.0.1:${bPort}${bareUri}`, {
      method: 'PUT',
      headers: { authorization },
      body: bareJob.job.body,
      signal: AbortSignal.timeout(10_000),
    });
    assertEquals(bare.status, 200);
    await bare.body?.cancel();
    const barePage = await ok(1, 'pull');
    const bareItem = (barePage.items as {
      position: number;
      obligation: { evidence: { request: { uri: string } } };
    }[])[0];
    assertEquals(bareItem.obligation.evidence.request.uri, bareUri);
    await ok(1, 'ack', { through: bareItem.position });
    await ok(0, 'publish', {
      publication: {
        revision: 3,
        home: aKeys,
        peers: [bKeys],
        rooms: [],
        routes: ['b.test', 'c.test'].map((server) => ({
          server,
          host: delegatedHosts.get(server)!,
        })),
      },
    });
    const following = await make('b.test', 'refusal-following');
    const refusalRecovery = await runRefusalRecovery({
      root,
      signer,
      binding: {
        home: 'a.test',
        origin: `https://127.0.0.1:${proxies[0].port}`,
        generation: pairings[0],
        certificate: certificateFingerprint(tls[0].home.cert),
      },
      operations: async (op, fields, signal) => {
        signal.throwIfAborted();
        return await ok(0, op, fields);
      },
      async restartWorker(bytes) {
        await cells[0].stop();
        (configs[0].vars as Record<string, string>).MAX_TRANSACTION_BYTES =
          String(bytes);
        await Deno.writeTextFile(
          roots[0] + '/wrangler.json',
          JSON.stringify(configs[0]),
        );
        cells[0] = await startCell(roots[0], aPort, bytes === 1024 ? 3 : 4);
      },
      allowDelivery() {
        refuseOperator = false;
      },
      requests: () => requests,
      following,
    });
    for (const txnId of ['operator-refusal', 'refusal-following']) {
      const page = await until(
        'refusal obligation ' + txnId,
        () => ok(1, 'pull'),
        (page) => (page.items as unknown[]).length > 0,
      );
      const [item] = page.items as {
        position: number;
        obligation: { identity: { txnId: string } };
      }[];
      assertEquals(item.obligation.identity.txnId, txnId);
      await ok(1, 'ack', { through: item.position });
    }
    const nextAnswer = await until(
      'following refusal result',
      () =>
        ok(0, 'result', {
          ...identityOf(following.job),
          digest: following.digest,
        }),
      (value) => value.state === 'answered',
    );
    assertEquals(nextAnswer.result, { status: 200, body: { pdus: {} } });
    await ok(0, 'settle', {
      ...identityOf(following.job),
      digest: following.digest,
    });
    const proof = {
      runtime: 'celld 0.6.3',
      refusalRecovery,
      roots,
      eventId: pdu.event_id,
      twoColdRestarts: true,
      frozenRequestHash: oneRequests[0].exact,
      frozenAttempts: oneRequests.length,
      remoteVerdict: firstVerdict,
      stagedEventAndDeviceObligations: 1,
      independentAnsweredBeforeRestart: true,
      nextIdWaited: true,
      ackRacePreservedConcurrentArrival: true,
      replayAfterAck: true,
      storageFailureNoSuccessOrGap: true,
      badCertificatesPairingAndPublicIsolationRejected: true,
      productionBrowserBundleLoadedAndSpoofRejected: true,
      outgoingSignatureVerifiedAndExactJobSurvivesHomeRollover: true,
      statusBudgetsPublicationAndBareQueryVerified: true,
      distinctHouseholdEnrollment: tls.map((identity, index) => ({
        server: index === 0 ? 'a.test' : 'b.test',
        fingerprint: certificateFingerprint(identity.home.cert),
        pairing: pairings[index],
      })),
      crossHouseholdCredentialsAndPairingsRejected: true,
      approvedTargetHostsChecked: true,
      approvedTargetHosts: Object.fromEntries(delegatedHosts),
      secondAndConcurrentTransactions: ['two', 'concurrent'],
      idleAlarm: idle.alarm,
      beforeRestart: before,
      afterRecovery: idle,
    };
    const evidence = Deno.env.get('COMMONS_EVIDENCE') ?? root;
    await Deno.mkdir(evidence, { recursive: true });
    await Deno.writeTextFile(
      evidence + '/lab-proof.json',
      JSON.stringify(proof, null, 2) + '\n',
    );
    console.log(
      'PASS: two independent celld stores; Home/operator refused-attempt recovery; lost release below budget; exact retry; following ID; real verdict; ACK races; storage failure; mTLS/isolation; idle alarm null',
    );
    console.log('proof: ' + evidence + '/lab-proof.json');
  } finally {
    releaseLostAnswer.resolve();
    for (const cell of cells) await cell.stop();
    for (const proxy of proxies) await proxy.close();
    await transport.shutdown();
    esbuild.stop();
    for (const identity of tls) await identity.close();
    console.log('lab scratch/logs retained: ' + root);
  }
}
if (import.meta.main) await runLab();
