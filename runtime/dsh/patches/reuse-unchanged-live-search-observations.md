# Reuse unchanged live search observations

## Requirement

Warm session searches must not clone, project and hash every attached Session's entire immutable history when no event was appended. Measurements in the active runtime showed about 1.35 seconds of observation work beyond filesystem listings with eight attached Sessions, despite no cold reads or live index replacements.

## Scope

Pinned to published DSH 0.2.2-rc.3 commit `38a6a5c965aa99ab525161efb7cc5cf1fe62fced`, after the preceding Companion patch series. The SQLite provider retains one derived observation per live Session in a service-owned WeakMap, keyed by object identity and next-log-offset `seq`. Immutable headers/inherited cuts and append-only deeply frozen events make this an exact source revision, not a timed freshness window. Every append rebuilds the observation through the original surface projection path. Cached source observations do not certify a successful database commit; transaction retry still compares actual indexed rows.

## Alternatives

A TTL risks stale searches and does not tie invalidation to committed data. A map keyed only by Session id can reuse stale data after restore or owner replacement. Keeping full snapshots retains unnecessary histories. Fully event-driven incremental indexing can remove the remaining request-time persistence listings but requires a separate lifecycle and persistence-notification design; this patch does not attempt it.

## Security assessment

Search eligibility, filters, ranking, excerpts, error behavior, source reads, cursor generations and index transactions remain unchanged. The cache retains derived search text that the engine already processes; weak keys do not keep detached owners alive. It stores no credentials, new Session events or canonical state. No source log is written. Recreated same-id owners and appended replacement events invalidate safely.

## Verification

Target upgrade: the ported focused SQLite and Host search suites pass. The cache still keys the supported `Session.seq` append-only offset; the existing synchronous observation helper remains unchanged rather than adding another deprecated snapshot reader. New Host tests await asynchronous Remote initialization. No target real-corpus performance or live-profile claim is made. The following timing evidence belongs to the prior base, not a fresh target benchmark.

The focused SQLite suite passes 64 tests including unchanged-owner reuse, append/replacement surfaces, same-id/same-seq recreated owners, restored fork cuts and retry after failed transaction. A real Loader-path test also passes. Paired read-only real-corpus benchmarks use identical private SQLite copies and nine attached surrogate Sessions (about 52,500 events), compare complete ordered result digests, and demonstrate zero repeated snapshots after warmup. Through the actual API search class, selective warm requests fell from about 1.75–1.84 seconds to 0.66–0.73 seconds when combined with the separate API lookahead patch. These are isolated-process observations, not deployed p95 guarantees.

## Compatibility and maintenance

Recheck that Session header and inherited cut remain immutable, seq remains an append-only log offset, and semantic document projection has no mutable external inputs at every upgrade. A future in-place edit API or configurable projection version needs an additional revision key. The first search or first query after an append can still rebuild a complete Session observation. Three persistence listings remain in the API path; this patch is not the final database-only search architecture. No schema, protocol, persisted type or model-visible output changes.

## Upstream discussion

Related upstream observation/reconciliation reports: https://github.com/deepseek-ai/deepseek-harness/discussions/9743 and https://github.com/deepseek-ai/deepseek-harness/discussions/9695. These are context, not proof that upstream reviewed this exact cache patch. Submit the focused diff and benchmark evidence for review before claiming upstream acceptance.
