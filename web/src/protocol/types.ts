/** Wire contract for docs/API-ADMIN.md. Keep this independent of server code. */
export type SignInMode = 'login' | 'disabled';
export type AdminFeature =
  | 'sessions'
  | 'events'
  | 'status'
  | 'rooms'
  | 'reports'
  | 'federation'
  | 'facade'
  | 'backups'
  | 'config'
  | 'warnings'
  | 'users'
  | 'storage'
  | 'logs';

type ServerIdentity = { serverName: string; version: string };
export type Discovery = ServerIdentity & {
  product: 'communico';
  role: 'home';
  apiVersion: 1;
  features: AdminFeature[];
  originAllowed: boolean;
  signIn: SignInMode;
};
export type SessionUser = {
  userId: string;
  localpart: string;
  displayName: string | null;
  avatarUrl: string | null;
};
export type AdminSession = {
  id: string;
  deviceName: string;
  userAgent: string;
  createdAtMs: number;
  lastUsedAtMs: number;
  expiresAtMs: number;
};
export type SessionIdentity = { user: SessionUser; session: AdminSession };
export type SessionView =
  & ServerIdentity
  & (
    | ({ authenticated: true } & SessionIdentity)
    | { authenticated: false; signIn: SignInMode }
  );
export type SignInFields = {
  username: string;
  password: string;
  deviceName?: string;
};
export type SignInRequest = SignInFields & { use?: 'cookie' | 'bearer' };
export type SignInResponse = SessionIdentity & { token?: string };

export const eventTopics = [
  'federation',
  'rooms',
  'reports',
  'facade',
  'backups',
  'config',
  'users',
  'storage',
  'warnings',
] as const;
export type EventTopic = typeof eventTopics[number];
export type AdminEventFrame =
  | { type: 'hello'; bootId: string; heartbeatMs: number }
  | { type: 'changed'; topics: EventTopic[] }
  | { type: 'ping' };

export type ServerStatus = {
  server: string;
  version: string;
  uptimeSeconds: number;
  role: 'home';
  adminHttp: { bind: string; port: number };
};
export type Room = {
  room_id: string;
  room_version: string;
  current_stay: number | null;
  purgeable_ms: number | null;
};
export type RoomDrop = { room_id: string; settled: number | null };
export type RoomPurge = { room_id: string; settled: number };
export type ReportKind = 'event' | 'room' | 'user';
export type ReportsQuery = {
  status?: 'open' | 'resolved';
  kind?: ReportKind;
  after?: number;
  limit?: number;
};
export type Report = {
  id: number;
  reportId: string | null;
  kind: ReportKind;
  reporter: string;
  roomId: string | null;
  eventId: string | null;
  userId: string | null;
  reason: string | null;
  score: number | null;
  receivedMs: number;
  resolvedMs: number | null;
  resolution: string | null;
};
export type ReportsPage = { reports: Report[]; nextAfter: number | null };

export type FederationBlock = {
  pattern: string;
  added_ms: number;
  note: string | null;
};
export type PeerTrust = 'ca' | 'pinned' | 'keyname';
export type PeerAddress = { host?: string | null; port?: number | null };
export type FederationPeer = {
  name: string;
  host: string | null;
  port: number | null;
  trust: PeerTrust;
  pin_spki_sha256: string | null;
  added_ms: number;
  added_by: string;
  note: string | null;
};
export type SavePeer = PeerAddress & {
  name: string;
  trust: PeerTrust;
  note?: string | null;
  pin?: string | null;
};
export type PendingPeer = {
  name: string;
  kind: 'inbound' | 'outbound' | 'disagreement' | 'refused';
  verified: boolean;
  first_ms: number;
  last_ms: number;
  count: number;
  detail: string | null;
};
export type FederationKey = {
  key_id: string;
  pubkey_b64: string;
  valid_until_ts: number;
  expired_ts: number | null;
};
export type FederationKeyDocument = {
  key_json: string;
  fetched_ms: number;
  via: string;
};
export type FederationKeyChange = {
  server_name: string;
  seen_ms: number;
  old_keys: string;
  new_keys: string;
  status: string;
  acknowledged_old: boolean;
};
export type FederationKeys = {
  servers: { rows: FederationKey[]; doc: FederationKeyDocument | null }[];
  changes: FederationKeyChange[];
};
export type OutboxRow =
  & {
    id: string;
    destination: string;
    addedMs: number;
  }
  & (
    | {
      kind: 'pdu';
      eventId: string;
      intent: null;
      expiresMs: number;
      inflightTxn: string | null;
    }
    | {
      kind: 'intent';
      eventId: null;
      intent: { what: string; user_id: string; candidates: string[] };
      expiresMs: number | null;
      inflightTxn: null;
    }
  );
export type PeerDeliveryStatus = {
  destination: string;
  failures: number;
  attemptsTotal: number;
  failuresTotal: number;
  unreachableSinceMs: number | null;
  nextAttemptMs: number;
  lastAttemptMs: number | null;
  lastSuccessMs: number | null;
  lastInboundMs: number | null;
  lastError: string | null;
};
export type FederationOutbox = {
  rows: OutboxRow[];
  statuses: PeerDeliveryStatus[];
};

export type FacadePairing = {
  id: string;
  node: string;
  state: 'pending' | 'granting' | 'paired' | 'revoked';
  revision: number;
  asOf: number;
  restartRequired?: boolean;
  retiredAt?: number;
  roamingDuplicateTransactions?: number;
  incarnation?: string;
  freshForMs?: number;
  link?: {
    state: 'connected' | 'lost' | 'unknown';
    lastContact: number | null;
    stale: boolean;
  };
  pending?: { outbound: number | null; inbound: number | null };
  version?: string | null;
  disk?: {
    availableBytes: number;
    totalBytes: number;
    observed: number;
  } | null;
  peers?: { node: string; connected: boolean; rosterRevision: number }[];
  observed?: number;
};
type ProgressCut = { sequence: number; hash: string; sourceCut: number | null };
export type ReplicationProgress = {
  sources: {
    scope: string;
    cut: number;
    source?: string;
    incarnation?: string;
  }[];
  streams: {
    peer: string;
    direction: 'in' | 'out';
    source: string;
    incarnation: string;
    scope: string;
    received: ProgressCut;
    published: ProgressCut | null;
    applied: ProgressCut;
    ready: boolean;
    declaredCut: number | null;
  }[];
};
export type ConflictSelector =
  | { kind: 'account-data'; localpart: string; roomId: string; type: string }
  | { kind: 'profile' | 'push-rules'; localpart: string };
export type Conflicts = {
  winner: string | null;
  pending: number;
  alternatives: {
    operationId: string;
    source: string;
    incarnation: string;
    sequence: number;
    payloadHash: string;
    state: 'retained' | 'concurrent' | 'superseded';
  }[];
};
export type RotatedTlsKey = { generation: number; spkiSha256: string };
export type TlsMode = 'off' | 'manual' | 'production' | 'staging';
type TlsError =
  | 'accountNotValid'
  | 'ambiguousOrder'
  | 'badCSR'
  | 'bindingOrStorage'
  | 'caa'
  | 'connection'
  | 'dns'
  | 'incorrectResponse'
  | 'invalidChain'
  | 'invalidResponse'
  | 'rateLimited'
  | 'rejectedIdentifier'
  | 'server'
  | 'transport'
  | 'unauthorized'
  | 'userActionRequired'
  | 'challengeBind'
  | 'bind'
  | 'drain'
  | 'material'
  | 'link';
export type TlsStatus = {
  nodes?: {
    node: string;
    pairing?: { id: string; state: string };
    lastExchange?: number;
    linkReady?: boolean;
    error?: string;
    inventory?: Pick<
      TlsStatus,
      'active' | 'pending' | 'rotation' | 'leaf' | 'delivery'
    >;
  }[];
  schedule?: {
    state: 'idle' | 'scheduled' | 'retry' | 'paused';
    nextRenewal: number | null;
    nextAttempt: number | null;
    caRetryAt: number | null;
    lastSuccess: number | null;
    lastError: TlsError | null;
    uncertainOrderRetries: number;
  } | null;
  role: 'home';
  mode: TlsMode;
  state:
    | TlsMode
    | 'revoked'
    | 'waitingForPairing'
    | 'expired'
    | 'rateLimited'
    | 'paused'
    | 'renewalFailed'
    | 'noHomeKey'
    | 'waitingForIssuance'
    | 'renewalDue'
    | 'waitingForListener'
    | 'homeDeliveryPending'
    | 'ready';
  name: string | null;
  lan: 'off' | 'ready' | 'waiting';
  node: string | null;
  pairing: { id: string; state: string } | null;
  link: { ready: boolean; lastExchange: number | null };
  listener: { ready: boolean; issue: number | null };
  active: RotatedTlsKey | null;
  pending: RotatedTlsKey | null;
  rotation: 'none' | 'staged' | 'delivering' | 'applied';
  leaf: {
    issue: number;
    issuer: string;
    serial: string;
    notBefore: number;
    expires: number;
    fallbackRenewal: number;
  } | null;
  delivery: 'none' | 'pending' | 'acknowledged';
  nextRenewal: number | null;
  nextAttempt: number | null;
  caRetryAt: number | null;
  uncertainOrderRetries: number;
  lastSuccess: number | null;
  lastError: TlsError | null;
  help: string | null;
};

export type SettingApply = 'live' | 'restart' | 'unused';
export type SettingSource = 'defaults' | 'config' | 'env';
export type SettingValue = string | number | boolean | readonly string[];
type SettingMeta = {
  key: string;
  apply: SettingApply;
  section: string;
  description: string;
  env: string;
  source: SettingSource;
  savedSource: SettingSource;
  unit?: string;
  min?: number;
  max?: number;
  allowed?: readonly string[];
};
type VisibleSetting<T extends string, V extends SettingValue> = {
  type: T;
  secret: false;
  value: V;
  savedValue: V;
};
export type Setting =
  & SettingMeta
  & (
    | VisibleSetting<'string', string>
    | VisibleSetting<'int', number>
    | VisibleSetting<'bool', boolean>
    | VisibleSetting<'list', readonly string[]>
    | {
      type: 'string';
      secret: true;
      value: null;
      savedValue: null;
      isSet: boolean;
    }
  );
export type SettingsView = {
  settings: Setting[];
  revision: string;
  pendingRestart: string[];
  restartRequired: boolean;
  lastReloadError: { ok: false; atMs: number; problems: string[] } | null;
};
export type ConfigPatch = {
  expectedRevision: string;
  changes: Record<string, SettingValue | null>;
};
export type AdminWarning = {
  id: 'media_cache_unlimited';
  fingerprint: string;
  message: string;
  settings: string[];
};

export type UserSummary = SessionUser & {
  deactivated: boolean;
  isAdmin: boolean;
  deviceCount: number;
  sessionCount: number;
};
export type Device = {
  deviceId: string;
  displayName: string | null;
  sessionCount: number;
};
export type UserDetails = UserSummary & { devices: Device[] };
export type UsersQuery = {
  search?: string;
  includeDeactivated?: boolean;
  limit?: number;
  offset?: number;
};
export type UsersPage = {
  users: UserSummary[];
  offset: number;
  limit: number;
  total: number;
};
export type CreateUser = {
  username: string;
  password: string;
  displayName?: string;
};
export type ResetPassword = { password: string; logoutDevices?: boolean };

type Usage = { files: number; bytes: number };
export type Storage = {
  store: Usage;
  media: { local: Usage; remote: Usage; thumbnail: Usage };
  filesystem: {
    totalBytes: number;
    freeBytes: number;
    availableBytes: number;
  } | null;
  cache: {
    maxbytes: number;
    remote: { maxbytes: number };
    thumbnail: { maxbytes: number };
  };
};
export type LogEntry = {
  seq: number;
  atMs: number;
  level: 'info' | 'warn' | 'error';
  source: 'admin-auth' | 'config' | 'server';
  message: string;
};
export type LogPage = {
  entries: LogEntry[];
  nextAfter: number;
  droppedBefore: number | null;
};

export type BackupRole = 'home' | 'facade';
export type BackupKitChecklist = {
  format: 1;
  installationId: string;
  role: BackupRole;
  recipient: string;
  recipientFingerprint: string;
  writerKeyId: string;
  writerPublicKeyB64: string;
  createdAt: string;
};
export type BackupEncryptedChallenge = {
  nonce: string;
  ciphertextB64: string;
  recipient: string;
};
export type BackupKitChallenge = {
  challengeId: string;
  encryptedChallenge: BackupEncryptedChallenge;
  checklist: BackupKitChecklist;
};
export type BackupRecoveryKit = BackupKitChecklist & { identity: string };
export type BackupRecoveryPreview = {
  pointId: string;
  role: BackupRole;
  cutAt: string;
  lossWindowMs: number;
  itemCount: number;
  totalBytes: number;
  counts: { rooms: number; accounts: number; media: number };
  configCategories: string[];
  externalDependencies: string[];
  includesManagedHttpsKeys: boolean;
};
export type BackupRetiredRecoveryEpoch = {
  epoch: number;
  recipient: string;
  recipientFingerprint: string;
  writerKeyId: string;
  writerPublicKeyB64: string;
  retiredAt: string;
};
export type BackupKitAnchor = {
  installationId: string;
  role: BackupRole;
  recipient: string;
  recipientFingerprint: string;
  writerKeyId: string;
  writerPublicKeyB64: string;
  epoch: number;
  createdAt: string;
  challengeVerifiedAt: string | null;
  status:
    | 'unconfigured'
    | 'pending_challenge'
    | 'active'
    | 'not_protected_after_restore';
  retiredEpochs: BackupRetiredRecoveryEpoch[];
};

export type BackupScheduleRule =
  | { kind: 'interval'; intervalMinutes: number }
  | { kind: 'daily'; hour: number; minute: number }
  | {
    kind: 'weekly';
    weekday: 0 | 1 | 2 | 3 | 4 | 5 | 6;
    hour: number;
    minute: number;
  };
export type BackupDestinationSchedule = {
  rule: BackupScheduleRule;
  timeZone: string;
  enabled: boolean;
};
export type BackupRetentionPolicy = {
  recent: number;
  hourly: number;
  daily: number;
  weekly: number;
  monthly: number;
  timeZone: string;
  budgetBytes?: number | null;
};
export type BackupLocalTarget = {
  kind: 'local' | 'smb' | 'nfs';
  root: string;
  expectedDev: number | null;
  mountLabel?: string;
  sameMachineWarning: boolean;
};
export type B2Credentials = {
  applicationKeyId: string;
  applicationKey: string;
};
export type B2Buckets = {
  endpoint: string;
  region: string;
  buckets: string[];
  namePrefix: string;
};
export type BackupS3Config = {
  id?: string;
  endpoint: string;
  bucket: string;
  region: string;
  prefix?: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  pathStyle?: boolean;
};
export type BackupWebDavConfig = {
  id?: string;
  baseUrl: string;
  username?: string;
  password?: string;
  bearerToken?: string;
};
export type BackupSftpConfig = {
  id?: string;
  host: string;
  port?: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  hostKeySha256: string;
  rootPath: string;
  connectTimeoutMs?: number;
  operationTimeoutMs?: number;
};
export type BackupDestinationTarget =
  | BackupLocalTarget
  | { kind: 's3'; config: BackupS3Config }
  | { kind: 'webdav'; config: BackupWebDavConfig }
  | { kind: 'sftp'; config: BackupSftpConfig };
export type RedactedBackupDestinationTarget =
  | BackupLocalTarget
  | {
    kind: 's3';
    config: Omit<BackupS3Config, 'secretAccessKey' | 'sessionToken'>;
  }
  | {
    kind: 'webdav';
    config: Omit<BackupWebDavConfig, 'password' | 'bearerToken'>;
  }
  | {
    kind: 'sftp';
    config: Omit<
      BackupSftpConfig,
      'password' | 'privateKey' | 'passphrase'
    >;
  };
export type BackupPublicationReceipt = {
  pointId: string;
  sequence: number;
  cutAt: string;
  publishedAt: string;
  manifestObjectId: string;
  inventoryRootId: string;
  bytesSent: number;
  uploadedObjects: number;
  reusedObjects: number;
};
export type BackupDestinationRuntime = {
  nextDueAt: string | null;
  consecutiveFailures: number;
  backoffUntil: string | null;
  lastAttemptAt: string | null;
  lastProtectedCutAt: string | null;
  lastProtectedPointId: string | null;
  lastScrubAt: string | null;
  lastScrubOk: boolean | null;
  lastDrillAt: string | null;
  lastDrillOk: boolean | null;
  lastError: string | null;
  lastErrorRetryable: boolean | null;
  lastRemedy: string | null;
  lastReceipt: BackupPublicationReceipt | null;
  sequence: number;
  manualRequested: boolean;
  space: {
    uniqueBytes: number;
    sharedBytes: number;
    totalBytes: number;
    reclaimableBytes: number;
    budgetBytes: number | null;
  };
};
export type BackupDestination = {
  id: string;
  name: string;
  enabled: boolean;
  paused: boolean;
  createdAt: string;
  target: RedactedBackupDestinationTarget;
  schedule: BackupDestinationSchedule;
  retention: BackupRetentionPolicy;
  runtime: BackupDestinationRuntime;
  lastProtectedCutAge: string | null;
  warning: 'Only on this machine' | null;
};
export type BackupCatalogPoint = {
  pointId: string;
  destinationId: string;
  sequence: number;
  cutAt: string;
  publishedAt: string;
  epoch: number;
  kind: 'automatic' | 'manual' | 'maintenance';
  label?: string;
  maintenanceLinkId?: string;
  counts: { rooms: number; accounts: number; media: number };
  configCategories: string[];
  uniqueBytes: number;
  sharedBytes: number;
  totalBytes: number;
  pinned: boolean;
  storageCheckedAt: string | null;
  restoreTestedAt: string | null;
};
export type BackupJobPhase =
  | 'preparing'
  | 'reading_changes'
  | 'sending'
  | 'checking'
  | 'published'
  | 'interrupted'
  | 'failed';
export type BackupJobStatus = {
  destinationId: string;
  runId: string;
  trigger: 'automatic' | 'manual' | 'maintenance';
  phase: BackupJobPhase;
  cutAt: string | null;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  bytesSent: number;
  uploadedObjects: number;
  reusedObjects: number;
  retries: number;
  lastError: string | null;
};
export type BackupNotificationChannel =
  | { id: string; kind: 'admin' }
  | { id: string; kind: 'matrix'; roomId: string }
  | { id: string; kind: 'webhook'; url: string; bearerToken?: string }
  | {
    id: string;
    kind: 'ntfy';
    url: string;
    topic?: string;
    bearerToken?: string;
  };
export type RedactedBackupNotificationChannel =
  | Extract<BackupNotificationChannel, { kind: 'admin' | 'matrix' }>
  | Omit<Extract<BackupNotificationChannel, { kind: 'webhook' }>, 'bearerToken'>
  | Omit<Extract<BackupNotificationChannel, { kind: 'ntfy' }>, 'bearerToken'>;
export type BackupHeartbeat = { url: string; bearerToken?: string };
export type BackupNotificationDelivery = {
  channelId: string;
  kind: BackupNotificationChannel['kind'];
  ok: boolean;
  status?: number;
  error?: string;
  attemptedAt: string;
};
export type BackupNotificationsInput = {
  channels?: BackupNotificationChannel[];
  heartbeat?: BackupHeartbeat | null;
  staleAfterMs?: number;
};
export type BackupStatus = {
  format: 1;
  includeManagedHttpsKeys: boolean;
  anchor: BackupKitAnchor | null;
  destinations: BackupDestination[];
  catalog: BackupCatalogPoint[];
  notifications: {
    channels: RedactedBackupNotificationChannel[];
    heartbeat: Omit<BackupHeartbeat, 'bearerToken'> | null;
    staleAfterMs: number;
  };
  jobs: BackupJobStatus[];
  recentNotificationDeliveries: BackupNotificationDelivery[];
};
export type BackupAddDestination = {
  id?: string;
  verifyWriter?: true;
  name: string;
  target: BackupDestinationTarget;
  schedule: BackupDestinationSchedule;
  retention: BackupRetentionPolicy;
  enabled?: boolean;
};
export type BackupUpdateDestination = Partial<
  Pick<
    BackupAddDestination,
    'name' | 'enabled' | 'target' | 'schedule' | 'retention' | 'verifyWriter'
  >
>;
export type BackupRunOptions = {
  kind?: 'manual' | 'maintenance';
  label?: string;
  maintenanceLinkId?: string;
};
export type BackupCapabilityReport = {
  mode: 'read_only' | 'writer';
  ok: boolean;
  checks: Record<string, boolean>;
  detail?: string;
};
export type BackupScrubResult = {
  pointId: string;
  ok: boolean;
  level: 'uploaded' | 'storage_checked';
  checkedObjects: number;
  checkedBytes: number;
  failures: { objectId?: string; reason: string }[];
};
export type BackupManifestObject = {
  path: string;
  scope: string;
  encoding: 'age-x25519';
  objectId: string;
  plaintextSha256: string;
  plaintextBytes: number;
  ciphertextSha256: string;
  ciphertextBytes: number;
};
export type BackupEncryptedManifest = {
  format: 1;
  repositoryId: string;
  role: BackupRole;
  pointId: string;
  sequence: number;
  cutAt: string;
  recipient: string;
  objects: BackupManifestObject[];
};
export type BackupDrillResult = {
  pointId: string;
  ok: boolean;
  level: 'uploaded' | 'restore_tested';
  verifiedObjects: number;
  verifiedPlaintextBytes: number;
  manifest?: BackupEncryptedManifest;
  failures: { objectId?: string; path?: string; reason: string }[];
};
export type BackupRetentionPreview = {
  retiring: {
    id: string;
    action: 'expire' | 'thin_budget';
    reclaimableUniqueBytes: number;
  }[];
  keepingCount: number;
  budgetExceeded: boolean;
  shortfallBytes: number;
};
export type BackupPointsResponse = {
  points: BackupCatalogPoint[];
  retentionPreview: BackupRetentionPreview;
};
export type BackupPointComparison = {
  cutAtDeltaMs: number;
  roomsDelta: number;
  accountsDelta: number;
  mediaDelta: number;
  addedConfigCategories: string[];
  removedConfigCategories: string[];
  uniqueBytesDelta: number;
  sharedBytesDelta: number;
  totalBytesDelta: number;
};

type Route<Response, Input = Record<never, never>> = {
  response: Response;
  input: Input;
};
type Named = { params: { name: string } };
type User = { params: { userId: string } };
type Destination = { params: { destination: string } };
type BackupDestinationById = { params: { id: string } };
type BackupPointById = BackupDestinationById & {
  params: { id: string; pointId: string };
};
type EmptyBody = { body: Record<never, never> };
type Result<T> = { result: T };

/** Paths are relative to /api/v1. /events has its own WebSocket transport. */
export type AdminRoutes = {
  'GET /discovery': Route<Discovery>;
  'GET /session': Route<SessionView>;
  'POST /session': Route<SignInResponse, { body: SignInRequest }>;
  'DELETE /session': Route<void>;
  'GET /sessions': Route<{ sessions: AdminSession[] }>;
  'DELETE /sessions/:id': Route<void, { params: { id: string } }>;
  'GET /events': Route<AdminEventFrame>;
  'GET /status': Route<{ status: ServerStatus }>;
  'GET /rooms': Route<{ rooms: Room[] }, { query?: { purgeable?: boolean } }>;
  'POST /rooms/:roomId/drop': Route<
    Result<RoomDrop>,
    { params: { roomId: string } }
  >;
  'POST /rooms/purge': Route<
    Result<RoomPurge[]>,
    { body?: { olderThanMs?: number | null } }
  >;
  'GET /reports': Route<ReportsPage, { query?: ReportsQuery }>;
  'POST /reports/:id/resolve': Route<
    { report: Report },
    { params: { id: number }; body: { resolution?: string } }
  >;
  'GET /federation/blocks': Route<{ blocks: FederationBlock[] }>;
  'POST /federation/blocks': Route<
    { block: FederationBlock },
    { body: { pattern: string; note?: string | null } }
  >;
  'DELETE /federation/blocks/:pattern': Route<
    Result<boolean>,
    { params: { pattern: string } }
  >;
  'GET /federation/peers': Route<{ peers: FederationPeer[] }>;
  'POST /federation/peers': Route<{ peer: FederationPeer }, { body: SavePeer }>;
  'DELETE /federation/peers/:name': Route<Result<boolean>, Named>;
  'GET /federation/pending': Route<{ pending: PendingPeer[] }>;
  'POST /federation/pending/:name/approve': Route<
    Result<null>,
    Named & { body?: PeerAddress }
  >;
  'POST /federation/pending/:name/reject': Route<
    Result<null>,
    Named & { body?: { block?: boolean } }
  >;
  'GET /federation/keys': Route<FederationKeys, { query?: { name?: string } }>;
  'POST /federation/keys/:name/forget': Route<Result<null>, Named>;
  'POST /federation/keys/:name/accept': Route<Result<boolean>, Named>;
  'GET /federation/outbox': Route<
    { outbox: FederationOutbox },
    { query?: { destination?: string } }
  >;
  'POST /federation/outbox/:destination/retry': Route<
    Result<null>,
    Destination
  >;
  'POST /federation/outbox/:destination/prune': Route<
    Result<number>,
    Destination
  >;
  'GET /setup/status': Route<SetupStatus>;
  'POST /setup/home': Route<
    { ok: true; role: 'home'; adminPort: number; adminBind: string },
    { body: HomeSetupFields }
  >;
  'POST /setup/restore/b2/buckets': Route<
    B2Buckets,
    {
      body: B2Credentials;
      headers: { 'X-Communico-Recovery-Code': string };
    }
  >;
  'POST /setup/restore/inspect': Route<
    SetupRestoreInspection,
    {
      body: SetupRestoreInspectFields;
      headers: { 'X-Communico-Recovery-Code': string };
    }
  >;
  'POST /setup/restore/apply': Route<
    SetupRestoreResult,
    {
      body: SetupRestoreApplyFields;
      headers: { 'X-Communico-Recovery-Code': string };
    }
  >;
  'POST /setup/facade/prepare': Route<
    { ok: true; facadeCode: string; nodeId: string; facadePin: string },
    { body: FacadeSetupFields }
  >;
  'POST /setup/facade/complete': Route<
    { ok: true; role: 'facade'; message: string },
    { body: { homeCode: string } }
  >;
  'GET /facade/status': Route<{ facade: FacadePairing[] }>;
  'POST /facade/pair': Route<
    FacadePairReply,
    { body: { facadeCode: string } }
  >;
  'GET /facade/replication': Route<
    { replication: ReplicationProgress },
    { query?: { scopes?: string } }
  >;
  'GET /facade/conflicts': Route<
    { conflicts: Conflicts },
    { query: ConflictSelector }
  >;
  'POST /facade/revoke': Route<
    Result<{ id: string; revision: number }>,
    { body: { pairing: string } }
  >;
  'GET /facade/tls/status': Route<{ tls: TlsStatus }>;
  'POST /facade/tls/rotate': Route<Result<RotatedTlsKey>>;
  'GET /config': Route<SettingsView>;
  'PATCH /config': Route<SettingsView, { body: ConfigPatch }>;
  'POST /config/reload': Route<SettingsView>;
  'GET /warnings': Route<{ warnings: AdminWarning[] }>;
  'POST /warnings/:id/dismiss': Route<void, { params: { id: string } }>;
  'GET /users': Route<UsersPage, { query?: UsersQuery }>;
  'POST /users': Route<{ user: UserDetails }, { body: CreateUser }>;
  'GET /users/:userId': Route<{ user: UserDetails }, User>;
  'POST /users/:userId/password': Route<void, User & { body: ResetPassword }>;
  'POST /users/:userId/deactivate': Route<
    void,
    User & { body?: { erase?: boolean } }
  >;
  'GET /users/:userId/devices': Route<{ devices: Device[] }, User>;
  'DELETE /users/:userId/devices/:deviceId': Route<
    void,
    { params: { userId: string; deviceId: string } }
  >;
  'GET /backups/status': Route<BackupStatus>;
  'POST /backups/b2/buckets': Route<B2Buckets, { body: B2Credentials }>;
  'PUT /backups/options': Route<
    { includeManagedHttpsKeys: boolean },
    { body: { includeManagedHttpsKeys: boolean } }
  >;
  'POST /backups/kit/challenge': Route<
    BackupKitChallenge,
    { body: { recipient: string } }
  >;
  'POST /backups/kit/rotate': Route<
    BackupKitChallenge,
    { body: { recipient: string } }
  >;
  'POST /backups/kit/confirm': Route<
    Result<null>,
    { body: { challengeId: string; response: string } }
  >;
  'GET /backups/kit/checklist': Route<{
    checklist: BackupKitChecklist | null;
  }>;
  'POST /backups/destinations': Route<
    { destination: BackupDestination },
    { body: BackupAddDestination }
  >;
  'PATCH /backups/destinations/:id': Route<
    { destination: BackupDestination },
    BackupDestinationById & { body: BackupUpdateDestination }
  >;
  'DELETE /backups/destinations/:id': Route<
    void,
    BackupDestinationById & Partial<EmptyBody>
  >;
  'POST /backups/destinations/:id/test-readonly': Route<
    { report: BackupCapabilityReport },
    BackupDestinationById & EmptyBody
  >;
  'POST /backups/destinations/:id/test-writer': Route<
    { report: BackupCapabilityReport },
    BackupDestinationById & EmptyBody
  >;
  'POST /backups/destinations/:id/run': Route<
    { job: BackupJobStatus },
    BackupDestinationById & { body: BackupRunOptions }
  >;
  'POST /backups/destinations/:id/pause': Route<
    Result<null>,
    BackupDestinationById & EmptyBody
  >;
  'POST /backups/destinations/:id/resume': Route<
    Result<null>,
    BackupDestinationById & EmptyBody
  >;
  'POST /backups/destinations/:id/cancel': Route<
    { cancelled: boolean },
    BackupDestinationById & EmptyBody
  >;
  'POST /backups/destinations/:id/scrub': Route<
    { scrub: BackupScrubResult },
    BackupDestinationById & { body: { pointId?: string } }
  >;
  'POST /backups/destinations/:id/drill': Route<
    { drill: BackupDrillResult },
    BackupDestinationById & { body: { pointId: string; kit: string } }
  >;
  'POST /backups/destinations/:id/erase': Route<
    Result<null>,
    BackupDestinationById & { body: { confirmId: string } }
  >;
  'GET /backups/destinations/:id/points': Route<
    BackupPointsResponse,
    BackupDestinationById
  >;
  'POST /backups/destinations/:id/compare': Route<
    { comparison: BackupPointComparison },
    BackupDestinationById & { body: { olderId: string; newerId: string } }
  >;
  'POST /backups/destinations/:id/points/:pointId/pin': Route<
    Result<null>,
    BackupPointById & EmptyBody
  >;
  'POST /backups/destinations/:id/points/:pointId/unpin': Route<
    Result<null>,
    BackupPointById & EmptyBody
  >;
  'PUT /backups/notifications': Route<
    Result<null>,
    { body: BackupNotificationsInput }
  >;
  'POST /backups/notifications/test': Route<
    { deliveries: BackupNotificationDelivery[] },
    { body: { destinationId: string } }
  >;
  'GET /storage': Route<{ storage: Storage }>;
  'GET /logs': Route<LogPage, { query?: { after?: number; limit?: number } }>;
};

export type SetupStatus =
  | { setupRequired: false }
  | {
    setupRequired: true;
    defaultRole: 'home' | 'facade';
    listenPort: number;
    adminPort: number;
    adminBind?: string;
    disk: { freeBytes: number; suggestedGiB: number; tiersGiB: number[] };
  };

export type HomeSetupFields = {
  serverName: string;
  publicUrl: string;
  username: string;
  displayName?: string;
  password: string;
  mediaCacheBytes: number;
  adminBind: string;
  adminPort: number;
  allowUnencryptedCreation: boolean;
  federationEnabled: boolean;
};

export type SetupRestoreInspectFields = {
  target: BackupDestinationTarget;
  kit: BackupRecoveryKit;
  pointId?: string;
};

export type SetupRestoreApplyFields =
  & SetupRestoreInspectFields
  & Omit<HomeSetupFields, 'username' | 'displayName' | 'password'>
  & {
    replace: true;
    oldServerFenced: true;
    restoreManagedHttpsKeys?: boolean;
    adminUsers?: string[];
  };

export type SetupRestoreInspection = {
  preview: BackupRecoveryPreview;
  availablePoints: string[];
  storeDir: string;
};

export type SetupRestoreResult = {
  role: 'home';
  serverName: string;
  adminPort: number;
  pointId: string;
  restoredManagedHttpsKeys: boolean;
  reportPath: string;
};

export type FacadeSetupFields = {
  serverName: string;
  nodeId: string;
  url: string;
  linkPort: number;
  acme: 'production' | 'staging' | 'off';
};

export type FacadePairReply = {
  ok: true;
  id: string;
  node: string;
  homeCode: string;
  restartRequired: boolean;
};
