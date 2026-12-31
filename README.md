# DSH Companion for VS Code

DSH Companion is an independent VS Code integration built on DeepSeek Harness. It is not affiliated with or endorsed by DeepSeek.

The project is an early proof of concept. It provides a restorable native chat editor, a DSH-backed Session sidebar, and an internal Linux Managed Runtime build. Approvals, queue controls, advanced Session management, and Session Changes remain under development. See [features.md](features.md) for the current product surface and known limits.

## Development

Requirements: Node.js 24.22.3 (24.x) or 26.13.1+, pnpm 11.28.5, and the [pinned, patched DSH development checkout](runtime/dsh/BUILD.md) at `../deepseek-harness`. This monorepo contains the extension, shared Companion plugins, and optional OpenRouter, Claude Wrapper Advanced, and Codex Wrapper Advanced provider packages under `packages/providers/`. DSH and the independently operated wrapper services remain external.

```bash
pnpm install
pnpm test
```

The opt-in remote gateway and mobile PWA are described in [the remote MVP reference](docs/remote-gateway.md); build and test them with `pnpm run test:remote`. The gateway/PWA container has [separate GHCR CI](docs/remote-gateway-ci.md) and never enables remote access to an existing runtime automatically.

VS Code and the PWA share a browser-only [chat presentation package](ui/chat/README.md) under `ui/chat`, separate from runtime plugins. `pnpm run test:ui` checks its Markdown, streaming, process/history, approval and diagram presentation.

The extension entrypoint is `vscode/`. The parent development task safely reuses a qualified, authenticated managed Runtime without replacing it. Source startup requires an explicitly selected new, empty isolated development home; shared-home source takeover and existing isolated-home restart are refused until their compatibility is qualified. See [runtime data safety](docs/runtime-data-safety.md). Launch the extension in a VS Code Extension Development Host and run **DSH: New Chat Editor**. **DSH: Open Web UI** opens the connected source or packaged Runtime in the default browser through a fresh authenticated launch URL.

## Packaging and versioning

Checked-in manifests keep the neutral version `0.0.0`. Packaging derives the product version from Git without modifying them:

- `v<major>.<minor>.0` produces that stable version.
- An untagged descendant produces `<major>.<minor>.<UTC timestamp>`.
- Before the first release tag, an untagged build produces `0.0.<UTC timestamp>`.

GitHub Actions publishes timestamped master builds to one rolling `master-build` prerelease and supported version tags to durable releases. Master builds use a timestamp even on a tagged commit. See [automated builds and releases](docs/releases.md) for channels, caching, permissions, and release commands.

Build the VSIX with:

```bash
DSH_COMPANION_DSH_SOURCE=../deepseek-harness pnpm run vscode:package
```

The command requires a clean tracked working tree and an exact checkout containing the pinned DSH commit. It builds all Companion and provider packages from the same repository revision in dependency order; one product release tag identifies their complete source state. It reuses a verified content-addressed Linux runtime when its inputs are unchanged; otherwise it applies the reviewed patch series in a disposable clone and builds a new one. Every package health-checks its runtime and writes `dist/dsh-companion-<version>.vsix`. See [the runtime reference](runtime/README.md) and [DSH upgrade checklist](docs/dsh-upgrade-checklist.md).
