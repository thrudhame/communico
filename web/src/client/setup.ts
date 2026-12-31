import type { AdminApi } from './api.ts';
import { readRecoveryKitFile } from './backups.ts';
import {
  type B2Selection,
  b2Target,
  type DestinationKind,
  type DiscoverB2,
  discoverB2,
} from './b2.ts';
import type { OperationValues } from './operation-view.ts';
import { AdminRequestError } from '../protocol/errors.ts';
import type {
  BackupDestinationTarget,
  BackupRecoveryKit,
  BackupRecoveryPreview,
  FacadeSetupFields,
  HomeSetupFields,
  SetupStatus,
} from '../protocol/types.ts';

export type SetupDefaults = Extract<SetupStatus, { setupRequired: true }>;
export type RestoreDestinationKind = DestinationKind;
type SetupStep =
  | 'welcome'
  | 'domain'
  | 'account'
  | 'settings'
  | 'details'
  | 'pair'
  | 'restore-source'
  | 'restore-preview'
  | 'live';
export type SetupDraft = {
  role: SetupDefaults['defaultRole'] | 'restore';
  serverName: string;
  customUrl: string;
  urlOverride: boolean;
  username: string;
  displayName: string;
  password: string;
  confirmation: string;
  mediaGiB: string;
  adminBind: string;
  adminPort: string;
  encrypt: boolean;
  federation: boolean;
  facadeDomain: string;
  nodeId: string;
  facadeUrl: string;
  linkPort: string;
  acme: FacadeSetupFields['acme'];
  homeCode: string;
  recoveryCode: string;
  recoveryKit?: BackupRecoveryKit;
  recoveryKitName: string;
  restoreTarget: BackupDestinationTarget | { kind: 'b2' };
  restoreDraftReviewed: boolean;
  restoreManagedHttpsKeys: boolean;
  oldServerFenced: boolean;
  adminUsers: string;
};

export type SetupState = SetupDraft & {
  step: SetupStep;
  busy: boolean;
  trustedTransport: boolean;
  error?: string;
  facadeCode?: string;
  adminUrl?: string;
  restorePreview?: BackupRecoveryPreview;
  pointId: string;
  inspectionError?: string;
  restoreDraftCarried: boolean;
  availablePoints: string[];
  restoreStoreDir: string;
};

const GIB = 1024 ** 3;
const steps = {
  welcome: 1,
  domain: 2,
  account: 3,
  settings: 4,
  details: 2,
  pair: 3,
  'restore-source': 2,
  'restore-preview': 3,
};
const previous: Partial<Record<SetupStep, SetupStep>> = {
  domain: 'welcome',
  account: 'domain',
  settings: 'account',
  details: 'welcome',
  pair: 'details',
  'restore-source': 'welcome',
  'restore-preview': 'restore-source',
};

export function isTrustedSetupTransport(page: string): boolean {
  try {
    const url = new URL(page);
    if (url.protocol === 'https:') return true;
    if (url.protocol !== 'http:') return false;
    const hostname = url.hostname.toLowerCase();
    return hostname === 'localhost' || hostname === '127.0.0.1' ||
      hostname === '[::1]' || hostname === '::1';
  } catch {
    return false;
  }
}

export function emptyRestoreTarget(
  kind: RestoreDestinationKind,
): SetupDraft['restoreTarget'] {
  if (kind === 'b2') return { kind };
  if (kind === 'local' || kind === 'smb' || kind === 'nfs') {
    return {
      kind,
      root: '',
      expectedDev: null,
      sameMachineWarning: false,
    };
  }
  if (kind === 's3') {
    return {
      kind,
      config: {
        endpoint: '',
        bucket: '',
        region: '',
        accessKeyId: '',
        secretAccessKey: '',
      },
    };
  }
  if (kind === 'webdav') {
    return { kind, config: { baseUrl: '' } };
  }
  return {
    kind,
    config: {
      host: '',
      username: '',
      hostKeySha256: '',
      rootPath: '',
    },
  };
}

export function setupStepLabel(state: SetupState) {
  if (state.step === 'live') return 'Setup complete';
  const total = state.role === 'home' ? 4 : 3;
  return `Step ${steps[state.step]} of ${total}`;
}

export function setupAdminUrl(
  page: string,
  port: number,
  listenPort?: number,
): string {
  const url = new URL(page);
  if (listenPort === undefined || port !== listenPort) {
    url.port = String(port);
  }
  url.search = '';
  url.hash = '';
  return url.href;
}

export function firstAdminBind(page: string): string {
  const hostname = new URL(page).hostname.replace(/^\[|\]$/g, '');
  if (hostname.includes(':')) return hostname === '::1' ? '::1' : '::';
  if (hostname === 'localhost' || /^127(?:\.\d+){3}$/.test(hostname)) {
    return '127.0.0.1';
  }
  return '0.0.0.0';
}

export async function readSetupStatus(
  api: AdminApi,
  signal: AbortSignal,
): Promise<SetupStatus> {
  try {
    const status = await api.request('GET /setup/status', { signal });
    if (status?.setupRequired === true || status?.setupRequired === false) {
      return status;
    }
    throw new Error('Invalid setup status');
  } catch (error) {
    if (error instanceof AdminRequestError && error.status === 404) {
      // Older live Admin HTTP listeners do not have the setup route.
      return { setupRequired: false };
    }
    throw error;
  }
}

export function publicMatrixUrl(draft: SetupDraft) {
  return draft.urlOverride
    ? draft.customUrl
    : draft.serverName.trim()
    ? `https://${draft.serverName.trim()}`
    : '';
}

export function passwordConfirmation(draft: SetupDraft) {
  return draft.confirmation && draft.confirmation !== draft.password
    ? 'Passwords do not match.'
    : '';
}

export function homeReview(draft: SetupDraft) {
  const bind = draft.adminBind.trim();
  const host = bind.includes(':') && !bind.startsWith('[') ? `[${bind}]` : bind;
  return {
    matrixId: `@${draft.username.trim()}:${draft.serverName.trim()}`,
    rooms: draft.encrypt ? 'Encrypted' : 'Encryption optional',
    federation: draft.federation ? 'On' : 'Off',
    cache: !draft.mediaGiB
      ? 'Not set'
      : Number(draft.mediaGiB) === 0
      ? 'Unlimited'
      : `${draft.mediaGiB} GiB`,
    address: host && draft.adminPort ? `${host}:${draft.adminPort}` : 'Not set',
  };
}

export function needsManagedKeys(state: SetupState) {
  return !!state.restorePreview?.includesManagedHttpsKeys &&
    !state.restoreManagedHttpsKeys;
}

export function restoreBlockReason(state: SetupState) {
  if (!state.pointId || state.restorePreview?.pointId !== state.pointId) {
    return 'Choose a recovery point and inspect it before restoring.';
  }
  if (state.restoreDraftCarried && !state.restoreDraftReviewed) {
    return 'Review the replacement Matrix identity and Admin access for this backup.';
  }
  if (!state.oldServerFenced) {
    return 'Confirm that the old server and its backup jobs are stopped.';
  }
  if (needsManagedKeys(state)) {
    return 'Confirm restoration of the managed HTTPS keys.';
  }
}

function resetConfirmations() {
  return {
    restoreManagedHttpsKeys: false,
    oldServerFenced: false,
    restoreDraftReviewed: false,
  };
}

function resetInspection() {
  return {
    ...resetConfirmations(),
    pointId: '',
    restorePreview: undefined,
    inspectionError: undefined,
    restoreStoreDir: '',
  };
}

export function homeSetupFields(draft: SetupDraft): HomeSetupFields {
  return {
    serverName: draft.serverName.trim(),
    publicUrl: publicMatrixUrl(draft).trim(),
    username: draft.username.trim(),
    displayName: draft.displayName.trim() || undefined,
    password: draft.password,
    mediaCacheBytes: Math.round(Number(draft.mediaGiB) * GIB),
    adminBind: draft.adminBind.trim(),
    adminPort: Number(draft.adminPort),
    allowUnencryptedCreation: !draft.encrypt,
    federationEnabled: draft.federation,
  };
}

export function setupError(error: unknown) {
  if (error instanceof AdminRequestError) return error.message;
  return 'Could not reach the setup listener.';
}

function restoredAdminUsers(draft: SetupDraft): string[] | undefined {
  const users = draft.adminUsers.split(/[\s,]+/).filter(Boolean);
  return users.length === 0 ? undefined : users;
}

export function createSetupFlow(
  api: AdminApi,
  defaults: SetupDefaults,
  page: string,
  publish: (next: SetupState) => void,
  waitForHome: (url: string, signal: AbortSignal) => Promise<void>,
  navigate: (url: string) => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const trustedTransport = isTrustedSetupTransport(page);
  // Keep B2 credentials private to this restore. The preview can re-inspect a
  // different point, but going back must never expose the key in generic S3.
  let inspectedB2: BackupDestinationTarget | undefined;
  let state: SetupState = {
    step: 'welcome',
    busy: false,
    trustedTransport,
    role: defaults.defaultRole,
    serverName: '',
    customUrl: '',
    urlOverride: false,
    username: '',
    displayName: '',
    password: '',
    confirmation: '',
    mediaGiB: String(defaults.disk.suggestedGiB),
    adminBind: defaults.adminBind || firstAdminBind(page),
    adminPort: String(defaults.adminPort),
    encrypt: true,
    federation: false,
    facadeDomain: '',
    nodeId: 'edge_1',
    facadeUrl: '',
    linkPort: '8443',
    acme: 'production',
    homeCode: '',
    recoveryCode: '',
    recoveryKitName: '',
    restoreTarget: emptyRestoreTarget('local'),
    adminUsers: '',
    ...resetSource(),
  };

  function update(patch: Partial<SetupState>) {
    if (signal.aborted) return;
    state = { ...state, ...patch };
    publish(state);
  }

  function edit(patch: Partial<SetupDraft>) {
    if (state.busy || state.adminUrl) return;
    const sourceChanged = 'restoreTarget' in patch || 'recoveryKit' in patch ||
      'recoveryCode' in patch;
    const identityChanged = 'serverName' in patch || 'customUrl' in patch ||
      'urlOverride' in patch || 'adminUsers' in patch;
    update({
      ...patch,
      ...(!state.restorePreview && resetConfirmations()),
      ...(identityChanged && { restoreDraftReviewed: false }),
      ...(sourceChanged && changeSource()),
      error: undefined,
    });
  }

  function resetSource() {
    inspectedB2 = undefined;
    return {
      ...resetInspection(),
      availablePoints: [],
      restoreDraftCarried: false,
    };
  }

  function changeSource(): Partial<SetupState> {
    return {
      ...resetSource(),
      ...(state.step === 'restore-preview' && { step: 'restore-source' }),
    };
  }

  function back() {
    const step = previous[state.step];
    if (step && !state.busy && !state.adminUrl) {
      update({
        ...(state.step === 'restore-preview' && resetSource()),
        ...(state.step === 'restore-source' && clearRestoreSecrets()),
        step,
        error: undefined,
      });
    }
  }

  function clearRestoreSecrets(): Partial<SetupState> {
    return {
      ...resetSource(),
      recoveryCode: '',
      recoveryKit: undefined,
      recoveryKitName: '',
      restoreTarget: emptyRestoreTarget('local'),
    };
  }

  const findB2Buckets: DiscoverB2 = (credentials, request) =>
    discoverB2(
      api,
      {
        mode: 'restore',
        trusted: trustedTransport,
        code: state.recoveryCode,
      },
      credentials,
      AbortSignal.any([signal, request]),
    );

  function restoreCredentials(
    fields?: OperationValues,
    selection?: B2Selection,
  ) {
    if (!trustedTransport) {
      update({ error: 'Restore requires HTTPS or loopback HTTP.' });
      return null;
    }
    if (!state.recoveryCode || !state.recoveryKit) {
      update({ error: 'Enter the console code and choose a recovery kit.' });
      return null;
    }
    let target = state.restoreTarget;
    if (target.kind === 'b2') {
      try {
        target = state.step === 'restore-preview' && inspectedB2
          ? inspectedB2
          : b2Target(fields ?? {}, selection);
      } catch (error) {
        update({
          error: error instanceof RangeError
            ? error.message
            : 'Choose an allowed B2 bucket.',
        });
        return null;
      }
    }
    return {
      body: {
        target,
        kit: state.recoveryKit,
      },
      headers: { 'X-Communico-Recovery-Code': state.recoveryCode },
    };
  }

  async function loadRecoveryKit(file: {
    name: string;
    size?: number;
    text: () => Promise<string>;
  }): Promise<void> {
    if (!trustedTransport || state.busy || state.adminUrl) return;
    update({ ...changeSource(), busy: true, error: undefined });
    try {
      const { kit } = await readRecoveryKitFile(file);
      update({
        recoveryKit: kit,
        recoveryKitName: file.name,
        error: undefined,
      });
    } catch {
      update({
        recoveryKit: undefined,
        recoveryKitName: '',
        error: 'Choose a valid Communico recovery kit (.txt or .json).',
      });
    } finally {
      update({ busy: false });
    }
  }

  async function inspectRestore(
    pointId?: string,
    fields?: OperationValues,
    selection?: B2Selection,
  ): Promise<void> {
    if (signal.aborted || state.busy || state.adminUrl) return;
    const fresh = state.step === 'restore-source';
    update({
      ...(fresh ? resetSource() : resetInspection()),
      error: undefined,
    });
    const credentials = restoreCredentials(fields, selection);
    if (!credentials) return;
    update({ busy: true });
    try {
      const inspected = await api.request('POST /setup/restore/inspect', {
        body: {
          ...credentials.body,
          ...(pointId ? { pointId } : {}),
        },
        headers: credentials.headers,
        signal,
      });
      if (signal.aborted) return;
      const selected = inspected.preview?.pointId;
      if (
        typeof selected !== 'string' || !selected ||
        (pointId && selected !== pointId) ||
        !Array.isArray(inspected.availablePoints) ||
        !inspected.availablePoints.includes(selected)
      ) {
        return update({
          inspectionError:
            'The inspection did not match an available recovery point. Inspect again.',
        });
      }
      if (state.restoreTarget.kind === 'b2') {
        inspectedB2 = credentials.body.target;
      }
      update({
        step: 'restore-preview',
        restorePreview: inspected.preview,
        availablePoints: inspected.availablePoints,
        restoreStoreDir: inspected.storeDir,
        pointId: selected,
        ...(fresh && {
          restoreDraftCarried:
            !!(state.serverName || state.customUrl || state.adminUsers),
        }),
      });
    } catch (error) {
      update({ inspectionError: setupError(error) });
    } finally {
      update({ busy: false });
    }
  }

  async function selectRestorePoint(pointId: string): Promise<void> {
    if (
      state.step !== 'restore-preview' || !pointId ||
      pointId === state.pointId || !state.availablePoints.includes(pointId)
    ) return;
    await inspectRestore(pointId);
  }

  async function submit(fields?: OperationValues, selection?: B2Selection) {
    if (signal.aborted || state.busy || state.adminUrl) return;
    switch (state.step) {
      case 'welcome':
        return update({
          step: state.role === 'home'
            ? 'domain'
            : state.role === 'restore'
            ? 'restore-source'
            : 'details',
        });
      case 'domain':
        return update({ step: 'account' });
      case 'account': {
        const error = passwordConfirmation(state);
        if (!state.password || !state.confirmation || error) {
          return update({ error: error || 'Enter and confirm a password.' });
        }
        return update({ step: 'settings' });
      }
      case 'restore-source':
        return await inspectRestore(undefined, fields, selection);
      case 'restore-preview': {
        const reason = restoreBlockReason(state);
        if (reason) {
          return update({ error: state.inspectionError ? undefined : reason });
        }
        break;
      }
      case 'live':
        return;
    }
    update({ busy: true, error: undefined });
    try {
      if (state.step === 'settings') {
        const { adminPort } = await api.request('POST /setup/home', {
          body: homeSetupFields(state),
          signal,
        });
        const adminUrl = setupAdminUrl(page, adminPort, defaults.listenPort);
        update({ adminUrl, password: '', confirmation: '' });
        await waitForHome(adminUrl, signal);
        if (!signal.aborted) navigate(adminUrl);
      } else if (state.step === 'restore-preview') {
        const credentials = restoreCredentials();
        if (!credentials) return;
        const restored = await api.request('POST /setup/restore/apply', {
          body: {
            ...credentials.body,
            pointId: state.pointId,
            replace: true,
            oldServerFenced: true,
            serverName: state.serverName.trim(),
            publicUrl: publicMatrixUrl(state).trim(),
            mediaCacheBytes: Math.round(Number(state.mediaGiB) * GIB),
            adminBind: state.adminBind.trim(),
            adminPort: Number(state.adminPort),
            allowUnencryptedCreation: !state.encrypt,
            federationEnabled: state.federation,
            restoreManagedHttpsKeys: state.restoreManagedHttpsKeys,
            adminUsers: restoredAdminUsers(state),
          },
          headers: credentials.headers,
          signal,
        });
        const adminUrl = setupAdminUrl(
          page,
          restored.adminPort,
          defaults.listenPort,
        );
        update({ adminUrl, ...clearRestoreSecrets() });
        await waitForHome(adminUrl, signal);
        if (!signal.aborted) navigate(adminUrl);
      } else if (state.step === 'details') {
        const { facadeCode } = await api.request('POST /setup/facade/prepare', {
          body: {
            serverName: state.facadeDomain.trim(),
            nodeId: state.nodeId.trim(),
            url: state.facadeUrl.trim(),
            linkPort: Number(state.linkPort),
            acme: state.acme,
          },
          signal,
        });
        update({ step: 'pair', facadeCode, homeCode: '' });
      } else {
        await api.request('POST /setup/facade/complete', {
          body: { homeCode: state.homeCode.trim() },
          signal,
        });
        update({ step: 'live', facadeCode: undefined, homeCode: '' });
      }
    } catch (error) {
      update({
        error: state.adminUrl
          ? 'Home is taking longer to start. Open the Admin UI when it is ready.'
          : setupError(error),
      });
    } finally {
      update({ busy: false });
    }
  }

  return {
    get state() {
      return state;
    },
    edit,
    back,
    submit,
    findB2Buckets,
    loadRecoveryKit,
    selectRestorePoint,
    dispose() {
      controller.abort();
      state = { ...state, ...clearRestoreSecrets() };
    },
  };
}
