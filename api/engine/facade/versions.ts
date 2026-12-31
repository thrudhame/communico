import { config } from '#engine/config.ts';
import { delayedEventsEnabled } from '#engine/delayed-events.ts';
import { rtcTransports } from '#engine/matrixrtc.ts';
import type { capabilities } from './capabilities.ts';
import { versionRoutes } from './version-requirements.ts';

export type ClientVersions = {
  versions: string[];
  unstable_features: Record<string, boolean>;
};

export type MatrixDiscovery = {
  facadeVersions?: ClientVersions;
  facadePasswordLogin?(): Promise<boolean>;
};

// The architecture's H routes. Other unavailable responses, including the
// scope/owner 503, are not an alternative to implementing an operation.
const homeOperations = new Set([
  'POST /_matrix/client/v3/account/password',
  'PUT /_matrix/client/v3/directory/list/room/x',
  'DELETE /_matrix/client/v3/directory/room/x',
  'PUT /_matrix/client/v3/directory/room/x',
  'POST /_matrix/client/v3/keys/device_signing/upload',
  'POST /_matrix/client/v1/login/get_token',
  'POST /_matrix/client/v3/register',
  'GET /_matrix/client/v3/register/available',
  'DELETE /_matrix/client/v3/room_keys/keys',
  'DELETE /_matrix/client/v3/room_keys/keys/x',
  'DELETE /_matrix/client/v3/room_keys/keys/x/x',
  'POST /_matrix/client/v3/room_keys/version',
  'DELETE /_matrix/client/v3/room_keys/version/x',
  'PUT /_matrix/client/v3/room_keys/version/x',
]);

function requests(routes: string): Request[] {
  return routes.trim().split('\n').flatMap((line) => {
    const [methods, template] = line.trim().split(' ');
    const path =
      (template.startsWith('/') ? template : '/_matrix/client/' + template)
        .replace(/\{[^}]+\}/g, 'x');
    return methods.split(',').map((method) =>
      new Request('https://matrix.invalid' + path, { method })
    );
  });
}

// The reflective router and the runtime capability gate are the same
// instances used to serve requests. Check declared scope availability, not
// current data/owner readiness: home reachability is not API negotiation.
export async function facadeVersions(
  caps: Pick<ReturnType<typeof capabilities>, 'gate' | 'service'>,
  mounted: (method: string, path: string) => boolean,
): Promise<ClientVersions> {
  const inspect = (request: Request) => {
    const path = new URL(request.url).pathname;
    if (!mounted(request.method, path)) return false;
    const rejected = caps.gate(request, () => true);
    if (!rejected && path.startsWith('/_matrix/federation/')) {
      return config().federation.enabled ? null : false;
    }
    return rejected;
  };
  const covered = async (request: Request) => {
    const result = inspect(request);
    if (result === null) return true;
    if (
      !result || result.status !== 503 ||
      !homeOperations.has(request.method + ' ' + new URL(request.url).pathname)
    ) return false;
    const body = await result.json().catch(() => null);
    return body?.errcode === 'M_UNAVAILABLE' &&
      body?.error === 'operation requires home ingress' &&
      Object.keys(body).length === 2;
  };
  const versions: string[] = [];
  if (config().facade.replicatecredentials) {
    for (const [index, row] of versionRoutes.entries()) {
      if (!(await Promise.all(requests(row).map(covered))).every(Boolean)) {
        break;
      }
      versions.push(`v1.${index + 1}`);
    }
  }

  const local = (routes: string) =>
    requests(routes).every((request) => inspect(request) === null);
  const unstable_features: Record<string, boolean> = {};
  if (local('POST unstable/org.matrix.simplified_msc3575/sync')) {
    unstable_features['org.matrix.simplified_msc3575'] = true;
  }
  if (
    rtcTransports().length &&
    local('GET unstable/org.matrix.msc4143/rtc/transports')
  ) unstable_features['org.matrix.msc4143'] = true;
  if (
    caps.service('delayed') && delayedEventsEnabled() && local(`
      GET unstable/org.matrix.msc4140/delayed_events
      POST unstable/org.matrix.msc4140/delayed_events/{delayId}
      PUT v3/rooms/{roomId}/send/{eventType}/{txnId}
      PUT v3/rooms/{roomId}/state/{eventType}
      PUT v3/rooms/{roomId}/state/{eventType}/{stateKey}
    `)
  ) unstable_features['org.matrix.msc4140'] = true;
  if (
    local(`
    GET v3/capabilities
    GET v3/profile/{userId}
    DELETE,GET,PUT v3/profile/{userId}/{keyName}
  `)
  ) unstable_features['uk.tcpip.msc4133.stable'] = true;
  if (
    !config().encryption.allowunencryptedcreation && local('POST v3/createRoom')
  ) {
    for (const preset of ['public', 'private', 'trusted_private']) {
      unstable_features['io.element.e2ee_forced.' + preset] = true;
    }
  }
  return { versions, unstable_features };
}
