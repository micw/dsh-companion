# Model option catalog transport

## Requirement

A provider can expose model options on a single picker row while retaining exact model IDs for session selection.

## Scope

This patch targets DSH 0.3.0-rc.4 at `22a53e17f6b4c38096bfa655da76c46f2f9887b3` after the preceding Companion patches. The LLM registry carries option metadata into the Settings Controller’s shared catalog. The Session Controller change is a selection regression test, not a second catalog implementation.

## Alternatives

The published adapter interface can supply exact model metadata, but the registry rebuilds both its discovery and exact-resolution results and the Settings Controller explicitly projects its catalog rows. Extra fields from an external adapter are dropped at those boundaries; the pinned catalog has no decoration hook. The patch extends those existing projections instead of replacing the Settings Controller or introducing a parallel catalog service.

## Provider contract and authorization

An adapter may expose `options` and `optionSelections` on the exact metadata for a visible catalog model. Options define stable IDs, labels, and default values; each complete selection maps values to an exact model ID within the same provider. Adapters must advertise selectable IDs through `listModels`. A row marked `catalogHidden: true` remains available for exact-ID selection but does not appear as a separate row in the Settings Controller catalog. Providers should hide only variants exposed through a visible row. The catalog omits mappings to IDs not advertised by that provider.

The browser catalog adds optional `context: { contextWindow }` to each selection using the listed route’s normalized exact model metadata. If the capacity is unknown or variant metadata is unavailable, the selection remains advertised without a capacity; it does not inherit the base model’s capacity.

## Security assessment

Metadata does not grant permission. Selection still runs the existing session authorization, provider checks, and exact advertised-ID check; the same model ID is persisted and restored. No new request parameters, persistence fields, model-visible input, provider-specific policy, or native UI changes are introduced. Labels and values are public display metadata and must not contain secrets.

## Compatibility and maintenance

The Settings Controller Remote regression test distinguishes the visible base route’s 500,000-token window from its hidden option route’s 872,000-token window, covers absent and failed variant metadata and filters unlisted IDs. The Session Controller test checks that hidden advertised IDs remain selectable and an unlisted ID is rejected without changing the selection. Recheck the adapter normalization and projection on upgrades; retire this patch when the equivalent upstream transport or a suitable published extension seam is available.

## Upstream discussion

[DSH discussion #5663](https://github.com/deepseek-ai/deepseek-harness/discussions/5663) tracks end-to-end Codex speed selection. This patch addresses the related catalog transport gap for provider-defined options without changing the stored model-selection format.
