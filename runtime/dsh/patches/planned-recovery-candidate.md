# Durable planned recovery admission

Pinned to DSH `dsh-v0.3.0-rc.4` (`22a53e17f6b4c38096bfa655da76c46f2f9887b3`).

## Requirement

Continue a specifically planned interruption in the same DSH session without re-enqueuing continuation after a retry or confusing user Stop with planned interruption.

## Scope

`beginPlannedInterruption()` tags an aborted Turn with a nonce. The exclusive writer checks the local `turn/end` and flushes `agent/handover-checkpoint`. Recovery checks Session identity, nonce, sequence and inherited boundary before publishing the Session. `agent/handover-admitted` contains the continuation message itself. The persisted Session Data service flushes and reads back the receipt before wake; retry recognizes an existing matching receipt without inserting another message.

The in-process `recoverPlannedSession` controller path uses the recorded preset and rejects archived, active or subagent-owned Sessions. The SDK validates the `planned-handover` abort reason and nonce. The V4 catalog and schema record the `2026-11-29-planned-recovery-admission` transition after 0002.

## Alternatives

An ordinary queued user message cannot prove durable admission or distinguish retries from previously claimed work. A separate receipt and message can tear across a crash.

## Security assessment

Bind recovery to the exact durable tail and write ownership; do not treat an arbitrary host prompt as recovery input or acknowledge delivery simply because admission is durable. Reject unsafe or altered state without waking the driver. Keep the installer enablement gate off.

## Compatibility and maintenance

Readers that do not recognize these required JSONL events must refuse them; executable rollback is not necessarily safe once these records exist. Recheck older-reader refusal without mutation, durable-before-wake and retry behavior, and catalog acknowledgements at upgrades.

## Upstream discussion

None (`null` in the manifest). No public discussion or PR was created. The upstream linkage requirement remains open; this development integration is not release approval.
