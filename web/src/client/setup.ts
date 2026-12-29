import type { AdminApi } from './api.ts';
import { AdminRequestError } from '../protocol/errors.ts';
import type {
  FacadeSetupFields,
  HomeSetupFields,
  SetupStatus,
} from '../protocol/types.ts';

export type SetupDefaults = Extract<SetupStatus, { setupRequired: true }>;
type SetupStep =
  | 'welcome'
  | 'domain'
  | 'account'
  | 'settings'
  | 'details'
  | 'pair'
  | 'live';
export type SetupDraft = {
  role: SetupDefaults['defaultRole'];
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
};

export type SetupState = SetupDraft & {
  step: SetupStep;
  busy: boolean;
  error?: string;
  facadeCode?: string;
  adminUrl?: string;
};

const GIB = 1024 ** 3;
const steps = {
  welcome: 1,
  domain: 2,
  account: 3,
  settings: 4,
  details: 2,
  pair: 3,
};
const previous: Partial<Record<SetupStep, SetupStep>> = {
  domain: 'welcome',
  account: 'domain',
  settings: 'account',
  details: 'welcome',
  pair: 'details',
};

export function setupStepLabel(state: SetupState) {
  return state.step === 'live'
    ? 'Setup complete'
    : `Step ${steps[state.step]} of ${state.role === 'home' ? 4 : 3}`;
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
  let state: SetupState = {
    step: 'welcome',
    busy: false,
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
  };

  function update(patch: Partial<SetupState>) {
    if (signal.aborted) return;
    state = { ...state, ...patch };
    publish(state);
  }

  function edit(patch: Partial<SetupDraft>) {
    if (!state.busy && !state.adminUrl) update({ ...patch, error: undefined });
  }

  function back() {
    const step = previous[state.step];
    if (step && !state.busy && !state.adminUrl) {
      update({ step, error: undefined });
    }
  }

  async function submit() {
    if (signal.aborted || state.busy || state.adminUrl) return;
    switch (state.step) {
      case 'welcome':
        return update({ step: state.role === 'home' ? 'domain' : 'details' });
      case 'domain':
        return update({ step: 'account' });
      case 'account': {
        const error = passwordConfirmation(state);
        if (!state.password || !state.confirmation || error) {
          return update({ error: error || 'Enter and confirm a password.' });
        }
        return update({ step: 'settings' });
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
    dispose: () => controller.abort(),
  };
}
