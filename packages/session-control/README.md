# Scoped session control

Mount `@dsh-companion/session-control` in the Companion agent preset. Keep the Web bundle's standalone `tool-session-control` row **disabled**. An independently enabled registration would not be owned by this plugin and could survive its removal. The RC4 package is a runtime peer, not another plugin to enable.

By default, ordinary sessions may message another ordinary session with the same canonical creation root. The root is `SessionHeader.cwd`, not the current shell directory or a path prefix. RC4 lists rewind sessions as ordinary; side conversations, subagents, archived sessions, missing roots, and missing or migration-required targets are unavailable. A research/read grant is not a send grant.

An optional deployment configuration can grant specific directions between roots:

```yaml
config:
  crossWorkspaceGrants:
    - from: /work/source
      to: /work/recipient
```

Each cross-root call also needs `allowed-once` from the DSH approval service for the actual caller and tool call. No responder, cancellation, a two-minute approval timeout, or any other answer denies the send. The deployment controls which DSH approval responders it trusts. The tool description requires an explicit user request; this plugin does not infer user intent from chat text.

## RC4 boundary

RC4 exports a plugin, not a standalone delivery function. A private Cordis scope collects its definition. Only a wrapper can enter the active registry. A `tools/pre-execute` listener checks DSH metadata, and a monotonic guard consumes a permit tied to that execution. A skipped listener, a replaced denial, or an invocation outside the pipeline cannot authorize the wrapper. The wrapper repeats the non-activating header lookup before dispatch. A private controller adapter delegates restoration to DSH and checks the actual returned agent before handing it to the upstream tool. DSH owns the receipt, attribution, inbox, activation, history and cancellation behavior. There is no separate session catalog or delivery log.

The DSH header lookup and controller activation are not one atomic operation. If storage changes concurrently, activation may already have started when a mismatched restored identity is rejected. A cancellation cannot retract accepted input. An acceptance receipt does not imply completion or a reply. Recheck registration, pipeline and restoration contracts when changing the pinned DSH version.
