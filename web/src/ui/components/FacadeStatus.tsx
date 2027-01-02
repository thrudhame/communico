import type { JSX } from '@solidjs/web';
import { createEffect, createSignal, For, Show } from 'solid-js';
import {
  fleetDate,
  type FleetNode,
  type FleetView,
} from '../../client/fleet.ts';
import type { createOperations } from '../../client/operations.ts';
import { formatTimestamp } from '../../protocol/format.ts';
import { Button } from '../primitives/Button.tsx';
import { DataTable } from '../primitives/DataTable.tsx';
import { Icon } from '../primitives/Icon.tsx';
import { Sheet } from '../primitives/Sheet.tsx';
import { StatusBanner } from '../primitives/StatusBanner.tsx';

type Actions = ReturnType<typeof createOperations>['facade'];

function HomeLink(props: { node: FleetNode }) {
  return (
    <>
      <span class='fleet-link' data-link={props.node.link}>
        <Show when={props.node.link === 'connected'}>
          <span class='status-dot' />
        </Show>
        <Show when={props.node.link === 'lost'}>
          <Icon name='warning' />
        </Show>
        {props.node.label}
      </span>
      <Show when={props.node.note}>
        <small class={props.node.catchingUp ? 'fleet-warning' : undefined}>
          {props.node.note}
        </small>
      </Show>
    </>
  );
}

function Reading(props: { value?: string; date?: string; stale: boolean }) {
  return (
    <Show
      when={props.value}
      fallback={<span class='operation-note'>Not reported</span>}
    >
      {props.value}
      <small class={props.stale ? 'fleet-warning' : undefined}>
        {props.stale ? 'Last: ' : ''}
        {props.date}
      </small>
    </Show>
  );
}

function FleetRow(props: {
  node: FleetNode;
  selected: boolean;
  onOpen(button: HTMLButtonElement): void;
}) {
  return (
    <tr
      data-node={props.node.row.node}
      data-pairing={props.node.row.id}
      data-link={props.node.link}
      aria-current={props.selected ? 'true' : undefined}
    >
      <td>
        <button
          type='button'
          class='fleet-open'
          aria-label={`Open ${props.node.row.node}`}
          aria-haspopup='dialog'
          onClick={(event) => props.onOpen(event.currentTarget)}
        >
          {props.node.row.node}
        </button>
      </td>
      <td data-label='Home link'>
        <HomeLink node={props.node} />
      </td>
      <td data-label='Last contact'>
        <Show when={props.node.contact} fallback='Not reported'>
          {(contact) => (
            <>
              {contact().age}
              <small>{contact().time}</small>
            </>
          )}
        </Show>
      </td>
      <td data-label='Free disk'>
        <Reading
          value={props.node.disk?.free}
          date={props.node.disk?.stamp.age}
          stale={!!props.node.disk?.stale}
        />
      </td>
      <td data-label='Version'>
        <Reading
          value={props.node.row.version ?? undefined}
          date={props.node.contact?.age}
          stale={props.node.stale}
        />
      </td>
      <td>
        <Icon name='chevronRight' />
      </td>
    </tr>
  );
}

function Fact(props: { label: string; children: JSX.Element }) {
  return (
    <div>
      <dt>{props.label}</dt>
      <dd>{props.children}</dd>
    </div>
  );
}

function CertificateDelivery(props: { node: FleetNode; fleet: FleetView }) {
  return (
    <section class='fleet-delivery'>
      <Show when={!props.fleet.tlsCurrent}>
        <small class='fleet-warning'>
          {props.fleet.tlsError ?? `TLS: ${props.fleet.tlsLabel}`}
          <Show when={props.fleet.tlsDate}>
            {` Last update: ${props.fleet.tlsDate}`}
          </Show>
        </small>
      </Show>
      <Show when={props.fleet.tls}>
        {(tls) => (
          <Show
            when={tls().managed}
            fallback={
              <>
                <h3>Managed TLS is off</h3>
                <dl>
                  <Fact label='External TLS'>Unknown</Fact>
                </dl>
              </>
            }
          >
            <h3>Certificate delivery</h3>
            <Show when={props.node.delivery} fallback='Not reported'>
              {(delivery) => (
                <>
                  <small
                    class={delivery().stale || !props.fleet.tlsCurrent
                      ? 'fleet-warning'
                      : undefined}
                  >
                    Last TLS exchange: {delivery().exchange ?? 'Not reported'}
                  </small>
                  <dl>
                    <Fact label='Delivery'>{delivery().delivery}</Fact>
                    <Fact label='Certificate expires'>
                      {delivery().expires}
                    </Fact>
                    <Show when={delivery().error}>
                      <Fact label='Last error'>{delivery().error}</Fact>
                    </Show>
                  </dl>
                </>
              )}
            </Show>
          </Show>
        )}
      </Show>
    </section>
  );
}

function FacadeDetails(props: {
  node: FleetNode;
  fleet: FleetView;
  onClose(): void;
  onRevoke(): void;
}) {
  return (
    <Sheet
      title={props.node.row.node}
      appearance='detail'
      class='fleet-details'
      closeText={
        <>
          Close<Icon name='close' />
        </>
      }
      focusClose
      onDismiss={props.onClose}
    >
      <div class='fleet-details__body' data-pairing={props.node.row.id}>
        <div>
          <div class='fleet-details__link'>
            <span class='operation-note'>Home link:</span>
            <HomeLink node={props.node} />
          </div>
          <Show when={props.fleet.notice}>
            <small class='fleet-warning'>{props.fleet.notice}</small>
          </Show>
          <small>
            Last successful contact:{' '}
            {props.node.contact?.label ?? 'Not reported'}
          </small>
        </div>
        <section class='fleet-replication'>
          <h3>Replication</h3>
          <small class={props.node.stale ? 'fleet-warning' : undefined}>
            {props.node.stale ? 'Last known backlog' : 'Home observation'}:{' '}
            {props.node.progress}
          </small>
          <dl>
            <Fact label={`Home to ${props.node.row.node}`}>
              {props.node.outbound}
            </Fact>
            <Fact label={`${props.node.row.node} to Home`}>
              {props.node.inbound}
            </Fact>
            <Fact label='Duplicate transactions'>
              {props.node.row.roamingDuplicateTransactions ?? 'Not reported'}
            </Fact>
          </dl>
        </section>
        <section class='fleet-report'>
          <h3>Report from {props.node.row.node}</h3>
          <small class={props.node.reportStale ? 'fleet-warning' : undefined}>
            Last peer report: {props.node.report ?? 'Not reported'}
          </small>
          <dl>
            <Fact label='Peer links'>
              <For each={props.node.peers} fallback='No other paired Facades'>
                {(peer) => <div>{peer}</div>}
              </For>
            </Fact>
            <Fact label='Free disk'>
              <Reading
                value={props.node.disk
                  ? `${props.node.disk.free} of ${props.node.disk.total}`
                  : undefined}
                date={props.node.disk?.stamp.label}
                stale={!!props.node.disk?.stale}
              />
            </Fact>
            <Fact label='Running version'>
              <Reading
                value={props.node.row.version ?? undefined}
                date={props.node.contact?.label}
                stale={props.node.stale}
              />
            </Fact>
          </dl>
        </section>
        <CertificateDelivery node={props.node} fleet={props.fleet} />
        <footer>
          <Button
            variant='danger-link'
            disabled={!props.fleet.current}
            onClick={props.onRevoke}
          >
            Revoke pairing with {props.node.row.node}
          </Button>
          <small>
            Requires confirmation. This removes the Facade's access to Home.
          </small>
          <small>
            Pairing <code>{props.node.row.id}</code>
          </small>
        </footer>
      </div>
    </Sheet>
  );
}

function SharedTls(props: {
  fleet: FleetView;
  onRotate(): void;
  onRetry(): void;
}) {
  return (
    <section class='fleet-tls' aria-labelledby='fleet-tls-title'>
      <div class='fleet-heading'>
        <h2 id='fleet-tls-title'>
          <Icon name='lock' />Shared TLS
        </h2>
        <Show when={props.fleet.rotationTarget}>
          <Button variant='outline' onClick={props.onRotate}>Rotate key</Button>
        </Show>
      </div>
      <Show when={props.fleet.tlsError}>
        <StatusBanner>
          {props.fleet.tlsError}{' '}
          <Button variant='link' onClick={() => props.onRetry()}>Retry</Button>
        </StatusBanner>
      </Show>
      <Show when={props.fleet.tls} fallback={props.fleet.tlsLabel}>
        {(tls) => (
          <dl class='fleet-schedule'>
            <Show
              when={tls().managed}
              fallback={
                <>
                  <Fact label='Managed TLS'>{tls().mode}</Fact>
                  <Show when={props.fleet.nodes.length > 0}>
                    <Fact label='External TLS'>Unknown</Fact>
                  </Show>
                </>
              }
            >
              <Fact label='Mode'>{tls().mode}</Fact>
              <Fact label='Next renewal'>{tls().renewal}</Fact>
              <Fact label='Last error'>{tls().error}</Fact>
              <Fact label='Status'>{tls().status}</Fact>
              <Show when={tls().retry != null}>
                <Fact label='Next attempt'>
                  {formatTimestamp(tls().retry!)}
                </Fact>
              </Show>
              <Show when={tls().rotation && tls().rotation !== 'none'}>
                <Fact label='Rotation'>{tls().rotation}</Fact>
              </Show>
              <Show when={tls().lan && tls().lan !== 'off'}>
                <Fact label='Home LAN listener'>{tls().lan}</Fact>
              </Show>
            </Show>
            <Show when={props.fleet.tlsDate}>
              <Fact label='Last update'>{props.fleet.tlsDate}</Fact>
            </Show>
          </dl>
        )}
      </Show>
    </section>
  );
}

export function FacadeStatus(props: {
  fleet: FleetView;
  actions: Actions;
  confirming: boolean;
  onRetry(): void;
}) {
  const [selected, select] = createSignal<string>();
  let summary!: HTMLHeadingElement;
  let opener: HTMLButtonElement | undefined;
  const details = () =>
    props.fleet.nodes.find(({ row }) => row.id === selected());

  // Native dialog focus restoration needs a connected opener. If the grant
  // disappears during a confirmation, wait until that modal also closes.
  createEffect(
    () => ({
      id: selected(),
      present: !!details(),
      confirming: props.confirming,
    }),
    ({ id, present, confirming }) => {
      if (present || !opener) return;
      if (id) select(undefined);
      if (confirming) return;
      const target = opener.isConnected ? opener : summary;
      opener = undefined;
      target.focus({ preventScroll: true });
    },
  );

  return (
    <div class='facade__status'>
      <div class='fleet-heading'>
        <h2 ref={summary} tabindex={-1}>
          <Icon name='shield' />
          <span aria-live='polite'>{props.fleet.summary}</span>
        </h2>
        <Button variant='primary' onClick={props.actions.openPairing}>
          Pair a facade
        </Button>
      </div>
      <section class='fleet' aria-label='Facade connections'>
        <Show when={props.fleet.notice}>
          <StatusBanner>
            {props.fleet.notice}
            <Show when={!props.fleet.offline}>
              <Button variant='link' onClick={() => props.onRetry()}>
                Retry
              </Button>
            </Show>
          </StatusBanner>
        </Show>
        <Show when={props.fleet.empty}>
          <p class='operation-note'>
            Choose "Pair a facade" to connect your first Facade to Home.
          </p>
        </Show>
        <Show when={props.fleet.nodes.length > 0}>
          <DataTable
            label='Paired Facades'
            columns={[
              'Facade',
              'Home link',
              'Last contact',
              'Free disk',
              'Version',
              '',
            ]}
          >
            <For each={props.fleet.nodes} keyed={(node) => node.row.id}>
              {(node) => (
                <FleetRow
                  node={node()}
                  selected={selected() === node().row.id}
                  onOpen={(button) => {
                    opener = button;
                    select(node().row.id);
                  }}
                />
              )}
            </For>
          </DataTable>
        </Show>
        <For each={props.fleet.pending} keyed={(entry) => entry.row.id}>
          {(entry) => (
            <div class='fleet-pending' data-pairing={entry().row.id}>
              <strong>{entry().title}</strong>
              <span>{entry().guidance}</span>
              <Button
                variant='danger-link'
                disabled={!props.fleet.current}
                aria-label={`Revoke pairing with ${entry().row.node}`}
                onClick={() => props.actions.revokePairing(entry().row)}
              >
                Revoke pairing
              </Button>
            </div>
          )}
        </For>
        <For each={props.fleet.history} keyed={(row) => row.id}>
          {(row) => (
            <div class='fleet-history' data-pairing={row().id}>
              <strong>Pairing history</strong>
              <span>
                {row().node} was revoked
                {row().retiredAt == null
                  ? ''
                  : ` on ${fleetDate(row().retiredAt!)}`}.
              </span>
              <code>{row().id}</code>
            </div>
          )}
        </For>
      </section>
      <SharedTls
        fleet={props.fleet}
        onRotate={props.actions.rotateTls}
        onRetry={props.onRetry}
      />
      <Show when={details()}>
        {(node) => (
          <FacadeDetails
            node={node()}
            fleet={props.fleet}
            onClose={() => select(undefined)}
            onRevoke={() => props.actions.revokePairing(node().row)}
          />
        )}
      </Show>
    </div>
  );
}
