// One asynchronous owner per stream. A blocked domain holds only its own apply
// cut; hello reconciliation and unrelated streams continue independently.
import { setTimeout as delay } from 'node:timers/promises';
import {
  type DynamicOption,
  resolveOption,
  scheduleDynamicInterval,
} from '#engine/dynamic-interval.ts';
import { acceptsStream, type Hello, type JournalClient } from './client.ts';
import type { registerFacadeWorker } from './fleet.ts';
import type { Heads, Journal, PageLimits } from './journal.ts';
import type { TlsProfile } from '#engine/tls/wire.ts';
import type { Database } from '#engine/store/db.ts';
import { StreamWakes } from './notices.ts';
import {
  type Cut,
  EMPTY_CUT,
  isRoamingStream,
  LinkError,
  type LinkRecord,
  type LiveActivity,
  requireRoamingDeviceSelection,
  type Stream,
  streamKey as key,
} from './protocol.ts';

type Peer =
  & Pick<
    JournalClient,
    'peer' | 'hello' | 'pull' | 'push' | 'ack' | 'notices'
  >
  & Partial<Pick<JournalClient, 'activity'>>;
const ACTIVITY_DEADLINE_MS = 1000;
type Options = {
  journal: Journal;
  client: Peer;
  limits: PageLimits;
  // The owning domain chooses Journal.apply for same-file effects, or idempotent
  // domain commit then Journal.complete for cross-file effects. No network in tx.
  apply(stream: Stream): Promise<boolean>;
  tenantDeferredResults?: Database;
  prepareRetainedExports?(): Promise<void>;
  verifyRoaming?(records: readonly LinkRecord[]): Promise<void>;
  roamingDeviceSelection?(stream: Stream): boolean | Promise<boolean>;
  roamingReceived?(streams: readonly Stream[]): void;
  failed(error: unknown, stream?: Stream): void;
  acknowledged?(stream: Stream): void;
  activity?: LiveActivity;
};
function sameCut(a: Cut, b: Cut) {
  return a.sequence === b.sequence && a.hash === b.hash;
}
function advance(held: Cut, remote: Cut) {
  if (
    remote.sequence < held.sequence ||
    (remote.sequence === held.sequence && remote.hash !== held.hash)
  ) {
    throw new LinkError(
      'LINK_DIVERGED',
      'remote journal head regressed or changed',
    );
  }
}

/** Local domains can depend on another stream's application, not its receipt.
 * Keep one current retry per incomplete stream, including while it is running.
 * Empty streams are not dependencies and never amplify a completion wake. */
class ApplicationDependencies {
  private readonly pending = new Map<string, () => void>();

  track(stream: Stream, heads: Heads, retry: () => void) {
    const id = key(stream);
    if (heads.received.sequence > heads.applied.sequence) {
      this.pending.set(id, retry);
    } else {
      this.pending.delete(id);
    }
  }

  progressed(stream: Stream) {
    const id = key(stream);
    for (const [other, retry] of this.pending) {
      if (other !== id) retry();
    }
  }
}

/** One queue per pairing. A caller can only join a hello not yet sent. */
export function coalesceHello(hello: (signal?: AbortSignal) => Promise<Hello>) {
  let settled = Promise.resolve();
  let queued: Promise<Hello> | undefined;
  return function freshHello(signal?: AbortSignal): Promise<Hello> {
    if (!queued) {
      queued = settled.then(function sendHello() {
        queued = undefined;
        return hello(signal);
      });
      // A failed request must not stop the next generation.
      settled = queued.then(() => {}, () => {});
    }
    return queued;
  };
}

export class JournalReconciler {
  private readonly running = new Map<string, Promise<void>>();
  private readonly rerun = new Set<string>();
  private readonly dependencies = new ApplicationDependencies();
  // Observe once per actual exchange, including fresh per-stream reads.
  // Coalesced callers must not re-date one response when they resume.
  private readonly hello = coalesceHello(async (signal) => {
    try {
      const hello = await this.options.client.hello(signal);
      if (hello.observation !== null) this.helloHealth?.(true, hello);
      return hello;
    } catch (error) {
      this.helloHealth?.(false);
      throw error;
    }
  });
  constructor(
    private readonly options: Options,
    private readonly activityProgressed: () => void = () => {},
    private readonly helloHealth?: (ready: boolean, hello?: Hello) => void,
  ) {}

  async reconcile(
    signal?: AbortSignal,
    streams?: readonly Stream[],
  ): Promise<Hello> {
    const selected = streams && new Set(streams.map(key));
    function includes(stream: Stream) {
      return !selected || selected.has(key(stream));
    }
    const hello = await this.hello(signal);
    if (hello.retainedReplay) await this.options.prepareRetainedExports?.();
    const { client, journal } = this.options;
    const outgoing = (await journal.streams(client.peer.node, 'out')).filter((
      stream,
    ) =>
      stream.source === 'home' && stream.incarnation === client.peer.pairing &&
      includes(stream)
    );
    const incoming = (await journal.streams(client.peer.node, 'in')).filter((
      stream,
    ) =>
      stream.source === client.peer.node &&
      stream.incarnation === client.peer.incarnation && includes(stream)
    );
    const remoteOut = new Map(
      hello.outgoing.map((stream) => [key(stream), stream]),
    );
    // A source disappearing on an unchanged incarnation is data loss, not an
    // empty stream to forget or silently replace with a new source identity.
    for (const held of incoming) {
      if (!acceptsStream(hello, held)) continue;
      if (!remoteOut.has(key(held))) {
        this.options.failed(
          new LinkError('LINK_DIVERGED', 'facade source stream disappeared'),
          held,
        );
      }
    }
    for (const stream of outgoing) {
      if (!acceptsStream(hello, stream)) continue;
      this.start('out', stream, signal);
    }
    for (const stream of hello.outgoing) {
      if (includes(stream)) this.start('in', stream, signal);
    }
    return hello;
  }

  private start(
    direction: string,
    stream: Heads,
    signal?: AbortSignal,
  ) {
    const id = direction + ':' + key(stream);
    if (this.running.has(id)) {
      this.rerun.add(id);
      return;
    }
    const job = (async () => {
      try {
        do {
          this.rerun.delete(id);
          try {
            // A wake received during an admitted pass is retained. Its next pass
            // obtains fresh cuts, never the hello preceding the previous ACK.
            const current = await this.hello(signal);
            if (!acceptsStream(current, stream)) continue;
            if (direction === 'out') await this.push(stream, current, signal);
            else {
              const source = current.outgoing.find((entry) =>
                key(entry) === key(stream)
              );
              if (!source) {
                throw new LinkError(
                  'LINK_DIVERGED',
                  'facade source stream disappeared',
                );
              }
              await this.pull(source, current, signal);
            }
          } catch (error) {
            if (
              signal?.aborted &&
              (error === signal.reason ||
                (error instanceof Error && error.name === 'AbortError'))
            ) return;
            this.options.failed(error, stream);
          }
        } while (!signal?.aborted && this.rerun.delete(id));
      } finally {
        this.running.delete(id);
      }
    })();
    this.running.set(id, job);
  }

  async drain(): Promise<void> {
    // Completing one admitted domain may admit a dependent stream's retry.
    while (this.running.size) await Promise.all(this.running.values());
  }

  private async push(stream: Heads, hello: Hello, signal?: AbortSignal) {
    const { client, journal, limits } = this.options;
    const peer = client.peer.node;
    const remote = hello.incoming.find((entry) => key(entry) === key(stream));
    let ack = await journal.acknowledged(peer, stream);
    advance(ack.received, remote?.received ?? EMPTY_CUT);
    advance(ack.applied, remote?.applied ?? EMPTY_CUT);
    // A legacy reader sees only the ordinary control, including its announced
    // source head. The retained suffix cannot become its readiness debt.
    const ordinaryControl =
      !hello.retainedReplay && stream.stream === 'owner-control'
        ? (await journal.outgoing(
          peer,
          stream,
          `owner-control:${stream.incarnation}:1`,
        ))?.record
        : undefined;
    for (;;) {
      signal?.throwIfAborted();
      if (ordinaryControl && ack.applied.sequence >= ordinaryControl.sequence) {
        return;
      }
      const page = ordinaryControl
        ? {
          records: ack.received.sequence < ordinaryControl.sequence
            ? [ordinaryControl]
            : [],
          head: {
            sequence: ordinaryControl.sequence,
            hash: ordinaryControl.hash,
          },
        }
        : await journal.page(
          peer,
          'out',
          stream,
          ack.received.sequence,
          limits,
          hello.retainedReplay === true,
          'poll',
        );
      const next = await client.push(
        stream,
        page.records,
        ack.applied,
        signal,
        page.head,
      );
      await journal.ack(
        peer,
        stream,
        next.received,
        next.applied,
        next.results,
        hello.retainedReplay === true,
      );
      if (next.applied.sequence > ack.applied.sequence) {
        this.options.acknowledged?.(stream);
        this.activityProgressed();
      }
      const progressed = !sameCut(ack.received, next.received) ||
        !sameCut(ack.applied, next.applied);
      ack = next;
      // Receipt can advance before the receiver's application commits. Drain
      // toward this page's source head, not the old hello's applied cut; a
      // no-progress response still yields rather than spinning on blocked work.
      if (
        !progressed ||
        (ack.received.sequence >= page.head.sequence &&
          ack.applied.sequence >= page.head.sequence)
      ) break;
    }
  }

  private async pull(stream: Heads, hello: Hello, signal?: AbortSignal) {
    const options = this.options;
    const { client, journal, limits } = options;
    const peer = client.peer.node;
    let held = await journal.heads(peer, 'in', stream);
    const legacy = !hello.retainedReplay;
    const remote = hello.exportAcks.find((entry) => key(entry) === key(stream));
    let remoteApplied = remote?.applied ?? EMPTY_CUT;
    const readable = legacy && held.received.sequence > stream.received.sequence
      ? await journal.ordinaryImportHead(peer, stream, remoteApplied)
      : held.received;
    advance(readable, stream.received);
    let target = stream.received;
    if (held.received.sequence < target.sequence) {
      await requireRoamingDeviceSelection(stream, function selectedDevices() {
        return options.roamingDeviceSelection?.(stream);
      });
    }
    while (held.received.sequence < target.sequence) {
      signal?.throwIfAborted();
      const page = await client.pull(stream, held.received.sequence, signal);
      if (!page.records.length) {
        throw new LinkError(
          'LINK_DIVERGED',
          'source omitted records below its head',
        );
      }
      if (isRoamingStream(stream)) {
        if (!this.options.verifyRoaming) {
          throw new LinkError(
            'LINK_CAPABILITY_MISMATCH',
            'roaming verifier not composed',
          );
        }
        await this.options.verifyRoaming(page.records);
      }
      await journal.receive(peer, page.records);
      if (isRoamingStream(stream)) this.options.roamingReceived?.([stream]);
      held = await journal.heads(peer, 'in', stream);
      advance(held.received, page.head);
      // A capable reader may get an ordinary page before reaching the
      // boundary. Keep its negotiated target until that suffix is pulled.
      if (legacy || page.head.sequence >= target.sequence) target = page.head;
    }
    advance(remote?.received ?? EMPTY_CUT, held.received);
    advance(remoteApplied, held.applied);
    const track = () =>
      this.dependencies.track(
        stream,
        held,
        () => this.start('in', stream, signal),
      );
    track();
    const acknowledge = async () => {
      for (;;) {
        const ack = await journal.acknowledgement(
          peer,
          stream,
          remoteApplied,
          limits,
          !legacy,
        );
        await client.ack(stream, ack, signal);
        const previous = remoteApplied;
        remoteApplied = ack.applied;
        if (
          sameCut(previous, remoteApplied) ||
          remoteApplied.sequence >=
            (await journal.heads(peer, 'in', stream)).applied.sequence
        ) break;
      }
    };
    // Receipt survives even if the next domain operation blocks or refuses.
    if (isRoamingStream(stream) && this.options.roamingReceived) {
      // A local inbox owns apply even when the next pull/ACK loses its socket.
      this.options.roamingReceived([stream]);
      return await acknowledge();
    }
    await acknowledge();
    while (
      !signal?.aborted && (!legacy || held.applied.sequence < target.sequence ||
        held.applied.sequence >= held.received.sequence) &&
      await this.options.apply(stream)
    ) {
      // A callback cannot report success without completing a contiguous record.
      const next = await journal.heads(peer, 'in', stream);
      if (next.applied.sequence <= held.applied.sequence) {
        throw new LinkError(
          'LINK_DIVERGED',
          'domain reported application without a durable completion',
        );
      }
      held = next;
      track();
      this.dependencies.progressed(stream);
      this.activityProgressed();
      await acknowledge();
    }
    signal?.throwIfAborted();
    await acknowledge();
    if (hello.retainedReplay) {
      await deliverDeferredResults();
      if (
        this.options.tenantDeferredResults &&
        stream.stream.startsWith('domain:')
      ) {
        await deliverDeferredResults(this.options.tenantDeferredResults);
      }
    }
    async function deliverDeferredResults(tenant?: Database) {
      for (;;) {
        signal?.throwIfAborted();
        const final = await journal.deferredAcknowledgement(
          peer,
          stream,
          remoteApplied,
          limits,
          tenant,
        );
        if (!final) break;
        await client.ack(stream, final, signal);
        await journal.confirmDeferredAcknowledgement(
          peer,
          stream,
          final.results,
          tenant,
        );
      }
    }
  }
}

export function startHomeLinkWorker(
  options: Options & {
    notify: 'websocket' | 'sse' | 'poll';
    pollseconds: DynamicOption<number>;
    reconnectmaxseconds: DynamicOption<number>;
    copyMedia?(signal: AbortSignal): Promise<void>;
    deliverMedia?(signal: AbortSignal): Promise<void>;
    publishRoaming?(
      changed: (streams: readonly Stream[]) => void,
    ): Promise<boolean>;
    observeHello?(hello: Hello): void | Promise<void>;
    observeHealth?(healthy: boolean): void;
    fleet?: ReturnType<typeof registerFacadeWorker>;
    exchangeTls?(profile: TlsProfile, signal: AbortSignal): Promise<void>;
  },
): {
  wake(streams?: readonly Stream[]): void;
  wakeRoaming(): void;
  close(): Promise<void>;
  linkReady(): boolean;
} {
  const controller = new AbortController();
  const signal = controller.signal;
  const wakes = new StreamWakes();
  let activityPending = false;
  let waiting: (() => void) | undefined;
  let ready = false;
  function setReady(healthy: boolean, hello?: Hello) {
    if (healthy && signal.aborted) return;
    options.fleet?.observe(healthy, hello);
    if (ready === healthy) return;
    ready = healthy;
    options.observeHealth?.(healthy);
  }
  function wake(streams?: readonly Stream[]) {
    if (streams?.length === 0) return;
    wakes.add(streams);
    waiting?.();
  }
  // The running stream already drains its next page and ACKs its progress.
  function wakeActivity() {
    if (!options.activity) return;
    activityPending = true;
    waiting?.();
  }
  // A live pull may precede its authority's application. Preserve progress in
  // either direction as a serialized wake, without draining unrelated streams.
  const localRoaming = options.verifyRoaming && startInboxWorker({
    journal: {
      streams: async (peer, direction) =>
        (await options.journal.streams(peer, direction)).filter((stream) =>
          isRoamingStream(stream) &&
          stream.source === options.client.peer.node &&
          stream.incarnation === options.client.peer.incarnation
        ),
      heads: (peer, direction, stream) =>
        options.journal.heads(peer, direction, stream),
    },
    peer: options.client.peer.node,
    pollseconds: options.pollseconds,
    apply: options.apply,
    changed: function roamingProgress(stream) {
      wake([stream]);
    },
    failed: options.failed,
  });
  const reconciler = new JournalReconciler(
    {
      ...options,
      ...(localRoaming ? { roamingReceived: localRoaming.wake } : {}),
    },
    wakeActivity,
    setReady,
  );
  const periodic = scheduleDynamicInterval(
    function periodicWake() {
      wake();
    },
    () => resolveOption(options.pollseconds) * 1000,
    { reloadOn: ['facade.pollseconds'] },
  );
  let copying: Promise<void> | undefined;
  let delivering: Promise<void> | undefined;
  let publishing: Promise<void> | undefined;
  let publicationPending = false;
  let exchangingTls: Promise<void> | undefined;
  function requestRoamingPublication() {
    const publish = options.publishRoaming;
    if (!publish || signal.aborted) return;
    publicationPending = true;
    publishing ??= Promise.resolve().then(async function drainPublication() {
      try {
        while (publicationPending && !signal.aborted) {
          publicationPending = false;
          try {
            await publish(wake);
          } catch (error) {
            if (!signal.aborted) options.failed(error);
          }
        }
      } finally {
        publishing = undefined;
      }
    });
  }
  const loop = (async () => {
    while (!signal.aborted) {
      if (!wakes.pending && !activityPending) {
        await new Promise<void>((resolve) => {
          waiting = resolve;
        });
      }
      waiting = undefined;
      if (signal.aborted) break;
      const reconcile = wakes.pending;
      const streams = wakes.take();
      activityPending = false;
      // Activity is a fresh pull once per serialized wake, never a side effect
      // of the global/per-stream hello reads or a durable journal backlog.
      // Use the applied cut that woke us before reconciliation can admit a
      // newer received tail. Otherwise continuous auth freshness can starve it.
      if (options.activity && !signal.aborted) {
        const deadline = new AbortController();
        const timer = setTimeout(() => {
          deadline.abort(
            new DOMException('live activity deadline', 'TimeoutError'),
          );
        }, ACTIVITY_DEADLINE_MS);
        try {
          if (!options.client.activity) {
            throw new LinkError(
              'LINK_CAPABILITY_MISMATCH',
              'live activity client unavailable',
            );
          }
          await options.client.activity(
            options.activity,
            AbortSignal.any([signal, deadline.signal]),
          );
        } catch (error) {
          if (!signal.aborted) options.failed(error);
        } finally {
          clearTimeout(timer);
        }
      }
      if (!reconcile) continue;
      try {
        const hello = await reconciler.reconcile(signal, streams);
        await options.observeHello?.(hello);
        if (hello.roaming || hello.roamingAccess || hello.roamingDevices) {
          // Reconciliation may consume a wake after the current publication
          // scanned its sources. Latch that intent in the publication owner,
          // rather than waking transport (and unrelated streams) again.
          requestRoamingPublication();
        }
        if (
          hello.managedTls && options.exchangeTls && !exchangingTls &&
          !signal.aborted
        ) {
          exchangingTls = options.exchangeTls(hello.managedTls, signal).catch(
            (error) => {
              if (!signal.aborted) options.failed(error);
            },
          ).finally(() => exchangingTls = undefined);
        }
        if (
          hello.mediaWants && options.deliverMedia && !delivering &&
          !signal.aborted
        ) {
          delivering = options.deliverMedia(signal).catch((error) => {
            if (!signal.aborted) options.failed(error);
          }).finally(() => delivering = undefined);
        }
        if (
          hello.mediaCopy && options.copyMedia && !copying && !signal.aborted
        ) {
          copying = options.copyMedia(signal).catch((error) => {
            if (!signal.aborted) options.failed(error);
          }).finally(() => copying = undefined);
        }
      } catch (error) {
        setReady(false);
        if (!signal.aborted) options.failed(error);
      }
    }
  })();
  const notices = (async () => {
    if (options.notify === 'poll') return;
    const initialBackoffMs = () =>
      Math.min(
        resolveOption(options.pollseconds),
        resolveOption(options.reconnectmaxseconds),
      ) * 1000;
    let backoff = initialBackoffMs();
    while (!signal.aborted) {
      try {
        wake(); // A reconnect never trusts that every notice was delivered.
        for await (
          const notice of options.client.notices(options.notify, signal)
        ) {
          backoff = initialBackoffMs();
          wake(notice.streams);
        }
      } catch (error) {
        if (!signal.aborted) options.failed(error);
      } finally {
        setReady(false);
      }
      if (!signal.aborted) {
        const maxMs = resolveOption(options.reconnectmaxseconds) * 1000;
        const waitMs = Math.min(backoff, maxMs);
        await delay(waitMs, undefined, { signal }).catch(() => {});
        backoff = Math.min(waitMs * 2, maxMs);
      }
    }
  })();
  let closed: Promise<void> | undefined;
  return {
    wake,
    wakeRoaming: requestRoamingPublication,
    linkReady: () => ready && !signal.aborted,
    close() {
      return closed ??= (async () => {
        periodic.close();
        options.fleet?.close();
        controller.abort();
        setReady(false);
        wake();
        await Promise.all([loop, notices]);
        await copying;
        await delivering;
        await publishing;
        await localRoaming?.close();
        await exchangingTls;
        // Domain work already admitted is not cancelled by transport shutdown.
        await reconciler.drain();
      })();
    },
  };
}

/** Facade application is local and independent of the home socket. The same
 * explicit domain completion contract is used by both runtime roles. */
type InboxOptions = {
  journal: Pick<Journal, 'streams' | 'heads'>;
  peer: string;
  pollseconds: DynamicOption<number>;
  apply(stream: Stream): Promise<boolean>;
  changed(stream: Stream): void;
  failed(error: unknown, stream?: Stream, after?: number): void;
};

export function startInboxWorker(options: InboxOptions) {
  return new InboxWorker(options);
}

export class InboxWorker {
  readonly wake: (streams?: readonly Stream[]) => void;
  readonly close: () => Promise<void>;

  get peer(): string {
    return this.options.peer;
  }

  /** Includes domain validation before Journal.apply and transaction failures. */
  failed(error: unknown, stream?: Stream, after?: number): void {
    this.options.failed(error, stream, after);
  }

  constructor(private readonly options: InboxOptions) {
    let stopped = false;
    let scanning: Promise<void> | undefined;
    const running = new Map<string, Promise<void>>();
    const rerun = new Set<string>();
    const dependencies = new ApplicationDependencies();
    // Keep the pre-apply head until a read can verify durable advancement,
    // even if the first read after application fails and the scan ends.
    const unconfirmed = new Map<string, number>();
    const wakes = new StreamWakes();
    const start = (stream: Stream) => {
      if (stopped) return;
      const id = key(stream);
      if (running.has(id)) {
        rerun.add(id);
        return;
      }
      const work = (async () => {
        try {
          do {
            rerun.delete(id);
            let applied: number | undefined;
            try {
              while (true) {
                const heads = await options.journal.heads(
                  options.peer,
                  'in',
                  stream,
                );
                const before = unconfirmed.get(id);
                unconfirmed.delete(id);
                applied = before ?? heads.applied.sequence;
                if (before !== undefined && heads.applied.sequence <= before) {
                  throw new LinkError(
                    'LINK_DIVERGED',
                    'domain reported application without durable completion',
                  );
                }
                applied = heads.applied.sequence;
                dependencies.track(stream, heads, () => start(stream));
                if (before !== undefined) {
                  dependencies.progressed(stream);
                  options.changed(stream);
                }
                if (stopped || !await options.apply(stream)) break;
                unconfirmed.set(id, applied);
              }
            } catch (error) {
              this.failed(error, stream, applied);
            }
          } while (!stopped && rerun.delete(id));
        } finally {
          running.delete(id);
        }
      })();
      running.set(id, work);
    };
    function scan(streams?: readonly Stream[]) {
      if (streams?.length === 0) return;
      wakes.add(streams);
      return scanning ??= (async () => {
        try {
          do {
            const selected = wakes.take();
            try {
              for (
                const stream of await (selected ?? options.journal.streams(
                  options.peer,
                  'in',
                ))
              ) {
                if (stopped) break;
                start(stream);
              }
            } catch (error) {
              options.failed(error);
            }
          } while (!stopped && wakes.pending);
        } finally {
          scanning = undefined;
        }
      })();
    }
    const timer = scheduleDynamicInterval(
      () => void scan(),
      () => resolveOption(options.pollseconds) * 1000,
      { reloadOn: ['facade.pollseconds'] },
    );
    void scan();
    let closed: Promise<void> | undefined;
    this.wake = function wakeInbox(streams) {
      if (!stopped) void scan(streams);
    };
    this.close = () => {
      return closed ??= (async () => {
        stopped = true;
        timer.close();
        await scanning;
        await Promise.all(running.values());
      })();
    };
  }
}
