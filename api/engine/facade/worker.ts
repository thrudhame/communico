// One asynchronous owner per stream. A blocked domain holds only its own apply
// cut; hello reconciliation and unrelated streams continue independently.
import {
  assertRestoreEpoch,
  type RestoreGeneration,
} from './restore-author.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalJson } from '#engine/canonical.ts';
import type { Hello, JournalClient } from './client.ts';
import type { Heads, Journal, PageLimits } from './journal.ts';
import type { TlsProfile } from '#engine/tls/wire.ts';
import {
  type Cut,
  EMPTY_CUT,
  isRoamingStream,
  journalIncarnation,
  LinkError,
  type LinkRecord,
  type LiveActivity,
  type Stream,
  streamOf,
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
  verifyRoaming?(records: readonly LinkRecord[]): Promise<void>;
  roamingReceived?(): void;
  failed(error: unknown, stream?: Stream): void;
  acknowledged?(stream: Stream): void;
  activity?: LiveActivity;
};
function key(stream: Stream) {
  return canonicalJson(streamOf(stream));
}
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

  track(stream: Stream, heads: Heads, retry: () => void, seal?: Cut) {
    const id = key(stream);
    if (applicationPending(heads, seal)) {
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

type SealedHeads = Heads & { head: Cut };
type Direction = 'in' | 'out' | 'sealed';
type ApplicationGeneration = {
  epoch: string | undefined;
  dependencies: ApplicationDependencies;
};

export function applicationPending(heads: Heads, seal?: Cut): boolean {
  return heads.applied.sequence <
    Math.min(heads.received.sequence, seal?.sequence ?? Infinity);
}

export class JournalReconciler {
  private readonly running = new Map<string, Promise<void>>();
  private readonly rerun = new Set<string>();
  private generation: ApplicationGeneration = {
    epoch: undefined,
    dependencies: new ApplicationDependencies(),
  };
  constructor(
    private readonly options: Options,
    private readonly changed: () => void = () => {},
  ) {}

  private async hello(signal?: AbortSignal): Promise<Hello> {
    const hello = await this.options.client.hello(signal);
    if (this.generation.epoch !== hello.restore?.epoch) {
      this.generation = {
        epoch: hello.restore?.epoch,
        dependencies: new ApplicationDependencies(),
      };
    }
    return hello;
  }

  async reconcile(signal?: AbortSignal): Promise<Hello> {
    const hello = await this.hello(signal);
    const { client, journal } = this.options;
    const outgoing = (await journal.streams(client.peer.node, 'out')).filter((
      stream,
    ) =>
      stream.source === 'home' &&
      stream.incarnation ===
        journalIncarnation(
          stream,
          client.peer.pairing,
          hello.restore?.incarnation,
        )
    );
    const incoming = (await journal.streams(client.peer.node, 'in')).filter((
      stream,
    ) =>
      stream.source === client.peer.node &&
      stream.incarnation ===
        journalIncarnation(
          stream,
          client.peer.incarnation,
          hello.restore?.incarnation,
        )
    );
    const remoteOut = new Map(
      hello.outgoing.map((stream) => [key(stream), stream]),
    );
    // A source disappearing on an unchanged incarnation is data loss, not an
    // empty stream to forget or silently replace with a new source identity.
    for (const held of incoming) {
      if (isRoamingStream(held) && !hello.roaming) continue;
      if (!remoteOut.has(key(held))) {
        this.options.failed(
          new LinkError('LINK_DIVERGED', 'facade source stream disappeared'),
          held,
        );
      }
    }
    for (const stream of outgoing) {
      if (isRoamingStream(stream) && !hello.roaming) continue;
      this.start('out', stream, signal, hello.restore);
    }
    // Admit the replacement only after proving the sealed receipts, not after
    // applying them. Application may need evidence on another admitted stream.
    const verified = await Promise.all(
      (hello.sealed ?? []).map(async (stream) => {
        try {
          await this.receiveSealed(stream, hello.restore!, signal);
          this.start('sealed', stream, signal, hello.restore, hello);
          return true;
        } catch (error) {
          if (!signal?.aborted) this.options.failed(error, stream);
          return false;
        }
      }),
    );
    if (verified.every(Boolean)) {
      for (const stream of hello.outgoing) {
        this.start('in', stream, signal, hello.restore);
      }
    }
    return hello;
  }

  private start(
    direction: Direction,
    stream: Heads,
    signal?: AbortSignal,
    generation?: RestoreGeneration,
    initial?: Hello,
  ) {
    if (generation?.epoch !== this.generation.epoch) return;
    const id = direction + ':' + (generation?.epoch ?? '') + ':' + key(stream);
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
            const current = initial ?? await this.hello(signal);
            initial = undefined;
            if (current.restore?.epoch !== generation?.epoch) return;
            if (isRoamingStream(stream) && !current.roaming) continue;
            if (direction === 'out') await this.push(stream, current, signal);
            else if (direction === 'sealed') {
              const source = current.sealed?.find((entry) =>
                key(entry) === key(stream)
              );
              if (!source || !current.restore) {
                throw new LinkError(
                  'LINK_DIVERGED',
                  'sealed source disappeared',
                );
              }
              await this.applySealed(source, current.restore, signal);
            } else {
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
    for (;;) {
      signal?.throwIfAborted();
      const page = await journal.page(
        peer,
        'out',
        stream,
        ack.received.sequence,
        limits,
      );
      const next = await client.push(
        stream,
        page.records,
        ack.applied,
        signal,
        page.head,
        hello.restore,
      );
      await journal.ack(
        peer,
        stream,
        next.received,
        next.applied,
        next.results,
        (conn) =>
          assertRestoreEpoch(conn, client.peer.pairing, hello.restore?.epoch),
      );
      if (next.applied.sequence > ack.applied.sequence) {
        this.options.acknowledged?.(stream);
        this.changed();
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
    const { client, journal, limits } = this.options;
    const generation = this.generation;
    const peer = client.peer.node;
    let held = await journal.heads(peer, 'in', stream);
    advance(held.received, stream.received);
    let target = stream.received;
    while (held.received.sequence < target.sequence) {
      signal?.throwIfAborted();
      const page = await client.pull(
        stream,
        held.received.sequence,
        signal,
        hello.restore,
      );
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
      await journal.receive(
        peer,
        page.records,
        (conn) =>
          assertRestoreEpoch(conn, client.peer.pairing, hello.restore?.epoch),
      );
      if (isRoamingStream(stream)) this.options.roamingReceived?.();
      held = await journal.heads(peer, 'in', stream);
      target = page.head;
      advance(held.received, target);
    }
    const remote = hello.exportAcks.find((entry) => key(entry) === key(stream));
    let remoteApplied = remote?.applied ?? EMPTY_CUT;
    advance(remote?.received ?? EMPTY_CUT, held.received);
    advance(remoteApplied, held.applied);
    const acknowledge = async () => {
      for (;;) {
        const ack = await journal.acknowledgement(
          peer,
          stream,
          remoteApplied,
          limits,
        );
        await client.ack(stream, ack, signal, hello.restore);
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
      this.options.roamingReceived();
      return await acknowledge();
    }
    await this.applyReceived(
      stream,
      held,
      acknowledge,
      generation,
      hello.restore,
      signal,
    );
    signal?.throwIfAborted();
    await acknowledge();
  }

  private async applyReceived(
    stream: Stream,
    held: Heads,
    acknowledge: () => Promise<void>,
    generation: ApplicationGeneration,
    restore?: RestoreGeneration,
    signal?: AbortSignal,
    seal?: Cut,
  ) {
    const { journal, client } = this.options;
    const track = () =>
      generation.dependencies.track(
        stream,
        held,
        () => this.start(seal ? 'sealed' : 'in', held, signal, restore),
        seal,
      );
    track();
    await acknowledge();
    while (
      !signal?.aborted && this.generation === generation &&
      (!seal || applicationPending(held, seal)) &&
      await this.options.apply(stream)
    ) {
      // A callback cannot report success without completing a contiguous record.
      const next = await journal.heads(client.peer.node, 'in', stream);
      if (next.applied.sequence <= held.applied.sequence) {
        throw new LinkError(
          'LINK_DIVERGED',
          'domain reported application without a durable completion',
        );
      }
      held = next;
      track();
      generation.dependencies.progressed(stream);
      this.changed();
      await acknowledge();
    }
  }

  private async receiveSealed(
    stream: SealedHeads,
    generation: RestoreGeneration,
    signal?: AbortSignal,
  ) {
    const { client, journal, limits } = this.options;
    const peer = client.peer.node;
    const seal = stream.head;
    let held = await journal.heads(peer, 'in', stream);
    while (held.received.sequence < seal.sequence) {
      signal?.throwIfAborted();
      const page = await client.pull(
        stream,
        held.received.sequence,
        signal,
        generation,
        seal,
      );
      if (!page.records.length) {
        throw new LinkError('LINK_DIVERGED', 'sealed source omitted records');
      }
      held = (await journal.receive(
        peer,
        page.records,
        (conn) =>
          assertRestoreEpoch(conn, client.peer.pairing, generation.epoch),
        seal,
      ))!;
    }
    // Check the exact cut even if the receiver has already passed it. Hide
    // neither a fork at the seal nor evidence outside the archived prefix.
    await journal.acknowledgement(peer, stream, stream.applied, limits, seal);
  }

  private async applySealed(
    stream: SealedHeads,
    generation: RestoreGeneration,
    signal?: AbortSignal,
  ) {
    const { client, journal, limits } = this.options;
    const application = this.generation;
    const peer = client.peer.node;
    const seal = stream.head;
    let after = stream.applied;
    let received = stream.received;
    const acknowledge = async () => {
      for (;;) {
        const ack = await journal.acknowledgement(
          peer,
          stream,
          after,
          limits,
          seal,
        );
        advance(received, ack.received);
        if (sameCut(after, ack.applied) && sameCut(received, ack.received)) {
          break;
        }
        await client.ack(stream, ack, signal, generation, seal);
        received = ack.received;
        after = ack.applied;
      }
    };
    await this.applyReceived(
      stream,
      await journal.heads(peer, 'in', stream),
      acknowledge,
      application,
      generation,
      signal,
      seal,
    );
  }
}

export function startHomeLinkWorker(
  options: Options & {
    notify: 'websocket' | 'sse' | 'poll';
    pollseconds: number;
    reconnectmaxseconds: number;
    copyMedia?(signal: AbortSignal): Promise<void>;
    deliverMedia?(signal: AbortSignal): Promise<void>;
    publishRoaming?(): Promise<boolean>;
    exchangeTls?(profile: TlsProfile, signal: AbortSignal): Promise<void>;
  },
): { wake(): void; close(): Promise<void> } {
  const controller = new AbortController();
  const signal = controller.signal;
  let dirty = true;
  let waiting: (() => void) | undefined;
  const wake = () => {
    dirty = true;
    waiting?.();
  };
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
    changed: wake,
    failed: options.failed,
  });
  const reconciler = new JournalReconciler({
    ...options,
    ...(localRoaming ? { roamingReceived: localRoaming.wake } : {}),
  }, () => {
    if (options.activity) wake();
  });
  const periodic = setInterval(wake, options.pollseconds * 1000);
  let copying: Promise<void> | undefined;
  let delivering: Promise<void> | undefined;
  let publishing: Promise<void> | undefined;
  let exchangingTls: Promise<void> | undefined;
  const loop = (async () => {
    while (!signal.aborted) {
      if (!dirty) {
        await new Promise<void>((resolve) => {
          waiting = resolve;
        });
      }
      waiting = undefined;
      if (signal.aborted) break;
      dirty = false;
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
      try {
        const hello = await reconciler.reconcile(signal);
        if (
          hello.roaming && options.publishRoaming && !publishing &&
          !signal.aborted
        ) {
          publishing = options.publishRoaming().then((changed) => {
            if (changed) wake();
          }).catch((error) => {
            if (!signal.aborted) options.failed(error);
          }).finally(() => publishing = undefined);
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
        if (!signal.aborted) options.failed(error);
      }
    }
  })();
  const notices = (async () => {
    if (options.notify === 'poll') return;
    let backoff = Math.min(options.pollseconds, options.reconnectmaxseconds) *
      1000;
    while (!signal.aborted) {
      try {
        wake(); // A reconnect never trusts that every notice was delivered.
        for await (
          const _heads of options.client.notices(options.notify, signal)
        ) {
          backoff = Math.min(options.pollseconds, options.reconnectmaxseconds) *
            1000;
          wake();
        }
      } catch (error) {
        if (!signal.aborted) options.failed(error);
      }
      if (!signal.aborted) {
        await delay(backoff, undefined, { signal }).catch(() => {});
        backoff = Math.min(backoff * 2, options.reconnectmaxseconds * 1000);
      }
    }
  })();
  let closed: Promise<void> | undefined;
  return {
    wake,
    close() {
      return closed ??= (async () => {
        clearInterval(periodic);
        controller.abort();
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
  pollseconds: number;
  apply(stream: Stream): Promise<boolean>;
  changed(stream: Stream): void;
  failed(error: unknown, stream?: Stream, after?: number): void;
};

export function startInboxWorker(options: InboxOptions) {
  return new InboxWorker(options);
}

export class InboxWorker {
  readonly wake: () => void;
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
    let dirty = false;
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
    const scan = () => {
      dirty = true;
      return scanning ??= (async () => {
        try {
          do {
            dirty = false;
            try {
              for (
                const stream of await options.journal.streams(
                  options.peer,
                  'in',
                )
              ) {
                if (stopped) break;
                start(stream);
              }
            } catch (error) {
              this.failed(error);
            }
          } while (!stopped && dirty);
        } finally {
          scanning = undefined;
        }
      })();
    };
    const timer = setInterval(() => void scan(), options.pollseconds * 1000);
    void scan();
    let closed: Promise<void> | undefined;
    this.wake = () => {
      if (!stopped) void scan();
    };
    this.close = () => {
      return closed ??= (async () => {
        stopped = true;
        clearInterval(timer);
        await scanning;
        await Promise.all(running.values());
      })();
    };
  }
}
