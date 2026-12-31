# Session search API first-page lookahead — retired (0011)

## Requirement

Report whether more authorized, distinct Session hits exist without exposing hidden results. The historical optimization reduced repeated corpus reconciliation by asking for 21 hits on the first call.

## Scope

Removed from the `dsh-v0.3.0-rc.4` series. The stock Session Controller starts with `SESSION_SEARCH_RESULT_LIMIT` (20), follows provider cursors as needed and returns at most 20 hits. `hasMore` still requires an additional authorized result. RC4 does not carry the 21-first probe or the special fallback from 21 to 20.

## Alternatives

Companion uses a background search index instead of the upstream SQLite provider that motivated the optimization. Keep upstream paging rather than maintaining a special page-size negotiation in the Host API.

## Security assessment

A provider cursor alone cannot establish that another distinct, visible result exists. Authorization, source membership, deduplication, cursor checks and cancellation remain with DSH.

## Compatibility and maintenance

Recheck visibility, duplicates, capped providers and cursor budgets on upgrades. A second page can still be necessary. Historical timings and call counts for the old provider and patched API are not RC4 measurements.

## Upstream discussion

[Discussion #9743](https://github.com/deepseek-ai/deepseek-harness/discussions/9743) is historical context, not evidence that upstream adopted the first-page optimization.
