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
import { type B2Selection, destinationKinds } from '../../client/b2.ts';
import { recoveryKitAccept, takeSelectedFile } from '../../client/backups.ts';
import { formatUptimeLabel } from '../../protocol/format.ts';
import type {
  BackupDestinationTarget,
  BackupS3Config,
  BackupSftpConfig,
  BackupWebDavConfig,
} from '../../protocol/types.ts';
import {
  createSetupFlow,
  emptyRestoreTarget,
  homeReview,
  passwordConfirmation,
  publicMatrixUrl,
  restoreBlockReason,
  type RestoreDestinationKind,
  type SetupDefaults,
  type SetupState,
  setupStepLabel,
} from '../../client/setup.ts';
import { waitForLiveAdmin } from '../../platform/http.ts';
import { B2Fields } from '../components/B2Fields.tsx';
import { submitFields } from '../components/OperationsControls.tsx';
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

function Footer(
  props: {
    flow: Flow;
    busy: boolean;
    disabled?: boolean;
    children: JSX.Element;
  },
) {
  return (
    <footer class='setup-row'>
      <Button variant='outline' onClick={props.flow.back} disabled={props.busy}>
        Back
      </Button>
      <Button
        type='submit'
        variant='primary'
        disabled={props.busy || props.disabled}
      >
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
          <SetupMark role='restore' />
          <span>
            <strong>Restore from backup</strong>
            <small>
              Recover an existing Home server from a backup location and
              recovery kit before creating a new identity.
            </small>
          </span>
          <input
            type='radio'
            name='role'
            checked={props.state.role === 'restore'}
            onChange={() => props.flow.edit({ role: 'restore' })}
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
          : props.state.role === 'restore'
          ? 'Restore from backup'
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
  const review = () => homeReview(props.state);
  let advanced!: HTMLDetailsElement;
  function revealAdvanced() {
    advanced.open = true;
  }
  createEffect(() => props.state.error, (error) => {
    if (error && !props.state.adminUrl) revealAdvanced();
  });
  const free = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
    .format(disk.freeBytes / 1024 ** 3);
  return (
    <>
      <Intro title='Ready to start Home'>
        You'll sign in as{' '}
        <code>{review().matrixId}</code>. This Matrix ID is permanent.
      </Intro>
      <Show
        when={props.state.adminUrl}
        fallback={
          <>
            <dl class='setup-review'>
              <div>
                <dt>New rooms</dt>
                <dd>{review().rooms}</dd>
              </div>
              <div>
                <dt>Federation</dt>
                <dd>{review().federation}</dd>
              </div>
              <div>
                <dt>Media cache</dt>
                <dd>{review().cache}</dd>
              </div>
              <div>
                <dt>Admin address</dt>
                <dd>{review().address}</dd>
              </div>
            </dl>
            <details class='setup-advanced' ref={advanced}>
              <summary>Advanced settings</summary>
              <fieldset class='setup-form' disabled={props.state.busy}>
                <div class='setup-field'>
                  <div class='setup-row'>
                    <label for='setup-cache'>
                      Media cache cap<small>
                        {free} GiB free on disk - {disk.suggestedGiB}{' '}
                        GiB suggested
                      </small>
                    </label>
                    <div class='setup-unit'>
                      <input
                        id='setup-cache'
                        onInvalid={revealAdvanced}
                        type='number'
                        step='any'
                        min={0}
                        value={props.state.mediaGiB}
                        required
                        onInput={(event) =>
                          props.flow.edit({
                            mediaGiB: event.currentTarget.value,
                          })}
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
                      onInvalid={revealAdvanced}
                      value={props.state.adminBind}
                      required
                      spellcheck={false}
                      onInput={(event) =>
                        props.flow.edit({
                          adminBind: event.currentTarget.value,
                        })}
                    />
                  </label>
                  <label class='setup-field'>
                    Port
                    <input
                      type='number'
                      name='adminPort'
                      onInvalid={revealAdvanced}
                      min={1}
                      max={65535}
                      required
                      value={props.state.adminPort}
                      onInput={(event) =>
                        props.flow.edit({
                          adminPort: event.currentTarget.value,
                        })}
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
                      props.flow.edit({
                        federation: event.currentTarget.checked,
                      })}
                  />
                </label>
              </fieldset>
            </details>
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
    <fieldset class='setup-form' disabled={props.state.busy}>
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
    </fieldset>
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
          disabled={props.state.busy}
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

function updateRestoreConfig(
  props: { state: SetupState; flow: Flow },
  patch: Record<string, unknown>,
) {
  const target = props.state.restoreTarget;
  if (!('config' in target)) return;
  props.flow.edit({
    restoreTarget: {
      ...target,
      config: { ...target.config, ...patch },
    } as BackupDestinationTarget,
  });
}

function S3RestoreFields(props: { state: SetupState; flow: Flow }) {
  const config = () =>
    (props.state.restoreTarget as Extract<
      BackupDestinationTarget,
      { kind: 's3' }
    >)
      .config;
  const field = (name: keyof BackupS3Config, label: string, secret = false) => (
    <label class='setup-field'>
      {label}
      <input
        class='setup-mono'
        type={secret ? 'password' : 'text'}
        value={String(config()[name] ?? '')}
        required={name !== 'prefix' && name !== 'sessionToken'}
        autocomplete='off'
        spellcheck={false}
        onInput={(event) =>
          updateRestoreConfig(props, {
            [name]: event.currentTarget.value,
          })}
      />
    </label>
  );
  return (
    <>
      {field('endpoint', 'S3 endpoint')}
      <div class='setup-columns'>
        {field('bucket', 'Bucket')}
        {field('region', 'Region')}
      </div>
      {field('prefix', 'Prefix (optional)')}
      <label class='setup-toggle'>
        <span>
          Use path-style S3 URLs<small>
            Enable for MinIO, Garage, or S3 endpoints that do not support
            bucket-subdomain URLs.
          </small>
        </span>
        <input
          type='checkbox'
          role='switch'
          checked={config().pathStyle === true}
          onChange={(event) =>
            updateRestoreConfig(props, {
              pathStyle: event.currentTarget.checked,
            })}
        />
      </label>
      {field('accessKeyId', 'Access key ID')}
      {field('secretAccessKey', 'Secret access key', true)}
      {field('sessionToken', 'Session token (optional)', true)}
    </>
  );
}

function WebDavRestoreFields(props: { state: SetupState; flow: Flow }) {
  const config = () =>
    (props.state.restoreTarget as Extract<
      BackupDestinationTarget,
      { kind: 'webdav' }
    >)
      .config as BackupWebDavConfig;
  return (
    <>
      <label class='setup-field'>
        WebDAV URL
        <input
          class='setup-mono'
          type='url'
          required
          value={config().baseUrl}
          onInput={(event) =>
            updateRestoreConfig(props, { baseUrl: event.currentTarget.value })}
        />
      </label>
      <label class='setup-field'>
        Username (optional)
        <input
          autocomplete='off'
          value={config().username ?? ''}
          onInput={(event) =>
            updateRestoreConfig(props, { username: event.currentTarget.value })}
        />
      </label>
      <label class='setup-field'>
        Password (optional)
        <input
          type='password'
          autocomplete='off'
          value={config().password ?? ''}
          onInput={(event) =>
            updateRestoreConfig(props, { password: event.currentTarget.value })}
        />
      </label>
      <label class='setup-field'>
        Bearer token (optional)
        <input
          type='password'
          autocomplete='off'
          value={config().bearerToken ?? ''}
          onInput={(event) =>
            updateRestoreConfig(props, {
              bearerToken: event.currentTarget.value,
            })}
        />
      </label>
    </>
  );
}

function SftpRestoreFields(props: { state: SetupState; flow: Flow }) {
  const config = () =>
    (props.state.restoreTarget as Extract<
      BackupDestinationTarget,
      { kind: 'sftp' }
    >)
      .config as BackupSftpConfig;
  return (
    <>
      <div class='setup-columns'>
        <label class='setup-field'>
          SFTP host
          <input
            class='setup-mono'
            required
            value={config().host}
            onInput={(event) =>
              updateRestoreConfig(props, { host: event.currentTarget.value })}
          />
        </label>
        <label class='setup-field'>
          Port
          <input
            type='number'
            min={1}
            max={65535}
            value={config().port ?? ''}
            onInput={(event) =>
              updateRestoreConfig(props, {
                port: event.currentTarget.value
                  ? Number(event.currentTarget.value)
                  : undefined,
              })}
          />
        </label>
      </div>
      <label class='setup-field'>
        Username
        <input
          required
          autocomplete='off'
          value={config().username}
          onInput={(event) =>
            updateRestoreConfig(props, { username: event.currentTarget.value })}
        />
      </label>
      <label class='setup-field'>
        Repository path
        <input
          class='setup-mono'
          required
          value={config().rootPath}
          onInput={(event) =>
            updateRestoreConfig(props, { rootPath: event.currentTarget.value })}
        />
      </label>
      <label class='setup-field'>
        Host key SHA-256
        <input
          class='setup-mono'
          required
          value={config().hostKeySha256}
          onInput={(event) =>
            updateRestoreConfig(props, {
              hostKeySha256: event.currentTarget.value,
            })}
        />
      </label>
      <label class='setup-field'>
        Password (optional)
        <input
          type='password'
          autocomplete='off'
          value={config().password ?? ''}
          onInput={(event) =>
            updateRestoreConfig(props, { password: event.currentTarget.value })}
        />
      </label>
      <label class='setup-field'>
        Private key (optional)
        <textarea
          rows={3}
          autocomplete='off'
          spellcheck={false}
          value={config().privateKey ?? ''}
          onInput={(event) =>
            updateRestoreConfig(props, {
              privateKey: event.currentTarget.value,
            })}
        />
      </label>
      <label class='setup-field'>
        Key passphrase (optional)
        <input
          type='password'
          autocomplete='off'
          value={config().passphrase ?? ''}
          onInput={(event) =>
            updateRestoreConfig(props, {
              passphrase: event.currentTarget.value,
            })}
        />
      </label>
    </>
  );
}

function RestoreSource(props: {
  state: SetupState;
  flow: Flow;
  onSelection(selection?: B2Selection): void;
}) {
  if (!props.state.trustedTransport) {
    const page = new URL(location.href);
    const remotePort = page.port || (page.protocol === 'https:' ? '443' : '80');
    const localPort = Number(remotePort) < 1024 ? '18080' : remotePort;
    return (
      <>
        <Intro title='A secure connection is required'>
          Recovery codes and kits are never accepted over plain LAN HTTP. Open
          this page through HTTPS or an SSH loopback forward (then visit{' '}
          <code>{`http://127.0.0.1:${localPort}`}</code>), or recover offline on
          the server console.
        </Intro>
        <div class='setup-guidance'>
          <CopyCode
            label='SSH loopback forward'
            value={`ssh -L ${localPort}:127.0.0.1:${remotePort} user@${page.hostname}`}
            rows={2}
          />
          <CopyCode
            label='Offline recovery CLI'
            value='communico backup-recover'
            rows={1}
          />
        </div>
        <Button variant='outline' onClick={props.flow.back}>Back</Button>
      </>
    );
  }
  const target = () => props.state.restoreTarget;
  const targetRoot = () => {
    const current = target();
    return 'root' in current ? current.root : '';
  };
  return (
    <fieldset class='setup-form' disabled={props.state.busy}>
      <Intro title='Restore from backup'>
        Enter the one-use code printed by the setup console, choose the backup
        location, and load its recovery kit. Inspection does not change the
        destination or this machine.
      </Intro>
      <label class='setup-field'>
        Console recovery code
        <input
          type='password'
          name='recoveryCode'
          autocomplete='off'
          required
          value={props.state.recoveryCode}
          onInput={(event) =>
            props.flow.edit({ recoveryCode: event.currentTarget.value })}
        />
      </label>
      <label class='setup-field'>
        Server recovery kit
        <input
          type='file'
          name='recoveryKit'
          accept={recoveryKitAccept}
          required={!props.state.recoveryKit}
          onChange={(event) => {
            const file = takeSelectedFile(event.currentTarget);
            if (file) void props.flow.loadRecoveryKit(file);
          }}
        />
        <small>
          {props.state.recoveryKitName ||
            'Choose the saved .txt or .json file. It is never saved to browser storage.'}
        </small>
      </label>
      <label class='setup-field'>
        Backup destination
        <select
          name='restoreKind'
          value={target().kind}
          onChange={(event) =>
            props.flow.edit({
              restoreTarget: emptyRestoreTarget(
                event.currentTarget.value as RestoreDestinationKind,
              ),
            })}
        >
          <For each={destinationKinds}>
            {(kind) => <option value={kind.value}>{kind.label}</option>}
          </For>
        </select>
      </label>
      <Show
        when={'root' in target()}
        fallback={
          <Switch>
            <Match when={target().kind === 'b2'}>
              <B2Fields
                fieldClass='setup-field'
                busy={props.state.busy}
                scope={props.state.recoveryCode}
                discover={props.flow.findB2Buckets}
                onSelection={props.onSelection}
              />
            </Match>
            <Match when={target().kind === 's3'}>
              <S3RestoreFields state={props.state} flow={props.flow} />
            </Match>
            <Match when={target().kind === 'webdav'}>
              <WebDavRestoreFields state={props.state} flow={props.flow} />
            </Match>
            <Match when={target().kind === 'sftp'}>
              <SftpRestoreFields state={props.state} flow={props.flow} />
            </Match>
          </Switch>
        }
      >
        <label class='setup-field'>
          Mounted repository path
          <input
            class='setup-mono'
            required
            placeholder='/mnt/backups/communico'
            value={targetRoot()}
            onInput={(event) => {
              const current = target();
              if ('root' in current) {
                props.flow.edit({
                  restoreTarget: {
                    ...current,
                    root: event.currentTarget.value,
                  },
                });
              }
            }}
          />
        </label>
      </Show>
      <Footer
        flow={props.flow}
        busy={props.state.busy}
        disabled={!props.state.recoveryCode || !props.state.recoveryKit}
      >
        {props.state.busy ? 'Inspecting backup...' : 'Inspect backup'}
      </Footer>
    </fieldset>
  );
}

function RestorePreview(props: { state: SetupState; flow: Flow }) {
  return (
    <>
      <Intro title='Review Home backup'>
        Choose a recovery point and the settings for this replacement server.
        The old server must stay fenced so two writers never share an identity.
      </Intro>
      <Show when={!props.state.adminUrl}>
        <label class='setup-field'>
          Recovery point
          <select
            name='pointId'
            title={props.state.pointId}
            disabled={props.state.busy}
            onChange={(event) =>
              void props.flow.selectRestorePoint(event.currentTarget.value)}
          >
            <option value='' disabled selected={!props.state.pointId}>
              {props.state.busy
                ? 'Inspecting backup...'
                : 'Choose a recovery point'}
            </option>
            <For each={props.state.availablePoints}>
              {(pointId) => (
                <option
                  value={pointId}
                  selected={pointId === props.state.pointId}
                >
                  {pointId}
                </option>
              )}
            </For>
          </select>
        </label>
        <Show when={props.state.inspectionError}>
          <p class='setup-feedback' role='alert'>
            {props.state.inspectionError}{' '}
            Select the point again to retry or choose another.
          </p>
        </Show>
      </Show>
      <Show when={props.state.restorePreview}>
        {(preview) => (
          <>
            <div class='setup-restore-meta'>
              <strong>
                Verified recovery point:{' '}
                {new Date(preview().cutAt).toLocaleString()}
              </strong>
              <p class='setup-warning'>
                Changes since then (about{' '}
                {formatUptimeLabel(preview().lossWindowMs / 1000)}{' '}
                at inspection) may be lost. Restored users must sign in again.
              </p>
              <small>Restored store: {props.state.restoreStoreDir}</small>
            </div>
            <dl class='setup-restore-summary'>
              <div>
                <dt>Rooms</dt>
                <dd>{preview().counts.rooms}</dd>
              </div>
              <div>
                <dt>Account databases</dt>
                <dd>{preview().counts.accounts}</dd>
              </div>
              <div>
                <dt>Media items</dt>
                <dd>{preview().counts.media}</dd>
              </div>
              <div>
                <dt>Plaintext size</dt>
                <dd>{preview().totalBytes.toLocaleString()} bytes</dd>
              </div>
            </dl>
            <div class='setup-field'>
              <strong>Configuration categories</strong>
              <small>
                {preview().configCategories.join(', ') || 'None listed'}
              </small>
            </div>
            <div class='setup-field'>
              <strong>External dependencies</strong>
              <small>
                {preview().externalDependencies.join('; ') || 'None listed'}
              </small>
            </div>
            <Show when={preview().includesManagedHttpsKeys}>
              <label class='setup-toggle'>
                <span>
                  Restore managed HTTPS keys (required)<small>
                    Include private serving and ACME keys from this backup.
                  </small>
                </span>
                <input
                  type='checkbox'
                  required
                  disabled={props.state.busy}
                  checked={props.state.restoreManagedHttpsKeys}
                  onChange={(event) =>
                    props.flow.edit({
                      restoreManagedHttpsKeys: event.currentTarget.checked,
                    })}
                />
              </label>
            </Show>
          </>
        )}
      </Show>
      <Show
        when={!props.state.adminUrl}
        fallback={
          <p role='status'>
            {props.state.busy ? 'Restored Home is starting. ' : ''}
            <a href={props.state.adminUrl}>Open the Admin UI</a>
          </p>
        }
      >
        <Show when={props.state.restoreDraftCarried}>
          <p class='setup-warning'>
            These settings were carried over from an earlier draft. Check the
            domain, public URL and Admin IDs against this backup.
          </p>
        </Show>
        <label class='setup-field'>
          Matrix domain
          <input
            class='setup-mono'
            required
            disabled={props.state.busy}
            value={props.state.serverName}
            onInput={(event) =>
              props.flow.edit({ serverName: event.currentTarget.value })}
          />
        </label>
        <label class='setup-field'>
          Public Matrix URL
          <input
            type='url'
            required
            disabled={props.state.busy}
            value={publicMatrixUrl(props.state)}
            readonly={!props.state.urlOverride}
            onInput={(event) =>
              props.flow.edit({ customUrl: event.currentTarget.value })}
          />
        </label>
        <label class='setup-toggle setup-help'>
          Use a different address for Matrix clients
          <input
            type='checkbox'
            role='switch'
            disabled={props.state.busy}
            checked={props.state.urlOverride}
            onChange={(event) =>
              props.flow.edit({
                urlOverride: event.currentTarget.checked,
                customUrl: props.state.customUrl ||
                  `https://matrix.${props.state.serverName.trim()}`,
              })}
          />
        </label>
        <label class='setup-field'>
          Admin Matrix IDs (optional)
          <textarea
            rows={2}
            disabled={props.state.busy}
            placeholder='@mira:haven.example'
            value={props.state.adminUsers}
            onInput={(event) =>
              props.flow.edit({ adminUsers: event.currentTarget.value })}
          />
          <small>
            Leave blank to disable Admin sign-in. Existing accounts only. No
            administrator or password is created.
          </small>
        </label>
        <Show when={props.state.restoreDraftCarried}>
          <label class='setup-toggle setup-warning'>
            <span>
              I reviewed the Matrix identity and Admin access for this backup
            </span>
            <input
              type='checkbox'
              required
              disabled={props.state.busy || !props.state.restorePreview}
              checked={props.state.restoreDraftReviewed}
              onChange={(event) =>
                props.flow.edit({
                  restoreDraftReviewed: event.currentTarget.checked,
                })}
            />
          </label>
        </Show>
        <div class='setup-columns'>
          <label class='setup-field'>
            Media cache (GiB)
            <input
              type='number'
              disabled={props.state.busy}
              min={0}
              step='any'
              required
              value={props.state.mediaGiB}
              onInput={(event) =>
                props.flow.edit({ mediaGiB: event.currentTarget.value })}
            />
          </label>
          <label class='setup-field'>
            Admin UI port
            <input
              type='number'
              disabled={props.state.busy}
              min={1}
              max={65535}
              required
              value={props.state.adminPort}
              onInput={(event) =>
                props.flow.edit({ adminPort: event.currentTarget.value })}
            />
          </label>
        </div>
        <label class='setup-field'>
          Admin UI bind
          <input
            class='setup-mono'
            disabled={props.state.busy}
            required
            value={props.state.adminBind}
            onInput={(event) =>
              props.flow.edit({ adminBind: event.currentTarget.value })}
          />
        </label>
        <label class='setup-toggle'>
          <span>Encrypt rooms by default</span>
          <input
            type='checkbox'
            disabled={props.state.busy}
            role='switch'
            checked={props.state.encrypt}
            onChange={(event) =>
              props.flow.edit({ encrypt: event.currentTarget.checked })}
          />
        </label>
        <label class='setup-toggle'>
          <span>Federation</span>
          <input
            type='checkbox'
            disabled={props.state.busy}
            role='switch'
            checked={props.state.federation}
            onChange={(event) =>
              props.flow.edit({ federation: event.currentTarget.checked })}
          />
        </label>
        <label class='setup-toggle setup-warning'>
          <span>
            I confirm the old server, backup jobs, and public routes are stopped
          </span>
          <input
            type='checkbox'
            required
            disabled={props.state.busy || !props.state.restorePreview}
            checked={props.state.oldServerFenced}
            onChange={(event) =>
              props.flow.edit({ oldServerFenced: event.currentTarget.checked })}
          />
        </label>
        <Footer
          flow={props.flow}
          busy={props.state.busy}
          disabled={!!restoreBlockReason(props.state)}
        >
          {props.state.busy && props.state.restorePreview
            ? 'Restoring server...'
            : 'Restore Home'}
        </Footer>
      </Show>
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
  let selection: B2Selection | undefined;
  function submit(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    event.preventDefault();
    const source = state().step === 'restore-source' &&
      state().restoreTarget.kind === 'b2';
    void flow.submit(source ? submitFields(event) : undefined, selection);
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
                <Match when={state().step === 'restore-source'}>
                  <RestoreSource
                    state={state()}
                    flow={flow}
                    onSelection={(next) => selection = next}
                  />
                </Match>
                <Match when={state().step === 'restore-preview'}>
                  <RestorePreview state={state()} flow={flow} />
                </Match>
                <Match when={state().step === 'details'}>
                  <FacadeDetails state={state()} flow={flow} />
                </Match>
                <Match when={state().step === 'pair'}>
                  <FacadePairing state={state()} flow={flow} />
                </Match>
              </Switch>
              <Show
                when={state().step === 'restore-source' &&
                  state().inspectionError}
              >
                <p class='setup-feedback' role='alert'>
                  {state().inspectionError}
                </p>
              </Show>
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
