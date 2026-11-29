# Bash execution-local sandbox context

## Requirement

Bash output must report the executor's known sandbox mode even when a CLI succeeds, swallows a permissions error, or fails without a classified sandbox denial.

## Scope

This patch applies to published DSH 0.2.2-rc.3 at commit `38a6a5c965aa99ab525161efb7cc5cf1fe62fced` after the retained preceding Companion patches. Only `@deepseek-ai/dsh-tool-bash` changes: foreground rendering, promoted output reads, settled background outcomes, package documentation, and focused tests.

## Alternatives

### Published extension assessment

The published `tools/post-execute` waterfall receives `ToolExecutionResult`: successful foreground calls have `result.value.sandbox`, and an accepted content transformation runs before canonical `tools/result` observation and Session logging. It could safely decorate foreground results. However, background values expose only a job identifier, promoted values expose rendered output without sandbox metadata, and generic public job snapshots omit sandbox facts. The Bash owner has the actual process facts in `renderJobRead` and `processOutcome`, but discards non-denial sandbox context before these public results exist. Overriding a registry renderer cannot recover omitted execution facts. An external plugin covering all paths would require parsing text, wrapping executors, reconstructing policy, or retaining a second state; none is used. The patch therefore stays with the ground-truth render owners.

## Behavior and model effects

`[sandbox: mode=<mode>]` reports only execution-local executor metadata. It does not imply a denial, enumerate writable paths, promise operating-system access, request approval, or retry a command. Missing metadata produces `[sandbox: context not reported]`, never an inferred unrestricted mode or invented denial flag. The marker is emitted once per rendered result, before existing denial/escalation/interruption/exit markers; exit parsing retains its final marker. Existing denial and escalation text and relative ordering remain unchanged. Mode-only text adds approximately 10–15 model tokens per result without adding system-prompt sections or request serialization fields.

Promoted reads use the process handle's reported mode. Settled background Bash outcomes retain context in the existing job detail, so later `job_output` reads and completion notices use the completed execution's facts rather than a changed Session policy. Immediate background acknowledgements confirm admission only: execution may not have started and no mode is claimed. Generic reads while a background job is still running may likewise have no execution metadata; the settled detail supplies the known context after completion. No structured value schema, Session event type, format migration, provider serialization, or native UI change is introduced.

## Security assessment

No approval, enforcement, allowlist, executor, or authorization code changes. Arbitrary stderr, including `EACCES` with exit code zero, cannot manufacture a sandbox denial. Danger-full-access is reported only when the execution metadata supplies it; it is not a promise that every path is accessible. Extra write roots and cache exceptions remain governed by the actual sandbox policy. Existing classified-denial and escalation markers retain their stronger meaning. No automatic approval or retry is added.

## Verification

The owner-local tests cover all three known modes, absent metadata, successful stdout, swallowed CLI permissions errors with `denied: false`, denial/escalation ordering, exit parsing, promoted reads, settled background detail, and existing foreground/background behavior. A keyless REAL Loader composition boots the source fixture through the existing isolated-home app-boot test launcher, mocks only the external executor and model, and snapshots exact parity between the canonical `tool/result` content and the next model request's tool content. Companion verifies patch hashes, ordering, and exclusive module ownership. The target port preserves randomized job ids, startup failure settlement, scoped native/PTC execution, and the asynchronous Remote initialization introduced upstream. Fresh preparation must apply the complete retained ordered series with whitespace checks to the exact upstream pin before integration.

## Compatibility and maintenance

Model-visible result text changes intentionally for new tool results only; historical canonical results are not backfilled because past effective policy cannot safely be reconstructed. Existing structured tool values and durable event formats remain unchanged. Reassess upstream render ownership and newly published background sandbox facts on each upgrade. Remove this patch when upstream renders the same known-mode context across foreground, promotion, and background settlement, or when a published API exposes all execution-local facts for a disposable external result transformer. No live Runtime activation is part of this change.

## Upstream discussion

No discussion or PR has been opened for this exact behavior. The required upstream topic is consistent execution-local sandbox mode context across Bash foreground, promotion, and background settlement without treating generic CLI errors as denials. `upstreamDiscussion` remains null rather than fabricating an upstream reference.
