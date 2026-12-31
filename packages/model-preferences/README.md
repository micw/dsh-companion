# DSH Companion model preferences

`@dsh-companion/model-preferences` is a Cordis plugin that stores durable user choices in the `dsh_companion_model_preferences` DSH storage domain. Clients of the same domain share these choices across sessions and restarts. This plugin neither changes a session's selected model nor writes session events.

## `companionModelPreferences` Remote service

- `list()` returns the committed preferences as an array, in no guaranteed order.
- `set(preference)` replaces the complete record for `(provider, model)`. Omitting `reasoningEffort` clears a previous effort. Empty `options` is valid.
- `reset(provider, model)` removes only that pair. Resetting an absent pair succeeds.

Both mutations resolve without a value after storage acknowledges the change. Failed writes reject without publishing an optimistic update. Invalid stored records fail initialization rather than being silently dropped.

```json
{
  "provider": "example",
  "model": "family/model",
  "options": { "context": "long" },
  "reasoningEffort": "high"
}
```

Use stable, non-secret IDs, not display labels. Clients must pass the base model ID in `model`. The service treats IDs as opaque and does not infer a base model from provider-specific selection suffixes. Clients must reconcile saved options and reasoning effort with the current provider catalog before applying them. The service does not require the provider to be online.

The domain holds up to 256 pairs. IDs must be nonempty and contain no whitespace, control characters or unpaired surrogates. Maximum lengths in UTF-16 code units: provider 128, model 512, reasoning effort 64, option key 64, option value 128. `options` is a string-to-string object with at most 16 entries; `__proto__`, `prototype` and `constructor` are reserved keys.

Run `pnpm --filter @dsh-companion/model-preferences test` to build the plugin and check the generated descriptors and storage behavior.
