import type { SessionIngress } from './session-ingress.ts';
import type { DeviceIdentity } from '#engine/tenant/devices.ts';
import type { TenantTx } from '#engine/tenant/index.ts';
import { liveAccess } from '#engine/tenant/auth.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { StoragePressureError } from '#engine/store/pressure.ts';
import { withAccountAuthClock } from '#engine/tenant/auth-clock.ts';
import type { Json, KeyLimits } from '#engine/tenant/e2ee.ts';
import { encodeStreamToken, type StreamToken } from './tokens.ts';
import type { InboxReceipt } from '#engine/tenant/roaming-inbox.ts';
import type { PortableTokenPayload } from '#engine/tenant/portable-tokens.ts';

type SyncIdentity = {
  localpart: string;
  device: DeviceIdentity | null;
  session?: string;
  portableToken?: PortableTokenPayload;
};
export async function acknowledgeOnRoomReset(
  owner: Pick<SessionIngress, 'tenant'>,
  device: DeviceIdentity | null,
  session: string | undefined,
  signal: AbortSignal | undefined,
  receipt: InboxReceipt | null,
  portableToken?: PortableTokenPayload,
) {
  if (!receipt || !device || !owner.tenant.roamingInbox) return;
  try {
    const window = await owner.tenant.roamingInbox(device, signal);
    if (window) {
      await publishClientSync(
        owner,
        { localpart: device.localpart, device, session, portableToken },
        signal,
        function acknowledge(tx) {
          return tx.toDevice.acknowledgeRoaming(device, window, receipt);
        },
      );
    }
  } catch (error) {
    // Room position is already invalid. An unavailable inbox cut must not
    // mask the reset or authorize any consumption of the portable receipt.
    if (
      !(error instanceof StoragePressureError ||
        error instanceof MatrixError && error.status === 503 &&
          error.errcode === 'M_UNAVAILABLE')
    ) throw error;
  }
}

export function classicInboxReceipt(
  token: StreamToken | null,
): InboxReceipt | null {
  return token?.inboxReceipt === undefined ? null : {
    kind: 'ordinary',
    token: encodeStreamToken(token),
  };
}

/** Read-only rendering has no publication authority. Recheck the exact
 * authenticated device and session in the attempt that commits the response.
 * The short native writer cut excludes concurrent revocation while we commit;
 * a concurrent MVCC read followed by an unrelated inbox write is insufficient. */
export function publishClientSync<T>(
  owner: Pick<SessionIngress, 'tenant'>,
  identity: SyncIdentity,
  signal: AbortSignal | undefined,
  publish: (tx: TenantTx, privateStreams: boolean) => Promise<T>,
): Promise<T> {
  const { localpart, device, session } = identity;
  return withAccountAuthClock((clock) =>
    owner.tenant.tx(async function publishInTenant(tx) {
      signal?.throwIfAborted();
      clock.settled = undefined;
      clock.required = false;
      if (session !== undefined) {
        const row = await liveAccess(
          tx,
          owner.tenant.serverName,
          session,
          clock,
          identity.portableToken,
        );
        if (
          row === null || row.localpart !== localpart ||
          row.device_id !== (device?.deviceId ?? null) ||
          (device !== null && row.generation !== device.generation)
        ) {
          throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'sync session revoked');
        }
      }
      // The clock owner may retry its own refused write. Publication and
      // commit failures belong to the sync effect's transaction policy.
      clock.required = true;
      const scope = device === null ? null : await tx.syncDevice(device);
      return await publish(tx, scope?.privateStreams ?? false);
    }, {
      signal,
      mode: 'immediate',
      session: session === undefined
        ? undefined
        : { hash: session, refresh: false },
    })
  );
}

export type ClassicDelivery = {
  events: Json[];
  token: StreamToken;
  pools: Pick<
    Awaited<ReturnType<TenantTx['e2ee']['status']>>,
    'counts' | 'unused'
  >;
};

export function emptySyncDelivery(token: StreamToken): ClassicDelivery {
  return { events: [], token, pools: { counts: {}, unused: [] } };
}

const classicEffects = ['ack', 'delivery', 'retirement'] as const;
type ClassicEffect = typeof classicEffects[number];

async function classicInboxWindow(
  owner: Pick<SessionIngress, 'tenant'>,
  device: DeviceIdentity | null,
  signal?: AbortSignal,
) {
  if (!device) return null;
  try {
    return await owner.tenant.roamingInbox?.(device, signal) ?? null;
  } catch (error) {
    if (!(error instanceof StoragePressureError)) throw error;
    signal?.throwIfAborted();
    // The request is required for a roaming page. Keep the room response
    // readable without falling back to a legacy, independently issued page.
    return false;
  }
}

/** Retry only after the entire refused attempt rolls back. A response may
 * defer bookkeeping, but must never disclose an inbox page without its proof. */
export async function publishClassicSync(
  owner: Pick<SessionIngress, 'tenant'>,
  identity: SyncIdentity,
  token: StreamToken,
  receipt: StreamToken | null,
  limits: KeyLimits,
  retire: (tx: TenantTx) => Promise<void>,
  signal?: AbortSignal,
) {
  const { device } = identity;
  const window = await classicInboxWindow(owner, device, signal);
  const deferred = new Set<ClassicEffect>();
  for (;;) {
    let effect: ClassicEffect | 'commit' | undefined;
    try {
      return await publishClientSync(
        owner,
        identity,
        signal,
        async function publish(tx, privateStreams) {
          effect = undefined;
          let delivery = emptySyncDelivery(token);
          if (device !== null) {
            const { counts, unused, seq } = await tx.e2ee.syncStatus(
              device,
              privateStreams,
            );
            const pools = { counts, unused: unused ?? [] };
            const keyed = { ...token, kSeq: seq };
            if (window) {
              effect = 'delivery';
              if (deferred.has('delivery')) {
                delivery = { events: [], token: keyed, pools };
              } else {
                const page = await tx.toDevice.deliverRoaming(
                  device,
                  window,
                  classicInboxReceipt(receipt),
                  100,
                  function mintClassicInboxToken(mSeq, nonce) {
                    const value = {
                      ...keyed,
                      mSeq,
                      inboxReceipt: nonce.replaceAll('-', ''),
                    };
                    return {
                      value,
                      receipt: {
                        kind: 'ordinary',
                        token: encodeStreamToken(value),
                      },
                    };
                  },
                );
                delivery = { events: page.events, token: page.next, pools };
              }
              effect = undefined;
            } else if (window === null && privateStreams) {
              if (!deferred.has('ack')) {
                effect = 'ack';
                await tx.toDevice.acknowledge(device, receipt);
              }
              effect = 'delivery';
              delivery = {
                ...await tx.toDevice.deliver(
                  device,
                  keyed,
                  limits,
                  deferred.has('delivery') ? 0 : undefined,
                ),
                pools,
              };
              effect = undefined;
            } else {
              delivery = {
                events: [],
                token: keyed,
                pools,
              };
            }
          }
          if (!deferred.has('retirement')) {
            effect = 'retirement';
            await retire(tx);
            effect = undefined;
          }
          effect = 'commit';
          return delivery;
        },
      );
    } catch (error) {
      if (!(error instanceof StoragePressureError)) throw error;
      signal?.throwIfAborted();
      if (effect === 'commit' && deferred.size !== classicEffects.length) {
        // Native commit refusal does not identify one particular statement.
        for (const step of classicEffects) deferred.add(step);
      } else if (
        effect !== undefined && effect !== 'commit' && !deferred.has(effect)
      ) {
        deferred.add(effect);
      } else {
        throw error;
      }
    }
  }
}
