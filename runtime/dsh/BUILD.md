# Linux runtime build qualification

## RC4 source qualification

The pinned target is `dsh-v0.3.0-rc.4` (`22a53e17f6b4c38096bfa655da76c46f2f9887b3`). In isolated staging, replaying the 12 ordered patches reproduced the integrated source tree. `pnpm run build:artifacts` and `pnpm run build:check` passed, as did 10 cross-version tests. These are source and compatibility results, not evidence of a complete payload, two reproducible cold builds, VSIX qualification or deployment. No live upgrade was performed. Earlier upgrade reports and patch-level counts are historical.

## Build environment

Run the managed builder with the full Node 24.22.3 distribution, including development headers, and pnpm 11.28.5, with inherited Node injection disabled. Set `RUNTIME_INPUT_SHA256` to the computed runtime input fingerprint. A binary-only npm Node installation does not supply the headers required by the upstream native-addon build:

```sh
env -u NODE_OPTIONS node runtime/dsh/scripts/build-linux.mjs \
  --source /path/to/dsh-git-checkout \
  --output /path/to/absent/payload \
  --runtime-id "$RUNTIME_INPUT_SHA256"
```

The checked-in upstream manifest and ordered, digest-verified patches remain the authority. The source checkout supplies Git objects; it is not modified or relinked. The prepared source is a disposable checkout beside the payload output. It includes the upstream `native/system` workspace and package closure, and the upstream build's native-addon prerequisite must succeed. Do not replace that build with a JavaScript-only compilation.

## Required paired compilation gate

The builder first installs the prepared target with its frozen upstream lock and builds its declarations and runtime. It then creates a second disposable **Companion** workspace beside the prepared target:

1. Copy source inputs, excluding dependency directories, private development files, cached `lib` output, build directories, and TypeScript incremental metadata.
2. Resolve every `link:` dependency by its declared package name against the prepared target's package manifests, including vendor and native-system packages. Missing targets are fatal; old relative development links are never used.
3. Remove the handwritten typert-protocol path shim from package compilation so target declarations are authoritative. The aggregate generator program retains a documented metadata-only bridge because the upstream analyzer recognizes external decorators through ambient declarations; generated artifacts and the SDK fixture are checked against real target declarations without that bridge.
4. Install the paired workspace using its copied lockfile as the starting point. Rewriting development links requires a non-frozen install **only in the disposable copy**. Source manifests and lockfiles remain unchanged, with neutral `0.0.0` product versions.
5. Build the UI when `build:ui` is present, then build all product packages and providers in dependency order and run their available typecheck scripts. Any installation, compilation, generated-face, or typecheck error aborts packaging.
6. Stage publication inputs from this successfully compiled copy, not from the source workspace's `lib` directories. The remote connector is also copied from the paired build. Staging removes source/test/build configuration and development dependencies, and rejects non-neutral versions or absent main entry points. It discovers the prepared target's actual named packages and binds every matching dependency, peer and optional dependency to that workspace, including literal Cordis/loader peer versions. Vendor packages use `workspace:~`; other exact/link references use `workspace:*`. Exact version drift is rejected before installation, and non-exact ranges retain their constraint through `workspace:<range>` so pnpm cannot satisfy them with a second registry instance. Unknown local link/file/workspace references are fatal; published external dependencies are never rewritten by namespace alone. This preserves strict pnpm deployment rather than bypassing ambiguous peer contexts with legacy deploy.

`compilePairedCompanion(prepared, companionRoot)` is also callable from a qualification driver once the target's declarations exist. Its result has `root` and `dispose()`; callers must dispose it in `finally`. Failed qualification removes its own copy. For iterative API-port diagnosis, `preparePairedCompanion(prepared, companionRoot)` only copies, remaps and installs, returning the same handles without compiling or qualifying anything; the caller may retain it for focused tests and rebuilds and owns its eventual cleanup. This does not build the target itself and must not race another writer compiling that target. No compilation result obtained before the final source ports may be treated as the final upgrade gate.

`test:runtime-inputs` prepares a complete paired source copy outside Companion, using the already built `DSH_COMPANION_DSH_SOURCE` target (or the normal sibling DSH checkout). Its optional preparation `parentDirectory` keeps this copy external even when the selected target lives in an in-tree build cache. It builds the original copied provider-catalog package twice and compares cold/warm publication bytes. The caller's catalog source and publication fingerprints must remain unchanged, including on failure; no caller outputs are reset. A same-name sibling package fixture is deliberately not used because aggregate compiler aliases can redirect its emit into the caller's source tree.

## Whole-artifact VSIX qualification

`scripts/package-vscode.mjs` resolves the version and runtime input fingerprint from the original clean tracked checkout. It does not run the root build against development links. Instead, it prepares and builds a pinned patched target in a unique disposable directory, then prepares a fresh paired Companion workspace and runs its full `pnpm test` and `pnpm run test:remote` pipelines, including extension compilation, UI/media builds, and connector/PWA builds and tests. The SDK compile fixture is an explicit additional gate run by the prepared target's TypeScript compiler: the copied fixture configuration uses NodeNext resolution, explicit Node ambient types, real upstream declaration entry points and full declaration checking, and excludes the handwritten protocol shim.

An already prepared and fully built target can be supplied through `DSH_COMPANION_PREPARED_TARGET`. Its preparation provenance must match the pinned upstream commit/tree and patch-set digest. This is an optimization for a trusted build directory, not permission to pass an arbitrary checkout or stale declarations. Do not mutate that target during qualification. Without this option, a runtime cache miss can require separate target builds for artifact qualification and immutable runtime production.

The runtime cache remains keyed by the **original** source fingerprint. Runtime input identity uses the `dsh-companion-runtime-input-v3` domain: package sources, manifests and compiler configuration are hashed through the same `sourceInputAllowed` policy used by paired copying, excluding unused `lib`, `out` and `*.tsbuildinfo` development products. Rebuilding against either old or new development declarations therefore cannot invalidate an otherwise identical runtime source identity. Root compiler/generator configuration and host inputs remain hashed explicitly. This source-input policy does not apply to publication integrity: `runtimeTreeFingerprint` and payload verification still hash the actual compiled/published bytes. Verification and managed smoke use freshly compiled paired code. `createVsix({ sourceRoot, artifactRoot, ... })` bundles the paired extension sources and copies paired media, documentation and neutral manifests, while writing temporary publication staging and the final VSIX under the original artifact root. Only the publication copy receives the resolved version. Extension bundling uses the paired source root as esbuild's working directory, keeping debug comments and CommonJS module identities repository-relative. The optional `dshSourceRoot` is represented by a distinct canonical `dsh` namespace without preserving symlinks or merging module identities. Sourcemap source names are normalized to repository-relative names (or `dsh/`-prefixed target names); unknown external source roots are rejected. JavaScript is neither text-rewritten nor minified for path sanitization, and source contents/mappings remain intact. The paired workspace and automatically prepared target are removed in `finally`; an explicitly supplied target is retained. Tests that still assume a sibling live DSH checkout fail rather than silently resolving old APIs.

## RC4 resources and SEA

Use the upstream `node24-linux-x64` CLI target. The reviewed upstream primary lock resolves it to Node 24.22.3; reject an unexpected lock version before packaging.

The builder runs a non-frozen install in the disposable DSH target after staging Companion packages. It invokes the upstream SDK executable builder with `--targets node24-linux-x64 --skip-build`, using the default Brotli compression. Patch 0009 normalizes the SEA bootstrap and CSS paths and excludes machine-specific pnpm installation metadata; it does not extend the CLI target grammar.

RC4 produces the executable, ripgrep sidecar, and `dist-exe/linux-x64/downloads.json` resource layout. Office engines are now locked archive records, not an unconditional `<executable>-office` directory. The builder requires a Linux download manifest with a nonempty Office closure, safe package destinations, archive URLs and SHA-512 integrity records, plus the pnpm archive and resource identity. Before copying and hashing the resource tree, the builder removes case-colliding aliases under the bundled Python terminfo directory, preferring lowercase names for VSIX compatibility. This is build-layout validation, not an offline Office functionality proof: runtime resource acquisition still needs its isolated qualification.

The Linux builder also requires `musl-gcc` (Ubuntu: `musl-tools`) to compile the pinned DSH Landlock launcher as a static executable. The payload stages `dsh-landlock-run` next to `dsh` and records its bytes, SHA-256, and executable flag in the runtime manifest. The existing Bubblewrap-first selection and Landlock policy remain in effect. Reproducibility comparisons use the same host GCC, binutils, and musl toolchain; the runtime input identity pins the source and build recipe, not host C toolchain packages.

The separate `client-runtime.js` is an esbuild CommonJS bundle targeting Node 22 for the Extension Host, not the SEA’s Node version. Runtime artifact enumeration, digest recording, and final keyless isolated health check remain fail-closed. Build commands and the health-check process discard `NODE_OPTIONS`. No live profile, source link, installed runtime, or running service is changed by this process.

Focused qualification tests (no real target compilation or service launch):

```sh
env -u NODE_OPTIONS node --test tests/runtime-patches.test.mjs tests/paired-compile.test.mjs
```

A full immutable-payload build is a separate coordinated gate after source API ports and the ordered patch series are ready. Never run parallel full builds against a shared prepared tree.
