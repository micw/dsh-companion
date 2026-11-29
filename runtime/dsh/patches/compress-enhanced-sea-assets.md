# Compressed Enhanced SEA Assets — retired

## Upgrade disposition

Removed from the ordered series for published DSH `dsh-v0.2.2-rc.3`, commit `38a6a5c965aa99ab525161efb7cc5cf1fe62fced`. Upstream's executable builder exposes `--compress=None|GZip|Brotli|Zstd` and already defaults to Brotli. Companion selects the supported compression option in its build invocation rather than retaining a runtime source patch.

## Original requirement and security

Uncompressed large enhanced-SEA assets exceeded the practical Postject resource range. Supported archive compression addresses that requirement without changing the runtime closure or file contents. The exact-pinned upstream bootstrap still validates decoded assets; Companion must qualify the built native/resource/provider closure and verify final payload digests. This retirement is source-level evidence, not a claim that a candidate packaged runtime has already passed rollout qualification.

## Maintenance

The executable-builder focused CLI suite is run against the target. Keep the chosen codec in artifact identity. No upstream Discussion URL is fabricated for a superseded patch.
