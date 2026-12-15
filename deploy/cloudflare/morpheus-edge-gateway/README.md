# Morpheus Edge Gateway

Cloudflare Worker gateway for the public Morpheus execution surface.

## Responsibilities

- front public Oracle runtime endpoints
- publish the canonical public runtime catalog and runtime status contract on /api/runtime/catalog and /api/runtime/status
- apply Cloudflare-native rate limiting before origin traffic reaches the CVM
- optionally verify Turnstile on abuse-prone endpoints
- cache safe GET responses such as:
  - `/health`
  - `/providers`
  - `/feeds/catalog`
  - `/feeds/price/*` and the equivalent `/prices/*`
  - `/oracle/public-key`

## Freshness and network selection

Use `/mainnet/feeds/status?view=details` or `/testnet/feeds/status?view=details`
for the price list. A path prefix takes precedence over a network query
parameter. Without a prefix the deployment selects the network. The Web
snapshot carries its network in `x-morpheus-network`, including on a 304.
The gateway refuses a mismatched snapshot with HTTP 503.

For example, `/mainnet/prices/TWELVEDATA%3ANEO-USD` and
`/mainnet/feeds/price/TWELVEDATA:NEO-USD` share a cached representation.
The key includes the network, symbol and effective origin query. A quote
can be cached for at most 15 seconds and public key metadata for at most
30 seconds. The origin may shorten either deadline. The remaining lifetime
counts down on every hit. Unavailable, stale, private and uncacheable
responses are never stored. Conditional requests reach the origin directly.

## Required bindings / vars

- `MORPHEUS_ORIGIN_URL`
- `MORPHEUS_MAINNET_ORIGIN_URL`
- `MORPHEUS_TESTNET_ORIGIN_URL`
- `MORPHEUS_MAINNET_FEED_ORIGIN_URL` / `MORPHEUS_TESTNET_FEED_ORIGIN_URL` for `/oracle/feed`
  publication traffic
- `MORPHEUS_ORIGIN_TOKEN`
- `MORPHEUS_NETWORK` — the network an unprefixed path is served on (`mainnet` in
  `wrangler.meshmini.toml`, whose runtime serves mainnet only). Unset, an
  unprefixed path answers `400 network_required`; any value other than `mainnet`
  or `testnet` answers `500 invalid_network_configuration`.
- optional `TURNSTILE_SECRET_KEY`
- optional `MORPHEUS_RATE_LIMITER` native binding

`MORPHEUS_MAINNET_ORIGIN_URL` and `MORPHEUS_TESTNET_ORIGIN_URL` should point to
the `apps/web` origin (the gateway maps legacy `/health` and `/info` aliases to
`/api/runtime/health` and `/api/runtime/info`). Keep the values network-scoped
even when both networks currently share the same web deployment.

## Recommended route placement

- public oracle / feed / vrf / paymaster / relay endpoints
- do not expose direct worker management endpoints publicly
- keep internal maintenance/admin surfaces behind Cloudflare Access or private origin networking

## Unified network routing

The gateway now supports a single public hostname with explicit network prefixes:

- `/mainnet/...`
- `/testnet/...`

Example:

- `/mainnet/health`
- `/testnet/health`
- `/mainnet/oracle/query`
- `/testnet/paymaster/authorize`
- `/testnet/oracle/feed` routes to the DataFeed CVM when feed origin vars are configured
- `/mainnet/api/runtime/catalog`
- `/testnet/api/runtime/status`

A path without a prefix (`/health`, `/v1/status`, `/oracle/public-key`, ...) is
served on `MORPHEUS_NETWORK`, the deployment's own network, and its
`x-morpheus-network` header says which one answered. Unprefixed paths used to be
served on testnet whatever the deployment ran, so on the mainnet-only deployment
`/health` and `/v1/status` reported a healthy runtime as down (`503
runtime_network_mismatch`). Only `mainnet` and `testnet` are network labels: a
path such as `/staging/health` is an unknown route, not a network, and answers
`503 runtime_route_unavailable`. The health and status routes still compare the
requested network with the one the runtime reports: on the mainnet-only
deployment `/testnet/health` answers `503 runtime_network_mismatch`, and
`/testnet/v1/status` and `/testnet/api/runtime/status` report the runtime down.

The network-qualified public routes are listed in
[RESTORATION-RUNBOOK.md](RESTORATION-RUNBOOK.md#public-routes).

Current public runtime domains:

- `oracle.meshmini.app/*`
- `edge.meshmini.app/*`
- `edge.neoos.network` (custom domain)

## Account / zone discovery

The current provided Cloudflare token was verified as active and can at minimum:

- read zones
- read workers
- edit workers

Observed accessible account id:

- `bf0d7e814f69945157f30505e9fba9fe`

Observed accessible zones:

- `meshmini.app`
- `n3index.dev`
