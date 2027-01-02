import type { JSX } from '@solidjs/web';
import { Show } from 'solid-js';
import coast from '../../assets/coast-banner.webp';
import type { BackupsState } from '../../client/backups.ts';
import type { FleetView } from '../../client/fleet.ts';
import type { OverviewState } from '../../client/overview.ts';
import { routeHref } from '../../platform/router.ts';
import { formatBytes, formatUptimeLabel } from '../../protocol/format.ts';
import type { AdminWarning } from '../../protocol/types.ts';
import { BackupProtection } from '../components/BackupProtection.tsx';
import { Icon, type IconName } from '../primitives/Icon.tsx';
import { StatusBanner } from '../primitives/StatusBanner.tsx';
import { ScreenTitle } from './ScreenTitle.tsx';

function StorageFigure(
  props: { title: string; bytes: number; volume: number; cache?: boolean },
) {
  return (
    <div class='storage-figure'>
      <div class='storage-figure__label'>
        <span>{props.title}</span>
        <span>{formatBytes(props.bytes, 'decimal')}</span>
      </div>
      <Show when={props.volume > 0}>
        <meter
          class={['storage-meter', props.cache && 'storage-meter--cache']}
          min={0}
          max={props.volume}
          value={props.bytes}
          aria-label={`${props.title}: ${
            formatBytes(props.bytes, 'decimal')
          } of ${formatBytes(props.volume, 'decimal')} volume`}
        />
      </Show>
    </div>
  );
}

function ConnectionRow(
  props: { href: string; icon: IconName; title: string; children: JSX.Element },
) {
  return (
    <li>
      <a class='connection-row' href={props.href}>
        <Icon name={props.icon} />
        <span>{props.title}</span>
        <span class='connection-row__value'>{props.children}</span>
        <Icon name='chevronRight' />
      </a>
    </li>
  );
}

function countLabel(
  count: number | undefined,
  singular: string,
  plural: string,
) {
  if (count === undefined) return 'Unavailable';
  return `${count.toLocaleString()} ${count === 1 ? singular : plural}`;
}

export function OverviewScreen(props: {
  state: OverviewState;
  fleet: FleetView;
  backups?: Pick<BackupsState, 'health'>;
  serverName: string;
  onDismissWarning(id: AdminWarning['id']): void;
}) {
  const warning = () =>
    props.state.warnings?.find(({ id }) => id === 'media_cache_unlimited');
  const mediaSettings = routeHref('settings', 'media');
  const facade = routeHref('facade');
  return (
    <div class='screen overview'>
      <ScreenTitle title='Overview' />
      <section class='overview-hero' aria-label='Server status'>
        <img src={coast} alt='' />
        <div class='overview-hero__copy'>
          <p class='overview-hero__status' role='status'>
            <span
              class={['status-dot', props.state.status && 'status-dot--live']}
            />
            {props.state.status
              ? 'Server online'
              : props.state.statusUnavailable
              ? 'Server status unavailable'
              : 'Checking server status...'}
          </p>
          <h2>{props.state.status?.server ?? props.serverName}</h2>
          <Show when={props.state.status}>
            {(status) => <p>Up {formatUptimeLabel(status().uptimeSeconds)}</p>}
          </Show>
        </div>
      </section>
      <div class='overview__notices'>
        <Show when={props.backups}>
          {(backups) => (
            <BackupProtection
              health={backups().health}
              href={routeHref('backups')}
            />
          )}
        </Show>
        <Show when={warning()}>
          {(active) => (
            <StatusBanner
              dismissLabel='Dismiss media cache warning'
              busy={props.state.warningsBusy}
              onDismiss={() => props.onDismissWarning(active().id)}
            >
              <span>Media cache has no size limit.</span>{' '}
              <a href={mediaSettings}>Media settings</a>
            </StatusBanner>
          )}
        </Show>
        <Show when={props.state.config?.restartRequired}>
          <StatusBanner>
            Restart required to apply saved changes:{' '}
            <code>{props.state.config?.pendingRestart.join(', ')}</code>.{' '}
            <a href={routeHref('settings', undefined, 'pending')}>Settings</a>
          </StatusBanner>
        </Show>
        <Show when={props.state.error}>
          <StatusBanner>{props.state.error}</StatusBanner>
        </Show>
        <Show when={props.fleet.notice}>
          <StatusBanner>Facades: {props.fleet.notice}</StatusBanner>
        </Show>
        <Show when={props.fleet.tlsError}>
          <StatusBanner>{props.fleet.tlsError}</StatusBanner>
        </Show>
      </div>
      <div class='overview__columns'>
        <section class='overview__storage' aria-labelledby='storage-title'>
          <h2 id='storage-title'>Storage</h2>
          <Show
            when={props.state.storage}
            fallback={<p>Storage usage unavailable.</p>}
          >
            {(sizes) => (
              <>
                <StorageFigure
                  title='Store'
                  bytes={sizes().storeBytes}
                  volume={sizes().volumeBytes}
                />
                <StorageFigure
                  title='Media cache'
                  bytes={sizes().cacheBytes}
                  volume={sizes().volumeBytes}
                  cache
                />
                <Show when={sizes().volumeBytes > 0}>
                  <p class='storage-volume'>
                    {formatBytes(sizes().volumeBytes, 'decimal')} volume
                  </p>
                </Show>
              </>
            )}
          </Show>
        </section>
        <section
          class='overview__connections'
          aria-labelledby='connections-title'
        >
          <h2 id='connections-title'>Connections</h2>
          <ul>
            <ConnectionRow
              href={routeHref('federation')}
              icon='globe'
              title='Federation'
            >
              {countLabel(props.state.peers, 'peer', 'peers')}
            </ConnectionRow>
            <ConnectionRow href={facade} icon='shield' title='Facade'>
              {props.fleet.summary}
            </ConnectionRow>
            <ConnectionRow href={facade} icon='lock' title='Managed TLS'>
              {props.fleet.tlsLabel}
            </ConnectionRow>
          </ul>
        </section>
      </div>
    </div>
  );
}
