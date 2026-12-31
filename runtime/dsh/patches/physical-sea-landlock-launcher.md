# Physical Landlock launcher for the Linux SEA

## Requirement

When Bubblewrap is unavailable, the managed Linux executable must be able to launch the existing Landlock fallback. The kernel cannot execute a file from the SEA virtual filesystem.

## Scope

The Companion Linux payload stages the unchanged upstream `landlock-run` executable as `dsh-landlock-run` beside `dsh`. The patch changes only launcher path resolution in `@deepseek-ai/dsh-sandbox-local`.

## Alternatives

Changing Bubblewrap prerequisites would not help hosts where Bubblewrap still cannot start. A separately managed system Landlock binary would depend on an external installation rather than the pinned runtime.

## Security assessment

The SEA looks only next to `process.execPath` for this physical, regular executable file. It does not search the workspace, shell `PATH`, or a configuration override for the sidecar. Plain Node and SEA layouts without this sidecar continue to use upstream package resolution. Bubblewrap remains first in the existing selection order; the same Landlock launcher path is probed and reused. Policy construction, enforcement reporting, and fail-closed behavior are unchanged.

## Compatibility and maintenance

Remove the patch when upstream packages and resolves a physical Landlock launcher for the SDK executable. Confirm manifest inclusion, Landlock selection when Bubblewrap is unavailable, and confined writes through the packaged runtime after each upgrade.

## Upstream discussion

The affected upstream pin is `dsh-v0.3.0-rc.4`, `22a53e17f6b4c38096bfa655da76c46f2f9887b3` ([upstream release PR](https://github.com/deepseek-ai/deepseek-harness/pull/10727)). No fix-specific upstream discussion has been identified.
