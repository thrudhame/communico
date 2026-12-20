import { For, Show } from 'solid-js';
import {
  type createOperations,
  federationTabs,
  type OperationsState,
  outboxDestinations,
  serverKeyName,
  trustLabels,
} from '../../client/operations.ts';
import { formatTimestamp } from '../../protocol/format.ts';
import type { FederationKeys, FederationOutbox } from '../../protocol/types.ts';
import {
  OperationTabs,
  ReadNotice,
  RowActions,
  submitFields,
} from '../components/OperationsControls.tsx';
import { Button } from '../primitives/Button.tsx';
import { DataTable } from '../primitives/DataTable.tsx';
import { Icon } from '../primitives/Icon.tsx';
import { ScreenTitle } from './ScreenTitle.tsx';

type FederationActions = ReturnType<typeof createOperations>['federation'];

function ServerKeys(props: {
  keys?: FederationKeys;
  search: string;
  actions: FederationActions;
}) {
  return (
    <div class='operation-stack'>
      <form
        class='operation-inline-form'
        onSubmit={(event) =>
          props.actions.selectFederation(
            'keys',
            submitFields(event).name.trim(),
          )}
      >
        <label class='operation-field'>
          Server name
          <input
            type='search'
            name='name'
            class='operation-input'
            value={props.search}
            placeholder='All servers'
          />
        </label>
        <Button type='submit' variant='outline'>Look up keys</Button>
      </form>
      <Show when={props.keys}>
        {(keys) => (
          <>
            <DataTable label='Server keys' columns={['Server', 'Key IDs', '']}>
              <For
                each={keys().servers.filter(({ rows, doc }) =>
                  rows.length || doc
                )}
                fallback={
                  <tr>
                    <td colspan={3}>No cached server keys.</td>
                  </tr>
                }
              >
                {(server) => {
                  const name = props.search ||
                    (server.doc && serverKeyName(server.doc.key_json));
                  return (
                    <tr>
                      <td>{name || 'Unknown server'}</td>
                      <td>
                        <code>
                          {server.rows.map((key) => key.key_id).join(', ') ||
                            'None'}
                        </code>
                      </td>
                      <td class='operation-tail'>
                        <Show when={name}>
                          {(target) => (
                            <div class='operation-actions'>
                              <Show when={!props.search}>
                                <Button
                                  variant='link'
                                  onClick={() =>
                                    props.actions.selectFederation(
                                      'keys',
                                      target(),
                                    )}
                                >
                                  Review changes
                                </Button>
                              </Show>
                              <Button
                                variant='danger-link'
                                onClick={() =>
                                  props.actions.forgetKeys(target())}
                              >
                                Forget keys
                              </Button>
                            </div>
                          )}
                        </Show>
                      </td>
                    </tr>
                  );
                }}
              </For>
            </DataTable>
            <Show when={props.search}>
              <DataTable
                label='Key changes'
                columns={[
                  'Observed',
                  'Previous keys',
                  'New keys',
                  'Status',
                  '',
                ]}
              >
                <For
                  each={keys().changes}
                  fallback={
                    <tr>
                      <td colspan={5}>
                        No key changes recorded for this server.
                      </td>
                    </tr>
                  }
                >
                  {(change) => (
                    <tr>
                      <td>{formatTimestamp(change.seen_ms)}</td>
                      <td>
                        <code>{change.old_keys}</code>
                      </td>
                      <td>
                        <code>{change.new_keys}</code>
                      </td>
                      <td>{change.status}</td>
                      <td class='operation-tail'>
                        <Show when={change.status === 'blocking'}>
                          <Button
                            variant='outline'
                            onClick={() =>
                              props.actions.acceptKeys(change.server_name)}
                          >
                            Accept change
                          </Button>
                        </Show>
                      </td>
                    </tr>
                  )}
                </For>
              </DataTable>
            </Show>
          </>
        )}
      </Show>
    </div>
  );
}

function Outbox(
  props: { value: FederationOutbox; actions: FederationActions },
) {
  return (
    <DataTable
      label='Federation outbox'
      columns={['Destination', 'Queued', 'Failures', 'Last error', '']}
    >
      <For
        each={outboxDestinations(props.value)}
        keyed={(row) => row.destination}
        fallback={
          <tr>
            <td colspan={5}>No queued deliveries or delivery status.</td>
          </tr>
        }
      >
        {(row) => (
          <tr>
            <td>{row().destination}</td>
            <td>{row().queued}</td>
            <td>{row().status?.failures ?? 0}</td>
            <td>{row().status?.lastError ?? 'None'}</td>
            <td class='operation-tail'>
              <div class='operation-actions'>
                <Button
                  variant='outline'
                  onClick={() => props.actions.retryOutbox(row().destination)}
                >
                  Retry
                </Button>
                <Button
                  variant='danger-link'
                  disabled={!row().queued}
                  onClick={() => props.actions.pruneOutbox(row().destination)}
                >
                  Prune
                </Button>
              </div>
            </td>
          </tr>
        )}
      </For>
    </DataTable>
  );
}

export function FederationScreen(props: {
  state: OperationsState;
  actions: FederationActions;
  onRetry(): void;
}) {
  function peers() {
    const data = props.state.federation.data;
    return data?.tab === 'peers' ? data.peers : undefined;
  }
  function blocks() {
    const data = props.state.federation.data;
    return data?.tab === 'blocks' ? data.blocks : undefined;
  }
  function pending() {
    const data = props.state.federation.data;
    return data?.tab === 'pending' ? data.pending : undefined;
  }
  function keys() {
    const data = props.state.federation.data;
    return data?.tab === 'keys' ? data.keys : undefined;
  }
  function outbox() {
    const data = props.state.federation.data;
    return data?.tab === 'outbox' ? data.outbox : undefined;
  }
  return (
    <section class='screen operations federation'>
      <ScreenTitle title='Federation' />
      <OperationTabs
        labels={federationTabs}
        value={props.state.federationTab}
        onChange={(tab) => props.actions.selectFederation(tab)}
        aside={
          <>
            <Show when={props.state.federationTab === 'peers'}>
              <Button variant='link' onClick={props.actions.addPeer}>
                <Icon name='plus' />Add peer
              </Button>
            </Show>
            <Show when={props.state.federationTab === 'blocks'}>
              <Button variant='link' onClick={props.actions.addBlock}>
                <Icon name='plus' />Add block
              </Button>
            </Show>
          </>
        }
      />
      <ReadNotice state={props.state.federation} onRetry={props.onRetry} />
      <Show when={peers()}>
        {(rows) => (
          <DataTable
            label='Federation peers'
            columns={['Server', 'Trust', 'Port', 'Note', '']}
          >
            <For
              each={rows()}
              keyed={(peer) => peer.name}
              fallback={
                <tr>
                  <td colspan={5}>No configured peers.</td>
                </tr>
              }
            >
              {(peer) => (
                <tr>
                  <td>
                    <div class='operation-cell'>
                      <Icon name='globe' />
                      <span title={peer().host ?? undefined}>
                        {peer().name}
                      </span>
                    </div>
                  </td>
                  <td>{trustLabels[peer().trust]}</td>
                  <td>{peer().port ?? 'Default'}</td>
                  <td class='operation-note'>{peer().note || 'None'}</td>
                  <td class='operation-tail'>
                    <RowActions
                      label={`Actions for ${peer().name}`}
                      action='Remove peer'
                      onAction={() => props.actions.removePeer(peer().name)}
                    />
                  </td>
                </tr>
              )}
            </For>
          </DataTable>
        )}
      </Show>
      <Show when={blocks()}>
        {(rows) => (
          <DataTable
            label='Federation blocks'
            columns={['Server pattern', 'Note', 'Added', '']}
          >
            <For
              each={rows()}
              keyed={(block) => block.pattern}
              fallback={
                <tr>
                  <td colspan={4}>No federation blocks.</td>
                </tr>
              }
            >
              {(block) => (
                <tr>
                  <td>
                    <code>{block().pattern}</code>
                  </td>
                  <td>{block().note || 'None'}</td>
                  <td>{formatTimestamp(block().added_ms)}</td>
                  <td class='operation-tail'>
                    <RowActions
                      label={`Actions for ${block().pattern}`}
                      action='Remove block'
                      onAction={() =>
                        props.actions.removeBlock(block().pattern)}
                    />
                  </td>
                </tr>
              )}
            </For>
          </DataTable>
        )}
      </Show>
      <Show when={pending()}>
        {(rows) => (
          <DataTable
            label='Pending federation peers'
            columns={[
              'Server',
              'Kind',
              'Verified',
              'Attempts',
              'Last seen',
              '',
            ]}
          >
            <For
              each={rows()}
              fallback={
                <tr>
                  <td colspan={6}>No pending federation peers.</td>
                </tr>
              }
            >
              {(peer) => (
                <tr>
                  <td>
                    {peer.name}
                    <Show when={peer.detail}>
                      <p class='operation-note'>{peer.detail}</p>
                    </Show>
                  </td>
                  <td>{peer.kind}</td>
                  <td>{peer.verified ? 'Yes' : 'No'}</td>
                  <td>{peer.count}</td>
                  <td>{formatTimestamp(peer.last_ms)}</td>
                  <td class='operation-tail'>
                    <div class='operation-actions'>
                      <Button
                        variant='outline'
                        onClick={() => props.actions.approvePeer(peer.name)}
                      >
                        Approve
                      </Button>
                      <Button
                        variant='danger-link'
                        onClick={() => props.actions.rejectPeer(peer.name)}
                      >
                        Reject
                      </Button>
                    </div>
                  </td>
                </tr>
              )}
            </For>
          </DataTable>
        )}
      </Show>
      <Show when={props.state.federationTab === 'keys'}>
        <ServerKeys
          keys={keys()}
          search={props.state.keySearch}
          actions={props.actions}
        />
      </Show>
      <Show when={outbox()}>
        {(outbox) => <Outbox value={outbox()} actions={props.actions} />}
      </Show>
    </section>
  );
}
