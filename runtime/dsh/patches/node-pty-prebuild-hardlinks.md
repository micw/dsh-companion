# node-pty prebuild hard links

## Requirement

The pinned DSH 0.3.0-rc.4 executable build still copies the target `node-pty` prebuild into its staged closure. pnpm can install both files as hard links to the same store entry. Node's recursive copy rejects that pair with `ERR_FS_CP_EINVAL`, as originally observed in the [v1.1.0 release build](https://github.com/micw/dsh-companion/actions/runs/46374642435) on DSH 0.2.2-rc.3.

## Scope

Skip only source and destination entries that already identify the same filesystem object. Missing or distinct files still use the original copy operation, and the other-target pruning remains unchanged.

## Alternatives

Forcing pnpm to copy the entire dependency tree would avoid the runner's hard links but would increase installation work and leave the copy operation sensitive to an otherwise valid staging layout.

## Security assessment

The change affects packaging only and does not alter runtime permissions, data, dependency versions, or the pinned upstream checkout. Other copy errors are not suppressed.

## Compatibility and maintenance

Check the upstream `prepareNativePty` implementation at each DSH upgrade and retire this patch when staging no longer recopies identical files. The patch test uses actual hard links and checks that distinct and missing destination files are still copied.

## Upstream discussion

No upstream discussion has been identified for the pinned build failure.
