# Reuse unchanged live search observations — retired (0010)

## Requirement

Avoid repeatedly projecting the entire history of unchanged live Sessions during search.

## Scope

Removed from the `dsh-v0.3.0-rc.4` series. The Companion bundle disables upstream `session-query-sqlite` and mounts `@dsh-companion/session-search-provider`. It maintains a separate derived index under `companion-search` using live notifications and background reconciliation. The old WeakMap cache keyed by Session object and sequence is not applied to upstream `observeLive`.

## Alternatives

Patching a disabled provider cannot speed up Companion search. Use the published query service and keep exact reads and traces in DSH rather than introducing a second Session store.

## Security assessment

The search index is derived local data, not authoritative history. Preserve DSH access checks and protect indexed text as Session data. The canonical persistent records are JSONL; retiring the cache neither migrates nor deletes them.

## Compatibility and maintenance

Check index catch-up, append, restore, owner replacement and retry behavior on upgrades. Earlier SQLite cache benchmarks and suite counts are historical and do not describe RC4 performance.

## Upstream discussion

[Discussion #9743](https://github.com/deepseek-ai/deepseek-harness/discussions/9743) and [discussion #9695](https://github.com/deepseek-ai/deepseek-harness/discussions/9695) concern observation costs, not acceptance of 0010.
