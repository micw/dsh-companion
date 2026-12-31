# Explicit title refresh uses current model selection

## Requirement

After a user selects another model, explicit title regeneration must use that selection without requiring a normal prompt first. The pinned DSH title service derives manual-refresh routing only from the last request header, which can describe an old imported Session's previous provider/model. Model selection is separately recorded as durable next-request intent.

## Scope

Semantically ported to DSH 0.3.0-rc.4 after the preceding Companion patches. The upstream core Agent model selection replaces the former API-owned pending/lastUsed projection; callers capture the canonical selected route before asynchronous work. DSH `sessionTitle.refresh` accepts an optional third provider/model route argument; existing callers retain the second cancellation argument and logged-request fallback. The route is copied synchronously at invocation so deferred provider execution cannot observe later caller mutations. Companion registers the Agent’s `modelSelectionProjectionDefinition` and reads its shared projection handle, preferring pending selection over lastUsed, and supplies only provider/model. No model selection is consumed, no main-model prompt is sent, and no synthetic request header is appended.

## Alternatives

Reading the last request header reproduces the reported bug until another main-model request runs. Sending a dummy prompt changes history and incurs unrelated model work. A title-domain dependency on the API-owned model-selection projection would invert layering. A webview-supplied route would duplicate authority and require another wire input. The optional title-service argument keeps route resolution in the consumer and reuses the existing canonical projection without new client state or protocol fields.

## Security assessment

The refresh endpoint continues to address the exact live Session and accepts only its existing Session id plus cancellation. Provider/model come from validated DSH-owned durable selection state, not untrusted webview labels. Registration is required at service initialization; an empty selection supplies no override. Explicitly configured auxiliary title provider/model overrides retain their existing priority. Automatic title generation remains bound to its logged main-request route. Cancellation, supersession, fallback, unpin, title normalization and logged provider provenance remain unchanged. No persistent schema or model-visible input format changes.

## Verification scope

Check pending selection before and after restore, last-used and empty selection, cancellation and inherited fork pins. The patch includes provider tests for explicit routing and synchronous capture, and a first-prompt Loader case in which configured title routing takes precedence. The Companion Remote request is unchanged.

## Cumulative catalog ownership

0012 updates the title subsystem reference for both proposal and refresh operations and adds generator type links for title and manual compaction. The final generated Cordis Host Runner API catalog is in 0017. Persistence acknowledgements belong to 0002 and 0016.

## Compatibility and maintenance

The argument is additive and optional, but Companion must ship with the patched service: an older JavaScript implementation would ignore the extra argument and retain the bug. Revalidate the canonical pending/lastUsed projection and title provider override policy on every DSH upgrade. Do not add reasoning effort to the title model identity without an explicit provider contract change. Readable Session logs retain their original headers and selection ordering.

## Upstream discussion

No upstream discussion or PR has been opened for this exact fix. This is an internal pinned runtime patch; submit the reproduction and additive route API for upstream review before public upstream-qualification claims.
