import { assert, assertEquals, assertFalse, assertRejects } from '@std/assert';
import {
  B2DiscoveryError,
  discoverB2Buckets,
} from '#engine/backup/automated/b2-discovery.ts';
import {
  b2Authorization,
  b2Endpoint,
  b2Keys,
  b2Token,
  backupPermissions,
  invalidB2BucketNames,
  readPermissions,
} from './b2-fixtures.ts';

Deno.test('B2 v4 uses named restricted buckets without listing, preserving the key prefix', async () => {
  const auth = b2Authorization(readPermissions);
  auth.apiInfo.storageApi.allowed.buckets!.push(
    { id: 'id2', name: 'another-home' },
    { id: 'id3', name: null },
    { id: 'id4', name: 'home.weekly.archive' },
  );
  const requests: Request[] = [];
  const fetcher: typeof fetch = (url, init) => {
    requests.push(new Request(url, init));
    return Promise.resolve(Response.json(auth));
  };
  assertEquals(await discoverB2Buckets(b2Keys, 'recovery', fetcher), {
    endpoint: b2Endpoint,
    region: 'us-west-001',
    buckets: ['another-home', 'home-backups', 'home.weekly.archive'],
    namePrefix: 'home/',
  });
  assertEquals(requests.length, 1);
  assertEquals(requests[0].method, 'GET');
  assertEquals(
    requests[0].url,
    'https://api.backblazeb2.com/b2api/v4/b2_authorize_account',
  );
  assertEquals(requests[0].redirect, 'error');
  assertEquals(
    requests[0].headers.get('authorization'),
    `Basic ${btoa('sample-key-id:sample-secret')}`,
  );
  await assertRejects(
    () => discoverB2Buckets(b2Keys, 'backup', fetcher),
    B2DiscoveryError,
    'writeFiles, deleteFiles',
  );
  auth.apiInfo.storageApi.allowed.capabilities = ['listFiles'];
  await assertRejects(
    () => discoverB2Buckets(b2Keys, 'recovery', fetcher),
    B2DiscoveryError,
    'readFiles',
  );
  assertEquals(requests.length, 3);
});

Deno.test('B2 unrestricted keys list S3 buckets only on the authorized native origin', async () => {
  const auth = b2Authorization([...backupPermissions, 'listBuckets']);
  auth.apiInfo.storageApi.allowed.buckets = null;
  auth.apiInfo.storageApi.allowed.namePrefix = null;
  const requests: Request[] = [];
  const signals: (AbortSignal | null | undefined)[] = [];
  const fetcher: typeof fetch = (url, init) => {
    requests.push(new Request(url, init));
    signals.push(init?.signal);
    return Promise.resolve(Response.json(
      requests.length === 1 ? auth : {
        buckets: [
          {
            bucketName: 'home-backups',
            bucketType: 'allPrivate',
            options: ['s3'],
            bucketInfo: { token: b2Token },
          },
          {
            bucketName: 'home.archive',
            bucketType: 'allPublic',
            options: ['s3'],
          },
          { bucketName: 'legacy.home', bucketType: 'allPublic', options: [] },
          { bucketName: 'archive', bucketType: 'snapshot' },
        ],
      },
    ));
  };
  assertEquals(await discoverB2Buckets(b2Keys, 'backup', fetcher), {
    endpoint: b2Endpoint,
    region: 'us-west-001',
    buckets: ['home-backups', 'home.archive'],
    namePrefix: '',
  });
  assertEquals(requests.length, 2);
  assert(signals[0] && signals[0] === signals[1]);
  const list = requests[1];
  assertEquals(
    list.url,
    'https://api001.backblazeb2.com/b2api/v4/b2_list_buckets',
  );
  assertEquals(list.method, 'POST');
  assertEquals(list.headers.get('authorization'), b2Token);
  assertEquals(list.redirect, 'error');
  assertEquals(await list.json(), {
    accountId: auth.accountId,
    bucketTypes: ['allPrivate', 'allPublic'],
  });
});

Deno.test('B2 discovery rejects invalid grants, service URLs and provider errors without exposing credentials', async () => {
  const auth = b2Authorization([...backupPermissions, 'listBuckets']);
  const storage = auth.apiInfo.storageApi;
  const leaked =
    `${b2Keys.applicationKeyId} ${b2Keys.applicationKey} ${b2Token} private-body`;
  const responses = [
    new Response(leaked, { status: 401 }),
    new Response(leaked, { status: 503 }),
    new Response(leaked),
    Response.redirect('https://example.org/'),
    Response.json({ accountId: leaked }),
    ...[
      {
        apiUrl: 'https://api001.backblazeb2.com.example.org',
        allowed: { ...storage.allowed, buckets: null },
      },
      { apiUrl: 'https://api001.backblazeb2.com/unsafe' },
      { apiUrl: 'https://api001.backblazeb2.com:444' },
      { s3ApiUrl: b2Endpoint.replace('https:', 'http:') },
      { s3ApiUrl: b2Endpoint + '?query' },
      { s3ApiUrl: b2Endpoint.replace('s3.', 'guest@s3.') },
      ...invalidB2BucketNames.map((name) => ({
        allowed: { ...storage.allowed, buckets: [{ id: 'bad', name }] },
      })),
      {
        allowed: {
          ...storage.allowed,
          buckets: [{ id: 'deleted', name: null }],
        },
      },
      { allowed: { ...storage.allowed, buckets: 'not-an-array' } },
      { allowed: { ...storage.allowed, namePrefix: leaked } },
      {
        allowed: {
          ...storage.allowed,
          buckets: null,
          capabilities: readPermissions,
        },
      },
    ].map((override) =>
      Response.json({
        ...auth,
        apiInfo: { storageApi: { ...storage, ...override } },
      })
    ),
  ];
  for (const response of [...responses, null]) {
    let calls = 0;
    const error = await assertRejects(
      () =>
        discoverB2Buckets(b2Keys, 'recovery', () => {
          calls++;
          return response
            ? Promise.resolve(response)
            : Promise.reject(new Error(leaked));
        }),
      B2DiscoveryError,
    );
    assertEquals(calls, 1);
    for (const secret of leaked.split(' ')) {
      assertFalse(error.message.includes(secret));
    }
  }
});
