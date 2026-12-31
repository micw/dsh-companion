# DSH Companion provider for Codex Wrapper Advanced

This package connects DeepSeek Harness to an independently operated Codex Wrapper Advanced service through its authenticated `/wire/v1` HTTP and SSE API. It is an independent DSH Companion plugin and is not affiliated with or endorsed by DeepSeek or OpenAI.

The DSH model catalog uses the concise provider display name `Codex`; settings and diagnostics retain the full Codex Wrapper Advanced product name.

The wrapper process, wrapper authentication, wrapper deployment, and wrapper updates are outside this package's lifecycle. The plugin is only a client of a configured service endpoint and a provider adapter for DSH.

## Development

Requirements: Node.js 24.22.3 (24.x) or 26.13.1+ and pnpm 11.28.5.

Run installation and focused checks from the DSH Companion monorepo root:

```bash
pnpm install
pnpm --filter @dsh-companion/provider-codex-wrapper-advanced test
```

This package is part of the root pnpm workspace; internal Companion dependencies use `workspace:*`. Local development links the pinned DSH source checkout in `../deepseek-harness` relative to the monorepo root (`../../../../deepseek-harness` relative to this package). Distribution and optional installation policy remain undecided; development and internal builds install this package locally.

The installed family starts with zero instances. Native DSH provider-instance operations create, save and test, disable, and delete independent connections. Each instance owns a stable route, credential reference, catalog, and account state. New routes are `codex-wrapper-advanced-${instanceId}`; names are editable without changing routing identity. Deleted identities are retired.

The family reads `instances` and `retiredInstanceIds`. Additional root fields are ignored, so old flat fields may coexist temporarily with the new configuration without preventing loading. They do not create a connection or override an instance, and are not synchronized or automatically migrated. Populate an instance manually as below, retaining the exact existing credential reference and route so saved sessions still resolve:

```yaml
instances:
  existing-connection:
    displayName: Codex
    enabled: true
    provider: codex-wrapper-advanced
    baseURL: https://wrapper.example
    apiKeyEnv: CODEX_WRAPPER_ADVANCED_API_KEY
    retryPolicy:
      mode: normal
      maxRetries: 3
retiredInstanceIds: []
```

`apiKeyEnv` is a DSH credential-store reference, not a secret or direct environment lookup. Never place API keys in provider configuration. Native save-and-test validates the endpoint before persisting changes and stages replacement secrets separately, preserving the previous instance on failure. Disabling/deleting one connection does not remove other instances. Model policy first uses the instance route and falls back to the `codex-wrapper-advanced` family.

## Model-step recovery

The provider uses DSH's shipped `llm-retry` plugin, not a second HTTP retry loop. The retry budget belongs to one provider and resolved policy within the current step; changing either can select a different budget. Its configurable `retryPolicy` defaults to three retries with exponential delays starting at two seconds, ten-percent jitter, and a ten-second maximum delay. Eligible failures are provider unavailability, transport failure, premature stream closure, timeout, rate limiting, and an empty response. DSH honors supported `Retry-After` delays within that maximum. Set normal-mode `maxRetries` to zero to disable automatic recovery.

Recovery repeats only the failed model step from committed history. Completed earlier tool calls and their results remain in history and are not executed again. Failed partial text and tool-call blocks remain diagnostic attempts; they do not become model context or executable tool calls. This is a new model generation, not resumption of a partial stream, and may incur additional provider usage. Stop cancels the backoff. Existing DSH retry events drive live and restored retry presentation.

HTTP 507 upstream retry-buffer limits, authentication failures, invalid requests, and protocol-validation errors remain terminal. For legacy wrapper failure events without structured transport information, only the exact observed response-body decoding error is additionally classified as transport; arbitrary `PROVIDER_ERROR` messages are not retried. The wrapper remains responsible for its own upstream retries.

## Quota observations

The adapter accepts numeric `window_seconds: 0` from wrapper quota observations as an unspecified duration and omits only `windowSeconds` from the normalized view. It retains the window, used percentage, reached flag, and reset metadata; an unspecified duration never implies unlimited quota. The rule applies equally to streamed `rate_limits` and polled usage, including primary and secondary windows. Negative, malformed, and non-integer durations remain protocol errors. Model context capacities still require positive values.

## Model Experience

The adapter maps DSH messages and tools to the wrapper's complete `/wire/v1/responses` request, sends that JSON body with Zstandard request compression when Node provides it, then maps text, reasoning summaries, tool calls, usage, finish state, and opaque reasoning replay data back to DSH. If native Zstandard is unavailable, the adapter sends ordinary JSON. DSH tool schemas are explicitly non-strict so the Responses endpoint preserves their optional parameters. Reasoning and tool-call blocks embedded by DSH in synthetic User input are retained as labeled inert text because the Responses User-content vocabulary cannot represent their original channels. The adapter does not add instructions or tools of its own. The Codex backend cannot enforce DSH's compaction or auxiliary session-title output cap; the adapter admits those requests without forwarding the cap so a Codex-routed Session remains compactable and receives DSH-generated titles, while rejecting unsupported output caps on ordinary model calls.

The DSH and generic settings catalogs expose only the text/image input modalities this wire integration can transport. Known upstream `audio` metadata is omitted from both projections without changing the original catalog persisted for last-known-good restore; it does not enable audio input. Unknown modalities and models with no supported input modalities reject the catalog with `INVALID_CATALOG`, rather than advertising unverified capabilities. Live and restored catalogs use the same projection.

When the wrapper advertises model options, Companion shows those controls on the base model. The adapter stores non-default combinations as stable DSH model IDs and sends only wrapper option selections and the actual wire model; it does not add a Session schema field. The existing base and `:long` IDs remain available. Long uses the wrapper's maximum context budget and retains the legacy Long model policy where applicable. Older wrappers without option metadata retain their existing model choices.

### Token effect

Wire serialization preserves DSH request content. Each image occurrence gains DSH's canonical attachment handle immediately before its image, including its existing attachment ID and preview dimensions. These deterministic labels derive from logged attachment references without changing Session history or creating another image inventory. Offloaded images retain DSH's text placeholder instead of sending pixels. Synthetic User messages containing embedded Assistant reasoning or tool calls gain short labels that retain their meaning without presenting the tool call as executable provider input.
The measured Sol models through GPT-6.1 Sol offer a separate `:long` model choice with the wrapper catalog's 872,000-token maximum instead of the 272,000-token default. GPT-6.2 Sol also offers `:long`: the official pinned [Codex model catalog](https://github.com/openai/codex/blob/c376cf7396eff83ce4c6ac61b9553df142e7a0be/codex-rs/models-manager/models.json) declares a 500,000-token default and an 872,000-token maximum, which the adapter projects from the wrapper catalog. That maximum is catalog-declared, not independently measured for GPT-6.2 Sol. Wrappers without model options can advertise the GPT-6.2 Sol `:long` choice explicitly; its metadata takes precedence over local synthesis. For older wrappers that advertise only the base model, the adapter synthesizes the owned long-budget choice when the declared maximum exceeds the default. The suffix changes DSH's context budget, not the model sent to the wrapper. GPT-6.1 Sol does not offer the unsupported `none` reasoning effort.

### KV Cache effect

The DSH Session id is sent as the wrapper `session_id`, keeping the wrapper's provider-side prompt-cache route stable across turns. Model, instructions, tools, and history remain the cache-relevant request content.

## Known Limitations and Deferred Work

The package is loadable as an optional DSH profile bundle and is installed from its checkout by the DSH Companion development runtime. Public distribution as a bundled or separately downloadable provider remains undecided.

Codex compaction and auxiliary title generation rely on their instructions and the backend's own output limit because the backend rejects `max_output_tokens`. Deployments that require an exact compaction or title cap configure DSH's dedicated summarization or title provider and model to a route that supports `maxTokens`.

The native adapter, dynamic catalog, account projection, settings, credentials, model policy, and browser presentation are available. Live wrapper validation through DSH's canonical Web Client covers a text Turn, cold Session restore, a successful two-Step Tool call/result round trip, reasoning output, opaque reasoning replay into a later request, and DSH Session cancellation. The VS Code Client assembly discovers the same route, submits a native provider Turn, and restores its transcript. Post-header SSE cancellation is enforced independently of Fetch implementation behavior. Live image transport remains outstanding; the current VS Code composer does not admit image attachments.
