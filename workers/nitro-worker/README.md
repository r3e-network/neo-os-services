# Morpheus Nitro Worker

## Overview

This Node worker supports historical deployments and comparison tests. See
[production service ownership](../../docs/PRODUCTION_RUST_TOPOLOGY.md#transaction-ownership-and-manual-recovery)
for the measured Rust host and relayer.

The public endpoint names still use some legacy oracle-shaped paths, but the intended runtime
model is a shared MiniApp OS execution plane serving built-in module lanes for many miniapps.

## Built-In Module Lanes

- `oracle` — shared fetch/query lane plus programmable transformations
- `compute` — built-in heavy compute lane and script execution
- `feeds` — shared numeric resource publication/read lane
- `vrf` — randomness lane
- `sign` — chain-aware signing helpers
- `relay` — Neo N3 relay helpers

## Built-in Compute Functions

Inspect the live catalog via `GET /compute/functions`.
Current built-ins cover hashing, RSA verification, modular arithmetic, polynomial evaluation, matrices, vector similarity, Merkle roots, ZKP planning/digests, FHE planning, and privacy helpers.

## API Reference

- `GET /health`
- `GET /info`
- `GET /attestation`
- `GET /keys/derived`
- `GET /oracle/public-key`
- `POST /oracle/query`
- `POST /oracle/smart-fetch`
- `GET /compute/functions`
- `POST /compute/execute`
- `GET` or `POST /compute/jobs` and `/compute/jobs/:id` for opt-in status tracking
- `GET` or `POST /feeds/price` and `/feeds/price/:symbol` for live provider quotes
- `POST /vrf/random`
- `POST /sign/payload`
- `POST /txproxy/invoke` for authorized manual recovery on this worker only
- `POST /relay/transaction` on this worker only

The Node `/health` feature list describes this running worker. The two
transaction paths remain available with their existing guards on explicitly
configured compatibility deployments. Neither path is a production Rust host
endpoint. Do not forward a transaction to a different service on failure.

## Reading live provider quotes

Use an authenticated worker endpoint for a live quote. For example,
`GET /feeds/price/NEO-USD?provider=twelvedata` and
`POST /feeds/price` with `{"symbol":"NEO-USD","provider":"twelvedata"}`
return a single signed quote. The symbol defaults to NEO-USD on the base
path. Use canonical catalog symbols such as `GAS-USD` or
`TWELVEDATA:NEO-USD`. Keep the network and symbol consistent across the
path, query and body. The path form now also honors a POST body provider.

For multiple sources, omit the provider or pass `providers` as a list of
built-in IDs. The response includes `providers_requested`, `quotes` and
`errors` in provider order. Check for partial failures before using the
optional aggregation. Each individual quote carries its own signature and
verification fields. The aggregation is separate from those signed observations.
A failed lookup with no usable quote returns 502. Unknown pairs or providers
and unsupported options return 400. Provider configuration comes from the
runtime. Clients cannot supply arbitrary fetch targets, scripts or signing data.

These calls read prices without updating feed state or submitting transactions.
The public edge route with a network prefix serves an on-chain snapshot and
does not provide this authenticated live-quote contract.

## Tracking a synchronous computation

The normal `POST /compute/execute` response contains the result. Keep that response.
Without the tracking header, the request does not create a history entry.

1. On a trusted client, generate 32 random bytes per user session and encode them
   as 64 hexadecimal digits. For example, Node clients can use
   `randomBytes(32).toString('hex')` from `node:crypto`. Keep the value private.
   Send it only as `X-Morpheus-Job-Scope`, never in a URL, payload or log.
2. Include that header on the existing authenticated compute POST. Set
   `request_id` in the outer JSON to a fresh opaque identifier, for example
   `randomUUID()`. The ID must match `^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$`.
   IDs can appear in request paths. Avoid personal data and secrets.
3. Use the same instance, network, runtime credentials and scope header to read
   `/compute/jobs` or `/compute/jobs/<request_id>`. An empty POST body can be
   sent as `{}`. The list is newest first. States are `running`, `completed` and
   `failed`. Timestamps are Unix milliseconds. Details always have `result: null`.
   Only status metadata is tracked. Inputs, results and error messages are omitted.

Each runtime keeps up to 32 entries per scope and 256 overall in memory. Finished
entries expire after 15 minutes and can be evicted sooner for capacity. Running
entries are never displaced. A saturated active history returns 503 before
starting a tracked request. A retained duplicate ID returns 409. Existing worker
idempotency guards may instead replay a previous response for the same request
without starting another execution or creating a new history entry.

The old worker returned `completed` for arbitrary IDs. Update clients to treat a
404 `not_found` as unknown, including after restart, expiry, eviction or a change
of instance. Do not infer success, failure or permission to retry from a 404.
Missing or malformed scope headers on reads return 400. If the original result
is needed after the request, retain it through the application's own authorized
storage policy. These routes do not enqueue asynchronous work.

## Usage Examples

Use `GET /health` for readiness and `GET /compute/functions` to discover the
measured runtime's supported compute surface. Signing and transaction relay
require a provisioned custody key ID and signer-service connection; requests
fail closed when either is absent.

## Design Decisions

The worker never derives or accepts production Neo N3 private keys. Result
envelopes and relay transactions are signed by the custody signer service under
role-specific key grants. Test code uses the same custody client through an
in-memory transport seam, so missing test provisioning cannot accidentally
reopen local signing.

## Test Coverage

`npm run test:worker` covers route authorization, confidential payload handling,
game-session result signing, custody refusals, replay protection, and worker
lane behavior. Rust enclave-host and signer tests run separately through
`cargo test --workspace --all-targets`.

## Notes

- supports Neo N3
- accepts `encrypted_token` for auth secrets and encrypted JSON payload patches via `encrypted_params`, `encrypted_input`, or JSON-object `encrypted_payload`
- accepts `script` and `script_base64` as programmable compute aliases
- intended to run inside an AWS Nitro Enclave
- designed so multiple registered miniapps can share the same built-in module lanes instead of each deploying their own generic confidential runtime
- can emit Nitro (NSM) attestation documents when `NITRO_EMIT_ATTESTATION=true`
- obtains Neo N3 signatures from the custody signer service; no production
  worker private key is loaded into the JavaScript runtime
- `src/server.js` provides the HTTP entrypoint for container/CVM deployment
- `Dockerfile` packages the worker for Nitro / CVM deployment
