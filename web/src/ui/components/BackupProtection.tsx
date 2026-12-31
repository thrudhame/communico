import { For, Show } from 'solid-js';
import type { BackupHealth } from '../../client/backup-health.ts';
import { formatLocalBackupTime } from '../../client/backups.ts';

function ProtectionChecklist(props: { health: BackupHealth }) {
  const configured = () => props.health.destinations.length > 0;
  return (
    <>
      <h2>Protect your Home server</h2>
      <Show when={props.health.kit !== 'active'}>
        <p class='backup-protection__warning'>
          Not protected. Confirm a recovery kit before backups can run.
        </p>
      </Show>
      <dl>
        <div>
          <dt>Save a recovery kit</dt>
          <dd>
            {props.health.kit === 'active'
              ? 'Confirmed'
              : props.health.kit === 'not_protected_after_restore'
              ? 'New kit required after restore'
              : props.health.kit === 'pending_challenge'
              ? 'Awaiting confirmation'
              : 'Not set up'}
          </dd>
        </div>
        <div>
          <dt>Choose a backup location</dt>
          <dd>{configured() ? 'Configured' : 'Not set up'}</dd>
        </div>
        <div>
          <dt>Verify the first backup</dt>
          <dd>
            {!configured() ? 'Waiting for a location' : 'Not yet verified'}
          </dd>
        </div>
      </dl>
    </>
  );
}

export function BackupProtection(props: {
  health?: BackupHealth | null;
  href?: string;
}) {
  return (
    <section class='backup-protection' aria-label='Backup protection'>
      <div>
        <Show
          when={props.health}
          fallback={
            <p role='status'>
              {props.health === null
                ? 'Backup status unavailable'
                : 'Checking backups...'}
            </p>
          }
        >
          {(health) => (
            <>
              <Show
                when={health().verified}
                fallback={<ProtectionChecklist health={health()} />}
              >
                {(point) => (
                  <>
                    <h2>
                      {health().problems.length
                        ? 'Backups need attention'
                        : 'Backup verified'}
                    </h2>
                    <p>
                      {point().name} - Recovery point{' '}
                      <time datetime={point().cutAt}>
                        {formatLocalBackupTime(point().cutAt)}
                      </time>
                    </p>
                    <Show when={health().localOnly}>
                      <p class='backup-protection__warning'>
                        Only on this machine. Add an off-machine destination.
                      </p>
                    </Show>
                  </>
                )}
              </Show>
              <For each={health().problems}>
                {(row) => (
                  <p class='backup-protection__warning'>
                    {row.name}: {row.problems.join('. ')}
                  </p>
                )}
              </For>
            </>
          )}
        </Show>
      </div>
      <Show when={props.href}>
        <a href={props.href}>
          {props.health && !props.health.verified
            ? 'Set up backups'
            : 'View backups'}
        </a>
      </Show>
    </section>
  );
}
