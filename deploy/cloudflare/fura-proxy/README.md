# Fura Python sample

Download [neoos_fura.py](https://fura.neoos.network/sdk/python/1.1/neoos_fura.py) with a browser. The public example supports Python 3.10+ and uses the standard library. Check the file before running it.

```sh
echo 'cc9a3b526a4868e8fb396a0f760e69b69f0d7cb938e4756a89c599f20787e5e7  neoos_fura.py' | shasum -a 256 -c -
python3 neoos_fura.py mainnet status
python3 neoos_fura.py testnet blocks --limit 1
```

The client identifies itself as `NeoOS-Fura-Python/1.1`. Inspect `data.ready` and freshness separately from the HTTP status. Edge rules still apply to the download and API calls.

The [original version 1.0](https://fura.neoos.network/sdk/python/1.0/neoos_fura.py) remains available. Version 1.1 validates cursor continuity, descending block indexes and the network in the response evidence.

## Verify the source

The 7,553-byte attachment is the reviewed `python/neoos_fura.py` file from `neo-os-fura` commit `8b0d3beba9466b195679c0d5081f18640821c9b9`. Check it from this directory with `FURA_REPO` set to the Fura checkout.

```sh
git -C "$FURA_REPO" show 8b0d3beba9466b195679c0d5081f18640821c9b9:python/neoos_fura.py |
  node --input-type=module -e 'import client from "./neoos-fura-1.1.mjs"; import fs from "node:fs"; if (!fs.readFileSync(0).equals(Buffer.from(client))) process.exit(1)'
node --test worker.test.mjs ../lib/fixed-origin-proxy.test.mjs
```

For each release, keep the versioned URL immutable. Review the single public source file at a pinned commit, then copy its exact contents including the final newline into a new `String.raw` module. Stop if the file contains a backtick, a template interpolation opener or carriage returns. Use a byte-safe representation for such files. Update the URL, SHA-256, representation digest and tests together. Run the byte comparison and tests against the new file before deployment. Repeat the download hash check after deployment.
