// Render first; publish the tenant-owned successor and inbox effects together.
import type { Tenant, TenantTx } from '#engine/tenant/index.ts';
import { publishClientSync } from '#engine/client/sync-publication.ts';
import { formatPosition } from '#engine/client/tokens.ts';
import type { DeviceIdentity } from '#engine/tenant/devices.ts';
import type { PositionLease } from '#engine/tenant/sliding-sync.ts';
import type { PortableTokenPayload } from '#engine/tenant/portable-tokens.ts';
import type { Extensions } from './types.ts';
import { config } from '#engine/config.ts';

type Json = Record<string, unknown>;

export async function publishSlidingResponse(input: {
  tenant: Tenant;
  domain: string;
  device: DeviceIdentity;
  session?: string;
  portableToken?: PortableTokenPayload;
  lease: PositionLease;
  connection?: string;
  state: Json;
  response: Json & { extensions?: Json };
  toDevice?: Extensions['to_device'];
  signal?: AbortSignal;
  retire?: (tx: TenantTx) => Promise<void>;
}): Promise<Json> {
  const { tenant, domain, device, lease, state, response, toDevice, signal } =
    input;
  signal?.throwIfAborted();
  // An empty roaming page has no receipt authority and needs no peer window.
  const emptyRoamingPage = toDevice?.enabled && toDevice.limit === 0 &&
    tenant.roamingInbox?.selects(device);
  const inbox = toDevice?.enabled && !emptyRoamingPage
    ? await tenant.roamingInbox?.(device, signal)
    : null;
  return await publishClientSync(
    { tenant },
    {
      localpart: device.localpart,
      device,
      session: input.session,
      portableToken: input.portableToken,
    },
    signal,
    async (tx, privateStreams) => {
      signal?.throwIfAborted();
      const extensions = { ...response.extensions };
      if (toDevice?.enabled && inbox) {
        const connection = input.connection ?? lease.connection;
        const page = await tx.toDevice.deliverRoaming(
          device,
          inbox,
          toDevice.since === null
            ? null
            : { kind: 'sliding', connection, token: toDevice.since },
          toDevice.limit,
          (_cut, nonce) => {
            const value = formatPosition(domain, nonce);
            return {
              value,
              receipt: { kind: 'sliding', connection, token: value },
            };
          },
        );
        extensions.to_device = { next_batch: page.next, events: page.events };
      } else if (toDevice?.enabled && privateStreams && !emptyRoamingPage) {
        // Neither a top-level pos nor a different connection's receipt can
        // acknowledge this inbox. Lease rejection below rolls back both effects.
        await tx.toDevice.acknowledgeSliding(
          device,
          lease.connection,
          toDevice.since,
        );
        signal?.throwIfAborted();
        const page = await tx.toDevice.deliverSliding(
          device,
          lease.connection,
          toDevice.limit,
          config().e2ee,
          domain,
        );
        extensions.to_device = {
          next_batch: page.nextBatch,
          events: page.events,
        };
      } else if (toDevice?.enabled) {
        // Empty roaming pages and unselected replicas issue no inbox proof.
        extensions.to_device = {
          next_batch: formatPosition(domain, crypto.randomUUID()),
          events: [],
        };
      }
      signal?.throwIfAborted();
      const pos = await tx.slidingSync.commit(
        device,
        lease,
        state,
        undefined,
        domain,
      );
      await input.retire?.(tx);
      // Abort during the final native operations must still roll back the
      // successor, acknowledgment and delivery proof before returning any body.
      signal?.throwIfAborted();
      return { ...response, pos, extensions };
    },
  );
}
