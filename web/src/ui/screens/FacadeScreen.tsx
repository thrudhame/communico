import { createSignal, For, Show } from 'solid-js';
import { tlsStateLabels } from '../../client/facade.ts';
import {
  canRotateTls,
  conflictKinds,
  type createOperations,
  facadeTabs,
  operationOptions,
  type OperationsState,
} from '../../client/operations.ts';
import { formatTimestamp } from '../../protocol/format.ts';
import type {
  Conflicts,
  ConflictSelector,
  FacadePairing,
  ReplicationProgress,
  TlsStatus,
} from '../../protocol/types.ts';
import {
  OperationTabs,
  ReadNotice,
  submitFields,
} from '../components/OperationsControls.tsx';
import { Button } from '../primitives/Button.tsx';
import { DataTable } from '../primitives/DataTable.tsx';
import { Icon } from '../primitives/Icon.tsx';
import { Select } from '../primitives/Select.tsx';
import { Sheet } from '../primitives/Sheet.tsx';
import { CopyCode } from '../setup/CopyCode.tsx';
import { SetupMark } from '../setup/SetupMarks.tsx';
import { ScreenTitle } from './ScreenTitle.tsx';

type FacadeActions = ReturnType<typeof createOperations>['facade'];
const conflictOptions = operationOptions(conflictKinds);

function PairFacadeSheet(props: {
  state: NonNullable<OperationsState['pairingSheet']>;
  actions: FacadeActions;
}) {
  function submit(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    const { facadeCode } = submitFields(event);
    void props.actions.generateHomeCode(facadeCode);
  }
  return (
    <Sheet
      title='Pair a facade'
      subtitle={props.state.reply
        ? `${props.state.reply.node} added. Finish enrollment on the facade.`
        : 'Paste the code from the new facade to add it to Home.'}
      class='setup-surface setup-pair-sheet'
      appearance='detail'
      closeText='Close'
      busy={props.state.busy}
      onDismiss={props.actions.closePairing}
      leading={
        <div class='setup-pair-marks' role='img' aria-label='Facade to Home'>
          <SetupMark role='facade' />
          <svg viewBox='0 0 32 24' aria-hidden='true'>
            <path
              d='M2 12h26m-9-9 9 9-9 9'
              fill='none'
              stroke='currentColor'
              stroke-width='2.5'
              stroke-linecap='round'
              stroke-linejoin='round'
            />
          </svg>
          <SetupMark role='home' />
        </div>
      }
    >
      <Show
        when={props.state.reply}
        fallback={
          <form class='setup-form' onSubmit={submit}>
            <label class='setup-field'>
              Facade Pairing Code
              <textarea
                name='facadeCode'
                rows={4}
                placeholder='communico-facade-v1:...'
                required
                spellcheck={false}
              />
            </label>
            <Show when={props.state.error}>
              <p class='setup-feedback' role='alert'>{props.state.error}</p>
            </Show>
            <Button type='submit' variant='primary' disabled={props.state.busy}>
              {props.state.busy ? 'Generating...' : 'Generate Home code'}
            </Button>
          </form>
        }
      >
        {(reply) => (
          <div class='setup-form'>
            <div class='setup-field'>
              <CopyCode
                label='Home Enrollment Code'
                value={reply().homeCode}
                rows={4}
              />
              <small>
                Paste this code into the facade wizard to finish pairing.
              </small>
            </div>
            <Show when={reply().restartRequired}>
              <p class='setup-warning'>
                <strong>Restart Home to start the link.</strong>{' '}
                Generating a code does not restart Home.
              </p>
            </Show>
          </div>
        )}
      </Show>
      <Show when={!props.state.reply}>
        <p class='setup-warning'>
          <strong>First facade?</strong>{' '}
          Adding a new node can require a Home restart to start the link.
        </p>
      </Show>
    </Sheet>
  );
}

function nodeTls(tls: TlsStatus, node: string) {
  const item = tls.nodes?.find((entry) => entry.node === node);
  if (!item) return 'Not reported';
  if (item.error) return `Error: ${item.error}`;
  const leaf = item.inventory?.leaf;
  if (!leaf) return 'Waiting for certificate';
  if (leaf.expires <= Date.now()) return 'Expired';
  return `${
    item.inventory?.delivery === 'pending' ? 'Delivery pending' : 'Valid'
  } until ${formatTimestamp(leaf.expires)}`;
}

function FacadeStatus(props: {
  pairings: FacadePairing[];
  tls: TlsStatus;
  actions: FacadeActions;
}) {
  return (
    <div class='operation-stack facade__status'>
      <section>
        <h2>
          <Icon name='shield' />Pairing
        </h2>
        <For
          each={props.pairings}
          keyed={(pairing) => pairing.id}
          fallback={<p class='operation-note'>No facade pairings.</p>}
        >
          {(pairing) => (
            <dl class='facade__facts'>
              <div>
                <dt title={pairing().id}>{pairing().node}</dt>
                <dd>
                  <span
                    class={[
                      'status-dot',
                      pairing().state === 'paired' && 'status-dot--live',
                    ]}
                  />
                  {pairing().state === 'paired' ? 'Active' : pairing().state}
                </dd>
              </div>
              <Show
                when={props.pairings.length > 1 && pairing().state === 'paired'}
              >
                <Show when={props.tls.nodes}>
                  <div>
                    <dt>Managed TLS</dt>
                    <dd>{nodeTls(props.tls, pairing().node)}</dd>
                  </div>
                </Show>
                <div>
                  <dt>Peer mesh</dt>
                  <dd>
                    {pairing().peers?.map((peer) =>
                      `${peer.node}: ${
                        peer.connected ? 'connected' : 'disconnected'
                      } (r${peer.rosterRevision})`
                    ).join(', ') || 'Not reported'}
                  </dd>
                </div>
                <Show when={pairing().observed}>
                  <div>
                    <dt>Last report</dt>
                    <dd>{formatTimestamp(pairing().observed!)}</dd>
                  </div>
                </Show>
              </Show>
              <div>
                <dt>Duplicate transactions</dt>
                <dd>
                  {pairing().roamingDuplicateTransactions ?? 'Not reported'}
                  <Show when={pairing().state !== 'revoked'}>
                    <Button
                      variant='danger-link'
                      onClick={() => props.actions.revokePairing(pairing())}
                    >
                      Revoke pairing
                    </Button>
                  </Show>
                </dd>
              </div>
            </dl>
          )}
        </For>
      </section>
      <section>
        <h2>
          <Icon name='lock' />Managed TLS
        </h2>
        <dl class='facade__facts'>
          <div>
            <dt>Mode</dt>
            <dd>{tlsStateLabels[props.tls.mode]}</dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>
              <Show when={props.tls.state === 'ready'}>
                <span class='status-dot status-dot--live' />
              </Show>
              {tlsStateLabels[props.tls.state]}
            </dd>
          </div>
          <div>
            <dt>Certificate expires</dt>
            <dd>
              {props.tls.leaf
                ? formatTimestamp(props.tls.leaf.expires)
                : 'Not issued'}
            </dd>
          </div>
          <div>
            <dt>Next renewal</dt>
            <dd>
              {props.tls.nextRenewal === null
                ? 'Not scheduled'
                : formatTimestamp(props.tls.nextRenewal)}
            </dd>
          </div>
          <div>
            <dt>Last error</dt>
            <dd>{props.tls.lastError ?? 'None'}</dd>
          </div>
        </dl>
        <Show when={canRotateTls(props.tls)}>
          <Button
            variant='outline'
            onClick={() => props.actions.rotateTls(props.tls)}
          >
            Rotate key
          </Button>
        </Show>
      </section>
    </div>
  );
}

function Replication(props: { data: ReplicationProgress }) {
  return (
    <div class='operation-stack'>
      <section>
        <h2>Source progress</h2>
        <DataTable
          label='Replication sources'
          columns={['Scope', 'Source', 'Cut']}
        >
          <For
            each={props.data.sources}
            fallback={
              <tr>
                <td colspan={3}>No replication sources.</td>
              </tr>
            }
          >
            {(source) => (
              <tr>
                <td>{source.scope}</td>
                <td>{source.source ?? 'Local'}</td>
                <td>{source.cut}</td>
              </tr>
            )}
          </For>
        </DataTable>
      </section>
      <section>
        <h2>Streams</h2>
        <DataTable
          label='Replication streams'
          columns={[
            'Peer',
            'Scope',
            'Direction',
            'Received',
            'Published',
            'Applied',
            'State',
          ]}
        >
          <For
            each={props.data.streams}
            fallback={
              <tr>
                <td colspan={7}>No replication streams.</td>
              </tr>
            }
          >
            {(stream) => (
              <tr>
                <td>{stream.peer}</td>
                <td>{stream.scope}</td>
                <td>{stream.direction === 'in' ? 'Inbound' : 'Outbound'}</td>
                <td>{stream.received.sequence}</td>
                <td>{stream.published?.sequence ?? 'None'}</td>
                <td>{stream.applied.sequence}</td>
                <td>{stream.ready ? 'Ready' : 'Pending'}</td>
              </tr>
            )}
          </For>
        </DataTable>
      </section>
    </div>
  );
}

function ConflictLookup(
  props: { data?: Conflicts; onLookup(query: ConflictSelector): void },
) {
  const [kind, setKind] = createSignal<ConflictSelector['kind']>(
    'account-data',
  );
  function lookup(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    const fields = submitFields(event);
    const selected = kind();
    const localpart = fields.localpart.trim();
    props.onLookup(
      selected === 'account-data'
        ? {
          kind: selected,
          localpart,
          roomId: fields.roomId.trim(),
          type: fields.type.trim(),
        }
        : { kind: selected, localpart },
    );
  }
  return (
    <div class='operation-stack'>
      <form class='operation-inline-form' onSubmit={lookup}>
        <div class='operation-field'>
          <span>Kind</span>
          <Select
            label='Conflict kind'
            options={conflictOptions}
            value={kind()}
            onChange={(value) => setKind(value as ConflictSelector['kind'])}
          />
        </div>
        <label class='operation-field'>
          Localpart<input class='operation-input' name='localpart' required />
        </label>
        <Show when={kind() === 'account-data'}>
          <label class='operation-field'>
            Room ID (optional)<input class='operation-input' name='roomId' />
          </label>
          <label class='operation-field'>
            Event type<input class='operation-input' name='type' required />
          </label>
        </Show>
        <Button type='submit' variant='outline'>Look up conflicts</Button>
      </form>
      <Show when={props.data}>
        {(data) => (
          <>
            <p>
              Winner: <code>{data().winner ?? 'None'}</code> | Pending:{' '}
              {data().pending}
            </p>
            <DataTable
              label='Conflict alternatives'
              columns={[
                'Operation',
                'Source',
                'Sequence',
                'Payload hash',
                'State',
              ]}
            >
              <For
                each={data().alternatives}
                fallback={
                  <tr>
                    <td colspan={5}>No conflict alternatives.</td>
                  </tr>
                }
              >
                {(row) => (
                  <tr>
                    <td>
                      <code>{row.operationId}</code>
                    </td>
                    <td>{row.source}</td>
                    <td>{row.sequence}</td>
                    <td>
                      <code>{row.payloadHash}</code>
                    </td>
                    <td>{row.state}</td>
                  </tr>
                )}
              </For>
            </DataTable>
          </>
        )}
      </Show>
    </div>
  );
}

export function FacadeScreen(props: {
  state: OperationsState;
  actions: FacadeActions;
  onRetry(): void;
}) {
  function status() {
    const data = props.state.facade.data;
    return data?.tab === 'status' ? data : undefined;
  }
  function replication() {
    const data = props.state.facade.data;
    return data?.tab === 'replication' ? data.replication : undefined;
  }
  function conflicts() {
    const data = props.state.facade.data;
    return data?.tab === 'conflicts' ? data.conflicts : undefined;
  }
  return (
    <section class='screen operations facade'>
      <ScreenTitle title='Facade & TLS' />
      <OperationTabs
        labels={facadeTabs}
        value={props.state.facadeTab}
        onChange={props.actions.selectFacade}
      />
      <Show when={props.state.facadeTab === 'status'}>
        <div class='facade__pair-actions'>
          <Button variant='primary' onClick={props.actions.openPairing}>
            Pair a facade
          </Button>
        </div>
      </Show>
      <Show when={props.state.pairingSheet}>
        {(state) => <PairFacadeSheet state={state()} actions={props.actions} />}
      </Show>
      <ReadNotice state={props.state.facade} onRetry={props.onRetry} />
      <Show when={status()}>
        {(data) => (
          <FacadeStatus
            pairings={data().facade}
            tls={data().tls}
            actions={props.actions}
          />
        )}
      </Show>
      <Show when={replication()}>
        {(data) => <Replication data={data()} />}
      </Show>
      <Show when={props.state.facadeTab === 'conflicts'}>
        <ConflictLookup
          data={conflicts()}
          onLookup={props.actions.lookupConflict}
        />
      </Show>
      <p class='operation-note operation-footnote'>
        <Icon name='info' />
        Host-path enrollment, backup, certificate writes and conflict export use
        the Unix socket (<code>admin.sock</code>).
      </p>
    </section>
  );
}
