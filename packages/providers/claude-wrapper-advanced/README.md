# @dsh-companion/provider-claude-wrapper-advanced

Optional DSH Companion provider for an independently operated Claude Wrapper Advanced `/wire/v1` service. It strictly validates `info`, `models`, `usage`, and `responses`; registers independently configured DSH routes; persists catalog LKG state through Companion; follows settings, credentials, and model policy; and projects quota windows into provider-account state.

The native family is `claude-wrapper-advanced` (Claude Wrapper Advanced), with zero or more independently named instances. Each instance owns its route, credential reference, catalog cache, and account publisher. Model IDs remain native wrapper IDs.

The adapter serializes DSH history into OpenAI-chat-like messages with tools, text-only or image-bearing tool results, and user images. It sends the DSH Session identity separately from the logical Turn cost scope. `thinking_progress.tokens` becomes transient `reasoning-token-progress` status with an estimated basis; final `done.usage.thinking` becomes `reasoningTokens` only when the wrapper marks it reported. The wrapper exposes no replay payload, so none is fabricated.

Validated non-null costs with `scope: call | turn` become virtual USD `ModelCallAccounting`. USD is rounded once to safe integer nanos, and the wrapper counter epoch is retained as the tariff version. Null amount, null/unknown scope, or unsafe nanos emits no accounting. `by_model` remains validated private diagnostics.

## Configuration

The installed family starts with `instances: {}` and `retiredInstanceIds: []`: no endpoint, singleton route, or credential is inferred. Create instances through the native DSH provider-family API. Save and Test validates `info`, `models`, and `usage` before persisting configuration. API keys live only in DSH credentials, never in settings. Newly created routes are `claude-wrapper-advanced-${instanceId}`; renaming does not change them. Deleted IDs are retired.

Additional root fields are ignored: old flat configuration may coexist with `instances` without preventing loading, but is neither interpreted nor synchronized. Populate an instance manually to retain the connection, preserving the former route and credential reference explicitly so existing session routing remains valid. For example (no secrets):

```yaml
- name: '@dsh-companion/provider-claude-wrapper-advanced'
  config:
    instances:
      retained-work:
        displayName: Claude Work
        enabled: true
        provider: claude-wrapper-advanced
        baseURL: https://wrapper.example
        apiKeyEnv: CLAUDE_WRAPPER_ADVANCED_API_KEY
    retiredInstanceIds: []
```

`retained-work` is an opaque, stable instance ID, not a display name. Remove the old root-level fields; unknown configuration fields are rejected, not migrated. Each instance requires an explicit HTTP(S) service root and stable route and credential references. Model policy evaluates the instance route first, then falls back to the family policy. Disabling or deleting one instance removes only its route, catalog, and account state. Captured calls retain their client/catalog generation; their late quota observations cannot update a replacement account generation.

Native draft configuration accepts only `baseURL` and `retryPolicy`; display name, enablement, and credential replacement use the canonical DSH instance fields. Credential replacement is staged after the connection test and rolled back if the settings write fails. Externally owned credential references are never deleted.

## Model Experience

The provider adds no prompt or tools of its own. It forwards DSH messages, system content, image attachments, and tool schemas.

### Token effect

No fixed addition; request size follows the forwarded Session content. Each image occurrence gains DSH's canonical attachment handle immediately before its image, including its existing attachment ID and preview dimensions. These deterministic labels derive from logged attachment references without changing Session history or creating another image inventory. Offloaded images retain DSH's text placeholder instead of sending pixels.

### KV Cache effect

The wrapper and Claude CLI own cache behavior. Final cache read/write counters are passed through when reported.

## Known Limitations and Deferred Work

- Requires wire cost fields `scope: call | turn | null`, positive-integer-or-null `covered_requests`, stable UUID `epoch`, and `thinking_basis`; older deployments fail strict validation instead of guessing semantics.
- Turn-scoped costs rely on the patched DSH replacement contract; the wrapper owns epoch coverage.
- `by_model` can contain internal CLI work and is not exposed yet.
- Thinking progress is estimated and transient, never a replacement for final reasoning usage.
- The wire cannot enforce DSH output caps. `maxTokens` remains unsupported for normal calls; compaction and auxiliary session-title requests follow the best-effort adapter convention and omit their caps so DSH compaction and title generation can run.
- No native replay exists.
- Public packaging remains deferred.
