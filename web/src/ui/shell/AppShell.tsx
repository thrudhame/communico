import { For, Match, Show, Switch } from 'solid-js';
import {
  type ConsoleState,
  type createAdminConsole,
  hasBackups,
} from '../../client/admin-console.ts';
import type { AuthState } from '../../client/auth.ts';
import type { AdminPage } from '../../client/navigation.ts';
import { navigateAdmin, routeHref } from '../../platform/router.ts';
import { OperationDialog } from '../components/OperationsControls.tsx';
import { Button } from '../primitives/Button.tsx';
import { Icon, type IconName } from '../primitives/Icon.tsx';
import { BackupsScreen } from '../screens/BackupsScreen.tsx';
import { FacadeScreen } from '../screens/FacadeScreen.tsx';
import { FederationScreen } from '../screens/FederationScreen.tsx';
import { LogsScreen } from '../screens/LogsScreen.tsx';
import { OverviewScreen } from '../screens/OverviewScreen.tsx';
import { ReportsScreen } from '../screens/ReportsScreen.tsx';
import { RoomsScreen } from '../screens/RoomsScreen.tsx';
import { SettingsScreen } from '../screens/SettingsScreen.tsx';
import { UsersScreen } from '../screens/UsersScreen.tsx';
import { AdminSessionsSheet } from './AdminSessionsSheet.tsx';
import { Brand } from './Brand.tsx';

const pages: Record<AdminPage, { title: string; icon: IconName }> = {
  overview: { title: 'Overview', icon: 'overview' },
  users: { title: 'Users', icon: 'user' },
  rooms: { title: 'Rooms', icon: 'rooms' },
  reports: { title: 'Reports', icon: 'document' },
  federation: { title: 'Federation', icon: 'globe' },
  facade: { title: 'Facade & TLS', icon: 'shield' },
  backups: { title: 'Backups', icon: 'backup' },
  logs: { title: 'Logs', icon: 'document' },
  settings: { title: 'Settings', icon: 'settings' },
};
const work: readonly AdminPage[] = ['overview', 'users', 'rooms', 'reports'];
const server: readonly AdminPage[] = [
  'federation',
  'facade',
  'backups',
  'logs',
];

function NavLink(props: { page: AdminPage; active: AdminPage }) {
  const item = () => pages[props.page];
  return (
    <a
      class='nav-row'
      href={routeHref(props.page)}
      aria-label={item().title}
      aria-current={props.active === props.page ? 'page' : undefined}
    >
      <Icon name={item().icon} />
      <span>{item().title}</span>
    </a>
  );
}

function Rail(props: { active: AdminPage; backups: boolean }) {
  return (
    <nav class='rail' aria-label='Admin navigation'>
      <Brand />
      <ul>
        <For each={work}>
          {(page) => (
            <li>
              <NavLink page={page} active={props.active} />
            </li>
          )}
        </For>
      </ul>
      <ul>
        <For
          each={server.filter((page) => page !== 'backups' || props.backups)}
        >
          {(page) => (
            <li>
              <NavLink page={page} active={props.active} />
            </li>
          )}
        </For>
      </ul>
      <ul class='rail__foot'>
        <li>
          <NavLink page='settings' active={props.active} />
        </li>
      </ul>
    </nav>
  );
}

type ShellActions = Pick<
  ReturnType<typeof createAdminConsole>,
  | 'dismissWarning'
  | 'setLogFilter'
  | 'openSessions'
  | 'closeSessions'
  | 'loadSessions'
  | 'chooseSession'
  | 'confirmRevoke'
  | 'signOut'
  | 'settings'
  | 'backups'
  | 'operations'
>;

export function AppShell(props: {
  state: ConsoleState;
  identity: Extract<AuthState, { status: 'signed-in' }>;
  actions: ShellActions;
}) {
  const serverName = () => props.identity.discovery?.serverName ?? 'Communico';
  const operator = () =>
    props.identity.user.displayName || props.identity.user.localpart;

  return (
    <div class='admin-shell'>
      <Rail
        active={props.state.route.page}
        backups={hasBackups(props.identity)}
      />
      <header class='topbar'>
        <div class='topbar__server'>
          <Icon name='server' />
          <span title={serverName()}>{serverName()}</span>
        </div>
        <div class='topbar__operator'>
          <p
            class={[
              'live-beacon',
              props.state.connection === 'Live' && 'live-beacon--active',
            ]}
            role='status'
          >
            <Icon name='live' />
            <span>{props.state.connection}</span>
          </p>
          <Button
            class='operator-button'
            aria-label={`Admin sessions for ${operator()}`}
            aria-haspopup='dialog'
            aria-expanded={props.state.sessions ? 'true' : 'false'}
            onClick={props.actions.openSessions}
          >
            <span class='operator-button__avatar'>
              <Icon name='user' />
            </span>
            <span class='operator-button__name' title={operator()}>
              {operator()}
            </span>
            <Icon name='chevronDown' />
          </Button>
        </div>
      </header>
      <main class='workspace'>
        <Switch>
          <Match when={props.state.route.page === 'overview'}>
            <OverviewScreen
              state={props.state.overview}
              fleet={props.state.operations.fleet}
              backups={hasBackups(props.identity)
                ? props.state.backups
                : undefined}
              serverName={serverName()}
              onDismissWarning={props.actions.dismissWarning}
            />
          </Match>
          <Match when={props.state.route.page === 'logs'}>
            <LogsScreen
              state={props.state.logs}
              onFilter={props.actions.setLogFilter}
            />
          </Match>
          <Match when={props.state.route.page === 'settings'}>
            <SettingsScreen
              state={props.state.settings}
              route={props.state.route}
              actions={props.actions.settings}
              onRoute={navigateAdmin}
            />
          </Match>
          <Match when={props.state.route.page === 'users'}>
            <UsersScreen
              state={props.state.operations}
              operatorId={props.identity.user.userId}
              actions={props.actions.operations.users}
              onRetry={props.actions.operations.refresh}
            />
          </Match>
          <Match when={props.state.route.page === 'rooms'}>
            <RoomsScreen
              state={props.state.operations}
              actions={props.actions.operations.rooms}
              onRetry={props.actions.operations.refresh}
            />
          </Match>
          <Match when={props.state.route.page === 'reports'}>
            <ReportsScreen
              state={props.state.operations}
              actions={props.actions.operations.reports}
              onRetry={props.actions.operations.refresh}
            />
          </Match>
          <Match when={props.state.route.page === 'federation'}>
            <FederationScreen
              state={props.state.operations}
              actions={props.actions.operations.federation}
              onRetry={props.actions.operations.refresh}
            />
          </Match>
          <Match when={props.state.route.page === 'backups'}>
            <Show
              when={hasBackups(props.identity)}
              fallback={
                <p class='screen'>Backups are unavailable on this server.</p>
              }
            >
              <BackupsScreen
                state={props.state.backups}
                actions={props.actions.backups}
              />
            </Show>
          </Match>
          <Match when={props.state.route.page === 'facade'}>
            <FacadeScreen
              state={props.state.operations}
              actions={props.actions.operations.facade}
              onRetry={props.actions.operations.refresh}
            />
          </Match>
        </Switch>
      </main>
      <Show when={props.state.sessions}>
        {(sessions) => (
          <AdminSessionsSheet
            state={sessions()}
            userId={props.identity.user.userId}
            currentId={props.identity.session.id}
            onClose={props.actions.closeSessions}
            onReload={props.actions.loadSessions}
            onChoose={props.actions.chooseSession}
            onConfirm={props.actions.confirmRevoke}
            onSignOut={props.actions.signOut}
          />
        )}
      </Show>
      <OperationDialog
        state={props.state.operations.mutation}
        onClose={props.actions.operations.mutation.close}
        onSubmit={props.actions.operations.mutation.submit}
      />
    </div>
  );
}
