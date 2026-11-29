# Keyless upgrade data qualification

Run from the Companion root with explicitly selected source trees:

```sh
env -u NODE_OPTIONS \
  DSH_COMPAT_OLD_SOURCE=/path/to/old-dsh \
  DSH_COMPAT_TARGET_SOURCE=/path/to/target-dsh \
  node --test tests/upgrade-data-compatibility.test.mjs
```

Without both source paths, the test explicitly skips. The target's installed tsx dependency supplies esbuild; source aliases resolve through each tree's own TypeScript configuration, not old built libraries. No DSH app, model provider, profile, credential home, or live runtime is opened. Private synthetic evidence is retained under `~/.local/share/dsh-companion/upgrade-data-compatibility-*` (top-level directory 0700; credential/report fixture files 0600; attachment objects retain backend read-only modes).

## Evidence and limits

On old source d83f4ee587d48f9709ff8514c25ce91647aa5126 and the isolated 0.2.2-rc.3 source, ten compatibility checks passed: the outer qualification plus nine subtests. The two separate inventory tests also passed under Node 24.21.0. The actual credential providers select environment before stored on old, stored before environment on target; old rejects environment-shadowed writes while target permits them. Old rejects a foreign top-level YAML field while target accepts and preserves it through a synthetic edit.

The actual old V4 codec writes a baseline turn event that the target reader restores. The actual target Session.append and V4 codec emit job registration, job settlement, team mode and working-directory change envelopes. Each artifact restores with the target reader and is refused by the actual old V4 restoration function using the old generated event vocabulary. Bytes remain unchanged. Explicitly ignorable control envelopes restore on old. A single-event artifact uses a dense sequence coordinate to isolate each refusal.

The actual old JSONL provider writes a disposable artifact; a recursive copy receives a torn tail. Target read serves only committed events without mutation, target write repairs and appends, and the old provider reopens the repaired artifact. The original remains byte-identical. Each required-event case additionally writes through the actual target JSONL provider, copies its artifact, then attempts old provider read and write/append: both refuse without changing bytes or inode.

A prepared synthetic PNG is published with the actual old attachment store, referenced by an old canonical user-message event, copied and resolved through target restoration and attachment reads. Both old/target reads verify the copied bytes. Missing object, mismatched dimensions and corrupted bytes are rejected; the original remains readable. This qualifies closure for that copied image reference, not arbitrary attachment graphs or archive exports. Sharp and native flock resolve against each selected source tree's installed artifacts; bundles preserve Sharp's source-location metadata.

This does not boot the producer plugins, exercise all recovery/compression paths, qualify every event payload, perform image upload/admission normalization, or establish whole-home data compatibility. The new events require no format-version increment to prevent downgrade. Released Companion V3 migration remains owned by the runtime patch qualification and is not changed here.

## Read-only credential conflict inventory

`scripts/credential-conflict-inventory.mjs --config /absolute/private/config.json` is an explicit offline operator action, not an installer hook. Use Node 24.21.0 with `NODE_OPTIONS` unset. It has not been run against live credentials. Config, environment-definition JSON, credential YAML, and any named dotenv files must be regular, owner-owned files with no group/other permissions; symlinks are rejected. Input paths must be absolute. Capture stdout only into a private report.

Example config (all paths are operator-supplied, with no automatic home/profile discovery):

```json
{
  "sourceRoot": "/absolute/qualified-target-source",
  "credentialFile": "/absolute/private/.credentials.yaml",
  "environmentDefinition": "/absolute/private/environment-definition.json",
  "decisions": {}
}
```

Example environment definition:

```json
{
  "processRefs": ["EXAMPLE_API_KEY"],
  "projectEnvFile": "/absolute/private/project.env",
  "userEnvFile": "/absolute/private/user.env"
}
```

Every stored reference must appear in processRefs, including currently absent environment names; omissions fail closed. Run from the exact writer launch environment: the utility cannot discover a remote host's environment or a different launcher's inheritance. Optional projectEnvFile/userEnvFile explicitly select launch-time dotenv layers. Node parseEnv matches the target app-boot parser. Target lookup order is stored, nonempty process, then the first defined project/user entry if nonempty; an empty project entry shadows user. The CLI loads YAML from the explicitly selected target's installed dependency but does not boot its provider or normalize/write the credential document.

Output contains only blocked status, conflict count, reference names and selected source names. Parse, permission and IO failures emit the same fixed value-free JSON and no diagnostics. Exit 0 means all observed conflicts have an explicit accept-stored decision (or none exist), 2 means unresolved conflicts, and 3 means rejected input. A preserve-environment decision remains blocked until a separately approved credential-owner migration removes the stored conflict; the CLI never changes credentials. This is a reference-precedence inventory, not validation of provider record payloads, a complete target boot check, or migration authorization.

Synthetic CLI tests exercise source ordering, empty-project masking, explicit decisions, unchanged credential bytes, incomplete definitions, permission rejection and diagnostic redaction. They require DSH_COMPAT_TARGET_SOURCE and otherwise explicitly skip.

## Rollout conflict policy

1. Keep all writers stopped and snapshot the complete authoritative home before candidate activation. A prior executable alone is not rollback. Once any target-required event exists, restore the matching complete snapshot before using old code; never strip events or label required events ignorable.
2. Before rollout, separately approve a private, local conflict inventory. Enumerate reference names and source-presence flags only, across inherited process environment, configured launch/user environment layers, and managed stored refs. Do not print values, masked previews, hashes, lengths, or full credential documents. The opt-in inventory CLI below implements this without inspecting real credentials during qualification.
3. A reference present in both environment and store is a semantic conflict even if values might match. Block unattended activation until each conflict has an explicit owner decision: prefer the stored credential, or deliberately remove/replace the stale stored entry using an approved credential-owner operation so environment fallback remains effective. Do not silently rewrite credentials during installation.
4. Record names, decisions and completion state only in a private rollout report. Recheck presence after quiescence and before activation. Coordinate desktop, remote extension hosts, source/F5, connector/PWA and import tools so an old writer cannot reopen upgraded data.
5. Foreign top-level fields accepted by target may make the credential document unreadable to old. Preserve the pre-upgrade complete snapshot; do not assume a version-1 credential document is downgrade-compatible. Any credential migration is separately authorized and must never be inferred from these synthetic fixtures.
