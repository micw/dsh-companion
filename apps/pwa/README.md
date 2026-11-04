# DSH Companion minimal PWA

Independent, English-only browser frontend built on DeepSeek Harness. No HAPI dependency. DSH remains the authority for sessions, history, queues and authorization; the DOM is a disposable presentation of sink events, not a second authoritative history store.

## Build and checks

Requires Node.js 22 or newer and pnpm 11.7.0. This package is part of the product workspace and uses its frozen lockfile:

```sh
pnpm install --frozen-lockfile
pnpm --filter @dsh-companion/pwa check
pnpm --filter @dsh-companion/pwa test
pnpm run build:remote
```

The build writes `apps/pwa/dist`. Serve that directory through the remote gateway at **`https://gateway.example.com/dsh/`**. Redirect `/dsh` to `/dsh/` before serving: relative API, websocket and asset resolution requires the trailing slash. No separate development server or live runtime is needed for the fixture tests.

## Layout and navigation

The light shell uses a persistent desktop sidebar with explicit runtime and session buttons. The session filter matches displayed titles and directories locally; it does not fetch, select, detach, attach or alter a draft. Selected runtime/session IDs remain authoritative even when a filter hides the selected session. The main conversation and composer remain available at mobile widths.

Below 760px, the accessible navigation button opens an overlay. Focus starts on Close and remains inside the overlay; Escape, the backdrop, Close or selecting a session dismisses it and returns focus to the opener. Background content is inert only while the overlay is open. Resizing to desktop restores ordinary sidebar navigation.

Browser automation should use `#runtime-list button[data-runtime-id]`, `#session-list button[data-session-id]`, `#session-filter`, `#menu-toggle`, `#sidebar-close` and `#sidebar-backdrop`. Buttons expose selection with `aria-pressed`. Hidden `select#runtime` and `select#session` preserve the existing internal selection contract and compatibility with prior fixtures, but are not interactive user controls.

## Gateway contract

All HTTP requests are same-origin, credentialed and `cache: no-store`.

- `POST ./api/login` with JSON `{token}` sets an HttpOnly cookie. The password input is cleared before awaiting the request; tokens are never saved. Login uses gateway Origin validation, not a pre-login CSRF token.
- `GET ./api/me` returns `{csrfToken}`. The PWA validates this response; it currently has no authenticated HTTP mutations or logout UI. A future logout must send `X-CSRF-Token`.
- `GET ./api/runtimes` and websocket runtime updates contain `{runtimes:[{runtimeId,name}]}`. The gateway's `runtimeId` field supersedes the initial proposed `id` field.
- Websocket `./client` uses the browser cookie and Origin. HTTPS selects WSS. Server-side cookie/Origin validation is required; the browser cannot set its own Origin header.
- Requests are `{type:'request',id,runtimeId,operation,payload}`. Responses are `{type:'response',id,ok,result?,error?}`; errors may be strings or objects containing `message`.
- Events are `{type:'event',runtimeId,channelId,event:{type:'sinkMethod',args:[...]}}`, directly mapping DshOutputSink method arguments. Runtime updates are `{type:'runtimes',runtimes}`.
- `sessions.list {}` returns the browser snapshot `{sessions:[{sessionId,title,cwd?,running?}]}` (a direct array and legacy `displayTitle` are also accepted). Titles normalize to the UI display title; absent cwd becomes “Unknown directory” and absent running becomes false. Supplied fields are validated.
- `session.attach {sessionId,channelId}` acknowledges `{channelId,sessionId}` and emits reset plus replay/snapshot sink events on that channel. The frontend does not infer history from the acknowledgment.
- `session.detach`, `session.stop`, `session.history` use `{channelId}`. History must emit `historyPrependStart`, `history`, `historyPrependEnd` when prepending older entries.
- `session.send {channelId,text}` acknowledges `{requestId}`. Only this successful acknowledgment clears an unchanged draft.
- `session.approval {channelId,token,outcome}` uses `allowed-once` or `rejected` and returns `{accepted:boolean}`. UI buttons are available only for `process` `approval-pending` with `state:'answerable'`. This is a projection, never a locally invented permission decision.

## Safety and behavior

The shared [chat UI](../../ui/chat/README.md) renders assistant Markdown with maintained markdown-it and raw HTML disabled; user and error messages remain literal text. VS Code and the PWA use the same transcript presenter, Markdown rules, semantic content CSS and streaming helpers. Closed Mermaid diagrams load the engine lazily and render as strict Blob-backed images; host clipboard/file capabilities stay separate. Markdown uses maintained markdown-it with raw HTML disabled. Remote Markdown images are rendered as alternative text rather than fetched; unsafe URI schemes are rejected by the parser. Tool/reasoning details and all status/title/error strings use text nodes. No model text becomes a command. Gateway should also apply a CSP allowing only same-origin scripts/styles/connect and forbidding objects/frames.

Drafts are sessionStorage entries keyed by a collision-free runtime/session tuple. They persist across reloads in the same browser tab, not across browsers or after ending the browser session. They are not encrypted: do not compose secrets on shared devices. Unavailable browser storage is reported. Drafts remain on failed, timed-out or disconnected sends; check canonical history before retrying to avoid duplicates.

There is **no automatic reconnect, queued offline command, or mutation replay**. Explicit Reconnect closes the old socket, refreshes available runtime/session IDs, and restores the previously selected session through a read-only attach if it still exists. Runtime disappearance preserves the desired IDs and drafts; reappearance on the existing connection refreshes the list and restores read-only attach. Neither path replays sends, stop or approval commands. Deep links such as `./?runtime=RUNTIME_ID&session=SESSION_ID` select and read-only attach only IDs present in the authenticated runtime/session lists; unknown IDs never initiate commands. Unknown responses and uncertain in-flight outcomes are reported as indeterminate. Acknowledgment is not proof of completed model processing. Approvals become disabled after submission until authoritative state is refreshed.

The service worker pre-caches only a fixed static-shell allowlist; the optional Mermaid module is cached only after it is requested. APIs, cookies, login requests, websocket URLs, arbitrary paths and query URLs are never intercepted or cached. No session data is saved offline. Offline shell opening does not enable offline commands. Cache names are scoped to the deployment path and versioned by build content.

Scrolling follows new messages only near the bottom. While reading, ordinary appends retain scrollTop; bracketed history prepends compensate for added height. The Latest button returns to the bottom.

## True MVP limitations

- Requires gateway/connector sink snapshots on attach; not usable against a raw DSH endpoint.
- Only existing sessions: no creation, server-side search, delete, rename, model/provider/settings management, attachments, queue editing, logout or multi-tab synchronization.
- Shares messages, process segments, stable reasoning/tool rows, retries, compaction, current approvals and rich turn summaries with VS Code. Read-only queue contents and canonical model/permission/context/cost/provider metadata are projected separately; unsupported metadata extensions are ignored. Interactive model/settings/queue actions are still unavailable.
- No reconnect deduplication or optimistic user messages; authoritative reset/replay must precede restored streaming. A failed approval is not automatically re-enabled or resent: reattach to obtain current permission state.
- Markdown streaming is coalesced and reconciles existing DOM nodes/selection. Each rendered snapshot still parses the current message; transcript virtualization and truly incremental Markdown parsing remain outside the scope.
- Build generates deterministic PNG installation icons at 192×192 and 512×512 using Node zlib, alongside the SVG favicon. Physical-phone installation and platform-specific background behavior remain unqualified.
- Unit tests use Node/jsdom and mocked sockets/service-worker events. The explicit real-Chromium mobile-viewport smoke also validates the built frontend with an isolated gateway/adapter fixture, including reconnect, approvals and active service-worker control. It does not qualify production ingress/TLS, physical Android behavior or real provider execution. See the remote gateway reference for the optional browser smoke.
