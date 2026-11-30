# Model option catalog transport

## Requirement

A provider can expose model options on a single picker row while retaining exact model IDs for session selection.

## Scope

This patch targets DSH 0.2.2-rc.3 at `38a6a5c965aa99ab525161efb7cc5cf1fe62fced` after the preceding Companion patches. Only the LLM registry and Session Controller catalog change.

## Alternatives

The published adapter interface can supply exact model metadata, but the registry rebuilds both its discovery and exact-resolution results and the Session Controller explicitly projects its catalog rows. Extra fields from an external adapter are dropped at those boundaries; the pinned catalog has no decoration hook. The patch extends those existing projections instead of replacing the Session Controller or introducing a parallel catalog service.

## Provider contract and authorization

An adapter may expose `options` and `optionSelections` on the exact metadata for a visible catalog model. Options define stable IDs, labels, and default values; each complete selection maps values to an exact model ID within the same provider. Adapters must advertise selectable IDs through `listModels`. A row marked `catalogHidden: true` remains available for exact-ID selection but does not appear as a separate row in the Session Controller catalog. Providers should hide only variants exposed through a visible row. The catalog omits mappings to IDs not advertised by that provider.

The browser catalog adds optional `context: { contextWindow }` to each selection using the listed route’s normalized exact model metadata. If the capacity is unknown or variant metadata is unavailable, the selection remains advertised without a capacity; it does not inherit the base model’s capacity.

## Security assessment

Metadata does not grant permission. Selection still runs the existing session authorization, provider checks, and exact advertised-ID check; the same model ID is persisted and restored. No new request parameters, persistence fields, model-visible input, provider-specific policy, or native UI changes are introduced. Labels and values are public display metadata and must not contain secrets.

## Compatibility and maintenance

The Session Controller Remote regression test distinguishes the visible base route’s 500,000-token window from its hidden option route’s 872,000-token window, covers absent and failed variant metadata, and verifies that advertised hidden IDs remain selectable while unlisted IDs are filtered and rejected. Recheck the adapter normalization and projection on upgrades; retire this patch when the equivalent upstream transport or a suitable published extension seam is available.

## Upstream discussion

[DSH discussion #5663](https://github.com/deepseek-ai/deepseek-harness/discussions/5663) tracks end-to-end Codex speed selection. This patch addresses the related catalog transport gap for provider-defined options without changing the stored model-selection format.
