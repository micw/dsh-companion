# Companion preset compatibility

The Companion coding preset selects capabilities from the pinned DSH standard preset; it is not an automatic mirror. Re-evaluate both composition and configuration schemas on each runtime upgrade.

## DSH 0.2.2-rc.3 choices

- Keep filesystem, shell, jobs, web, goals, planning, compaction, todo, deliverables, and skills. Add upstream time context and the preset package's built-in skill directory so context and maintained skill guidance remain available.
- Explicitly disable the new filesystem `apply_patch` tool with `applyPatch: false`, matching standard. Existing read/write/edit behavior remains available.
- Keep fresh-context spawn delegation, model selection/discovery, messaging, interruption, discovery, and continuation. The control plugin now owns `list_agents` and `wait_agent`; its former `/list-agents` subpath must not be loaded separately. The spawn runtime owns continuation; retired `backgroundMode` and `modelSelectionSettings` options are not carried forward.
- Keep the optional Codex and Claude Code delegation rows disabled. Their provider-managed depth setting is still a current API.
- Keep workflow and the experimental Ralph tool. Ralph remains restricted by its upstream tool description and prompt guidance to explicit human requests for Ralph or fresh-agent iteration; ordinary long objectives use goals.
- Keep fork delegation and `ask_user_question` absent. Companion's existing plan-review interaction remains authoritative.
- Keep plugin management disabled and omit the disabled standard plugin-market row.
- Deliberately omit the newly available schedule and Office tools. Scheduling needs product-level lifecycle/shutdown handling; Office needs a separate capability and presentation review. Neither becomes a Companion feature merely because upstream standard enables it. Existing artifact delivery is unchanged.
- Preserve Companion's session research and main-agent title proposal tools and diagram guidance. Working-directory context comes from the base bundle's canonical `working-directory:current` contributor; persona must not interpolate the retired `{{cwd}}` variable.

## Verification and limits

The preset comparison test enumerates intentional omissions and additions. The loader test imports the built pinned target's actual plugin exports, rejects unknown top-level configuration keys, and passes every declared row, including disabled optional rows, through the real Loader and shipping Config schemas. No-op activation prevents this check from starting providers, watchers, or runtime services. It validates module resolution, expression evaluation, schema defaults, and configuration admission, not full service activation or end-to-end delegation.

Run with `DSH_COMPANION_DSH_SOURCE` pointing to a built pinned checkout. The target source remains read-only during this validation. Without an explicit target, the loader test reports a skip rather than accidentally loading the live runtime.

Upstream delegation now returns managed activation names, and its control tools address agent names. Consumers must use upstream tool schemas/results rather than assuming old job identifiers or continuation flags. The existing DSH event log remains authoritative.
