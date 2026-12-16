# Fura Python sample

Download [neoos_fura.py](https://fura.neoos.network/sdk/python/1.0/neoos_fura.py) with a browser. The public example supports Python 3.10+ and uses the standard library. Check the file before running it.

```sh
echo '662b8b5ff1dc1dfde1fd13c5c02e27dd2063354a701f6b653f88a44f5781707b  neoos_fura.py' | shasum -a 256 -c -
python3 neoos_fura.py mainnet status
python3 neoos_fura.py testnet blocks --limit 1
```

The client identifies itself as `NeoOS-Fura-Python/1.0`. Inspect `data.ready` and freshness separately from the HTTP status. Edge rules still apply to the download and API calls.

## Verify the source

The 6,520-byte attachment is the reviewed `python/neoos_fura.py` file from `neo-os-fura` commit `7e736bd50770f5f688ade2fffa52e51a99b58208`. Check it from this directory with `FURA_REPO` set to the Fura checkout.

```sh
git -C "$FURA_REPO" show 7e736bd50770f5f688ade2fffa52e51a99b58208:python/neoos_fura.py |
  node --input-type=module -e 'import client from "./neoos-fura-1.0.mjs"; import fs from "node:fs"; if (!fs.readFileSync(0).equals(Buffer.from(client))) process.exit(1)'
node --test worker.test.mjs ../lib/fixed-origin-proxy.test.mjs
```

For each release, keep the versioned URL immutable. Review the single public source file at a pinned commit, then copy its exact contents including the final newline into a new `String.raw` module. Stop if the file contains a backtick, a template interpolation opener or carriage returns. Use a byte-safe representation for such files. Update the URL, SHA-256, representation digest and tests together. Run the byte comparison and tests against the new file before deployment. Repeat the download hash check after deployment.
