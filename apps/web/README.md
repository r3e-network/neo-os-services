# Morpheus Web

`apps/web` is the public dashboard, docs site, explorer, and backend route layer for Morpheus.

It serves four roles:

1. public documentation and explorer UI
2. developer launchpad for Oracle, compute, feeds, and verifier flows
3. backend routes used directly by operators and by the control plane
4. attestation verification and network-registry presentation

## Public API surface

- `/api/oracle/public-key`
- `/api/oracle/query`
- `/api/oracle/smart-fetch`
- `/api/compute/functions`
- `/api/compute/execute`
- `/api/feeds/[symbol]`
- `/api/providers`
- `/api/feeds/catalog`
- `/api/feeds/status`
- `/api/runtime/catalog`
- `/api/runtime/status`
- `/api/runtime/info`
- `/api/runtime/health`
- `/api/workflows`
- `/api/policies`
- `/api/attestation/lookup`
- `/api/attestation/verify`

### Attestation lookup

Open `/verifier?network=mainnet&attestation_hash=0x…` with a 32-byte hash.
The page uses `GET /api/attestation/lookup` with the same network and hash.
The search covers the 100 most recent operation logs on that network and the
200 most recent `FeedUpdated` notifications from the configured feed contract.
Only `HALT` executions can supply feed evidence. Reverted updates and unattested
resets do not match. A stale window, unreadable records or missing execution
status for a candidate hash cannot establish a negative result.

| Lookup result               | HTTP | Meaning                                                                                           |
| --------------------------- | ---- | ------------------------------------------------------------------------------------------------- |
| `ok: true`                  | 200  | Both sources responded. Check `found` for a match in this window.                                 |
| `ok: false`, `found: true`  | 200  | One source found evidence. `partial: true` and `unavailable_sources` identify the missing source. |
| `ok: false`, `found: false` | 503  | The search is incomplete. Retry before drawing a conclusion.                                      |

`unavailable_sources` lists `operation_log` or `neo_n3_feed`, or both on a total
outage. A feed record alone carries no envelope. The page runs the separate
verification request only when `verifier_input` is present. Check
`full_attestation_ok` in the verification report for the outcome.

### Status checks

`GET /api/feeds/status?network=mainnet&view=status` retains the pair names,
counts, alerts, age limits, sync flags and display prices needed to verify
freshness. Omit `view` for descriptors, complete chain records and live overlays.
Both views share the same rate limit and server snapshot per network. A fresh
row expires on the first second exceeding its budget. UTC midnight also
invalidates the snapshot so the market calendar is evaluated again.

`GET /api/feeds/catalog?view=status` returns only the configured pairs.
`GET /api/providers?view=status` returns providers with their IDs.
The full catalog and provider routes continue to serve their default shapes.
The feed detail page accepts `filter=fresh`, `filter=stale` or
`filter=not_synced` alongside `network`.

## Operator / internal routes

- `/api/internal/control-plane/feed-tick`
- `/api/internal/control-plane/callback-broadcast`
- `/api/internal/control-plane/automation-execute`
- `/api/provider-configs`

## Validation

```bash
npm --prefix apps/web test
npm --prefix apps/web run build
```
