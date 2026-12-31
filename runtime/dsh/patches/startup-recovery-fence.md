# AgentLoop startup recovery fence

Pinned to DSH `dsh-v0.3.0-rc.4` (`22a53e17f6b4c38096bfa655da76c46f2f9887b3`).

## Requirement

Prevent normal session work from starting before a planned recovery has been verified in a replacement process.

## Scope

`startupClosed` defaults to false. When set, normal admission remains closed until the trusted owner uses `claimStartupRecovery()` and commits once. Each recovery must match its checkpoint, have persistence and claim a distinct Session. Commit waits for outstanding resumes, opens admission only on success and then releases staged driver wakes. Failure keeps the fence closed; teardown preserves the inbox. This is not a transaction that rolls back previously written receipts.

The patch includes RC4 configuration and subsystem references and the cumulative generated Cordis Host Runner API catalog for the ordered series.

## Alternatives

Fencing only in the supervisor or checking after startup leaves a window in which DSH could admit work before the candidate establishes recovery state.

## Security assessment

This fence augments, not replaces, trusted launch input and exclusive process ownership. Recovery failure must not become ordinary admission. Never enable planned activation based on package presence alone.

## Compatibility and maintenance

A historical 0.2.2-rc.3 scratch distinct-binary smoke exercised old-owner exit, refusal before publication, and one durable admission and completed continuation. The fixture-only executable change does not belong in the release series. Recheck startup ordering on every upstream update.

## Upstream discussion

None (`null` in the manifest). No public discussion or PR was created. The upstream linkage requirement remains open; this development integration is not release approval.
