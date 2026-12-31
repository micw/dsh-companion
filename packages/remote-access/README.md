# DSH Companion Remote Access

A DSH-owned Cordis plugin for opt-in outbound gateway access. DSH remains authoritative for sessions, execution, authorization, and history. The plugin never starts another Runtime or child process and does not depend on VS Code remaining open.

## Configuration and secrets

The persistent, volatile configuration contains `gatewayUrl` (default empty), `displayName` (default empty; hostname fallback), `runtimeId` (default empty; UUID minted on first Save), `enabled` (default false), and `revision` (default zero). Settings integration disables automatic generic configuration (`settings.configure({ auto: false })`); the Remote management surface is intended for the dedicated settings UI.

The fixed credential reference is `DSH_COMPANION_REMOTE_GATEWAY_TOKEN`. Token material is resolved internally from DSH Credentials only. It is never stored in plugin configuration, an ad hoc file, VS Code secrets, environment variables, snapshots, logs, or model context. Existing environment-supplied DSH credentials may be non-writable. Omitting the token preserves the existing credential. A failed configuration save attempts to restore the previous credential and reports a constant safe error if restoration fails. A restoration failure latches the snapshot state to `error`, even while disabled or after transport restarts. Disconnect remains available; further saves must explicitly replace the token. Only a successful token replacement and configuration commit clears the attention state.

Only canonical HTTPS gateway URLs or local HTTP URLs are accepted, without user information, query, or fragment. Display names are plain text of at most 120 characters. Tokens contain 32–512 non-whitespace characters.

## Remote protocol

Service: `companionRemoteAccess`; method: `manage`, exported through `@dsh-companion/remote-access/remote`.

Management requires an owner invocation, including for reads. Commands are strictly decoded:

- `{ kind: 'load' }`
- `{ kind: 'save', revision, enabled, gatewayUrl, displayName, token? }`
- `{ kind: 'disconnect', revision }`

Snapshots contain only `revision`, `enabled`, `gatewayUrl`, `displayName`, `runtimeId`, `tokenConfigured`, `tokenWritable`, and `state`. State is `disabled`, `waiting-runtime`, `connecting`, `connected`, `retrying`, or `error`. There is no Remote token getter. Mutations are serialized and stale revisions rejected. Disconnect disables transport without deleting credentials or changing the stable Runtime identity.

## Runtime lifecycle

The supervisor supplies the nonsecret `DSH_COMPANION_CLIENT_MODULE` absolute canonical session-client module and `DSH_COMPANION_RUNTIME_ORIGIN` loopback HTTP origin (`127.0.0.1`). The plugin verifies the supervisor origin against the bound DSH WebServer and collects `webserver/entry-url` contributions scoped to that server. It accepts only one unambiguous root launch URL with a single nonempty `token` parameter for that exact origin. The local cookie exchange and the lazy in-process adapter use `@dsh-companion/runtime-connector/library`. Neither the launch URL nor the cookie is sent to the gateway.

Startup does not wait for a connection. Missing supervisor metadata produces `waiting-runtime`; unavailable bootstrap retries with a 10-second attempt timeout and exponentially backed-off delays capped at 30 seconds. Generation checks and cancellation prevent obsolete attempts from installing a transport. Configuration and matching credential-reference updates replace only the gateway connection, never the DSH Runtime. Plugin disposal cancels bootstrap and stops transport. `connected` is reported after gateway registration acknowledgement, not merely socket opening.

## Development

Build with `tsc -p tsconfig.json && tsdown`. TypeScript runs in strict mode. The Typert build plugin emits host and Remote-client artifacts. Keyless tests exercise strict decoding, secret-free snapshots, identity preservation, stale/concurrent revisions, and credential rollback through the pure manager seam. No tests need a deployed gateway or live DSH connection.
