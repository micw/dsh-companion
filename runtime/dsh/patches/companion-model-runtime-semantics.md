# Companion Model Runtime Semantics Patch Assessment

## Requirement

DSH Companion needs provider-neutral monetary accounting and model-status snapshots, exact model capabilities and selection intent, provider-family instance operations, turn identity for wrapper accounting, current V4 persistence, and migration of the Companion V3 extensions. DSH must continue to own Session, LLM routes, projections, Remote services, and durable history.

## Scope

The patch adds optional V4 settlement fields and their persistence acknowledgement, translates the retired Companion V3 accounting/status stream variants during V3→V4 migration, projects exact input modalities and context windows through the Settings Controller model catalog, provides provider-family operations, and maps provider-owned accounting through pi-ai. The 0.3.0-rc.4 port uses the upstream Agent-owned durable model selection and captured step selection instead of reinstating the retired Session Controller pending-selection machinery. Existing released-format records and their schemas remain immutable.

## Alternatives

A Companion-owned Session or route registry would create forbidden parallel state. Provider-specific accounting in the UI would not survive restore. Dropping V3 extensions would lose released user data. The patch is therefore limited to DSH-owned APIs and persistence paths that cannot yet be supplied by external plugins.

## Security assessment

Accounting validation rejects malformed amounts and never invents unknown values. Provider-family Remote projections exclude credential values and serialize mutations per family. Status metadata is diagnostic and never model-visible. V3 migration validates the resulting V4 generation before publication. All four provider-family/instance Remote administration endpoints are explicitly `owner-only` in LiveShare, including redacted metadata reads: configured instance names, endpoints and configuration are not reader model-catalog data. Save/test and deletion cannot be granted to share viewers through the core reader roles.

## Compatibility and maintenance

The settlement fields added by 0002 are optional V4 extensions. This is not a rollback guarantee for the complete series: 0016 introduces required events. V3 conversion removes legacy accounting/status chunks, attaches the last accounting snapshot to a usage or finish chunk (rejecting an absent target), and retains timed statuses. JSONL generation checks settlement accounting against the assembled stream, validates timed statuses and checks agreement when stream statuses are present. Focused LLM, pi-ai, token-meter, Agent Loop, Session Controller, migration, persistence, Gateway, and provider tests cover the affected paths. The 0.3.0-rc.4 port preserves upstream captured-route preparation, adapter-default intent, retry recovery, tool admission, and pi-ai prefix-digest replay. Normal Agent requests retain one model-hidden Turn identity across retries and steps; a later Turn gets a new identity. The provider-family operations remain registration, family listing, instance listing, save/test, deletion, and change notifications; family serialization and redaction are unchanged. Six family-operation failure codes are declared in the target's closed LLM failure-code catalog. Persistence is regenerated from target types and acknowledged by the new additive `2026-10-10-companion-assistant-accounting-status` successor; no existing acknowledgement is rewritten. Reassess each sub-capability on every DSH upgrade.

The `modelCost` Session projection commits known costs only when a normal Turn closes. For Turns with settlements, `accountedTurns` counts complete coverage, `partiallyAccountedTurns` counts valid Turns with both priced and unpriced settlements (omitted when zero), and `unaccountedTurns` counts Turns without trustworthy totals. Missing prices are never reconstructed. A final Turn-scoped snapshot replaces earlier calls and covers missing settlements; malformed accounting or invalid lifecycle transitions discard the Turn’s costs. `deriveTurnCost` still requires complete coverage. A same-Step retry without `llm/retry` requires a context-window overflow attempt, durable surface replacement, and a fresh request header. Projection state version 4 forces a history replay rather than reusing version 3 totals. No stored Session event changes are required.

## Historical 0.2.2-rc.3 evidence (not RC4 results)

The partial-accounting regression suite covered live projection, version 3 history replay, version 4 checkpoint suffix replay, optional wire and checkpoint count validation, same-Step recovery after repeated prune replacements, and rejection of duplicate settlements. The isolated token-meter suite passed under Node 26.12.1 (8 files, 147 tests).

Under Node 24.21.0 with `NODE_OPTIONS` unset, the focused target suite passed **89 files, 2,229 tests, one upstream skip**. It covers LLM accounting/status/provider topology, pi-ai conversion and adapter behavior, token-meter costs and lifecycle, captured model selection, admission and retry, loop failure/resume/fork, Session Controller model catalogs, the complete V3→V4 migration package, and JSONL admission/publication. The captured-selection retry regression additionally checks stable Turn identity across retries and distinct identity on the next Turn. Token-meter teardown checks include the added canonical `modelCost` projection. Running the same JSONL tests under Node 26.12.1 exposes a Zstandard compressed-prefix fixture mismatch; the exact failing case passes under Node 24.21.0. This port does not change compression to hide that toolchain difference.

LiveShare classification and real RemoteAccess policy tests passed separately (3 files, 48 tests), including provider administration denial for both view and write tiers on global and Session resources and absence from reader grants. The LiveShare Client compiler completeness gate passed with all four new Remote endpoints explicitly classified. The persistence generator and additive compatibility-record command passed. Full artifact/build and ordered-series catalog freshness are integration checks coordinated by the lead, not implied by the focused test result.

## Upstream discussion

No upstream discussion or pull request is linked yet. Before public release, split the retained capabilities into reviewable upstream proposals and record their URLs in the manifest.
