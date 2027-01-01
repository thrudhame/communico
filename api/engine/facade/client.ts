// Typed home-initiated exchanges. All response identities are checked against
// the durable grant, not the most recent socket or an untrusted hello.
import { canonicalJson } from '#engine/canonical.ts';
import type { KeyDoc } from '#engine/federation/keys.ts';
import type {
  Acknowledgement,
  Heads,
  Page,
  TerminalResult,
} from './journal.ts';
import { type NoticeHead, noticeHeads, sseMessages } from './notices.ts';
import type { Pairings } from './pairing.ts';
import {
  BACKUP_DELTA_CAPABILITY,
  type Capability,
  type Cut,
  cutOf,
  DEVICE_FALLBACK_CAPABILITY,
  DOMAIN_OPERATION_V2_CAPABILITY,
  type DomainReaderVersion,
  EGRESS_NEVER_GRANTED_CAPABILITY,
  integer,
  isRetainedReplayRecord,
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
  type PeerRoster,
  recordOf,
  RETAINED_REPLAY_READERS,
  ROAMING_CAPABILITY,
  roamingCapability,
  type Stream,
  streamOf,
  supportsRetainedReplay,
  supportsRoaming,
  text,
} from './protocol.ts';
import { LINK_PREFIX, LinkClient, type LinkTls } from './transport.ts';
import { type PeerStatus, peerStatusOf } from './peer-protocol.ts';
import { type FacadeTelemetry, telemetryOf } from './telemetry.ts';
import type { MediaCopyRoute } from './media-copy.ts';
import { tlsBinding } from '#engine/tls/custody.ts';
import {
  assertTlsEnvelope,
  chainReceiptOf,
  type ExchangeRequest,
  type ExchangeResponse,
  issuedChainOf,
  keyReceiptOf,
  profileOf,
  sameTls,
  TLS_EXCHANGE,
  TLS_REQUIRED,
  type TlsBinding,
  tlsError,
  tlsJson,
  type TlsProfile,
} from '#engine/tls/wire.ts';

type HelloObservation = FacadeTelemetry & {
  peers?: (PeerStatus & { pairing: string; incarnation: string })[];
  rosterRevision?: number;
};

export type Hello = {
  revision: number;
  // Null means superseded. An older Facade still produces an observation
  // with no optional telemetry; its successful contact must be dated.
  observation?: HelloObservation | null;
  authorityGeneration?: number;
  wireRanges?: {
    source: string;
    incarnation: string;
    firstId: number;
    lastId: number;
  }[];
  scopes: string[];
  incoming: Heads[];
  outgoing: Heads[];
  exportAcks: Heads[];
  mediaCopy?: true;
  mediaWants?: true;
  roaming?: true;
  retainedReplay?: true;
  roamingAccess?: true;
  roamingDevices?: true;
  roamingKeys?: true;
  roamingInbox?: true;
  managedTls?: TlsProfile;
  roamingReady?: true;
};

const roamingHelloFlags: Readonly<Partial<Record<number, keyof Hello>>> = {
  1: 'roaming',
  2: 'roamingAccess',
  3: 'roamingDevices',
  4: 'roamingKeys',
  5: 'roamingInbox',
  6: 'roamingReady',
};

export function canActivateRoaming(hello: Hello): boolean {
  return !!(hello.roamingDevices && hello.roamingKeys && hello.roamingInbox &&
    hello.roamingReady);
}

function roamingHelloCapabilities(negotiated: (version: number) => boolean) {
  return Object.fromEntries(
    Object.entries(roamingHelloFlags).filter(([version]) =>
      negotiated(Number(version))
    ).map(([, name]) => [name, true]),
  );
}

export function acceptsStream(hello: Hello, stream: Stream): boolean {
  const capability = roamingCapability(stream);
  if (!capability) return true;
  const flag = roamingHelloFlags[capability.version];
  return flag !== undefined && hello[flag] === true;
}
export type Cuts = { received: Cut; applied: Cut };

/** Bind directional claims to the signed roster actually sent. Never retain
 * unbounded lists, unknown names or conflicting claims from a responder. */
function reportedTargets(
  roster: PeerRoster,
  reporter: JournalClient['peer'],
  reports: PeerStatus[],
) {
  if (
    !roster.peers.some((peer) =>
      peer.node === reporter.node && peer.pairing === reporter.pairing &&
      peer.incarnation === reporter.incarnation
    )
  ) return;
  return roster.peers.flatMap(({ node, pairing, incarnation }) => {
    if (node === reporter.node) return [];
    const matches = reports.filter((item) =>
      item.node === node && item.rosterRevision === roster.revision
    );
    return matches.length === 1
      ? [{ ...matches[0], pairing, incarnation }]
      : [];
  });
}

function list(raw: unknown): unknown[] {
  if (!Array.isArray(raw)) {
    throw new LinkError('LINK_BAD_RECORD', 'expected link array', 400);
  }
  return raw;
}
function cuts(raw: unknown): Cuts {
  const value = object(raw);
  const received = cutOf(value.received);
  const applied = cutOf(value.applied);
  if (applied.sequence > received.sequence) {
    throw new LinkError('LINK_DIVERGED', 'applied exceeds received');
  }
  return { received, applied };
}
function acknowledgement(raw: unknown): Acknowledgement {
  const value = object(raw);
  const results: TerminalResult[] = list(value.results).map((raw) => {
    const entry = object(raw);
    if (!Object.hasOwn(entry, 'result')) {
      throw new LinkError('LINK_BAD_RECORD', 'missing terminal result', 400);
    }
    return { ...cutOf(entry), result: entry.result };
  });
  return { ...cuts(value), results };
}

export type PeerGenerationStore = {
  roster?(): Promise<import('./protocol.ts').SignedPeerRoster>;
  peers?(peers: PeerStatus[]): void;
  read(): Promise<number | undefined>;
  record(generation: number): Promise<void>;
};

export async function openJournalClient(
  pairings: Pairings,
  id: string,
  tls: LinkTls,
  readers: readonly Capability[] = LINK_SUPPORTED,
  generationStore?: PeerGenerationStore,
): Promise<JournalClient> {
  const peer = await pairings.connection(id);
  if (peer.state !== 'paired' || !peer.grant) {
    throw new LinkError(
      'LINK_UNPAIRED',
      'journal requires completed enrollment',
      503,
    );
  }
  const transcript = peer.grant.body.transcript.body;
  return new JournalClient(
    new LinkClient(tls, { url: peer.context.url, pin: peer.context.facadePin }),
    {
      server: peer.context.server,
      node: peer.context.node,
      incarnation: transcript.incarnation,
      pairing: id,
      revision: peer.grant.body.revision,
    },
    async () => {
      const current = await pairings.connection(id);
      if (
        current.state !== 'paired' ||
        canonicalJson(current.grant) !== canonicalJson(peer.grant)
      ) {
        throw new LinkError(
          'LINK_UNPAIRED',
          'home link grant is no longer active',
          403,
        );
      }
    },
    tlsBinding(peer.grant),
    readers,
    generationStore,
  );
}

export class JournalClient {
  private activityRequest?: string;
  #domainReaderVersion?: DomainReaderVersion;
  #deviceFallback = false;
  #egressNeverGranted = false;
  #retainedReplay = false;
  #managedTls?: TlsProfile;
  #authorityGeneration?: number;
  #latestHello?: symbol;

  get egressNeverGranted(): boolean {
    return this.#egressNeverGranted;
  }

  get deviceFallback(): boolean {
    return this.#deviceFallback;
  }

  get retainedReplay(): boolean {
    return this.#retainedReplay;
  }

  get domainReaderVersion(): DomainReaderVersion | undefined {
    return this.#domainReaderVersion;
  }

  constructor(
    private readonly wire: LinkClient,
    readonly peer: {
      server: string;
      node: string;
      incarnation: string;
      pairing: string;
      revision: number;
    },
    private readonly authorized: () => Promise<void>,
    private readonly managedBinding?: TlsBinding,
    private readonly readers: readonly Capability[] = LINK_SUPPORTED,
    private readonly generationStore?: PeerGenerationStore,
  ) {}

  private envelope() {
    return {
      protocol: LINK_VERSION,
      server: this.peer.server,
      required: LINK_CAPABILITIES,
      source: 'home',
      incarnation: this.peer.pairing,
      pairing: this.peer.pairing,
    };
  }

  // A link-wide envelope is shared with strict subprotocols (such as managed
  // TLS). Optional journal negotiation belongs only on journal exchanges.
  private journalEnvelope() {
    const supported = [
      ...this.readers.filter(({ type }) => type === ROAMING_CAPABILITY.type),
      ...(supportsRetainedReplay(this.readers) ? RETAINED_REPLAY_READERS : []),
    ];
    return {
      ...this.envelope(),
      ...(supported.length ? { supported } : {}),
    };
  }

  private response(raw: unknown): Record<string, unknown> {
    const value = object(raw);
    negotiate(value, this.peer.server, this.readers);
    if (
      value.source !== this.peer.node ||
      value.incarnation !== this.peer.incarnation ||
      value.pairing !== this.peer.pairing
    ) {
      throw new LinkError(
        'LINK_IDENTITY_MISMATCH',
        'wrong journal response authority',
        403,
      );
    }
    return value;
  }

  private stream(raw: unknown, home: boolean): Stream {
    const stream = streamOf(raw);
    if (
      stream.source !== (home ? 'home' : this.peer.node) ||
      stream.incarnation !== (home ? this.peer.pairing : this.peer.incarnation)
    ) {
      throw new LinkError(
        'LINK_IDENTITY_MISMATCH',
        'wrong journal stream authority',
        403,
      );
    }
    return stream;
  }

  private async call(
    route: string,
    fields: Record<string, unknown> | undefined,
    signal?: AbortSignal,
    stream?: Stream,
    retained = false,
    headerFields?: Record<string, unknown>,
  ) {
    await this.authorized();
    const roaming = stream && roamingCapability(stream);
    const envelope: Record<string, unknown> =
      retained || roaming || route === 'hello' || route === 'notices'
        ? { ...this.journalEnvelope(), ...headerFields }
        : { ...this.envelope(), ...headerFields };
    if (roaming) {
      if (!supportsRoaming(this.readers, roaming.version)) {
        throw new LinkError(
          'LINK_CAPABILITY_MISMATCH',
          'roaming reader unavailable',
        );
      }
      envelope.required = [...LINK_CAPABILITIES, roaming];
    }
    const response = await this.wire.fetch(
      LINK_PREFIX + route,
      fields
        ? {
          method: 'POST',
          signal,
          headers: { 'content-type': 'application/json' },
          body: canonicalJson({ ...envelope, ...fields }),
        }
        : {
          signal,
          headers: { 'x-communico-link': canonicalJson(envelope) },
        },
    );
    const raw = await response.json().catch(() => {
      throw new LinkError('LINK_BAD_RECORD', 'invalid journal response', 400);
    });
    if (!response.ok) {
      throw new LinkError(
        typeof object(raw).code === 'string'
          ? String(object(raw).code)
          : 'LINK_UNAVAILABLE',
        'journal exchange refused',
        response.status,
      );
    }
    const value = this.response(raw);
    if (roaming && !supportsRoaming(value.required, roaming.version)) {
      throw new LinkError(
        'LINK_CAPABILITY_MISMATCH',
        'roaming response not negotiated',
      );
    }
    return value;
  }

  /** The ordinary request stays byte-identical. Only a lane held at a
   * retained variant needs the negotiated envelope. */
  private async callReplayLane(
    route: string,
    fields: Record<string, unknown> | undefined,
    signal: AbortSignal | undefined,
    stream: Stream,
  ) {
    try {
      return {
        value: await this.call(route, fields, signal, stream),
        retained: false,
      };
    } catch (error) {
      if (
        !this.retainedReplay || !(error instanceof LinkError) ||
        error.code !== 'LINK_CAPABILITY_MISMATCH'
      ) throw error;
      return {
        value: await this.call(route, fields, signal, stream, true),
        retained: true,
      };
    }
  }

  async exchangeTls(
    binding: TlsBinding,
    profile: TlsProfile,
    request: ExchangeRequest,
    signal?: AbortSignal,
  ): Promise<ExchangeResponse> {
    if (!this.managedBinding || !sameTls(this.managedBinding, binding)) {
      throw tlsError('authority');
    }
    if (!sameTls(this.#managedTls, profile)) throw tlsError('capability');
    await this.authorized();
    try {
      const response = await this.wire.fetch(LINK_PREFIX + TLS_EXCHANGE, {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json' },
        body: canonicalJson({
          ...this.envelope(),
          required: TLS_REQUIRED,
          binding,
          profile,
          ...request,
        }),
      });
      if (!response.ok) {
        if (response.status === 409) {
          const body = object(await tlsJson(response));
          if (body.code === 'LINK_CAPABILITY_MISMATCH') {
            throw tlsError('capability');
          }
          if (body.code === 'TLS_DIVERGED') throw tlsError('conflict');
          throw tlsError('bad');
        }
        await response.body?.cancel();
        switch (response.status) {
          case 400:
            throw tlsError('bad');
          case 401:
          case 403:
            throw tlsError('authority');
          case 404:
            throw tlsError('capability');
          case 413:
            throw tlsError('size');
          case 503:
            throw tlsError('storage');
          default:
            throw new LinkError(
              'LINK_UNAVAILABLE',
              'managed TLS exchange unavailable',
              503,
            );
        }
      }
      const raw = await tlsJson(response);
      await this.authorized();
      const body = assertTlsEnvelope(this.response(raw), binding, profile, [], [
        'keyReceipt',
        'chain',
        'chainReceipt',
      ]);
      return {
        keyReceipt: body.keyReceipt === undefined
          ? undefined
          : keyReceiptOf(body.keyReceipt),
        chain: body.chain === undefined ? undefined : issuedChainOf(body.chain),
        ...(body.chainReceipt !== undefined && {
          chainReceipt: chainReceiptOf(body.chainReceipt),
        }),
      };
    } catch (error) {
      if (error instanceof LinkError) throw error;
      signal?.throwIfAborted();
      throw new LinkError(
        'LINK_UNAVAILABLE',
        'managed TLS exchange unavailable',
        503,
      );
    }
  }

  async hello(
    signal?: AbortSignal,
    observedGeneration?: number,
  ): Promise<Hello> {
    const request = this.#latestHello = Symbol();
    if (
      observedGeneration === undefined &&
      this.#authorityGeneration === undefined &&
      this.generationStore
    ) {
      this.#authorityGeneration = await this.generationStore.read();
    }
    const requestedGeneration = observedGeneration ?? this.#authorityGeneration;
    const peerRoster = await this.generationStore?.roster?.();
    const value = await this.call(
      'hello',
      undefined,
      signal,
      undefined,
      false,
      {
        ...(requestedGeneration !== undefined &&
          { authorityGeneration: requestedGeneration }),
        ...(peerRoster && { peerRoster }),
      },
    );
    const authorityGeneration = value.authorityGeneration === undefined
      ? undefined
      : integer(value.authorityGeneration, 0);
    const wireRanges = value.wireRanges === undefined
      ? undefined
      : list(value.wireRanges).map((raw) => {
        const entry = object(raw);
        const firstId = integer(entry.firstId, 0);
        const lastId = integer(entry.lastId, 0);
        if (lastId < firstId) {
          throw new LinkError(
            'LINK_BAD_RECORD',
            'invalid hello wire range',
            400,
          );
        }
        return {
          source: text(entry.source),
          incarnation: text(entry.incarnation),
          firstId,
          lastId,
        };
      });
    const heads = (raw: unknown, home: boolean): Heads[] => {
      const entries = list(raw).map((entry) => ({
        ...this.stream(entry, home),
        ...cuts(entry),
      }));
      if (
        new Set(entries.map((entry) => canonicalJson(streamOf(entry)))).size !==
          entries.length
      ) {
        throw new LinkError('LINK_BAD_RECORD', 'duplicate hello stream', 400);
      }
      return entries;
    };
    const revision = integer(value.revision, 1);
    if (revision < this.peer.revision) {
      throw new LinkError('LINK_DIVERGED', 'regressing control revision');
    }
    const supported = value.supported === undefined
      ? []
      : list(value.supported);
    const readers = supported.map((raw) => {
      const entry = object(raw);
      return { type: text(entry.type), version: integer(entry.version, 1) };
    });
    this.#retainedReplay = supportsRetainedReplay(this.readers) &&
      supportsRetainedReplay(readers);
    const negotiated = (version: number) =>
      supportsRoaming(this.readers, version) &&
      supportsRoaming(readers, version);
    // A rolled-back listener may enumerate retained optional journals. Do
    // not let an unavailable reader disable unrelated authenticated streams.
    const negotiatedHeads = (raw: unknown, home: boolean) =>
      heads(
        list(raw).filter((entry) => {
          const cap = roamingCapability(streamOf(entry));
          return !cap || negotiated(cap.version);
        }),
        home,
      );
    const peers = value.peers !== undefined &&
        (peerRoster || this.generationStore?.peers)
      ? list(value.peers).map(peerStatusOf)
      : undefined;
    const hello = {
      revision,
      ...(authorityGeneration !== undefined && { authorityGeneration }),
      ...(wireRanges !== undefined && { wireRanges }),
      scopes: list(value.scopes).map(text),
      incoming: negotiatedHeads(value.incoming, true),
      outgoing: negotiatedHeads(value.outgoing, false),
      exportAcks: negotiatedHeads(value.exportAcks, false),
    };
    if (authorityGeneration !== undefined) {
      if (
        this.#authorityGeneration !== undefined &&
        authorityGeneration < this.#authorityGeneration
      ) {
        throw new LinkError(
          'LINK_DIVERGED',
          'facade snapshot rollback detected',
        );
      }
      this.#authorityGeneration = authorityGeneration;
      await this.generationStore?.record(authorityGeneration);
    }
    // A concurrent hello started before the reader upgraded may arrive late.
    const supports = (cap: Capability) =>
      readers.some((entry) =>
        entry.type === cap.type && entry.version === cap.version
      );
    // A missing, disabled or incompatible optional issuer never stops the
    // journal; only a verified hello with a complete local match sends a key.
    let managedTls: TlsProfile | undefined;
    if (supports(MANAGED_TLS_CAPABILITY)) {
      try {
        managedTls = profileOf(value.managedTls);
      } catch {
        managedTls = undefined;
      }
    }
    this.#managedTls = managedTls;
    this.#deviceFallback ||= supports(DEVICE_FALLBACK_CAPABILITY);
    this.#egressNeverGranted ||= supports(EGRESS_NEVER_GRANTED_CAPABILITY);
    if (supports(BACKUP_DELTA_CAPABILITY)) this.#domainReaderVersion = 3;
    else if (
      supports(DOMAIN_OPERATION_V2_CAPABILITY) &&
      this.#domainReaderVersion !== 3
    ) this.#domainReaderVersion = 2;
    else this.#domainReaderVersion ??= 1;
    const mediaCopy = readers.some((entry) =>
      entry.type === MEDIA_COPY_CAPABILITY.type &&
      entry.version === MEDIA_COPY_CAPABILITY.version
    );
    const mediaWants = readers.some((entry) =>
      entry.type === MEDIA_WANTS_CAPABILITY.type &&
      entry.version === MEDIA_WANTS_CAPABILITY.version
    );
    // A delayed reply (including one waiting on the generation commit) may
    // finish its own call, but cannot replace the newer worker observation.
    const current = this.#latestHello === request && !signal?.aborted;
    if (current && peers) this.generationStore?.peers?.(peers);
    return {
      ...hello,
      observation: current
        ? {
          ...telemetryOf(value.telemetry),
          peers: peers && peerRoster &&
            reportedTargets(peerRoster, this.peer, peers),
          rosterRevision: peerRoster?.revision,
        }
        : null,
      ...(this.retainedReplay ? { retainedReplay: true } as const : {}),
      ...roamingHelloCapabilities(negotiated),
      ...(managedTls && { managedTls }),
      ...(mediaCopy ? { mediaCopy: true } as const : {}),
      ...(mediaWants ? { mediaWants: true } as const : {}),
    };
  }

  async pushMedia(
    route: import('./media-wants.ts').MediaWantRoute,
    fields: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    const value = await this.call(route, {
      ...fields,
      required: [...LINK_CAPABILITIES, MEDIA_WANTS_CAPABILITY],
    }, signal);
    if (
      !negotiate(value, this.peer.server, LINK_SUPPORTED).required.some((
        entry,
      ) =>
        entry.type === MEDIA_WANTS_CAPABILITY.type &&
        entry.version === MEDIA_WANTS_CAPABILITY.version
      )
    ) {
      throw new LinkError(
        'LINK_CAPABILITY_MISMATCH',
        'media wants response not negotiated',
      );
    }
    return value;
  }

  async pullMedia(
    route: MediaCopyRoute,
    fields: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    const retained = fields.retained !== undefined;
    if (retained && !this.retainedReplay) {
      throw new LinkError(
        'LINK_CAPABILITY_MISMATCH',
        'retained media not negotiated',
      );
    }
    const required = [...LINK_CAPABILITIES, MEDIA_COPY_CAPABILITY];
    const value = await this.call(
      route,
      { ...fields, required },
      signal,
      undefined,
      retained,
    );
    if (
      !negotiate(value, this.peer.server, LINK_SUPPORTED).required.some((
        entry,
      ) =>
        entry.type === MEDIA_COPY_CAPABILITY.type &&
        entry.version === MEDIA_COPY_CAPABILITY.version
      )
    ) {
      throw new LinkError(
        'LINK_CAPABILITY_MISMATCH',
        'media copy response not negotiated',
      );
    }
    return value;
  }

  /** Both legs use a receiver challenge from this attempt, never from a
   * previous wake. Receiver-local age bounds the flight without wall-clock
   * synchronization or subtracting an unrelated poll/reconnect interval. */
  async activity(owner: LiveActivity, signal?: AbortSignal): Promise<void> {
    const challenge = crypto.randomUUID();
    const started = performance.now();
    this.activityRequest = challenge;
    const required = [...LINK_CAPABILITIES, LIVE_ACTIVITY_CAPABILITY];
    const validate = (value: Record<string, unknown>, expected: string) => {
      if (
        !negotiate(value, this.peer.server, LINK_SUPPORTED).required.some((
          entry,
        ) =>
          entry.type === LIVE_ACTIVITY_CAPABILITY.type &&
          entry.version === LIVE_ACTIVITY_CAPABILITY.version
        )
      ) {
        throw new LinkError(
          'LINK_CAPABILITY_MISMATCH',
          'live activity response not negotiated',
        );
      }
      if (value.challenge !== expected) {
        throw new LinkError('LINK_DIVERGED', 'wrong live activity challenge');
      }
    };
    try {
      const value = await this.call(
        'activity',
        { required, challenge, relayPresence: true },
        signal,
      );
      await this.authorized();
      signal?.throwIfAborted();
      if (this.activityRequest !== challenge) return;
      validate(value, challenge);
      const next = text(value.nextChallenge);
      const send = async () => {
        const snapshot = await owner.capture(this.peer.pairing);
        signal?.throwIfAborted();
        if (this.activityRequest !== challenge) return;
        const finish = crypto.randomUUID();
        // Older listeners treat this as an ordinary answer and return an
        // extra snapshot. It is never applied or kept for the next wake.
        const reply = await this.call('activity', {
          required,
          challenge: finish,
          answer: { challenge: next, snapshot },
          finish: true,
        }, signal);
        validate(reply, finish);
      };
      const results = await Promise.allSettled([
        send(),
        owner.apply(
          this.peer.pairing,
          value.snapshot,
          () => Math.max(0, performance.now() - started),
        ),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
    } finally {
      if (this.activityRequest === challenge) {
        this.activityRequest = undefined;
      }
    }
  }

  async signKeyDocument(
    document: KeyDoc,
    signal?: AbortSignal,
  ): Promise<string> {
    const value = await this.call('key-signature', { document }, signal);
    return text(value.signature);
  }

  async pull(
    stream: Stream,
    after: number,
    signal?: AbortSignal,
  ): Promise<Page> {
    this.stream(stream, false);
    const { value, retained } = await this.callReplayLane(
      'records?stream=' + encodeURIComponent(canonicalJson(streamOf(stream))) +
        '&after=' + integer(after),
      undefined,
      signal,
      stream,
    );
    const page = object(value.page);
    const records = list(page.records).map((raw) => {
      const record = recordOf(raw);
      if (!retained && isRetainedReplayRecord(record)) {
        throw new LinkError(
          'LINK_CAPABILITY_MISMATCH',
          'retained reader required',
        );
      }
      if (
        canonicalJson(this.stream(record, false)) !==
          canonicalJson(streamOf(stream))
      ) {
        throw new LinkError(
          'LINK_IDENTITY_MISMATCH',
          'record belongs to another stream',
          403,
        );
      }
      return record;
    });
    const head = cutOf(page.head);
    if (
      head.sequence < after ||
      records.some((record) => record.sequence > head.sequence)
    ) {
      throw new LinkError('LINK_DIVERGED', 'page exceeds source head');
    }
    return { records, head };
  }

  async push(
    stream: Stream,
    records: readonly unknown[],
    after: Cut,
    signal?: AbortSignal,
    head?: Cut,
  ): Promise<Acknowledgement> {
    this.stream(stream, true);
    const roaming = roamingCapability(stream);
    const capabilities = records.map(recordOf).map(({ type, version }) => ({
      type,
      version,
    }));
    const retained = capabilities.some(isRetainedReplayRecord);
    if (retained && !this.retainedReplay) {
      throw new LinkError(
        'LINK_CAPABILITY_MISMATCH',
        'retained reader required',
      );
    }
    const fields = {
      required: [...new Map([
        ...LINK_CAPABILITIES,
        ...(roaming ? [roaming] : []),
        ...capabilities,
      ].map((item) => [`${item.type}/${item.version}`, item])).values()],
      stream: streamOf(stream),
      records,
      after: cutOf(after),
      ...(head ? { head: cutOf(head) } : {}),
    };
    const ack = acknowledgement(
      (await this.call('records', fields, signal, stream, retained)).ack,
    );
    // An empty push polls at the source head. If the ordinary reply stops
    // short, a capable sender can poll the held suffix in the retained variant.
    if (
      !records.length && head && ack.received.sequence < head.sequence &&
      this.retainedReplay
    ) {
      return acknowledgement(
        (await this.call('records', fields, signal, stream, true)).ack,
      );
    }
    return ack;
  }

  async ack(
    stream: Stream,
    ack: Acknowledgement,
    signal?: AbortSignal,
  ): Promise<Cuts> {
    this.stream(stream, false);
    const { value } = await this.callReplayLane(
      'ack',
      { stream: streamOf(stream), ...ack },
      signal,
      stream,
    );
    const confirmed = cuts(value.ack);
    if (
      canonicalJson(confirmed) !==
        canonicalJson({ received: ack.received, applied: ack.applied })
    ) {
      throw new LinkError(
        'LINK_DIVERGED',
        'ACK confirmation differs from submitted cuts',
      );
    }
    return confirmed;
  }

  private heads(value: Record<string, unknown>): NoticeHead[] {
    return noticeHeads(value.heads).map((entry) => ({
      ...this.stream(entry, entry.source === 'home'),
      head: entry.head,
    }));
  }

  async poll(signal?: AbortSignal): Promise<NoticeHead[]> {
    return this.heads(
      this.response(await this.call('notices', undefined, signal)),
    );
  }

  private decodeNotice(raw: unknown) {
    const value = this.response(raw);
    const heads = this.heads(value);
    if (value.streams === undefined) return { heads };
    if (!Array.isArray(value.streams)) {
      throw new LinkError(
        'LINK_BAD_RECORD',
        'notice streams must be an array',
        400,
      );
    }
    const streams = value.streams.map((raw) => {
      const stream = streamOf(raw);
      return this.stream(stream, stream.source === 'home');
    });
    return { heads, streams };
  }

  async *notices(
    mode: 'websocket' | 'sse',
    signal: AbortSignal,
  ): AsyncGenerator<{ heads: NoticeHead[]; streams?: Stream[] }> {
    await this.authorized();
    const headers = {
      'x-communico-link': canonicalJson(this.journalEnvelope()),
    };
    if (mode === 'websocket') {
      const body = await this.wire.websocket(LINK_PREFIX + 'notices', {
        headers,
        signal,
      });
      for await (const message of body) {
        await this.authorized();
        yield this.decodeNotice(JSON.parse(message));
      }
    } else {
      const response = await this.wire.fetch(LINK_PREFIX + 'notices', {
        headers: { ...headers, accept: 'text/event-stream' },
        signal,
      });
      if (
        !response.ok ||
        response.headers.get('content-type') !== 'text/event-stream' ||
        !response.body
      ) {
        await response.body?.cancel();
        throw new LinkError(
          'LINK_UNAVAILABLE',
          'SSE notice admission refused',
          response.status,
        );
      }
      for await (const message of sseMessages(response.body)) {
        await this.authorized();
        yield this.decodeNotice(JSON.parse(message));
      }
    }
  }
}
