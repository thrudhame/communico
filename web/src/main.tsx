import { render } from '@solidjs/web';
import { createEffect, createSignal, onCleanup, Show } from 'solid-js';
import {
  type ConsoleState,
  createAdminConsole,
} from './client/admin-console.ts';
import { createAdminApi } from './client/api.ts';
import type { SetupDefaults } from './client/setup.ts';
import { browserAdminFetch } from './platform/http.ts';
import { watchAdminHash } from './platform/router.ts';
import { openAdminSocket, watchBrowserOnline } from './platform/websocket.ts';
import { AppShell } from './ui/shell/AppShell.tsx';
import { SignInScreen } from './ui/shell/SignInScreen.tsx';
import { SetupFlow } from './ui/setup/SetupFlow.tsx';
import './ui/tokens.css';
import './ui/primitives.css';
import './ui/layout.css';
import './ui/settings.css';
import './ui/operations.css';

function App() {
  const [snapshot, publish] = createSignal<ConsoleState>();
  const admin = createAdminConsole(
    createAdminApi(browserAdminFetch),
    openAdminSocket,
    location.origin,
    publish,
  );
  const state = () => snapshot() ?? admin.state;
  const identity = () => {
    const auth = state().auth;
    return auth.status === 'signed-in' ? auth : null;
  };

  createEffect(() => true, function start() {
    onCleanup(watchAdminHash(admin.setRoute));
    onCleanup(watchBrowserOnline(admin.setOnline));
    void admin.start();
  });
  onCleanup(admin.dispose);

  return (
    <Show
      when={identity()}
      fallback={
        <SignInScreen
          auth={state().auth}
          busy={state().signInBusy}
          error={state().signInError}
          retryAfter={state().retryAfter}
          onSignIn={admin.signIn}
          onRetryDiscovery={admin.start}
        />
      }
    >
      {(signedIn) => (
        <AppShell state={state()} identity={signedIn()} actions={admin} />
      )}
    </Show>
  );
}

const root = document.getElementById('app');
async function boot(root: HTMLElement) {
  const api = createAdminApi(browserAdminFetch);
  const status = await api.request('GET /setup/status', {
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  if (status?.setupRequired === true) {
    const defaults: SetupDefaults = status;
    render(() => <SetupFlow api={api} defaults={defaults} />, root);
  } else render(App, root);
}

if (root) void boot(root);
