import type { JSX } from '@solidjs/web';
import {
  createEffect,
  createSignal,
  For,
  Match,
  onCleanup,
  Show,
  Switch,
} from 'solid-js';
import coast from '../../assets/coast-signin.webp';
import buoyBackdrop from '../../assets/buoy-backdrop.webp';
import type { AdminApi } from '../../client/api.ts';
import {
  createSetupFlow,
  passwordConfirmation,
  publicMatrixUrl,
  type SetupDefaults,
  type SetupState,
  setupStepLabel,
} from '../../client/setup.ts';
import { waitForLiveAdmin } from '../../platform/http.ts';
import { Button } from '../primitives/Button.tsx';
import { CopyCode } from './CopyCode.tsx';
import { SetupMark } from './SetupMarks.tsx';
import './setup.css';

type Flow = ReturnType<typeof createSetupFlow>;

function Intro(props: { title: string; children: JSX.Element }) {
  let heading!: HTMLHeadingElement;
  createEffect(() => true, () => heading.focus({ preventScroll: true }));
  return (
    <header class='setup-intro'>
      <h1 ref={heading} tabindex={-1}>{props.title}</h1>
      <p>{props.children}</p>
    </header>
  );
}

function Footer(props: { flow: Flow; busy: boolean; children: JSX.Element }) {
  return (
    <footer class='setup-row'>
      <Button variant='outline' onClick={props.flow.back} disabled={props.busy}>
        Back
      </Button>
      <Button type='submit' variant='primary' disabled={props.busy}>
        {props.children}
      </Button>
    </footer>
  );
}

function Welcome(props: { state: SetupState; flow: Flow }) {
  return (
    <>
      <Intro title='Welcome to Communico'>
        What are you setting up on this machine?
      </Intro>
      <fieldset class='setup-roles' aria-label='Server role'>
        <label class='setup-choice'>
          <SetupMark role='home' />
          <span>
            <strong>Home server</strong>
            <small>
              Start here. Home stores your accounts, rooms and messages. It
              works on its own.
            </small>
          </span>
          <input
            type='radio'
            name='role'
            checked={props.state.role === 'home'}
            onChange={() => props.flow.edit({ role: 'home' })}
          />
        </label>
        <label class='setup-choice'>
          <SetupMark role='facade' />
          <span>
            <strong>Facade node</strong>
            <small>
              Give an existing Home server a public address on a separate
              machine.
            </small>
          </span>
          <input
            type='radio'
            name='role'
            checked={props.state.role === 'facade'}
            onChange={() => props.flow.edit({ role: 'facade' })}
          />
        </label>
      </fieldset>
      <Button type='submit' variant='primary'>
        {props.state.role === 'home'
          ? 'Set up Home server'
          : 'Set up Facade node'}
      </Button>
    </>
  );
}

function Domain(props: { state: SetupState; flow: Flow }) {
  return (
    <>
      <Intro title='Your Matrix domain'>
        This is the part of every Matrix ID after the colon.
      </Intro>
      <label class='setup-field'>
        Matrix domain
        <input
          class='setup-mono'
          name='serverName'
          placeholder='haven.example'
          value={props.state.serverName}
          onInput={(event) =>
            props.flow.edit({ serverName: event.currentTarget.value })}
          spellcheck={false}
          pattern='[^\s\/:]+\.[^\s\/:]+'
          required
        />
        <small>
          Example ID:{' '}
          <code>@mira:{props.state.serverName.trim() || 'haven.example'}</code>
        </small>
      </label>
      <p class='setup-warning'>
        <strong>This domain is permanent.</strong>{' '}
        You can't change it after setup. Use a domain you control.
      </p>
      <div class='setup-field'>
        <label class='setup-field'>
          Public Matrix URL
          <input
            type='url'
            name='publicUrl'
            placeholder='https://haven.example'
            value={publicMatrixUrl(props.state)}
            readonly={!props.state.urlOverride}
            pattern='https://.+'
            required
            onInput={(event) =>
              props.flow.edit({ customUrl: event.currentTarget.value })}
          />
        </label>
        <label class='setup-toggle setup-help'>
          Use a different address for Matrix clients
          <input
            type='checkbox'
            role='switch'
            checked={props.state.urlOverride}
            onChange={(event) =>
              props.flow.edit({
                urlOverride: event.currentTarget.checked,
                customUrl: props.state.customUrl ||
                  `https://matrix.${props.state.serverName.trim()}`,
              })}
          />
        </label>
      </div>
      <Footer flow={props.flow} busy={props.state.busy}>Continue</Footer>
    </>
  );
}

function Account(props: { state: SetupState; flow: Flow }) {
  return (
    <>
      <Intro title='First admin account'>
        You'll sign in to the Admin UI automatically when setup finishes.
      </Intro>
      <label class='setup-field'>
        Username
        <input
          class='setup-mono'
          name='username'
          value={props.state.username}
          autocomplete='username'
          spellcheck={false}
          pattern='[a-z0-9._=+\/\-]+'
          required
          onInput={(event) =>
            props.flow.edit({ username: event.currentTarget.value })}
        />
        <small>
          <code>
            @{props.state.username || 'mira'}:{props.state.serverName.trim()}
          </code>
        </small>
      </label>
      <label class='setup-field'>
        Display name (optional)
        <input
          name='displayName'
          value={props.state.displayName}
          onInput={(event) =>
            props.flow.edit({ displayName: event.currentTarget.value })}
        />
      </label>
      <label class='setup-field'>
        Password
        <input
          type='password'
          name='password'
          autocomplete='new-password'
          required
          value={props.state.password}
          onInput={(event) =>
            props.flow.edit({ password: event.currentTarget.value })}
        />
      </label>
      <label class='setup-field'>
        Confirm password
        <input
          type='password'
          name='confirmation'
          autocomplete='new-password'
          required
          value={props.state.confirmation}
          aria-invalid={passwordConfirmation(props.state) ? 'true' : 'false'}
          onInput={(event) =>
            props.flow.edit({ confirmation: event.currentTarget.value })}
        />
        <Show when={props.state.confirmation}>
          <small
            class={passwordConfirmation(props.state)
              ? 'setup-feedback'
              : 'setup-match'}
            role='status'
          >
            {passwordConfirmation(props.state) || 'Passwords match.'}
          </small>
        </Show>
      </label>
      <Footer flow={props.flow} busy={props.state.busy}>Review settings</Footer>
    </>
  );
}

function HomeSettings(
  props: { state: SetupState; flow: Flow; defaults: SetupDefaults },
) {
  const disk = props.defaults.disk;
  const free = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
    .format(disk.freeBytes / 1024 ** 3);
  return (
    <>
      <Intro title='Essential settings'>
        Ready to start <code>{props.state.serverName}</code> as{' '}
        <code>@{props.state.username}:{props.state.serverName}</code>.
      </Intro>
      <Show
        when={props.state.adminUrl}
        fallback={
          <>
            <div class='setup-field'>
              <div class='setup-row'>
                <label for='setup-cache'>
                  Media cache cap<small>
                    {free} GiB free on disk - {disk.suggestedGiB} GiB suggested
                  </small>
                </label>
                <div class='setup-unit'>
                  <input
                    id='setup-cache'
                    type='number'
                    step='any'
                    min={0}
                    value={props.state.mediaGiB}
                    required
                    onInput={(event) =>
                      props.flow.edit({ mediaGiB: event.currentTarget.value })}
                  />
                  GiB
                </div>
              </div>
              <div
                class='setup-tiers'
                role='group'
                aria-label='Media cache presets'
              >
                <For each={disk.tiersGiB}>
                  {(tier) => (
                    <Button
                      variant='outline'
                      aria-pressed={tier === Number(props.state.mediaGiB)
                        ? 'true'
                        : 'false'}
                      onClick={() =>
                        props.flow.edit({ mediaGiB: String(tier) })}
                    >
                      {tier} GiB
                    </Button>
                  )}
                </For>
              </div>
            </div>
            <div class='setup-columns'>
              <label class='setup-field'>
                Admin UI bind
                <input
                  class='setup-mono'
                  name='adminBind'
                  value={props.state.adminBind}
                  required
                  spellcheck={false}
                  onInput={(event) =>
                    props.flow.edit({ adminBind: event.currentTarget.value })}
                />
              </label>
              <label class='setup-field'>
                Port
                <input
                  type='number'
                  name='adminPort'
                  min={1}
                  max={65535}
                  required
                  value={props.state.adminPort}
                  onInput={(event) =>
                    props.flow.edit({ adminPort: event.currentTarget.value })}
                />
              </label>
            </div>
            <label class='setup-toggle'>
              <span>
                Encrypt rooms by default<small>
                  Protect new rooms with end-to-end encryption.
                </small>
              </span>
              <input
                type='checkbox'
                role='switch'
                checked={props.state.encrypt}
                onChange={(event) =>
                  props.flow.edit({ encrypt: event.currentTarget.checked })}
              />
            </label>
            <label class='setup-toggle'>
              <span>
                Federation<small>
                  Turn on to talk to other servers once your federation TLS
                  certificate and key are configured.
                </small>
              </span>
              <input
                type='checkbox'
                role='switch'
                checked={props.state.federation}
                onChange={(event) =>
                  props.flow.edit({ federation: event.currentTarget.checked })}
              />
            </label>
            <Footer flow={props.flow} busy={props.state.busy}>
              {props.state.busy ? 'Starting Home...' : 'Finish & start server'}
            </Footer>
          </>
        }
      >
        {(url) => (
          <p role='status'>
            {props.state.busy ? 'Home is starting. ' : ''}
            <a href={url()}>Open the Admin UI</a>
          </p>
        )}
      </Show>
    </>
  );
}

const acmeChoices = {
  production: [
    'Production ACME',
    'Get and renew a publicly trusted certificate automatically.',
  ],
  staging: [
    'Staging ACME',
    'For testing only. Clients will not trust this certificate.',
  ],
  off: ['Off', 'Provide HTTPS through your own TLS configuration.'],
} as const;

function FacadeDetails(props: { state: SetupState; flow: Flow }) {
  return (
    <>
      <Intro title='Facade details'>
        Use the same Matrix domain as your Home server.
      </Intro>
      <label class='setup-field'>
        Matrix domain
        <input
          class='setup-mono'
          name='facadeDomain'
          placeholder='haven.example'
          required
          spellcheck={false}
          value={props.state.facadeDomain}
          onInput={(event) =>
            props.flow.edit({ facadeDomain: event.currentTarget.value })}
        />
      </label>
      <div class='setup-columns'>
        <label class='setup-field'>
          Node ID
          <input
            class='setup-mono'
            name='nodeId'
            pattern='[A-Za-z0-9_]+'
            required
            spellcheck={false}
            value={props.state.nodeId}
            onInput={(event) =>
              props.flow.edit({ nodeId: event.currentTarget.value })}
          />
        </label>
        <label class='setup-field'>
          Link port
          <input
            type='number'
            name='linkPort'
            min={1}
            max={65535}
            required
            value={props.state.linkPort}
            onInput={(event) =>
              props.flow.edit({ linkPort: event.currentTarget.value })}
          />
        </label>
      </div>
      <label class='setup-field'>
        Public facade URL
        <input
          type='url'
          name='facadeUrl'
          placeholder='https://edge.haven.example:8443'
          pattern='https://.+'
          required
          value={props.state.facadeUrl}
          onInput={(event) =>
            props.flow.edit({ facadeUrl: event.currentTarget.value })}
        />
      </label>
      <fieldset class='setup-field'>
        <legend>Managed TLS</legend>
        <div class='setup-segments'>
          <For each={Object.keys(acmeChoices) as (keyof typeof acmeChoices)[]}>
            {(mode) => (
              <label>
                <input
                  type='radio'
                  name='acme'
                  checked={props.state.acme === mode}
                  onChange={() => props.flow.edit({ acme: mode })}
                />
                {acmeChoices[mode][0]}
              </label>
            )}
          </For>
        </div>
        <small role='status'>{acmeChoices[props.state.acme][1]}</small>
      </fieldset>
      <Footer flow={props.flow} busy={props.state.busy}>
        {props.state.busy ? 'Preparing facade...' : 'Continue to pairing'}
      </Footer>
    </>
  );
}

function FacadePairing(props: { state: SetupState; flow: Flow }) {
  return (
    <>
      <Intro title='Pair with Home'>
        Communico created the link certificate and node identity for{' '}
        <code>{props.state.nodeId}</code>. No SSH needed.
      </Intro>
      <div class='setup-field'>
        <CopyCode
          label='Facade Pairing Code'
          value={props.state.facadeCode ?? ''}
          rows={3}
        />
        <small>
          In Home's Admin UI, go to Facade &amp; TLS and choose Pair a facade.
          Paste this code there.
        </small>
      </div>
      <label class='setup-field'>
        Home Enrollment Code
        <textarea
          name='homeCode'
          rows={3}
          placeholder='communico-home-v1:...'
          required
          spellcheck={false}
          value={props.state.homeCode}
          onInput={(event) =>
            props.flow.edit({ homeCode: event.currentTarget.value })}
        />
      </label>
      <Footer flow={props.flow} busy={props.state.busy}>
        {props.state.busy ? 'Starting facade...' : 'Complete & start facade'}
      </Footer>
    </>
  );
}

export function SetupFlow(props: { api: AdminApi; defaults: SetupDefaults }) {
  const [snapshot, publish] = createSignal<SetupState>();
  const flow = createSetupFlow(
    props.api,
    props.defaults,
    location.href,
    publish,
    waitForLiveAdmin,
    (url) => location.replace(url),
  );
  const state = () => snapshot() ?? flow.state;
  onCleanup(flow.dispose);
  function submit(event: SubmitEvent) {
    event.preventDefault();
    void flow.submit();
  }
  return (
    <main
      class={['setup-page', state().role === 'facade' && 'setup-page--facade']}
    >
      <div class='setup-scene' aria-hidden='true'>
        <img class='setup-coast-left' src={coast} alt='' />
        <img class='setup-coast-right' src={coast} alt='' />
        <img class='setup-buoy-backdrop' src={buoyBackdrop} alt='' />
      </div>
      <article class='setup-card setup-surface'>
        <header class='setup-row'>
          <div class='setup-brand'>
            <SetupMark role={state().role} />communico
          </div>
          <span class='setup-step'>{setupStepLabel(state())}</span>
        </header>
        <Show
          when={state().step === 'live'}
          fallback={
            <form
              class='setup-form'
              onSubmit={submit}
              aria-busy={state().busy ? 'true' : 'false'}
            >
              <Switch>
                <Match when={state().step === 'welcome'}>
                  <Welcome state={state()} flow={flow} />
                </Match>
                <Match when={state().step === 'domain'}>
                  <Domain state={state()} flow={flow} />
                </Match>
                <Match when={state().step === 'account'}>
                  <Account state={state()} flow={flow} />
                </Match>
                <Match when={state().step === 'settings'}>
                  <HomeSettings
                    state={state()}
                    flow={flow}
                    defaults={props.defaults}
                  />
                </Match>
                <Match when={state().step === 'details'}>
                  <FacadeDetails state={state()} flow={flow} />
                </Match>
                <Match when={state().step === 'pair'}>
                  <FacadePairing state={state()} flow={flow} />
                </Match>
              </Switch>
              <Show when={state().error}>
                <p class='setup-feedback' role='alert'>{state().error}</p>
              </Show>
            </form>
          }
        >
          <Intro title='Facade is live'>
            <code>{state().nodeId}</code> is ready to link to{' '}
            <code>{state().facadeDomain}</code>.
          </Intro>
          <p class='setup-success'>
            <strong>Setup port closed.</strong> You can close this tab.
          </p>
        </Show>
      </article>
    </main>
  );
}
