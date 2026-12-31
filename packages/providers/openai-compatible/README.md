# OpenAI protocol provider profiles

One optional package for **DSH Companion**, built on DeepSeek Harness, installs four native provider families: **OpenAI**, **OpenRouter**, **TensorX**, and **Custom OpenAI-compatible**. These are four independent top-level Cordis entries, not one shared configuration owner. The existing OpenRouter and Custom entry IDs, settings namespaces, route identities, and credential references remain unchanged. The package root remains the Custom plugin for compatibility; named profiles are exported under `./profiles/*`. OpenRouter delegates to the existing native OpenRouter engine as an internal package dependency, preserving its account integration and provider-specific behavior.

OpenAI defaults to `https://api.openai.com/v1` and Responses; users may explicitly select Chat Completions or a proxy endpoint. It requires an API key and joins `/models` discovery with the installed Pi OpenAI provider catalog for known context, output, reasoning, and image capabilities. Unknown IDs stay conservative. OpenAI and TensorX use discovery exclusively and do not offer manual model metadata overrides; pre-existing override fields are preserved but ignored by these profiles. TensorX defaults to `https://api.tensorx.ai/v1` and Chat Completions, requires an API key, and joins `/models` with `/model/info` metadata. TensorX applies its documented model-family reasoning controls and shows published deployment quantization as read-only catalog information. DeepSeek uses `thinking` with high/max wire effort; existing low/minimal/medium selections map to effective high because the live endpoint rejects medium despite the documented alias. Models offer only effective supported levels; Qwen and Kimi cannot disable thinking. The maintained SDK's public payload hook supplies top-level effort alongside its chat-template kwargs. Neither profile invents balances, prices, or capabilities for unknown models. New namespaces are `dsh-companion-provider-openai` and `dsh-companion-provider-tensorx`.

The following configuration and limits describe the Custom profile. Installing the package registers families, not enabled default endpoints. Each instance owns a stable route, catalog, credential reference, and immutable request generation. It delegates request conversion, attachment handling, tool streaming, aborts, and token usage to DSH's public `PiAiAdapter` and pi-ai's maintained OpenAI protocol implementations; it does not implement another streaming client.

## Configuration

Settings namespace: `dsh-companion-provider-openai-compatible`. Bundle metadata installs `cordis.patch.yml` with `config: {}`. Configuration root fields other than `instances` and `retiredInstanceIds` are ignored. Never store a secret or arbitrary authorization headers in instance configuration.

```yaml
instances:
  local:
    displayName: Local endpoint
    enabled: true
    provider: openai-compatible-local
    baseURL: http://127.0.0.1:8080/v1
    protocol: openai-responses
    # Optional DSH credential reference; omit for a local no-auth endpoint.
    # apiKeyEnv: LOCAL_ENDPOINT_KEY
    # Optional explicit catalog, also available if /models is unsupported.
    models:
      - id: local-model
        name: Local model
        contextWindow: 32768
        maxTokens: 4096
        reasoning: false
        input: [text]
retiredInstanceIds: []
```

`baseURL` is the complete user-provided API root, normally ending in `/v1`; the provider appends `/models`, `/chat/completions`, or `/responses`. HTTP (including loopback and private networks) and HTTPS are intentional. URL userinfo, query, fragment, and redirects are rejected. Protocol must explicitly be `openai-completions` or `openai-responses`; it is never guessed. Endpoint compatibility, including reasoning dialect support, remains the endpoint operator's responsibility.

Models may be omitted to discover `GET baseURL/models`. The standard response contains `data: [{id: ...}]`; unrelated standard fields are ignored. Unknown metadata receives conservative defaults: context window 32768 tokens, output limit 4096 tokens, no reasoning, text-only input. Only valid optional `name` is read from discovery; nonstandard remote capacity, reasoning, and input fields never widen capabilities. Operator-supplied explicit models are the authority for those capabilities, and their normalized catalog is validated separately on restore. Explicit models require positive safe integer `contextWindow` and `maxTokens`, with output limit no larger than context. At most 100 explicit entries are accepted, with unique nonempty IDs up to 300 characters, optional names up to 100 characters, boolean reasoning, and unique `text`/`image` input values. Explicit models define the selected catalog, rather than merging unknown models into it. An empty models array clears overrides and returns to discovery; omitted fields on an existing native save retain their previous values.

## Lifecycle and security

Native Save and Test calls only `GET /models`; it never generates a paid completion or probes a nonstandard account endpoint. Explicit models permit fallback only for HTTP 404, 405, or 501. Authentication failures (401/403), invalid JSON/catalogs, empty catalogs, network failures, and redirects remain failures even with overrides. Discovery is bounded to 30 seconds and 4 MiB. Errors omit response bodies, endpoint URLs, and credentials.

Credential replacement writes a new staged reference only after a successful test. Failed configuration writes roll that reference back. Successful replacement/removal deletes only package-owned previous references; externally managed references are not deleted. Keep retains the existing reference; remove switches to no authentication. No-auth inference removes the SDK authorization header and never reads ambient credentials. Instance projections expose only configured/missing/not-required status, not credential values. No account source is registered: OpenAI-compatible protocols define no standard usage/balance endpoint.

Catalog refresh uses Companion's shared catalog owner and last-known-good policy. Source identities hash endpoint and credential; changing settings or credentials advances the runtime epoch, withdraws old sources, and refuses stale generations. A prepared call pins its model, endpoint, protocol, key, and request bounds. Routes remain stable through renames; deleted instance identities are retired. Model policy is checked using route, model, and `openai-compatible` family before provider I/O.

Optional request bounds match the public DSH adapter: `streamIdleTimeoutMs` (300000), `maxRequestImages` (50), `imageOffloadCountQuantum` (10 or the image count limit, whichever is lower), `maxRequestImageBytes` (20971520), `requestImageBudgetCount` (20), `requestImagePixelBudget` (4194304), `requestImageMaxDimension` (model default), and `requestImageMaxBytes` (1048576), all positive safe integers. DSH caps each image at the smaller of `requestImageMaxBytes` and its share of the aggregate base64 budget, which must allow at least four bytes per budget slot. `retryPolicy` uses DSH's canonical retry policy and validates the original mode before detaching volatile state.

## Usage and limitations

Token usage is forwarded through DSH. Custom and OpenAI assert no monetary accounting because their catalogs provide no reliable pricing; internal SDK zero costs are not projected as free usage.

TensorX estimates call costs from `/model/info` USD-per-token fields documented by [TensorX prompt caching](https://docs.tensorx.ai/api-reference/prompt-caching.md): `input_cost_per_token`, `output_cost_per_token`, `cache_read_input_token_cost`, and `cache_creation_input_token_cost`. Normalized prices are provider-owned metadata, not operator overrides. Each used token category must have an explicit nonnegative finite rate agreed by every deployment; missing, invalid, or conflicting rates leave the whole call unaccounted. Explicit zero is valid. Pi SDK input is uncached input, so cache reads/writes are added separately, never subtracted again or charged twice. Exact decimal multiplication sums all categories before rounding once to USD nanos. Canonical accounting uses `kind: estimated` and source `tensorx-model-info`, never a provider-reported charge. Terminal failed calls with usage use the same calculation.

TensorX catalogs refresh on demand after one hour (advanced instance setting `catalogTtlMs`, a positive integer in milliseconds). Persisted `fetchedAt` retains its original age across restore. If refresh fails, last-known-good models remain usable but expired pricing is omitted; it is not silently reused for billing estimates. Prepared calls pin the original generation's prices throughout streaming/retries. There is no background timer or balance API. There is no OAuth flow, arbitrary header editor, protocol autodetection, provider-specific reasoning dialect editor, or balance polling. The endpoint is an operator-selected destination, not a web-fetch tool with public-network-only restrictions.

Focused tests cover catalog defaults/validation, metadata auth and fallback, actual PiAiAdapter mock SSE text/token usage for independent keyed and no-auth routes, native CRUD, partial drafts, invalid raw fields, staged rollback, credential removal, and disposal. Live wrapper verification is performed by the integrating parent and is not implied by these package-local tests. No invariant companion is published because registrations and immutable generations are owned together by this plugin rather than independent observers.
