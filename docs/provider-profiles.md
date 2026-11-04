# Provider profiles

DSH Companion loads one optional OpenAI-protocol provider bundle. The bundle registers four profile families using separate Loader configuration entries. Each family supports zero or multiple independent instances; the Advanced Wrapper bundles remain separate.

| Profile | Family / existing route prefix | Settings namespace | Default inference | Discovery and accounting |
|---|---|---|---|---|
| OpenAI | `openai` | `dsh-companion-provider-openai` | Responses | Available model IDs enriched by the installed Pi OpenAI catalog; no invented account balance or monetary usage |
| OpenRouter | `openrouter` | `dsh-companion-provider-openrouter` | OpenRouter's maintained Chat Completions integration | Existing rich model catalog, pricing, key usage and limit integration |
| TensorX | `tensorx` | `dsh-companion-provider-tensorx` | Chat Completions only | `/models` determines availability; `/model/info` contributes limits and capabilities; undocumented price units are not treated as USD |
| Custom | `openai-compatible` | `dsh-companion-provider-openai-compatible` | Explicit Chat Completions or Responses | Standard `/models` or explicit model metadata; conservative defaults for unknown capabilities |

The optional package is `@dsh-companion/provider-openai-compatible`; its profile exports are `./profiles/openai`, `./profiles/openrouter`, `./profiles/tensorx` and `./profiles/custom`. The OpenRouter engine remains an internal workspace dependency, not a second loaded product bundle. Runtime staging follows that dependency without adding it to the profile's bundle list. This preserves the specialized OpenRouter behavior without copying its data plane.

## Configuration continuity

Existing OpenRouter and Custom entry IDs, instance IDs, settings namespaces, provider routes, credential references and model-policy keys remain unchanged. No runtime migration or profile autodetection is needed. Existing configuration belongs to its original profile; changing the endpoint or display name cannot silently switch its interpretation to another profile. Create another instance in the desired family instead.

The new OpenAI and TensorX families start empty. Their profile defaults supply the official API root and protocol; an API key is required. Both named profiles derive model metadata exclusively from discovery and expose no manual model override setting. Previously stored override fields are retained but do not influence their catalogs. Custom permits private/local HTTP endpoints and no-auth operation, with an explicit API root and protocol. Keys remain in DSH's credential store and never enter editable configuration or viewing state.

## TensorX metadata

TensorX deployment metadata can repeat the same available model ID. The profile joins only IDs returned by authenticated `/models`; metadata cannot introduce unavailable models. Limits use conservative minima across deployments. A capability is enabled only when every matching deployment explicitly supports it. Missing fields retain conservative limits/capabilities rather than inheriting a more capable sibling deployment. There is no operator-editable model metadata override for TensorX.

TensorX's [prompt-caching documentation](https://docs.tensorx.ai/api-reference/prompt-caching.md) identifies `/model/info` as the API source for the same prices shown by the public USD model catalogue. The profile caches these prices per instance/model and calculates call-scoped estimated USD accounting from actual usage. Cached prompt tokens are a subset of raw `prompt_tokens`; after the SDK separates them, uncached input, cache reads, cache writes and output are charged once at their respective rates. Reasoning is already included in completion tokens and is not added again. Missing required rates produce unknown cost, not zero. A call retains its captured price generation so later price refreshes do not rewrite earlier accounting. OpenRouter's reported accounting continues to use its dedicated engine. Neither these estimates nor token rate-limit headers represent an account balance.

TensorX reasoning controls are model-family-specific, as described in the [reasoning reference](https://docs.tensorx.ai/api-reference/reasoning.md). DeepSeek V4 requires `chat_template_kwargs.thinking`; a generic OpenAI effort field alone does not enable it. The integration offers effective model-supported levels rather than advertising every generic level. The live endpoint rejects DeepSeek `medium` despite the documented alias, so previously selected low/minimal/medium values are dispatched as the documented effective `high` value without rewriting Session selections. Qwen uses low/medium/xhigh and cannot disable thinking; other supported families retain their documented switches. The maintained SDK owns request construction and streaming; its public payload hook fills the top-level effort where chat-template compatibility does not emit both fields.

Quantization is read-only deployment metadata from `model_info.quantization`, not a per-request setting. A consistent published value is shown in the model description. Missing or conflicting deployment values are not replaced with a guessed format. See the [quantization reference](https://docs.tensorx.ai/api-reference/quantisation.md).

## Validation

Keyless tests cover all four registrations, profile defaults, unchanged route/config ownership, metadata joining, malformed responses, authentication rejection, independent credentials, rollback, strict protocol/model validation, actual SDK streaming, usage, cancellation and disposal. Real API tests require matching credentials; a Custom proxy or wrapper test must never be reported as a direct official OpenAI authentication test. Metadata-only Save and Test does not generate an inference request.
