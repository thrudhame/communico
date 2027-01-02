// Home initiates every exchange. The network adapter delegates enrollment and
// signatures to their owner, never reads registry tables or provisions a tenant.
import { canonicalJson } from '#engine/canonical.ts';
import type { Pairings } from './pairing.ts';
import type { Heads, Journal, PageLimits } from './journal.ts';
import { NoticeHub } from './notices.ts';
import { stageOwnerControlHead } from './egress-custody.ts';
import {
  cutOf,
  integer,
  isRetainedReplayRecord,
  isRoamingStream,
  LINK_CAPABILITIES,
  LINK_SUPPORTED,
  LINK_VERSION,
  LinkError,
  LIVE_ACTIVITY_CAPABILITY,
  type LiveActivity,
  MANAGED_TLS_CAPABILITY,
  MEDIA_COPY_CAPABILITY,
  MEDIA_WANTS_CAPABILITY,
  negotiate,
  object,
  recordOf,
  requireRoamingDeviceSelection,
  RETAINED_REPLAY_READERS,
  ROAMING_CAPABILITY,
  ROAMING_DEVICES_CAPABILITY,
  roamingCapability,
  type Stream,
  streamOf,
  supportsRetainedReplay,
  supportsRoaming,
  text,
} from './protocol.ts';
import { type ManagedTls, tlsBinding } from '#engine/tls/custody.ts';
import {
  TLS_EXCHANGE,
  TLS_REQUIRED,
  tlsError,
  tlsJson,
  type TlsProfile,
  tlsResponse,
} from '#engine/tls/wire.ts';
import { LINK_PREFIX, LinkClient, type LinkTls } from './transport.ts';
import { type FacadeMediaExports, isMediaCopyRoute } from './media-copy.ts';
import { type FacadeMediaWants, isMediaWantRoute } from './media-wants.ts';
import { verifyRoamingRecord } from './roaming.ts';
import { isRestoreLogRecord, recordRestoreAck } from './restore-log.ts';

async function message(request: Request): Promise<Record<string, unknown>> {
  try {
    return object(await request.json());
  } catch (error) {
    if (error instanceof LinkError) throw error;
    throw new LinkError('LINK_BAD_RECORD', 'invalid link JSON', 400);
  }
}

export function enrollmentHandler(options: {
  server: string;
  node: string;
  incarnation: string;
  pairings(): Promise<Pairings>;
  changed?(): Promise<void>;
}): (request: Request, peerPin: string) => Promise<Response> {
  return async (request, pin) => {
    const route = new URL(request.url).pathname;
    if (
      request.method !== 'POST' ||
      !['enroll', 'complete', 'revoke'].some((name) =>
        route === LINK_PREFIX + name
      )
    ) {
      return new Response(null, { status: 404 });
    }
    const body = await message(request);
    negotiate(body, options.server, LINK_SUPPORTED);
    const id = text(body.pairing);
    // Enrollment's channel incarnation is the durable one-time pairing ID. The
    // separate journal stream incarnation is carried by each negotiated record.
    if (body.source !== 'home' || body.incarnation !== id) {
      throw new LinkError(
        'LINK_IDENTITY_MISMATCH',
        'wrong enrollment source',
        403,
      );
    }
    const pairings = await options.pairings();
    let value: Record<string, unknown>;
    if (route === LINK_PREFIX + 'enroll') {
      value = {
        transcript: await pairings.challenge(id, text(body.secret), pin),
      };
    } else if (route === LINK_PREFIX + 'complete') {
      value = { receipt: await pairings.complete(id, body.grant, pin) };
      await options.changed?.();
    } else {
      // The pairing in the envelope and signed revocation must agree too.
      if (object(object(body.revocation).body).pairing !== id) {
        throw new LinkError(
          'LINK_IDENTITY_MISMATCH',
          'wrong revocation pairing',
          403,
        );
      }
      await pairings.retire(body.revocation, pin);
      await options.changed?.();
      value = { retired: true };
    }
    return Response.json({
      protocol: LINK_VERSION,
      server: options.server,
      required: LINK_CAPABILITIES,
      source: options.node,
      incarnation: options.incarnation,
      pairing: id,
      ...value,
    });
  };
}

/** The only plaintext credential input is the operator's protected bundle. Once
 * a grant exists, a restart or lost completion response retries that exact grant
 * without asking for the secret or inventing a new facade signing identity. */
export async function enrollLink(
  pairings: Pairings,
  id: string,
  tls: LinkTls,
  secret?: string,
  signal?: AbortSignal,
): Promise<void> {
  const peer = await pairings.connection(id);
  const context = peer.context;
  const client = new LinkClient(tls, {
    url: context.url,
    pin: context.facadePin,
  });
  async function call(route: string, fields: Record<string, unknown>) {
    const response = await client.fetch(LINK_PREFIX + route, {
      method: 'POST',
      signal,
      body: canonicalJson({
        protocol: LINK_VERSION,
        server: context.server,
        required: context.required,
        source: 'home',
        incarnation: id,
        pairing: id,
        ...fields,
      }),
      headers: { 'content-type': 'application/json' },
    });
    let body: Record<string, unknown>;
    try {
      body = object(await response.json());
    } catch {
      throw new LinkError('LINK_BAD_RECORD', 'invalid link response', 400);
    }
    if (!response.ok) {
      throw new LinkError(
        typeof body.code === 'string' ? body.code : 'LINK_UNAVAILABLE',
        'link exchange refused',
        response.status,
      );
    }
    negotiate(body, context.server, LINK_SUPPORTED);
    if (body.source !== context.node || body.pairing !== id) {
      throw new LinkError(
        'LINK_IDENTITY_MISMATCH',
        'wrong enrollment response source',
        403,
      );
    }
    return body;
  }
  if (peer.state === 'revoked') {
    const response = await call('revoke', {
      revocation: await pairings.revocationForDelivery(id),
    });
    if (response.retired !== true) {
      throw new LinkError('LINK_DIVERGED', 'revocation not confirmed');
    }
    return;
  }
  let grant = peer.grant;
  if (!grant && peer.transcript) {
    grant = await pairings.grant(id, peer.transcript);
  }
  if (!grant) {
    if (!secret) {
      throw new LinkError(
        'LINK_UNPAIRED',
        'pending enrollment requires its protected bundle',
        503,
      );
    }
    const response = await call('enroll', { secret });
    if (
      response.incarnation !==
        object(object(response.transcript).body).incarnation
    ) {
      throw new LinkError(
        'LINK_IDENTITY_MISMATCH',
        'wrong facade incarnation',
        403,
      );
    }
    grant = await pairings.grant(id, response.transcript);
  }
  const response = await call('complete', { grant });
  if (response.incarnation !== grant.body.transcript.body.incarnation) {
    throw new LinkError(
      'LINK_IDENTITY_MISMATCH',
      'wrong facade incarnation',
      403,
    );
  }
  await pairings.confirm(id, response.receipt);
}

type RestoreReplay = ReturnType<
  typeof import('./restore-replay.ts').startRestoreReplay
>;

export function linkHandler(options: {
  server: string;
  node: string;
  incarnation: string;
  pairings(): Promise<Pairings>;
  journal: Journal;
  limits: PageLimits;
  notices?: NoticeHub;
  restoreReplay?:
    & Omit<RestoreReplay, 'select' | 'wake'>
    & Partial<Pick<RestoreReplay, 'select' | 'wake'>>;
  changed?(): Promise<void>;
  contacted?(): void;
  reconciled?(pairing: string): void;
  roamingReconciled?(pairing: string, compatible: boolean): void;
  roamingAcknowledged?(pairing: string, stream: Stream): void;
  roamingDeviceSelection?(
    pairing: string,
    revision: number,
    stream: Stream,
  ): boolean | Promise<boolean>;
  received?(stream: Stream): void;
  retainedHeld?(stream: Stream): void;
  reconciling?(): (pairing: string, heads: unknown) => void;
  connected?(pairing: string, signal: AbortSignal): void;
  signKeyDocument?(raw: unknown): Promise<string>;
  activity?: LiveActivity;
  mediaExports?(): FacadeMediaExports | undefined;
  mediaWants?(): FacadeMediaWants | undefined;
  managedTls?(): ManagedTls | Promise<ManagedTls> | undefined;
  managedTlsProfile?: TlsProfile;
  authorityGeneration?(): Promise<number>;
  telemetry?(): Promise<import('./telemetry.ts').FacadeTelemetry>;
  peerStatus?(raw: unknown): Promise<import('./peer-protocol.ts').PeerStatus[]>;
  checkAuthorityGeneration?(observedGeneration: number): Promise<number>;
  wireRanges?(): Promise<
    | readonly {
      source: string;
      incarnation: string;
      firstId: number;
      lastId: number;
    }[]
    | undefined
  >;
}): (request: Request, peerPin: string) => Promise<Response> {
  const challenges = new Map<string, { token: string; started: number }>();
  const reportedHolds = new Map<string, Set<string>>();
  const report = options.retainedHeld ?? function reportRetainedHold(stream) {
    console.warn('facade journal held for retained reader', streamOf(stream));
  };

  async function readableExports(
    pairing: string,
    outgoing: Heads[],
    retained: boolean,
    hello: boolean,
  ) {
    if (retained) {
      if (hello) reportedHolds.delete(pairing);
      return outgoing;
    }
    const held = new Set<string>();
    const readable: Heads[] = [];
    for (const stream of outgoing) {
      const received = await options.journal.ordinaryExportHead('home', stream);
      if (received.sequence < stream.received.sequence) {
        held.add(stream.stream);
      }
      readable.push({ ...stream, received });
    }
    if (hello) {
      const previous = reportedHolds.get(pairing);
      reportedHolds.set(pairing, held);
      for (const stream of outgoing) {
        if (held.has(stream.stream) && !previous?.has(stream.stream)) {
          report(stream);
        }
      }
    }
    return readable;
  }
  const enroll = enrollmentHandler(options);
  const json = (raw: string | null) => {
    try {
      return JSON.parse(raw ?? '');
    } catch {
      throw new LinkError(
        'LINK_BAD_RECORD',
        'invalid link query or envelope',
        400,
      );
    }
  };
  return async (request, pin) => {
    const reconciling = options.reconciling?.();
    const url = new URL(request.url);
    const route = url.pathname.slice(LINK_PREFIX.length);
    if (['enroll', 'complete', 'revoke'].includes(route)) {
      return await enroll(request, pin);
    }
    if (
      !((request.method === 'GET' &&
        ['hello', 'records', 'notices'].includes(route)) ||
        (request.method === 'POST' &&
          (['records', 'ack', 'key-signature', 'activity'].includes(route) ||
            isMediaCopyRoute(route) || isMediaWantRoute(route) ||
            route === TLS_EXCHANGE)))
    ) {
      return new Response(null, { status: 404 });
    }
    const body = request.method === 'GET'
      ? object(json(request.headers.get('x-communico-link')))
      : route === TLS_EXCHANGE
      ? object(await tlsJson(request))
      : await message(request);
    const retainedReplay = supportsRetainedReplay(options.journal.supported) &&
      supportsRetainedReplay(body.supported);
    const { required } = negotiate(
      body,
      options.server,
      retainedReplay
        ? [...LINK_SUPPORTED, ...RETAINED_REPLAY_READERS]
        : LINK_SUPPORTED,
    );
    const id = text(body.pairing);
    if (body.source !== 'home' || body.incarnation !== id) {
      throw new LinkError('LINK_IDENTITY_MISMATCH', 'wrong link source', 403);
    }
    const { binding, grant } = await (await options.pairings())
      .captureAuthorizedHome(id, pin);
    if (
      binding.node !== options.node ||
      binding.nodeIncarnation !== options.incarnation
    ) {
      throw new LinkError(
        'LINK_IDENTITY_MISMATCH',
        'listener does not match enrolled node',
        403,
      );
    }
    options.contacted?.();
    // The authenticated journal RPC proves contact before any journal work.
    if (route === 'hello' || route === 'records' || route === 'ack') {
      options.reconciled?.(id);
    }
    const response = (value: Record<string, unknown>) =>
      (route === TLS_EXCHANGE ? tlsResponse : Response.json)({
        protocol: LINK_VERSION,
        server: options.server,
        required: LINK_CAPABILITIES,
        source: options.node,
        incarnation: options.incarnation,
        pairing: id,
        ...value,
      });
    if (route === TLS_EXCHANGE) {
      if (
        !options.managedTlsProfile ||
        !required.some(({ type, version }) =>
          type === MANAGED_TLS_CAPABILITY.type &&
          version === MANAGED_TLS_CAPABILITY.version
        )
      ) throw tlsError('capability');
      const owner = await options.managedTls?.();
      if (!owner) throw tlsError('capability');
      return response({
        ...await owner.exchange(grant, body, request.signal),
        binding: tlsBinding(grant),
        profile: owner.profile,
        required: TLS_REQUIRED,
      });
    }
    if (isMediaWantRoute(route)) {
      const wants = options.mediaWants?.();
      if (
        !wants ||
        !required.some((entry) =>
          entry.type === MEDIA_WANTS_CAPABILITY.type &&
          entry.version === MEDIA_WANTS_CAPABILITY.version
        )
      ) {
        throw new LinkError(
          'LINK_CAPABILITY_MISMATCH',
          'media wants not negotiated',
        );
      }
      return response({
        ...await wants.exchange(route, id, body),
        required: [...LINK_CAPABILITIES, MEDIA_WANTS_CAPABILITY],
      });
    }
    if (isMediaCopyRoute(route)) {
      const exports = options.mediaExports?.();
      if (
        !exports ||
        !required.some((entry) =>
          entry.type === MEDIA_COPY_CAPABILITY.type &&
          entry.version === MEDIA_COPY_CAPABILITY.version
        )
      ) {
        throw new LinkError(
          'LINK_CAPABILITY_MISMATCH',
          'media copy not negotiated',
        );
      }
      const replay = options.restoreReplay;
      if (body.retained !== undefined && (!retainedReplay || !replay)) {
        throw new LinkError(
          'LINK_CAPABILITY_MISMATCH',
          'retained media not negotiated',
        );
      }
      return response({
        ...(body.retained !== undefined && replay
          ? await replay.exchangeMedia(
            binding,
            route,
            body,
            exports,
            options.limits,
          )
          : await exports.exchange(route, id, body)),
        required: [...LINK_CAPABILITIES, MEDIA_COPY_CAPABILITY],
      });
    }
    if (route === 'activity') {
      const required = body.required as { type: string; version: number }[];
      if (
        !options.activity ||
        !required.some((entry) =>
          entry.type === LIVE_ACTIVITY_CAPABILITY.type &&
          entry.version === LIVE_ACTIVITY_CAPABILITY.version
        )
      ) {
        throw new LinkError(
          'LINK_CAPABILITY_MISMATCH',
          'live activity not negotiated',
        );
      }
      const challenge = text(body.challenge);
      const answer = body.answer === undefined
        ? undefined
        : object(body.answer);
      const held = challenges.get(id);
      const finish = body.finish === true;
      if (answer && held && answer.challenge === held.token) {
        // Consume before awaiting an owner. A replay, late answer or restarted
        // handler cannot grant an imported observation another fresh lifetime.
        challenges.delete(id);
        await options.activity.apply(
          id,
          answer.snapshot,
          () => Math.max(0, performance.now() - held.started),
        );
      } else if (finish) {
        throw new LinkError('LINK_DIVERGED', 'live activity challenge expired');
      }
      if (finish) {
        return response({
          required: [...LINK_CAPABILITIES, LIVE_ACTIVITY_CAPABILITY],
          challenge,
        });
      }
      // A v1 home does not offer the extension and gets the exact old shape.
      const snapshot = await options.activity.capture(
        id,
        body.relayPresence === true,
      );
      const nextChallenge = crypto.randomUUID();
      challenges.set(id, { token: nextChallenge, started: performance.now() });
      return response({
        required: [...LINK_CAPABILITIES, LIVE_ACTIVITY_CAPABILITY],
        challenge,
        snapshot,
        nextChallenge,
      });
    }
    if (route === 'key-signature') {
      if (!options.signKeyDocument) {
        throw new LinkError(
          'LINK_CAPABILITY_MISMATCH',
          'key signing unavailable',
        );
      }
      return response({
        signature: await options.signKeyDocument(body.document),
      });
    }
    const journal = options.journal;
    const roaming = (version: number) =>
      supportsRoaming(journal.supported, version) &&
      supportsRoaming(body.supported, version);
    const versionFor = (stream: Stream) => roamingCapability(stream)?.version;
    const allowed = (stream: Stream) => {
      const version = versionFor(stream);
      return version === undefined || roaming(version);
    };
    const checkedStream = (
      raw: unknown,
      source: string,
      incarnation: string,
    ): Stream => {
      const stream = streamOf(raw);
      if (stream.source !== source || stream.incarnation !== incarnation) {
        throw new LinkError(
          'LINK_IDENTITY_MISMATCH',
          'wrong journal source or incarnation',
          403,
        );
      }
      if (!allowed(stream)) {
        throw new LinkError(
          'LINK_CAPABILITY_MISMATCH',
          'roaming not negotiated',
        );
      }
      return stream;
    };
    const recordResponse = (stream: Stream, value: Record<string, unknown>) => {
      const cap = roamingCapability(stream);
      return response(
        cap ? { ...value, required: [...LINK_CAPABILITIES, cap] } : value,
      );
    };
    // Retention spans enrollment lifetimes; the active wire view does not.
    const activeStreams = async (direction: 'in' | 'out') =>
      (await journal.streams('home', direction)).filter((stream) =>
        allowed(stream) &&
        (direction === 'in'
          ? stream.source === 'home' && stream.incarnation === id
          : stream.source === options.node &&
            stream.incarnation === options.incarnation)
      );
    if (route === 'notices') {
      const read = async () => {
        await (await options.pairings()).authorizedHome(id, pin);
        const streams = [
          ...await readableExports(
            id,
            await activeStreams('out'),
            retainedReplay,
            false,
          ),
          ...await activeStreams('in'),
        ];
        return {
          protocol: LINK_VERSION,
          server: options.server,
          required: LINK_CAPABILITIES,
          source: options.node,
          incarnation: options.incarnation,
          pairing: id,
          heads: streams.map((stream) => ({
            ...streamOf(stream),
            head: stream.received,
          })),
        };
      };
      const websocket =
        request.headers.get('upgrade')?.toLowerCase() === 'websocket';
      if (websocket || request.headers.get('accept') === 'text/event-stream') {
        if (!options.notices) {
          throw new LinkError('LINK_UNAVAILABLE', 'notices not composed', 503);
        }
        options.connected?.(id, request.signal);
        return options.notices.response(
          read,
          request.signal,
          websocket,
          function visible(stream) {
            return allowed(stream) &&
              (stream.source === 'home'
                ? stream.incarnation === id
                : stream.source === options.node &&
                  stream.incarnation === options.incarnation);
          },
        );
      }
      return Response.json(await read());
    }
    if (route === 'hello') {
      let authorityGeneration: number | undefined;
      if (body.authorityGeneration !== undefined) {
        const observed = integer(body.authorityGeneration, 0);
        if (options.checkAuthorityGeneration) {
          authorityGeneration = await options.checkAuthorityGeneration(
            observed,
          );
        }
      } else if (options.authorityGeneration) {
        authorityGeneration = await options.authorityGeneration();
      }
      options.roamingReconciled?.(id, [3, 4, 5, 6].every(roaming));
      const replay = options.restoreReplay;
      await (replay?.select
        ? replay.select(binding, retainedReplay)
        : replay?.hello(binding, retainedReplay));
      const outgoing = await readableExports(
        id,
        await activeStreams('out'),
        retainedReplay,
        true,
      );
      const tls = options.managedTlsProfile;
      const wireRanges = await options.wireRanges?.();
      const peers = await options.peerStatus?.(body.peerRoster);
      return response({
        ...(peers && { peers }),
        revision: grant.body.revision,
        ...(authorityGeneration !== undefined && { authorityGeneration }),
        ...(wireRanges !== undefined ? { wireRanges } : {}),
        supported: journal.supported.filter((entry) =>
          (entry.type !== MEDIA_COPY_CAPABILITY.type ||
            options.mediaExports?.() !== undefined) &&
          (entry.type !== MEDIA_WANTS_CAPABILITY.type ||
            options.mediaWants?.() !== undefined) &&
          (entry.type !== ROAMING_CAPABILITY.type || roaming(entry.version)) &&
          (retainedReplay ||
            !isRetainedReplayRecord(entry)) &&
          entry.type !== MANAGED_TLS_CAPABILITY.type
        ).concat(tls ? [MANAGED_TLS_CAPABILITY] : []),
        ...(tls && { managedTls: tls }),
        scopes: [],
        outgoing,
        incoming: await activeStreams('in'),
        exportAcks: (await journal.acknowledgedAll('home', outgoing)).map(
          function visibleAck(ack, index) {
            const { received } = outgoing[index];
            return !retainedReplay && ack.received.sequence > received.sequence
              ? { ...ack, received }
              : ack;
          },
        ),
        ...(options.telemetry && { telemetry: await options.telemetry() }),
      });
    }
    if (request.method === 'GET') {
      const stream = checkedStream(
        json(url.searchParams.get('stream')),
        options.node,
        options.incarnation,
      );
      const after = integer(Number(text(url.searchParams.get('after'))));
      return recordResponse(stream, {
        page: await journal.page(
          'home',
          'out',
          stream,
          after,
          options.limits,
          retainedReplay,
        ),
      });
    }
    if (route === 'ack') {
      const stream = checkedStream(
        body.stream,
        options.node,
        options.incarnation,
      );
      if (!Array.isArray(body.results)) {
        throw new LinkError(
          'LINK_BAD_RECORD',
          'terminal results must be an array',
          400,
        );
      }
      let settledRestore = false;
      const ack = await journal.ack(
        'home',
        stream,
        cutOf(body.received),
        cutOf(body.applied),
        body.results,
        retainedReplay,
        retainedReplay
          ? async function settleRestore(conn, record, result) {
            if (!isRestoreLogRecord(record)) return;
            await recordRestoreAck(conn, record, result);
            settledRestore = true;
          }
          : undefined,
      );
      // A capable reader may ACK an ordinary prefix on the same stream.
      // Only a durable restore result can unblock another restore entry.
      if (settledRestore) {
        const replay = options.restoreReplay;
        if (replay?.wake) replay.wake();
        else await replay?.changed();
      }
      if (isRoamingStream(stream)) options.roamingAcknowledged?.(id, stream);
      return recordResponse(stream, { ack });
    }
    const stream = checkedStream(body.stream, 'home', id);
    if (!Array.isArray(body.records)) {
      throw new LinkError('LINK_BAD_RECORD', 'records must be an array', 400);
    }
    const records = body.records.map((raw) => {
      const record = recordOf(raw);
      if (!retainedReplay && isRetainedReplayRecord(record)) {
        throw new LinkError(
          'LINK_CAPABILITY_MISMATCH',
          'retained reader required',
        );
      }
      const source = checkedStream(record, 'home', id);
      if (source.stream !== stream.stream) {
        throw new LinkError(
          'LINK_BAD_RECORD',
          'record belongs to another stream',
          400,
        );
      }
      return record;
    });
    if (isRoamingStream(stream)) {
      for (const record of records) {
        await verifyRoamingRecord(record, grant, 'home');
      }
    }
    const after = cutOf(body.after);
    // Validate the result cursor before any page receipt. A malformed request
    // must not partially advance received state and then fail while forming ACK.
    await journal.acknowledgement(
      'home',
      stream,
      after,
      options.limits,
      retainedReplay,
    );
    if (
      records.length && roamingCapability(stream) === ROAMING_DEVICES_CAPABILITY
    ) {
      const { received } = await journal.heads('home', 'in', stream);
      if (records.some((record) => record.sequence > received.sequence)) {
        await requireRoamingDeviceSelection(stream, function selectedDevices() {
          return options.roamingDeviceSelection?.(
            id,
            grant.body.revision,
            stream,
          );
        });
      }
    }
    const head = body.head === undefined ? undefined : cutOf(body.head);
    if (head) {
      if (records.some((record) => record.sequence > head.sequence)) {
        throw new LinkError('LINK_DIVERGED', 'page exceeds declared home head');
      }
      reconciling?.(id, [{ ...stream, head }]);
    }
    let received = false;
    await journal.receive('home', records, {
      stage: stageOwnerControlHead(records, head, retainedReplay),
      advanced: function markAdvance() {
        received = true;
      },
    });
    // Empty and replayed pages poll durable results without adding inbox work.
    if (received) {
      if (options.received) options.received(stream);
      else await options.changed?.();
    }
    return recordResponse(stream, {
      ack: await journal.acknowledgement(
        'home',
        stream,
        after,
        options.limits,
        retainedReplay,
      ),
    });
  };
}
