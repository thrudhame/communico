// Matrix client/server checklist dependencies, in version order. These are
// requirements, not admission rules. Removing a facade rule or a Pathfinder
// endpoint must not remove the requirement with it. See MATRIX-VERSIONS.md for
// the behavioral checks (including changes that do not introduce a new URL).
export const versionRoutes = [
  // v1.1
  `
GET /.well-known/matrix/client
GET v3/account/3pid
POST v3/account/deactivate
POST v3/account/password
GET v3/account/whoami
GET v3/admin/whois/{userId}
GET v3/capabilities
POST v3/createRoom
POST v3/delete_devices
GET v3/devices
DELETE,GET,PUT v3/devices/{deviceId}
GET,PUT v3/directory/list/room/{roomId}
DELETE,GET,PUT v3/directory/room/{roomAlias}
GET v3/events?room_id=x
POST v3/join/{roomIdOrAlias}
GET v3/joined_rooms
GET v3/keys/changes
POST v3/keys/claim
POST v3/keys/device_signing/upload
POST v3/keys/query
POST v3/keys/signatures/upload
POST v3/keys/upload
POST v3/knock/{roomIdOrAlias}
GET,POST v3/login
POST v3/logout
POST v3/logout/all
GET v3/notifications
GET,PUT v3/presence/{userId}/status
GET v3/profile/{userId}
GET,PUT v3/profile/{userId}/avatar_url
GET,PUT v3/profile/{userId}/displayname
GET,POST v3/publicRooms
GET v3/pushers
POST v3/pushers/set
GET v3/pushrules/
GET v3/pushrules/global/
DELETE,GET,PUT v3/pushrules/global/{kind}/{ruleId}
GET,PUT v3/pushrules/global/{kind}/{ruleId}/actions
GET,PUT v3/pushrules/global/{kind}/{ruleId}/enabled
POST v3/register
GET v3/register/available
DELETE,GET,PUT v3/room_keys/keys
DELETE,GET,PUT v3/room_keys/keys/{roomId}
DELETE,GET,PUT v3/room_keys/keys/{roomId}/{sessionId}
GET,POST v3/room_keys/version
DELETE,GET,PUT v3/room_keys/version/{version}
GET v3/rooms/{roomId}/aliases
POST v3/rooms/{roomId}/ban
GET v3/rooms/{roomId}/context/{eventId}
GET v3/rooms/{roomId}/event/{eventId}
POST v3/rooms/{roomId}/forget
GET v3/rooms/{roomId}/initialSync
POST v3/rooms/{roomId}/invite
POST v3/rooms/{roomId}/join
GET v3/rooms/{roomId}/joined_members
POST v3/rooms/{roomId}/kick
POST v3/rooms/{roomId}/leave
GET v3/rooms/{roomId}/members
GET v3/rooms/{roomId}/messages
POST v3/rooms/{roomId}/read_markers
POST v3/rooms/{roomId}/receipt/{receiptType}/{eventId}
PUT v3/rooms/{roomId}/redact/{eventId}/{txnId}
POST v3/rooms/{roomId}/report/{eventId}
PUT v3/rooms/{roomId}/send/{eventType}/{txnId}
GET v3/rooms/{roomId}/state
GET,PUT v3/rooms/{roomId}/state/{eventType}/{stateKey}
PUT v3/rooms/{roomId}/typing/{userId}
POST v3/rooms/{roomId}/unban
POST v3/rooms/{roomId}/upgrade
POST v3/search
PUT v3/sendToDevice/{eventType}/{txnId}
GET v3/sync
GET v3/thirdparty/location
GET v3/thirdparty/location/{protocol}
GET v3/thirdparty/protocol/{protocol}
GET v3/thirdparty/protocols
GET v3/thirdparty/user
GET v3/thirdparty/user/{protocol}
GET,PUT v3/user/{userId}/account_data/{type}
POST v3/user/{userId}/filter
GET v3/user/{userId}/filter/{filterId}
POST v3/user/{userId}/openid/request_token
GET,PUT v3/user/{userId}/rooms/{roomId}/account_data/{type}
GET v3/user/{userId}/rooms/{roomId}/tags
DELETE,PUT v3/user/{userId}/rooms/{roomId}/tags/{tag}
POST v3/user_directory/search
GET v3/voip/turnServer
GET versions
GET /_matrix/media/v3/config
GET /_matrix/media/v3/download/{serverName}/{mediaId}
GET /_matrix/media/v3/download/{serverName}/{mediaId}/{fileName}
GET /_matrix/media/v3/preview_url
GET /_matrix/media/v3/thumbnail/{serverName}/{mediaId}
POST /_matrix/media/v3/upload
`,
  // v1.2
  `
GET v1/rooms/{roomId}/hierarchy
`,
  // v1.3
  `
GET v1/rooms/{roomId}/relations/{eventId}
GET v1/rooms/{roomId}/relations/{eventId}/{relType}
GET v1/rooms/{roomId}/relations/{eventId}/{relType}/{eventType}
POST v3/refresh
`,
  // v1.4
  `
GET v1/rooms/{roomId}/threads
`,
  // v1.5
  `
POST v3/keys/upload
GET v3/pushrules/
`,
  // v1.6
  `
GET v1/rooms/{roomId}/timestamp_to_event
`,
  // v1.7
  `
POST v1/login/get_token
POST /_matrix/media/v1/create
PUT /_matrix/media/v3/upload/{serverName}/{mediaId}
`,
  // v1.8
  `
POST v3/publicRooms
POST v3/rooms/{roomId}/report/{eventId}
`,
  // v1.9
  `
POST v3/keys/claim
POST v3/rooms/{roomId}/receipt/{receiptType}/{eventId}
`,
  // v1.10
  `
GET /.well-known/matrix/support
POST v3/account/deactivate
`,
  // v1.11
  `
GET v1/media/config
GET v1/media/download/{serverName}/{mediaId}
GET v1/media/download/{serverName}/{mediaId}/{fileName}
GET v1/media/preview_url
GET v1/media/thumbnail/{serverName}/{mediaId}
GET /_matrix/federation/v1/media/download/{mediaId}
GET /_matrix/federation/v1/media/thumbnail/{mediaId}
`,
  // v1.12
  `
POST v3/join/{roomIdOrAlias}
POST v3/knock/{roomIdOrAlias}
`,
  // v1.13
  `
POST v3/keys/claim
POST v3/pushers/set
POST v3/rooms/{roomId}/report
`,
  // v1.14
  `
POST v3/users/{userId}/report
`,
  // v1.15
  `
GET v1/room_summary/{roomIdOrAlias}
`,
  // v1.16
  `
GET v3/capabilities
POST v3/createRoom
DELETE,GET,PUT v3/profile/{userId}/{keyName}
GET v3/rooms/{roomId}/state/{eventType}/{stateKey}
POST v3/rooms/{roomId}/upgrade
GET v3/sync
`,
] as const;
