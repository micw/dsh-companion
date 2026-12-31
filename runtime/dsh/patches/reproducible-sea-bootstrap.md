# Reproducible SEA bootstrap and exact Node target

## Requirement

Independent builds with the same backend input identity must produce the same immutable payload. A random SEA main filename and floating target Node patch version violate that property and make frontend-only upgrades fail the installed-manifest comparison.

## Scope

Pinned to published DSH 0.3.0-rc.4 commit `22a53e17f6b4c38096bfa655da76c46f2f9887b3`. The patch changes the reviewed pnpm patch for `@yao-pkg/pkg@6.21.0` so enhanced SEA uses the relative bootstrap filename `sea-main.js` with an explicit child-process working directory equal to its securely created SEA configuration directory. It updates the corresponding lockfile hash. RC4 requires `node24-linux-x64`; no CLI parser change remains. Companion checks `scripts/primary-runtime/lock.json` for Node `24.22.3` before installation. Browser CSS virtual IDs and Lightning CSS hash filenames use repository-relative paths while physical file reads, watching and ownership checks retain absolute resolution. The Inspector's DevTools CSS virtual IDs also use normalized source paths relative to its frontend. The loader retains a private map to actual source files. After deduplication the builder removes `.modules.yaml`, `.pnpm-workspace-state-v1.json` and `.pnpm/lock.yaml`. These are installation data, not runtime resources. The deployed root manifest uses stable dependency specifications from the closure, not absolute pnpm file URLs. Machine-specific asset exclusions apply only while walking build inputs. Companion verifies the compressed archive itself for installation state and leaked staging roots before publishing the payload.

## Alternatives

A fixed global temporary directory would create concurrency and ownership hazards. Disabling manifest equality or using Extension versions as Runtime identities would discard integrity or reintroduce unnecessary backend restarts. Bytecode flags do not affect this source-based enhanced-SEA route. Package-level hooks do not expose its reconstructed main filename.

## Security assessment

Secure temporary-directory allocation, source/asset integrity, archive bounds, and authenticated Runtime ownership are unchanged. The embedded filename becomes relative and blob generation explicitly selects the private temporary directory as its working directory. A historical Node 24 proof caught that the old patch incorrectly assumed pkg already selected that directory; this port fixes the missing working-directory argument rather than relying on the caller's cwd. Exact Node targeting removes an unrecorded floating toolchain input. No Session, credential, network authorization or Agent loop behavior changes.

## Compatibility and maintenance

Two independent cold builds exposed absolute CSS identifiers, a validation timestamp and absolute deployment URLs inside Brotli resources. Removing these at source is required; the builder never rewrites generated JS, the resource integrity manifest, or a finished executable to hide a leak. Recheck the upstream primary lock, CSS asset lookup and watching, the pkg patch digest under frozen installation, and relative-main resolution from the private directory at each upgrade. Compare every artifact and manifest in two independent cold builds; a cache hit or the historical Node 24.21 bootstrap-blob comparison does not qualify the RC4 payload.

## Upstream discussion

No upstream discussion has been opened yet. This is an internal reviewed build-tooling patch; publish an upstream issue/PR about canonical SEA main filenames and exact SDK target versions before a public upstream-patch qualification claim.
