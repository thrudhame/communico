import { createSignal, Show } from 'solid-js';
import coast from '../../assets/coast-signin.webp';
import type { AuthState } from '../../client/auth.ts';
import type { SignInFields } from '../../protocol/types.ts';
import { Button } from '../primitives/Button.tsx';
import { StatusBanner } from '../primitives/StatusBanner.tsx';
import { Brand } from './Brand.tsx';

export function SignInScreen(props: {
  auth: AuthState;
  busy: boolean;
  error?: string;
  retryAfter: number;
  onSignIn(fields: SignInFields): void;
  onRetryDiscovery(): void;
}) {
  const signedOut = () =>
    props.auth.status === 'signed-out' ? props.auth : null;
  const disabled = () => signedOut()?.signIn === 'disabled';
  const waiting = () => props.busy || props.retryAfter > 0;
  const [visible, setVisible] = createSignal(false);

  function submit(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    event.preventDefault();
    setVisible(false);
    const fields = new FormData(event.currentTarget);
    props.onSignIn({
      username: String(fields.get('username') ?? '').trim(),
      password: String(fields.get('password') ?? ''),
    });
  }

  return (
    <main class='sign-in'>
      <div class='sign-in__scenery' aria-hidden='true'>
        <div class='sign-in__coast-left'>
          <img src={coast} alt='' />
        </div>
        <div class='sign-in__coast-right'>
          <img src={coast} alt='' />
        </div>
      </div>
      <section class='sign-in__sheet' aria-labelledby='sign-in-title'>
        <Brand />
        <header class='sign-in__title'>
          <h1 id='sign-in-title'>Admin sign-in</h1>
          <Show when={props.auth.discovery?.serverName}>
            {(server) => <p>Use your Matrix account on {server()}.</p>}
          </Show>
        </header>
        <Show when={signedOut()?.reason === 'session-ended'}>
          <StatusBanner tone='info'>
            Your admin session ended. Sign in again to continue.
          </StatusBanner>
        </Show>
        <Show when={props.error && !props.retryAfter}>
          <StatusBanner>{props.error}</StatusBanner>
        </Show>
        <Show when={props.auth.status === 'unchecked'}>
          <Show
            when={!props.busy && props.error}
            fallback={<p role='status'>Contacting the admin listener...</p>}
          >
            <Button onClick={props.onRetryDiscovery}>Retry connection</Button>
          </Show>
        </Show>
        <Show when={disabled()}>
          <StatusBanner>
            Admin sign-in is disabled. Add a local Matrix ID to{' '}
            <code>users</code> under <code>[admin]</code> in{' '}
            <code>communico.toml</code>. The server reloads the file
            automatically.
          </StatusBanner>
          <Button onClick={props.onRetryDiscovery} disabled={props.busy}>
            Check again
          </Button>
        </Show>
        <Show when={signedOut() && !disabled()}>
          <form class='sign-in__form' onSubmit={submit}>
            <label>
              Username or Matrix ID
              <input
                name='username'
                autocomplete='username'
                autocapitalize='none'
                spellcheck={false}
                required
                disabled={waiting()}
              />
              <Show when={props.auth.discovery?.serverName}>
                {(server) => (
                  <small>For example, mira or @mira:{server()}</small>
                )}
              </Show>
            </label>
            <div class='sign-in__password'>
              <label for='sign-in-password'>Password</label>
              <input
                id='sign-in-password'
                name='password'
                type={visible() ? 'text' : 'password'}
                autocomplete='current-password'
                required
                disabled={waiting()}
              />
              <Button
                variant='link'
                disabled={waiting()}
                onClick={() => setVisible(!visible())}
              >
                {visible() ? 'Hide' : 'Show'}
              </Button>
            </div>
            <Show when={props.retryAfter > 0}>
              <StatusBanner>
                Too many sign-in attempts. Try again in {props.retryAfter}s.
              </StatusBanner>
            </Show>
            <Button variant='primary' type='submit' disabled={waiting()}>
              {props.busy ? 'Signing in...' : 'Sign in'}
            </Button>
          </form>
        </Show>
      </section>
    </main>
  );
}
