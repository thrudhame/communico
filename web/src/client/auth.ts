import type { AdminApi } from './api.ts';
import { AdminRequestError } from '../protocol/errors.ts';
import type {
  Discovery,
  SessionIdentity,
  SignInFields,
  SignInMode,
} from '../protocol/types.ts';

type SignOutReason = 'manual' | 'session-ended';
export type AuthState =
  & { discovery: Discovery | null }
  & (
    | { status: 'unchecked' }
    | { status: 'signed-out'; reason: SignOutReason | null; signIn: SignInMode }
    | ({ status: 'signed-in' } & SessionIdentity)
  );

export function createAuthStore(api: AdminApi) {
  let state: AuthState = { status: 'unchecked', discovery: null };
  let generation = 0;
  let mutating = false;
  let signingIn = false;
  const listeners = new Set<(state: AuthState) => void>();
  const unsubscribe = api.onUnauthorized(sessionEnded);

  function publish(next: AuthState) {
    state = next;
    for (const listener of listeners) listener(state);
  }

  function subscribe(listener: (state: AuthState) => void) {
    listeners.add(listener);
    return function unsubscribeListener() {
      listeners.delete(listener);
    };
  }

  function signInMode(): SignInMode {
    return state.status === 'signed-out' ? state.signIn : 'login';
  }

  function signedOut(reason: SignOutReason | null, signIn = signInMode()) {
    generation++;
    api.sessionChanged();
    publish({
      status: 'signed-out',
      discovery: state.discovery,
      signIn,
      reason,
    });
  }

  /** Called by either an authenticated request's 401 or the event socket's 4401. */
  function sessionEnded() {
    if (signingIn) return;
    if (state.status !== 'signed-out') signedOut('session-ended');
  }

  async function load(signal?: AbortSignal) {
    if (mutating) return state;
    const current = ++generation;
    const [discovery, session] = await Promise.all([
      api.request('GET /discovery', { signal }),
      api.request('GET /session', { signal }),
    ]);
    signal?.throwIfAborted();
    if (generation !== current) return state;
    if (session.authenticated) {
      const { user, session: active } = session;
      if (state.status !== 'signed-in' || state.session.id !== active.id) {
        api.sessionChanged();
      }
      publish({ status: 'signed-in', discovery, user, session: active });
    } else {
      const reason = state.status === 'signed-in'
        ? 'session-ended'
        : state.status === 'signed-out'
        ? state.reason
        : null;
      publish({
        status: 'signed-out',
        discovery,
        signIn: session.signIn,
        reason,
      });
    }
    return state;
  }

  function beginMutation() {
    if (mutating) {
      throw new Error('An admin session change is already in progress');
    }
    mutating = true;
    return ++generation;
  }

  async function signIn(fields: SignInFields, signal?: AbortSignal) {
    const current = beginMutation();
    signingIn = true;
    api.sessionChanged();
    try {
      const { user, session } = await api.request('POST /session', {
        body: { ...fields, use: 'cookie' },
        signal,
      });
      signal?.throwIfAborted();
      if (current === generation) {
        api.sessionChanged();
        publish({
          status: 'signed-in',
          discovery: state.discovery,
          user,
          session,
        });
      }
      return state;
    } catch (error) {
      if (
        generation === current && error instanceof AdminRequestError &&
        error.status === 403 && error.code === 'admin_disabled'
      ) {
        const reason = state.status === 'signed-out' ? state.reason : null;
        signedOut(reason, 'disabled');
      }
      throw error;
    } finally {
      signingIn = false;
      mutating = false;
    }
  }

  async function signOut(signal?: AbortSignal) {
    beginMutation();
    try {
      await api.request('DELETE /session', { signal });
    } catch (error) {
      if (!(error instanceof AdminRequestError && error.status === 401)) {
        throw error;
      }
    } finally {
      mutating = false;
    }
    signedOut('manual');
  }

  function sessions(signal?: AbortSignal) {
    return api.request('GET /sessions', { signal });
  }

  async function revokeSession(id: string, signal?: AbortSignal) {
    const current = state.status === 'signed-in' && state.session.id === id;
    // The current-session route also expires the browser cookie.
    if (current) return await signOut(signal);
    await api.request('DELETE /sessions/:id', { params: { id }, signal });
  }

  function dispose() {
    generation++;
    unsubscribe();
    listeners.clear();
  }

  return {
    get state() {
      return state;
    },
    load,
    signIn,
    signOut,
    sessionEnded,
    sessions,
    revokeSession,
    subscribe,
    dispose,
  };
}
