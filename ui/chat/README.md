# Shared chat UI

Browser-only presentation used by both the VS Code webview and the standalone PWA. DSH remains the authority for sessions, turns, history, queue and permissions. This package owns only transient DOM presentation, disclosures, selection, scroll intent and rendering resources. It has no Node, VS Code, credential, transport or runtime plugin dependencies.

## Modules

- `markdown`: HTML-disabled markdown-it rendering, safe HTTP(S)/local link classification, code-copy controls, closed Mermaid fence markers and portable clipboard HTML. Images are escaped alt text, never fetched from model Markdown.
- `contracts`: bounded known event validation for canonical sink projections. Unknown extensions are ignored; malformed recognized events cannot start presentation mutation. Display events cannot invoke generic RPC or host commands.
- `transcript`: the common presenter for literal user/error messages, assistant Markdown, streamed settlement/abandonment, process segments, reasoning, paired tools, contexts, retries, compaction, current approvals and history prepend. Process work joins only across direct chronological adjacency; visible intermediate messages and compaction split new work, while updates retain exact existing rows. Live assistant starts announce identity without inventing empty text; bounded/restored history can recover its presentation turn from canonical process events even when a text event omits the turn. Prepend parsing is isolated from the live tail. Empty bookkeeping segments retain identities but are not displayed.
- `streaming`: coalesced DOM reconciliation preserving existing nodes and selections; gesture-driven follow/sticky scrolling and prepend anchors. VS Code supplies its existing scroll owner through `manageScroll: false`.
- `math`: recognize closed `\(...\)`, `\[...\]`, `$...$`, `$$...$$` and fenced `math` expressions before Markdown escaping. The presenter loads a local KaTeX bundle and its WOFF2 fonts on demand, keeps unsupported expressions as source and copies TeX from display blocks. Clipboard Markdown retains the original response.
- `mermaid`: adapter-injected lazy engine loading, strict security settings, closed-fence/source bounds, theme/source cache, generation cancellation and Blob-image lifecycle. SVG is never directly inserted into transcript DOM.
- `summary`: independent accessible Usage, Cost and Run time panels plus completion clock. Known-subtotal coverage and reported/estimated/virtual costs remain distinct; currencies are never converted or silently added together.
- `insights`: read-only canonical session metadata and queue snapshots for hosts that do not provide their own controls.

## Editor presentation reference

The pre-extraction VS Code renderer is the visual reference, not the initial simplified PWA. Shared process headers retain chevrons, per-segment reasoning/tool/context counts and inline icon/title/preview rows. Reasoning-token progress is an informational row. Assistant-only Copy Markdown/Copy HTML actions stay right-aligned, while Usage, cost, Ran for, Fork and the completion clock share the original flat footer. Exact token counts remain in floating detail panels; compact labels use K/M notation. The explicit `smoke-editor-presentation.mjs` browser check renders the same fixture through the actual Git reference renderer and the shared editor adapter and compares visible text, action placement, icons and computed styles.

Process segments open by default during current work and collapse when later non-whitespace Assistant text becomes visible. Empty snapshots, start markers, user messages, and errors do not trigger this transition. Direct summary activation records explicit viewing choices; automatic changes never become saved manual preferences. Explicit saved choices win, including after history prepend rekeys a retained segment. VS Code marks its manual-choice disclosure policy independently of the editor envelope version. On first loading an unmarked legacy state, only outer process-group preferences are discarded: older renderers recorded automatic expansion as if it were manual, so those values have no reliable provenance. Nested reasoning/tool and statistics preferences remain intact; later explicit group choices survive reload normally. The deprecated `processOpenByTurn` map is not reimported. Answerable or settling approvals prevent automatic collapse, while a user's explicit closure remains respected.

Collapsed headers summarize segment-local notes, tools, context injections, retries, pending approvals, and failed tools. Reasoning-token facts are deduplicated per step, with reported totals preferred over estimates; estimated values keep their marker and reported labels identify known measurements rather than an inferred complete-turn total. Pending approval tools are not counted as executing tools. No model-generated summary, additional model call, or new Session event is involved.

## Hosts and capabilities

`TranscriptPresenter` accepts raw text and typed sink events, not server-provided HTML. Platform adapters supply explicitly supported copy, HTML-copy, external-link, file-open, attachment and approval actions. VS Code keeps file/context-menu metadata and re-renders raw Markdown for HTML clipboard output. The PWA uses browser clipboard feature detection and manual-copy fallback; local paths are inert or copied, never navigated as gateway-relative URLs. Unsupported uploads, downloads, model changes, queue mutations and forks are not enabled through a general-purpose RPC bridge.

Markdown raster images are an explicit host capability. The default browser/portable renderer keeps image alt text inert. VS Code opts into local PNG/JPEG/WebP/GIF placeholders without a network `src`; its narrow host operation resolves the path inside the canonical Session working directory, validates the bounded regular file and raster dimensions, and returns bytes. The presenter uses revocable Blob URLs and keeps image nodes stable across streamed updates. Each view permits 32 unique paths, four concurrent loads, at most 20 MiB per file and 64 MiB retained Blob bytes in total; removal/reset/dispose revoke URLs and reclaim that budget. External URLs, protocol-relative URLs, arbitrary schemes and SVG never trigger image loading. Missing/out-of-scope images retain a fallback and explicit file-open action; the PWA does not receive a local-file read bridge.

Plain file-link clicks use the native VS Code editor selector so images are not opened as text. Explicit line/range links retain text-editor selection, and Copy Path does not read a file. Model-visible image syntax is standard `![description](<relative/path.png>)`; automatic display is limited to supported local raster files inside the Session directory.

Closed or history-only approvals retain their subject and outcome but hide the empty actions container. Hosts may optionally offer Full Access for this Session on an answerable approval. The VS Code adapter requires a native warning, confirms the existing preset is available and the token is still live, changes the Session preset, then answers that same request once. Permission changes and approval decisions remain distinct canonical operations; ambiguous or partial outcomes never roll back or replay automatically. Canceling the warning can re-enable only the same still-live approval. Hosts without this capability, including the PWA, retain the existing one-shot actions without a generic permission RPC.

Runtime/channel/connection-generation checks remain in each transport shell. Approval answers are one-shot live tokens, never persisted in viewing state or automatically replayed. A canonical decision, channel reset or dispose prevents a late callback from changing a newer presentation. Disclosure state contains boolean values only.

A VS Code fork preview admits no new work until the newly minted child has been verified as an idle fork of the selected source boundary and its inherited pending inbox has been removed through canonical child-only queue operations. History and parent queues are unchanged. Cleanup failures retain the draft and child identity for retry; restored drafts do not bind an unprepared child. A child with its own admissions or activity is not cleaned automatically.

VS Code derives backend readiness from DSH's canonical connection state and the retained Session's open state, not merely from an existing editor or gateway connection. DSH owns automatic reconnection; the editor retains its client and Session identity. While unavailable, drafts remain editable and mutation controls are disabled. Prompt admission is also guarded in the Host before creating a Session or beginning a submission. Reconnection never resends a mutation. A failed in-flight send can remain unconfirmed; its bounded request alias is retained so a later canonical observation can reconcile it. A restored connection status does not erase historical errors or imply that an unconfirmed message was rejected.

Opening VS Code's model picker requests a fresh canonical catalog and provider-settings snapshot, including changes made in other windows. A refresh does not change the Session model, discard the active search query or create a Session; concurrent refresh requests for one panel share a single in-flight operation.

The PWA owns mobile navigation/composer/auth and its light palette. VS Code owns editor chrome, composer/model/settings/interactive queue, host attachment loading and scroll diagnostics. Both instantiate the same common presenter; neither contains a separate conversation renderer. Content CSS is scoped to `.companion-transcript`, with semantic theme variables mapped separately for each host.

## Build and runtime isolation

From the product root:

```sh
pnpm run build:ui
pnpm run test:ui
```

ESM and CJS library outputs and declarations are written to `lib`. The Extension build produces browser `chat-ui.js` and shared CSS; the PWA bundles the core and emits a separately lazy-loaded `mermaid.js`. Its service worker pre-caches only the small shell; diagrams are cached only when requested. VS Code loads its Mermaid bundle only when a completed diagram is encountered, using its existing script nonce and strict CSP.

The package lives under `ui/`, outside the runtime package staging/fingerprint tree. Pure shared UI source changes do not replace the managed DSH payload. Workspace/root lock or manifest changes remain conservative one-time runtime inputs under the current existing fingerprint policy; this is not a claim that dependency changes are universally backend-free.

## Validation

Shared tests cover Markdown/link policy, DOM/selection identity, stream batching, history over process boundaries, queue-to-context ordering, current approval correlation, stale callbacks, retries/compaction, rich summaries, metadata/queue reset and Mermaid cleanup/theme/render reconciliation. VS Code regressions now exercise the actual presenter rather than extracted dead render functions. The explicit browser smokes cover the built PWA and actual VS Code shell HTML with mock host transport; they never open an active DSH session or extension host.

```sh
node scripts/smoke-shared-chat-ui.mjs --playwright /path/to/playwright/index.mjs --browser /path/to/chromium
```

Physical mobile behavior, a native VS Code smoke after installation, and deployment qualification are separate from these isolated browser checks. This work package does not change session formats, enroll runtimes, deploy images or install an extension automatically.
