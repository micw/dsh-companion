# Reproducible SEA bootstrap and exact Node target

## Requirement

Independent builds with the same backend input identity must produce the same immutable payload. A random SEA main filename and floating target Node patch version violate that property and make frontend-only upgrades fail the installed-manifest comparison.

## Scope

Pinned to published DSH 0.2.2-rc.3 commit `38a6a5c965aa99ab525161efb7cc5cf1fe62fced`. The patch changes the reviewed pnpm patch for `@yao-pkg/pkg@6.21.0` so enhanced SEA uses the relative bootstrap filename `sea-main.js` with an explicit child-process working directory equal to its securely created SEA configuration directory. It updates the corresponding lockfile hash. The DSH executable-builder parser admits exact three-component Node targets, with focused CLI tests; Companion selects one exact Node version. Browser CSS virtual IDs and Lightning CSS hash filenames use repository-relative paths while physical file reads, watching and ownership checks retain absolute resolution. The SEA closure excludes pnpm's `.modules.yaml` installation index, whose pruning timestamp is not a runtime input.

## Alternatives

A fixed global temporary directory would create concurrency and ownership hazards. Disabling manifest equality or using Extension versions as Runtime identities would discard integrity or reintroduce unnecessary backend restarts. Bytecode flags do not affect this source-based enhanced-SEA route. Package-level hooks do not expose its reconstructed main filename.

## Security assessment

Secure temporary-directory allocation, source/asset integrity, archive bounds, and authenticated Runtime ownership are unchanged. The embedded filename becomes relative and blob generation explicitly selects the private temporary directory as its working directory. A Node 24 proof caught that the old patch incorrectly assumed pkg already selected that directory; this port fixes the missing working-directory argument rather than relying on the caller's cwd. Exact Node targeting removes an unrecorded floating toolchain input. No Session, credential, network authorization or Agent loop behavior changes.

## Compatibility and maintenance

The target CLI suite passes exact-version acceptance and incomplete-version rejection. The target CSS port retains the new package-asset URL rewriting and absolute watch/read paths; it changes only virtual ids and hash filenames. Two Node 24.21 preparation blobs generated in independent private directories with explicit cwd have equal SHA256 `b787a08269b406ae130b2cf81ebc7ee7556e772a34504cc39958e30ede02af0b`. This bounds evidence to bootstrap-blob generation, not the entire packaged payload. Recheck the patched sea.js working-directory argument and Node's relative-main handling at every pkg/DSH upgrade. Frozen installation must accept the new dependency patch digest. Two independent full Runtime builds must compare every declared artifact before release; a cache hit alone is not reproducibility evidence. Companion's builder/script inputs change the semantic Runtime ID once, avoiding collisions with previously published non-reproducible payloads.

## Upstream discussion

No upstream discussion has been opened yet. This is an internal reviewed build-tooling patch; publish an upstream issue/PR about canonical SEA main filenames and exact SDK target versions before a public upstream-patch qualification claim.
