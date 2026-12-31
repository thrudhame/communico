import type { JSX } from '@solidjs/web';
import { createSignal, For, Match, Show, Switch } from 'solid-js';
import {
  activeBackupJob,
  backupJobPhaseLabels,
  type BackupsState,
  checklistFromAnchor,
  type createBackupsView,
  defaultDestinationName,
  destinationSpace,
  formatBackupBytes,
  formatBudgetGiB,
  formatComparisonDuration,
  formatCutAge,
  formatLocalBackupTime,
  formatRecoveryChecklist,
  formatSignedBytes,
  formatSignedNumber,
  formatStaleAfterHours,
  localTimeZone,
  notificationChannel,
  recoveryKitAccept,
  recoveryKitFilename,
  schedulePreset,
  scheduleWallTime,
  sortedTimelinePoints,
  takeSelectedFile,
} from '../../client/backups.ts';
import {
  type B2Selection,
  type DestinationKind,
  destinationKinds,
} from '../../client/b2.ts';
import type {
  BackupCatalogPoint,
  BackupDestination,
  BackupKitChecklist,
  BackupPointComparison,
  BackupStatus,
} from '../../protocol/types.ts';
import { B2Fields } from '../components/B2Fields.tsx';
import { BackupProtection } from '../components/BackupProtection.tsx';
import { submitFields } from '../components/OperationsControls.tsx';
import { Button } from '../primitives/Button.tsx';
import { ConfirmDialog } from '../primitives/ConfirmDialog.tsx';
import { Icon } from '../primitives/Icon.tsx';
import { Pill } from '../primitives/Pill.tsx';
import { Select } from '../primitives/Select.tsx';
import { Sheet } from '../primitives/Sheet.tsx';
import { StatusBanner } from '../primitives/StatusBanner.tsx';
import { ScreenTitle } from './ScreenTitle.tsx';

type BackupActions = ReturnType<typeof createBackupsView>;
type FormSubmit = SubmitEvent & { currentTarget: HTMLFormElement };
type EditorState = NonNullable<BackupsState['editor']>;
type DialogState = NonNullable<BackupsState['dialog']>;

const schedulePresets = [
  { value: '15m', label: 'Every 15 minutes' },
  { value: '30m', label: 'Every 30 minutes' },
  { value: '1h', label: 'Hourly' },
  { value: '6h', label: 'Every 6 hours' },
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'custom', label: 'Custom interval' },
] as const;
const weekdays = [
  { value: '0', label: 'Sunday' },
  { value: '1', label: 'Monday' },
  { value: '2', label: 'Tuesday' },
  { value: '3', label: 'Wednesday' },
  { value: '4', label: 'Thursday' },
  { value: '5', label: 'Friday' },
  { value: '6', label: 'Saturday' },
] as const;

function Checklist(props: { checklist: BackupKitChecklist }) {
  return (
    <pre class='backup-checklist'>{formatRecoveryChecklist(props.checklist)}</pre>
  );
}

function RecoveryKitSheet(props: {
  kit: NonNullable<BackupsState['kit']>;
  actions: BackupActions;
}) {
  const busy = () =>
    props.kit.step === 'generating' || props.kit.step === 'confirming';
  return (
    <Sheet
      title={props.kit.rotate
        ? 'Replace the server recovery kit'
        : 'Create a server recovery kit'}
      subtitle='The private identity is generated and decrypted only in this browser. Setup and rotation upload only its public recipient.'
      class='backup-sheet'
      busy={busy()}
      onDismiss={props.actions.closeKit}
    >
      <div class='backup-sheet__body'>
        <Show when={props.kit.step === 'generating'}>
          <p role='status'>Generating a recovery identity and challenge...</p>
        </Show>
        <Show when={props.kit.step === 'blocked'}>
          <StatusBanner>{props.kit.error}</StatusBanner>
        </Show>
        <Show when={props.kit.step === 'download'}>
          <p>
            Save <code>{recoveryKitFilename}</code> before continuing.
          </p>
          <Show when={props.kit.error}>
            <p class='operation-error' role='alert'>{props.kit.error}</p>
          </Show>
          <Button variant='primary' onClick={props.actions.downloadPendingKit}>
            Download recovery kit
          </Button>
        </Show>
        <Show
          when={props.kit.step === 'reopen' || props.kit.step === 'confirming'}
        >
          <div class='backup-kit-step'>
            <h3>Check your recovery kit</h3>
            <p>
              Reopen <code>{recoveryKitFilename}</code>{' '}
              to confirm you saved it. Keep it private and offline, separate
              from your backups. Only the decrypted random response is sent back
              for confirmation.
            </p>
            <label class='operation-field'>
              Recovery kit file
              <input
                class='operation-input'
                type='file'
                accept={recoveryKitAccept}
                disabled={busy()}
                onChange={(event) => {
                  const file = takeSelectedFile(event.currentTarget);
                  void props.actions.confirmKit(file);
                }}
              />
            </label>
          </div>
        </Show>
        <Show when={props.kit.error && props.kit.step !== 'blocked'}>
          <p class='operation-error' role='alert'>{props.kit.error}</p>
        </Show>
        <Show when={props.kit.challenge}>
          {(challenge) => (
            <details class='backup-checklist-details'>
              <summary>Printable, non-secret recovery checklist</summary>
              <Checklist checklist={challenge().checklist} />
              <Button variant='outline' onClick={props.actions.printChecklist}>
                Print checklist
              </Button>
            </details>
          )}
        </Show>
        <p class='operation-note'>
          This is the <strong>server recovery key</strong>. Each user's
          <strong>chat history recovery key</strong>{' '}
          is separate and remains user-owned.
        </p>
      </div>
    </Sheet>
  );
}

function RecoverySummary(props: {
  status: BackupStatus;
  actions: BackupActions;
}) {
  const anchor = () => props.status.anchor;
  return (
    <section class='backup-recovery'>
      <div class='backup-section-heading'>
        <div>
          <h2>Server recovery key</h2>
          <p class='operation-note'>
            Required for every automated destination. It is not a chat history
            recovery key.
          </p>
        </div>
        <Button variant='outline' onClick={props.actions.beginKit}>
          {anchor() ? 'Replace recovery kit' : 'Create recovery kit'}
        </Button>
      </div>
      <Show when={anchor()}>
        {(current) => (
          <div class='backup-recovery__details'>
            <p>
              Status: <strong>{current().status.replaceAll('_', ' ')}</strong>
              {' '}
              | Epoch: {current().epoch}
            </p>
            <p class='backup-fingerprint'>
              Recipient fingerprint:{' '}
              <code>{current().recipientFingerprint}</code>
            </p>
            <Show when={current().retiredEpochs.length > 0}>
              <StatusBanner tone='info'>
                Keep the previous kit until a backup from the new epoch passes a
                storage check.
              </StatusBanner>
            </Show>
            <details class='backup-checklist-details'>
              <summary>Printable, non-secret recovery checklist</summary>
              <Checklist checklist={checklistFromAnchor(current())} />
              <Button variant='outline' onClick={props.actions.printChecklist}>
                Print checklist
              </Button>
            </details>
          </div>
        )}
      </Show>
    </section>
  );
}

function BackupOptions(props: {
  status: BackupStatus;
  state: BackupsState;
  actions: BackupActions;
}) {
  const busy = () => props.state.busy.includes('backup-options');
  return (
    <section class='backup-options'>
      <div class='backup-section-heading'>
        <div>
          <h2>Backup contents</h2>
          <p class='operation-note'>
            Managed HTTPS material is excluded by default and changes apply to
            new recovery points.
          </p>
        </div>
      </div>
      <label class='operation-check'>
        <input
          type='checkbox'
          checked={props.status.includeManagedHttpsKeys}
          disabled={busy()}
          aria-describedby='backup-managed-https-note'
          onChange={(event) =>
            void props.actions.setIncludeManagedHttpsKeys(
              event.currentTarget.checked,
            )}
        />
        Include managed HTTPS certificates and ACME keys
      </label>
      <p class='operation-note' id='backup-managed-https-note'>
        Avoids certificate re-issuance on restore, but anyone holding both the
        recovery kit and backup repository can decrypt the server's serving TLS
        private keys.
      </p>
    </section>
  );
}

function TargetFields(props: {
  kind: DestinationKind;
  mountFields: JSX.Element;
  discover: BackupActions['findB2Buckets'];
  onSelection(selection?: B2Selection): void;
  existing?: BackupDestination;
  busy: boolean;
}) {
  const local = () => {
    const target = props.existing?.target;
    return target && 'root' in target ? target : undefined;
  };
  const s3 = () => {
    const target = props.existing?.target;
    return target?.kind === 's3' ? target.config : undefined;
  };
  const sftp = () => {
    const target = props.existing?.target;
    return target?.kind === 'sftp' ? target.config : undefined;
  };
  const webdav = () => {
    const target = props.existing?.target;
    return target?.kind === 'webdav' ? target.config : undefined;
  };
  return (
    <Switch>
      <Match when={['local', 'smb', 'nfs'].includes(props.kind)}>
        <label class='operation-field backup-form-grid__wide'>
          Repository path
          <input
            class='operation-input'
            name='root'
            value={local()?.root ?? ''}
            placeholder='/mnt/backup/communico'
            required
            disabled={props.busy}
          />
        </label>
        <Show when={props.kind !== 'local'}>
          {props.mountFields}
          <label class='operation-check backup-form-grid__wide'>
            <input
              name='sameMachineWarning'
              type='checkbox'
              checked={local()?.sameMachineWarning ?? false}
              disabled={props.busy}
            />
            Show an "Only on this machine" warning for this path
          </label>
        </Show>
        <p class='operation-note backup-form-grid__wide'>
          <Show
            when={props.kind === 'local'}
            fallback='Mount the SMB or NFS share on the server before saving. This form does not mount it. Set the expected device from stat -c %d /mount/path so a missing mount stops backup writes.'
          >
            Use a separate disk. Communico warns you if the backup is on the
            same device as the server data.
          </Show>
        </p>
      </Match>
      <Match when={props.kind === 'b2'}>
        <B2Fields
          fieldClass='operation-field'
          busy={props.busy}
          discover={props.discover}
          onSelection={props.onSelection}
        />
      </Match>
      <Match when={props.kind === 's3'}>
        <label class='operation-field backup-form-grid__wide'>
          Endpoint
          <input
            class='operation-input'
            name='endpoint'
            type='url'
            value={s3()?.endpoint ?? ''}
            placeholder='https://s3.example.com'
            required
            disabled={props.busy}
          />
        </label>
        <label class='operation-field'>
          Bucket
          <input
            class='operation-input'
            name='bucket'
            value={s3()?.bucket ?? ''}
            required
            disabled={props.busy}
          />
        </label>
        <label class='operation-field'>
          Region
          <input
            class='operation-input'
            name='region'
            value={s3()?.region ?? ''}
            required
            disabled={props.busy}
          />
        </label>
        <label class='operation-field'>
          Prefix (optional)
          <input
            class='operation-input'
            name='prefix'
            value={s3()?.prefix ?? ''}
            disabled={props.busy}
          />
        </label>
        <label class='operation-field'>
          Access key ID
          <input
            class='operation-input'
            name='accessKeyId'
            autocomplete='off'
            value={s3()?.accessKeyId ?? ''}
            required
            disabled={props.busy}
          />
        </label>
        <label class='operation-field'>
          Secret access key
          <input
            class='operation-input'
            name='secretAccessKey'
            type='password'
            autocomplete='new-password'
            required
            disabled={props.busy}
          />
        </label>
        <label class='operation-field'>
          Session token (optional)
          <input
            class='operation-input'
            name='sessionToken'
            type='password'
            autocomplete='new-password'
            disabled={props.busy}
          />
        </label>
        <label class='operation-check'>
          <input
            name='pathStyle'
            type='checkbox'
            checked={s3()?.pathStyle ?? false}
            disabled={props.busy}
          />
          Use path-style requests
        </label>
      </Match>
      <Match when={props.kind === 'sftp'}>
        <label class='operation-field'>
          Host
          <input
            class='operation-input'
            name='host'
            value={sftp()?.host ?? ''}
            required
            disabled={props.busy}
          />
        </label>
        <label class='operation-field'>
          Port
          <input
            class='operation-input'
            name='port'
            type='number'
            min='1'
            value={sftp()?.port ?? ''}
            disabled={props.busy}
          />
        </label>
        <label class='operation-field'>
          Username
          <input
            class='operation-input'
            name='username'
            autocomplete='off'
            value={sftp()?.username ?? ''}
            required
            disabled={props.busy}
          />
        </label>
        <label class='operation-field'>
          Password (optional)
          <input
            class='operation-input'
            name='password'
            type='password'
            autocomplete='new-password'
            disabled={props.busy}
          />
        </label>
        <label class='operation-field backup-form-grid__wide'>
          SHA-256 host key fingerprint
          <input
            class='operation-input'
            name='hostKeySha256'
            value={sftp()?.hostKeySha256 ?? ''}
            placeholder='SHA256:...'
            required
            disabled={props.busy}
          />
        </label>
        <label class='operation-field backup-form-grid__wide'>
          Remote repository path
          <input
            class='operation-input'
            name='rootPath'
            value={sftp()?.rootPath ?? ''}
            required
            disabled={props.busy}
          />
        </label>
        <label class='operation-field backup-form-grid__wide'>
          Private key (optional)
          <textarea
            class='operation-input'
            name='privateKey'
            rows={4}
            spellcheck={false}
            disabled={props.busy}
          />
        </label>
        <label class='operation-field'>
          Private-key passphrase (optional)
          <input
            class='operation-input'
            name='passphrase'
            type='password'
            autocomplete='new-password'
            disabled={props.busy}
          />
        </label>
        <label class='operation-field'>
          Connect timeout (ms)
          <input
            class='operation-input'
            name='connectTimeoutMs'
            type='number'
            min='1'
            value={sftp()?.connectTimeoutMs ?? ''}
            disabled={props.busy}
          />
        </label>
        <label class='operation-field'>
          Operation timeout (ms)
          <input
            class='operation-input'
            name='operationTimeoutMs'
            type='number'
            min='1'
            value={sftp()?.operationTimeoutMs ?? ''}
            disabled={props.busy}
          />
        </label>
      </Match>
      <Match when={props.kind === 'webdav'}>
        <label class='operation-field backup-form-grid__wide'>
          Base URL
          <input
            class='operation-input'
            name='baseUrl'
            type='url'
            value={webdav()?.baseUrl ?? ''}
            placeholder='https://dav.example.com/backups'
            required
            disabled={props.busy}
          />
        </label>
        <label class='operation-field'>
          Username (optional)
          <input
            class='operation-input'
            name='username'
            autocomplete='off'
            value={webdav()?.username ?? ''}
            disabled={props.busy}
          />
        </label>
        <label class='operation-field'>
          Password (optional)
          <input
            class='operation-input'
            name='password'
            type='password'
            autocomplete='new-password'
            disabled={props.busy}
          />
        </label>
        <label class='operation-field backup-form-grid__wide'>
          Bearer token (optional)
          <input
            class='operation-input'
            name='bearerToken'
            type='password'
            autocomplete='new-password'
            disabled={props.busy}
          />
        </label>
      </Match>
    </Switch>
  );
}

function DestinationSheet(props: {
  editor: EditorState;
  state: BackupsState;
  actions: BackupActions;
}) {
  const existing = () =>
    props.state.status?.destinations.find((destination) =>
      destination.id === props.editor.destinationId
    );
  const [kind, setKind] = createSignal<DestinationKind>(
    existing()?.target.kind ?? 'local',
  );
  let selection: B2Selection | undefined;
  const [name, setName] = createSignal(existing()?.name);
  const [enabled, setEnabled] = createSignal(existing()?.enabled ?? true);
  const [scheduled, setScheduled] = createSignal(
    existing()?.schedule.enabled ?? true,
  );
  const automatic = () => enabled() && scheduled();
  const [preset, setPreset] = createSignal(
    existing() ? schedulePreset(existing()!.schedule) : '15m',
  );
  const [includeTarget, setIncludeTarget] = createSignal(false);
  const editingTarget = () => !existing() || includeTarget();
  const zone = localTimeZone();
  const busy = () => props.state.busy.includes('destination-save');
  const target = existing()?.target;
  const mount = target && 'root' in target ? target : undefined;
  const [device, setDevice] = createSignal(String(mount?.expectedDev ?? ''));
  const [label, setLabel] = createSignal(mount?.mountLabel ?? '');
  function MountFields() {
    return (
      <>
        <label class='operation-field'>
          Expected mount device (optional)
          <input
            class='operation-input'
            name='expectedDev'
            type='number'
            min='0'
            value={device()}
            onInput={(event) => setDevice(event.currentTarget.value)}
            disabled={busy()}
          />
        </label>
        <label class='operation-field'>
          Mount label (optional)
          <input
            class='operation-input'
            name='mountLabel'
            value={label()}
            onInput={(event) => setLabel(event.currentTarget.value)}
            disabled={busy()}
          />
        </label>
      </>
    );
  }
  const intervalMinutes = () => {
    const rule = existing()?.schedule.rule;
    return rule?.kind === 'interval' ? rule.intervalMinutes : 60;
  };
  const initialRule = existing()?.schedule.rule;
  const [weekday, setWeekday] = createSignal(
    String(initialRule?.kind === 'weekly' ? initialRule.weekday : 0),
  );
  function submit(event: FormSubmit) {
    void props.actions.saveDestination(submitFields(event), selection);
  }
  return (
    <Sheet
      title={existing() ? `Edit ${existing()!.name}` : 'Add backup destination'}
      subtitle='Test storage before starting automatic backups.'
      class='backup-sheet backup-destination-sheet'
      busy={busy()}
      onDismiss={props.actions.closeEditor}
    >
      <form class='backup-sheet__body' onSubmit={submit}>
        <Show when={existing()}>
          <label class='operation-check'>
            <input
              name='includeTarget'
              type='checkbox'
              checked={includeTarget()}
              onChange={(event) =>
                setIncludeTarget(event.currentTarget.checked)}
              disabled={busy()}
            />
            Change the destination connection and re-enter its credentials
          </label>
          <Show when={includeTarget()}>
            <StatusBanner>
              Changing the connection resets this destination's local timeline.
              It does not erase the old repository.
            </StatusBanner>
          </Show>
        </Show>
        <Show when={editingTarget()}>
          <div class='backup-form-grid'>
            <div class='operation-field backup-form-grid__wide'>
              <span>Destination type</span>
              <Select
                name='kind'
                label='Destination type'
                options={destinationKinds}
                value={kind()}
                onChange={(value) => setKind(value as DestinationKind)}
                disabled={busy()}
              />
            </div>
            <TargetFields
              kind={kind()}
              mountFields={<MountFields />}
              existing={existing()}
              busy={busy()}
              discover={props.actions.findB2Buckets}
              onSelection={(next) => selection = next}
            />
          </div>
        </Show>
        <div class='backup-schedule'>
          <Show when={!existing()}>
            <p>
              Recommended: <strong>Every 15 minutes</strong>
              <br />
              Keep 10 recent, 7 daily, 4 weekly and 6 monthly backups.
            </p>
          </Show>
          <details class='backup-customize' open={!!existing()}>
            <summary>Customize</summary>
            <div class='backup-form-grid'>
              <Show when={editingTarget() && kind() === 'local'}>
                <MountFields />
              </Show>
              <Show when={!existing()}>
                <label class='operation-field'>
                  Destination ID (optional)
                  <input
                    class='operation-input'
                    name='id'
                    pattern='[A-Za-z0-9][A-Za-z0-9._\-]{0,127}'
                    placeholder='Generated automatically'
                    disabled={busy()}
                  />
                </label>
              </Show>
              <label class='operation-field'>
                Display name
                <input
                  class='operation-input'
                  name='name'
                  value={name() ?? defaultDestinationName(kind())}
                  onInput={(event) => setName(event.currentTarget.value)}
                  required
                  disabled={busy()}
                />
              </label>
              <label class='operation-check backup-form-grid__wide'>
                <input
                  name='destinationEnabled'
                  type='checkbox'
                  checked={enabled()}
                  onChange={(event) => setEnabled(event.currentTarget.checked)}
                  disabled={busy()}
                />
                Destination enabled
              </label>
            </div>
            <fieldset class='backup-fieldset' disabled={busy()}>
              <legend>Schedule</legend>
              <div class='backup-form-grid'>
                <div class='operation-field'>
                  <span>Cadence</span>
                  <Select
                    name='schedulePreset'
                    label='Backup cadence'
                    options={schedulePresets}
                    value={preset()}
                    onChange={setPreset}
                  />
                </div>
                <Show when={preset() === 'custom'}>
                  <label class='operation-field'>
                    Interval minutes
                    <input
                      class='operation-input'
                      name='intervalMinutes'
                      type='number'
                      min='1'
                      value={intervalMinutes()}
                      required
                    />
                  </label>
                </Show>
                <Show when={preset() === 'daily' || preset() === 'weekly'}>
                  <label class='operation-field'>
                    Local wall time
                    <input
                      class='operation-input'
                      name='wallTime'
                      type='time'
                      value={existing()
                        ? scheduleWallTime(existing()!.schedule)
                        : '03:00'}
                      required
                    />
                  </label>
                </Show>
                <Show when={preset() === 'weekly'}>
                  <div class='operation-field'>
                    <span>Weekday</span>
                    <Select
                      name='weekday'
                      label='Weekly backup weekday'
                      options={weekdays}
                      value={weekday()}
                      onChange={setWeekday}
                    />
                  </div>
                </Show>
                <label class='operation-field'>
                  Schedule time zone
                  <input
                    class='operation-input'
                    name='scheduleTimeZone'
                    value={existing()?.schedule.timeZone ?? zone}
                    required
                  />
                </label>
                <label class='operation-check backup-form-grid__wide'>
                  <input
                    name='scheduleEnabled'
                    type='checkbox'
                    checked={scheduled()}
                    onChange={(event) =>
                      setScheduled(event.currentTarget.checked)}
                  />
                  Automatic schedule enabled
                </label>
              </div>
            </fieldset>
            <fieldset class='backup-fieldset' disabled={busy()}>
              <legend>Retention and storage budget</legend>
              <div class='backup-form-grid backup-form-grid--counts'>
                <label class='operation-field'>
                  Recent points<input
                    class='operation-input'
                    name='recent'
                    type='number'
                    min='0'
                    value={existing()?.retention.recent ?? 10}
                    required
                  />
                </label>
                <label class='operation-field'>
                  Hourly buckets<input
                    class='operation-input'
                    name='hourly'
                    type='number'
                    min='0'
                    value={existing()?.retention.hourly ?? 0}
                    required
                  />
                </label>
                <label class='operation-field'>
                  Daily buckets<input
                    class='operation-input'
                    name='daily'
                    type='number'
                    min='0'
                    value={existing()?.retention.daily ?? 7}
                    required
                  />
                </label>
                <label class='operation-field'>
                  Weekly buckets<input
                    class='operation-input'
                    name='weekly'
                    type='number'
                    min='0'
                    value={existing()?.retention.weekly ?? 4}
                    required
                  />
                </label>
                <label class='operation-field'>
                  Monthly buckets<input
                    class='operation-input'
                    name='monthly'
                    type='number'
                    min='0'
                    value={existing()?.retention.monthly ?? 6}
                    required
                  />
                </label>
                <label class='operation-field'>
                  Retention time zone<input
                    class='operation-input'
                    name='retentionTimeZone'
                    value={existing()?.retention.timeZone ?? zone}
                    required
                  />
                </label>
                <label class='operation-field'>
                  Budget in GiB (optional)<input
                    class='operation-input'
                    name='budgetGiB'
                    type='number'
                    min='0'
                    step='any'
                    value={formatBudgetGiB(existing()?.retention)}
                    placeholder='No budget'
                  />
                </label>
              </div>
            </fieldset>
          </details>
        </div>
        <Show when={props.state.error}>
          <p class='operation-error' role='alert'>{props.state.error}</p>
        </Show>
        <footer class='confirm-dialog__actions'>
          <Button disabled={busy()} onClick={props.actions.closeEditor}>
            Cancel
          </Button>
          <Button type='submit' variant='primary' disabled={busy()}>
            {busy()
              ? 'Saving...'
              : existing()
              ? 'Save destination'
              : automatic()
              ? 'Enable automatic backups'
              : 'Add destination'}
          </Button>
        </footer>
      </form>
    </Sheet>
  );
}

function DestinationCard(props: {
  destination: BackupDestination;
  state: BackupsState;
  kitActive: boolean;
  actions: BackupActions;
}) {
  const destination = () => props.destination;
  const health = () =>
    props.state.health?.destinations.find((row) => row.id === destination().id);
  const job = () => activeBackupJob(props.state.status, destination().id);
  const space = () => destinationSpace(destination());
  const busy = (key: string) => {
    const prefix = `${key}:${destination().id}`;
    return props.state.busy.some((candidate) =>
      candidate === prefix || candidate.startsWith(`${prefix}:`)
    );
  };
  return (
    <article class='backup-card'>
      <header class='backup-card__header'>
        <div>
          <h3>{destination().name}</h3>
          <code>{destination().id}</code>
        </div>
        <div class='backup-card__badges'>
          <Show when={destination().warning}>
            <Pill tone='warning'>{destination().warning}</Pill>
          </Show>
          <Show when={destination().paused}>
            <Pill tone='neutral'>Paused</Pill>
          </Show>
          <Show when={!destination().enabled}>
            <Pill tone='neutral'>Disabled</Pill>
          </Show>
        </div>
      </header>
      <dl class='backup-facts'>
        <div>
          <dt>Verified recovery point</dt>
          <dd>
            <Show
              when={health()?.cutAt}
              fallback={health() ? 'Not verified' : 'Unavailable'}
            >
              {(cutAt) => (
                <>
                  {formatLocalBackupTime(cutAt())}
                  <small>{formatCutAge(cutAt())}</small>
                </>
              )}
            </Show>
          </dd>
        </div>
        <div>
          <dt>Next run</dt>
          <dd>
            {destination().paused
              ? 'Paused'
              : !destination().enabled || !destination().schedule.enabled
              ? 'Schedule disabled'
              : formatLocalBackupTime(destination().runtime.nextDueAt)}
          </dd>
        </div>
        <div>
          <dt>Repository space used</dt>
          <dd>{space().used}</dd>
        </div>
        <div>
          <dt>Budget</dt>
          <dd class={space().overBudget ? 'operation-error' : undefined}>
            {space().remaining}
          </dd>
        </div>
        <div>
          <dt>Health</dt>
          <dd>
            <Show when={health()} fallback='Unavailable'>
              {(row) => row().problems.join('. ') || 'Backup verified'}
            </Show>
            <Show when={destination().runtime.lastError}>
              <small>{destination().runtime.lastError}</small>
            </Show>
          </dd>
        </div>
      </dl>
      <Show when={destination().runtime.lastRemedy}>
        <p class='operation-note'>{destination().runtime.lastRemedy}</p>
      </Show>
      <Show when={job()}>
        {(active) => (
          <div class='backup-job' role='status'>
            <strong>{backupJobPhaseLabels[active().phase]}</strong>
            <span>{formatBackupBytes(active().bytesSent)} sent</span>
            <span>
              {active().uploadedObjects} uploaded, {active().reusedObjects}{' '}
              reused
            </span>
            <Button
              variant='outline'
              disabled={busy('cancel')}
              onClick={() => props.actions.cancelDestination(destination().id)}
            >
              Cancel safely
            </Button>
          </div>
        )}
      </Show>
      <div class='backup-card__actions'>
        <Button
          variant='primary'
          disabled={!props.kitActive || !!job() || busy('run')}
          onClick={() => props.actions.runDestination(destination())}
        >
          Back up now
        </Button>
        <Button
          variant='outline'
          disabled={busy('pause')}
          onClick={() => props.actions.togglePause(destination())}
        >
          {destination().paused ? 'Resume' : 'Pause'}
        </Button>
        <Show when={destination().runtime.lastError}>
          <Button
            variant='outline'
            disabled={!props.kitActive || !!job() || busy('run')}
            onClick={() => props.actions.retryDestination(destination())}
          >
            Retry
          </Button>
        </Show>
        <Button
          variant='outline'
          disabled={!destination().runtime.lastProtectedPointId ||
            busy('scrub')}
          onClick={() => props.actions.scrubDestination(destination().id)}
        >
          Verify storage
        </Button>
        <Button
          variant='outline'
          disabled={!destination().runtime.lastProtectedPointId}
          onClick={() =>
            props.actions.openDialog({
              kind: 'drill',
              destinationId: destination().id,
              pointId: destination().runtime.lastProtectedPointId!,
            })}
        >
          Practice restore
        </Button>
        <Button
          variant='outline'
          onClick={() => props.actions.openEditor(destination().id)}
        >
          Edit schedule & retention
        </Button>
        <Button
          variant='link'
          onClick={() => props.actions.selectTimeline(destination().id)}
        >
          Timeline
        </Button>
      </div>
      <div class='backup-card__actions'>
        <Button
          variant='link'
          disabled={busy('test')}
          onClick={() =>
            props.actions.testDestination(destination().id, 'read_only')}
        >
          Test read-only
        </Button>
        <Button
          variant='link'
          disabled={busy('test')}
          onClick={() =>
            props.actions.testDestination(destination().id, 'writer')}
        >
          Test writer
        </Button>
      </div>
      <details class='backup-danger'>
        <summary>Connection and repository danger zone</summary>
        <div class='backup-card__actions'>
          <Button
            variant='danger-link'
            onClick={() =>
              props.actions.openDialog({
                kind: 'remove',
                destinationId: destination().id,
              })}
          >
            Remove connection (keeps backups)
          </Button>
          <Button
            variant='danger-link'
            onClick={() =>
              props.actions.openDialog({
                kind: 'erase',
                destinationId: destination().id,
              })}
          >
            Erase repository
          </Button>
        </div>
      </details>
    </article>
  );
}

function VerificationBadges(props: { point: BackupCatalogPoint }) {
  return (
    <div class='backup-point__badges'>
      <Pill tone='info'>Uploaded</Pill>
      <Show when={props.point.storageCheckedAt}>
        <Pill tone='info'>Storage checked</Pill>
      </Show>
      <Show when={props.point.restoreTestedAt}>
        <Pill tone='info'>Restore tested</Pill>
      </Show>
      <Show when={props.point.pinned}>
        <Pill tone='warning'>Pinned</Pill>
      </Show>
    </div>
  );
}

function Comparison(props: { comparison: BackupPointComparison }) {
  const comparison = () => props.comparison;
  return (
    <div class='backup-comparison'>
      <h3>Point comparison</h3>
      <dl class='backup-facts'>
        <div>
          <dt>Time between cuts</dt>
          <dd>{formatComparisonDuration(comparison().cutAtDeltaMs)}</dd>
        </div>
        <div>
          <dt>Rooms</dt>
          <dd>{formatSignedNumber(comparison().roomsDelta)}</dd>
        </div>
        <div>
          <dt>Account databases</dt>
          <dd>{formatSignedNumber(comparison().accountsDelta)}</dd>
        </div>
        <div>
          <dt>Media items</dt>
          <dd>{formatSignedNumber(comparison().mediaDelta)}</dd>
        </div>
        <div>
          <dt>Bytes added</dt>
          <dd>{formatSignedBytes(comparison().totalBytesDelta)}</dd>
        </div>
        <div>
          <dt>Unique bytes</dt>
          <dd>{formatSignedBytes(comparison().uniqueBytesDelta)}</dd>
        </div>
      </dl>
      <p>
        Config categories added:{' '}
        {comparison().addedConfigCategories.join(', ') || 'None'}
      </p>
      <p>
        Config categories removed:{' '}
        {comparison().removedConfigCategories.join(', ') || 'None'}
      </p>
    </div>
  );
}

function Timeline(props: { state: BackupsState; actions: BackupActions }) {
  const points = () => sortedTimelinePoints(props.state.points);
  return (
    <section class='backup-timeline'>
      <div class='backup-section-heading'>
        <div>
          <h2>Recovery timeline</h2>
          <p class='operation-note'>
            Cut time describes protected data, not when the upload finished.
          </p>
        </div>
        <Button
          variant='outline'
          disabled={props.state.compareIds.length !== 2 ||
            props.state.busy.some((key) => key.startsWith('compare:'))}
          onClick={props.actions.compareSelected}
        >
          Compare selected points
        </Button>
      </div>
      <Show when={(props.state.status?.destinations.length ?? 0) > 1}>
        <div
          class='backup-timeline__tabs'
          role='group'
          aria-label='Timeline destination'
        >
          <For each={props.state.status?.destinations}>
            {(destination) => (
              <Button
                variant='link'
                aria-pressed={props.state.timelineId === destination.id
                  ? 'true'
                  : 'false'}
                onClick={() => props.actions.selectTimeline(destination.id)}
              >
                {destination.name}
              </Button>
            )}
          </For>
        </div>
      </Show>
      <Show when={props.state.retentionPreview}>
        {(preview) => (
          <p class='operation-note'>
            Retention preview: {preview().keepingCount} points kept,{' '}
            {preview().retiring.length} retiring.
            <Show when={preview().budgetExceeded}>
              Protected points exceed the budget by{' '}
              {formatBackupBytes(preview().shortfallBytes)}.
            </Show>
          </p>
        )}
      </Show>
      <Show when={props.state.timelineLoading}>
        <p role='status'>Loading timeline...</p>
      </Show>
      <Show when={props.state.timelineError}>
        <StatusBanner>
          {props.state.timelineError}{' '}
          <Button variant='link' onClick={props.actions.refresh}>Retry</Button>
        </StatusBanner>
      </Show>
      <div class='backup-points'>
        <For
          each={points()}
          fallback={
            <Show
              when={props.state.timelineId && !props.state.timelineLoading &&
                !props.state.timelineError}
            >
              <p class='operation-note'>
                No recovery points for this destination.
              </p>
            </Show>
          }
        >
          {(point) => {
            const retiring = () =>
              props.state.retentionPreview?.retiring.find((entry) =>
                entry.id === point.pointId
              );
            return (
              <article class='backup-point'>
                <label class='backup-point__compare'>
                  <input
                    type='checkbox'
                    checked={props.state.compareIds.includes(point.pointId)}
                    onChange={() => props.actions.toggleCompare(point.pointId)}
                  />
                  <span>Compare</span>
                </label>
                <div class='backup-point__body'>
                  <div class='backup-point__title'>
                    <h3>
                      {point.label ??
                        `${point.kind[0].toUpperCase()}${
                          point.kind.slice(1)
                        } point`}
                    </h3>
                    <code>{point.pointId}</code>
                  </div>
                  <p>
                    Cut: {formatLocalBackupTime(point.cutAt)}{' '}
                    ({formatCutAge(point.cutAt)})
                  </p>
                  <Show when={point.maintenanceLinkId}>
                    <p>
                      Maintenance link: <code>{point.maintenanceLinkId}</code>
                    </p>
                  </Show>
                  <p class='operation-note'>
                    {point.counts.rooms} rooms | {point.counts.accounts}{' '}
                    account databases | {point.counts.media} media items |{' '}
                    {formatBackupBytes(point.totalBytes)} total
                  </p>
                  <VerificationBadges point={point} />
                  <Show when={retiring()}>
                    {(expiry) => (
                      <p class='operation-note'>
                        Retention: {expiry().action === 'thin_budget'
                          ? 'budget thinning'
                          : 'expiry'} would reclaim{' '}
                        {formatBackupBytes(expiry().reclaimableUniqueBytes)}.
                      </p>
                    )}
                  </Show>
                </div>
                <div class='backup-point__actions'>
                  <Button
                    variant='link'
                    disabled={props.state.busy.includes(`pin:${point.pointId}`)}
                    onClick={() => props.actions.setPointPinned(point)}
                  >
                    {point.pinned ? 'Unpin' : 'Pin'}
                  </Button>
                  <Button
                    variant='link'
                    onClick={() =>
                      props.actions.openDialog({
                        kind: 'drill',
                        destinationId: point.destinationId,
                        pointId: point.pointId,
                      })}
                  >
                    Practice restore
                  </Button>
                </div>
              </article>
            );
          }}
        </For>
      </div>
      <Show when={props.state.comparison}>
        {(comparison) => <Comparison comparison={comparison()} />}
      </Show>
    </section>
  );
}

function Notifications(props: { state: BackupsState; actions: BackupActions }) {
  const status = () => props.state.status;
  const matrix = () => notificationChannel(status(), 'matrix');
  const webhook = () => notificationChannel(status(), 'webhook');
  const ntfy = () => notificationChannel(status(), 'ntfy');
  const busy = () => props.state.busy.includes('notifications-save');
  function save(event: FormSubmit) {
    void props.actions.saveNotifications(submitFields(event));
  }
  function test(event: FormSubmit) {
    const fields = submitFields(event);
    void props.actions.sendTestNotification(fields.destinationId);
  }
  return (
    <section class='backup-notifications'>
      <div class='backup-section-heading'>
        <div>
          <h2>Alerts and heartbeat</h2>
          <p class='operation-note'>
            Saving replaces the channel list. Saved tokens are never shown;
            enter a token to set it or leave it blank for none.
          </p>
        </div>
      </div>
      <form class='backup-form-grid' onSubmit={save}>
        <label class='operation-check backup-form-grid__wide'>
          <input
            name='adminChannel'
            type='checkbox'
            checked={!!notificationChannel(status(), 'admin')}
            disabled={busy()}
          />
          Admin notifications
        </label>
        <label class='operation-check backup-form-grid__wide'>
          <input
            name='matrixChannel'
            type='checkbox'
            checked={!!matrix()}
            disabled={busy()}
          />
          Matrix room notifications
        </label>
        <label class='operation-field backup-form-grid__wide'>
          Matrix room ID
          <input
            class='operation-input'
            name='matrixRoomId'
            value={matrix()?.roomId ?? ''}
            placeholder='!ops:example.org'
            disabled={busy()}
          />
        </label>
        <label class='operation-check backup-form-grid__wide'>
          <input
            name='webhookChannel'
            type='checkbox'
            checked={!!webhook()}
            disabled={busy()}
          />
          Webhook notifications
        </label>
        <label class='operation-field backup-form-grid__wide'>
          Webhook URL
          <input
            class='operation-input'
            name='webhookUrl'
            type='url'
            value={webhook()?.url ?? ''}
            disabled={busy()}
          />
        </label>
        <label class='operation-field backup-form-grid__wide'>
          Webhook bearer token
          <input
            class='operation-input'
            name='webhookToken'
            type='password'
            autocomplete='new-password'
            disabled={busy()}
          />
        </label>
        <label class='operation-check backup-form-grid__wide'>
          <input
            name='ntfyChannel'
            type='checkbox'
            checked={!!ntfy()}
            disabled={busy()}
          />
          ntfy notifications
        </label>
        <label class='operation-field'>
          ntfy URL
          <input
            class='operation-input'
            name='ntfyUrl'
            type='url'
            value={ntfy()?.url ?? ''}
            disabled={busy()}
          />
        </label>
        <label class='operation-field'>
          Topic (optional)
          <input
            class='operation-input'
            name='ntfyTopic'
            value={ntfy()?.topic ?? ''}
            disabled={busy()}
          />
        </label>
        <label class='operation-field backup-form-grid__wide'>
          ntfy bearer token
          <input
            class='operation-input'
            name='ntfyToken'
            type='password'
            autocomplete='new-password'
            disabled={busy()}
          />
        </label>
        <label class='operation-check backup-form-grid__wide'>
          <input
            name='heartbeatEnabled'
            type='checkbox'
            checked={!!status()?.notifications.heartbeat}
            disabled={busy()}
          />
          External heartbeat monitoring
        </label>
        <label class='operation-field backup-form-grid__wide'>
          Heartbeat URL
          <input
            class='operation-input'
            name='heartbeatUrl'
            type='url'
            value={status()?.notifications.heartbeat?.url ?? ''}
            disabled={busy()}
          />
        </label>
        <label class='operation-field'>
          Heartbeat bearer token
          <input
            class='operation-input'
            name='heartbeatToken'
            type='password'
            autocomplete='new-password'
            disabled={busy()}
          />
        </label>
        <label class='operation-field'>
          Mark protection stale after (hours)
          <input
            class='operation-input'
            name='staleAfterHours'
            type='number'
            min='0.000001'
            step='any'
            value={formatStaleAfterHours(status())}
            required
            disabled={busy()}
          />
        </label>
        <div class='backup-form-grid__wide'>
          <Button
            type='submit'
            variant='primary'
            disabled={busy() || !status()}
          >
            {busy() ? 'Saving...' : 'Save notification settings'}
          </Button>
        </div>
      </form>
      <Show when={status() && status()!.destinations.length > 0}>
        <form class='backup-test-notification' onSubmit={test}>
          <label class='operation-field'>
            Test destination
            <select class='operation-input' name='destinationId' required>
              <For each={status()?.destinations}>
                {(destination) => (
                  <option value={destination.id}>{destination.name}</option>
                )}
              </For>
            </select>
          </label>
          <Button
            type='submit'
            variant='outline'
            disabled={props.state.busy.includes('notifications-test')}
          >
            Send Test Notification
          </Button>
        </form>
      </Show>
      <Show when={(status()?.recentNotificationDeliveries.length ?? 0) > 0}>
        <ul class='backup-deliveries'>
          <For each={status()?.recentNotificationDeliveries}>
            {(delivery) => (
              <li class={delivery.ok ? undefined : 'operation-error'}>
                {delivery.channelId}:{' '}
                {delivery.ok ? 'Delivered' : delivery.error ?? 'Failed'} at{' '}
                {formatLocalBackupTime(delivery.attemptedAt)}
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}

function DestinationDialog(
  props: { state: BackupsState; actions: BackupActions },
) {
  const dialog = () => props.state.dialog!;
  const busy = () => props.state.busy.some((key) => key.startsWith('dialog:'));
  const drillPointId = () => {
    const current = dialog();
    return current.kind === 'drill' ? current.pointId : '';
  };
  function erase(event: FormSubmit) {
    const fields = submitFields(event);
    void props.actions.eraseDestination(
      dialog().destinationId,
      fields.confirmId,
    );
  }
  function drill(event: FormSubmit) {
    event.preventDefault();
    if (dialog().kind !== 'drill') return;
    const input = event.currentTarget.elements.namedItem('kit');
    const file = input instanceof HTMLInputElement
      ? takeSelectedFile(input)
      : undefined;
    const data = new FormData(event.currentTarget);
    void props.actions.drillDestination(
      dialog().destinationId,
      String(data.get('pointId') ?? ''),
      file,
    );
  }
  return (
    <Switch>
      <Match when={dialog().kind === 'remove'}>
        <ConfirmDialog
          title='Remove destination connection?'
          confirmLabel='Remove connection'
          busy={busy()}
          onCancel={props.actions.closeDialog}
          onConfirm={() =>
            void props.actions.removeDestination(dialog().destinationId)}
        >
          <p>
            This stops using the destination but keeps every repository object
            and recovery point.
          </p>
          <p>
            You can reconnect to the same repository later. Erasing data is a
            separate action.
          </p>
          <Show when={props.state.error}>
            <p class='operation-error' role='alert'>{props.state.error}</p>
          </Show>
        </ConfirmDialog>
      </Match>
      <Match when={dialog().kind === 'erase'}>
        <Sheet
          title='Erase repository?'
          class='backup-sheet'
          busy={busy()}
          onDismiss={props.actions.closeDialog}
        >
          <form class='backup-sheet__body' onSubmit={erase}>
            <StatusBanner>
              This permanently deletes backup objects and recovery points at the
              destination. The destination connection remains configured. This
              is not Remove connection.
            </StatusBanner>
            <label class='operation-field'>
              Type {dialog().destinationId} to confirm
              <input
                class='operation-input'
                name='confirmId'
                autocomplete='off'
                required
                disabled={busy()}
              />
            </label>
            <Show when={props.state.error}>
              <p class='operation-error' role='alert'>{props.state.error}</p>
            </Show>
            <footer class='confirm-dialog__actions'>
              <Button disabled={busy()} onClick={props.actions.closeDialog}>
                Cancel
              </Button>
              <Button type='submit' variant='danger' disabled={busy()}>
                Erase repository
              </Button>
            </footer>
          </form>
        </Sheet>
      </Match>
      <Match when={dialog().kind === 'drill'}>
        <Sheet
          title='Practice a restore'
          class='backup-sheet'
          busy={busy()}
          onDismiss={props.actions.closeDialog}
        >
          <form class='backup-sheet__body' onSubmit={drill}>
            <p>
              Select a saved server recovery kit. Its private identity is read
              only for this explicit drill and is never stored by the browser.
              This operation requires HTTPS or loopback HTTP.
            </p>
            <label class='operation-field'>
              Recovery point
              <select
                class='operation-input'
                name='pointId'
                required
                disabled={busy()}
              >
                <For
                  each={sortedTimelinePoints(
                    (props.state.status?.catalog ?? []).filter((point) =>
                      point.destinationId === dialog().destinationId
                    ),
                  )}
                >
                  {(point) => (
                    <option
                      value={point.pointId}
                      selected={point.pointId === drillPointId()}
                    >
                      {formatLocalBackupTime(point.cutAt)} -{' '}
                      {point.label ?? point.kind}
                    </option>
                  )}
                </For>
              </select>
            </label>
            <label class='operation-field'>
              Recovery kit file
              <input
                class='operation-input'
                name='kit'
                type='file'
                accept={recoveryKitAccept}
                required
                disabled={busy()}
              />
            </label>
            <Show when={props.state.drillError ?? props.state.error}>
              {(message) => (
                <p class='operation-error' role='alert'>{message()}</p>
              )}
            </Show>
            <footer class='confirm-dialog__actions'>
              <Button disabled={busy()} onClick={props.actions.closeDialog}>
                Cancel
              </Button>
              <Button type='submit' variant='primary' disabled={busy()}>
                Start practice restore
              </Button>
            </footer>
          </form>
        </Sheet>
      </Match>
    </Switch>
  );
}

export function BackupsScreen(props: {
  state: BackupsState;
  actions: BackupActions;
}) {
  const status = () => props.state.status;
  const kitActive = () => props.state.health?.kit === 'active';
  return (
    <section class='screen operations backups'>
      <ScreenTitle
        title='Backups'
        subtitle='Encrypted, scheduled server recovery points with local-time protection cuts.'
        controls={
          <Button
            variant='primary'
            disabled={!kitActive()}
            onClick={() => props.actions.openEditor()}
          >
            <Icon name='plus' /> Add destination
          </Button>
        }
      />
      <BackupProtection health={props.state.health} />
      <Show when={props.state.statusError}>
        <StatusBanner>
          {props.state.statusError}{' '}
          <Button variant='link' onClick={props.actions.refresh}>Retry</Button>
        </StatusBanner>
      </Show>
      <Show
        when={props.state.error && !props.state.editor && !props.state.dialog}
      >
        <StatusBanner>
          {props.state.error}{' '}
          <Button variant='link' onClick={props.actions.refresh}>Retry</Button>
        </StatusBanner>
      </Show>
      <Show when={props.state.notice}>
        <StatusBanner tone='info'>{props.state.notice}</StatusBanner>
      </Show>
      <Show when={status()}>
        {(current) => (
          <>
            <RecoverySummary status={current()} actions={props.actions} />
            <BackupOptions
              status={current()}
              state={props.state}
              actions={props.actions}
            />
            <div class='backup-section-heading'>
              <div>
                <h2>Destinations</h2>
                <p class='operation-note'>
                  Live jobs report measured bytes, never a percentage with an
                  unknown total.
                </p>
              </div>
            </div>
            <div class='backup-grid'>
              <For
                each={current().destinations}
                fallback={
                  <p class='operation-note'>
                    No destinations configured. Add one after confirming the
                    recovery kit.
                  </p>
                }
              >
                {(destination) => (
                  <DestinationCard
                    destination={destination}
                    state={props.state}
                    kitActive={kitActive()}
                    actions={props.actions}
                  />
                )}
              </For>
            </div>
            <Timeline state={props.state} actions={props.actions} />
            <Notifications state={props.state} actions={props.actions} />
          </>
        )}
      </Show>
      <Show when={props.state.kit}>
        {(kit) => <RecoveryKitSheet kit={kit()} actions={props.actions} />}
      </Show>
      <Show when={props.state.editor}>
        {(editor) => (
          <DestinationSheet
            editor={editor()}
            state={props.state}
            actions={props.actions}
          />
        )}
      </Show>
      <Show when={props.state.dialog}>
        <DestinationDialog state={props.state} actions={props.actions} />
      </Show>
      <p class='operation-note operation-footnote'>
        <Icon name='info' />
        Automated backups protect the server. They do not replace each user's
        own encrypted chat history recovery key.
      </p>
    </section>
  );
}
