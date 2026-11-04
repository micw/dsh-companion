# Wrapper provider instances

Claude Wrapper Advanced and Codex Wrapper Advanced are optional provider families, like OpenRouter. A clean configuration contains zero instances. Adding, testing, disabling, renaming and deleting instances uses DSH's provider-family operations; the editor and DSH settings surface do not synthesize fixed singleton rows.

Each instance owns a stable provider route, display name, enabled state, wrapper URL, credential reference, retry policy, catalog generation and account projection. Different endpoints and credentials do not share mutable request state. New routes use a family-prefixed opaque instance identity. Model policy may target either the exact provider route or its family.

## Keep existing connections without runtime compatibility code

Additional root fields, including the old flat connection fields, do not prevent loading. The new runtime reads only `instances` and `retiredInstanceIds`; it does not interpret flat fields as a connection, fall back to them, migrate them or synchronize both forms. Prepare the instance entry manually before activating the new runtime. Old and new forms may coexist as a temporary configuration bridge; instance validation and editable API-field validation remain strict. Preserve the plugin entry id, provider route and credential reference; move the previous connection fields under an instance. Do not export credential values or create a second credential merely for this change.

For example, a previous Codex connection:

```yaml
- id: dsh-companion-provider-codex-wrapper-advanced
  config:
    enabled: true
    baseURL: https://codex.example.com
    apiKeyEnv: CODEX_WRAPPER_ADVANCED_API_KEY
```

becomes:

```yaml
- id: dsh-companion-provider-codex-wrapper-advanced
  config:
    instances:
      existing:
        displayName: Codex
        enabled: true
        provider: codex-wrapper-advanced
        baseURL: https://codex.example.com
        apiKeyEnv: CODEX_WRAPPER_ADVANCED_API_KEY
    retiredInstanceIds: []
```

Likewise retain `provider: claude-wrapper-advanced` and `apiKeyEnv: CLAUDE_WRAPPER_ADVANCED_API_KEY` for the previous Claude connection. Carry over explicitly configured retry policies. The instance key identifies the configuration record; the explicit `provider` value is the route already referenced by durable Sessions and must not be changed. Keep any existing custom credential reference rather than substituting the conventional example.

Existing Sessions and model overrides continue to reference the same route. Additional instances receive distinct routes and independent credentials through Save and Test. Deleting an instance retires its identity, does not rewrite Session history and does not remove credentials that the family does not own.

This one-time external configuration edit is deployment preparation, not a persistent legacy/migration branch in the product. Do not modify a running profile as part of a code build. Validate the new configuration, retain the previous runtime for rollback and schedule activation when no Agent or Tool work is running. No endpoint or secret is embedded in the package defaults.
