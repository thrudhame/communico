import { render } from '@solidjs/web';
import {
  createEffect,
  createSignal,
  Match,
  onCleanup,
  Show,
  Switch,
} from 'solid-js';
import {
  type ConsoleState,
  createAdminConsole,
} from './client/admin-console.ts';
import { createAdminApi } from './client/api.ts';
import { readSetupStatus } from './client/setup.ts';
import { browserAdminFetch } from './platform/http.ts';
import { watchAdminHash } from './platform/router.ts';
import { openAdminSocket, watchBrowserOnline } from './platform/websocket.ts';
import type { SetupStatus } from './protocol/types.ts';
import { Button } from './ui/primitives/Button.tsx';
import { StatusBanner } from './ui/primitives/StatusBanner.tsx';
import { AppShell } from './ui/shell/AppShell.tsx';
import { Brand } from './ui/shell/Brand.tsx';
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

function Bootstrap() {
  const api = createAdminApi(browserAdminFetch);
  const [status, setStatus] = createSignal<SetupStatus>();
  const [failed, setFailed] = createSignal(false);
  const lifetime = new AbortController();
  onCleanup(() => lifetime.abort());
  const setup = () => {
    const confirmed = status();
    return confirmed?.setupRequired === true ? confirmed : undefined;
  };

  async function detectSetup() {
    setFailed(false);
    const signal = AbortSignal.any([
      lifetime.signal,
      AbortSignal.timeout(5000),
    ]);
    try {
      const confirmed = await readSetupStatus(api, signal);
      if (!lifetime.signal.aborted) setStatus(confirmed);
    } catch {
      if (!lifetime.signal.aborted) setFailed(true);
    }
  }
  createEffect(() => true, () => void detectSetup());

  return (
    <Switch
      fallback={
        <main class='sign-in'>
          <section class='sign-in__sheet' aria-label='Communico startup'>
            <Brand />
            <Show
              when={failed()}
              fallback={<p role='status'>Checking setup status...</p>}
            >
              <StatusBanner>
                Could not check Communico's setup status.
              </StatusBanner>
              <Button variant='primary' onClick={detectSetup}>
                Retry connection
              </Button>
            </Show>
          </section>
        </main>
      }
    >
      <Match when={setup()}>
        {(defaults) => <SetupFlow api={api} defaults={defaults()} />}
      </Match>
      <Match when={status()?.setupRequired === false}>
        <App />
      </Match>
    </Switch>
  );
}

const root = document.getElementById('app');
if (root) render(Bootstrap, root);
