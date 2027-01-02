import {
  formatBytes,
  formatLogTime,
  formatTimestamp,
} from '../protocol/format.ts';
import type { FacadePairing, TlsStatus } from '../protocol/types.ts';
import { type createFacadeClient, tlsStateLabels } from './facade.ts';

type Reading<T> = {
  value?: T;
  received?: number;
  error?: string;
  current?: boolean;
};
type ConnectionLoss = 'Offline' | 'Reconnecting';
type RefreshReason = 'heartbeat' | 'invalidate';
type Link = NonNullable<FacadePairing['link']>['state'];
const labels = {
  connected: 'Connected',
  lost: 'Lost contact',
  unknown: 'Unknown',
};

export function fleetDate(at: number) {
  return new Date(at).toLocaleDateString(undefined, { dateStyle: 'medium' });
}

function elapsed(ms: number) {
  const seconds = Math.floor(ms / 1000);
  if (seconds <= 0) return 'just now';
  if (seconds < 60) return `${seconds} sec ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} hr ago`;
  const days = Math.floor(seconds / 86400);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

function stamp(at: number, now: number) {
  const time = fleetDate(at) === fleetDate(now)
    ? formatLogTime(at)
    : formatTimestamp(at);
  const age = elapsed(now - at);
  return { time, age, label: `${time} (${age})` };
}

function backlog(count: number | null | undefined, action: string) {
  if (count == null) return 'Not reported';
  return count ? `${count} awaiting ${action}` : 'None pending';
}

function matchesGrant(
  row: FacadePairing,
  grant: Pick<TlsStatus, 'node'> & { pairing?: TlsStatus['pairing'] },
) {
  return row.state === 'paired' && grant.pairing?.state === 'paired' &&
    row.id === grant.pairing.id && row.node === grant.node;
}

function deliveryFor(row: FacadePairing, tls: TlsStatus, now: number) {
  const node = tls.nodes?.find((item) => matchesGrant(row, item));
  const single = !tls.nodes && matchesGrant(row, tls);
  if (!node && !single) return;
  const inventory = single ? tls : node?.inventory;
  const exchange = single ? tls.link?.lastExchange : node?.lastExchange;
  const expires = inventory?.leaf?.expires;
  const error = single ? tls.lastError : node?.error;
  return {
    error,
    exchange: exchange == null ? undefined : stamp(exchange, now).label,
    stale: !!error || exchange == null || !fresh(row, exchange, now),
    delivery: inventory?.delivery === 'acknowledged'
      ? 'Delivered'
      : inventory?.delivery === 'pending'
      ? 'Delivery pending'
      : inventory
      ? 'Waiting for certificate'
      : 'Not reported',
    expires: expires == null
      ? inventory ? 'Not issued' : 'Not reported'
      : `${expires <= now ? 'Expired: ' : ''}${formatTimestamp(expires)}`,
  };
}

function fresh(row: FacadePairing, at: number, now: number) {
  return now >= at && now - at < (row.freshForMs ?? 0);
}

function linkAt(row: FacadePairing, now: number): Link {
  const link = row.link;
  if (link?.lastContact == null) return 'unknown';
  if (link.state === 'lost') return 'lost';
  return link.stale || !fresh(row, link.lastContact, now)
    ? 'unknown'
    : link.state;
}

function fleetNode(
  row: FacadePairing,
  paired: FacadePairing[],
  now: number,
  current: boolean,
  tls?: TlsStatus,
) {
  const last = row.link?.lastContact;
  const link = current ? linkAt(row, now) : 'unknown';
  const stale = link !== 'connected';
  const { outbound, inbound } = row.pending ?? {};
  const catchingUp = !stale && !!(outbound || inbound);
  const note = !current
    ? `${labels[linkAt(row, row.asOf)]} at ${stamp(row.asOf, now).time}`
    : catchingUp
    ? 'Catching up'
    : link !== 'unknown'
    ? undefined
    : !row.link
    ? 'Not reported'
    : last == null
    ? 'Waiting for first contact'
    : 'Reading expired';
  const disk = row.disk;
  const reportStale = stale || row.observed == null ||
    !fresh(row, row.observed, now);
  const peers = paired.filter((other) => other.id !== row.id).map((other) => {
    const peer = row.peers?.find((peer) => peer.node === other.node);
    if (!peer || row.observed == null) return `${other.node}: Not reported`;
    const status = peer.connected ? 'connected' : 'disconnected';
    return `${peer.node}: ${
      reportStale ? 'was ' : ''
    }${status} (r${peer.rosterRevision})`;
  });
  return {
    row,
    link,
    label: labels[link],
    note,
    stale,
    catchingUp,
    contact: last == null ? undefined : stamp(last, now),
    progress: stamp(row.asOf, now).label,
    outbound: backlog(outbound, 'acknowledgement'),
    inbound: backlog(inbound, 'application'),
    peers,
    reportStale,
    report: row.observed == null ? undefined : stamp(row.observed, now).label,
    disk: disk && {
      free: formatBytes(disk.availableBytes, 'decimal'),
      total: formatBytes(disk.totalBytes, 'decimal'),
      stamp: stamp(disk.observed, now),
      stale: stale || !fresh(row, disk.observed, now),
    },
    delivery: tls && deliveryFor(row, tls, now),
  };
}

function enrollment(row: FacadePairing) {
  const granting = row.state === 'granting';
  const next = granting
    ? `Home is waiting for ${row.node} to confirm the grant.`
    : `Finish pairing on ${row.node} with the Home code.`;
  return {
    row,
    title: granting ? 'Granting access' : 'Pending enrollment',
    guidance: next +
      (row.restartRequired ? ' Restart Home to start the link.' : ''),
  };
}

function sharedTls(tls: TlsStatus) {
  const managed = tls.mode === 'production' || tls.mode === 'staging';
  const schedule = tls.nodes ? tls.schedule : tls;
  const mode = tlsStateLabels[tls.mode];
  const status = !managed
    ? mode
    : !tls.nodes
    ? tlsStateLabels[tls.state]
    : !tls.schedule
    ? 'Schedule unavailable'
    : {
      idle: 'Idle',
      scheduled: 'Scheduled',
      retry: 'Retrying',
      paused: 'Paused',
    }[
      tls.schedule.state
    ];
  const next = schedule?.nextRenewal;
  return {
    mode,
    managed,
    status,
    renewal: !schedule
      ? 'Unavailable'
      : next == null
      ? 'Not scheduled'
      : fleetDate(next),
    error: schedule ? schedule.lastError ?? 'None' : 'Unavailable',
    retry: schedule?.caRetryAt ?? schedule?.nextAttempt,
    rotation: tls.rotation,
    lan: tls.lan,
  };
}

/** Anchor age to Home's clock. Only elapsed time since receipt is local. */
export function fleetView(
  status: Reading<FacadePairing[]>,
  security: Reading<TlsStatus>,
  localNow: number,
  offline?: ConnectionLoss,
) {
  const rows = status.value ?? [];
  const asOf = rows[0]?.asOf ?? status.received;
  const now = asOf == null ? localNow : asOf + Math.max(
    0,
    localNow - (status.received ?? localNow),
  );
  const current = !!status.current && !offline;
  const paired = rows.filter((row) => row.state === 'paired');
  const tls = security.value;
  const tlsCurrent = !!security.current && !offline;
  const shared = tls && sharedTls(tls);
  const nodes = paired.map((row) =>
    fleetNode(row, paired, now, current, shared?.managed ? tls : undefined)
  );
  const connected =
    paired.filter((row) =>
      linkAt(row, current ? now : row.asOf) === 'connected'
    ).length;
  const cause = offline ?? (status.error && 'Refresh failed');
  const last = asOf == null ? undefined : stamp(asOf, now);
  const count = paired.length
    ? `${connected} of ${paired.length} connected`
    : 'No paired Facades';
  const summary = !last
    ? cause ? 'Facade status unavailable' : 'Checking Facades...'
    : !current
    ? `${count} at ${last.time}`
    : paired.length
    ? `${count} to Home`
    : count;
  const notice = cause
    ? `${cause}. Current links are unknown.` +
      (last ? ` Showing Home's last update from ${last.label}.` : '') +
      (!offline && status.error ? ` ${status.error}` : '')
    : undefined;
  const rotationTarget = current && tlsCurrent && shared?.managed && tls &&
      paired.some((row) => matchesGrant(row, tls))
    ? JSON.stringify([
      tls.mode,
      tls.name,
      tls.pairing?.id,
      tls.active?.generation,
      tls.pending?.generation,
      paired.toSorted((a, b) => a.id.localeCompare(b.id)).map((row) => [
        row.id,
        row.incarnation,
      ]),
    ])
    : undefined;
  return {
    summary,
    notice,
    offline,
    current,
    empty: current && rows.length === 0,
    nodes,
    pending: rows.filter((row) =>
      row.state === 'pending' || row.state === 'granting'
    ).map(enrollment),
    history: rows.filter((row) => row.state === 'revoked'),
    tls: shared,
    tlsCurrent,
    tlsLabel: tlsCurrent && shared
      ? shared.status
      : offline || security.error
      ? 'Unavailable'
      : 'Checking...',
    tlsError: !offline && security.error
      ? `TLS refresh failed. ${security.error}`
      : undefined,
    tlsDate: !tlsCurrent && security.received != null
      ? formatTimestamp(security.received)
      : undefined,
    rotationTarget,
    tlsName: tls?.name ?? 'this server',
    now,
  };
}

export type FleetView = ReturnType<typeof fleetView>;
export type FleetNode = FleetView['nodes'][number];
export const initialFleet = fleetView({}, {}, 0);

/** Independent reads: a slow or failed TLS read cannot hide worker changes.
 * Coalesce invalidations into one trailing read for each in-flight route. */
function reading<T>(
  load: (signal: AbortSignal) => Promise<T>,
  publish: () => void,
  explain: (error: unknown) => string,
  now: () => number,
) {
  let sample: Reading<T> = {};
  let request: AbortController | undefined;
  let pending: Promise<void> | undefined;
  let invalidated = false;

  function refresh(reason: RefreshReason): Promise<void> {
    if (pending) {
      // A heartbeat joins the read, including any queued replacement.
      if (reason === 'invalidate') invalidated = true;
      return pending;
    }
    request = new AbortController();
    pending = read(request);
    return pending;
  }

  async function read(controller: AbortController) {
    try {
      const value = await load(controller.signal);
      if (request !== controller || invalidated) return;
      sample = { value, received: now(), current: true };
    } catch (error) {
      if (request !== controller || invalidated) return;
      sample = { ...sample, current: false, error: explain(error) };
    } finally {
      if (request === controller) {
        request = undefined;
        pending = undefined;
        if (invalidated) {
          invalidated = false;
          await refresh('invalidate');
        } else publish();
      }
    }
  }

  function stop(clear: boolean) {
    request?.abort();
    request = undefined;
    pending = undefined;
    invalidated = false;
    sample = clear ? {} : { ...sample, current: false };
  }

  return {
    refresh,
    stop,
    get sample() {
      return sample;
    },
  };
}

export function createFleet(
  client: ReturnType<typeof createFacadeClient>,
  publish: (view: FleetView) => void,
  explain: (error: unknown) => string,
  now = Date.now,
) {
  let active = false;
  let offline: ConnectionLoss | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const status = reading(
    async (signal) => {
      const { facade } = await client.status(signal);
      if (!Array.isArray(facade)) throw new RangeError('Missing fleet status.');
      return facade;
    },
    render,
    explain,
    now,
  );
  const tls = reading(
    async (signal) => {
      const { tls } = await client.tlsStatus(signal);
      if (!tls?.mode) throw new RangeError('Missing TLS status.');
      return tls;
    },
    render,
    explain,
    now,
  );

  function render() {
    clearTimeout(expiry);
    const view = fleetView(status.sample, tls.sample, now(), offline);
    // Expire observations even if a heartbeat or the next HTTP read stalls.
    // This deadline only updates the display; it never starts network I/O.
    let delay = Infinity;
    for (const { row, stale } of view.nodes) {
      if (stale || !row.freshForMs) continue;
      for (
        const at of [row.link?.lastContact, row.disk?.observed, row.observed]
      ) {
        if (at != null && fresh(row, at, view.now)) {
          delay = Math.min(delay, at + row.freshForMs - view.now);
        }
      }
    }
    if (Number.isFinite(delay)) {
      expiry = setTimeout(render, Math.min(delay, 2_147_483_647));
    }
    publish(view);
  }

  async function refresh(reason: RefreshReason = 'invalidate') {
    if (!active || offline) return;
    await Promise.all([status.refresh(reason), tls.refresh(reason)]);
  }

  function start() {
    active = true;
    render();
    return refresh();
  }

  function suspend(clear = false) {
    clearTimeout(expiry);
    status.stop(clear);
    tls.stop(clear);
  }

  function stop(clear = false) {
    active = false;
    suspend(clear);
  }

  function connection(loss?: ConnectionLoss) {
    offline = loss;
    if (!active || !loss) return;
    suspend();
    render();
  }

  return { start, stop, refresh, connection };
}
