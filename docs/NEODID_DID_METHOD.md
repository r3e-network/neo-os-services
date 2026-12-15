# NeoDID DID method

The canonical NeoDID DID method specification is maintained in `neo-os-did`. This repository pins a
byte-identical copy (see `vendor/neo-os-did.pin.json`), which `scripts/check-web-consistency.mjs` reads:

- [`vendor/neo-os-did/docs/NEODID_DID_METHOD.md`](../vendor/neo-os-did/docs/NEODID_DID_METHOD.md)

This file is a services documentation pointer; change the protocol text in `neo-os-did` and move the pin.

## Services resolver maintenance

The [pin](../vendor/neo-os-did.pin.json) records the upstream Git commit and the SHA-256 of each
original file. The resolver has one Services-only [transport patch](../vendor/neo-os-did.web-resolver.patch)
until the optimization lands upstream. The existing GET route and upstream tests still import
`apps/web/lib/neodid-did.ts` directly. No build step or second resolver is needed.

The patch shares only concurrent runtime reads for one deployment network and URL. Each request
keeps its own document, including a separate copy of nested runtime data. Static vault documents
skip the read. Full resolution still gets version information, and stalled reads fall back after
eight seconds. No completed snapshot is cached.

`webResolverPatch.sha256` binds the patch and `webResolverPatch.appliedSha256` binds the production
file. The gate checks both digests, reverses the patch to recover the original upstream digest,
then reapplies it to reproduce the exact production bytes. These checks also run without the sibling
checkout. All other destinations require a direct byte match. Protocol changes belong in `neo-os-did`.

For an update, verify every source against a clean sibling checkout at the chosen commit. Use
`git show` to read the upstream resolver and review its differences from the Services file.
Run this example from the Services root to regenerate the patch in a temporary directory.

```sh
did=${NEOOS_DID_CHECKOUT:-../../neo-os-did}
dest=apps/web/lib/neodid-did.ts
work=$(mktemp -d)
git -C "$did" rev-parse HEAD
git -C "$did" show HEAD:packages/web/src/neodid-did.ts > "$work/upstream.ts"
python3 - "$work/upstream.ts" "$dest" > "$work/resolver.patch" <<'PYTHON'
from pathlib import Path
from difflib import unified_diff
import sys

old, new = sys.argv[1:]
lines = lambda path: Path(path).read_text(encoding="utf-8").splitlines(True)
for line in unified_diff(lines(old), lines(new), "a/" + new, "b/" + new):
    sys.stdout.write("\n" if line == " \n" else line)
PYTHON
shasum -a 256 "$work/upstream.ts" "$work/resolver.patch" "$dest"
```

After review, copy the patch to `vendor/neo-os-did.web-resolver.patch`, update the pin's commit and
the relevant digests, and run `npm run check:neodid-vendor`, `node --test scripts/check-neodid-vendor.test.mjs`
and `npm --prefix apps/web run test:run`. The gate accepts only single-file LF unified diffs for
this exact path with explicit line counts and offsets. When the upstream file includes the full
adjustment, remove the patch and its dedicated gate rule together, restore direct digest comparison
for the resolver, and retain the production route regression test.
