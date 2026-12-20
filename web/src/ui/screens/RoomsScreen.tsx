import { For, Show } from 'solid-js';
import type {
  createOperations,
  OperationsState,
} from '../../client/operations.ts';
import {
  OperationCheck,
  OperationMark,
  ReadNotice,
  RowActions,
} from '../components/OperationsControls.tsx';
import { Button } from '../primitives/Button.tsx';
import { DataTable } from '../primitives/DataTable.tsx';
import { ScreenTitle } from './ScreenTitle.tsx';

export function RoomsScreen(props: {
  state: OperationsState;
  actions: ReturnType<typeof createOperations>['rooms'];
  onRetry(): void;
}) {
  return (
    <section class='screen operations rooms'>
      <ScreenTitle
        title='Rooms'
        aside={
          <Button variant='outline' onClick={props.actions.purgeRooms}>
            Purge rooms
          </Button>
        }
      />
      <div class='operations__filters'>
        <OperationCheck
          label='Purgeable only'
          checked={props.state.purgeable}
          onChange={props.actions.filterRooms}
        />
      </div>
      <ReadNotice state={props.state.rooms} onRetry={props.onRetry} />
      <Show when={props.state.rooms.data}>
        {(rooms) => (
          <DataTable
            label='Rooms'
            columns={['Room ID', 'Version', 'Purgeable since', '']}
          >
            <For
              each={rooms()}
              keyed={(room) => room.room_id}
              fallback={
                <tr>
                  <td colspan={4}>No rooms match this filter.</td>
                </tr>
              }
            >
              {(room) => (
                <tr>
                  <td>
                    <div class='operation-cell'>
                      <OperationMark icon='rooms' />
                      <code>{room().room_id}</code>
                    </div>
                  </td>
                  <td>{room().room_version}</td>
                  <td>
                    {room().purgeable_ms === null
                      ? 'No'
                      : new Date(room().purgeable_ms!).toLocaleDateString(
                        undefined,
                        { dateStyle: 'medium' },
                      )}
                  </td>
                  <td class='operation-tail'>
                    <RowActions
                      label={`Actions for ${room().room_id}`}
                      action='Drop room'
                      onAction={() => props.actions.dropRoom(room())}
                    />
                  </td>
                </tr>
              )}
            </For>
          </DataTable>
        )}
      </Show>
    </section>
  );
}
