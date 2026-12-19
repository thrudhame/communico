// api/engine/config-schema.ts — the configuration tree. Every leaf is
// required; types are `'string' | 'int' | 'bool' | 'list'`. The shipped
// defaults file is the explicit statement — nothing is defaulted here.

export type LeafType = 'string' | 'int' | 'bool' | 'list';

export type Schema = {
  readonly [key: string]: LeafType | Schema;
};

export const SCHEMA = {
  server: {
    name: 'string',
    role: 'string',
    port: 'int',
    shutdowngraceseconds: 'int',
    maxrequestbytes: 'int',
    admincontact: 'string',
  },
  admin: {
    socket: 'string',
    users: 'list',
    http: {
      bind: 'string',
      port: 'int',
      origins: 'list',
      sessionseconds: 'int',
    },
  },
  backup: { encrypt: 'bool', passphrasefile: 'string' },
  lanhttps: { bind: 'string', port: 'int' },
  facade: {
    acme: 'string',
    phase: 'string',
    nodes: 'list',
    url: 'string',
    nodeid: 'string',
    pairfile: 'string',
    linkport: 'int',
    linkcert: 'string',
    linkkey: 'string',
    linkcacerts: 'list',
    homecidrs: 'list',
    notify: 'string',
    pollseconds: 'int',
    reconnectmaxseconds: 'int',
    outbound: 'string',
    replicaterooms: 'string',
    storagebudgetbytes: 'int',
    mailboxmaxbytes: 'int',
    mailboxmaxagedays: 'int',
    maxofflinedays: 'int',
    replicatecredentials: 'bool',
    allowstaleauth: 'bool',
    allowlocalrestorekeysquery: 'bool',
    authmaxstalehours: 'int',
    batchmaxbytes: 'int',
    batchmaxitems: 'int',
  },
  wellknown: {
    client: 'string',
    clientextra: 'string',
    clientmaxage: 'int',
    identity: 'string',
    support: {
      page: 'string',
      admin: { mxids: 'list', emails: 'list' },
      security: { mxids: 'list', emails: 'list' },
    },
  },
  turn: {
    uris: 'list',
    secret: 'string',
    username: 'string',
    password: 'string',
    ttl: 'int',
  },
  matrixrtc: { livekitserviceurl: 'string' },
  directory: { allowanonymous: 'bool' },
  hierarchy: {
    pagesize: 'int',
    maxpagesize: 'int',
    maxdepth: 'int',
    sessionseconds: 'int',
    maxsessions: 'int',
    maxsessionsperuser: 'int',
    maxrooms: 'int',
  },
  uia: { sessionseconds: 'int', maxsessions: 'int' },
  delayedevents: { maxdelayms: 'int', maxperuser: 'int' },
  slidingsync: {
    connectionseconds: 'int',
    maxconnections: 'int',
    maxconnectionsperdevice: 'int',
    maxsnapshotbytes: 'int',
    maxtimeoutms: 'int',
  },
  peeking: {
    maxevents: 'int',
    maxtimeoutms: 'int',
  },
  openid: {
    tokenseconds: 'int',
  },
  media: {
    root: 'string',
    maxbytes: 'int',
    timeoutms: 'int',
    maxfetches: 'int',
    maxredirects: 'int',
    maxpixels: 'int',
    maxdimension: 'int',
    thumbnailms: 'int',
    thumbnailworkers: 'int',
    maxvariants: 'int',
    cleanupseconds: 'int',
    blocklist: 'list',
    allowlist: 'list',
    cache: {
      maxbytes: 'int',
      remote: { maxagedays: 'int', unopenedday: 'int', maxbytes: 'int' },
      thumbnail: { maxagedays: 'int', unopenedday: 'int', maxbytes: 'int' },
    },
  },
  encryption: {
    allowunencryptedcreation: 'bool',
    allowunencryptedjoining: 'bool',
    allowunencryptedmessages: 'bool',
    allowunencryptedreactions: 'bool',
  },
  e2ee: {
    maxrequestbytes: 'int',
    maxkeybytes: 'int',
    maxkeys: 'int',
    maxonetimekeys: 'int',
    maxinboxmessages: 'int',
    maxdestinationmessages: 'int',
    maxbackupsessions: 'int',
    maxbackupversions: 'int',
    maxbackupbytes: 'int',
  },
  push: {
    readretentiondays: 'int',
    deliverygiveuphours: 'int',
    blocklist: 'list',
    allowlist: 'list',
    cacerts: 'list',
  },
  store: {
    dir: 'string',
    library: 'string',
    checkpointlogbytes: 'int',
    maxopenfiles: 'int',
    idleseconds: 'int',
  },
  preview: {
    enabled: 'bool',
    maxbytes: 'int',
    blocklist: 'list',
    allowlist: 'list',
  },
  egress: {
    blocklist: 'list',
    allowlist: 'list',
  },
  federation: {
    enabled: 'bool',
    port: 'int',
    cert: 'string',
    key: 'string',
    cacerts: 'list',
    keyvalidityhours: 'int',
    keychange: 'string',
    mode: 'string',
    serveserverwellknown: 'bool',
    wellknown: 'string',
    wellknownmaxage: 'int',
    connectms: 'int',
    timeoutms: 'int',
    maxbytes: 'int',
    wellknownhours: 'int',
    wellknownmaxhours: 'int',
    wellknownerrorhours: 'int',
    keyfailminutes: 'int',
    witnesses: 'int',
    pendingmax: 'int',
    pendingdays: 'int',
    lookups: 'string',
    publicrooms: 'bool',
    discoveryservers: 'int',
    missingwaitms: 'int',
    missinglimit: 'int',
    missingbudgetms: 'int',
    missingmax: 'int',
    backfillbatch: 'int',
    backfillmax: 'int',
    bulkmaxbytes: 'int',
    backoffstartmillihours: 'int',
    backoffmaxmillihours: 'int',
    refusedmillihours: 'int',
    ungroundedmillihours: 'int',
    txnhours: 'int',
  },
} as const satisfies Schema;

type TypeOf<T extends LeafType> = T extends 'string' ? string
  : T extends 'int' ? number
  : T extends 'bool' ? boolean
  : string[];

type ConfigOf<S> = {
  [K in keyof S]: S[K] extends LeafType ? TypeOf<S[K]> : ConfigOf<S[K]>;
};

export type Config = ConfigOf<typeof SCHEMA>;

export function leaves(
  schema: Schema,
  prefix: string[] = [],
): [string[], LeafType][] {
  const out: [string[], LeafType][] = [];
  for (const [key, spec] of Object.entries(schema)) {
    const path = [...prefix, key];
    if (
      spec === 'string' || spec === 'int' || spec === 'bool' || spec === 'list'
    ) {
      out.push([path, spec]);
    } else {
      out.push(...leaves(spec, path));
    }
  }
  return out;
}

export function envNameOf(path: string[]): string {
  return 'COMMUNICO_' + path.map((p) => p.toUpperCase()).join('_');
}

export function nodePathOf(path: string[]): string {
  return path.join('.');
}
