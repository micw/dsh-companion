# Explicit Manual Compaction Route Patch Assessment

## Requirement

DSH manual compaction normally uses a configured summary route or inherits the conversation route. A user can select a different Session provider/model after a provider-specific compaction failure, but that pending selection has not produced a new request header and therefore cannot be used for immediate recovery. Companion must not rewrite global compaction configuration or create a second compaction operation.

## 0.3.0-rc.4 semantic port

The explicit summary route is forwarded through the current maintenance reservation and replay-aware compaction engine without restoring retired model-selection APIs. The route is copied before maintenance begins, preserving the invocation's selection across caller mutation. Automatic compaction retains upstream routing and pressure behavior. Focused command and backend regression suites cover command parsing, admission, cancellation, durable markers, and summary execution.

## Scope

The patch adds an optional fourth argument, `ManualCompactionTarget`, after `sourceCommandId` in `CompactionEngine.compactNow()`. The `/compact` command accepts `--provider <id> --model <id>` and forwards that exact route for one manual summary call. The basic backend applies the explicit target ahead of configured and routed summary targets, including its exact-target policy. Without an explicit manual route the backend retains RC4’s configured target and answered-route projection. Automatic pressure and overflow paths receive no override. Existing compaction summary events continue to record the provider and model actually used.

Companion invokes the canonical command with the current durable model-selection projection. It does not retain separate compaction routing state.

## Alternatives

- Changing global compaction configuration around one command would race with automatic compaction and other Sessions.
- Treating a pending model selection as the latest routed request would conflate future routing intent with durable request history.
- Keeping manual compaction fixed to the failed provider would prevent immediate recovery through the existing model picker.

## Security assessment

The command parser accepts only the exact optional flag sequence and non-empty provider/model identifiers. DSH still resolves the named adapter and model through the normal LLM service; the patch adds no credential, endpoint, or arbitrary module input. Manual maintenance admission, cancellation, durable locking, range validation, and event ordering remain unchanged.

## Compatibility and maintenance

The target argument is optional, so existing command callers and compaction providers keep their inherited-route behavior. The public abstract method is pre-stable; every in-repository implementation and generated Cordis catalog is updated together. Every DSH upgrade re-runs command, compaction backend, generated-catalog, Companion editor, and managed-runtime checks.

## Upstream discussion

Before a public Companion release, propose the one-call manual compaction target to DSH upstream. Record the resulting Discussion or PR URL in `runtime/dsh/upstream.json`; internal builds retain `null` until then.
