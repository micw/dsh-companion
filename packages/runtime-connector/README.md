# DSH Companion runtime connector

Opt-in outbound connector for existing managed DSH sessions. The managed Settings integration uses this package's `/library` export from the DSH-owned [Remote Access service](../remote-access/README.md); it reads the token from DSH Credentials in process. The standalone CLI below is only a development bootstrap, not the managed user setup. DSH owns sessions, queue, history and permissions. The gateway carries opaque operation/event frames and does not understand turns or tools.

## Build and configuration

Use Node.js 24.22.3 (24.x) or 26.13.1+ and pnpm 11.28.5 from the product root:

```sh
pnpm run build:remote
pnpm run test:remote
```

Explicit environment is required:

- `DSH_CONNECTOR_STATE_FILE`: private supervisor rendezvous JSON for exactly one existing runtime.
- `DSH_CONNECTOR_GATEWAY_URL`: gateway HTTPS base URL, for example `https://gateway.example.com/dsh`.
- `DSH_CONNECTOR_TOKEN_FILE`: private file containing the shared static gateway token.
- `DSH_CONNECTOR_RUNTIME_ID`: stable configured runtime ID.
- `DSH_CONNECTOR_NAME`: display name.

Run `node packages/runtime-connector/lib/connector.mjs` only when connecting that runtime has been authorized. Installing or building the package never enables it. No production connection is configured by default.

The connector validates the loopback supervisor authority, checks its instance ownership, privately exchanges its bootstrap URL for a DSH cookie, and renews a lifecycle lease. Gateway disconnection does not stop DSH. The supervisor can opt into owning the connector process through its `remoteConnector` configuration; this is not automatically added to existing Companion activation. Reboot startup is deferred.

## MVP operations and constraints

The adapter permits session listing, attaching an existing session, loading older history, sending text, stopping a turn, and deciding an exact currently pending one-shot approval. No arbitrary RPC, provider settings, filesystem endpoint, new session creation, uploads, or runtime control is exposed. Channels are scoped to one authenticated browser connection and released on disconnect. No mutations are automatically retried.

The initial adapter bundles the platform-neutral existing Companion client facade. It does not require VS Code APIs, but this source reuse is a deliberate coupling: its complete source closure must be included in runtime identity. The mobile MVP omits Companion provider-settings Remote mounts; account widgets are not part of the remote surface. Local canonical DSH client modules are loaded from the selected runtime, not from the gateway. Future extraction of a smaller shared client is preferable to maintaining a duplicate DSH state engine.

Optional attention frames are derived only for sessions currently attached through the connector. A closed browser releases its attachment, so notifications are not yet a global monitor for every session. Gateway-side ntfy is disabled unless configured. Historical turn ends are not exported as new notifications; gateway deduplicates repeated live attention events. Never transmit ephemeral approval credentials in notifications.

Prompt success means DSH accepted the request, not that a model turn completed. If transport fails after admission, the result is indeterminate: inspect canonical history before explicitly resubmitting. The MVP does not promise exactly-once admission across reconnects. Approval tokens are ephemeral live client references, not persisted authorizations. A stale approval returns `accepted: false`.

## Validation

Tests cover payload validation, client/channel ownership, failed browser initialization recovery, bounded late cleanup, outbound transport, and gateway-to-adapter end-to-end behavior with keyless fixtures. An optional isolated packaged-runtime smoke is available via `node scripts/smoke-remote-runtime.mjs --payload <payload>`; it must only use temporary data and an explicit payload, never discover the active production runtime.
