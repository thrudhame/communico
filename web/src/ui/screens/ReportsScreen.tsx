import { For, Show } from 'solid-js';
import {
  type createOperations,
  type OperationsState,
  reportTarget,
} from '../../client/operations.ts';
import type { ReportKind } from '../../protocol/types.ts';
import {
  OperationMark,
  OperationPager,
  OperationTabs,
  ReadNotice,
} from '../components/OperationsControls.tsx';
import { Button } from '../primitives/Button.tsx';
import { Icon } from '../primitives/Icon.tsx';
import { Select } from '../primitives/Select.tsx';
import { ScreenTitle } from './ScreenTitle.tsx';

const statuses = { open: 'Open', resolved: 'Resolved' };
const kinds = { event: 'Event', room: 'Room', user: 'User' };
const kindOptions = [
  { value: '', label: 'All kinds' },
  ...Object.entries(kinds).map(([value, label]) => ({ value, label })),
];

export function ReportsScreen(props: {
  state: OperationsState;
  actions: ReturnType<typeof createOperations>['reports'];
  onRetry(): void;
}) {
  return (
    <section class='screen operations reports'>
      <ScreenTitle title='Reports' />
      <OperationTabs
        labels={statuses}
        value={props.state.reportStatus}
        onChange={(status) =>
          props.actions.filterReports(status, props.state.reportKind)}
        aside={
          <Select
            label='Report kind'
            options={kindOptions}
            value={props.state.reportKind}
            onChange={(kind) =>
              props.actions.filterReports(
                props.state.reportStatus,
                kind as ReportKind | '',
              )}
          />
        }
      />
      <ReadNotice state={props.state.reports} onRetry={props.onRetry} />
      <Show when={props.state.reports.data}>
        {(page) => (
          <>
            <ul class='reports__list'>
              <For
                each={page().reports}
                keyed={(report) => report.id}
                fallback={
                  <li class='operation-note'>
                    No reports match these filters.
                  </li>
                }
              >
                {(report) => (
                  <li class='reports__report'>
                    <OperationMark icon='flag' square />
                    <div>
                      <h2>{kinds[report().kind]}</h2>
                      <p>
                        <code>{reportTarget(report())}</code>
                      </p>
                      <p class='operation-note'>
                        Reported by {report().reporter}
                      </p>
                      <Show when={report().reason}>
                        <p class='operation-note'>Reason: {report().reason}</p>
                      </Show>
                      <Show when={report().resolvedMs !== null}>
                        <p class='operation-note'>
                          Resolution: {report().resolution || 'No note'}
                        </p>
                      </Show>
                    </div>
                    <Show when={report().resolvedMs === null}>
                      <Button
                        variant='outline'
                        onClick={() => props.actions.resolveReport(report())}
                      >
                        Resolve
                      </Button>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
            <Show
              when={props.state.hasPreviousReports || page().nextAfter !== null}
            >
              <OperationPager
                previous={props.state.hasPreviousReports}
                next={page().nextAfter !== null}
                onChange={props.actions.pageReports}
              />
            </Show>
          </>
        )}
      </Show>
      <p class='operation-note operation-footnote'>
        <Icon name='lock' />
        Reports do not include message content. The server never decrypts
        encrypted room content.
      </p>
    </section>
  );
}
