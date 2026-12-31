// api/engine/tenant/index.ts — the typed tenant handle: one tenant file,
// holding the tenant's identity (generate-once ed25519 keypair, never
// silently rotated), the native server name derived from the key, and the
// event signer (stage 3b's Signer). One transaction per tx() call, every
// data operation exposed inside it under its module's short name. The
// store must have been opened with the tenant schema provider (R14).
import { publishAuthorityAtCommit } from '#engine/facade/authority-publication.ts';
import { savedPeerRoster } from '#engine/facade/control.ts';
import type { Store } from '#engine/store/index.ts';
import type { CapturedOwner } from '#engine/store/inspect.ts';
import type { Conn } from '#engine/store/db.ts';
import { syncStreamHeads } from '#engine/tenant/streams.ts';
import type { Signer } from '#engine/room/signer.ts';
import type { Pdu } from '#engine/pdu.ts';
import { MatrixError } from '#engine/matrix-error.ts';
import { duplicateClientTransactions } from './roaming-devices.ts';
import { tenantSchema } from '#engine/tenant/schema.ts';
import * as accountdata from '#engine/tenant/accountdata.ts';
import * as auth from '#engine/tenant/auth.ts';
import {
  confirmRoamingAccess,
  type PreparedRoamingAccess,
  type RoamingAccessAuthority,
  roamingAccessByHash,
} from './roaming-access.ts';
import type {
  AuthIntent,
  IngressAuthority,
  SessionAttempt,
} from '#engine/tenant/ingress.ts';
import {
  assertDeviceOwner,
  ownsDeviceRow,
  recordLogoutBarrier,
  requireSessionAuthority,
  siblingDevice,
  tenantAuthority,
  tenantAuthorityPeers,
} from '#engine/tenant/session-authority.ts';
import {
  type PortableTokenService,
  signPortableToken,
  verifyPortableToken,
} from '#engine/tenant/portable-tokens.ts';
import * as devices from '#engine/tenant/devices.ts';
import * as e2ee from '#engine/tenant/e2ee.ts';
import * as crossSigning from '#engine/tenant/cross-signing.ts';
import * as keySignatures from '#engine/tenant/key-signatures.ts';
import * as keyBackup from '#engine/tenant/key-backup.ts';
import {
  remoteTargetMaterial,
  signatureSigner,
  signatureView,
} from '#engine/tenant/signature-view.ts';
import type { SigningUpload } from '#engine/e2ee-signing.ts';
import { config } from '#engine/config.ts';
import * as todevice from '#engine/tenant/todevice.ts';
import type { StreamToken } from '#engine/client/tokens.ts';
import {
  pendingTenantProjection,
  recordTenantProjection,
  rememberTenantProjection,
  tenantChangesCommitted,
} from '#engine/tenant/hooks.ts';
import * as filters from '#engine/tenant/filters.ts';
import {
  commitLinkApplication,
  type LinkApplicationIdentity,
} from '#engine/tenant/link-applications.ts';
import * as media from '#engine/tenant/media.ts';
import * as pushers from '#engine/tenant/pushers.ts';
import * as pushrules from '#engine/tenant/pushrules.ts';
import { capturePublicationPolicies } from '#engine/tenant/push-policy.ts';
import * as txns from '#engine/tenant/txns.ts';
import * as completion from '#engine/tenant/completion.ts';
import type { CompletionTarget } from '#engine/room/completion.ts';
import * as delayedEvents from '#engine/tenant/delayed-events.ts';
import * as uia from '#engine/tenant/uia.ts';
import * as slidingSync from '#engine/tenant/sliding-sync.ts';
import * as users from '#engine/tenant/users.ts';
import * as openid from '#engine/tenant/openid.ts';
import * as loginTokens from '#engine/tenant/login-tokens.ts';
import * as profiles from '#engine/tenant/profiles.ts';
import * as profileFanout from '#engine/tenant/profile-fanout.ts';
import * as conflicts from '#engine/tenant/conflicts.ts';
import * as erasure from '#engine/tenant/erasure.ts';
import * as publicReplica from '#engine/tenant/public-replica.ts';
import type { ErasureCut } from '#engine/room/state.ts';
import { writeCertificate } from '#engine/tenant/certificate.ts';
import {
  type DomainBinding,
  requireAccountSelection,
  requireDomainControl,
} from '#engine/facade/domain-control.ts';
import { matchDomainFact } from '#engine/facade/registers.ts';
import {
  b32encode,
  b64decode,
  b64encodeStd,
  exportPrivateKeyPkcs8,
  exportPublicKeyRaw,
  generateSigningKeypair,
  importPrivateKeyFromPkcs8,
  importPublicKeyFromRaw,
  matrixBase64,
  sha256bytes,
} from '#engine/signing-primitives.js';

export { tenantSchema };
export type { AccountDataRow } from '#engine/tenant/accountdata.ts';
export type { DeviceRow } from '#engine/tenant/devices.ts';
export type { MediaMeta, MediaRow } from '#engine/tenant/media.ts';
export type { PusherInput, PusherRow } from '#engine/tenant/pushers.ts';
export type { PushRule, RuleRow } from '#engine/tenant/pushrules.ts';
export type { ProfileRow } from '#engine/tenant/users.ts';
export type { UiaSession } from '#engine/tenant/uia.ts';

// Native server name: the tenant key as lowercase unpadded base32, one
// DNS label (52 chars for ed25519) — as in doltgres:api/engine/tenant.ts.
export function nativeNameFor(pubRaw: Uint8Array): string {
  return b32encode(pubRaw).replace(/=+$/, '').toLowerCase();
}

export async function signingKeyVersionFor(
  pubRaw: Uint8Array,
): Promise<string> {
  // Matrix key versions allow only [a-zA-Z0-9_]. Twelve hex digits retain
  // 48 bits of the key fingerprint without the '-' in base64url.
  const hash = await sha256bytes(pubRaw);
  return Array.from(
    hash.slice(0, 6),
    (byte) => byte.toString(16).padStart(2, '0'),
  )
    .join('');
}

type TenantTransactionOptions = {
  readOnly?: true;
  signal?: AbortSignal;
  session?: SessionAttempt;
  mode?: 'immediate';
};

export type Tenant = {
  readonly roamingInbox?: import('./roaming-inbox.ts').InboxAdmission;
  readonly ingress?: IngressAuthority;
  // The server name the tenant file was opened with.
  readonly serverName: string;
  // The key-derived native name (base32 of the public key).
  readonly nativeName: string;
  // The full key id ('ed25519:…'), used verbatim as the signatures key.
  readonly keyId: string;
  // The public key, standard base64 unpadded.
  readonly publicB64: string;
  // Multi-facade issuers are prepared outside the atomic session mutation;
  // verification happens before its per-attempt authority checks.
  readonly portableTokens?: PortableTokenService;
  // The real event signer (stage 3b) from the tenant key.
  signer(author?: import('./roaming-room-admission.ts').RoomAuthor): Signer;
  requireTransactionCut?(device: devices.DeviceIdentity): Promise<void>;
  roamingDuplicateTransactions?(pairing: string): Promise<number>;
  writeFederationCert(
    certPath: string,
    keyPath: string,
  ): ReturnType<typeof writeCertificate>;
  tx<T>(
    fn: (tenant: TenantTx) => Promise<T>,
    options?: TenantTransactionOptions,
  ): Promise<T>;
  commitReplicaApplication<T>(
    peer: string,
    record: LinkApplicationIdentity,
    apply: (tenant: TenantTx) => Promise<T>,
  ): Promise<void>;
};

type IdentityRow = {
  server_name: string;
  native_name: string;
  pubkey_b64: string;
  privkey_enc: string;
  key_id: string;
};

function bind(
  conn: Conn,
  serverName: string,
  changed: () => void = () => {},
  projectionChanged: () => void = () => {},
  ingress?: import('./ingress.ts').PreparedIngressAuthority,
  roaming?: PreparedRoamingAccess,
  publishRoamingAuthority?: () => Promise<void>,
  inbox?: import('./roaming-inbox.ts').InboxAdmission,
) {
  const authorize = async (intent: AuthIntent) => {
    await ingress?.check(conn, intent);
    if (intent.kind === 'session') {
      await requireSessionAuthority(
        conn,
        intent.hash,
        intent.refresh,
        ingress?.sessionRetirement,
        intent.portableToken,
      );
    }
  };
  const syncDevice = async (d: devices.DeviceIdentity) => {
    const row = await devices.deviceById(conn, d.deviceId, d.localpart);
    if (row?.generation !== d.generation) {
      throw new MatrixError(401, 'M_UNKNOWN_TOKEN', 'device no longer exists');
    }
    // Only the negotiated exact peer incarnation can sync or send to-device
    // at this ingress. The inbox and allocated pools have separate owners.
    const replica =
      await roaming?.reuseDevice?.(conn, d.localpart, d.deviceId) ||
      await siblingDevice(conn, d.localpart, d.deviceId, d.generation);
    if (!replica) await assertDeviceOwner(conn, d.localpart, d.deviceId);
    return { privateStreams: !replica };
  };
  const admittedDelay = async (id: string) => {
    const event = await delayedEvents.get(conn, id);
    if (event) {
      await authorize({
        kind: 'domain',
        localpart: event.localpart,
        feature: 'schedules',
      });
    }
    return event;
  };
  const mutation = async <T>(operation: () => Promise<T>): Promise<T> => {
    const before = conn.writes;
    const value = await operation();
    // The owner may have returned an existing result or found nothing to do.
    // Empty work must not compete with reconciliation on projection_revision.
    if (conn.writes !== before) projectionChanged();
    return value;
  };
  return {
    admit: (check: import('#engine/store/commit.ts').CommitCheck) =>
      conn.admit(check),
    ingress: { check: authorize },
    roaming: {
      reuseDevice: (localpart: string, deviceId: string) =>
        roaming?.reuseDevice?.(conn, localpart, deviceId),
      stage: (localpart: string) => roaming?.stage?.(conn, localpart),
      seal: (localpart: string, digest: string) =>
        roaming?.seal?.(conn, localpart, digest),
    },
    domains: {
      match: (operation: Parameters<typeof matchDomainFact>[1]) =>
        matchDomainFact(conn, operation),
      authorize: async (
        view: DomainBinding,
        selected?: { pairing: string; revision: number },
      ) => {
        await requireDomainControl(conn, view);
        if (!selected) return;
        await requireAccountSelection(conn, {
          localpart: view.localpart,
          pairing: selected.pairing,
          grantRevision: selected.revision,
        });
      },
    },
    publicReplica: {
      users: () => publicReplica.publicUsers(conn),
      inventory: () => publicReplica.publicInventory(conn),
      export: (localpart: string, server: string) =>
        publicReplica.exportPublicUser(conn, localpart, server),
      install: (raw: unknown, server: string) =>
        publicReplica.installPublicUser(conn, raw, server),
    },
    streams: { heads: () => syncStreamHeads(conn) },
    conflicts: {
      inspect: (selector: conflicts.ConflictSelector) =>
        conflicts.inspectConflicts(conn, selector),
      export: (selector: conflicts.ConflictSelector, operationId: string) =>
        conflicts.exportConflict(conn, selector, operationId),
    },
    keyBackup: {
      cutProjected: function cutProjected(
        operation: import('#engine/facade/registers.ts').RegisterOperation,
      ) {
        return keyBackup.backupCutProjected(conn, operation);
      },
      deferCut: function deferCut(
        operation: import('#engine/facade/registers.ts').RegisterOperation,
        peer: string,
        record: import('#engine/facade/protocol.ts').LinkRecord,
      ) {
        return keyBackup.deferBackupCut(conn, operation, peer, record);
      },
      clear: (localpart: string) => keyBackup.clearBackup(conn, localpart),
      operations: (localpart: string, legacyOnly = false) =>
        keyBackup.backupOperations(conn, localpart, legacyOnly),
      deltaPage: (localpart: string, after: number) =>
        keyBackup.backupDeltaPage(conn, localpart, after),
      import: (
        operation: import('#engine/facade/registers.ts').RegisterOperation,
        history?: import('#engine/facade/domain-control.ts').DomainHistoryProof,
      ) => keyBackup.importBackup(conn, operation, history),
      restore: async (localpart: string, version: string, room?: string) => {
        await authorize({ kind: 'domain-read', localpart, feature: 'backups' });
        return await keyBackup.captureBackupRestore(
          conn,
          localpart,
          version,
          room,
        );
      },
      version: async (
        localpart: string,
        action: keyBackup.Action,
        version?: string,
        input?: unknown,
      ) => {
        if (action === 'get') {
          await authorize({
            kind: 'domain-read',
            localpart,
            feature: 'backups',
          });
        }
        return await keyBackup.backupVersion(
          conn,
          localpart,
          action,
          version,
          input,
          config().e2ee,
        );
      },
      keys: async (
        localpart: string,
        action: keyBackup.Action,
        version: string | null,
        room?: string,
        session?: string,
        input?: unknown,
      ) => {
        if (action === 'get' || action === 'put') {
          await authorize({
            kind: action === 'put' ? 'domain' : 'domain-read',
            localpart,
            feature: 'backups',
          });
        }
        return await keyBackup.backupKeys(
          conn,
          localpart,
          action,
          version,
          room,
          session,
          input,
          config().e2ee,
        );
      },
    },
    keySignatures: {
      basis: async (localpart: string) => {
        const state = await crossSigning.signingState(conn, localpart);
        const signer = state.user_signing &&
          await signatureSigner(conn, localpart, state.user_signing.id);
        return signer ? { [signer.key]: signer.basis } : {};
      },
      remoteView: (
        key: e2ee.Json,
        user: string,
        id: string,
        requester: string,
        revision: number,
      ) =>
        signatureView(
          conn,
          key,
          user,
          id,
          requester,
          remoteTargetMaterial(key, revision),
        ),
      upload: (
        localpart: string,
        user: string,
        targets: keySignatures.SignatureTarget[],
      ) =>
        mutation(
          () =>
            keySignatures.uploadSignatures(
              conn,
              localpart,
              user,
              targets,
              config().e2ee,
              config().federation.bulkmaxbytes,
            ),
        ),
    },
    crossSigning: {
      clear: (localpart: string, user: string) =>
        mutation(
          () =>
            crossSigning.clearSigningKeys(
              conn,
              localpart,
              user,
              config().federation.bulkmaxbytes,
            ),
        ),
      state: (localpart: string) => crossSigning.signingState(conn, localpart),
      views: (localpart: string, user: string, requester: string) =>
        crossSigning.signingViews(conn, localpart, user, requester),
      upload: (
        localpart: string,
        user: string,
        input: SigningUpload,
        basis: string,
        authenticated: boolean,
      ) =>
        mutation(
          () =>
            crossSigning.uploadSigningKeys(
              conn,
              localpart,
              user,
              input,
              basis,
              authenticated,
              config().federation.bulkmaxbytes,
            ),
        ),
    },
    slidingSync: {
      begin: (
        d: devices.DeviceIdentity,
        name: string,
        position: string | null,
        now = Date.now(),
      ) =>
        syncDevice(d).then(() =>
          slidingSync.beginPosition(
            conn,
            d,
            name,
            position,
            config().slidingsync,
            now,
          )
        ),
      commit: (
        d: devices.DeviceIdentity,
        lease: slidingSync.PositionLease,
        state: Record<string, unknown>,
        now = Date.now(),
        domain?: string,
      ) =>
        syncDevice(d).then(() =>
          slidingSync.commitPosition(
            conn,
            d,
            lease,
            state,
            config().slidingsync,
            now,
            domain,
          )
        ),
      prune: (now = Date.now()) => slidingSync.prunePositions(conn, now),
    },
    syncDevice,
    toDevice: {
      acknowledgeRoaming: (
        d: devices.DeviceIdentity,
        window: import('./roaming-inbox.ts').InboxWindow,
        receipt: import('./roaming-inbox.ts').InboxReceipt,
      ) => todevice.confirmRoamingReceipt(conn, d, window, receipt),
      deliverRoaming: <T>(
        d: devices.DeviceIdentity,
        window: import('./roaming-inbox.ts').InboxWindow,
        receipt: import('./roaming-inbox.ts').InboxReceipt | null,
        take: number,
        token: (
          cut: number,
          nonce: string,
        ) => { value: T; receipt: import('./roaming-inbox.ts').InboxReceipt },
      ) =>
        mutation(() =>
          todevice.deliverRoaming(
            conn,
            d,
            window,
            receipt,
            serverName,
            config().e2ee,
            take,
            token,
          )
        ),
      send: (
        d: devices.DeviceIdentity,
        server: string,
        type: string,
        txn: string,
        source: string,
        messages: todevice.Message[],
        limits: e2ee.KeyLimits,
        delivery: todevice.DeliveryPolicy,
      ) =>
        mutation(
          () =>
            todevice.sendMessages(
              conn,
              d,
              server,
              type,
              txn,
              source,
              messages,
              limits,
              delivery,
              async () => {
                await syncDevice(d);
              },
            ),
        ),
      receive: (
        origin: string,
        id: string,
        sender: string,
        type: string,
        server: string,
        messages: todevice.Message[],
        limits: e2ee.KeyLimits,
        policy?: 'legacy',
      ) =>
        mutation(
          () =>
            todevice.receiveMessages(
              conn,
              origin,
              id,
              sender,
              type,
              server,
              messages,
              limits,
              policy,
            ),
        ),
      acknowledge: (d: devices.DeviceIdentity, since: StreamToken | null) =>
        todevice.acknowledge(conn, d, since, projectionChanged),
      acknowledgeSliding: (
        d: devices.DeviceIdentity,
        connection: string,
        since: string | null,
      ) =>
        todevice.acknowledgeSliding(
          conn,
          d,
          connection,
          since,
          projectionChanged,
        ),
      deliverSliding: (
        d: devices.DeviceIdentity,
        connection: string,
        limit: number,
        limits: e2ee.KeyLimits,
        domain?: string,
      ) => todevice.deliverSliding(conn, d, connection, limit, limits, domain),
      deliver: (
        d: devices.DeviceIdentity,
        token: StreamToken,
        limits: e2ee.KeyLimits,
        limit?: number,
      ) => todevice.deliverMessages(conn, d, token, limits, limit),
      pending: (d: devices.DeviceIdentity, since?: StreamToken | null) =>
        todevice.pendingMessages(conn, d, since),
      pendingSliding: (
        d: devices.DeviceIdentity,
        connection: string,
        since: string | null,
        limit: number,
      ) => todevice.pendingSliding(conn, d, connection, since, limit),
      async pendingSyncInbox(
        d: devices.DeviceIdentity,
        receipt: import('./roaming-inbox.ts').InboxReceipt | null,
        legacy: () => Promise<boolean>,
      ) {
        const scope = await inbox?.inspect(conn, d);
        if (scope === false) return false;
        if (!scope) return await legacy();
        return await todevice.pendingRoamingMessages(
          conn,
          d,
          scope,
          receipt,
          serverName,
        );
      },
      head: () => todevice.inboxHead(conn),
    },
    e2ee: {
      upload: (device: devices.DeviceIdentity, input: e2ee.Upload) =>
        mutation(async () => {
          if (
            input.device !== null &&
            await roaming?.editDevice?.(conn, device, {
              keys: JSON.parse(input.device),
            })
          ) {
            if (input.otks.length || input.fallbacks.length) {
              return await e2ee.uploadKeys(conn, device, {
                ...input,
                device: null,
              });
            }
            return await ownsDeviceRow(
                conn,
                device.localpart,
                device.deviceId,
                device.generation,
              )
              ? (await e2ee.keyStatus(conn, device)).counts
              : {};
          }
          return await e2ee.uploadKeys(conn, device, input);
        }),
      query: (
        localpart: string,
        ids: string[],
        requester: string,
        owner: string,
        maxKeys: number,
      ) => e2ee.queryKeys(conn, localpart, ids, requester, owner, maxKeys),
      claim: (localpart: string, id: string, algorithm: string) =>
        mutation(() => e2ee.claimKey(conn, localpart, id, algorithm)),
      status: (device: devices.DeviceIdentity) => e2ee.keyStatus(conn, device),
      syncStatus: (device: devices.DeviceIdentity, owned: boolean) =>
        e2ee.syncKeyStatus(conn, device, owned),
      snapshot: (localpart: string, owner: string, limits: e2ee.KeyLimits) =>
        e2ee.deviceSnapshot(conn, localpart, owner, limits),
      coversDevicePublication: (
        localpart: string,
        owner: string,
        cut: number,
      ) => e2ee.coversDevicePublication(conn, localpart, owner, cut),
      replacementDeviceCut: (
        localpart: string,
        owner: string,
        ids: readonly number[],
      ) => e2ee.replacementDeviceCut(conn, localpart, owner, ids),
      deviceCutPublications: (
        localpart: string,
        cut: { streamId: number; through: number },
        ids: readonly number[],
      ) => e2ee.deviceCutPublications(conn, localpart, cut, ids),
    },
    erasure: {
      mark: (localpart: string, cuts: Record<string, ErasureCut>) =>
        mutation(() => erasure.markErased(conn, localpart, cuts)),
      get: (localpart: string, roomId: string) =>
        erasure.erasureRow(conn, localpart, roomId),
    },
    profiles: {
      fanout: {
        list: (localpart?: string) =>
          profileFanout.profileFanouts(conn, localpart),
        discover: (
          work: profileFanout.ProfileFanout,
          rooms: readonly string[],
        ) => profileFanout.discoverProfileRooms(conn, work, rooms),
        rooms: (work: profileFanout.ProfileFanout) =>
          profileFanout.profileRoomResults(conn, work),
        submission: (work: profileFanout.ProfileFanout, room: string) =>
          profileFanout.profileSubmission(conn, work, room),
        prepare: (
          work: profileFanout.ProfileFanout,
          room: string,
          pdu: import('#engine/pdu.ts').Pdu,
        ) => profileFanout.prepareProfileSubmission(conn, work, room, pdu),
        finish: (
          work: profileFanout.ProfileFanout,
          room: string,
          eventId: string | null,
          accepted: boolean | null,
        ) =>
          profileFanout.finishProfileSubmission(
            conn,
            work,
            room,
            eventId,
            accepted,
          ),
      },
      get: (localpart: string) => profiles.profileRow(conn, localpart),
      operations: (localpart: string) =>
        profiles.profileOperations(conn, localpart),
      import: async (
        operation: import('#engine/facade/registers.ts').RegisterOperation,
        history?: import('#engine/facade/domain-control.ts').DomainHistoryProof,
      ) => {
        if (await profiles.importProfile(conn, operation, history)) {
          projectionChanged();
        }
      },
      set: (localpart: string, key: string, value: unknown) =>
        mutation(() => profiles.setProfileRow(conn, localpart, key, value)),
      clear: (localpart: string) =>
        mutation(() => profiles.clearProfileRows(conn, localpart)),
    },
    users: {
      deactivate: (
        localpart: string,
        server: string,
        cuts?: Record<string, ErasureCut>,
      ) =>
        mutation(() => users.deactivateUserRows(conn, server, localpart, cuts)),
      exists: (localpart: string) => users.userExists(conn, localpart),
      insert: (localpart: string, displayName: string) =>
        mutation(() => users.insertUser(conn, localpart, displayName)),
      byLocalpart: (localpart: string) =>
        users.userByLocalpart(conn, localpart),
      summary: (localpart: string) => users.userSummary(conn, localpart),
      summaryPage: (options: users.UserSummaryPageOptions) =>
        users.userSummaryPage(conn, serverName, options),
      setDisplayName: (localpart: string, name: string | null) =>
        mutation(() => users.setUserDisplayName(conn, localpart, name)),
      setAvatarUrl: (localpart: string, url: string | null) =>
        mutation(() => users.setUserAvatarUrl(conn, localpart, url)),
      markDeactivated: (localpart: string) =>
        mutation(() => users.markDeactivated(conn, localpart)),
    },
    credentials: {
      clear: (localpart: string) => users.clearCredential(conn, localpart),
      set: (localpart: string, phc: string) =>
        users.setCredential(conn, localpart, phc),
      hash: (localpart: string) => users.credentialHash(conn, localpart),
    },
    devices: {
      upsert: (
        deviceId: string,
        localpart: string,
        displayName: string | null,
      ) =>
        (async () => {
          await authorize({ kind: 'device', localpart, deviceId });
          await mutation(
            () =>
              devices.upsertDeviceRow(conn, deviceId, localpart, displayName),
          );
        })(),
      byId: (deviceId: string, localpart: string) =>
        devices.deviceById(conn, deviceId, localpart),
      exists: (deviceId: string, localpart: string) =>
        devices.deviceExists(conn, deviceId, localpart),
      ofUser: (localpart: string) => devices.devicesOfUser(conn, localpart),
      metadata: async (localpart: string) => {
        await authorize({ kind: 'account', localpart });
        return await devices.deviceMetadata(conn, localpart);
      },
      rename: async (
        deviceId: string,
        localpart: string,
        displayName?: string,
      ) => {
        await authorize({ kind: 'device', localpart, deviceId });
        const row = displayName !== undefined && roaming?.editDevice
          ? await devices.deviceById(conn, deviceId, localpart)
          : null;
        return await mutation(
          async () =>
            row &&
              await roaming?.editDevice?.(conn, {
                deviceId,
                localpart,
                generation: row.generation,
              }, { name: displayName! })
              ? true
              : await devices.renameDevice(
                conn,
                deviceId,
                localpart,
                displayName,
              ),
        );
      },
      delete: (deviceId: string, localpart: string) =>
        mutation(() => devices.deleteDevice(conn, deviceId, localpart)),
      deleteForUser: (localpart: string) =>
        mutation(() => devices.deleteDevicesOfUser(conn, localpart)),
    },
    tokens: {
      deleteOthers: (localpart: string, keepHash: string | null) =>
        auth.deleteOtherTokens(conn, localpart, keepHash),
      barrier: (localpart: string) => recordLogoutBarrier(conn, localpart),
      insert: (
        hash: string,
        localpart: string,
        deviceId: string | null,
        expiresMs: number | null,
        reusedIncarnation?: string,
      ) =>
        (async () => {
          await authorize(
            deviceId === null
              ? { kind: 'account', localpart }
              : { kind: 'device', localpart, deviceId },
          );
          await auth.insertAccessToken(
            conn,
            hash,
            localpart,
            deviceId,
            expiresMs,
            reusedIncarnation,
          );
        })(),
      byHash: (hash: string) => auth.accessTokenByHash(conn, hash),
      portableByHash: (
        hash: string,
        claims: import('./portable-tokens.ts').PortableTokenPayload,
      ) => auth.portableAccessTokenByHash(conn, hash, claims),
      roamingByHash: async (hash: string) => {
        if (!roaming) return null;
        const held = await roamingAccessByHash(conn, hash);
        return held && await roaming.accepts(conn, held) ? held : null;
      },
      ofUser: (localpart: string) => auth.accessTokensOfUser(conn, localpart),
      ofDevice: (deviceId: string, localpart: string) =>
        auth.accessTokensOfDevice(conn, deviceId, localpart),
      delete: (hash: string, portableLocalpart?: string) =>
        auth.deleteAccessToken(conn, hash, portableLocalpart),
      deleteForUser: (localpart: string) =>
        auth.deleteAccessTokensOfUser(conn, localpart),
    },
    refresh: {
      insert: (
        hash: string,
        localpart: string,
        deviceId: string | null,
        accessHash: string,
      ) =>
        (async () => {
          await authorize({
            kind: 'session',
            hash: accessHash,
            refresh: false,
          });
          await auth.insertRefreshToken(
            conn,
            hash,
            localpart,
            deviceId,
            accessHash,
          );
        })(),
      byHash: async (
        hash: string,
        claims?: import('./portable-tokens.ts').PortableTokenPayload | null,
      ) =>
        await auth.refreshTokenByHash(conn, hash) ??
          await auth.portableRefreshTokenByHash(conn, hash, claims ?? null),
      delete: (hash: string) => auth.deleteRefreshToken(conn, hash),
      deleteForAccessToken: (accessHash: string) =>
        auth.deleteRefreshForAccessToken(conn, accessHash),
      deleteForUser: (localpart: string) =>
        auth.deleteRefreshTokensOfUser(conn, localpart),
      confirm: (hash: string) => auth.confirmRefreshToken(conn, hash),
      confirmAccess: async function confirmAccess(
        hash: string,
        requireWrite?: () => void,
      ) {
        await auth.confirmAccessToken(conn, hash, requireWrite);
        if (await confirmRoamingAccess(conn, hash, requireWrite, roaming)) {
          await publishRoamingAuthority?.();
        }
      },
      replace: (hash: string, nextHash: string, accessHash: string) =>
        auth.replaceRefreshToken(conn, hash, nextHash, accessHash),
    },
    uia: {
      capture: (request: Parameters<typeof uia.captureUiaState>[1]) =>
        uia.captureUiaState(conn, request, authorize),
      authorize: (
        authorization: uia.UiaAuthorization,
        expected?: { localpart: string; action: uia.UiaAction },
      ) => uia.authorizeUia(conn, authorization, authorize, expected),
      insert: (
        session: string,
        flows: { stages: string[] }[],
        binding?: string | null,
      ) => uia.insertUiaSession(conn, session, flows, binding),
      byId: (session: string) => uia.uiaSessionById(conn, session),
      complete: (session: string, stages: string[]) =>
        uia.completeUiaSessionStages(conn, session, stages),
      drop: (session: string) => uia.deleteUiaSession(conn, session),
    },
    pushers: {
      operations: (localpart: string) =>
        pushers.pusherOperations(conn, localpart),
      choices: (localpart: string) =>
        pushers.pusherChoiceOperations(conn, localpart),
      import: async (
        operation: import('#engine/facade/registers.ts').RegisterOperation,
        history?: import('#engine/facade/domain-control.ts').DomainHistoryProof,
      ) => {
        const canceled = operation.kind === 'pusher-choice'
          ? await pushers.importPusherChoice(conn, operation, history)
          : await pushers.importPusherOperation(conn, operation, history);
        if (canceled) {
          changed();
        }
      },
      isCurrent: async (
        localpart: string,
        appId: string,
        pushkey: string,
        incarnation: string,
      ) => {
        await authorize({ kind: 'domain', localpart, feature: 'pushers' });
        return await pushers.pusherIsCurrent(
          conn,
          localpart,
          appId,
          pushkey,
          incarnation,
        );
      },
      moveToken: (oldHash: string, newHash: string) =>
        pushers.movePusherToken(conn, oldHash, newHash),
      deleteForToken: (accessHash: string) =>
        mutation(() => pushers.deletePushersForToken(conn, accessHash)),
      deleteForUser: (localpart: string) =>
        mutation(() => pushers.deletePushersOfUser(conn, localpart)),
      delete: (localpart: string, appId: string, pushkey: string) =>
        mutation(() =>
          pushers.deletePusherRow(conn, localpart, appId, pushkey)
        ),
      deleteOtherUsers: (localpart: string, appId: string, pushkey: string) =>
        mutation(
          () => pushers.deleteOtherPusherUsers(conn, localpart, appId, pushkey),
        ),
      upsert: (
        localpart: string,
        pusher: pushers.PusherInput & { kind: string },
        accessHash: string,
      ) =>
        mutation(() =>
          pushers.upsertPusherRow(conn, localpart, pusher, accessHash)
        ),
      ofUser: (localpart: string) => pushers.pushersOfUser(conn, localpart),
      incarnations: (localpart: string) =>
        pushers.pusherIncarnations(conn, localpart),
    },
    counters: {
      next: (name: string) => accountdata.nextCounter(conn, name),
      nextStream: () => {
        changed();
        return accountdata.nextStreamSeq(conn);
      },
    },
    accountData: {
      operations: (localpart: string) =>
        accountdata.accountDataOperations(conn, localpart),
      import: async (
        operation: import('#engine/facade/registers.ts').RegisterOperation,
        history?: import('#engine/facade/domain-control.ts').DomainHistoryProof,
      ) => {
        if (await accountdata.importAccountData(conn, operation, history)) {
          changed();
        }
      },
      tag: async (
        localpart: string,
        room: string,
        tag: string,
        value?: unknown,
      ) => {
        const result = await accountdata.putRoomTag(
          conn,
          localpart,
          room,
          tag,
          value,
        );
        if (result.changed) changed();
        if (result.recorded) projectionChanged();
      },
      listSelection: (localpart: string) =>
        accountdata.listSelectionSnapshot(conn, localpart),
      clear: (localpart: string) =>
        accountdata.clearAccountData(conn, localpart),
      roomsSince: (localpart: string, since: number, until: number) =>
        accountdata.roomAccountDataSince(conn, localpart, since, until),
      selectedSince: (
        localpart: string,
        selected: ReadonlyMap<string, number>,
        until: number,
      ) =>
        accountdata.selectedAccountDataSince(conn, localpart, selected, until),
      snapshot: (localpart: string, roomId: string, type: string) =>
        accountdata.accountDataSnapshot(conn, localpart, roomId, type),
      put: (
        localpart: string,
        roomId: string,
        type: string,
        content: string,
        seq: number,
      ) =>
        (async () => {
          if (
            await accountdata.putAccountDataRow(
              conn,
              localpart,
              roomId,
              type,
              content,
              seq,
            )
          ) projectionChanged();
        })(),
      get: (localpart: string, roomId: string, type: string) =>
        accountdata.accountDataRow(conn, localpart, roomId, type),
      ofRoom: (
        localpart: string,
        roomId: string,
        since?: number,
        until?: number,
      ) => accountdata.accountDataOfRoom(conn, localpart, roomId, since, until),
      globalSince: (localpart: string, aSeq: number) =>
        accountdata.globalAccountDataSince(conn, localpart, aSeq),
      maxSeq: (localpart: string) =>
        accountdata.accountDataMaxSeq(conn, localpart),
    },
    loginTokens: {
      insert: (
        hash: string,
        localpart: string,
        expires: number,
        created: number,
      ) =>
        loginTokens.insertLoginToken(conn, hash, localpart, expires, created),
      consume: (token: string, now: number) =>
        loginTokens.consumeLoginToken(conn, token, now),
      clearUser: (localpart: string) =>
        loginTokens.clearUserLoginTokens(conn, localpart),
      expire: (now: number) => loginTokens.expireLoginTokens(conn, now),
    },
    openid: {
      issue: (localpart: string, now: number, expires: number) =>
        openid.createOpenIdToken(conn, localpart, now, expires),
      read: (token: string, hash: string, now: number) =>
        openid.readOpenIdUser(conn, token, hash, now),
      operations: (localpart: string) =>
        openid.openIdOperations(conn, localpart),
      import: (
        operation: import('#engine/facade/registers.ts').RegisterOperation,
        history?: import('#engine/facade/domain-control.ts').DomainHistoryProof,
      ) => openid.importOpenId(conn, operation, history),
      insert: (hash: string, localpart: string, expires: number) =>
        openid.insertOpenId(conn, hash, localpart, expires),
      user: (hash: string, now: number) => openid.openIdUser(conn, hash, now),
      clear: (localpart: string) => openid.clearOpenId(conn, localpart),
      expire: (now: number) => openid.expireOpenId(conn, now),
    },
    pushPolicy: {
      capture: (localparts: readonly string[]) =>
        capturePublicationPolicies(conn, serverName, localparts),
    },
    pushRules: {
      prepare: (localpart: string) =>
        pushrules.preparePushRules(conn, localpart, serverName),
      operations: (localpart: string) =>
        pushrules.pushRuleOperations(conn, localpart),
      import: async (
        operation: import('#engine/facade/registers.ts').RegisterOperation,
        history?: import('#engine/facade/domain-control.ts').DomainHistoryProof,
      ) => {
        if (
          await pushrules.importPushRules(conn, operation, serverName, history)
        ) {
          changed();
        }
      },
      clear: (localpart: string) => pushrules.clearPushRules(conn, localpart),
      rulesetRows: (localpart: string) =>
        pushrules.rulesetRows(conn, localpart),
      putDefault: (localpart: string, kind: string, rule: pushrules.PushRule) =>
        pushrules.putDefaultOverride(conn, localpart, kind, rule),
      kindRows: (localpart: string, kind: string) =>
        pushrules.kindRows(conn, localpart, kind),
      byId: (localpart: string, kind: string, ruleId: string) =>
        pushrules.ruleById(conn, localpart, kind, ruleId),
      put: (
        localpart: string,
        kind: string,
        ruleId: string,
        priority: number,
        actions: string,
        conditions: string | null,
        pattern: string | null,
        seq: number,
      ) =>
        pushrules.putRuleRow(
          conn,
          localpart,
          kind,
          ruleId,
          priority,
          actions,
          conditions,
          pattern,
          seq,
        ),
      delete: (localpart: string, kind: string, ruleId: string) =>
        pushrules.deleteRuleRow(conn, localpart, kind, ruleId),
      setEnabled: (
        localpart: string,
        kind: string,
        ruleId: string,
        enabled: boolean,
      ) => pushrules.setRuleEnabledRow(conn, localpart, kind, ruleId, enabled),
      setActions: (
        localpart: string,
        kind: string,
        ruleId: string,
        actions: string,
      ) => pushrules.setRuleActionsRow(conn, localpart, kind, ruleId, actions),
      setPriority: (
        localpart: string,
        kind: string,
        ruleId: string,
        priority: number,
      ) => pushrules.setRulePriority(conn, localpart, kind, ruleId, priority),
      roomRulesOf: (roomId: string, onlyLocalpart?: string) =>
        pushrules.roomRulesOf(conn, roomId, onlyLocalpart),
      copyRoomRule: (
        localpart: string,
        newRoomId: string,
        row: pushrules.RuleRow,
      ) => pushrules.copyRoomRule(conn, localpart, newRoomId, row),
      stampStream: async (localpart: string, seq: number) => {
        if (await pushrules.recordPushRules(conn, localpart, serverName, seq)) {
          projectionChanged();
        }
        changed();
      },
      streamSeq: (localpart: string) =>
        pushrules.pushStreamSeqRow(conn, localpart),
    },
    filters: {
      clear: (localpart: string) => filters.clearFilters(conn, localpart),
      create: async (localpart: string, filter: unknown) => {
        const id = await filters.createFilter(conn, localpart, filter);
        changed();
        return id;
      },
      read: (localpart: string, filterId: string) =>
        filters.readFilter(conn, localpart, filterId),
      operations: (localpart: string) =>
        filters.filterOperations(conn, localpart),
      import: (
        operation: import('#engine/facade/registers.ts').RegisterOperation,
        history?: import('#engine/facade/domain-control.ts').DomainHistoryProof,
      ) => filters.importFilter(conn, operation, history),
      count: (localpart: string) => filters.countFilters(conn, localpart),
      insert: (localpart: string, filterId: string, filter: string) =>
        filters.insertFilter(conn, localpart, filterId, filter),
      byId: (localpart: string, filterId: string) =>
        filters.filterById(conn, localpart, filterId),
    },
    media: {
      insert: (
        localpart: string,
        mediaId: string,
        state: 'pending' | 'uploaded',
        meta: media.MediaMeta,
      ) => media.insertMedia(conn, localpart, mediaId, state, meta),
      byId: (mediaId: string) => media.mediaById(conn, mediaId),
      markUploaded: (mediaId: string, meta: media.MediaMeta) =>
        media.markMediaUploaded(conn, mediaId, meta),
      recordExport: (mediaId: string, issuer: string, sha256: string) =>
        media.recordMediaExport(conn, mediaId, issuer, sha256),
      exportById: (issuer: string, id: string) =>
        media.mediaExportById(conn, issuer, id),
      pendingExports: (
        issuer: string,
        pairing: string,
        after: string,
        limit: number,
      ) => media.pendingMediaExports(conn, issuer, pairing, after, limit),
      confirmExport: (id: string, pairing: string, fingerprint: string) =>
        media.confirmMediaExport(conn, id, pairing, fingerprint),
      homeCopy: (id: string) => media.homeMediaCopy(conn, id),
      beginCopy: (id: string, fingerprint: string, sha256: string) =>
        media.beginMediaCopy(conn, id, fingerprint, sha256),
      advanceCopy: (id: string, bytes: number, sha256: string) =>
        media.advanceMediaCopy(conn, id, bytes, sha256),
      finishCopy: (row: media.MediaRow, sha256: string) =>
        media.finishMediaCopy(conn, row, sha256),
      isHomeReservation: (id: string) => media.isHomeMediaReservation(conn, id),
      retainReservation: (
        id: string,
        owner: string,
        created: number,
        atHome: boolean,
      ) => media.retainMediaReservation(conn, id, owner, created, atHome),
      retainedResult: (pairing: string, mark: string) =>
        media.retainedMediaResult(conn, pairing, mark),
      recordRetainedResult: (
        pairing: string,
        mark: string,
        result: string,
        prior: string | null,
      ) => media.recordRetainedMediaResult(conn, pairing, mark, result, prior),
      wanted: (id: string) => media.wantedMedia(conn, id),
      want: (id: string, demand: string) => media.wantMedia(conn, id, demand),
      listWanted: (after: string, limit: number) =>
        media.listWantedMedia(conn, after, limit),
      stageWant: (id: string, manifest: string, bytes: number) =>
        media.stageWantedMedia(conn, id, manifest, bytes),
      finishWant: (id: string) => media.finishMediaWant(conn, id),
      backing: (id: string) => media.mediaBacking(conn, id),
      exportConfirmation: (id: string) => media.exportConfirmation(conn, id),
      recordBacking: (id: string, pairing: string, fingerprint: string) =>
        media.recordMediaBacking(conn, id, pairing, fingerprint),
      insertCopy: (row: media.MediaRow) => media.insertCopiedMedia(conn, row),
    },
    delayedEvents: {
      newId: () => delayedEvents.newId(conn),
      requireOwner: (id: string) => delayedEvents.requireOwner(conn, id),
      operations: (localpart: string) =>
        delayedEvents.operations(conn, localpart),
      import: (
        operation: import('#engine/facade/registers.ts').RegisterOperation,
        history?: import('#engine/facade/domain-control.ts').DomainHistoryProof,
      ) => delayedEvents.importOperation(conn, operation, history),
      replicas: async (localpart: string) => {
        await authorize({
          kind: 'domain-read',
          localpart,
          feature: 'schedules',
        });
        return await delayedEvents.replicas(conn, localpart);
      },
      get: admittedDelay,
      list: async (localpart: string) => {
        await authorize({
          kind: 'domain-read',
          localpart,
          feature: 'schedules',
        });
        return await delayedEvents.list(conn, localpart);
      },
      receipt: async (receipt: delayedEvents.DelayReceipt) => {
        await authorize({
          kind: 'domain',
          localpart: receipt.device.localpart,
          feature: 'schedules',
        });
        return await delayedEvents.receipt(conn, receipt);
      },
      add: async (
        event: delayedEvents.DelayedEvent,
        limit: number,
        receipt?: delayedEvents.DelayReceipt,
      ) => {
        await authorize({
          kind: 'domain',
          localpart: event.localpart,
          feature: 'schedules',
        });
        const id = await delayedEvents.add(conn, event, limit, receipt);
        changed();
        return id;
      },
      remove: async (
        id: string,
        standing?: import('#engine/room/events.ts').Standing,
      ) => {
        await admittedDelay(id);
        await delayedEvents.remove(conn, id, standing);
        changed();
      },
      action: async (
        id: string,
        action: 'cancel' | 'restart' | 'send',
        now: number,
      ) => {
        await admittedDelay(id);
        await delayedEvents.action(conn, id, action, now);
        changed();
      },
      next: () => delayedEvents.next(conn),
      retry: async (
        ids: readonly string[],
        due: number,
        observed?: readonly Pick<
          delayedEvents.DelayedEvent,
          'id' | 'due' | 'since'
        >[],
      ) => {
        await delayedEvents.retry(conn, ids, due, observed);
      },
      due: (now: number) => delayedEvents.due(conn, now),
      claim: async (id: string, now: number) => {
        await admittedDelay(id);
        const event = await delayedEvents.claim(conn, id, now);
        if (event) changed();
        return event;
      },
      submission: async (id: string) => {
        await admittedDelay(id);
        return await delayedEvents.submission(conn, id);
      },
      prepare: async (id: string, pdu: Pdu) => {
        await admittedDelay(id);
        const submission = await delayedEvents.prepare(conn, id, pdu);
        changed();
        return submission;
      },
      finish: async (id: string) => {
        await admittedDelay(id);
        await delayedEvents.finish(conn, id);
        changed();
      },
    },
    completion: {
      pending: (device: devices.DeviceIdentity) =>
        completion.pendingCompletions(conn, device),
      retire: (
        device: devices.DeviceIdentity,
        captured: completion.PendingCompletion,
      ) => completion.retireCompletion(conn, device, captured),
    },
    txns: {
      admitRoomEvent: (
        author: import('./roaming-room-admission.ts').RoomAuthor,
        eventId: string,
      ) => roaming?.admitRoomEvent?.(conn, author, eventId),
      portable: (
        device: devices.DeviceIdentity,
        endpoint: txns.TransactionEndpoint,
        txnId: string,
        payloadHash: string,
        peerOnly?: boolean,
      ) =>
        roaming?.transactionResult?.(
          conn,
          device,
          txns.endpointKey(endpoint),
          txnId,
          payloadHash,
          peerOnly,
        ),
      submission: (
        deviceId: devices.DeviceIdentity,
        endpoint: txns.TransactionEndpoint,
        txnId: string,
      ) => txns.submissionById(conn, deviceId, endpoint, txnId),
      prepare: (
        deviceId: devices.DeviceIdentity,
        endpoint: txns.TransactionEndpoint,
        txnId: string,
        pdu: Pdu,
        session?: string,
        payloadHash?: string,
      ) =>
        (async () => {
          const submission = await txns.prepareSubmission(
            conn,
            deviceId,
            endpoint,
            txnId,
            pdu,
          );
          if (submission.pdu && session !== undefined) {
            await roaming?.admitRoomEvent?.(
              conn,
              { device: deviceId, session },
              submission.eventId,
            );
          }
          if (submission.pdu && payloadHash) {
            await roaming?.retainTransaction?.(conn, deviceId, {
              endpoint: txns.endpointKey(endpoint),
              txnId,
              payloadHash,
              eventId: submission.eventId,
              status: 'prepared',
            });
          }
          return submission;
        })(),
      finish: (
        deviceId: devices.DeviceIdentity,
        endpoint: txns.TransactionEndpoint,
        txnId: string,
        eventId: string,
        accepted: boolean,
        target?: CompletionTarget,
        payloadHash?: string,
      ) =>
        (async () => {
          await txns.finishSubmission(
            conn,
            deviceId,
            endpoint,
            txnId,
            eventId,
            accepted,
            target,
          );
          if (payloadHash) {
            await roaming?.retainTransaction?.(conn, deviceId, {
              endpoint: txns.endpointKey(endpoint),
              txnId,
              payloadHash,
              eventId,
              status: accepted ? 'accepted' : 'rejected',
            });
          }
        })(),
      forEvent: (
        deviceId: devices.DeviceIdentity,
        roomId: string,
        eventId: string,
      ) => txns.transactionIdForEvent(conn, deviceId, roomId, eventId),
      lookup: (
        deviceId: devices.DeviceIdentity,
        endpoint: txns.TransactionEndpoint,
        txnId: string,
      ) => txns.transactionById(conn, deviceId, endpoint, txnId),
      record: (
        deviceId: devices.DeviceIdentity,
        endpoint: txns.TransactionEndpoint,
        txnId: string,
        eventId: string,
      ) => txns.insertTransaction(conn, deviceId, endpoint, txnId, eventId),
    },
  };
}

export type TenantTx = ReturnType<typeof bind>;

export type TenantRead = Pick<Tenant, 'serverName' | 'tx'>;

export function capturedTenant(
  serverName: string,
  owner: CapturedOwner,
): TenantRead {
  return {
    serverName,
    tx: (fn) =>
      owner.readOnly((conn) => fn(bind(conn, serverName, () => {}, () => {}))),
  };
}

/** Explicit provisioning uses an already-authorized local signer. It neither
 * generates nor replaces identity, and never accepts a key from a remote row
 * replication API. The facade enrollment owner is the production caller. */
export async function provisionTenant(
  store: Store,
  serverName: string,
  identity: { keyId: string; publicB64: string; privateB64: string },
  options: { ingress?: IngressAuthority } = {},
): Promise<Tenant> {
  if (!/^ed25519:[A-Za-z0-9_]+$/.test(identity.keyId)) {
    throw new Error('invalid provisioned tenant identity key ID');
  }
  const raw = matrixBase64(identity.publicB64, 32);
  const publicKey = await importPublicKeyFromRaw(raw);
  const privateKey = await importPrivateKeyFromPkcs8(
    b64decode(identity.privateB64),
  );
  const proof = crypto.getRandomValues(new Uint8Array(32));
  const signed = await crypto.subtle.sign('Ed25519', privateKey, proof);
  if (!await crypto.subtle.verify('Ed25519', publicKey, signed, proof)) {
    throw new Error('provisioned tenant identity keys do not match');
  }
  const row: IdentityRow = {
    server_name: serverName,
    native_name: nativeNameFor(raw),
    pubkey_b64: b64encodeStd(raw),
    privkey_enc: identity.privateB64,
    key_id: identity.keyId.slice('ed25519:'.length),
  };
  const db = await store.tenant(serverName, { create: true });
  const created = Date.now();
  await db.tx(async (conn) => {
    const existing = await conn.query(
      'SELECT * FROM tenant WHERE server_name=?',
      [serverName],
    );
    if (existing.length) {
      for (const key of Object.keys(row) as (keyof IdentityRow)[]) {
        if (existing[0][key] !== row[key]) {
          throw new Error(
            'existing tenant identity does not match enrolled node',
          );
        }
      }
      return;
    }
    await conn.execute(
      'INSERT INTO tenant(server_name,native_name,pubkey_b64,privkey_enc,key_id,created_ms) VALUES(?,?,?,?,?,?)',
      [
        row.server_name,
        row.native_name,
        row.pubkey_b64,
        row.privkey_enc,
        row.key_id,
        created,
      ],
    );
  });
  return await openTenant(store, serverName, options);
}

const roamingAuthorities = new WeakMap<Tenant, RoamingAccessAuthority>();

/** Composition happens after tenant provisioning, on the exact request owner. */
export function bindRoamingAuthority(
  tenant: Tenant,
  authority?: RoamingAccessAuthority,
) {
  if (authority) roamingAuthorities.set(tenant, authority);
  else roamingAuthorities.delete(tenant);
}

export async function openTenant(
  store: Store,
  serverName: string,
  options: {
    create?: boolean;
    ingress?: IngressAuthority;
    roaming?: RoamingAccessAuthority;
  } = {},
): Promise<Tenant> {
  const db = await store.tenant(serverName, options);
  const { row, privateKey } = await db.tx(async (conn) => {
    const rows = await conn.query(
      'SELECT server_name, native_name, pubkey_b64, privkey_enc, key_id FROM tenant WHERE server_name = ?',
      [serverName],
    );
    if (rows.length > 0) {
      const row = rows[0] as unknown as IdentityRow;
      return {
        row,
        privateKey: await importPrivateKeyFromPkcs8(
          b64decode(String(row.privkey_enc)),
        ),
      };
    }
    if (options.create !== true) {
      throw new Error(
        'tenant identity missing; explicit creation or provisioning required',
      );
    }
    const pair = (await generateSigningKeypair()) as CryptoKeyPair;
    const pubRaw = await exportPublicKeyRaw(pair.publicKey);
    const privDer = await exportPrivateKeyPkcs8(pair.privateKey);
    const row: IdentityRow = {
      server_name: serverName,
      native_name: nativeNameFor(pubRaw),
      pubkey_b64: b64encodeStd(pubRaw),
      privkey_enc: b64encodeStd(privDer),
      // Counterparts cache (server, key id): a new key needs a new id.
      key_id: await signingKeyVersionFor(pubRaw),
    };
    await conn.execute(
      'INSERT INTO tenant (server_name, native_name, pubkey_b64, privkey_enc, key_id, created_ms) VALUES (?, ?, ?, ?, ?, ?)',
      [
        row.server_name,
        row.native_name,
        row.pubkey_b64,
        row.privkey_enc,
        row.key_id,
        Date.now(),
      ],
    );
    return { row, privateKey: pair.privateKey };
  });
  // The public key is verified loadable once at open; the signer closes
  // over both halves.
  await importPublicKeyFromRaw(b64decode(String(row.pubkey_b64)));
  rememberTenantProjection(
    store,
    serverName,
    await pendingTenantProjection(db),
  );
  async function prepareIngress(session?: SessionAttempt) {
    const ingress = options.ingress;
    return ingress &&
      ('prepare' in ingress ? await ingress.prepare(session) : ingress);
  }

  async function runTenantAttempt<T>(
    conn: Conn,
    ingress: Awaited<ReturnType<typeof prepareIngress>>,
    fn: (tenant: TenantTx) => Promise<T>,
    roaming?: Awaited<
      ReturnType<NonNullable<typeof options.roaming>['prepare']>
    >,
    inbox?: NonNullable<typeof options.roaming>['inbox'],
  ) {
    let changed = false;
    let projectionChanged = false;
    async function publishRoamingAuthority() {
      publishAuthorityAtCommit(await store.server(), conn);
    }
    const result = await fn(bind(
      conn,
      serverName,
      () => {
        changed = true;
      },
      () => {
        projectionChanged = true;
      },
      ingress,
      roaming,
      publishRoamingAuthority,
      inbox,
    ));
    const roamingChanged = conn.writes > 0
      ? await roaming?.reconcile?.(conn)
      : undefined;
    const projectionRevision = projectionChanged
      ? await recordTenantProjection(conn)
      : 0;
    return { result, changed, projectionRevision, roamingChanged };
  }

  async function commitReplicaApplication<T>(
    peer: string,
    record: LinkApplicationIdentity,
    apply: (tenant: TenantTx) => Promise<T>,
  ) {
    const ingress = await prepareIngress();
    await commitLinkApplication(
      db,
      peer,
      record,
      async function applyInTenant(conn) {
        const { result, changed, projectionRevision } = await runTenantAttempt(
          conn,
          ingress,
          apply,
        );
        return { result: { result, changed }, projectionRevision };
      },
    );
  }

  async function portableAuthority() {
    return await db.tx(async (conn) => ({
      identity: await tenantAuthority(conn),
      peers: await tenantAuthorityPeers(conn),
    }), { readOnly: true });
  }
  async function portableHomeKey(node: string | undefined) {
    if (node === 'home') {
      return { keyId: tenant.keyId, publicKey: tenant.publicB64 };
    }
    const server = await store.server();
    const [pairing] = await server.query(
      `SELECT context_json FROM facade_pairings
       WHERE side='facade' AND state='paired'
         AND json_extract(context_json,'$.server')=?
       ORDER BY revision DESC LIMIT 1`,
      [serverName],
    );
    if (!pairing) return null;
    try {
      const context = JSON.parse(String(pairing.context_json)) as {
        home?: { keyId?: unknown; publicKey?: unknown };
      };
      return typeof context.home?.keyId === 'string' &&
          typeof context.home.publicKey === 'string'
        ? { keyId: context.home.keyId, publicKey: context.home.publicKey }
        : null;
    } catch {
      return null;
    }
  }
  const portableTokens: PortableTokenService = {
    async issuer() {
      const server = await store.server();
      const [roster, authority] = await Promise.all([
        savedPeerRoster(server),
        portableAuthority(),
      ]);
      const identity = authority.identity;
      if (!identity || !roster || roster.server !== serverName) return null;
      if (roster.peers.length < 2) return null;
      if (identity.node === 'home') {
        if (roster.homeKeyId !== tenant.keyId) return null;
      } else {
        const peer = roster.peers.find((peer) => peer.node === identity.node);
        if (
          peer?.incarnation !== identity.incarnation ||
          peer.signingKeyId !== tenant.keyId
        ) return null;
      }
      return {
        node: identity.node,
        sign: (claims) =>
          signPortableToken(tenant.signer(), {
            node: identity.node,
            ...claims,
          }),
      };
    },
    async verify(token, kind) {
      const server = await store.server();
      const [roster, authority] = await Promise.all([
        savedPeerRoster(server),
        portableAuthority(),
      ]);
      if ((roster?.peers.length ?? 0) < 2 && authority.peers.length < 2) {
        return null;
      }
      const home = await portableHomeKey(authority.identity?.node);
      if (roster && home?.keyId !== roster.homeKeyId) return null;
      return await verifyPortableToken(token, {
        server: serverName,
        kind,
        roster,
        home,
      });
    },
  };
  const tenant: Tenant = {
    portableTokens,
    get roamingInbox() {
      return (roamingAuthorities.get(tenant) ?? options.roaming)?.inbox;
    },
    ingress: options.ingress,
    commitReplicaApplication,
    get requireTransactionCut() {
      return (roamingAuthorities.get(tenant) ?? options.roaming)
        ?.requireTransactionCut;
    },
    roamingDuplicateTransactions: (pairing) =>
      db.tx((conn) => duplicateClientTransactions(conn, pairing)),
    serverName,
    nativeName: String(row.native_name),
    keyId: 'ed25519:' + String(row.key_id),
    publicB64: String(row.pubkey_b64),
    writeFederationCert: (certPath, keyPath) =>
      writeCertificate(privateKey, String(row.native_name), certPath, keyPath),
    signer: (author) => ({
      serverName,
      keyId: 'ed25519:' + String(row.key_id),
      recordRoomAdmission:
        author && (roamingAuthorities.get(tenant) ?? options.roaming)
          ? async (pdu) => {
            if (
              pdu.sender !== '@' + author.device.localpart + ':' + serverName
            ) {
              throw new MatrixError(
                403,
                'M_FORBIDDEN',
                'room admission sender mismatch',
              );
            }
            await tenant.tx(async (tx) =>
              await tx.txns.admitRoomEvent(author, String(pdu.event_id))
            );
          }
          : undefined,
      sign: async (canonical: string) => {
        const signature = await crypto.subtle.sign(
          { name: 'Ed25519' },
          privateKey,
          new TextEncoder().encode(canonical),
        );
        return b64encodeStd(new Uint8Array(signature));
      },
    }),
    tx: async (fn, transaction) => {
      // Authority capture can consult other owners; it must precede Db
      // admission. The prepared capability revalidates against the attempt.
      const ingress = await prepareIngress(transaction?.session);
      const authority = roamingAuthorities.get(tenant) ?? options.roaming;
      const roaming = await authority?.prepare();
      const { result, changed, projectionRevision, roamingChanged } = await db
        .tx(
          (conn) =>
            runTenantAttempt(conn, ingress, fn, roaming, authority?.inbox),
          transaction,
        );
      if (roamingChanged?.length) authority?.wake(roamingChanged);
      await tenantChangesCommitted(
        store,
        serverName,
        projectionRevision,
        changed,
      );
      return result;
    },
  };
  return tenant;
}
