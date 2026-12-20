import { render } from '@solidjs/web';
import { createEffect, createSignal, onCleanup, Show } from 'solid-js';
import {
  type ConsoleState,
  createAdminConsole,
} from './client/admin-console.ts';
import { createAdminApi } from './client/api.ts';
import { browserAdminFetch } from './platform/http.ts';
import { watchAdminHash } from './platform/router.ts';
import { openAdminSocket, watchBrowserOnline } from './platform/websocket.ts';
import { AppShell } from './ui/shell/AppShell.tsx';
import { SignInScreen } from './ui/shell/SignInScreen.tsx';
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
if (root) render(App, root);
