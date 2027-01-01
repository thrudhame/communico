import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
} from '@std/assert';
import {
  generateWriterKeyPair,
  signCommitRecord,
  signRetentionRecord,
  type WriterKeyPair,
} from '#engine/backup/automated/kit.ts';
import { S3BackupAdapter } from '#engine/backup/automated/s3-adapter.ts';
import { b2Endpoint, b2Keys } from '#tests/b2-fixtures.ts';
import { controlledDeadline } from '#tests/support/timers.ts';

const config = {
  endpoint: b2Endpoint,
  region: 'us-west-001',
  bucket: 'home-backups',
  prefix: 'home & family/',
  pathStyle: true,
  accessKeyId: b2Keys.applicationKeyId,
  secretAccessKey: b2Keys.applicationKey,
};
const original = new Uint8Array([1, 2, 3]);
const different = new Uint8Array([4, 5, 6]);
const versionHeader = 'x-amz-version-id';

type Version = { id: string; bytes: Uint8Array | null };

function xmlKey(key: string) {
  return `<Key>${key.replaceAll('&', '&amp;')}</Key>`;
}

function page(entries: string, truncated = false) {
  const xmlns = 'http://s3.amazonaws.com/doc/2006-03-01/';
  return `<ListVersionsResult xmlns="${xmlns}">` +
    `<IsTruncated>${truncated}</IsTruncated>${entries}</ListVersionsResult>`;
}

// A PUT always creates a version; a plain DELETE hides all older versions.
// Keep the request history independent of responses injected by fault tests.
class VersionedBucket {
  readonly files = new Map<string, Version[]>();
  readonly puts: string[] = [];
  readonly deletes: (string | null)[] = [];
  readonly reads: (string | null)[] = [];
  readonly lists: string[] = [];
  private sequence = 0;

  add(key: string, bytes: Uint8Array | null) {
    const id = `v+/${++this.sequence}=`;
    const previous = this.files.get(key) ?? [];
    this.files.set(key, [{ id, bytes }, ...previous]);
    return id;
  }

  private list(query: URLSearchParams) {
    const prefix = query.get('prefix')!;
    const keys = [...this.files.keys()].filter((key) => key.startsWith(prefix))
      .sort();
    if (query.has('versions')) {
      this.lists.push(prefix);
      assertEquals(query.get('max-keys'), '2');
      const entries = keys.flatMap((key) =>
        this.files.get(key)!.map(({ id, bytes }, index) => {
          const tag = bytes ? 'Version' : 'DeleteMarker';
          return `<${tag}>${xmlKey(key)}<VersionId>${id}</VersionId>` +
            `<IsLatest>${index === 0}</IsLatest></${tag}>`;
        })
      );
      const content = entries.slice(0, 2).join('');
      return new Response(page(content, entries.length > 2));
    }
    assertEquals(query.get('list-type'), '2');
    const entries = keys.filter((key) => this.files.get(key)![0]?.bytes)
      .map((key) => `<Contents>${xmlKey(key)}</Contents>`).join('');
    return new Response(
      `<ListBucketResult><IsTruncated>false</IsTruncated>${entries}</ListBucketResult>`,
    );
  }

  respond(url: URL, init: RequestInit) {
    const headers = new Headers(init.headers);
    assert(headers.has('authorization'));
    assertEquals(init.redirect, 'error');
    const base = `/${config.bucket}/`;
    assert(url.pathname.startsWith(base));
    const key = decodeURIComponent(url.pathname.slice(base.length));
    const id = url.searchParams.get('versionId');
    if (id) assertStringIncludes(url.search, 'versionId=v%2B%2F');
    if (!key) {
      assertEquals(init.method, 'GET');
      return this.list(url.searchParams);
    }
    const versions = this.files.get(key) ?? [];
    if (init.method === 'PUT') {
      if (headers.has('if-none-match')) {
        return new Response(null, { status: 501 });
      }
      const next = this.add(key, new Uint8Array(init.body as Uint8Array));
      this.puts.push(next);
      return new Response(null, { headers: { [versionHeader]: next } });
    }
    if (init.method === 'DELETE') {
      this.deletes.push(id);
      if (id === null) this.add(key, null);
      else this.files.set(key, versions.filter((entry) => entry.id !== id));
      return new Response(null, { status: 204 });
    }
    if (init.method === 'GET') this.reads.push(id);
    const file = id ? versions.find((entry) => entry.id === id) : versions[0];
    if (!file?.bytes) return new Response(null, { status: 404 });
    const body = init.method === 'HEAD' ? null : file.bytes as BodyInit;
    return new Response(body, {
      headers: { [versionHeader]: file.id },
    });
  }

  adapter(
    intercept?: (url: URL, init: RequestInit) => Response | Promise<Response>,
  ) {
    return new S3BackupAdapter({
      ...config,
      fetch: (input, init) => {
        const url = new URL(String(input));
        return Promise.resolve(
          intercept ? intercept(url, init!) : this.respond(url, init!),
        );
      },
    });
  }
}

Deno.test('B2 versions: exact keys, neighbors, restore reads and retention markers', async () => {
  const bucket = new VersionedBucket();
  const key = config.prefix + 'objects/item';
  for (const suffix of ['-a', '-b', '-c']) bucket.add(key + suffix, original);
  const adapter = bucket.adapter();
  const receipt = await adapter.putObject('item', original);
  assertEquals(receipt.size, original.length);
  assertEquals(bucket.lists, [key, key]);
  assertEquals(bucket.puts.length, 1);
  assertEquals(bucket.reads, bucket.puts);
  await assertRejects(
    () => adapter.putObject('item', different),
    Deno.errors.AlreadyExists,
  );
  const restore = bucket.adapter();
  assertEquals(await restore.getObject('item'), original);
  assertEquals(bucket.reads.at(-1), null);
  await adapter.deleteObject('item');
  assertFalse(await restore.hasObject('item'));
  await assertRejects(
    () => adapter.putObject('item', different),
    Deno.errors.AlreadyExists,
  );
  assertEquals(bucket.puts.length, 1);
  assertEquals(bucket.deletes, [null]);
  assertEquals(bucket.files.get(key)![1].bytes, original);
});

function makeRetirement(writer: WriterKeyPair) {
  return signRetentionRecord({
    format: 1,
    repositoryId: 'repository',
    writerKeyId: writer.keyId,
    action: 'retire',
    pointId: 'point',
    issuedAt: '2026-12-28T12:00:00.000Z',
  }, writer.privateKeyPkcs8B64);
}

Deno.test('B2 versions: JSON publications reject reuse and remain readable', async () => {
  const bucket = new VersionedBucket();
  const writer = await generateWriterKeyPair();
  const createdAt = '2026-12-28T12:00:00.000Z';
  const commit = await signCommitRecord({
    format: 1,
    repositoryId: 'repository',
    writerKeyId: writer.keyId,
    role: 'home',
    sequence: 1,
    cutAt: createdAt,
    recipient: 'age1testrecipient',
    manifestObjectId: 'manifest',
    manifestSha256: 'a'.repeat(64),
    inventoryRootId: 'inventory',
    inventoryRootSha256: 'b'.repeat(64),
    referencedObjectIds: ['chunk'],
  }, writer.privateKeyPkcs8B64);
  const retirement = await makeRetirement(writer);
  const hold = { holdId: 'hold', pointIds: ['point'], createdAt };
  const adapter = bucket.adapter();
  for (
    const write of [
      () => adapter.publishCommit('point', commit),
      () => adapter.publishRetirement('retire-point', retirement),
      () => adapter.acquireHold(hold),
    ]
  ) {
    await write();
    await assertRejects(write, Deno.errors.AlreadyExists);
  }
  assertEquals(bucket.puts.length, 3);
  assertEquals(bucket.reads.filter(Boolean), bucket.puts);
  const restore = bucket.adapter();
  assertEquals(await restore.listCommits(), ['point']);
  assertEquals(await restore.readCommit('point'), commit);
  assertEquals(await restore.listRetirements(), [
    { id: 'retire-point', record: retirement },
  ]);
  assertEquals(await restore.listHolds(), [hold]);
  await adapter.releaseHold('hold');
  assertEquals(await restore.listHolds(), []);
  assertEquals(bucket.deletes, [null]);
});

Deno.test('B2 versions: a delayed PUT cannot displace an acknowledged winner', async () => {
  const bucket = new VersionedBucket();
  const first = bucket.adapter();
  const late = bucket.adapter(async (url, init) => {
    // Both preflights saw no versions. Finish the other publication first.
    if (init.method === 'PUT') await first.putObject('item', original);
    return bucket.respond(url, init);
  });
  await assertRejects(() => late.putObject('item', different));
  assertEquals(bucket.puts.length, 2);
  assertEquals(bucket.deletes, [bucket.puts[1]]);
  assertEquals(await first.getObject('item'), original);
});

Deno.test('B2 versions: a newer competing version survives cleanup', async () => {
  const bucket = new VersionedBucket();
  const adapter = bucket.adapter((url, init) => {
    const response = bucket.respond(url, init);
    if (init.method === 'PUT') {
      bucket.add(config.prefix + 'objects/item', different);
    }
    return response;
  });
  await assertRejects(() => adapter.putObject('item', original));
  assertEquals(bucket.puts.length, 1);
  assertEquals(bucket.deletes, bucket.puts);
  assertEquals(await adapter.getObject('item'), different);
});

Deno.test('B2 versions: late collision during pinned object GET', async () => {
  const bucket = new VersionedBucket();
  const key = config.prefix + 'objects/item';
  let competitor = '';
  const adapter = bucket.adapter((url, init) => {
    if (init.method === 'GET' && url.searchParams.has('versionId')) {
      competitor = bucket.add(key, different);
    }
    return bucket.respond(url, init);
  });
  await assertRejects(() => adapter.putObject('item', original));
  assertEquals(bucket.reads, bucket.puts);
  assertEquals(bucket.deletes, bucket.puts);
  assertEquals(bucket.files.get(key), [{ id: competitor, bytes: different }]);
});

Deno.test('B2 versions: late collision during normal retirement JSON GET', async () => {
  const retirement = await makeRetirement(await generateWriterKeyPair());
  const key = config.prefix + 'retirements/retire-point.json';
  const bytes = new TextEncoder().encode('{"kind":"competing"}');
  // The GET can return the competing JSON or still see our own snapshot.
  for (const seesCompetitor of [true, false]) {
    const bucket = new VersionedBucket();
    let competitor = '';
    const adapter = bucket.adapter((url, init) => {
      if (init.method !== 'GET' || url.search) return bucket.respond(url, init);
      if (seesCompetitor) competitor = bucket.add(key, bytes);
      const response = bucket.respond(url, init);
      if (!seesCompetitor) competitor = bucket.add(key, bytes);
      return response;
    });
    await assertRejects(
      () => adapter.publishRetirement('retire-point', retirement),
    );
    assertEquals(bucket.reads, [...bucket.puts, null]);
    assertEquals(bucket.deletes, bucket.puts);
    assertEquals(bucket.files.get(key), [{ id: competitor, bytes }]);
  }
});

Deno.test('B2 versions: an isolated delete marker blocks publication', async () => {
  const bucket = new VersionedBucket();
  bucket.add(config.prefix + 'objects/deleted', null);
  const adapter = bucket.adapter();
  await assertRejects(
    () => adapter.putObject('deleted', original),
    Deno.errors.AlreadyExists,
  );
  assertEquals(bucket.puts, []);
  assertEquals(bucket.deletes, []);
});

Deno.test('B2 versions: reject malformed and ambiguous preflights before PUT', async () => {
  const key = xmlKey(config.prefix + 'objects/item');
  const fields = '<VersionId>other</VersionId><IsLatest>true</IsLatest>';
  for (
    const xml of [
      '<ListVersionsResult>',
      '<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>',
      '<ListVersionsResult/>',
      page('<IsTruncated>false</IsTruncated>'),
      page('', true),
      page(`<Version><Owner>${key}</Owner>${fields}</Version>`),
      page(`<DeleteMarker>${key}${key}${fields}</DeleteMarker>`),
      page(`<Other><Version>${key}${fields}</Version></Other>`),
      page(`<Version><Key>outside</Key>${fields}</Version>`),
      page(`<Version>${key}<IsLatest>true</IsLatest></Version>`),
      page(`<Version>${key}${fields}<IsLatest>false</IsLatest></Version>`),
    ]
  ) {
    const bucket = new VersionedBucket();
    let putAttempts = 0;
    const adapter = bucket.adapter((url, init) => {
      if (init.method === 'PUT') putAttempts++;
      return url.searchParams.has('versions')
        ? new Response(xml)
        : bucket.respond(url, init);
    });
    const error = await assertRejects(
      () => adapter.putObject('item', original),
    );
    assertFalse(error instanceof Deno.errors.AlreadyExists);
    assertEquals(putAttempts, 0);
    assertEquals(bucket.puts, []);
    assertEquals(bucket.deletes, []);
  }
});

Deno.test('B2 versions: no blind retry or deletion without an owned version', async () => {
  for (const id of [null, '', 'null', 'one, two', 'lost response']) {
    const bucket = new VersionedBucket();
    const adapter = bucket.adapter((url, init) => {
      const response = bucket.respond(url, init);
      if (init.method === 'PUT') {
        if (id === 'lost response') throw new Error('connection dropped');
        if (id === null) response.headers.delete(versionHeader);
        else response.headers.set(versionHeader, id);
      }
      return response;
    });
    const report = await adapter.testWriter();
    assertFalse(report.ok);
    assertStringIncludes(report.detail!, 'B2');
    assertEquals(bucket.puts.length, 1);
    assertEquals(bucket.deletes, []);
  }
});

Deno.test('B2 versions: verify latest identity, exact GET response and bytes', async () => {
  for (
    const fault of [
      'missing',
      'wrong id',
      'not latest',
      'truncated',
      'marker',
      'read id',
      'read missing id',
      'corruption',
    ]
  ) {
    const bucket = new VersionedBucket();
    const adapter = bucket.adapter((url, init) => {
      const response = bucket.respond(url, init);
      if (url.searchParams.has('versions') && bucket.puts.length) {
        if (fault === 'missing') return new Response(page(''));
        const id = fault === 'wrong id' ? 'other' : bucket.puts[0];
        const tag = fault === 'marker' ? 'DeleteMarker' : 'Version';
        const key = xmlKey(url.searchParams.get('prefix')!);
        const entry = `<${tag}>${key}<VersionId>${id}</VersionId>` +
          `<IsLatest>${fault !== 'not latest'}</IsLatest></${tag}>`;
        return new Response(page(entry, fault === 'truncated'));
      }
      if (init.method === 'GET' && url.searchParams.has('versionId')) {
        if (fault === 'read id') response.headers.set(versionHeader, 'other');
        if (fault === 'read missing id') response.headers.delete(versionHeader);
        if (fault === 'corruption') {
          return new Response(different, { headers: response.headers });
        }
      }
      return response;
    });
    await assertRejects(() => adapter.putObject('item', original));
    assertEquals(bucket.puts.length, 1);
    assertEquals(bucket.deletes, bucket.puts);
  }
});

Deno.test('B2 versions: probe rejects reuse, checks current bytes and removes only its version', async () => {
  for (const corrupt of [false, true]) {
    const bucket = new VersionedBucket();
    const adapter = bucket.adapter((url, init) => {
      const response = bucket.respond(url, init);
      if (corrupt && init.method === 'GET' && !url.search) {
        return new Response(different, { headers: response.headers });
      }
      return response;
    });
    const report = await adapter.testWriter();
    assertEquals(report.ok, !corrupt);
    assertEquals(report.checks.conditional_write, undefined);
    assertEquals(report.checks.b2_versioned_write, true);
    assertEquals(report.checks.read_back, !corrupt);
    assertEquals(report.checks.listing, !corrupt);
    assertEquals(report.checks.delete, !corrupt);
    assertEquals(bucket.puts.length, 1);
    assertEquals(bucket.reads, [...bucket.puts, null]);
    assertEquals(bucket.deletes, bucket.puts);
    assertEquals([...bucket.files.values()], [[]]);
    assert(bucket.lists.length >= 3);
    if (corrupt) assertStringIncludes(report.detail!, 'B2');
  }
});

Deno.test('B2 versions: HEAD absence cannot hide a marker left at probe cleanup', async () => {
  const bucket = new VersionedBucket();
  const adapter = bucket.adapter((url, init) => {
    const response = bucket.respond(url, init);
    if (init.method === 'DELETE') bucket.add(bucket.lists[0], null);
    return response;
  });
  const report = await adapter.testWriter();
  assertFalse(report.ok);
  assert(report.checks.listing);
  assertFalse(report.checks.delete);
  assertEquals(bucket.deletes, bucket.puts);
  assertEquals(bucket.files.get(bucket.lists[0])![0].bytes, null);
});

Deno.test('B2 versions: probe deadline includes listing, version body and cleanup', async () => {
  for (const phase of ['list', 'read', 'cleanup']) {
    const deadline = controlledDeadline(15000);
    const bucket = new VersionedBucket();
    const signals: RequestInit['signal'][] = [];
    const adapter = bucket.adapter((url, init) => {
      signals.push(init.signal);
      if (phase === 'cleanup' && init.method === 'DELETE') {
        assert(url.searchParams.has('versionId'));
        deadline.fire();
        return new Promise<Response>(() => {});
      }
      if (
        (phase === 'list' && url.searchParams.has('versions')) ||
        (phase === 'read' && url.searchParams.has('versionId'))
      ) {
        const stream = new ReadableStream<Uint8Array>({
          pull: deadline.fire,
        }, { highWaterMark: 0 });
        return new Response(stream, {
          headers: { [versionHeader]: bucket.puts[0] ?? 'unused' },
        });
      }
      return bucket.respond(url, init);
    });
    try {
      const report = await adapter.testWriter();
      assertFalse(report.ok);
      assertEquals(report.checks.within_deadline, false);
      assert(signals[0]?.aborted);
      assert(signals.every((signal) => signal === signals[0]));
      assertEquals(bucket.puts.length, phase === 'list' ? 0 : 1);
      assertEquals(bucket.deletes, []);
    } finally {
      deadline.restore();
    }
  }
});

Deno.test('B2 versions: noncanonical endpoints keep conditional PUT on 501', async () => {
  for (
    const override of [
      { endpoint: b2Endpoint.replace('https:', 'http:') },
      { endpoint: `${b2Endpoint}.example.com` },
      { endpoint: `${b2Endpoint}:444` },
      { endpoint: `${b2Endpoint}/proxy` },
      { endpoint: 'https://s3.invalid.backblazeb2.com', region: 'invalid' },
      { region: 'us-west-004' },
    ]
  ) {
    const requests: string[] = [];
    const adapter = new S3BackupAdapter({
      ...config,
      ...override,
      fetch: (_input, init) => {
        const condition = new Headers(init?.headers).get('if-none-match');
        requests.push(`${init?.method} ${condition}`);
        return Promise.resolve(new Response(null, { status: 501 }));
      },
    });
    const report = await adapter.testWriter();
    assertFalse(report.ok);
    assertStringIncludes(report.detail!, 'conditional PUT');
    assertEquals(requests, ['PUT *']);
  }
});
