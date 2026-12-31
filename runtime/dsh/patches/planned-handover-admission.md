# AgentLoop handover admission fence

Pinned to DSH `dsh-v0.3.0-rc.4` (`22a53e17f6b4c38096bfa655da76c46f2f9887b3`).

## Requirement

Close AgentLoop admission synchronously during a managed drain so already-admitted work, maintenance and inbox operations cannot race runtime replacement.

## Scope

`beginPlannedHandover()` closes admission immediately, including Stop, with `AGENT_HANDOVER_UNAVAILABLE`. Drain waits for pending creation/resume wrappers and then live agents to become idle. Release or teardown invalidates a pending drain. Teardown under the lease preserves the pending inbox. This patch has no persistence or wire changes.

## Alternatives

A Companion-only queue or polling for idle cannot account for DSH-owned work already admitted through other entry points.

## Security assessment

This is an in-process primitive for a trusted owner, not shutdown authorization or a process-level fence. Do not expose lease acquisition to unprivileged callers. Preserve Stop semantics for calls admitted before the fence.

## Compatibility and maintenance

Historical 0.2.2-rc.3 scratch validation passed 515 AgentLoop tests and the upstream artifact build and build check. Recheck pending persistent inbox retention and refusal ordering on every upstream update.

## Upstream discussion

None (`null` in the manifest). No public discussion or PR was created. The upstream linkage requirement remains open; this development integration is not release approval.
