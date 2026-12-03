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
  RestoreAuthorProof,
  type RestoreGeneration,
} from './restore-author.ts';
import {
  BACKUP_DELTA_CAPABILITY,
  type Capability,
  type Cut,
  cutOf,
  DEVICE_FALLBACK_CAPABILITY,
  DOMAIN_OPERATION_V2_CAPABILITY,
  type DomainReaderVersion,
  EGRESS_NEVER_GRANTED_CAPABILITY,
  FACADE_RESTORE_CAPABILITY,
  hasCapability,
  integer,
  isRoamingStream,
  journalIncarnation,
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
  ROAMING_CAPABILITY,
  type Stream,
  streamOf,
  supportsRoaming,
  text,
} from './protocol.ts';
import { LINK_PREFIX, LinkClient, type LinkTls } from './transport.ts';
import type { MediaCopyRoute } from './media-copy.ts';
import { tlsBinding } from '#engine/tls/custody.ts';
import {
  assertTlsEnvelope,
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

export type Hello = {
  revision: number;
  scopes: string[];
  incoming: Heads[];
  outgoing: Heads[];
  exportAcks: Heads[];
  restore?: RestoreGeneration;
  sealed?: (Heads & { head: Cut })[];
  mediaCopy?: true;
  mediaWants?: true;
  roaming?: true;
  managedTls?: TlsProfile;
};
export type Cuts = { received: Cut; applied: Cut };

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

export async function openJournalClient(
  pairings: Pairings,
  id: string,
  tls: LinkTls,
  readers: readonly Capability[] = LINK_SUPPORTED,
  installRestore?: (
    proof: RestoreAuthorProof,
    archives: readonly RestoreAuthorProof[],
  ) => Promise<void>,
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
    async (confirm, signal, raw, archived, sealed) => {
      if (raw === undefined) {
        await pairings.assertRestore(id, undefined);
        return;
      }
      const archives = await Promise.all(
        list(archived).map((entry) =>
          RestoreAuthorProof.verify(peer.grant!, entry)
        ),
      );
      const live = object(object(raw).body).incarnation;
      const allowed = new Set([transcript.incarnation]);
      for (const archive of archives) {
        const alias = archive.signed.body.incarnation;
        if (alias === live || allowed.has(alias)) {
          throw new LinkError('LINK_DIVERGED', 'duplicate restore author');
        }
        allowed.add(alias);
      }
      for (const entry of noticeHeads(sealed)) {
        if (
          entry.source !== peer.context.node ||
          !allowed.has(entry.incarnation) ||
          entry.head.sequence === 0
        ) {
          throw new LinkError('LINK_DIVERGED', 'invalid sealed facade stream');
        }
      }
      const proof = await pairings.admitRestore(
        id,
        peer.grant!,
        raw,
        confirm,
        archives,
        signal,
      );
      await installRestore?.(proof, archives);
      const { epoch, incarnation } = proof.signed.body;
      return { epoch, incarnation };
    },
    tlsBinding(peer.grant),
    readers,
  );
}

export class JournalClient {
  private activityRequest?: string;
  #domainReaderVersion?: DomainReaderVersion;
  #deviceFallback = false;
  #egressNeverGranted = false;
  #generation?: RestoreGeneration;
  #admitting: Promise<unknown> = Promise.resolve();
  #managedTls?: TlsProfile;

  get egressNeverGranted(): boolean {
    return this.#egressNeverGranted;
  }

  get deviceFallback(): boolean {
    return this.#deviceFallback;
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
    private readonly admitRestore?: (
      confirm: (generation: RestoreGeneration) => Promise<string>,
      signal?: AbortSignal,
      raw?: unknown,
      archived?: unknown,
      sealed?: unknown,
    ) => Promise<RestoreGeneration | void>,
    private readonly managedBinding?: TlsBinding,
    private readonly readers: readonly Capability[] = LINK_SUPPORTED,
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
    return {
      ...this.envelope(),
      ...(supportsRoaming(this.readers)
        ? { supported: [ROAMING_CAPABILITY] }
        : {}),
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

  private stream(
    raw: unknown,
    home: boolean,
    generation?: RestoreGeneration,
    seal?: Cut,
  ): Stream {
    const stream = streamOf(raw);
    if (
      stream.source !== (home ? 'home' : this.peer.node) ||
      (seal && isRoamingStream(stream)) ||
      ((!seal || !generation || home) &&
        stream.incarnation !==
          journalIncarnation(
            stream,
            home ? this.peer.pairing : this.peer.incarnation,
            generation?.incarnation,
          ))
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
    generation?: RestoreGeneration,
    stream?: Stream,
  ) {
    await this.authorized();
    const roaming = stream !== undefined && isRoamingStream(stream);
    if (roaming && !supportsRoaming(this.readers)) {
      throw new LinkError(
        'LINK_CAPABILITY_MISMATCH',
        'roaming reader unavailable',
      );
    }
    const required = [...new Map([
      ...(fields?.required as Capability[] | undefined ?? LINK_CAPABILITIES),
      ...(roaming ? [ROAMING_CAPABILITY] : []),
      ...(generation ? [FACADE_RESTORE_CAPABILITY] : []),
    ].map((cap) => [`${cap.type}/${cap.version}`, cap])).values()];
    const envelope = {
      ...(roaming || route === 'hello' || route === 'notices'
        ? this.journalEnvelope()
        : this.envelope()),
      ...fields,
      ...(route === 'hello' && this.admitRestore
        ? { offered: [FACADE_RESTORE_CAPABILITY] }
        : {}),
      ...(generation ? { restoreEpoch: generation.epoch } : {}),
      required,
    };
    const response = await this.wire.fetch(
      LINK_PREFIX + route,
      fields
        ? {
          method: 'POST',
          signal,
          headers: { 'content-type': 'application/json' },
          body: canonicalJson(envelope),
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
    if (route !== 'hello') this.checkGeneration(value, generation);
    if (roaming && !supportsRoaming(value.required)) {
      throw new LinkError(
        'LINK_CAPABILITY_MISMATCH',
        'roaming response not negotiated',
      );
    }
    return value;
  }

  private checkGeneration(
    value: Record<string, unknown>,
    generation?: RestoreGeneration,
  ) {
    if (
      value.restoreEpoch !== generation?.epoch ||
      hasCapability(value.required, FACADE_RESTORE_CAPABILITY) !== !!generation
    ) throw new LinkError('LINK_DIVERGED', 'wrong restore response epoch');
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
      ]);
      return {
        keyReceipt: body.keyReceipt === undefined
          ? undefined
          : keyReceiptOf(body.keyReceipt),
        chain: body.chain === undefined ? undefined : issuedChainOf(body.chain),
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

  async hello(signal?: AbortSignal): Promise<Hello> {
    const value = await this.call('hello', undefined, signal);
    const revision = integer(value.revision, 1);
    if (revision < this.peer.revision) {
      throw new LinkError('LINK_DIVERGED', 'regressing control revision');
    }
    const install = this.#admitting.then(async () => {
      signal?.throwIfAborted();
      const raw = value.restoreAuthor;
      if (
        raw !== undefined && (
          !this.admitRestore || revision !== this.peer.revision ||
          !hasCapability(value.required, FACADE_RESTORE_CAPABILITY) ||
          object(object(raw).body).epoch !== value.restoreEpoch
        )
      ) throw new LinkError('LINK_DIVERGED', 'invalid restore offer');
      if (raw === undefined) this.checkGeneration(value);
      const result = await this.admitRestore?.(
        async (generation) =>
          text(
            (await this.call('notices', undefined, signal, generation))
              .restoreEpoch,
          ),
        signal,
        raw,
        value.archivedAuthors,
        value.sealed,
      ) || undefined;
      return this.#generation = result;
    });
    this.#admitting = install.catch(() => {});
    const restore = await install;
    const heads = (raw: unknown, home: boolean): Heads[] => {
      const entries = list(raw).map((entry) => ({
        ...this.stream(entry, home, restore),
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
    const supported = value.supported === undefined
      ? []
      : list(value.supported);
    const readers = supported.map((raw) => {
      const entry = object(raw);
      return { type: text(entry.type), version: integer(entry.version, 1) };
    });
    const roaming = supportsRoaming(this.readers) && supportsRoaming(readers);
    // A rolled-back listener may enumerate retained optional journals. Do
    // not let an unavailable reader disable unrelated authenticated streams.
    const negotiatedHeads = (raw: unknown, home: boolean) =>
      heads(
        roaming
          ? raw
          : list(raw).filter((entry) => !isRoamingStream(streamOf(entry))),
        home,
      );
    const hello = {
      revision,
      ...(restore
        ? {
          restore,
          sealed: list(value.sealed).map((entry) => ({
            ...streamOf(entry),
            ...cuts(entry),
            head: cutOf(object(entry).head),
          })),
        }
        : {}),
      scopes: list(value.scopes).map(text),
      incoming: negotiatedHeads(value.incoming, true),
      outgoing: negotiatedHeads(value.outgoing, false),
      exportAcks: negotiatedHeads(value.exportAcks, false),
    };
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
    return {
      ...hello,
      ...(roaming ? { roaming: true } as const : {}),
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
    const required = [...LINK_CAPABILITIES, MEDIA_COPY_CAPABILITY];
    const value = await this.call(route, { ...fields, required }, signal);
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
    generation?: RestoreGeneration,
    seal?: Cut,
  ): Promise<Page> {
    this.stream(stream, false, generation, seal);
    const value = await this.call(
      'records?stream=' + encodeURIComponent(canonicalJson(streamOf(stream))) +
        '&after=' + integer(after) +
        (seal ? '&seal=' + encodeURIComponent(canonicalJson(cutOf(seal))) : ''),
      undefined,
      signal,
      generation,
      stream,
    );
    const page = object(value.page);
    const records = list(page.records).map((raw) => {
      const record = recordOf(raw);
      if (
        canonicalJson(this.stream(record, false, generation, seal)) !==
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
      (seal && canonicalJson(head) !== canonicalJson(seal)) ||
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
    generation?: RestoreGeneration,
  ): Promise<Acknowledgement> {
    this.stream(stream, true, generation);
    const value = await this.call(
      'records',
      {
        required: [...new Map([
          ...LINK_CAPABILITIES,
          ...records.map(recordOf).map(({ type, version }) => ({
            type,
            version,
          })),
        ].map((item) => [`${item.type}/${item.version}`, item])).values()],
        stream: streamOf(stream),
        records,
        after: cutOf(after),
        ...(head ? { head: cutOf(head) } : {}),
      },
      signal,
      generation,
      stream,
    );
    return acknowledgement(value.ack);
  }

  async ack(
    stream: Stream,
    ack: Acknowledgement,
    signal?: AbortSignal,
    generation?: RestoreGeneration,
    seal?: Cut,
  ): Promise<Cuts> {
    this.stream(stream, false, generation, seal);
    const value = await this.call(
      'ack',
      { stream: streamOf(stream), ...ack, ...(seal ? { seal } : {}) },
      signal,
      generation,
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

  private heads(raw: unknown, generation?: RestoreGeneration): NoticeHead[] {
    const value = this.response(raw);
    this.checkGeneration(value, generation);
    return noticeHeads(value.heads).map((entry) => ({
      ...this.stream(entry, entry.source === 'home', generation),
      head: entry.head,
    }));
  }

  async poll(signal?: AbortSignal): Promise<NoticeHead[]> {
    const generation = this.#generation;
    return this.heads(
      await this.call('notices', undefined, signal, generation),
      generation,
    );
  }

  async *notices(
    mode: 'websocket' | 'sse',
    signal: AbortSignal,
  ): AsyncGenerator<NoticeHead[]> {
    await this.authorized();
    const generation = this.#generation;
    const headers = {
      'x-communico-link': canonicalJson({
        ...this.journalEnvelope(),
        ...(generation
          ? {
            required: [...LINK_CAPABILITIES, FACADE_RESTORE_CAPABILITY],
            restoreEpoch: generation.epoch,
          }
          : {}),
      }),
    };
    if (mode === 'websocket') {
      const body = await this.wire.websocket(LINK_PREFIX + 'notices', {
        headers,
        signal,
      });
      for await (const message of body) {
        await this.authorized();
        yield this.heads(JSON.parse(message), generation);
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
        yield this.heads(JSON.parse(message), generation);
      }
    }
  }
}
