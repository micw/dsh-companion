# Warm session search performance fix

## Scope

The first focused fix retains existing token-phrase content search, visibility, ranking and snippets. It does not implement unified metadata/content search or background index maintenance. The managed runtime patch series contains two independent patches: [unchanged live observations](../runtime/dsh/patches/reuse-unchanged-live-search-observations.md) and [API lookahead](../runtime/dsh/patches/search-api-lookahead.md).

An unchanged Session owner reuses its derived documents and fingerprint while its immutable append-only log offset is unchanged. Owner identity prevents reuse across restore/replacement. Appends, including replacements of older messages, rebuild through the original document extractor. The API requests one extra authorized hit in its first page instead of issuing a second complete search just to determine hasMore. Providers with lower page limits retain bounded fallback and all existing hit checks.

## Verification and measured result

The local DSH source fix is on `fix/session-search-warm-refresh`. Tests cover unchanged reuse, append/surface invalidation, restore/fork inherited cuts, same-id/same-offset replacement, snapshot-capture races, transaction failure recovery, authorized lookahead and capped-provider fallback. Complete ordered result hashes matched in paired before/after benchmarks using private copies of the actual search database and nine isolated attached Sessions, about 52,500 events. Source session files were opened read-only. This cohort is reproducible from index-missing Sessions, not a claim to reproduce the active runtime's exact heap.

Representative warm API measurements (two passes after initialization):

| Query length (`x` → `xy` → `xyz` → `xyzx`) | Original API | Fixed API |
| --- | ---: | ---: |
| 1 | 3,577–3,586 ms | 765–820 ms |
| 2 | 1,805–1,809 ms | 663–710 ms |
| 3 | 1,769–1,806 ms | 673–698 ms |
| 4 | 1,752–1,816 ms | 675–680 ms |

For unchanged Sessions, full-history snapshot calls fell from nine per provider call to zero after the first observation. Query `x` fell from two provider calls to one. Initial fixed request still took about three seconds to build the live TEMP index; no first-search speedup is claimed. Three persisted-corpus listings remain, accounting for most remaining warm request time. Active appends also still require whole-owner document rebuilding; this is not the final incremental-index architecture.

Results are private local diagnostics under `build/search-diagnostics-install/fix-api-benchmark.jsonl`. The development-only paired benchmark helper requires locally built `search-performance-baseline.mjs` and `search-performance-fixed.mjs` beside the query provider's built entry, and `search-api-baseline.mjs`/`search-api-fixed.mjs` beside the API entry when `API_BENCH=1`. It captures one SQLite backup, makes each arm's database from that backup, reads source logs without writes, asserts matching ordered result digests, and asserts no repeated fixed-owner snapshots. A changing corpus invalidates the paired assertion instead of silently producing a comparison. Those artifacts are isolated benchmark builds, not installed runtime files.

Validation status: the two focused DSH files pass 96 tests (64 SQLite, 32 API); the keyless Loader-path smoke passes; both affected Host TypeScript programs pass; README translation pairing is consistent; Companion patch/diagnostic checks pass 16 tests; all eleven runtime patches apply cleanly to the pinned upstream. The broad `test:gui` run is not green: 9,515 tests passed, one skipped and three failed in untouched account currency formatting, expecting `¥1,234.56` but receiving `¥1.234.56`. The formatter uses ambient `toLocaleString()` grouping. Those failures were inspected and were not changed as part of this search fix; they remain a release-validation caveat.

## Deployment status

The new patches are registered with exact SHA-256 digests and assessments against the pinned upstream. They are not installed into the active managed runtime. No runtime restart or hot replacement of its implementation was performed to benchmark them. Temporary timing probes are maintained separately from the product.

A normal managed runtime build creates a new runtime identity. Release packaging requires reviewed commits and a clean tracked tree, plus the normal packaging smoke. Do not overwrite immutable installed runtime artifacts or describe an isolated benchmark as an active-runtime test. A source-controlled hot patch could technically replace private methods, but it is not the rollout path for this fix; activation must use the supported runtime build/handover and preserve/restore Sessions.

## Remaining work

The larger unified-search design remains separate: one host result list covering metadata and message content, filters before ranking/limit, reliable incremental index maintenance, and explicit loading/failure behavior. The current fix removes measured redundant work without changing those product semantics. Related upstream discussion links in the assessments are context; they do not assert acceptance of these exact patches.
