// Public, cumulative API labels approved after the v1.16 source audit.
// MATRIX-VERSIONS.md and versions-checklist.test.ts guard routes/contracts;
// the known-red Complement baseline is not itself an advertising criterion.
// The three Element creation-policy flags describe the configured presets.
import { config } from '#engine/config.ts';
import { rtcTransports } from '#engine/matrixrtc.ts';
import { delayedEventsEnabled } from '#engine/delayed-events.ts';
import type {
  ClientVersions,
  MatrixDiscovery,
} from '#engine/facade/versions.ts';
import type { Context, PathfinderRequest } from '@pathfinder/pathfinder';
// deno-lint-ignore require-await
export default async function (
  _request?: PathfinderRequest,
  context?: Context,
): Promise<ClientVersions> {
  const app = context?.app as (Context['app'] & MatrixDiscovery) | undefined;
  const supplied = app?.facadeVersions;
  if (supplied) return supplied;
  return {
    versions: [
      'v1.1',
      'v1.2',
      'v1.3',
      'v1.4',
      'v1.5',
      'v1.6',
      'v1.7',
      'v1.8',
      'v1.9',
      'v1.10',
      'v1.11',
      'v1.12',
      'v1.13',
      'v1.14',
      'v1.15',
      'v1.16',
    ],
    unstable_features: {
      'org.matrix.simplified_msc3575': true,
      'org.matrix.msc4143': rtcTransports().length !== 0,
      'org.matrix.msc4140': delayedEventsEnabled(),
      'org.matrix.msc4354': true,
      'uk.tcpip.msc4133.stable': true,
      'io.element.e2ee_forced.public': !config().encryption
        .allowunencryptedcreation,
      'io.element.e2ee_forced.private': !config().encryption
        .allowunencryptedcreation,
      'io.element.e2ee_forced.trusted_private': !config().encryption
        .allowunencryptedcreation,
    },
  };
}
