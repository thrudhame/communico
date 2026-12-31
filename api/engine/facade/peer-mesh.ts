import { canonicalJson } from '#engine/canonical.ts';
import { verifyPeerRoster } from './control.ts';
import type { Grant } from './pairing.ts';
import { LinkClient, type LinkTls } from './transport.ts';
import {
  LinkError,
  type PeerRosterEntry,
  type SignedPeerRoster,
} from './protocol.ts';
import {
  PEER_PREFIX,
  peerInitiator,
  type PeerStatus,
} from './peer-protocol.ts';
import {
  exchangePeer,
  type MeshContext,
  peerHandler,
  peerRequest,
  type PeerSession,
} from './peer-link.ts';
import { mismatch, savedPeerRoster, savePeerRoster } from './peer-roster.ts';

type Options = MeshContext & {
  tls: LinkTls;
  active(): Promise<Grant | undefined>;
  interval: number;
};
type Link = {
  session: PeerSession;
  controller: AbortController;
  last: number;
  work?: Promise<void>;
};

export class PeerMesh {
  private links = new Map<string, Link>();
  private pending = new Set<Promise<unknown>>();
  private serial = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private revision = -1;
  private binding = '';
  constructor(private options: Options) {}
  get maxBytes() {
    return this.options.limits.maxBytes * 2 + 65536;
  }
  start() {
    const tick = async () => {
      try {
        await this.refresh(undefined, true);
      } catch (e) {
        if (!this.stopped) this.options.failed('roster', e);
      }
      if (!this.stopped) this.timer = setTimeout(tick, this.options.interval);
    };
    void tick();
    return this;
  }
  private track<T>(job: Promise<T>) {
    this.pending.add(job);
    const done = () => this.pending.delete(job);
    void job.then(done, done);
    return job;
  }
  private drop() {
    for (const link of this.links.values()) link.controller.abort();
    this.links.clear();
    this.revision = -1;
    this.binding = '';
  }
  async close() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.drop();
    await this.serial;
    await Promise.allSettled(this.pending);
  }
  status(): PeerStatus[] {
    return [...this.links.values()].map(({ session, last }) => ({
      node: session.peer.node,
      connected: last > 0 &&
        Date.now() - last < Math.max(5000, this.options.interval * 3),
      rosterRevision: session.roster.revision,
    }));
  }
  refresh(raw?: unknown, tick = false) {
    const job = this.serial.then(async () => {
      if (this.stopped) return;
      const grant = await this.options.active();
      if (!grant) {
        this.drop();
        return;
      }
      if (raw !== undefined) await savePeerRoster(this.options.db, grant, raw);
      const roster = await savedPeerRoster(this.options.db);
      if (!roster) {
        this.drop();
        return;
      }
      const { context, incarnation } = grant.body.transcript.body;
      const changed = this.binding !== context.id ||
        this.revision !== roster.revision;
      if (changed) {
        await verifyPeerRoster(
          roster,
          context.server,
          context.home.keyId,
          context.home.publicKey,
        );
        if (this.stopped) return;
        const self = roster.peers.find((p) =>
          p.node === context.node && p.incarnation === incarnation &&
          p.pairing === context.id && p.pin === context.facadePin
        );
        if (!self) {
          this.drop();
          return;
        }
        for (const [pin, link] of this.links) {
          const valid = roster.peers.filter((p) => p.pin === pin);
          if (
            valid.length !== 1 ||
            canonicalJson(valid[0]) !== canonicalJson(link.session.peer) ||
            canonicalJson(self) !== canonicalJson(link.session.self)
          ) {
            link.controller.abort();
            this.links.delete(pin);
          } else link.session = { ...link.session, roster };
        }
        this.binding = context.id;
        this.revision = roster.revision;
        for (const peer of roster.peers) {
          if (
            this.links.has(peer.pin) || peer === self ||
            peer.pin === context.homePin || roster.peers.filter((p) =>
                p.pin === peer.pin
              ).length !== 1
          ) continue;
          const controller = new AbortController();
          this.links.set(peer.pin, {
            controller,
            last: 0,
            session: {
              grant,
              roster,
              self,
              peer,
              signal: controller.signal,
              rotation: {},
            },
          });
        }
      }
      if (this.stopped || (!changed && !tick)) return;
      for (const link of this.links.values()) {
        const { self, peer } = link.session;
        if (!link.work && peerInitiator(self.node, peer.node) === self.node) {
          link.work = this.track(this.dial(link)).finally(() => {
            link.work = undefined;
          });
        }
      }
    });
    this.serial = job.catch(() => {
      if (raw === undefined) this.drop();
    });
    return job;
  }
  private async update(peer: PeerRosterEntry, roster: SignedPeerRoster) {
    const current = this.links.get(peer.pin);
    if (!current) mismatch();
    if (canonicalJson(roster) !== canonicalJson(current.session.roster)) {
      await this.refresh(roster);
    }
    const next = this.links.get(peer.pin);
    if (!next || canonicalJson(next.session.peer) !== canonicalJson(peer)) {
      mismatch();
    }
    return next.session;
  }
  private async dial(link: Link) {
    const { peer, signal } = link.session;
    try {
      const client = new LinkClient(this.options.tls, peer);
      await exchangePeer(this.options, link.session, async (route, body) => {
        const response = await client.fetch(
          PEER_PREFIX + route,
          peerRequest(body, signal),
        );
        if (!response.ok) {
          await response.body?.cancel();
          throw new LinkError(
            'LINK_UNAVAILABLE',
            'peer request refused',
            response.status,
          );
        }
        return await response.json();
      }, (roster) => this.update(peer, roster));
      link.last = Date.now();
    } catch (e) {
      if (!signal.aborted) this.options.failed(peer.node, e);
      link.last = 0;
    }
  }
  async authorize(pin: string) {
    await this.refresh();
    return this.links.has(pin);
  }
  signal(pin: string) {
    return this.links.get(pin)?.session.signal;
  }
  async handle(request: Request, pin: string) {
    const link = this.links.get(pin);
    if (!link) mismatch();
    const { peer, signal } = link.session;
    const response = await this.track(
      peerHandler(
        this.options,
        { ...link.session, signal: AbortSignal.any([signal, request.signal]) },
        request,
        (roster) => this.update(peer, roster),
      ),
    );
    if (response.ok) link.last = Date.now();
    return response;
  }
}
export function startPeerMesh(options: Options) {
  return new PeerMesh(options).start();
}
