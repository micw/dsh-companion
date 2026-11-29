# Explicit title refresh uses current model selection

## Requirement

After a user selects another model, explicit title regeneration must use that selection without requiring a normal prompt first. The pinned DSH title service derives manual-refresh routing only from the last request header, which can describe an old imported Session's previous provider/model. Model selection is separately recorded as durable next-request intent.

## Scope

Semantically ported to DSH 0.2.2-rc.3 after the preceding Companion patches. The upstream core Agent model selection replaces the former API-owned pending/lastUsed projection; callers capture the canonical selected route before asynchronous work. DSH `sessionTitle.refresh` accepts an optional third provider/model route argument; existing callers retain the second cancellation argument and logged-request fallback. The route is copied synchronously at invocation so deferred provider execution cannot observe later caller mutations. Companion reads DSH's canonical `modelSelection` state, preferring pending selection over lastUsed, and supplies only provider/model. No model selection is consumed, no prompt is sent, and no synthetic request header is appended.

## Alternatives

Reading the last request header reproduces the reported bug until another main-model request runs. Sending a dummy prompt changes history and incurs unrelated model work. A title-domain dependency on the API-owned model-selection projection would invert layering. A webview-supplied route would duplicate authority and require another wire input. The optional title-service argument keeps route resolution in the consumer and reuses the existing canonical projection without new client state or protocol fields.

## Security assessment

The refresh endpoint continues to address the exact live Session and accepts only its existing Session id plus cancellation. Provider/model come from validated DSH-owned durable selection state, not untrusted webview labels. Missing model-selection projection fails explicitly rather than silently using a different model. Explicitly configured auxiliary title provider/model overrides retain their existing priority. Automatic title generation remains bound to its logged main-request route. Cancellation, supersession, fallback, unpin, title normalization and logged provider provenance remain unchanged. No persistent schema or model-visible input format changes.

## Verification

Companion tests use DSH's real canonical selection fold and title provider service: old header A then pending B; both live and restored logs; pending B followed by an in-flight mismatching header A and restore; selection without a header; last-used route without pending intent; missing projection; cancellation and inherited fork title behavior. Tests assert the pending selection remains intact and request headers are not synthesized. DSH tests cover explicit/no route with and without headers, mutation-safe capture, unchanged later automatic routing and the existing provider lifecycle. The first-prompt LLM Loader composition passes an explicit route while a configured title route remains authoritative. Generated service docs and the tool-cordis API catalog carry the optional argument; the Companion Remote request remains unchanged.

## Cumulative catalog ownership

This ordered patch also carries the final generated service/title documentation and tool-cordis API catalog for the complete preceding series. Its generator delta adds title and manual-compaction type links after patch 2's provider-family links. This placement deliberately depends on patches 2, 3, and 6; it avoids stale intermediate generated outputs while preserving separate semantic source patches. Generated persistence schema/catalog/migration acknowledgements remain owned by patch 2.

## Compatibility and maintenance

The argument is additive and optional, but Companion must ship with the patched service: an older JavaScript implementation would ignore the extra argument and retain the bug. Revalidate the canonical pending/lastUsed projection and title provider override policy on every DSH upgrade. Do not add reasoning effort to the title model identity without an explicit provider contract change. Readable Session logs retain their original headers and selection ordering.

## Upstream discussion

No upstream discussion or PR has been opened for this exact fix. This is an internal pinned runtime patch; submit the reproduction and additive route API for upstream review before public upstream-qualification claims.
