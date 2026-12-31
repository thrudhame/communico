export const b2Keys = {
  applicationKeyId: 'sample-key-id',
  applicationKey: 'sample-secret',
};

export const b2Token = 'sample-authorization-token';
export const b2Endpoint = 'https://s3.us-west-001.backblazeb2.com';
export const invalidB2BucketNames = [
  '.archive',
  'archive.',
  'home..archive',
  'a.bcd',
  'a.'.repeat(31) + 'bc',
  'home/archive',
  'home_archive',
];
export const readPermissions = ['listFiles', 'readFiles'];
export const backupPermissions = [
  ...readPermissions,
  'writeFiles',
  'deleteFiles',
];

export function b2Authorization(capabilities = backupPermissions) {
  return {
    authorizationToken: b2Token,
    accountId: 'sample-account',
    apiInfo: {
      storageApi: {
        apiUrl: 'https://api001.backblazeb2.com',
        s3ApiUrl: b2Endpoint,
        allowed: {
          capabilities,
          buckets: [{ id: 'id1', name: 'home-backups' }] as
            | { id: string; name: string | null }[]
            | null,
          namePrefix: 'home/' as string | null,
        },
      },
    },
  };
}
