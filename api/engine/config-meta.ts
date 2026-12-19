import { integerBounds } from './config-numbers.ts';
import { type LeafType, leaves, SCHEMA } from './config-schema.ts';

type LeafPaths<T> = {
  [K in keyof T & string]: T[K] extends LeafType ? K
    : T[K] extends object ? `${K}.${LeafPaths<T[K]>}`
    : never;
}[keyof T & string];

export type ConfigLeaf = LeafPaths<typeof SCHEMA>;
export type ConfigApply = 'live' | 'restart' | 'unused';
type Definition = readonly [ConfigApply, string, string?];

// Any resource or policy captured by a service for its lifetime requires a
// restart, even if another consumer also reads that leaf per request.
const DEFINITIONS = {
  'server.name': ['restart', 'Matrix homeserver name.'],
  'server.role': ['restart', 'Process authority for this node.'],
  'server.port': ['restart', 'Matrix HTTP listening port.'],
  'server.shutdowngraceseconds': [
    'live',
    'Grace period for admitted work on shutdown.',
    'seconds',
  ],
  'server.maxrequestbytes': [
    'live',
    'Maximum non-upload request body size.',
    'bytes',
  ],
  'server.admincontact': [
    'live',
    'Admin contact URI for Matrix resource-limit responses.',
  ],
  'admin.socket': [
    'restart',
    'Private Unix socket path; empty uses the store sibling.',
  ],
  'admin.users': [
    'live',
    'Full local Matrix IDs allowed to administer the server.',
  ],
  'admin.http.bind': [
    'restart',
    'Home admin HTTP listening address; empty disables it.',
  ],
  'admin.http.port': ['restart', 'Admin HTTP listening port.'],
  'admin.http.origins': [
    'live',
    'Additional exact HTTP(S) origins for admin requests.',
  ],
  'admin.http.sessionseconds': [
    'live',
    'Lifetime of new admin sessions.',
    'seconds',
  ],
  'backup.encrypt': ['live', 'Encrypt new backup bundle payloads with GnuPG.'],
  'backup.passphrasefile': [
    'live',
    'Path of the protected backup passphrase file.',
  ],
  'lanhttps.bind': [
    'restart',
    'Private address for the optional home LAN HTTPS listener.',
  ],
  'lanhttps.port': ['restart', 'Home LAN HTTPS listening port.'],
  'facade.acme': ['restart', 'Managed TLS environment.'],
  'facade.phase': ['restart', 'Highest enabled facade replication phase.'],
  'facade.nodes': [
    'restart',
    'Enabled peer IDs from the home pairing registry.',
  ],
  'facade.url': ['restart', 'Public HTTPS base URL of the facade link.'],
  'facade.nodeid': ['restart', 'Immutable facade node ID.'],
  'facade.pairfile': ['restart', 'Protected initial enrollment bundle path.'],
  'facade.linkport': ['restart', 'Dedicated facade link listening port.'],
  'facade.linkcert': ['restart', 'Facade link certificate path.'],
  'facade.linkkey': ['restart', 'Facade link private key path.'],
  'facade.linkcacerts': [
    'restart',
    'Extra trust bundle paths for facade links.',
  ],
  'facade.homecidrs': [
    'live',
    'Additional home address ranges excluded from facade egress.',
  ],
  'facade.notify': ['restart', 'Transport for replication notices.'],
  'facade.pollseconds': [
    'restart',
    'Polling interval for durable replication cuts.',
    'seconds',
  ],
  'facade.reconnectmaxseconds': [
    'restart',
    'Maximum facade link reconnect delay.',
    'seconds',
  ],
  'facade.outbound': [
    'restart',
    'Owner of outbound Matrix federation delivery.',
  ],
  'facade.replicaterooms': [
    'unused',
    'Validated room replication scope; not consumed at runtime.',
  ],
  'facade.storagebudgetbytes': [
    'restart',
    'Facade storage cap; -1 uses 99%, 0 is unlimited.',
    'bytes',
  ],
  'facade.mailboxmaxbytes': [
    'live',
    'Facade mailbox byte cap; 0 is unlimited.',
    'bytes',
  ],
  'facade.mailboxmaxagedays': [
    'unused',
    'Validated mailbox age threshold; not consumed at runtime.',
    'days',
  ],
  'facade.maxofflinedays': [
    'live',
    'Home co-signed key document lifetime; 0 selects far future.',
    'days',
  ],
  'facade.replicatecredentials': [
    'restart',
    'Export selected account password verifiers to the paired facade.',
  ],
  'facade.allowstaleauth': [
    'restart',
    'Allow retained authorization cuts during a home outage.',
  ],
  'facade.allowlocalrestorekeysquery': [
    'live',
    'Serve retained public keys in local facade restore.',
  ],
  'facade.authmaxstalehours': [
    'restart',
    'Maximum age of the applied home auth cut; 0 is unlimited.',
    'hours',
  ],
  'facade.batchmaxbytes': [
    'restart',
    'Replication page byte target; oversized singletons stay whole.',
    'bytes',
  ],
  'facade.batchmaxitems': ['restart', 'Replication page item target.', 'items'],
  'wellknown.client': [
    'live',
    'Public Matrix client URL; empty disables client discovery.',
  ],
  'wellknown.clientextra': [
    'live',
    'Extra public client discovery properties as a JSON object string.',
  ],
  'wellknown.clientmaxage': [
    'live',
    'Client discovery cache lifetime.',
    'seconds',
  ],
  'wellknown.identity': [
    'live',
    'Optional identity-server URL for client discovery.',
  ],
  'wellknown.support.page': ['live', 'Public support page URL.'],
  'wellknown.support.admin.mxids': [
    'live',
    'Administrative Matrix IDs advertised for support.',
  ],
  'wellknown.support.admin.emails': [
    'live',
    'Administrative emails advertised for support.',
  ],
  'wellknown.support.security.mxids': [
    'live',
    'Security Matrix IDs advertised for support.',
  ],
  'wellknown.support.security.emails': [
    'live',
    'Security emails advertised for support.',
  ],
  'turn.uris': ['live', 'Advertised TURN URIs; empty disables TURN discovery.'],
  'turn.secret': [
    'live',
    'Shared secret for issuing temporary TURN credentials.',
  ],
  'turn.username': [
    'live',
    'Static TURN username when no shared secret is set.',
  ],
  'turn.password': [
    'live',
    'Static TURN password when no shared secret is set.',
  ],
  'turn.ttl': [
    'live',
    'TURN credential lifetime; 0 disables credentials.',
    'seconds',
  ],
  'matrixrtc.livekitserviceurl': [
    'live',
    'LiveKit authorization URL; empty disables RTC discovery.',
  ],
  'directory.allowanonymous': [
    'live',
    'Allow anonymous local public room directory reads.',
  ],
  'hierarchy.pagesize': ['live', 'Default space hierarchy page size.', 'rooms'],
  'hierarchy.maxpagesize': [
    'live',
    'Maximum space hierarchy page size.',
    'rooms',
  ],
  'hierarchy.maxdepth': [
    'live',
    'Maximum hierarchy traversal depth; 0 is unrestricted.',
  ],
  'hierarchy.sessionseconds': [
    'live',
    'Hierarchy pagination session lifetime.',
    'seconds',
  ],
  'hierarchy.maxsessions': ['live', 'Maximum retained hierarchy sessions.'],
  'hierarchy.maxsessionsperuser': [
    'live',
    'Maximum retained hierarchy sessions per user.',
  ],
  'hierarchy.maxrooms': [
    'live',
    'Maximum rooms retained in a hierarchy traversal.',
    'rooms',
  ],
  'uia.sessionseconds': [
    'live',
    'Interactive authentication session lifetime.',
    'seconds',
  ],
  'uia.maxsessions': [
    'live',
    'Maximum retained interactive authentication sessions.',
  ],
  'delayedevents.maxdelayms': [
    'live',
    'Maximum new delayed-event delay; 0 disables scheduling.',
    'milliseconds',
  ],
  'delayedevents.maxperuser': ['live', 'Maximum delayed events per user.'],
  'slidingsync.connectionseconds': [
    'live',
    'Idle lifetime of sliding-sync connections.',
    'seconds',
  ],
  'slidingsync.maxconnections': [
    'live',
    'Maximum retained sliding-sync connections.',
  ],
  'slidingsync.maxconnectionsperdevice': [
    'live',
    'Maximum sliding-sync connections per device.',
  ],
  'slidingsync.maxsnapshotbytes': [
    'live',
    'Maximum size of an issued sliding-sync snapshot.',
    'bytes',
  ],
  'slidingsync.maxtimeoutms': [
    'live',
    'Maximum sliding-sync long-poll timeout.',
    'milliseconds',
  ],
  'peeking.maxevents': [
    'live',
    'Maximum events in room previews and initial-sync pages.',
  ],
  'peeking.maxtimeoutms': [
    'live',
    'Maximum room peek long-poll timeout.',
    'milliseconds',
  ],
  'openid.tokenseconds': ['live', 'Lifetime of new OpenID tokens.', 'seconds'],
  'media.root': ['restart', 'Media byte-store root.'],
  'media.maxbytes': ['live', 'Maximum upload or remote media size.', 'bytes'],
  'media.timeoutms': [
    'live',
    'End-to-end remote media deadline.',
    'milliseconds',
  ],
  'media.maxfetches': ['live', 'Maximum concurrent remote media fills.'],
  'media.maxredirects': [
    'live',
    'Maximum redirects for remote media locations.',
  ],
  'media.maxpixels': ['live', 'Maximum pixels in a decoded image.', 'pixels'],
  'media.maxdimension': ['live', 'Maximum thumbnail dimension.', 'pixels'],
  'media.thumbnailms': ['live', 'Thumbnail decoder deadline.', 'milliseconds'],
  'media.thumbnailworkers': [
    'restart',
    'Maximum concurrent thumbnail workers.',
  ],
  'media.maxvariants': [
    'restart',
    'Maximum cached thumbnail variants per media ID.',
  ],
  'media.cleanupseconds': [
    'live',
    'Interval between cache maintenance cycles.',
    'seconds',
  ],
  'media.blocklist': [
    'live',
    'Additional address ranges blocked for media locations.',
  ],
  'media.allowlist': [
    'live',
    'Legacy additional allowlist ranges for all server-to-server traffic.',
  ],
  'media.cache.maxbytes': [
    'live',
    'Combined remote and thumbnail cache cap; 0 is unlimited.',
    'bytes',
  ],
  'media.cache.remote.maxagedays': [
    'live',
    'Remote-original maximum age; 0 disables age eviction.',
    'days',
  ],
  'media.cache.remote.unopenedday': [
    'live',
    'Remote-original maximum idle age; 0 disables idle eviction.',
    'days',
  ],
  'media.cache.remote.maxbytes': [
    'live',
    'Remote-original cache cap; 0 is unlimited.',
    'bytes',
  ],
  'media.cache.thumbnail.maxagedays': [
    'live',
    'Thumbnail maximum age; 0 disables age eviction.',
    'days',
  ],
  'media.cache.thumbnail.unopenedday': [
    'live',
    'Thumbnail maximum idle age; 0 disables idle eviction.',
    'days',
  ],
  'media.cache.thumbnail.maxbytes': [
    'live',
    'Thumbnail cache cap; 0 is unlimited.',
    'bytes',
  ],
  'encryption.allowunencryptedcreation': [
    'live',
    'Allow local creation of unencrypted rooms.',
  ],
  'encryption.allowunencryptedjoining': [
    'live',
    'Allow local users to join unencrypted rooms.',
  ],
  'encryption.allowunencryptedmessages': [
    'live',
    'Allow local cleartext messages under the room encryption policy.',
  ],
  'encryption.allowunencryptedreactions': [
    'live',
    'Allow cleartext relation-only reactions in encrypted rooms.',
  ],
  'e2ee.maxrequestbytes': [
    'live',
    'Maximum serialized key request or response size.',
    'bytes',
  ],
  'e2ee.maxkeybytes': [
    'live',
    'Maximum size of an individual signed key.',
    'bytes',
  ],
  'e2ee.maxkeys': [
    'live',
    'Maximum key entries or requested devices per operation.',
  ],
  'e2ee.maxonetimekeys': [
    'live',
    'Maximum unclaimed one-time keys per device.',
  ],
  'e2ee.maxinboxmessages': [
    'live',
    'Maximum pending outbound remote to-device intents per tenant.',
  ],
  'e2ee.maxdestinationmessages': [
    'live',
    'Maximum pending remote to-device intents per destination.',
  ],
  'e2ee.maxbackupsessions': [
    'live',
    'Maximum legacy key backup sessions per user.',
  ],
  'e2ee.maxbackupversions': [
    'live',
    'Maximum active key backup versions per user.',
  ],
  'e2ee.maxbackupbytes': [
    'live',
    'Maximum legacy aggregate key restore and version metadata size.',
    'bytes',
  ],
  'push.readretentiondays': [
    'live',
    'Retention of read notifications; 0 removes them when read.',
    'days',
  ],
  'push.deliverygiveuphours': [
    'live',
    'Push gateway retry lifetime; 0 expires work immediately.',
    'hours',
  ],
  'push.blocklist': [
    'live',
    'Additional address ranges blocked for push gateways.',
  ],
  'push.allowlist': [
    'live',
    'Legacy additional allowlist ranges for all server-to-server traffic.',
  ],
  'push.cacerts': [
    'live',
    'Extra PEM root paths trusted for push gateway TLS.',
  ],
  'store.dir': ['restart', 'Native data-store root.'],
  'store.library': ['restart', 'Native Turso library path.'],
  'store.checkpointlogbytes': [
    'restart',
    'Logical log threshold for a checkpoint barrier.',
    'bytes',
  ],
  'store.maxopenfiles': ['restart', 'Maximum room and tenant files kept hot.'],
  'store.idleseconds': [
    'restart',
    'Time an unused database file remains open.',
    'seconds',
  ],
  'preview.enabled': ['live', 'Enable URL previews.'],
  'preview.maxbytes': ['live', 'Maximum URL preview fetch size.', 'bytes'],
  'preview.blocklist': ['live', 'Address ranges blocked for URL previews.'],
  'preview.allowlist': [
    'live',
    'Allowed exceptions to preview address blocks.',
  ],
  'egress.blocklist': [
    'live',
    'Address ranges blocked for server-to-server traffic.',
  ],
  'egress.allowlist': [
    'live',
    'Allowed exceptions to server-to-server address blocks.',
  ],
  'federation.enabled': [
    'restart',
    'Enable Matrix federation and its TLS listener.',
  ],
  'federation.port': ['restart', 'Matrix federation TLS listening port.'],
  'federation.cert': [
    'restart',
    'Matrix federation listener certificate path.',
  ],
  'federation.key': ['restart', 'Matrix federation listener private key path.'],
  'federation.cacerts': [
    'live',
    'Extra PEM root paths trusted for Matrix federation TLS.',
  ],
  'federation.keyvalidityhours': [
    'live',
    'Validity of newly issued local federation key documents.',
    'hours',
  ],
  'federation.keychange': [
    'live',
    'Action on unexpected remote signing key changes.',
  ],
  'federation.mode': [
    'live',
    'Open federation or restrict participation to configured peers.',
  ],
  'federation.serveserverwellknown': [
    'live',
    'Serve Matrix server discovery even with federation disabled.',
  ],
  'federation.wellknown': ['live', 'Explicit Matrix server discovery target.'],
  'federation.wellknownmaxage': [
    'live',
    'Cache lifetime advertised for local server discovery.',
    'seconds',
  ],
  'federation.connectms': [
    'live',
    'Outbound federation TCP connection budget.',
    'milliseconds',
  ],
  'federation.timeoutms': [
    'live',
    'Outbound federation request and finite facade-link budget.',
    'milliseconds',
  ],
  'federation.maxbytes': [
    'live',
    'Maximum ordinary federation response size.',
    'bytes',
  ],
  'federation.wellknownhours': [
    'live',
    'Default remote server discovery cache lifetime.',
    'hours',
  ],
  'federation.wellknownmaxhours': [
    'live',
    'Maximum remote server discovery cache lifetime.',
    'hours',
  ],
  'federation.wellknownerrorhours': [
    'live',
    'Remote server discovery failure cache lifetime.',
    'hours',
  ],
  'federation.keyfailminutes': [
    'live',
    'Failed signing-key acquisition cache lifetime.',
    'minutes',
  ],
  'federation.witnesses': [
    'live',
    'Number of known peers to ask for a remote signing key.',
  ],
  'federation.pendingmax': [
    'live',
    'Maximum retained pending federation peer records.',
  ],
  'federation.pendingdays': [
    'live',
    'Pending federation peer record retention.',
    'days',
  ],
  'federation.lookups': [
    'live',
    'Policy for read-only remote user and room discovery.',
  ],
  'federation.publicrooms': [
    'live',
    'Publish the local public room directory to federation peers.',
  ],
  'federation.discoveryservers': [
    'live',
    'Maximum servers tried for one room discovery.',
  ],
  'federation.missingwaitms': [
    'live',
    'Wait for missing previous events before fetching.',
    'milliseconds',
  ],
  'federation.missinglimit': [
    'live',
    'Events requested per missing-event fetch.',
  ],
  'federation.missingbudgetms': [
    'live',
    'Missing-event fetch budget per inbound transaction.',
    'milliseconds',
  ],
  'federation.missingmax': [
    'live',
    'Maximum events returned per missing-event request.',
  ],
  'federation.backfillbatch': ['live', 'Events requested per backfill step.'],
  'federation.backfillmax': [
    'live',
    'Maximum events returned per backfill request.',
  ],
  'federation.bulkmaxbytes': [
    'live',
    'Maximum bulk federation transfer size.',
    'bytes',
  ],
  'federation.backoffstartmillihours': [
    'live',
    'Initial retry delay after federation delivery failure.',
    'millihours',
  ],
  'federation.backoffmaxmillihours': [
    'live',
    'Maximum federation retry delay on the doubling ladder.',
    'millihours',
  ],
  'federation.refusedmillihours': [
    'live',
    'Retention of undelivered federation work.',
    'millihours',
  ],
  'federation.ungroundedmillihours': [
    'live',
    'Pending lifetime for events without parents; 0 drops them.',
    'millihours',
  ],
  'federation.txnhours': [
    'live',
    'Lifetime of cached inbound transaction responses.',
    'hours',
  ],
} as const satisfies Record<ConfigLeaf, Definition>;

export const CONFIG_ENUMS = {
  'server.role': ['home', 'facade'],
  'facade.acme': ['off', 'production', 'staging'],
  'facade.phase': ['f1', 'f2'],
  'facade.notify': ['websocket', 'sse', 'poll'],
  'facade.outbound': ['direct', 'facade'],
  'facade.replicaterooms': ['local'],
  'federation.keychange': ['accept', 'warn', 'block'],
  'federation.mode': ['open', 'closed'],
  'federation.lookups': ['all', 'known', 'none'],
} as const satisfies Partial<Record<ConfigLeaf, readonly string[]>>;

export function isSecretConfigLeaf(key: string): boolean {
  return key === 'turn.secret' || key === 'turn.password';
}

export const CONFIG_LEAVES = leaves(SCHEMA).map(([path, type]) => ({
  path,
  key: path.join('.') as ConfigLeaf,
  type,
}));

export function configApply(key: ConfigLeaf): ConfigApply {
  return DEFINITIONS[key][0];
}

export function configLeafMeta(
  { path, key, type }: typeof CONFIG_LEAVES[number],
  now = Date.now(),
) {
  const [apply, description, unit] = DEFINITIONS[key] as Definition;
  const allowed = Object.hasOwn(CONFIG_ENUMS, key)
    ? CONFIG_ENUMS[key as keyof typeof CONFIG_ENUMS]
    : undefined;
  return {
    type,
    apply,
    section: path.slice(0, -1).join('.'),
    description,
    secret: isSecretConfigLeaf(key),
    ...(unit === undefined ? {} : { unit }),
    ...(allowed === undefined ? {} : { allowed }),
    ...integerBounds(key, now),
  };
}
