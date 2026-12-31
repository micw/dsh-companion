# Empty Enhanced SEA Assets — retired

## Historical retirement (still excluded in 0.3.0-rc.4)

Removed from the ordered series for published DSH `dsh-v0.2.2-rc.3`, commit `38a6a5c965aa99ab525161efb7cc5cf1fe62fced`. The target's pinned `@yao-pkg/pkg@6.21.0` patch already uses `maxOutputLength: Math.max(1, maxOutputLength)` and rejects decoded lengths unequal to the declared asset size. The equivalent bounded decoder is present in both the main and embedded Worker bootstrap. Retaining a second identical patch would fail application or duplicate ownership.

## Original requirement and security

Node rejects a zero decoder bound for empty compressed assets. The upstream fix preserves every empty asset, admits at most one decoded byte for an empty entry, and rejects any nonzero output before exposing or caching it. Nonempty assets must match their declared sizes as well. No Session or provider semantics change.

## Maintenance

The remaining reproducible-bootstrap patch layers its deterministic main filename and working directory changes on the target's existing pkg patch. A packaged-runtime empty/nonempty-asset smoke remains a release gate; source equivalence is not a substitute for a built-runtime smoke. No upstream Discussion URL is fabricated for the retired patch.
