import { For, Show } from 'solid-js';
import type { OperationRead } from '../../client/operation-view.ts';
import {
  type createOperations,
  matrixDeviceIcon,
} from '../../client/operations.ts';
import type { UserDetails } from '../../protocol/types.ts';
import {
  OperationMark,
  ReadNotice,
} from '../components/OperationsControls.tsx';
import { Button } from '../primitives/Button.tsx';
import { Pill } from '../primitives/Pill.tsx';
import { Sheet } from '../primitives/Sheet.tsx';

export function UserDetailSheet(props: {
  state: OperationRead<UserDetails>;
  operatorId: string;
  selectedUser: string;
  actions: ReturnType<typeof createOperations>['users'];
}) {
  return (
    <Sheet
      title='User details'
      class='user-details'
      appearance='detail'
      onDismiss={() => props.actions.inspectUser()}
    >
      <div class='user-details__body'>
        <ReadNotice
          state={props.state}
          onRetry={() => props.actions.inspectUser(props.selectedUser)}
        />
        <Show when={props.state.data}>
          {(user) => (
            <>
              <div class='user-details__identity'>
                <OperationMark icon='user' />
                <div>
                  <h3>{user().displayName || user().localpart}</h3>
                  <p>
                    <code>{user().userId}</code>
                  </p>
                  <Show when={user().deactivated}>
                    <Pill tone='warning'>Deactivated</Pill>
                  </Show>
                </div>
              </div>
              <h3>Matrix devices</h3>
              <ul class='user-details__devices'>
                <For
                  each={user().devices}
                  keyed={(device) => device.deviceId}
                  fallback={<li class='operation-note'>No Matrix devices.</li>}
                >
                  {(device) => (
                    <li>
                      <OperationMark
                        icon={matrixDeviceIcon(device().displayName)}
                      />
                      <div>
                        <p>{device().displayName || 'Unnamed device'}</p>
                        <p class='user-details__device-meta'>
                          <code>{device().deviceId}</code>
                          <span>
                            {device().sessionCount}{' '}
                            {device().sessionCount === 1
                              ? 'session'
                              : 'sessions'}
                          </span>
                        </p>
                      </div>
                      <Button
                        variant='danger-link'
                        aria-label={`Revoke ${device().deviceId}`}
                        onClick={() =>
                          props.actions.revokeDevice(user(), device())}
                      >
                        Revoke
                      </Button>
                    </li>
                  )}
                </For>
              </ul>
            </>
          )}
        </Show>
      </div>
      <Show when={props.state.data}>
        {(user) => (
          <footer class='user-details__actions'>
            <Button
              variant='link'
              disabled={user().deactivated}
              onClick={() => props.actions.resetPassword(user())}
            >
              Reset password
            </Button>
            <Button
              variant='danger-link'
              disabled={user().deactivated ||
                user().userId === props.operatorId}
              title={user().userId === props.operatorId
                ? 'You cannot deactivate your own account'
                : undefined}
              onClick={() => props.actions.deactivateUser(user())}
            >
              Deactivate user
            </Button>
          </footer>
        )}
      </Show>
    </Sheet>
  );
}
