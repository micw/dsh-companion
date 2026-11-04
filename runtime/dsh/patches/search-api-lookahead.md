# Session search API lookahead in the first page

## Requirement

The API returns at most twenty authorized Session hits and a hasMore flag. Requesting twenty provider hits forces a second complete provider search to discover an authorized twenty-first hit. With the pinned SQLite engine, each provider call repeats corpus reconciliation. A live measurement of `x` took 4.23 seconds with two provider calls, compared with about 2.06 seconds for selective queries.

## Scope

Pinned to DSH 0.2.0-rc.2 commit `639ed015397290b3745d163aafe02ffee4aa3f84`, after the preceding Companion series. The API initially requests twenty-one hits, still returns only twenty, and derives hasMore from an authorized distinct lookahead. If the provider rejects twenty-one as too large, it tries twenty, then retains the existing bounded halving behavior. This changes neither the wire protocol nor query/ranking semantics.

## Alternatives

Returning the provider's cursor as hasMore without checking authorization can misreport hidden or duplicate-only continuation. Removing the corpus visibility snapshot or caching it by TTL risks access and freshness changes. This patch retains those checks and the original paging fallback instead of introducing a new provider capability API.

## Security assessment

Every returned and lookahead hit still passes corpus membership, identity, event type, surface and deduplication checks. Stale cursors, repeated cursors, oversized pages, cancellation and the hundred-call work budget retain their previous handling. Providers limited to twenty pay one rejected twenty-one probe before their existing paging; a successful twenty-one-capable provider normally needs only one call. No log, credential, model route or persistent Session changes.

## Verification

Focused host search tests exercise twenty-one authorized hits in one provider call, capped providers at ten/twenty, invalid-page failures, visibility, cancellation, stale cursors and work budgets. Paired real-data tests execute the original and fixed API search classes with original/fixed query engines and identical copied indexes, comparing ordered result digests. Warm `x` fell from about 3.58 seconds with two provider calls to 0.77–0.82 seconds with one call; selective queries also benefit from the separate live-observation cache. First-query rebuild and filesystem listing costs remain.

## Compatibility and maintenance

Recheck provider maximum-page behavior and the meaning of authorized lookahead on upgrades. Result limit remains twenty, snippets retain the existing bound, and source visibility is established per API operation. This patch does not merge title/content searches, change archive behavior, or remove request-time persistence discovery.

## Upstream discussion

Related observation cost report: https://github.com/deepseek-ai/deepseek-harness/discussions/9743. This exact API lookahead optimization has not been accepted upstream; submit its focused regression and measured call-count reduction for review. Existing discussion is context only.
