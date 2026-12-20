import { For, Show } from 'solid-js';
import type {
  createOperations,
  OperationsState,
} from '../../client/operations.ts';
import {
  OperationCheck,
  OperationMark,
  OperationPager,
  ReadNotice,
} from '../components/OperationsControls.tsx';
import { Button, IconButton } from '../primitives/Button.tsx';
import { DataTable } from '../primitives/DataTable.tsx';
import { Icon } from '../primitives/Icon.tsx';
import { Pill } from '../primitives/Pill.tsx';
import { ScreenTitle } from './ScreenTitle.tsx';
import { UserDetailSheet } from './UserDetailSheet.tsx';

export function UsersScreen(props: {
  state: OperationsState;
  operatorId: string;
  actions: ReturnType<typeof createOperations>['users'];
  onRetry(): void;
}) {
  return (
    <section class='screen operations users'>
      <ScreenTitle
        title='Users'
        aside={
          <Button variant='primary' onClick={props.actions.createUser}>
            <Icon name='plus' />Create user
          </Button>
        }
      />
      <div class='operations__filters users__filters'>
        <label class='operations-search'>
          <Icon name='search' />
          <input
            type='search'
            placeholder='Search users'
            aria-label='Search users'
            value={props.state.userSearch}
            onInput={(event) =>
              props.actions.filterUsers(
                event.currentTarget.value,
                props.state.includeDeactivated,
              )}
          />
        </label>
        <OperationCheck
          label='Include deactivated'
          checked={props.state.includeDeactivated}
          onChange={(include) =>
            props.actions.filterUsers(props.state.userSearch, include)}
        />
      </div>
      <ReadNotice state={props.state.users} onRetry={props.onRetry} />
      <Show when={props.state.users.data}>
        {(page) => (
          <>
            <DataTable
              label='User directory'
              columns={['Name', 'Matrix ID', 'Devices', 'Sessions', '']}
            >
              <For
                each={page().users}
                keyed={(user) => user.userId}
                fallback={
                  <tr>
                    <td colspan={5}>No users match these filters.</td>
                  </tr>
                }
              >
                {(user) => (
                  <tr class='users__row'>
                    <td>
                      <div class='operation-cell'>
                        <OperationMark icon='user' />
                        <span>{user().displayName || user().localpart}</span>
                        <Show when={user().isAdmin}>
                          <Pill tone='info'>Admin</Pill>
                        </Show>
                        <Show when={user().deactivated}>
                          <Pill tone='warning'>Deactivated</Pill>
                        </Show>
                      </div>
                    </td>
                    <td class='users__mxid'>
                      <code>{user().userId}</code>
                    </td>
                    <td>{user().deviceCount}</td>
                    <td>{user().sessionCount}</td>
                    <td class='operation-tail'>
                      <IconButton
                        class='users__open'
                        icon='chevronRight'
                        label={`User details for ${user().userId}`}
                        onClick={() => props.actions.inspectUser(user().userId)}
                      />
                    </td>
                  </tr>
                )}
              </For>
            </DataTable>
            <Show when={page().total > page().limit}>
              <OperationPager
                label={`${page().offset + 1}-${
                  page().offset + page().users.length
                } of ${page().total}`}
                previous={page().offset > 0}
                next={page().offset + page().limit < page().total}
                onChange={props.actions.pageUsers}
              />
            </Show>
          </>
        )}
      </Show>
      <Show when={props.state.selectedUser}>
        {(userId) => (
          <UserDetailSheet
            state={props.state.user}
            selectedUser={userId()}
            operatorId={props.operatorId}
            actions={props.actions}
          />
        )}
      </Show>
    </section>
  );
}
