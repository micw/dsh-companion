# Node Client Object Runtime Patch Assessment

## Requirement

DSH Companion runs in a Node.js VS Code Extension Host and consumes DSH-owned Connection, Gateway, Remote, Session, queue, paging, projection, and recovery behavior without the Web presentation. DSH 0.3.0-rc.4 publishes Node-compatible `/client` entries and authenticated socket construction, but no complete product-shell assembly.

## Scope and reduction

Pinned to published `dsh-v0.3.0-rc.4`, commit `22a53e17f6b4c38096bfa655da76c46f2f9887b3`. Retain only `@deepseek-ai/dsh-api-client-runtime`, a small composition wrapper with the existing `DshWebClient.connect({ origin, cookie, signal })` API and public type re-exports. The earlier Gateway exports, custom `RemoteStreamMuxClient` carrier modifications, readiness-state workaround, and inlining of Client implementations are removed. Runtime imports now select upstream's published Node faces. Connection owns the physical carrier and its disposal; explicit `interactions: 'answer'` enables forwarded events and reconnecting Session streams in the non-browser environment.

The wrapper installs the existing Typert registry, Connection, Gateway, generated Remotes, unavailable file/image-upload service, and Session Controller, waits for a ready Connection generation and refreshes the Session list before returning. It changes no Host methods, Agent loop, Session data, queue, paging or projection semantics. Concurrent `dispose()` calls await the same complete teardown.

## Alternatives

Handwritten Wire clients duplicate synchronization and restoration. Copying Client implementations creates a larger hidden fork. A supported upstream complete Node graph could replace this wrapper; individual published Node faces alone do not establish graph composition.

## Security assessment

Only IPv4-loopback HTTP origins without credentials, path, query, or fragment are admitted. A non-empty single-line authority-bound cookie is sent together with the matching Origin on HTTP and WebSocket requests; HTTP redirects fail rather than forwarding authority. Cookies stay in process memory and are not logged. No listener, credential store, provider secret path, or model-visible input is added. File and image uploads fail explicitly rather than invoking a browser-only carrier.

## Verification scope

The keyless Node graph suite uses the actual public composition wrapper and real HTTP/WebSocket transports with synthetic credentials. It checks list decoding, restored Session binding identity, independent retain/release, reconnect and follow reopening, authentication on both carriers, concurrent disposal and physical socket closure, and invalid authorities/cookies. Qualify the upstream authenticated Node Gateway independently. A candidate-module compile fixture in Companion qualifies additional consumer APIs; source and built-package checks are separate gates, not implied by this source test. No live profile was opened.

## Compatibility and maintenance

Rebuild against the exact pinned generated Remotes and published Node faces at each upgrade. The extension still requires a real Loader/authenticated packaged-runtime smoke before rollout.

## Upstream discussion

No upstream discussion has been opened for the remaining complete-graph assembly; `upstreamDiscussion: null` is intentionally retained and remains a public-release gate.
