import { For, Show } from 'solid-js';
import {
  sessionPresentation,
  type SessionsState,
} from '../../client/admin-console.ts';
import type { AdminSession } from '../../protocol/types.ts';
import { formatTimestamp } from '../../protocol/format.ts';
import { Button } from '../primitives/Button.tsx';
import { ConfirmDialog } from '../primitives/ConfirmDialog.tsx';
import { Icon } from '../primitives/Icon.tsx';
import { Sheet } from '../primitives/Sheet.tsx';
import { StatusBanner } from '../primitives/StatusBanner.tsx';

function SessionRow(props: {
  session: AdminSession;
  current: boolean;
  busy?: boolean;
  onRevoke(session: AdminSession): void;
  onSignOut(): void;
}) {
  const device = () => sessionPresentation(props.session);
  return (
    <li class='session-row'>
      <span class='session-row__device'>
        <Icon name={device().mobile ? 'phone' : 'laptop'} />
      </span>
      <div class='session-row__details'>
        <span title={device().label}>{device().label}</span>
        <Show when={props.current}>
          <p>
            <span class='status-dot' />This browser
          </p>
        </Show>
        <small>Last used {formatTimestamp(props.session.lastUsedAtMs)}</small>
        <small>Expires {formatTimestamp(props.session.expiresAtMs)}</small>
      </div>
      <Show
        when={!props.current}
        fallback={
          <Button
            variant='link'
            disabled={props.busy}
            onClick={props.onSignOut}
          >
            Sign out
          </Button>
        }
      >
        <Button
          variant='danger-link'
          disabled={props.busy}
          aria-label={`End session for ${device().label}`}
          onClick={() => props.onRevoke(props.session)}
        >
          End session
        </Button>
      </Show>
    </li>
  );
}

export function AdminSessionsSheet(props: {
  state: SessionsState;
  userId: string;
  currentId: string;
  onClose(): void;
  onReload(): void;
  onChoose(session?: AdminSession): void;
  onConfirm(): void;
  onSignOut(): void;
}) {
  return (
    <>
      <Sheet
        title='Admin sessions'
        subtitle={props.userId}
        appearance='detail'
        busy={props.state.busy}
        onDismiss={props.onClose}
      >
        <p class='sessions__empty'>
          Signing out here does not sign you out of Matrix apps.
        </p>
        <Show when={props.state.error}>
          <div class='sessions__error'>
            <StatusBanner>{props.state.error}</StatusBanner>
            <Button onClick={props.onReload} disabled={props.state.loading}>
              Refresh sessions
            </Button>
          </div>
        </Show>
        <Show
          when={props.state.rows}
          fallback={
            <Show when={props.state.loading}>
              <p class='sessions__empty' role='status'>Loading sessions...</p>
            </Show>
          }
        >
          {(rows) => (
            <ul class='sessions__list'>
              <For
                each={rows()}
                fallback={
                  <li class='sessions__empty'>No admin sessions found.</li>
                }
              >
                {(session) => (
                  <SessionRow
                    session={session}
                    current={session.id === props.currentId}
                    busy={props.state.busy}
                    onRevoke={props.onChoose}
                    onSignOut={props.onSignOut}
                  />
                )}
              </For>
            </ul>
          )}
        </Show>
        <Show
          when={!props.state.rows?.some((session) =>
            session.id === props.currentId
          )}
        >
          <footer class='sessions__footer'>
            <Button
              variant='link'
              disabled={props.state.busy}
              onClick={props.onSignOut}
            >
              Sign out
            </Button>
          </footer>
        </Show>
      </Sheet>
      <Show when={props.state.target}>
        {(target) => (
          <ConfirmDialog
            title='Revoke admin session'
            confirmLabel='Revoke session'
            busy={props.state.busy}
            onCancel={() => props.onChoose()}
            onConfirm={props.onConfirm}
          >
            <p>
              Revoke <strong>{sessionPresentation(target()).label}</strong> for
              {' '}
              <strong>{props.userId}</strong>? The other browser will be signed
              out of Communico Admin. Its Matrix devices stay signed in.
            </p>
            <p>
              Session ID: <code>{target().id}</code>
            </p>
          </ConfirmDialog>
        )}
      </Show>
    </>
  );
}
