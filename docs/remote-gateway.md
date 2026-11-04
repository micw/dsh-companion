# Remote gateway MVP

DSH Companion's remote surface consists of a same-origin mobile PWA, a transport-oriented gateway, and an opt-in supervisor-managed runtime connector. DSH remains the sole authority for sessions, history, queue, tools and approvals. The gateway stores no session history and accepts no offline commands. One operator can use multiple online runtimes; the MVP uses one shared static token for all clients and connectors.

## Scope and deployment boundary

The examples use `https://gateway.example.com/dsh`; choose your own HTTPS endpoint and manage cluster configuration in your deployment repository. Gateway/PWA deployment is separate from explicitly enrolling any Companion runtime; no runtime connection is enabled automatically. `/dsh` redirects to `/dsh/`; assets, login, cookies, service-worker scope and WebSocket endpoints remain under that prefix. Do not strip the prefix at ingress.

The PWA supports existing-session selection, canonical transcript replay, live assistant output, text prompts, older history, Stop, and one-shot approvals. It retains unsent drafts in browser session storage and reports uncertain outcomes without automatic mutation replay. Model/effort selection and queue/steering actions are capability-gated on the connected runtime. No native client, attachments, session creation, offline runtime support, RAG, or multi-user management is included. Physical mobile installation remains a qualification step. Desktop navigation uses a runtime/session sidebar with a local title/directory filter; mobile navigation uses a dismissible hamburger overlay with focus management.

## Gateway deployment

See [container CI](remote-gateway-ci.md) for image publication. The container contains gateway and PWA only; it does not contain or start DSH. Use the published immutable image digest. Public GHCR visibility must be configured after initial package creation and verified anonymously.

Runtime configuration:

| Variable | Purpose |
|---|---|
| `DSH_GATEWAY_PUBLIC_URL` | Canonical external HTTPS origin plus prefix, `https://gateway.example.com/dsh` |
| `DSH_GATEWAY_TOKEN_FILE` | Read-only mounted file containing a random shared token, at least 32 bytes |
| `DSH_GATEWAY_TOKEN` | Alternative direct environment token; prefer the file |
| `DSH_GATEWAY_AUTH_STATE_FILE` | Optional absolute persistent file path, e.g. `/var/lib/dsh/auth/sessions.json`; use a dedicated writable directory on a persistent volume |
| `DSH_GATEWAY_BROWSER_SESSION_DAYS` | Browser login lifetime, integer 1–90 days; default 30, renewed by authenticated browser activity |
| `DSH_GATEWAY_HOST` | Internal listener, default `0.0.0.0` |
| `PORT` | Internal port, default `8080` |
| `DSH_GATEWAY_STATIC_DIR` | PWA assets, container default `/app/public` |
| `DSH_GATEWAY_RUNTIME_IDS` | Optional comma-separated runtime identity allowlist |
| `DSH_GATEWAY_NTFY_URL` | Optional canonical HTTPS URL identifying one protected topic |
| `DSH_GATEWAY_NTFY_TOKEN_FILE` | Optional separate ntfy publish credential file |

Production requires HTTPS as the configured public URL even when ingress terminates TLS and upstream HTTP is internal. Ingress must forward WebSocket upgrades and allow streaming traffic; health probes use `/dsh/health`. Forwarded Host/Origin substitutions are not used to weaken authentication. A public health endpoint reports no runtime identities. Production secrets are never build arguments or frontend variables.

## Authentication

Connector WSS uses the shared token in the Authorization header. Browser login submits the token via HTTPS POST, clears the input, and receives a bounded-lifetime HttpOnly Secure SameSite cookie scoped to the deployment prefix. Do not put the token in links or browser storage. Exact Origin checks protect browser WebSockets and login; logout additionally validates a CSRF value. Login attempts, connections, frame sizes, pending requests and buffers are bounded.

The `/dsh` prefix is routing and cookie scope, not isolation from other applications on the same browser origin. Applications served from `https://gateway.example.com` must be trusted; use a separate origin if they are not.

The token MVP can persist hashed opaque browser-session identifiers, CSRF values and bounded expiry metadata in an atomic `0600` state file under a dedicated `0700` directory. The raw token and cookie ID are not persisted. Restart uses the same token-generation fingerprint; rotation invalidates old logins. `/api/me` renews cookies only after its renewal threshold. Without the configured file, login remains process-local. This store supports one gateway process/replica, not concurrent writers. Mount persistent storage outside the immutable container root.

The PWA automatically recovers transport after a visible/online pause or socket loss, revalidates the cookie and restores only list/attach state. A confirmed 401/403 requests login; transient network/503 failures do not. Uncertain mutations remain unreplayed and drafts are retained, including an in-memory fallback when browser storage is denied.

A future user/Passkey/independent-runtime-credential proposal is recorded as an [idea, not current behavior](remote-identity-idea.md).

This intentionally simple model is not per-runtime credential isolation: anyone holding the shared token can authenticate as a client or claim an allowed runtime identity. Duplicate registrations are rejected, but a shared-token holder is a trusted operator. Rotate the token by changing deployment configuration and restarting the gateway; all browser sessions and connector connections are thereby invalidated. DSH work continues. Independent credentials, device revocation and pairing UI are deferred.

## Connector and supervisor

The managed connection is configured in **DSH: Settings → Remote**. Gateway URL and display name are editable, with the runtime hostname as the default name. A password field replaces the token without reading its saved value; leave it blank to retain the existing token. **Save** commits disabled/enabled intent, **Save / Connect** enables access, and **Disconnect** persists disabled intent. Dirty drafts must be saved or discarded before other actions; stale revisions and uncertain saves require reconciliation instead of blind retries.

The [runtime-owned Remote Access service](../packages/remote-access/README.md) stores nonsecret configuration through DSH Config Editor and the token through DSH Credentials under `DSH_COMPANION_REMOTE_GATEWAY_TOKEN`. It owns the in-process connector independently of VS Code. No token file, VS Code Secret Storage copy, gateway-token environment variable or secret broker is used for managed access. URL/token changes reconnect only the transport. A stable runtime UUID is persisted on first Save. Gateway failures retry automatically, and status becomes connected only after registration acknowledgement.

The supervisor supplies only the loopback runtime origin and canonical client-module path as nonsecret process metadata. Runtime lifetime owns the connection and stops it on shutdown. This in-process arrangement deliberately replaces the initial sidecar for managed access to avoid transferring DSH credentials across processes or treating the packaged SEA executable as a general Node launcher. A later isolated runtime-owned subprocess can preserve the same Credential Store authority. Startup after host reboot remains deferred.

The [standalone connector](../packages/runtime-connector/README.md) remains available for explicit development fixtures. Its file-based credential bootstrap is not the managed user configuration path. Its gateway connection is outbound; no public DSH or supervisor port is required.

For legacy standalone development fixtures only, the supervisor also accepts an explicit optional configuration:

```json
{
  "remoteConnector": {
    "command": "/path/to/node",
    "args": ["/path/to/remote-connector.mjs"],
    "cwd": "/private/runtime-directory",
    "environmentFile": "/private/remote-connector.env"
  }
}
```

This is an additional field in the existing supervisor configuration, not a complete supervisor document. The environment file supplies gateway URL, runtime ID/name and token-file path. The supervisor injects its own state-file path. Connector startup occurs after the DSH readiness state is published. Connector failure is isolated and retried; explicit runtime shutdown stops both process groups. Child output is not forwarded to runtime logs. Existing activation does not automatically add this field. Do not restart an active runtime merely to enable a test connection; enrollment is a later explicit operation. Startup after host reboot is deferred.

New runtime builds package the connector as `remote-connector.mjs`. Its source/dependency closure participates in immutable runtime identity. Gateway/PWA source changes are not runtime source inputs, though changing shared root dependencies/manifests currently affects the existing conservative runtime fingerprint. Runtime updates require the same care for active sessions as before.

## Routing and state

Gateway registration binds a connected socket to a runtime ID. Client requests have unique IDs; gateway-created correlation IDs prevent a connector from directing a response to another browser. Session channels are owned by the connector adapter. The gateway does not parse turns, tool activity or queue state; it carries bounded data and enforces connection authorization. The connector restricts operations to the supported mobile surface and never exposes a generic local HTTP or RPC tunnel.

A disconnected runtime fails pending requests and is removed from the online list. Lost responses after mutation may mean DSH accepted the request. Neither gateway nor client silently resends. Reconnect restores read-only state from DSH. On updated connectors, Stop reuses DshClient's tested Stop-and-clear behavior: cancel active work and remove the pending occurrences observed at Stop time, retiring their request aliases. New concurrent admissions may still arrive; partial failure is reported. Remove, text-only last-item Take back, queued-item Steer and direct Queue/Steer prompts are narrowly exposed, not generic RPC. Shared VS-Code/PWA queue helpers prevent stale echoes and committed requests from reappearing.

## ntfy

Notifications are optional and do not affect agent execution. The connector emits small attention events for live attached sessions; the gateway validates them, performs bounded in-memory deduplication, and publishes generic completion/failure/approval hints. Model summaries and approval tokens are not forwarded. The gateway constructs the authenticated PWA session link itself. Failures are best-effort, with no persistent queue or retry.

The initial connector observes attached sessions only, not every runtime session after the browser has disconnected. Global background notification monitoring is a deferred capability. A configured ntfy topic must be protected with ACLs; topic secrecy alone is insufficient. ntfy has separate authentication from the gateway and sees notification content and session-link metadata. Android self-hosted delivery uses its subscription foreground service.

## Development and validation

```sh
pnpm install --frozen-lockfile
pnpm run test:remote
node --test scripts/ci/gateway.test.mjs
```

The gateway/PWA/connector build is independent of a DSH source checkout; frozen install, typechecks and remote tests were also verified in a clean copy without the sibling checkout. Tests use isolated keyless fixtures and temporary supervisors, not the active Companion runtime. The explicit packaged-runtime smoke checks the actual canonical module, executable connector and gateway with temporary data. The optional `scripts/smoke-remote-browser.mjs` accepts explicit Playwright and Chromium paths and exercises the built PWA on a 390×844 mobile viewport against an isolated gateway/adapter fixture, including prompt, Stop, approval, reconnect/drafts, PNG manifest icons and service-worker control. It adds no implicit browser download or running server. The test deployment was additionally checked over public HTTPS for login, a live browser WebSocket, desktop/mobile sidebar behavior, scoped cookie flags, health, and scoped service-worker behavior. Provider-based prompt execution, physical Android behavior and new full VSIX packaging remain separate qualification work.
