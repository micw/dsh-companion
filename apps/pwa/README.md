# DSH Companion minimal PWA

Independent, English-only browser frontend built on DeepSeek Harness. No HAPI dependency. DSH remains the authority for sessions, history, queues and authorization; the DOM is a disposable presentation of sink events, not a second authoritative history store.

## Build and checks

Requires Node.js 24.22.3 (24.x) or 26.13.1+ and pnpm 11.28.5. This package is part of the product workspace and uses its frozen lockfile:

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

## Activity and notices

A compact activity row stays below the scrolling transcript and above the queue/composer, in the workspace's flex layout rather than fixed to the browser viewport. A decorative spinner accompanies active model waits, reasoning, response streaming, tool execution and compaction; waiting for an approval does not imply that a tool is executing. Reduced-motion preferences suppress animation. Tool names are bounded literal text, not markup or tool arguments.

The row derives disposable facts from validated sink events inside the existing connection/runtime/channel fence. Tool identities are scoped to their Turn, approvals retire through canonical decisions or matching results, and completed/restored Turns and history prepends cannot invent current activity. Reset, detach and reconnect discard the derived activity facts without replaying a mutation. `Connected` refers to the authenticated gateway connection and attached channel; the UI does not infer native backend health by parsing arbitrary status text.

Actionable notices remain separate, readable and explicitly dismissible. Activity and connection transitions do not replace a previous notice; additional notices are bounded and deduplicated. The native DSH Web UI is a separate, out-of-scope surface, not this PWA.

## Gateway contract

All HTTP requests are same-origin, credentialed and `cache: no-store`.

- `POST ./api/login` with JSON `{token}` sets an HttpOnly cookie. The password input is cleared before awaiting the request; tokens are never saved. Login uses gateway Origin validation, not a pre-login CSRF token.
- `GET ./api/me` returns `{csrfToken}`. The PWA validates this response; it currently has no authenticated HTTP mutations or logout UI. A future logout must send `X-CSRF-Token`.
- `GET ./api/runtimes` and websocket runtime updates contain `{runtimes:[{runtimeId,name}]}`. The gateway's `runtimeId` field supersedes the initial proposed `id` field.
- Websocket `./client` uses the browser cookie and Origin. HTTPS selects WSS. Server-side cookie/Origin validation is required; the browser cannot set its own Origin header.
- Requests are `{type:'request',id,runtimeId,operation,payload}`. Responses are `{type:'response',id,ok,result?,error?}`; errors may be strings or objects containing `message`.
- Events are `{type:'event',runtimeId,channelId,event:{type:'sinkMethod',args:[...]}}`, directly mapping DshOutputSink method arguments. Runtime updates are `{type:'runtimes',runtimes}`.
- `sessions.list {}` returns the browser snapshot `{sessions:[{sessionId,title,cwd?,running?}]}` (a direct array and legacy `displayTitle` are also accepted). Titles normalize to the UI display title; absent cwd becomes “Unknown directory” and absent running becomes false. Supplied fields are validated.
- Opening the mobile sidebar or reconnecting after standby refreshes the list. Title and workspace-path substring matches are immediate and case-insensitive. With `sessionSearch: true` in the list snapshot, `sessions.search {query}` also looks up previous titles and conversation text across the selected Runtime. Up to 40 indexed matches are merged by Session ID with the current list; snippets are plain text. The UI indicates incomplete indexing, additional matches or unavailable history search. Filtering does not select or attach a Session.
- `session.attach {sessionId,channelId}` acknowledges `{channelId,sessionId}` and emits reset plus replay/snapshot sink events on that channel. The frontend does not infer history from the acknowledgment.
- `session.detach`, `session.stop`, `session.history` use `{channelId}`. History must emit `historyPrependStart`, `history`, `historyPrependEnd` when prepending older entries.
- `session.send {channelId,text}` acknowledges `{requestId}`. Only this successful acknowledgment clears an unchanged prompt draft.
- When the attached Runtime advertises `goalCommand`, explicit `/goal` lines use `session.send {channelId,text,mode:'goal'}`. The connector invokes DSH's Goal command and returns `{kind:'success'|'error',text?}` directly, never a queue entry. Only success clears an unchanged command draft. Unsupported or uncertain commands are never forwarded as prompts or automatically retried.
- `session.approval {channelId,token,outcome}` uses `allowed-once` or `rejected` and returns `{accepted:boolean}`. UI buttons are available only for `process` `approval-pending` with `state:'answerable'`. This is a projection, never a locally invented permission decision.

## Safety and behavior

The shared [chat UI](../../ui/chat/README.md) renders assistant Markdown with maintained markdown-it and raw HTML disabled; user and error messages remain literal text. VS Code and the PWA use the same transcript presenter, Markdown rules, semantic content CSS and streaming helpers. LaTeX expressions load the bundled KaTeX renderer and fonts on demand; the service worker caches the local asset after a successful request. Closed Mermaid diagrams load the engine lazily and render as strict Blob-backed images; host clipboard/file capabilities stay separate. Markdown uses maintained markdown-it with raw HTML disabled. Remote Markdown images are rendered as alternative text rather than fetched; unsafe URI schemes are rejected by the parser. Tool/reasoning details and all status/title/error strings use text nodes. No model text becomes a command. Gateway should also apply a CSP allowing only same-origin scripts/styles/connect and forbidding objects/frames.

Drafts are sessionStorage entries keyed by a collision-free runtime/session tuple. They persist across reloads in the same browser tab, not across browsers or after ending the browser session. They are not encrypted: do not compose secrets on shared devices. Unavailable browser storage is reported. Drafts remain on failed, timed-out or disconnected sends; check canonical history before retrying to avoid duplicates.

The selected runtime/session IDs are recorded in the address query and versioned, deployment-scoped sessionStorage and localStorage. Explicit links win over the current tab, which wins over the last device selection; a fresh installed-app launch restores the latter even without a previous tab or URL. A normal reload restores the selection after authentication and authoritative list checks, issuing only read-only list/attach operations. Explicit links take precedence over saved selection; deleted sessions are cleared and temporarily disconnected runtimes retain their selection. No credentials, prompts or approval tokens are stored with selection.

There is **no queued offline command or mutation replay**. Automatic bounded reconnect on foreground/online or socket loss, as well as explicit Reconnect, closes the old socket, validates cookie authentication, refreshes available runtime/session IDs, and restores the previously selected session through a read-only attach if it still exists. Only confirmed authentication expiry requests the token again; temporary network/503 errors retry without a login prompt. Runtime disappearance preserves the desired IDs and drafts; reappearance on the existing connection refreshes the list and restores read-only attach. Neither path replays sends, stop or approval commands. Deep links such as `./?runtime=RUNTIME_ID&session=SESSION_ID` select and read-only attach only IDs present in the authenticated runtime/session lists; unknown IDs never initiate commands. Unknown responses and uncertain in-flight outcomes are reported as indeterminate. Acknowledgment is not proof of completed model processing. Approvals become disabled after submission until authoritative state is refreshed.

The service worker pre-caches only a fixed static-shell allowlist; the optional Mermaid module is cached only after it is requested. APIs, cookies, login requests, websocket URLs, arbitrary paths and query URLs are never intercepted or cached. No session data is saved offline. Offline shell opening does not enable offline commands. Cache names are scoped to the deployment path and versioned by build content. A compact Update action appears when a new waiting worker or public build version is detected; activation and reload require an explicit click. The app checks on foreground/online and every minute while visible, without automatic reload. Draft/session selection is saved before reload; updates are refused while Send, Stop, approval or model-change requests are pending or an unowned draft cannot be preserved. Reconnect remains a separate transport action.

Secondary transcript copy actions and collapsed Usage/Cost/Run-time pills use compact 24–28px controls instead of inheriting 44px shell buttons; primary and approval actions retain larger touch targets. Statistics details remain separate disclosures.

The PWA composer follows the editor's compact toolbar: the model trigger shows the committed choice and opens a custom searchable provider-grouped picker with effort chips and explicit Apply. Draft edits are marked only inside the picker until canonical confirmation. Session information is a bottom icon/popover instead of a permanent transcript header; Escape and outside clicks close panels. Promotional footer and read-only filler are omitted. Mobile browser regression checks reserve at least 65% of the viewport for transcript content.

Scrolling follows new messages until an upward reading gesture. Near the top, scrolling upward requests one older history page at a time, gated by canonical `historyState`; initial replay and layout changes never crawl history automatically. Bracketed prepends preserve the reading anchor, and old-channel responses cannot change a newer session. A floating down-arrow over the transcript appears only away from the latest output; activating it returns to the bottom and resumes follow. History/latest actions no longer occupy the composer toolbar.

## True MVP limitations

- Requires gateway/connector sink snapshots on attach; not usable against a raw DSH endpoint.
- Only existing sessions: no creation, server-side search, delete, rename, provider/settings management, attachments, logout or multi-tab synchronization. Queue/Steer, pending-item Remove/Steer, text-only last-message Take back, and Stop-and-clear use the same canonical DshClient operations as VS Code when the Runtime advertises support. Model and reasoning-effort selection is available only for an attached idle session on a Runtime advertising `remoteCapabilities.modelSelection`.
- Shares messages, process segments, stable reasoning/tool rows, retries, compaction, current approvals and rich turn summaries with VS Code. Queue contents and canonical model/permission/context/cost/provider metadata are projected separately; unsupported metadata extensions are ignored. Settings actions remain unavailable. Shared queue projection retires committed/removed identities so stale echoes cannot resurrect stopped messages; partial Stop failures are reported rather than silently claiming an empty queue. Model changes use explicit Apply, the validated runtime catalog and `session.model.select {channelId,provider,model,reasoningEffort?}`. Both acceptance and a matching canonical selection are required; unknown outcomes remain read-only until connection refresh, never replayed. Older connectors remain usable with model controls disabled.
- No reconnect deduplication or optimistic user messages; authoritative reset/replay must precede restored streaming. A failed approval is not automatically re-enabled or resent: reattach to obtain current permission state.
- Markdown streaming is coalesced and reconciles existing DOM nodes/selection. Each rendered snapshot still parses the current message; transcript virtualization and truly incremental Markdown parsing remain outside the scope.
- Build generates deterministic PNG installation icons at 192×192 and 512×512 using Node zlib, alongside the SVG favicon. Physical-phone installation and platform-specific background behavior remain unqualified.
- Unit tests use Node/jsdom and mocked sockets/service-worker events. The explicit real-Chromium mobile-viewport smoke also validates the built frontend with an isolated gateway/adapter fixture, including reconnect, approvals and active service-worker control. It does not qualify production ingress/TLS, physical Android behavior or real provider execution. See the remote gateway reference for the optional browser smoke.
