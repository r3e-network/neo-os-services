# Custody Enclave Deployment Runbook

Operator walkthrough for the Nitro enclave that holds the signer service's
vault: the Rust `signer_service` binary inside the `Dockerfile.signer` image,
measured by `build-custody-eif.sh`, started and provisioned by
`start-nitro-custody.sh`. The service contract is
`docs/SIGNER_SERVICE.md` (§5.2 records the enclave routes this flow uses).

Nothing in this runbook is executable on a developer workstation: every step
from "Build the EIF" onward needs a Nitro-capable AL2 host (nitro-cli, the NSM
device, and an instance role whose KMS key policy admits it). Steps marked
**verify by hand** cannot be automated by the scripts and are the operator's
responsibility on the box.

## What the enclave runs

- `Dockerfile.signer` — two stages; the last (measured) one is
  `debian:bookworm-slim` plus the three Rust binaries, `socat`, `iproute2`,
  `libcap2-bin` (present only so the layer can run `setcap`), and nothing else. No
  Node runtime and no `/bin/sh` entrypoint exist in the enclave.
- `/app/bin/nitro_init custody` (`crates/nitro-init`) — PID 1: brings loopback up,
  starts the egress bridge (127.0.0.1:3128 → vsock CID 3:8788, the parent's
  allow-listed CONNECT proxy), starts `signer_service serve` (attested boot is baked
  in), readiness-probes it over loopback, then bridges vsock 8787 → 127.0.0.1:8081.
  Fail-stop: if any of the three processes dies, the whole enclave tears down. The
  POSIX shell it replaced, `deploy/nitro/entrypoint-custody.sh`, lives in git history.
- **Verify by hand:** PID 1 runs as uid 8021, and an unprivileged process cannot bring
  an interface up — so `Dockerfile.signer` grants the `ip` binary the
  `cap_net_admin+ep` file capability and leaves every other one with none. Whether
  that capability survives to runtime is the open part: it needs the
  `security.capable` xattr to come through `nitro-cli` flattening the rootfs into the
  EIF, and the rootfs to be mounted without `nosuid` (a nosuid mount ignores file
  capabilities). Check both from inside the first booted enclave with
  `getcap "$(command -v ip)"`. The boot is correct under either answer as long as the
  enclave kernel left `lo` up on its own, in which case the `ip` call is a no-op. If
  the capability did not survive and `lo` is down, the readiness probe never connects
  and the boot aborts — `nitro-init: signer_service ready; exposing over vsock :8787`
  is the line that proves it worked — and the remaining fix is to run PID 1 as root,
  which changes the measurement.
- `deploy/nitro/start-nitro-custody.sh` — the host side: terminates any enclave
  already holding the CID, runs the EIF, bridges host port 8789 → vsock 8787,
  waits for `/health`, then provisions (below).
- **The CID and host port are not the frontier's.** A host runs two enclaves: the
  frontier (`start-nitro-signer.sh`, `morpheus-oracle.eif`, built from
  `Dockerfile.enclave`) on CID 16 / host port 8787 — the endpoint
  `MORPHEUS_RUNTIME_URL`, `NITRO_API_URL` and the feed-pusher's `SIGNER_URL` all
  name, and where `provision-enclave-compute.sh` pushes the compute config — and
  custody on CID 17 / host port 8789. Both are set in
  `deploy/nitro/morpheus-nitro.env.example`, which is the `EnvironmentFile` of
  both units. They have to differ: the start script terminates whatever enclave
  holds its CID before booting, so a shared CID means killing the frontier and
  answering its consumers with a vault, and a shared host port means the second
  socat bridge cannot bind. `start-nitro-custody.sh` refuses either — but only
  when the frontier's value is actually declared (`MORPHEUS_NITRO_CID` /
  `MORPHEUS_NITRO_HOST_PORT`), so a custody-only host is still free to use 16 and 8787. The vsock port stays 8787 on both: it is per-enclave, and it is what
  `NITRO_SIGNER_VSOCK_PORT` inside the measured image declares, so changing it
  changes PCR0.

## KMS setup (one-time per enclave release)

The master key and the transport token envelope are released through the
attested KMS path: the enclave sends `kms:Decrypt` with a Recipient
`RecipientAttestation` containing a fresh NSM attestation document, and KMS
releases the plaintext only if the document's PCR0 matches the key policy.

1. Create (or rotate to) a KMS symmetric key dedicated to custody, and set a
   key policy condition on the `kms:Decrypt` action:
   `kms:RecipientAttestation:ImageSha384` equal to the **PCR0 of the release
   you are deploying**, plus
   `kms:RecipientAttestation:PCR0BeforeSha384`/`PCR1`/`PCR2` variants if your
   policy template uses them. The authoritative PCR0 pin lives here — not in
   the image, because baking the pin into the image would change the PCR0 it
   pins (see `docs/SIGNER_SERVICE.md` §5.2).
2. Seal the two envelopes with that key using distinct, mandatory encryption
   contexts (`aws kms encrypt` runs on the operator machine):
   - `MORPHEUS_RUNTIME_TOKEN_KMS_CIPHERTEXT_BASE64` — the transport token, a
     printable-ASCII string, 8-512 characters. The enclave validates the
     Bearer token presented at `/provision` against this envelope.
   - `SIGNER_SERVICE_MASTER_KEY_KMS_CIPHERTEXT` — 32 random bytes. This is the
     vault master key; treat it with the same care as a WIF, because whoever
     releases it owns every key the vault seals under it.
     Both values land base64-encoded in the signer env file.
3. Ensure the instance role running the host can `kms:Decrypt` that key — the
   policy's principal is the role whose credentials `start-nitro-custody.sh`
   fetches from IMDSv2.

The host role is deliberately decrypt-only at this boundary. Do not grant it
`secretsmanager:GetSecretValue`, `kms:Encrypt`, `kms:ReEncrypt*`, or
`kms:GenerateDataKey*`. Ciphertext creation is an offline release-operator
ceremony under a different principal. Otherwise a compromised parent could
encrypt attacker-known plaintext and ask an admitted enclave to install it,
which would defeat the recipient-attestation boundary without breaking KMS.

Use these exact context values when encrypting each envelope. The plaintext
files below must already exist in the operator's protected directory; the
master-key file contains exactly 32 binary bytes, not hexadecimal text.

```sh
aws kms encrypt --key-id "$CUSTODY_KMS_KEY_ARN" \
  --plaintext fileb://transport-token.bin \
  --encryption-context "neoos:component=custody,neoos:purpose=transport-token/v1,neoos:vault-id=${CUSTODY_VAULT_ID:?},neoos:profile-sha256=${CUSTODY_PROFILE_SHA256:?},neoos:network-set-sha256=${CUSTODY_NETWORK_SET_SHA256:?},neoos:root-key-version=${CUSTODY_ROOT_KEY_VERSION:?}" \
  --query CiphertextBlob --output text

aws kms encrypt --key-id "$CUSTODY_KMS_KEY_ARN" \
  --plaintext fileb://master-key.bin \
  --encryption-context "neoos:component=custody,neoos:purpose=master-key/v1,neoos:vault-id=${CUSTODY_VAULT_ID:?},neoos:profile-sha256=${CUSTODY_PROFILE_SHA256:?},neoos:network-set-sha256=${CUSTODY_NETWORK_SET_SHA256:?},neoos:root-key-version=${CUSTODY_ROOT_KEY_VERSION:?}" \
  --query CiphertextBlob --output text
```

All four `CUSTODY_*` identity values above must come from the validated, measured
vault profile, not from parent-provided overrides. The profile SHA-256 and network
set SHA-256 are the signer's canonical profile digests, not an arbitrary JSON file
hash. Configure the operator CLI with `AWS_PROFILE=morpheus` and
`AWS_DEFAULT_REGION=us-east-1` for the current TestNet environment. Do not grant
encryption rights to the parent to perform this ceremony.

The enclave chooses the purpose from a compiled enum and the remaining context
from its validated immutable profile. `/provision`
cannot override them. A transport-token envelope cannot be used as a master-key
envelope even when the known token is exactly 32 bytes or an attacker supplies
a second encryption of the same token. Identical ciphertext fields are refused
before KMS, and different ciphertexts with the wrong context fail at KMS.

Legacy envelopes created without an encryption context are rejected by this
release; there is no retry without context. Before updating the enclave, the
release operator must re-encrypt the existing master key and token with the
contexts above, then install both new ciphertexts. Preserve the existing master
key bytes when migrating an existing vault. The host role must remain unable to
encrypt or re-encrypt envelopes. A missing master ciphertext returns an error
and never generates or reads an enclave-local master key.

## Preparing the provisioning env file

`/opt/morpheus/nitro/morpheus-custody-signer.env` (override with
`MORPHEUS_CUSTODY_SIGNER_ENV`):

```
# The transport token, presented as Bearer by /provision and validated
# against its envelope. Printable ASCII, 8-512 chars.
MORPHEUS_RUNTIME_TOKEN=<token>
# Both KMS ciphertexts are required and bound to their distinct custody contexts.
MORPHEUS_RUNTIME_TOKEN_KMS_CIPHERTEXT_BASE64=<base64>
SIGNER_SERVICE_MASTER_KEY_KMS_CIPHERTEXT=<base64>
# Region, when not derivable from AWS_REGION.
SIGNER_SERVICE_KMS_REGION=<region>
```

The start script refuses the file outright if it contains a plaintext
`SIGNER_SERVICE_MASTER_KEY=` line (RC2 — the enclave refuses it a second time,
at its own `/provision`, with 403 `signer-provision-forbidden`), or the retired
`MORPHEUS_ALLOW_PLAINTEXT_KEY_PROVISION=`. Only the whitelisted names above are
projected into the provision body; everything else in the file stays on the
host (the enclave would refuse unknown keys with 400 anyway).

## Build the EIF and pin the measurements

The durable custody build now requires the public, deployment-specific
`deploy/nitro/custody-vault-profile.json`. There is deliberately no example
profile that can accidentally be admitted as production configuration. Obtain
the actual authority origin, snapshot bucket, receipt public key, custody KMS
key, network identity, and preserved root commitment through the state-security
deployment ceremony, then validate them with the signer's canonical parser.
Do not insert a private key, WIF, bearer token, or ciphertext envelope in this
file. `/provision` cannot supply or override the profile.

```sh
cargo run --locked -p neo-signer --bin signer_service -- \
  validate-vault-profile deploy/nitro/custody-vault-profile.json testnet
```

This command has no NSM, KMS, database, or network side effects. Its JSON output
distinguishes the raw `file_sha256` from canonical `profile_sha256` and
`network_set_sha256`. Use the latter two for KMS context. The current durable
coordinator build is TestNet-only; MainNet is refused before Docker invocation.

Both independent Docker builds receive the same raw file digest and verify it
inside the builder. The runtime image contains the validated profile as a
root-owned 0444 file, with its path baked into
`SIGNER_SERVICE_VAULT_PROFILE_FILE`. The release manifest includes the identity
read back by the actual built binary in a network-disabled container.

The build also emits `<release>.egress.yaml` beside the measurement manifest.
It derives exact authority, regional KMS, regional S3, and bucket-specific S3
destinations from the validated profile. Review and install it for the dedicated
custody egress service using `ENCLAVE_EGRESS_ALLOWLIST`; do not replace a shared
runtime allowlist blindly or allow `*.amazonaws.com`. The generated file does
not deploy or authorize any destination by itself. Verify real TLS routing and
the host's direct-access denials before accepting the release.

Bootstrap ordering is still a release gate: an inert independent authority must
exist before its public outputs can enter the measured profile, and its exact
scope/PCR admission must be activated only after both EIF measurements agree.
Do not use zero PCRs, wildcard admission, or a mutable parent-supplied profile to
break this dependency. Retained S3 Object Lock drill objects are not disposable.

Build the dedicated custody EIF on the reviewed Nitro host. The durable
coordinator supports TestNet only. Use a distinct release ID for each
reviewed build.

```sh
MORPHEUS_NETWORK=testnet \
  MORPHEUS_RELEASE=custody-$(date -u +%F.%H%M%S) \
  SIGNER_SERVICE_WORKLOAD_AUDIENCE=http://127.0.0.1:8789 \
  deploy/nitro/build-custody-eif.sh --verify-reproducible
```

`SIGNER_SERVICE_WORKLOAD_AUDIENCE` is the exact canonical origin NeoNexus puts
in `X-NeoOS-Audience`. It names the caller-visible host bridge or TLS endpoint,
not the enclave's private `127.0.0.1:8081` listener. The build script defaults it
to `http://127.0.0.1:${MORPHEUS_CUSTODY_HOST_PORT:-8789}`; set it explicitly for
an external TLS origin. It is baked into the EIF because Nitro cannot inject a
process environment at `run-enclave`, so changing the origin or host port
requires rebuilding, remeasuring, and repinning the KMS policy. Adding it to the
later `/provision` body would be too late: the signer fixes its authentication
policy before it accepts that request.

The build script runs a second Rust build with `--no-cache` by default.
The explicit `--verify-reproducible` flag selects the same behavior. Compare
PCR0, PCR1 and PCR2 from the two EIF builds. Stop if any value is missing or
differs. Review the image digest and source commit each time a base changes.

For publication, verify that `deploy/nitro/measurements/<release>.json` names
`morpheus-custody`, `testnet` and the reviewed commit, and records
`reproducible_verified: true`. Follow the
[KMS publication procedure](../../deploy/nitro/kms/README.md#publishing-a-pin)
to include the exported custody policy and its matching pin with the manifest.
Remove only the corresponding `unpublished` entry. Run
`npm run check:nitro-measurements` on the complete change before rollout.
Keep the Oracle web verifier list scoped to `morpheus-oracle`.

**Verify by hand:** read the manifest before committing it — release, network,
git commit — and confirm the PCR0 matches what the KMS key policy pins. The
boot report and `GET /attestation` both surface the measured PCR0; if they
disagree with the manifest, stop.

## Start and provision

```sh
deploy/nitro/start-nitro-custody.sh
```

On success the script prints `{"status":"ok","vault_fingerprint":"…"}`. Between
enclave start and a successful provision, `/health` answers
`{"status":"unprovisioned"}` and every custody/management route answers
`503 signer-not-provisioned` — the sealed window (§5.2). Provisioning happens
once per boot; a second call answers `409 signer-provision-already-done`. The
window is as short as the readiness loop plus one provision round-trip.

**Verify by hand:** `curl -s http://127.0.0.1:8789/health` says `ok`, and the
fingerprint is the one you expect for the master key you sealed (the
fingerprint is SHA-256 of the key, truncated — it identifies the key without
being derived from anything signable).

## Supervision (systemd)

Run by hand, the script stays in the foreground — it ends in `wait` on the socat
bridge, which is what keeps the enclave reachable — so it dies with your
terminal, and nothing brings the enclave back after a reboot or a crash. That
matters more here than for the frontier: the rootfs is memory-backed, so every
boot starts sealed, and an unsupervised crash therefore leaves a host whose
custody routes answer `503 signer-not-provisioned` indefinitely while the
consumers that sign through it (relayer, worker, feed-pusher) fail with it.

`deploy/systemd/morpheus-nitro-custody.service` owns that lifecycle:

```sh
sudo cp deploy/systemd/morpheus-nitro-custody.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now morpheus-nitro-custody.service
journalctl -u morpheus-nitro-custody.service -f
```

It is a **peer** of `morpheus-nitro-signer.service`, not a replacement: the two
units run the two enclaves on their own CID and port, and the frontier's
dependents (`morpheus-nitro-kms-proxy`, `morpheus-nitro-provision`,
`morpheus-relayer-nitro`) keep pointing at the frontier unit alone. Custody
orders itself after `morpheus-nitro-egress.service` instead, because the KMS
`Decrypt` that `/provision` performs leaves through the parent's allow-listed
CONNECT proxy — not through the vsock KMS proxy on 8001, which serves the
frontier's in-enclave kmstool path.

## Attestation check (what a remote verifier does)

```sh
NONCE=$(openssl rand -hex 16)
curl -s "http://127.0.0.1:8789/attestation?nonce=$NONCE" | jq .
```

The reply carries the vault fingerprint, the boundary JSON with its
`boundaries_sha256`, the echoed nonce, and `attestation_document` (base64 COSE
Sign1). A verifier confirms: PCRs match the committed manifest, the nonce was
the one it supplied, `user_data` decodes to
`{"runtime":"neo-signer-custody","vault":…,"boundaries_sha256":…}` and the
digest equals SHA-256 of the boundary JSON in the reply. The same check runs
without a nonce for a quick liveness read.

Each boundary entry includes both the network label and numeric
`network_magic`; verify both against the intended chain. A magic-only change
must change `boundaries_sha256`.

## Provision dedicated raw-only roles

The frontier's `worker`, updater-compatibility, or other digest lanes must not
reuse a transaction/consensus authority key. For each required raw lane:

1. generate/import a dedicated key;
2. save a policy with `allow_raw: true` and all of `allow_consensus`,
   `allow_transfer`, `allow_contract_call`, and `allow_global_scope` false;
3. create a caller granted only that key and capability `raw_sign`;
4. bind the role key id into the frontier EIF build, then seal the caller token
   as the `neoos/custody-caller-token/v1` network/version envelope and place
   only its ciphertext in the frontier signer env as
   `SIGNER_SERVICE_TOKEN_KMS_CIPHERTEXT_BASE64`.

The signer rejects a mixed raw/semantic policy, and `/sign/raw` rejects a
caller that has only `sign`. The collision preimage
`networkMagicLE || SHA256(unsignedTransaction)` is therefore not signable by a
semantic authority key.

## Failures worth knowing by name

- **Enclave exits at boot, log says `attested boot refused`** — the boot guard
  could not answer the NSM (wrong image, non-Nitro host, or the device is
  missing). This is fail-closed behavior; the custody image refuses to serve
  anywhere but inside a Nitro enclave.
- **`503 signer-provision-failed`** — the KMS release failed: key policy,
  region, or instance-role credentials. The detail names the HTTP failure; the
  instance credentials are fetched fresh from IMDSv2 each run, so a role
  change takes effect on the next start.
- **`401 signer-provision-unauthorized`** — the Bearer token does not match the
  released envelope. The token in the env file and the token sealed in
  `MORPHEUS_RUNTIME_TOKEN_KMS_CIPHERTEXT_BASE64` must be the same string.
- **The enclave dies if one process dies** — the entrypoint fail-stops on
  purpose. `nitro-cli console --enclave-id <id>` shows the entrypoint's stderr;
  the boot report (bound address, vault state, measured PCR0) is there.

## Ephemeral state (read this before an enclave restart)

The enclave's rootfs is memory-backed: terminating the enclave destroys the
database, the audit trail, and every key row minted inside it. The master key
survives only as its KMS ciphertext. Consequences:

- Every boot starts sealed and needs `/provision` again (fresh envelopes are
  not required — the same ciphertexts release again).
- Keys minted _inside_ the enclave after boot exist only in enclave memory;
  re-create them (or re-import) after each restart, through a caller you also
  re-create. This is the known limitation the consumer migration (§7 step 3)
  plans to close; until then treat enclave restarts as maintenance windows.
- Key secrets at rest are sealed under the master key and caller tokens are
  stored as digests only. This does not authenticate the database's policies,
  grants, audit, spend or replay records. A host-supplied vault directory is not
  a trusted restore source without whole-state authentication and rollback
  protection; that restore flow is still outstanding.
- The attested provision path requires
  `SIGNER_SERVICE_MASTER_KEY_KMS_CIPHERTEXT`; it has no enclave-born fallback.
  Purpose-bound KMS envelopes protect key installation, but do not restore the
  SQLite database, protect it from rollback, or make Nitro state durable. The
  restart limitations above remain until the state-persistence work is complete.
