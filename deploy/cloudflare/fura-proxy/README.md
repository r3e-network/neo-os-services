# Fura Python sample

Download [neoos_fura.py 1.3](https://fura.neoos.network/sdk/python/1.3/neoos_fura.py) with a browser. The public example supports Python 3.10+ and uses the standard library. Check the file before running it.

```sh
echo '366eab511744576a80e3e558df28625b373134f59cc1f6c5a3b324b963a7998b  neoos_fura.py' | shasum -a 256 -c -
python3 neoos_fura.py --surface api mainnet status
python3 neoos_fura.py --surface api testnet blocks --limit 5 --cursor ""
```

These commands use the documented public API at `https://api.n3index.dev/indexer/v1/networks/{network}`. In Python, pass `surface="api"` to `FuraClient`. Check `data.ready` and freshness separately from the HTTP status.

To check a specific service explicitly, select `--surface fura` or `--surface indexer`. The default remains `fura`. The client identifies itself as `NeoOS-Fura-Python/1.3`. It never changes endpoints or retries a 403. For an unexpected rejection, record the UTC time, public URL, response code and CF-Ray or request ID if present. Exclude cookies and authorization headers from the report.

The [1.0](https://fura.neoos.network/sdk/python/1.0/neoos_fura.py) and [1.1](https://fura.neoos.network/sdk/python/1.1/neoos_fura.py) downloads are unchanged. Version 1.3 adds gzip support and limits both encoded and decoded bodies to 1 MiB. The [1.2 download](https://fura.neoos.network/sdk/python/1.2/neoos_fura.py) is unchanged. It keeps the cursor, block order and network checks introduced in 1.1.

## Verify the source

The 9,007-byte attachment matches `python/neoos_fura.py` from `neo-os-fura` at Git blob `d88ae4b4810ef79805703a4878af60a2f629f298`. Check it from this directory with `FURA_REPO` set to the Fura checkout containing that object.

```sh
git -C "$FURA_REPO" cat-file blob d88ae4b4810ef79805703a4878af60a2f629f298 |
  node --input-type=module -e 'import client from "./neoos-fura-1.3.mjs"; import fs from "node:fs"; if (!fs.readFileSync(0).equals(Buffer.from(client))) process.exit(1)'
node --test worker.test.mjs ../lib/fixed-origin-proxy.test.mjs
```

For each release, keep the versioned URL immutable. Review the single public source file at a pinned commit, then copy its exact contents including the final newline into a new `String.raw` module. Stop if the file contains a backtick, a template interpolation opener or carriage returns. Use a byte-safe representation for such files. Update the URL, SHA-256, representation digest and tests together. Run the byte comparison and tests against the new file before deployment. Repeat the download hash check after deployment.
