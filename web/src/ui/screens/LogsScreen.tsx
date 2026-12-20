import { For, Show } from 'solid-js';
import type { LogsState } from '../../client/log-view.ts';
import { formatLogTime, formatTimestamp } from '../../protocol/format.ts';
import type { LogEntry } from '../../protocol/types.ts';
import { DataTable } from '../primitives/DataTable.tsx';
import { Pill } from '../primitives/Pill.tsx';
import { Select } from '../primitives/Select.tsx';
import { StatusBanner } from '../primitives/StatusBanner.tsx';
import { ScreenTitle } from './ScreenTitle.tsx';

const levels = [
  { value: '', label: 'All levels' },
  { value: 'info', label: 'Info' },
  { value: 'warn', label: 'Warning' },
  { value: 'error', label: 'Error' },
];
const sources = [
  { value: '', label: 'All sources' },
  { value: 'admin-auth', label: 'Admin auth' },
  { value: 'config', label: 'Config' },
  { value: 'server', label: 'Server' },
];
const columns = ['Time', 'Level', 'Source', 'Message'];

function LogRow(props: { entry: LogEntry }) {
  return (
    <tr>
      <td class='log-time' title={formatTimestamp(props.entry.atMs)}>
        {formatLogTime(props.entry.atMs)}
      </td>
      <td>
        <Pill tone={props.entry.level === 'info' ? 'info' : 'warning'}>
          {props.entry.level}
        </Pill>
      </td>
      <td>
        <code>{props.entry.source}</code>
      </td>
      <td>{props.entry.message}</td>
    </tr>
  );
}

export function LogsScreen(props: {
  state: LogsState;
  onFilter(key: 'level' | 'source', value: string): void;
}) {
  return (
    <div class='screen logs'>
      <ScreenTitle
        title='Logs'
        subtitle='Last 1,000 notices held in memory'
        aside={
          <div class='logs__following' role='status'>
            <span
              class={[
                'status-dot',
                props.state.following && 'status-dot--live',
              ]}
            />
            {props.state.following
              ? 'Following'
              : props.state.error
              ? 'Waiting to reconnect'
              : 'Loading'}
          </div>
        }
        controls={
          <div class='logs__filters' aria-label='Log filters' role='group'>
            <Select
              label='Log level'
              options={levels}
              value={props.state.filter.level}
              onChange={(value) =>
                props.onFilter('level', value)}
            />
            <Select
              label='Log source'
              options={sources}
              value={props.state.filter.source}
              onChange={(value) =>
                props.onFilter('source', value)}
            />
          </div>
        }
      />
      <Show when={props.state.gap}>
        <StatusBanner>
          Some notices rolled out of the in-memory log before they could be
          read.
          <Show when={props.state.droppedBefore !== null}>
            <span>
              First retained sequence:{' '}
              {props.state.droppedBefore?.toLocaleString()}.
            </span>
          </Show>
        </StatusBanner>
      </Show>
      <Show when={props.state.error}>
        <StatusBanner>{props.state.error}</StatusBanner>
      </Show>
      <DataTable label='Redacted admin logs' columns={columns}>
        <For
          each={props.state.rows}
          fallback={
            <tr>
              <td colspan={4}>
                {props.state.following
                  ? 'No notices match these filters.'
                  : 'Waiting for notices...'}
              </td>
            </tr>
          }
        >
          {(entry) => <LogRow entry={entry} />}
        </For>
      </DataTable>
    </div>
  );
}
