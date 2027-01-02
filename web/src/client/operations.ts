import type {
  Conflicts,
  ConflictSelector,
  Device,
  EventTopic,
  FacadePairing,
  FacadePairReply,
  FederationBlock,
  FederationKeys,
  FederationOutbox,
  FederationPeer,
  PeerAddress,
  PeerTrust,
  PendingPeer,
  ReplicationProgress,
  Report,
  ReportKind,
  ReportsPage,
  Room,
  UserDetails,
  UsersPage,
} from '../protocol/types.ts';
import type { AdminApi } from './api.ts';
import { createFacadeClient } from './facade.ts';
import { createFederationClient } from './federation.ts';
import { createFleet, type FleetView, initialFleet } from './fleet.ts';
import type { AdminPage } from './navigation.ts';
import {
  createOperationMutation,
  createOperationRead,
  type OperationField,
  type OperationMutation,
  type OperationRead,
  type OperationValues,
} from './operation-view.ts';
import { createRoomsClient } from './rooms.ts';
import { createUsersClient } from './users.ts';

export const federationTabs = {
  peers: 'Peers',
  blocks: 'Blocks',
  pending: 'Pending',
  keys: 'Server keys',
  outbox: 'Outbox',
};
export const facadeTabs = {
  status: 'Status',
  replication: 'Replication',
  conflicts: 'Conflicts',
};
export const conflictKinds = {
  'account-data': 'Account data',
  profile: 'Profile',
  'push-rules': 'Push rules',
};
export const trustLabels: Record<PeerTrust, string> = {
  ca: 'CA',
  pinned: 'Pinned',
  keyname: 'Key name',
};

type FederationTab = keyof typeof federationTabs;
type FacadeTab = keyof typeof facadeTabs;
type ReportStatus = 'open' | 'resolved';
type FederationData =
  | { tab: 'peers'; peers: FederationPeer[] }
  | { tab: 'blocks'; blocks: FederationBlock[] }
  | { tab: 'pending'; pending: PendingPeer[] }
  | { tab: 'keys'; keys: FederationKeys }
  | { tab: 'outbox'; outbox: FederationOutbox };
type FacadeData =
  | { tab: 'replication'; replication: ReplicationProgress }
  | { tab: 'conflicts'; conflicts: Conflicts };

const pageSize = 25;
const addressFields: readonly OperationField[] = [
  { name: 'host', label: 'Host override (optional)' },
  {
    name: 'port',
    label: 'Port override (optional)',
    type: 'number',
    min: 1,
    max: 65535,
  },
];

export function operationOptions(labels: Record<string, string>) {
  return Object.entries(labels).map(([value, label]) => ({ value, label }));
}

export function peerOverrides(values: OperationValues): PeerAddress {
  return {
    host: values.host?.trim() || undefined,
    port: values.port ? Number(values.port) : undefined,
  };
}

export function matrixDeviceIcon(displayName: string | null) {
  return /\b(phone|iphone|android|ipad|tablet|mobile|pixel)\b/i.test(
      displayName ?? '',
    )
    ? 'phone'
    : 'laptop';
}

export function serverKeyName(document: string): string | undefined {
  try {
    const server = JSON.parse(document)?.server_name;
    return typeof server === 'string' ? server : undefined;
  } catch {
    return undefined;
  }
}

export function outboxDestinations(outbox: FederationOutbox) {
  const destinations = new Map<string, {
    destination: string;
    queued: number;
    status?: FederationOutbox['statuses'][number];
  }>();
  for (const status of outbox.statuses) {
    destinations.set(status.destination, {
      destination: status.destination,
      queued: 0,
      status,
    });
  }
  for (const { destination } of outbox.rows) {
    const row = destinations.get(destination) ?? { destination, queued: 0 };
    row.queued++;
    destinations.set(destination, row);
  }
  return [...destinations.values()].sort((a, b) =>
    a.destination.localeCompare(b.destination)
  );
}

export function reportTarget(report: Report) {
  return (report.kind === 'event'
    ? report.eventId
    : report.kind === 'room'
    ? report.roomId
    : report.userId) ?? 'Unknown target';
}

export type OperationsState = {
  users: OperationRead<UsersPage>;
  user: OperationRead<UserDetails>;
  selectedUser?: string;
  userSearch: string;
  includeDeactivated: boolean;
  purgeable: boolean;
  rooms: OperationRead<Room[]>;
  reports: OperationRead<ReportsPage>;
  reportStatus: ReportStatus;
  reportKind: ReportKind | '';
  hasPreviousReports: boolean;
  federation: OperationRead<FederationData>;
  federationTab: FederationTab;
  keySearch: string;
  facade: OperationRead<FacadeData>;
  fleet: FleetView;
  facadeTab: FacadeTab;
  pairingSheet?: { busy?: boolean; reply?: FacadePairReply; error?: string };
  mutation: OperationMutation;
};

export const initialOperations: OperationsState = {
  users: {},
  user: {},
  selectedUser: undefined,
  userSearch: '',
  includeDeactivated: false,
  purgeable: false,
  rooms: {},
  reports: {},
  reportStatus: 'open',
  reportKind: '',
  hasPreviousReports: false,
  federation: {},
  federationTab: 'peers',
  keySearch: '',
  facade: {},
  fleet: initialFleet,
  facadeTab: 'status',
  pairingSheet: undefined,
  mutation: {},
};

export function createOperations(
  api: AdminApi,
  publish: (state: OperationsState) => void,
  explain: (error: unknown) => string,
  operatorId: () => string | undefined,
) {
  const usersApi = createUsersClient(api);
  const roomsApi = createRoomsClient(api);
  const federationApi = createFederationClient(api);
  const facadeApi = createFacadeClient(api);
  let state = initialOperations;
  let active: AdminPage | undefined;
  let conflictQuery: ConflictSelector | undefined;
  let reportCursors = [0];
  let pairingRequest: AbortController | undefined;

  function update(patch: Partial<OperationsState>) {
    state = { ...state, ...patch };
    publish(state);
  }

  const users = createOperationRead<UsersPage>(
    (users) => update({ users }),
    explain,
  );
  const user = createOperationRead<UserDetails>(
    (user) => update({ user }),
    explain,
  );
  const rooms = createOperationRead<Room[]>(
    (rooms) => update({ rooms }),
    explain,
  );
  const reports = createOperationRead<ReportsPage>(
    (reports) => update({ reports }),
    explain,
  );
  const federation = createOperationRead<FederationData>(
    (federation) => update({ federation }),
    explain,
  );
  const facade = createOperationRead<FacadeData>(
    (facade) => update({ facade }),
    explain,
  );
  const fleet = createFleet(facadeApi, (fleet) => update({ fleet }), explain);
  const mutation = createOperationMutation(
    (mutation) => update({ mutation }),
    explain,
    refresh,
  );

  function refresh(topics?: readonly EventTopic[]) {
    switch (active) {
      case 'users':
        if (!topics || topics.includes('users') || topics.includes('config')) {
          void users.refresh();
          void user.refresh();
        }
        break;
      case 'rooms':
        if (!topics || topics.includes('rooms')) void rooms.refresh();
        break;
      case 'reports':
        if (!topics || topics.includes('reports')) void reports.refresh();
        break;
      case 'federation':
        if (!topics || topics.includes('federation')) void federation.refresh();
        break;
      case 'overview':
      case 'facade':
        if (!topics || topics.includes('facade') || topics.includes('config')) {
          if (active === 'overview' || state.facadeTab === 'status') {
            void fleet.refresh();
          } else void facade.refresh();
        }
        break;
    }
  }

  function openUsers(offset = 0) {
    const { userSearch, includeDeactivated } = state;
    users.select(async (signal) => {
      let next = offset;
      for (;;) {
        const page = await usersApi.list({
          search: userSearch.trim() || undefined,
          includeDeactivated,
          limit: pageSize,
          offset: next,
        }, signal);
        if (!next || next < page.total) return page;
        next = Math.max(0, Math.floor((page.total - 1) / pageSize) * pageSize);
      }
    });
  }

  function filterUsers(userSearch: string, includeDeactivated: boolean) {
    update({ userSearch, includeDeactivated });
    openUsers();
  }

  function pageUsers(direction: -1 | 1) {
    const page = state.users.data;
    if (!page) return;
    const offset = page.offset + direction * page.limit;
    if (offset >= 0 && offset < page.total) openUsers(offset);
  }

  function inspectUser(selectedUser?: string) {
    update({ selectedUser });
    if (selectedUser) {
      user.select(async (signal) =>
        (await usersApi.get(selectedUser, signal)).user
      );
    } else user.clear();
  }

  function createUser() {
    mutation.open({
      title: 'Create user',
      message:
        'Create a local Matrix account. This does not grant admin access.',
      fields: [
        { name: 'username', label: 'Username', required: true },
        { name: 'displayName', label: 'Display name (optional)' },
        {
          name: 'password',
          label: 'Password',
          type: 'password',
          required: true,
        },
      ],
      errors: { user_exists: 'That username already exists on this server.' },
      execute: (fields, signal) =>
        usersApi.create({
          username: fields.username.trim(),
          password: fields.password,
          displayName: fields.displayName.trim() || undefined,
        }, signal),
    });
  }

  function resetPassword(target: UserDetails) {
    if (target.deactivated) return;
    mutation.open({
      title: 'Reset password',
      message: `Set a new password for ${target.userId}.`,
      fields: [
        {
          name: 'password',
          label: 'New password',
          type: 'password',
          required: true,
        },
        {
          name: 'logout',
          label: 'Sign out Matrix devices',
          type: 'checkbox',
          checked: true,
        },
      ],
      execute: (fields, signal) =>
        usersApi.resetPassword(target.userId, {
          password: fields.password,
          logoutDevices: fields.logout === 'on',
        }, signal),
    });
  }

  function deactivateUser(target: UserDetails) {
    if (target.deactivated || target.userId === operatorId()) return;
    mutation.open({
      title: 'Deactivate user',
      message:
        `Permanently deactivate ${target.userId}? Their credentials, sessions and Matrix devices will be revoked.`,
      destructive: true,
      fields: [{
        name: 'erase',
        label: 'Request erasure of personal data',
        type: 'checkbox',
      }],
      execute: (fields, signal) =>
        usersApi.deactivate(target.userId, fields.erase === 'on', signal),
    });
  }

  function revokeDevice(target: UserDetails, device: Device) {
    mutation.open({
      title: 'Revoke Matrix device',
      confirm: 'Revoke device',
      message:
        `Revoke ${device.deviceId} for ${target.userId}? All Matrix sessions on this device will be signed out.`,
      destructive: true,
      execute: (_, signal) =>
        usersApi.revokeDevice(target.userId, device.deviceId, signal),
    });
  }

  function filterRooms(purgeable: boolean) {
    update({ purgeable });
    rooms.select(async (signal) =>
      (await roomsApi.list(purgeable, signal)).rooms
    );
  }

  function dropRoom(room: Room) {
    mutation.open({
      title: 'Drop room',
      message:
        `Drop ${room.room_id} from this server? This removes the local copy and its history.`,
      destructive: true,
      execute: (_, signal) => roomsApi.drop(room.room_id, signal),
    });
  }

  function purgeRooms() {
    mutation.open({
      title: 'Purge rooms',
      message:
        'Permanently remove purgeable rooms and their local history. Leave the age empty to purge all eligible rooms.',
      destructive: true,
      fields: [{
        name: 'age',
        label: 'Purgeable for at least this many milliseconds',
        type: 'number',
        min: 0,
      }],
      execute: ({ age }, signal) =>
        roomsApi.purge(age === '' ? null : Number(age), signal),
    });
  }

  function openReports() {
    const { reportStatus, reportKind } = state;
    const after = reportCursors.at(-1);
    update({ hasPreviousReports: reportCursors.length > 1 });
    reports.select((signal) =>
      roomsApi.reports({
        status: reportStatus,
        kind: reportKind || undefined,
        after,
        limit: pageSize,
      }, signal)
    );
  }

  function filterReports(
    reportStatus: ReportStatus,
    reportKind: ReportKind | '',
  ) {
    update({ reportStatus, reportKind });
    reportCursors = [0];
    openReports();
  }

  function pageReports(direction: -1 | 1) {
    if (direction === -1 && reportCursors.length > 1) {
      reportCursors.pop();
    } else if (direction === 1 && state.reports.data?.nextAfter != null) {
      reportCursors.push(state.reports.data.nextAfter);
    } else return;
    openReports();
  }

  function resolveReport(report: Report) {
    mutation.open({
      title: 'Resolve report',
      confirm: 'Resolve',
      message: `Resolve report #${report.id} about ${
        reportTarget(report)
      }? The report will remain in Resolved.`,
      fields: [{
        name: 'resolution',
        label: 'Resolution note (optional)',
        type: 'textarea',
      }],
      execute: ({ resolution }, signal) =>
        roomsApi.resolveReport(
          report.id,
          resolution.trim() || undefined,
          signal,
        ),
    });
  }

  async function readFederation(
    tab: FederationTab,
    name: string,
    signal: AbortSignal,
  ): Promise<FederationData> {
    switch (tab) {
      case 'peers':
        return { tab, ...await federationApi.peers(signal) };
      case 'blocks':
        return { tab, ...await federationApi.blocks(signal) };
      case 'pending':
        return { tab, ...await federationApi.pending(signal) };
      case 'keys':
        return {
          tab,
          keys: await federationApi.keys(name || undefined, signal),
        };
      case 'outbox':
        return { tab, ...await federationApi.outbox(undefined, signal) };
    }
  }

  function selectFederation(federationTab: FederationTab, keySearch = '') {
    update({ federationTab, keySearch });
    federation.select((signal) =>
      readFederation(federationTab, keySearch, signal)
    );
  }

  function addPeer() {
    mutation.open({
      title: 'Add peer',
      fields: [
        { name: 'name', label: 'Server name', required: true },
        {
          name: 'trust',
          label: 'Trust',
          type: 'select',
          options: operationOptions(trustLabels),
        },
        ...addressFields,
        { name: 'pin', label: 'SPKI SHA-256 pin (required for Pinned)' },
        { name: 'note', label: 'Note (optional)' },
      ],
      execute: (fields, signal) =>
        federationApi.savePeer({
          name: fields.name.trim(),
          trust: fields.trust as PeerTrust,
          ...peerOverrides(fields),
          pin: fields.pin.trim() || undefined,
          note: fields.note.trim() || undefined,
        }, signal),
    });
  }

  function addBlock() {
    mutation.open({
      title: 'Add block',
      fields: [
        { name: 'pattern', label: 'Server pattern', required: true },
        { name: 'note', label: 'Note (optional)' },
      ],
      execute: (fields, signal) =>
        federationApi.saveBlock(
          fields.pattern.trim(),
          fields.note.trim() || undefined,
          signal,
        ),
    });
  }

  function removePeer(name: string) {
    mutation.open({
      title: 'Remove peer',
      message: `Remove ${name} from the configured peers?`,
      destructive: true,
      execute: (_, signal) => federationApi.removePeer(name, signal),
    });
  }

  function removeBlock(pattern: string) {
    mutation.open({
      title: 'Remove block',
      message: `Remove the federation block for ${pattern}?`,
      destructive: true,
      execute: (_, signal) => federationApi.removeBlock(pattern, signal),
    });
  }

  function approvePeer(name: string) {
    mutation.open({
      title: 'Approve peer',
      confirm: 'Approve',
      message: `Approve the pending peer ${name}?`,
      fields: addressFields,
      execute: (fields, signal) =>
        federationApi.approve(name, peerOverrides(fields), signal),
    });
  }

  function rejectPeer(name: string) {
    mutation.open({
      title: 'Reject peer',
      confirm: 'Reject',
      message: `Reject the pending peer ${name}?`,
      destructive: true,
      fields: [{
        name: 'block',
        label: 'Also block this server',
        type: 'checkbox',
      }],
      execute: (fields, signal) =>
        federationApi.reject(name, fields.block === 'on', signal),
    });
  }

  function acceptKeys(name: string) {
    mutation.open({
      title: 'Accept key change',
      confirm: 'Accept change',
      message:
        `Install the reviewed signing keys for ${name}? Future federation verification will use the new keys.`,
      execute: async (_, signal) => {
        if (!(await federationApi.acceptKeys(name, signal)).result) {
          throw new RangeError(`No pending key change for ${name}.`);
        }
      },
    });
  }

  function forgetKeys(name: string) {
    mutation.open({
      title: 'Forget server keys',
      confirm: 'Forget keys',
      message: `Forget the recorded signing keys for ${name}?`,
      destructive: true,
      execute: (_, signal) => federationApi.forgetKeys(name, signal),
    });
  }

  function retryOutbox(destination: string) {
    mutation.open({
      title: 'Retry delivery',
      confirm: 'Retry',
      message: `Retry queued federation delivery to ${destination}?`,
      execute: (_, signal) => federationApi.retry(destination, signal),
    });
  }

  function pruneOutbox(destination: string) {
    mutation.open({
      title: 'Prune outbox',
      confirm: 'Prune',
      message:
        `Discard pending federation deliveries to ${destination}? Pruned entries will not be retried.`,
      destructive: true,
      execute: (_, signal) => federationApi.prune(destination, signal),
    });
  }

  async function readFacade(
    tab: FacadeData['tab'],
    query: ConflictSelector | undefined,
    signal: AbortSignal,
  ): Promise<FacadeData> {
    if (tab === 'replication') {
      return { tab, ...await facadeApi.replication(undefined, signal) };
    }
    return { tab, ...await facadeApi.conflicts(query!, signal) };
  }

  function selectFacade(facadeTab: FacadeTab) {
    update({ facadeTab });
    if (facadeTab === 'status') {
      facade.clear();
      void fleet.start();
      return;
    }
    fleet.stop();
    if (facadeTab === 'conflicts' && !conflictQuery) facade.clear();
    else {
      const query = conflictQuery;
      facade.select((signal) => readFacade(facadeTab, query, signal));
    }
  }

  function lookupConflict(query: ConflictSelector) {
    conflictQuery = query;
    selectFacade('conflicts');
  }

  function canRevoke(pairing: FacadePairing) {
    if (active !== 'facade' || state.facadeTab !== 'status') return false;
    const { current, nodes, pending } = state.fleet;
    return current &&
      [...nodes, ...pending].some(({ row }) =>
        row.id === pairing.id && row.node === pairing.node &&
        row.state === pairing.state && row.incarnation === pairing.incarnation
      );
  }

  function revokePairing(pairing: FacadePairing) {
    if (!canRevoke(pairing)) return;
    mutation.open({
      title: 'Revoke pairing',
      message:
        `Revoke ${pairing.node} (pairing ${pairing.id})? This removes the Facade's access to Home.`,
      destructive: true,
      execute: (_, signal) => {
        if (!canRevoke(pairing)) {
          throw new RangeError(
            'Pairing changed or unavailable. Check Status again.',
          );
        }
        return facadeApi.revoke(pairing.id, signal);
      },
    });
  }

  function openPairing() {
    if (
      active === 'facade' && state.facadeTab === 'status' && !state.pairingSheet
    ) {
      update({ pairingSheet: {} });
    }
  }

  function closePairing() {
    if (!pairingRequest) update({ pairingSheet: undefined });
  }

  async function generateHomeCode(input: string) {
    if (!state.pairingSheet || state.pairingSheet.reply || pairingRequest) {
      return;
    }
    const facadeCode = input.trim();
    if (!facadeCode.startsWith('communico-facade-v1:')) {
      update({
        pairingSheet: {
          error: 'Paste a Facade Pairing Code from the new facade.',
        },
      });
      return;
    }
    const controller = new AbortController();
    pairingRequest = controller;
    update({ pairingSheet: { busy: true } });
    try {
      const reply = await facadeApi.pair(facadeCode, controller.signal);
      if (controller.signal.aborted) return;
      update({ pairingSheet: { reply } });
      refresh();
    } catch (error) {
      if (!controller.signal.aborted) {
        update({ pairingSheet: { error: explain(error) } });
      }
    } finally {
      if (pairingRequest === controller) pairingRequest = undefined;
    }
  }

  function rotateTls() {
    const { rotationTarget, tlsName } = state.fleet;
    if (
      !rotationTarget || active !== 'facade' || state.facadeTab !== 'status'
    ) return;
    mutation.open({
      title: 'Rotate key',
      message: `Stage a new shared managed TLS key for ${tlsName}?`,
      destructive: true,
      execute: async (_, signal) => {
        // Unlike revoke, rotation has no pairing ID in the request. Check
        // the shared grant and key again after the operator confirms.
        if (rotationTarget === state.fleet.rotationTarget) {
          await fleet.refresh();
          signal.throwIfAborted();
        }
        if (rotationTarget !== state.fleet.rotationTarget) {
          throw new RangeError(
            'Shared TLS changed or unavailable. Check Status again.',
          );
        }
        return facadeApi.rotateTls(signal);
      },
    });
  }

  function stop(clearFleet = false) {
    active = undefined;
    fleet.stop(clearFleet);
    users.clear();
    user.clear();
    rooms.clear();
    reports.clear();
    federation.clear();
    facade.clear();
    pairingRequest?.abort();
    pairingRequest = undefined;
    mutation.clear();
    conflictQuery = undefined;
    reportCursors = [0];
    update(initialOperations);
  }

  function start(page: AdminPage) {
    active = page;
    switch (page) {
      case 'overview':
        void fleet.start();
        break;
      case 'users':
        openUsers();
        break;
      case 'rooms':
        filterRooms(false);
        break;
      case 'reports':
        openReports();
        break;
      case 'federation':
        selectFederation('peers');
        break;
      case 'facade':
        selectFacade('status');
        break;
    }
  }

  return {
    start,
    stop,
    refresh,
    fleetConnection: fleet.connection,
    heartbeat() {
      return fleet.refresh('heartbeat');
    },
    mutation,
    users: {
      filterUsers,
      pageUsers,
      inspectUser,
      createUser,
      resetPassword,
      deactivateUser,
      revokeDevice,
    },
    rooms: { filterRooms, dropRoom, purgeRooms },
    reports: { filterReports, pageReports, resolveReport },
    federation: {
      selectFederation,
      addPeer,
      addBlock,
      removePeer,
      removeBlock,
      approvePeer,
      rejectPeer,
      acceptKeys,
      forgetKeys,
      retryOutbox,
      pruneOutbox,
    },
    facade: {
      selectFacade,
      lookupConflict,
      revokePairing,
      rotateTls,
      openPairing,
      closePairing,
      generateHomeCode,
    },
  };
}
