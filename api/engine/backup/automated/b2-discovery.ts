const authorizeUrl =
  'https://api.backblazeb2.com/b2api/v4/b2_authorize_account';
const nativeOrigin = /^https:\/\/api[0-9]+\.backblazeb2\.com$/;
const s3Origin = /^https:\/\/s3\.([a-z]{2}-[a-z]+-[0-9]+)\.backblazeb2\.com$/;
const bucketName = /^(?=.{6,63}$)[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*$/;

export class B2DiscoveryError extends Error {}

export function b2S3Region(origin: string): string | undefined {
  return s3Origin.exec(origin)?.[1];
}

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidResponse();
  }
  return value as Fields;
}

function invalidResponse(): B2DiscoveryError {
  return new B2DiscoveryError(
    'Invalid B2 service response. Retry bucket discovery.',
  );
}

async function requestB2(
  fetcher: typeof fetch,
  signal: AbortSignal,
  url: string,
  authorization: string,
  accountId?: string,
): Promise<Fields> {
  const headers = new Headers({ Authorization: authorization });
  if (accountId) headers.set('Content-Type', 'application/json');
  const response = await fetcher(url, {
    method: accountId ? 'POST' : 'GET',
    headers,
    body: accountId
      ? JSON.stringify({ accountId, bucketTypes: ['allPrivate', 'allPublic'] })
      : undefined,
    redirect: 'error',
    signal,
  });
  if (response.status !== 200 || response.redirected) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) {
      throw new B2DiscoveryError(
        'B2 denied access. Check the application key ID, key and bucket permissions.',
      );
    }
    throw invalidResponse();
  }
  return fields(await response.json());
}

function bucketNames(buckets: unknown, restricted: boolean): string[] {
  if (!Array.isArray(buckets)) throw invalidResponse();
  const names = new Set<string>();
  for (const entry of buckets) {
    const bucket = fields(entry);
    const name = restricted ? bucket.name : bucket.bucketName;
    // A deleted bucket can still have an ID in a restricted key's grant.
    if (restricted && name === null) continue;
    if (typeof name !== 'string' || !bucketName.test(name)) {
      throw invalidResponse();
    }
    if (!restricted) {
      if (
        bucket.bucketType !== 'allPrivate' && bucket.bucketType !== 'allPublic'
      ) continue;
      if (
        bucket.options !== undefined &&
        (!Array.isArray(bucket.options) || !bucket.options.includes('s3'))
      ) continue;
    }
    names.add(name);
  }
  if (!names.size) {
    throw new B2DiscoveryError(
      'No eligible B2 buckets. Check bucket access and S3 compatibility.',
    );
  }
  return [...names].sort();
}

export async function discoverB2Buckets(
  credentials: { applicationKeyId: string; applicationKey: string },
  mode: 'backup' | 'recovery',
  fetcher: typeof fetch = globalThis.fetch,
): Promise<
  { endpoint: string; region: string; buckets: string[]; namePrefix: string }
> {
  const { applicationKeyId, applicationKey } = credentials;
  if (
    !applicationKeyId || !applicationKey || /[:\s]/.test(applicationKeyId) ||
    /\s/.test(applicationKey)
  ) {
    throw new B2DiscoveryError('Enter a B2 application key ID and key.');
  }
  const signal = AbortSignal.timeout(15000);
  try {
    const basic = btoa(`${applicationKeyId}:${applicationKey}`);
    const auth = await requestB2(
      fetcher,
      signal,
      authorizeUrl,
      `Basic ${basic}`,
    );
    const { accountId, authorizationToken } = auth;
    const { apiUrl, s3ApiUrl, allowed } = fields(
      fields(auth.apiInfo).storageApi,
    );
    const region = typeof s3ApiUrl === 'string' && b2S3Region(s3ApiUrl);
    if (
      typeof apiUrl !== 'string' || !nativeOrigin.test(apiUrl) ||
      typeof s3ApiUrl !== 'string' || !region ||
      typeof accountId !== 'string' || !accountId ||
      typeof authorizationToken !== 'string' || !authorizationToken
    ) {
      throw invalidResponse();
    }
    const { capabilities, buckets: grants, namePrefix } = fields(allowed);
    if (
      !Array.isArray(capabilities) || !capabilities.every((cap) =>
        typeof cap === 'string'
      ) ||
      (grants !== null && !Array.isArray(grants)) ||
      (namePrefix !== null && typeof namePrefix !== 'string')
    ) {
      throw invalidResponse();
    }
    const restricted = grants !== null && grants.length > 0;
    const required = ['listFiles', 'readFiles'];
    if (mode === 'backup') required.push('writeFiles', 'deleteFiles');
    if (!restricted) required.push('listBuckets');
    const missing = required.filter((cap) => !capabilities.includes(cap));
    if (missing.length) {
      throw new B2DiscoveryError(
        `B2 key needs these permissions: ${missing.join(', ')}.`,
      );
    }
    const buckets = restricted ? bucketNames(grants, true) : bucketNames(
      (await requestB2(
        fetcher,
        signal,
        `${apiUrl}/b2api/v4/b2_list_buckets`,
        authorizationToken,
        accountId,
      )).buckets,
      false,
    );
    const result = {
      endpoint: s3ApiUrl,
      region,
      buckets,
      namePrefix: namePrefix ?? '',
    };
    const values = [result.endpoint, ...buckets, result.namePrefix];
    if (
      [applicationKeyId, applicationKey, authorizationToken, basic].some(
        (secret) => values.some((value) => value.includes(secret)),
      )
    ) throw invalidResponse();
    return result;
  } catch (error) {
    if (error instanceof B2DiscoveryError) throw error;
    throw new B2DiscoveryError(
      'Could not query B2. Check connectivity and retry.',
    );
  }
}
