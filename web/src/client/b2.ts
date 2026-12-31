import type {
  B2Buckets,
  B2Credentials,
  BackupDestinationTarget,
} from '../protocol/types.ts';
import type { AdminApi } from './api.ts';
import type { OperationValues } from './operation-view.ts';
import { AdminRequestError } from '../protocol/errors.ts';

const bucketName = /^(?=.{6,63}$)[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*$/;

export const destinationKinds = [
  { value: 'local', label: 'Local path' },
  { value: 'smb', label: 'SMB mount' },
  { value: 'nfs', label: 'NFS mount' },
  { value: 'b2', label: 'Backblaze B2' },
  { value: 's3', label: 'S3' },
  { value: 'sftp', label: 'SFTP' },
  { value: 'webdav', label: 'WebDAV' },
] as const;
export type DestinationKind = typeof destinationKinds[number]['value'];

type Access =
  | { trusted: boolean; mode: 'backup' }
  | { trusted: boolean; mode: 'restore'; code: string };
export type DiscoverB2 = (
  credentials: B2Credentials,
  signal: AbortSignal,
) => Promise<B2Buckets>;

function discoveryFailure(error: unknown, mode: Access['mode']) {
  if (error instanceof AdminRequestError) {
    if (mode === 'restore' && error.code === 'recovery_code_invalid') {
      return 'The recovery code is invalid. Check the code in the setup console.';
    }
    if (mode === 'restore' && error.code === 'setup_busy') {
      return 'Setup is busy. Wait for the current operation to finish and try again.';
    }
    if (error.code === 'b2_discovery_failed') {
      // The server groups all provider failures under the same code. Never
      // display the response body, even for known connectivity failures.
      if (
        error.message === 'Could not query B2. Check connectivity and retry.'
      ) {
        return 'Could not reach B2. Check the server connection and try again.';
      }
      const permissions = mode === 'backup'
        ? 'listFiles, readFiles, writeFiles and deleteFiles'
        : 'listFiles and readFiles';
      return `Check the B2 application key, bucket access and permissions: ${permissions}. Unrestricted keys also need listBuckets.`;
    }
  } else if (error instanceof TypeError) {
    return 'Could not reach the server. Check your connection and try again.';
  }
  return 'Could not find B2 buckets. Try again.';
}

export async function discoverB2(
  api: AdminApi,
  access: Access,
  credentials: B2Credentials,
  signal: AbortSignal,
): Promise<B2Buckets> {
  if (!access.trusted) {
    throw new RangeError('Finding buckets requires HTTPS or loopback HTTP.');
  }
  if (access.mode === 'restore' && !access.code) {
    throw new RangeError('Enter the console recovery code first.');
  }
  const { applicationKeyId, applicationKey } = credentials;
  if (
    !applicationKeyId || !applicationKey ||
    /AGE-SECRET-KEY-/.test(applicationKeyId + applicationKey)
  ) {
    throw new RangeError('Enter a B2 application key ID and key.');
  }
  const body = { applicationKeyId, applicationKey };
  try {
    const result = access.mode === 'backup'
      ? await api.request('POST /backups/b2/buckets', { body, signal })
      : await api.request('POST /setup/restore/b2/buckets', {
        body,
        headers: { 'X-Communico-Recovery-Code': access.code },
        signal,
      });
    const { endpoint, region, buckets, namePrefix } = result;
    if (
      typeof region !== 'string' || !/^[a-z]{2}-[a-z]+-[0-9]+$/.test(region) ||
      endpoint !== `https://s3.${region}.backblazeb2.com` ||
      typeof namePrefix !== 'string' || !Array.isArray(buckets) ||
      !buckets.length ||
      buckets.some((name) => typeof name !== 'string' || !bucketName.test(name))
    ) throw new Error();
    return { endpoint, region, buckets, namePrefix };
  } catch (error) {
    throw new RangeError(discoveryFailure(error, access.mode));
  }
}

// This resolver belongs to the open form, never to published application state.
export type B2Selection = (fields: OperationValues) => BackupDestinationTarget;

function selectionFor(
  credentials: B2Credentials,
  discovery: B2Buckets,
  signal: AbortSignal,
): B2Selection {
  return function selectedTarget(fields) {
    const { applicationKeyId, applicationKey, bucket } = fields;
    if (
      signal.aborted || applicationKeyId !== credentials.applicationKeyId ||
      applicationKey !== credentials.applicationKey ||
      !discovery.buckets.includes(bucket)
    ) throw new RangeError('Find buckets again and choose an allowed bucket.');
    // Compare the actual object prefix used by the S3 adapter, including its slash.
    const folder = (fields.prefix ?? '').replace(/^\/+|\/+$/g, '');
    const prefix = folder ? `${folder}/` : '';
    if (
      !prefix.startsWith(discovery.namePrefix) ||
      (folder &&
        folder.split('/').some((part) =>
          !part || part === '.' || part === '..'
        ))
    ) {
      throw new RangeError(
        'Choose a valid folder within the allowed B2 prefix.',
      );
    }
    return {
      kind: 's3',
      config: {
        endpoint: discovery.endpoint,
        region: discovery.region,
        bucket,
        prefix: prefix || undefined,
        accessKeyId: applicationKeyId,
        secretAccessKey: applicationKey,
        pathStyle: true,
      },
    };
  };
}

export type B2PickerState = {
  pending?: boolean;
  discovery?: B2Buckets;
  error?: string;
};

export function createB2Picker(
  discover: DiscoverB2,
  publish: (state: B2PickerState, selection?: B2Selection) => void,
) {
  let request: AbortController | undefined;
  function reset() {
    request?.abort();
    request = undefined;
    publish({});
  }
  async function find(credentials: B2Credentials) {
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    publish({ pending: true });
    try {
      const discovery = await discover(credentials, signal);
      if (!signal.aborted) {
        publish({ discovery }, selectionFor(credentials, discovery, signal));
      }
    } catch (error) {
      if (!signal.aborted) {
        publish({
          error: error instanceof RangeError
            ? error.message
            : 'Could not find buckets. Try again.',
        });
      }
    }
  }
  return { reset, find };
}

export function b2Target(fields: OperationValues, selection?: B2Selection) {
  if (!selection) {
    throw new RangeError('Find buckets and choose a bucket first.');
  }
  return selection(fields);
}
