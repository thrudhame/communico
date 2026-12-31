import { canonicalJson } from '#engine/canonical.ts';
import { mediaIssuedBy } from '#engine/media.ts';
import type { Grant } from './pairing.ts';
import {
  advance,
  applyPeerOperation,
  cursors,
  pages,
  type PeerContext,
} from './peer-data.ts';
import {
  type Cursor,
  type Page,
  PEER_PREFIX,
  peerAckOf,
  peerHelloOf,
  peerMediaOf,
  peerPullOf,
} from './peer-protocol.ts';
import { mismatch } from './peer-roster.ts';
import {
  LinkError,
  object,
  type PeerRosterEntry,
  type SignedPeerRoster,
  text,
} from './protocol.ts';
import {
  exported,
  type FacadeMediaExports,
  fingerprint,
  manifestOf,
} from './media-copy.ts';
import type { FacadeMediaWants } from './media-wants.ts';

export type MeshContext = PeerContext & {
  media(): { exports: FacadeMediaExports; wants: FacadeMediaWants } | undefined;
  failed(node: string, error: unknown): void;
};
export type PeerSession = {
  self: PeerRosterEntry;
  peer: PeerRosterEntry;
  grant: Grant;
  roster: SignedPeerRoster;
  signal: AbortSignal;
  rotation: { last?: string; mediaAfter?: string };
};
type Send = (route: string, body: unknown) => Promise<unknown>;
function hello({ self, roster }: PeerSession) {
  return { node: self.node, incarnation: self.incarnation, roster };
}

async function receive(ctx: MeshContext, s: PeerSession, items: Page[]) {
  const { self, peer, grant, signal } = s;
  const cuts = new Map(
    (await cursors(ctx.db, self, peer)).map((c) => [c.stream, c.through]),
  );
  for (const page of items) {
    signal.throwIfAborted();
    if ((cuts.get(page.stream) ?? 0) !== page.after) continue;
    try {
      for (const op of page.operations) {
        await applyPeerOperation(ctx, peer, grant, op, signal);
      }
      signal.throwIfAborted();
      await advance(ctx.db, self, peer, [page]);
      cuts.set(page.stream, page.through);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof LinkError && error.status < 500) throw error;
      // An absent causal dependency must not block the stream carrying it.
      ctx.failed(peer.node, error);
    }
  }
  return Array.from(cuts, ([stream, through]) => ({ stream, through }));
}
async function wanted(ctx: MeshContext, s: PeerSession) {
  const tenant = ctx.tenant();
  if (!tenant || !ctx.media()) return null;
  const start = s.rotation.mediaAfter ?? '';
  const pick = await tenant.tx(async (tx) => {
    const scan = async (from: string, limit?: string) => {
      let after = from;
      for (;;) {
        const rows = await tx.media.listWanted(after, ctx.limits.maxItems);
        const item = rows.find((row) =>
          (limit === undefined || row.id <= limit) &&
          mediaIssuedBy(row.id, s.peer.node)
        );
        if (item) {
          return { ...item, offset: (await tx.media.wanted(item.id))!.bytes };
        }
        if (
          rows.length < ctx.limits.maxItems ||
          (limit !== undefined && rows.at(-1)!.id >= limit)
        ) return null;
        after = rows.at(-1)!.id;
      }
    };
    return await scan(start) ?? (start ? await scan('', start) : null);
  });
  s.rotation.mediaAfter = pick?.id;
  return pick;
}
async function media(ctx: MeshContext, s: PeerSession, raw: unknown) {
  const { id, demand, offset } = peerMediaOf(raw, s.self.node);
  const owner = ctx.media(), tenant = ctx.tenant();
  if (!owner || !tenant) return null;
  const row = await tenant.tx((tx) => tx.media.exportById(s.self.node, id));
  if (!row) {
    const local = await tenant.tx((tx) => tx.media.byId(id));
    return { id, demand, state: local ? 'unavailable' : 'absent' };
  }
  const manifest = exported(row, tenant.serverName, text);
  if (offset > manifest.size) mismatch();
  const result = offset < manifest.size
    ? await owner.exports.exchange('media-chunk', s.self.pairing, {
      id,
      offset,
      fingerprint: fingerprint(manifest),
      maxBytes: ctx.limits.maxBytes,
    })
    : {};
  return { id, demand, state: 'uploaded', manifest, ...result };
}
async function acceptMedia(ctx: MeshContext, s: PeerSession, raw: unknown) {
  const owner = ctx.media(), tenant = ctx.tenant();
  if (!owner || !tenant || raw === null) return;
  const row = object(raw), id = text(row.id), demand = text(row.demand);
  if (!mediaIssuedBy(id, s.peer.node)) mismatch();
  if (row.state === 'absent' || row.state === 'unavailable') {
    s.signal.throwIfAborted();
    await owner.wants.exchange('media-reply', s.self.pairing, {
      id,
      demand,
      state: row.state,
    });
    return;
  }
  const manifest = manifestOf(row.manifest, tenant.serverName, text);
  if (manifest.id !== id) mismatch();
  s.signal.throwIfAborted();
  const reply = await owner.wants.exchange('media-reply', s.self.pairing, {
    id,
    demand,
    state: 'uploaded',
    manifest,
  });
  if (
    'offset' in reply && row.chunk && object(row.chunk).offset === reply.offset
  ) {
    s.signal.throwIfAborted();
    await owner.wants.exchange('media-push', s.self.pairing, {
      id,
      demand,
      fingerprint: fingerprint(manifest),
      chunk: row.chunk,
    });
  }
}
export async function peerHandler(
  ctx: MeshContext,
  s: PeerSession,
  request: Request,
  update: (roster: SignedPeerRoster) => Promise<PeerSession>,
) {
  const url = new URL(request.url);
  if (
    request.method !== 'POST' || url.search ||
    !url.pathname.startsWith(PEER_PREFIX)
  ) return new Response(null, { status: 404 });
  const route = url.pathname.slice(PEER_PREFIX.length);
  if (
    !['hello', 'roster', 'pull', 'ack'].includes(route) &&
    !route.startsWith('media/')
  ) return new Response(null, { status: 404 });
  const raw = await request.json().catch(() => {
    throw new LinkError('LINK_BAD_RECORD', 'invalid peer JSON', 400);
  });
  s.signal.throwIfAborted();
  const { peer, self } = s;
  switch (route) {
    case 'hello':
    case 'roster': {
      const current = await update(peerHelloOf(raw, peer));
      return Response.json({
        ...hello(current),
        ack: await cursors(ctx.db, current.self, current.peer),
      });
    }
    case 'pull': {
      const input = peerPullOf(raw, peer);
      const ack = await receive(ctx, s, input.pages);
      await advance(ctx.db, self, peer, input.ack, 'out');
      const outgoing = await pages(
        ctx,
        self,
        s.roster.server,
        input.ack,
        s.rotation,
      );
      s.signal.throwIfAborted();
      return Response.json({ ack, pages: outgoing });
    }
    case 'ack':
      await advance(ctx.db, self, peer, peerAckOf(raw), 'out');
      return Response.json(await wanted(ctx, s));
    case 'media/push':
      await acceptMedia(ctx, s, raw);
      return Response.json(null);
    default:
      if (
        route.startsWith('media/') && route === 'media/' + text(object(raw).id)
      ) return Response.json(await media(ctx, s, raw));
      return new Response(null, { status: 404 });
  }
}

export async function exchangePeer(
  ctx: MeshContext,
  session: PeerSession,
  send: Send,
  update: (roster: SignedPeerRoster) => Promise<PeerSession>,
) {
  const response = object(await send('hello', hello(session)));
  const { ack, ...remote } = response;
  const s = await update(peerHelloOf(remote, session.peer));
  const { self, peer } = s;
  const outgoing = await pages(
    ctx,
    self,
    s.roster.server,
    peerAckOf(ack),
    s.rotation,
  );
  const input = peerPullOf(
    await send('pull', {
      ack: await cursors(ctx.db, self, peer),
      pages: outgoing,
    }),
    peer,
  );
  await advance(ctx.db, self, peer, input.ack, 'out');
  const cuts: Cursor[] = await receive(ctx, s, input.pages);
  const demand = await send('ack', cuts);
  if (demand) {
    const reply = await media(ctx, s, demand);
    if (reply) await send('media/push', reply);
  }
  const local = await wanted(ctx, s);
  if (local) await acceptMedia(ctx, s, await send('media/' + local.id, local));
}

export function peerRequest(body: unknown, signal: AbortSignal) {
  return {
    method: 'POST',
    body: canonicalJson(body),
    signal,
    headers: { 'content-type': 'application/json' },
  };
}
