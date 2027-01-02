import type { AdminApi } from './api.ts';
import { type AuthState, createAuthStore } from './auth.ts';
import {
  BackupClientValidationError,
  type BackupsState,
  createBackupsView,
  initialBackupsState,
} from './backups.ts';
import { createEventStream, type OpenEventSocket } from './events.ts';
import { createLogView, type LogsState } from './log-view.ts';
import type { AdminRoute } from './navigation.ts';
import {
  createOperations,
  initialOperations,
  type OperationsState,
} from './operations.ts';
import { createOverview, type OverviewState } from './overview.ts';
import { createSettingsView, type SettingsState } from './settings-view.ts';
import { AdminRequestError } from '../protocol/errors.ts';
import type { AdminSession, SignInFields } from '../protocol/types.ts';

export function describeRequestError(error: unknown, origin: string): string {
  if (
    error instanceof BackupClientValidationError || error instanceof RangeError
  ) {
    return error.message;
  }
  if (!(error instanceof AdminRequestError)) {
    return 'Could not reach the admin listener.';
  }
  if (error.status === 403 && error.code === 'origin_not_allowed') {
    return `The listener rejected ${origin}. Use the admin listener URL directly or add this origin to admin.http.origins in communico.toml.`;
  }
  if (error.code === 'invalid_credentials') {
    return 'Invalid username or password.';
  }
  return error.message;
}

export function retrySeconds(deadline: number, now: number): number {
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}

export function hasBackups(auth: AuthState) {
  return auth.status === 'signed-in' &&
    !!auth.discovery?.features.includes('backups');
}

export function sessionPresentation(session: AdminSession) {
  const agent = session.userAgent;
  const mobile = /Android|iPhone|iPad|Mobile/i.test(agent);
  const browser = /Edg\//.test(agent)
    ? 'Edge'
    : /Firefox\/|FxiOS\//.test(agent)
    ? 'Firefox'
    : /Chrome\/|CriOS\//.test(agent)
    ? 'Chrome'
    : /Safari\//.test(agent)
    ? 'Safari'
    : '';
  const platform = /iPhone/.test(agent)
    ? 'iPhone'
    : /iPad/.test(agent)
    ? 'iPad'
    : /Android/.test(agent)
    ? 'Android'
    : /Windows/.test(agent)
    ? 'Windows'
    : /Macintosh/.test(agent)
    ? 'Mac'
    : /Linux/.test(agent)
    ? 'Linux'
    : '';
  return {
    mobile,
    label: session.deviceName ||
      (browser && platform ? `${browser} on ${platform}` : browser) ||
      agent || 'Admin session',
  };
}

export type Connection = 'Live' | 'Reconnecting' | 'Offline';
export type SessionsState = {
  rows?: AdminSession[];
  loading?: boolean;
  busy?: boolean;
  target?: AdminSession;
  error?: string;
};

export type ConsoleState = {
  auth: AuthState;
  route: AdminRoute;
  connection: Connection;
  overview: OverviewState;
  logs: LogsState;
  settings: SettingsState;
  backups: BackupsState;
  operations: OperationsState;
  sessions: SessionsState | null;
  signInBusy: boolean;
  signInError?: string;
  retryAfter: number;
};

export function createAdminConsole(
  api: AdminApi,
  open: OpenEventSocket,
  origin: string,
  publish: (next: ConsoleState) => void,
) {
  const auth = createAuthStore(api);
  const lifetime = new AbortController();
  let sessionScope: AbortController | undefined;
  let sessionMutation = false;
  let online = true;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let state: ConsoleState = {
    auth: auth.state,
    route: { page: 'overview' },
    connection: 'Offline',
    overview: {},
    logs: {
      rows: [],
      filter: { level: '', source: '' },
      gap: false,
      droppedBefore: null,
      following: false,
    },
    settings: { view: null, diff: [], textEdits: new Map() },
    backups: initialBackupsState,
    operations: initialOperations,
    sessions: null,
    signInBusy: false,
    retryAfter: 0,
  };

  function update(patch: Partial<ConsoleState>) {
    state = { ...state, ...patch };
    if (!lifetime.signal.aborted) publish(state);
  }

  function explain(error: unknown) {
    return describeRequestError(error, origin);
  }

  const overview = createOverview(
    api,
    (view) => update({ overview: view }),
    explain,
  );
  const logs = createLogView(api, (view) => update({ logs: view }), explain);
  const settings = createSettingsView(
    api,
    (view) => update({ settings: view }),
    explain,
  );
  const backups = createBackupsView(
    api,
    (view) => update({ backups: view }),
    explain,
    { origin },
  );
  const operations = createOperations(
    api,
    (view) => update({ operations: view }),
    explain,
    () =>
      state.auth.status === 'signed-in' ? state.auth.user.userId : undefined,
  );
  let refreshOnLive = false;
  const events = createEventStream({
    open,
    onHeartbeat: operations.heartbeat,
    onChanged(topics) {
      overview.refresh(topics);
      if (topics.includes('config')) settings.refresh();
      if (topics.includes('backups')) void backups.refresh();
      operations.refresh(topics);
      void logs.refresh();
    },
    onBoot: logs.onBoot,
    onReconnect() {
      overview.refresh();
      void backups.refresh();
      if (state.sessions && !sessionMutation) void loadSessions();
    },
    onSessionEnded: auth.sessionEnded,
    async checkSession() {
      const session = await api.request('GET /session', {
        signal: lifetime.signal,
      });
      return session.authenticated;
    },
    onState(event) {
      const connection = event.status === 'live'
        ? 'Live'
        : event.status === 'stopped'
        ? 'Offline'
        : 'Reconnecting';
      update({ connection });
      if (event.status === 'reconnecting') {
        refreshOnLive = true;
        operations.fleetConnection('Reconnecting');
        overview.invalidateStatus();
      }
      if (event.status === 'live') {
        operations.fleetConnection();
        if (refreshOnLive) {
          refreshOnLive = false;
          overview.refresh();
          settings.refresh();
          void backups.refresh();
          operations.refresh();
        }
        void logs.refresh();
      }
    },
  });

  function startBackupReads() {
    const { page } = state.route;
    if (
      !hasBackups(state.auth) || (page !== 'overview' && page !== 'backups')
    ) return;
    if (online) void backups.start(page);
    else backups.offline();
  }

  function startPage() {
    if (state.route.page === 'overview') overview.start();
    if (state.route.page === 'logs') logs.start();
    if (state.route.page === 'settings') settings.start();
    startBackupReads();
    operations.start(state.route.page);
  }

  function setRoute(route: AdminRoute) {
    const changed = state.route.page !== route.page;
    update({ route });
    if (!changed || state.auth.status !== 'signed-in') return;
    overview.stop();
    logs.stop();
    settings.stop();
    backups.stop();
    operations.stop();
    startPage();
  }

  function setOnline(next: boolean) {
    if (online === next) return;
    online = next;
    operations.fleetConnection(next ? undefined : 'Offline');
    if (state.auth.status !== 'signed-in') return;
    if (next) {
      events.start();
      overview.refresh();
      settings.refresh();
      startBackupReads();
      operations.refresh();
      if (state.sessions) void loadSessions();
    } else {
      events.stop();
      overview.invalidateStatus();
      backups.offline();
    }
  }

  const unsubscribe = auth.subscribe(function changeAuth(next) {
    const wasSignedIn = state.auth.status === 'signed-in';
    update({ auth: next });
    if (next.status === 'signed-in' && !wasSignedIn) {
      operations.fleetConnection(online ? undefined : 'Offline');
      if (online) events.start();
      startPage();
    } else if (wasSignedIn && next.status !== 'signed-in') {
      events.stop();
      overview.clear();
      logs.clear();
      settings.clear();
      backups.clear();
      operations.stop(true);
      closeSessions();
    }
  });

  async function start() {
    update({ signInBusy: true, signInError: undefined });
    try {
      await auth.load(lifetime.signal);
    } catch (error) {
      update({ signInError: explain(error) });
    } finally {
      update({ signInBusy: false });
    }
  }

  function startRetry(seconds: number) {
    const deadline = Date.now() + seconds * 1000;
    function tick() {
      const retryAfter = retrySeconds(deadline, Date.now());
      update({
        retryAfter,
        ...(retryAfter === 0 && { signInError: undefined }),
      });
      if (retryAfter > 0) retryTimer = setTimeout(tick, 1000);
    }
    clearTimeout(retryTimer);
    tick();
  }

  async function signIn(fields: SignInFields) {
    if (
      state.signInBusy || state.retryAfter || state.auth.status !== 'signed-out'
    ) return;
    update({ signInBusy: true, signInError: undefined });
    try {
      await auth.signIn(fields, lifetime.signal);
    } catch (error) {
      if (
        lifetime.signal.aborted ||
        (error instanceof AdminRequestError && error.code === 'admin_disabled')
      ) return;
      update({ signInError: explain(error) });
      if (
        error instanceof AdminRequestError && error.status === 429 &&
        error.retryAfterSeconds
      ) {
        startRetry(error.retryAfterSeconds);
      }
    } finally {
      update({ signInBusy: false });
    }
  }

  function updateSessions(scope: AbortController, patch: SessionsState) {
    if (sessionScope === scope && state.sessions) {
      update({ sessions: { ...state.sessions, ...patch } });
    }
  }

  async function loadSessions() {
    if (!state.sessions || sessionMutation) return;
    sessionScope?.abort();
    const scope = new AbortController();
    sessionScope = scope;
    updateSessions(scope, { loading: true, error: undefined });
    try {
      const { sessions } = await auth.sessions(scope.signal);
      const current = state.auth.status === 'signed-in'
        ? state.auth.session.id
        : null;
      const rows = sessions.toSorted((left, right) =>
        Number(right.id === current) - Number(left.id === current)
      );
      updateSessions(scope, { rows });
    } catch (error) {
      updateSessions(scope, { error: explain(error) });
    } finally {
      updateSessions(scope, { loading: false });
    }
  }

  function openSessions() {
    if (state.auth.status !== 'signed-in' || state.sessions) return;
    update({ sessions: {} });
    void loadSessions();
  }

  function closeSessions() {
    sessionScope?.abort();
    sessionScope = undefined;
    update({ sessions: null });
  }

  function chooseSession(session?: AdminSession) {
    if (state.sessions && !sessionMutation) {
      update({ sessions: { ...state.sessions, target: session } });
    }
  }

  async function changeSession(target?: AdminSession) {
    const scope = sessionScope;
    if (!scope || !state.sessions || state.sessions.busy || sessionMutation) {
      return;
    }
    sessionMutation = true;
    updateSessions(scope, { busy: true, error: undefined });
    try {
      if (target) await auth.revokeSession(target.id, lifetime.signal);
      else await auth.signOut(lifetime.signal);
    } catch (error) {
      updateSessions(scope, { error: explain(error) });
      return;
    } finally {
      sessionMutation = false;
      updateSessions(scope, { busy: false, target: undefined });
    }
    if (state.sessions) await loadSessions();
  }

  function confirmRevoke() {
    const target = state.sessions?.target;
    if (target) void changeSession(target);
  }

  function signOut() {
    void changeSession();
  }

  function dispose() {
    lifetime.abort();
    unsubscribe();
    auth.dispose();
    clearTimeout(retryTimer);
    events.stop();
    overview.clear();
    logs.clear();
    settings.clear();
    backups.clear();
    operations.stop(true);
    closeSessions();
  }

  return {
    get state() {
      return state;
    },
    start,
    dispose,
    setRoute,
    signIn,
    signOut,
    openSessions,
    closeSessions,
    loadSessions,
    chooseSession,
    confirmRevoke,
    setOnline,
    dismissWarning: overview.dismissWarning,
    setLogFilter: logs.setFilter,
    settings,
    backups,
    operations,
  };
}
