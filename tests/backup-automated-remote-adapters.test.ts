import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from '@std/assert';
import {
  generateWriterKeyPair,
  signCommitRecord,
  signRetentionRecord,
  type WriterKeyPair,
} from '#engine/backup/automated/kit.ts';
import {
  type BackupDestinationAdapter,
  sweepUnreachableObjects,
} from '#engine/backup/automated/repository.ts';
import {
  parseS3ListXml,
  redactSecrets,
  S3BackupAdapter,
  signS3Request,
} from '#engine/backup/automated/s3-adapter.ts';
import {
  parseWebDavPropfindXml,
  WebDavBackupAdapter,
} from '#engine/backup/automated/webdav-adapter.ts';
import { createHash, createHmac } from 'node:crypto';
import { controlledDeadline } from '#tests/support/timers.ts';

const accessKeyId = 'AKIAIOSFODNN7EXAMPLE';
const secretAccessKey = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const sessionToken = 'session-token-with-secret-material';
const region = 'us-east-1';
const webDavPassword = 'webdav-password-secret';
const webDavBearerToken = 'webdav-bearer-secret';

function testBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = (index * 29 + 11) % 256;
  }
  return bytes;
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase(),
  );
}

function canonicalPath(url: URL): string {
  return (url.pathname || '/').split('/').map((segment) =>
    encodeRfc3986(decodeURIComponent(segment))
  ).join('/');
}

function canonicalQuery(url: URL): string {
  return [...url.searchParams.entries()].map(([key, value]) => ({
    key: encodeRfc3986(key),
    value: encodeRfc3986(value),
  })).sort((left, right) => {
    if (left.key !== right.key) return left.key < right.key ? -1 : 1;
    if (left.value === right.value) return 0;
    return left.value < right.value ? -1 : 1;
  }).map(({ key, value }) => key + '=' + value).join('&');
}

function expectedS3Authorization(
  method: string,
  url: URL,
  headers: Headers,
  signedHeaderNames?: string[],
): string {
  const names = signedHeaderNames ?? [...new Set(headers.keys())]
    .filter((name) => name !== 'authorization').sort();
  const canonicalHeaders = names.map((name) =>
    name + ':' + headers.get(name)!.trim().replace(/\s+/g, ' ') + '\n'
  ).join('');
  const payloadSha256 = headers.get('x-amz-content-sha256')!;
  const canonicalRequest = [
    method.toUpperCase(),
    canonicalPath(url),
    canonicalQuery(url),
    canonicalHeaders,
    names.join(';'),
    payloadSha256,
  ].join('\n');
  const timestamp = headers.get('x-amz-date')!;
  const date = timestamp.slice(0, 8);
  const scope = date + '/' + region + '/s3/aws4_request';
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    timestamp,
    scope,
    createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');
  const dateKey = createHmac('sha256', 'AWS4' + secretAccessKey)
    .update(date).digest();
  const regionKey = createHmac('sha256', dateKey).update(region).digest();
  const serviceKey = createHmac('sha256', regionKey).update('s3').digest();
  const signingKey = createHmac('sha256', serviceKey)
    .update('aws4_request').digest();
  const signature = createHmac('sha256', signingKey)
    .update(stringToSign).digest('hex');
  return 'AWS4-HMAC-SHA256 Credential=' + accessKeyId + '/' + scope +
    ', SignedHeaders=' + names.join(';') + ', Signature=' + signature;
}

function xmlEscape(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function secretThrowingFetch(secret: string): typeof fetch {
  return async (input, init) => {
    const url = input instanceof Request
      ? new URL(input.url)
      : new URL(String(input));
    if (url.pathname.endsWith('/objects/failure')) {
      throw new Error('upstream rejected credential ' + secret);
    }
    return await fetch(input, init);
  };
}

type RequestSeen = { method: string; path: string };

type FakeTransport = {
  authErrors: string[];
  requests: RequestSeen[];
  probeCount(): number;
  tamperNextRead(): void;
  writeCount(): number;
};

function startFakeS3() {
  const objects = new Map<string, Uint8Array>();
  const authErrors: string[] = [];
  const requests: RequestSeen[] = [];
  let corruptRead = false;
  const server = Deno.serve({
    hostname: '127.0.0.1',
    port: 0,
    onListen: () => {},
  }, async (request) => {
    const url = new URL(request.url);
    const body = new Uint8Array(await request.arrayBuffer());
    requests.push({ method: request.method, path: url.pathname });
    const authorization = request.headers.get('authorization') ?? '';
    const signedHeaders = /SignedHeaders=([^,]+)/.exec(authorization)?.[1]
      .split(';');
    if (
      request.headers.get('x-amz-security-token') !== sessionToken ||
      request.headers.get('x-amz-content-sha256') !==
        createHash('sha256').update(body).digest('hex') ||
      signedHeaders === undefined ||
      authorization !== expectedS3Authorization(
          request.method,
          url,
          request.headers,
          signedHeaders,
        )
    ) {
      authErrors.push(request.method + ' ' + url.pathname);
      return new Response('bad signature', { status: 403 });
    }
    const bucketPath = '/backup-bucket/';
    if (!url.pathname.startsWith(bucketPath)) {
      return new Response('not found', { status: 404 });
    }
    const key = decodeURIComponent(url.pathname.slice(bucketPath.length));
    if (url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const matching = [...objects.keys()].filter((candidate) =>
        candidate.startsWith(prefix)
      ).sort();
      const token = url.searchParams.get('continuation-token');
      const offset = token === null
        ? 0
        : Number(token.split(':')[1].split(' ')[0]);
      if (!Number.isInteger(offset) || offset < 0) {
        return new Response('bad continuation', { status: 400 });
      }
      const keys = matching.slice(offset, offset + 2);
      const isTruncated = offset + keys.length < matching.length;
      const nextToken = 'offset:' + (offset + keys.length) + ' +/?=';
      const xml = '<?xml version="1.0" encoding="UTF-8"?>' +
        '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
        keys.map((key) =>
          '<Contents><Key>' + xmlEscape(key) + '</Key></Contents>'
        ).join('') +
        '<IsTruncated>' + isTruncated + '</IsTruncated>' +
        (isTruncated
          ? '<NextContinuationToken>' + xmlEscape(nextToken) +
            '</NextContinuationToken>'
          : '') +
        '</ListBucketResult>';
      return new Response(xml, {
        headers: { 'content-type': 'application/xml' },
      });
    }
    if (request.method === 'PUT') {
      if (request.headers.get('if-none-match') !== '*') {
        return new Response('conditional write required', { status: 400 });
      }
      if (objects.has(key)) {
        return new Response('already exists', { status: 412 });
      }
      objects.set(key, body);
      return new Response(null, {
        status: 200,
        headers: { etag: '"untrusted-etag"' },
      });
    }
    if (request.method === 'GET') {
      if (key === 'nested/backups/objects/failure') {
        return new Response('failure ' + secretAccessKey, { status: 500 });
      }
      const stored = objects.get(key);
      if (stored === undefined) {
        return new Response('not found', { status: 404 });
      }
      if (corruptRead) {
        corruptRead = false;
        const corrupted = stored.slice();
        corrupted[corrupted.length - 1] ^= 1;
        return new Response(corrupted as BodyInit);
      }
      return new Response(stored as BodyInit);
    }
    if (request.method === 'HEAD') {
      return new Response(null, { status: objects.has(key) ? 200 : 404 });
    }
    if (request.method === 'DELETE') {
      if (!objects.delete(key)) {
        return new Response('not found', { status: 404 });
      }
      return new Response(null, { status: 204 });
    }
    return new Response('bad method', { status: 405 });
  });
  return {
    server,
    origin: 'http://127.0.0.1:' + server.addr.port,
    authErrors,
    requests,
    probeCount() {
      return [...objects.keys()].filter((key) =>
        key.startsWith('nested/backups/probes/')
      ).length;
    },
    tamperNextRead() {
      corruptRead = true;
    },
    writeCount() {
      return requests.filter((request) =>
        request.method === 'PUT' || request.method === 'DELETE'
      ).length;
    },
  };
}

function startFakeWebDav(basePath = '/dav/backup%20root/') {
  const files = new Map<string, Uint8Array>();
  const authErrors: string[] = [];
  const requests: RequestSeen[] = [];
  const collections = new Set([basePath]);
  let corruptRead = false;
  let origin = '';
  const server = Deno.serve({
    hostname: '127.0.0.1',
    port: 0,
    onListen: () => {},
  }, async (request) => {
    const url = new URL(request.url);
    const path = url.pathname;
    const body = new Uint8Array(await request.arrayBuffer());
    requests.push({ method: request.method, path });
    const authorization = request.headers.get('authorization');
    const basic = 'Basic ' + btoa('webdav-user:' + webDavPassword);
    if (
      authorization !== basic && authorization !==
        'Bearer ' + webDavBearerToken
    ) {
      authErrors.push(request.method + ' ' + path);
      return new Response('unauthorized', { status: 401 });
    }
    if (request.method === 'MKCOL') {
      if (collections.has(path)) {
        return new Response('already a collection', { status: 405 });
      }
      collections.add(path);
      return new Response(null, { status: 201 });
    }
    if (request.method === 'PROPFIND') {
      const depth = request.headers.get('depth');
      if (depth === '0' && path === basePath) {
        return new Response(
          '<D:multistatus xmlns:D="DAV:"><D:response><D:href>' +
            basePath + '</D:href></D:response></D:multistatus>',
          { status: 207 },
        );
      }
      if (depth !== '1' || !collections.has(path)) {
        return new Response('not found', { status: 404 });
      }
      const children = [...files.keys()].filter((candidate) =>
        candidate.startsWith(path) &&
        !candidate.slice(path.length).includes('/')
      ).sort();
      const hrefs = [path, ...children, '/unrelated/ignored.json'];
      const xml = '<D:multistatus xmlns:D="DAV:">' + hrefs.map((href, index) =>
        '<D:response><D:href>' +
        (index > 0 && index <= children.length ? origin + href : href) +
        '</D:href></D:response>'
      ).join('') + '</D:multistatus>';
      return new Response(xml, {
        status: 207,
        headers: { 'content-type': 'application/xml' },
      });
    }
    if (request.method === 'PUT') {
      if (request.headers.get('if-none-match') !== '*') {
        return new Response('conditional write required', { status: 400 });
      }
      const parent = path.slice(0, path.lastIndexOf('/') + 1);
      if (!collections.has(parent)) {
        return new Response('missing collection', { status: 409 });
      }
      if (files.has(path)) {
        return new Response('already exists', { status: 412 });
      }
      files.set(path, body);
      return new Response(null, { status: 201 });
    }
    if (request.method === 'GET') {
      if (path === basePath + 'objects/failure') {
        const secret = authorization === basic
          ? webDavPassword
          : webDavBearerToken;
        return new Response('failure ' + secret, { status: 500 });
      }
      const stored = files.get(path);
      if (stored === undefined) {
        return new Response('not found', { status: 404 });
      }
      if (corruptRead) {
        corruptRead = false;
        const corrupted = stored.slice();
        corrupted[corrupted.length - 1] ^= 1;
        return new Response(corrupted as BodyInit);
      }
      return new Response(stored as BodyInit);
    }
    if (request.method === 'HEAD') {
      return new Response(null, { status: files.has(path) ? 200 : 404 });
    }
    if (request.method === 'DELETE') {
      if (!files.delete(path)) {
        return new Response('not found', { status: 404 });
      }
      return new Response(null, { status: 204 });
    }
    return new Response('bad method', { status: 405 });
  });
  origin = 'http://127.0.0.1:' + server.addr.port;
  return {
    server,
    baseUrl: origin + basePath,
    authErrors,
    requests,
    probeCount() {
      return [...files.keys()].filter((path) =>
        path.startsWith(basePath + 'probes/')
      ).length;
    },
    tamperNextRead() {
      corruptRead = true;
    },
    writeCount() {
      return requests.filter((request) =>
        request.method === 'PUT' || request.method === 'DELETE' ||
        request.method === 'MKCOL'
      ).length;
    },
  };
}

async function makeCommit(writer: WriterKeyPair, pointId: string) {
  return await signCommitRecord({
    format: 1,
    repositoryId: 'repository-remote-test',
    role: 'home',
    writerKeyId: writer.keyId,
    sequence: 1,
    cutAt: '2026-12-28T12:00:00.000Z',
    recipient: 'age1testrecipient',
    manifestObjectId: pointId + '-manifest',
    manifestSha256: 'a'.repeat(64),
    inventoryRootId: pointId + '-inventory',
    inventoryRootSha256: 'b'.repeat(64),
    referencedObjectIds: ['live-chunk'],
  }, writer.privateKeyPkcs8B64);
}

async function exerciseRemoteAdapter(
  adapter: BackupDestinationAdapter,
  fake: FakeTransport,
  secret: string,
) {
  const writer = await generateWriterKeyPair();
  const liveObjectIds = [
    'point-live-manifest',
    'point-live-inventory',
    'live-chunk',
  ];
  const orphanObjectIds = ['orphan-a', 'orphan-b'];
  const objectIds = [...liveObjectIds, ...orphanObjectIds];
  const bytesById = new Map<string, Uint8Array>(
    objectIds.map((id, index): [string, Uint8Array] => [
      id,
      testBytes(96 + index),
    ]),
  );
  const firstId = objectIds[0];
  const receipt = await adapter.putObject(firstId, bytesById.get(firstId)!);
  assertEquals(receipt.id, firstId);
  assertEquals(receipt.size, bytesById.get(firstId)!.length);
  assert(/^[0-9a-f]{64}$/.test(receipt.sha256));
  for (const id of objectIds.slice(1)) {
    await adapter.putObject(id, bytesById.get(id)!);
  }
  assertEquals(await adapter.listObjects(), objectIds.slice().sort());
  assertEquals(await adapter.getObject(firstId), bytesById.get(firstId));
  assert(await adapter.hasObject(firstId));
  assertFalse(await adapter.hasObject('missing'));
  await assertRejects(
    () => adapter.putObject(firstId, testBytes(1)),
    Deno.errors.AlreadyExists,
  );
  assertEquals(await adapter.getObject(firstId), bytesById.get(firstId));
  await assertRejects(
    () => adapter.putObject('../escape', testBytes(1)),
    Error,
    'invalid backup repository identifier',
  );

  const commit = await makeCommit(writer, 'point-live');
  await adapter.publishCommit('point-live', commit);
  assertEquals(await adapter.readCommit('point-live'), commit);
  assertEquals(await adapter.listCommits(), ['point-live']);
  await assertRejects(
    () => adapter.publishCommit('point-live', commit),
    Deno.errors.AlreadyExists,
  );
  const pin = await signRetentionRecord({
    format: 1,
    repositoryId: 'repository-remote-test',
    writerKeyId: writer.keyId,
    action: 'pin',
    pointId: 'point-live',
    issuedAt: '2026-12-28T12:05:00.000Z',
  }, writer.privateKeyPkcs8B64);
  await adapter.publishRetirement('pin-live', pin);
  assertEquals(await adapter.listRetirements(), [
    { id: 'pin-live', record: pin },
  ]);
  const hold = {
    holdId: 'hold-live',
    pointIds: ['point-live'],
    createdAt: '2026-12-28T12:10:00.000Z',
  };
  await adapter.acquireHold(hold);
  assertEquals(await adapter.listHolds(), [hold]);
  await adapter.releaseHold(hold.holdId);
  assertEquals(await adapter.listHolds(), []);

  const writesBeforeReadOnly = fake.writeCount();
  const readOnly = await adapter.testReadOnly();
  assert(readOnly.ok, readOnly.detail);
  assertEquals(readOnly.mode, 'read_only');
  assert(Object.values(readOnly.checks).every(Boolean));
  assertEquals(fake.writeCount(), writesBeforeReadOnly);
  const writerReport = await adapter.testWriter();
  assert(writerReport.ok, writerReport.detail);
  assertEquals(writerReport.mode, 'writer');
  assert(Object.values(writerReport.checks).every(Boolean));
  assertEquals(fake.probeCount(), 0);

  const swept = await sweepUnreachableObjects(adapter, writer.publicKeyB64);
  assertEquals(swept.skippedReason, undefined);
  assertEquals(swept.deletedObjectIds, orphanObjectIds);
  assertEquals(swept.keptObjectIds, liveObjectIds.slice().sort());
  assertEquals(swept.protectedPointIds, ['point-live']);
  for (const id of liveObjectIds) assert(await adapter.hasObject(id));
  for (const id of orphanObjectIds) assertFalse(await adapter.hasObject(id));

  fake.tamperNextRead();
  await assertRejects(
    () => adapter.putObject('tampered', testBytes(64)),
    Error,
    'read-back digest mismatch',
  );
  await adapter.deleteObject('tampered');
  const redacted = await assertRejects(
    () => adapter.getObject('failure'),
    Error,
  );
  assertFalse(redacted.message.includes(secret));
  assertStringIncludes(redacted.message, '[redacted]');
  assertEquals(fake.authErrors, []);
}

Deno.test('S3 request signing uses canonical SigV4 headers and query', async () => {
  const url = new URL(
    'https://examplebucket.s3.amazonaws.com/nested/object%20name' +
      '?z=last&a=space%20value&a=%2A',
  );
  const payloadSha256 = createHash('sha256').update('').digest('hex');
  const signed = await signS3Request({
    method: 'PUT',
    url,
    headers: new Headers({ 'x-test': 'hello   world' }),
    payloadSha256,
    region,
    accessKeyId,
    secretAccessKey,
    sessionToken,
    now: new Date('2013-05-24T00:00:00.000Z'),
  });
  assertEquals(signed.get('host'), 'examplebucket.s3.amazonaws.com');
  assertEquals(signed.get('x-amz-date'), '20130524T000000Z');
  assertEquals(signed.get('x-amz-content-sha256'), payloadSha256);
  assertEquals(signed.get('x-amz-security-token'), sessionToken);
  assertEquals(
    signed.get('authorization'),
    expectedS3Authorization('PUT', url, signed),
  );
});

Deno.test('S3 probe rejects overwrite, conflict and corruption and cleans up only its own object', async () => {
  for (
    const outcome of [
      'collision',
      'overwrite',
      'conflict',
      'corruption',
      'denied',
      'exception',
    ]
  ) {
    const writes: Uint8Array[] = [];
    const deletes: string[] = [];
    const keys: string[] = [];
    const conditions: (string | null)[] = [];
    const adapter = new S3BackupAdapter({
      endpoint: 'https://s3.example.test',
      bucket: 'backup-bucket',
      region,
      accessKeyId,
      secretAccessKey,
      fetch: (input, init) => {
        const key = String(input);
        if (init?.method === 'DELETE') {
          deletes.push(key);
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        if (init?.method === 'GET') {
          if (outcome === 'denied') {
            return Promise.resolve(
              new Response('raw provider response', { status: 403 }),
            );
          }
          return Promise.resolve(new Response(writes[1] as BodyInit));
        }
        keys.push(key);
        conditions.push(new Headers(init?.headers).get('If-None-Match'));
        writes.push(new Uint8Array(init?.body as Uint8Array));
        if (writes.length === 2 && outcome === 'exception') {
          return Promise.reject(
            new Error('raw provider exception ' + secretAccessKey),
          );
        }
        const status = outcome === 'collision'
          ? 412
          : writes.length === 1 || outcome === 'overwrite'
          ? 200
          : outcome === 'conflict'
          ? 409
          : 412;
        return Promise.resolve(
          new Response('raw provider response', { status }),
        );
      },
    });
    const report = await adapter.testWriter();
    assertFalse(report.ok);
    assertFalse(report.detail!.includes('raw provider'));
    assertFalse(report.detail!.includes(secretAccessKey));
    if (outcome === 'collision') {
      assertEquals(writes.length, 1);
      assertEquals(deletes, []);
    } else {
      assertEquals(conditions, ['*', '*']);
      assertEquals(keys[0], keys[1]);
      assert(writes[0].some((byte, i) => byte !== writes[1][i]));
      assertEquals(deletes, [keys[0]]);
      assertEquals(
        report.checks.conditional_write,
        outcome === 'corruption' || outcome === 'denied',
      );
      assertFalse(report.checks.read_back);
      assertStringIncludes(
        report.detail!,
        outcome === 'denied' ? 'read permission' : 'conditional writes',
      );
      assertEquals(
        report.detail!.includes('conditional writes'),
        outcome !== 'denied',
      );
    }
  }
});

Deno.test('S3 probe deadline covers bodies, pagination, cleanup and late HEAD without affecting normal writes', async () => {
  for (const stop of ['read', 'list', 'cleanup', 'head']) {
    const deadline = controlledDeadline(15000);
    const methods: string[] = [];
    const signals: (AbortSignal | null | undefined)[] = [];
    let key = '';
    let stored: BodyInit | null = null;
    const stalledBody = function stalledBody() {
      const stream = new ReadableStream<Uint8Array>({
        pull() {
          deadline.fire();
        },
      }, { highWaterMark: 0 });
      return new Response(stream);
    };
    const adapter = new S3BackupAdapter({
      endpoint: 'https://s3.example.test',
      bucket: 'backup-bucket',
      region,
      accessKeyId,
      secretAccessKey,
      fetch: (input, init) => {
        const url = new URL(String(input));
        methods.push(init!.method!);
        signals.push(init?.signal);
        if (init?.method === 'PUT') {
          if (key === url.pathname) {
            const status = stop === 'cleanup' ? 409 : 412;
            return Promise.resolve(new Response(null, { status }));
          }
          key = url.pathname;
          stored = init.body!;
          return Promise.resolve(new Response(null));
        }
        if (url.searchParams.has('list-type')) {
          const next = url.searchParams.has('continuation-token');
          if (next && stop === 'list') return Promise.resolve(stalledBody());
          const content = next
            ? `<Contents><Key>${key.slice(1)}</Key></Contents>`
            : '<NextContinuationToken>next</NextContinuationToken>';
          return Promise.resolve(
            new Response(
              `<ListBucketResult>${content}<IsTruncated>${!next}</IsTruncated></ListBucketResult>`,
            ),
          );
        }
        if (init?.method === 'GET') {
          return Promise.resolve(
            stop === 'read' && key.startsWith('/probes/')
              ? stalledBody()
              : new Response(stored),
          );
        }
        if (init?.method === 'DELETE') {
          if (stop === 'cleanup') {
            deadline.fire();
            return new Promise<Response>(() => {});
          }
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        deadline.fire();
        return Promise.resolve(new Response(null, { status: 404 }));
      },
    });
    try {
      const report = await adapter.testWriter();
      assertFalse(report.ok);
      assertStringIncludes(report.detail!, 'timed out');
      const sequence = ['PUT', 'PUT', 'GET', 'GET', 'GET', 'DELETE', 'HEAD'];
      const expected = stop === 'cleanup'
        ? ['PUT', 'PUT', 'DELETE']
        : sequence.slice(0, stop === 'read' ? 3 : stop === 'list' ? 5 : 7);
      assertEquals(methods, expected);
      assert(signals[0]?.aborted);
      assert(signals.every((signal) => signal === signals[0]));
      const receipt = await adapter.putObject('normal', testBytes(4));
      assertEquals(receipt.size, 4);
      assertEquals(methods, [...expected, 'PUT', 'GET']);
      assert(signals.slice(-2).every((signal) => !signal?.aborted));
    } finally {
      deadline.restore();
    }
  }
});

Deno.test('S3 conditional writes distinguish conflicts from existing objects', async () => {
  const adapter = new S3BackupAdapter({
    endpoint: 'https://s3.example.test',
    bucket: 'backup-bucket',
    region,
    accessKeyId,
    secretAccessKey,
    pathStyle: true,
    fetch: (input) => {
      const url = input instanceof Request
        ? new URL(input.url)
        : new URL(String(input));
      const status = url.pathname.endsWith('/objects/conflict') ? 409 : 412;
      return Promise.resolve(new Response(null, { status }));
    },
  });
  const conflict = await assertRejects(
    () => adapter.putObject('conflict', testBytes(1)),
    Error,
  );
  assertFalse(conflict instanceof Deno.errors.AlreadyExists);
  assertStringIncludes(
    conflict.message,
    'S3 conditional request conflict (HTTP 409)',
  );
  await assertRejects(
    () => adapter.putObject('existing', testBytes(1)),
    Deno.errors.AlreadyExists,
    'backup object already exists',
  );
});

Deno.test('remote backup XML parsers handle namespaces and escaped content', () => {
  const page = parseS3ListXml(
    '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
      '<Contents><Key>objects/a &amp; b</Key></Contents>' +
      '<IsTruncated>true</IsTruncated>' +
      '<NextContinuationToken>token &amp; <![CDATA[+]]>' +
      '</NextContinuationToken></ListBucketResult>',
  );
  assertEquals(page, {
    keys: ['objects/a & b'],
    isTruncated: true,
    nextContinuationToken: 'token & +',
  });
  assertEquals(
    parseWebDavPropfindXml(
      '<D:multistatus xmlns:D="DAV:" xmlns:d="DAV:">' +
        '<D:response><D:href>/dav/a%20b</D:href></D:response>' +
        '<D:response><d:href>/dav/c%2Bd</d:href></D:response>' +
        '</D:multistatus>',
    ),
    ['/dav/a%20b', '/dav/c%2Bd'],
  );
  assertEquals(
    redactSecrets('first secret second token secret', ['secret', 'token']),
    'first [redacted] second [redacted] [redacted]',
  );
});

Deno.test('WebDAV PROPFIND parser ignores nested lock token and extension hrefs', () => {
  const hrefs = parseWebDavPropfindXml(
    '<D:multistatus xmlns:D="DAV:"><D:response>' +
      '<D:href>/dav/team%231/backup/</D:href>' +
      '<D:propstat><D:prop>' +
      '<D:lockdiscovery><D:activelock>' +
      '<D:locktoken><D:href>urn:uuid:lock-token</D:href></D:locktoken>' +
      '</D:activelock></D:lockdiscovery>' +
      '<X:response xmlns:X="urn:example">' +
      '<X:href>urn:uuid:extension-token</X:href></X:response>' +
      '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>' +
      '<D:propstat><D:prop><D:displayname/></D:prop>' +
      '<D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>' +
      '</D:response></D:multistatus>',
  );
  assertEquals(hrefs, ['/dav/team%231/backup/']);
});

Deno.test('S3 and WebDAV XML parsers fail closed on non-listing roots and error statuses', () => {
  assertThrows(
    () => parseS3ListXml('<error/>'),
    Error,
    'invalid S3 listing root element',
  );
  assertThrows(
    () => parseS3ListXml('<ListBucketResult/>'),
    Error,
    'invalid S3 listing truncation flag',
  );
  assertThrows(
    () => parseWebDavPropfindXml('<error/>'),
    Error,
    'invalid WebDAV multistatus root element',
  );
  assertThrows(
    () => parseWebDavPropfindXml('<X:multistatus xmlns:X="urn:example"/>'),
    Error,
    'invalid WebDAV multistatus root element',
  );
  assertThrows(
    () =>
      parseWebDavPropfindXml(
        '<D:multistatus xmlns:D="DAV:"><D:response>' +
          '<D:href>/dav/backup/commits/</D:href>' +
          '<D:status>HTTP/1.1 403 Forbidden</D:status>' +
          '</D:response></D:multistatus>',
      ),
    Error,
    '403 Forbidden',
  );
  assertThrows(
    () =>
      parseWebDavPropfindXml(
        '<D:multistatus xmlns:D="DAV:"><D:response>' +
          '<D:href>/dav/backup/commits/</D:href>' +
          '<D:propstat><D:status>HTTP/1.1 403 Forbidden</D:status></D:propstat>' +
          '</D:response></D:multistatus>',
      ),
    Error,
    '403 Forbidden',
  );
});

Deno.test('WebDAV listing preserves encoded base path delimiters', async () => {
  const fake = startFakeWebDav('/dav/team%231/backup/');
  try {
    const adapter = new WebDavBackupAdapter({
      baseUrl: fake.baseUrl,
      username: 'webdav-user',
      password: webDavPassword,
    });
    const bytes = testBytes(32);
    await adapter.putObject('encoded-base', bytes);
    assertEquals(await adapter.listObjects(), ['encoded-base']);
    assertEquals(await adapter.getObject('encoded-base'), bytes);
  } finally {
    await fake.server.shutdown();
  }
});

Deno.test('WebDAV missing optional collections list empty without writes', async () => {
  const fake = startFakeWebDav();
  try {
    const adapter = new WebDavBackupAdapter({
      baseUrl: fake.baseUrl,
      username: 'webdav-user',
      password: webDavPassword,
    });
    assertEquals(await adapter.listHolds(), []);
    assertEquals(await adapter.listRetirements(), []);
    assertEquals(fake.writeCount(), 0);
  } finally {
    await fake.server.shutdown();
  }
});

Deno.test('WebDAV writer probe initializes every repository collection', async () => {
  const fake = startFakeWebDav();
  try {
    const adapter = new WebDavBackupAdapter({
      baseUrl: fake.baseUrl,
      username: 'webdav-user',
      password: webDavPassword,
    });
    const report = await adapter.testWriter();
    assert(report.ok, report.detail);
    assertEquals(
      fake.requests.filter((request) => request.method === 'MKCOL')
        .map((request) => request.path).sort(),
      ['commits', 'holds', 'objects', 'probes', 'retirements'].map(
        (directory) => '/dav/backup%20root/' + directory + '/',
      ),
    );
  } finally {
    await fake.server.shutdown();
  }
});

Deno.test('WebDAV writer initialization supports empty retention sweeps', async () => {
  const fake = startFakeWebDav();
  try {
    const adapter = new WebDavBackupAdapter({
      baseUrl: fake.baseUrl,
      username: 'webdav-user',
      password: webDavPassword,
    });
    const writer = await generateWriterKeyPair();
    const objectIds = [
      'point-live-manifest',
      'point-live-inventory',
      'live-chunk',
    ];
    await adapter.putObject(objectIds[0], testBytes(32));
    for (const id of objectIds.slice(1)) {
      await adapter.putObject(id, testBytes(32));
    }
    await adapter.publishCommit(
      'point-live',
      await makeCommit(writer, 'point-live'),
    );

    const writesBeforeSweep = fake.writeCount();
    const swept = await sweepUnreachableObjects(adapter, writer.publicKeyB64);
    assertEquals(swept, {
      keptObjectIds: objectIds.slice().sort(),
      deletedObjectIds: [],
      protectedPointIds: ['point-live'],
    });
    assertEquals(fake.writeCount(), writesBeforeSweep);
    assertEquals(
      fake.requests.filter((request) => request.method === 'MKCOL')
        .map((request) => request.path).sort(),
      ['commits', 'holds', 'objects', 'probes', 'retirements'].map(
        (directory) => '/dav/backup%20root/' + directory + '/',
      ),
    );
  } finally {
    await fake.server.shutdown();
  }
});

Deno.test('S3 adapter: signed immutable I/O, capabilities and reachability sweep', async () => {
  const fake = startFakeS3();
  try {
    const adapter = new S3BackupAdapter({
      endpoint: fake.origin,
      bucket: 'backup-bucket',
      region,
      prefix: '/nested/backups/',
      accessKeyId,
      secretAccessKey,
      sessionToken,
      pathStyle: true,
      fetch: secretThrowingFetch(secretAccessKey),
    });
    await exerciseRemoteAdapter(adapter, fake, secretAccessKey);
  } finally {
    await fake.server.shutdown();
  }
});

Deno.test('WebDAV adapter: immutable I/O, capabilities and reachability sweep', async () => {
  const fake = startFakeWebDav();
  try {
    const adapter = new WebDavBackupAdapter({
      baseUrl: fake.baseUrl,
      username: 'webdav-user',
      password: webDavPassword,
      fetch: secretThrowingFetch(webDavPassword),
    });
    await exerciseRemoteAdapter(adapter, fake, webDavPassword);
    const bearerAdapter = new WebDavBackupAdapter({
      baseUrl: fake.baseUrl,
      bearerToken: webDavBearerToken,
      fetch: secretThrowingFetch(webDavBearerToken),
    });
    const redacted = await assertRejects(
      () => bearerAdapter.getObject('failure'),
      Error,
    );
    assertFalse(redacted.message.includes(webDavBearerToken));
    assertStringIncludes(redacted.message, '[redacted]');
  } finally {
    await fake.server.shutdown();
  }
});
