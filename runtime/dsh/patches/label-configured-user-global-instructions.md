# Configured user-global instruction labels — retired (0007)

## Requirement

Keep shared personal instructions separate from the DSH data home and distinguish global guidance from checkout-specific guidance.

## Scope

Removed from the `dsh-v0.3.0-rc.4` series. RC4 discovers harness and shared agents roots separately, recognizes their default and symbolic display paths, and describes global updates as applying to all work. The upstream renderer also distinguishes execution-host home files. Companion accepts upstream labels, including `$DSH_HOME/AGENTS.md` for a custom harness home. RC4 does **not** reproduce 0007’s expansion to a physical path.

## Alternatives

Retaining downstream formatting and scope parsing would duplicate host-aware reconciliation. Do not move `DSH_HOME` to the shared agents directory or install a second loader.

## Security assessment

Keeping symbolic local labels avoids introducing additional absolute data-home paths into model context and Session history. Discovery, precedence, access checks and byte budgets remain DSH-owned.

## Compatibility and maintenance

Do not rewrite historical instruction events. Check global discovery, host changes, reconciliation and restore on future upgrades. Earlier patch-specific suite counts are historical, not RC4 evidence.

## Upstream discussion

No upstream acceptance is claimed. The downstream physical-path preference is retired, not an outstanding release patch.
