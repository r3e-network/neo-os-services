//! Dispatch-level tests — the fixtures from `enclave-server.test.mjs` ported
//! to the pure core: route matching over `(method, path)`, the 404 contract,
//! the auth gate and its fail-closed message, the compute passthrough, the
//! attestation binding, the provision bootstrap and the sign shims. The state
//! is assembled from the support doubles; nothing here touches a socket.

use super::*;
use crate::RUNTIME_NAME;
use serde_json::json;

#[path = "support.rs"]
#[allow(clippy::duplicate_mod)] // intentional: one shared doubles file per test module
mod support;
use support::*;

const VALID_UNSIGNED_N3: &str = "0001000000000000000000000000000000000000006400000001cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd01002dc21f0c0e66756c66696c6c526571756573740c1467452301efcdab8967452301efcdab896745230141627d5b52";

fn valid_payload_preimage() -> String {
    format!("4e335435{VALID_UNSIGNED_N3}")
}

fn plain() -> http::HeaderMap {
    let mut headers = http::HeaderMap::new();
    headers.insert(
        http::header::HOST,
        http::HeaderValue::from_static("127.0.0.1"),
    );
    headers
}

fn dispatch_outcome(
    harness: &TestState,
    method: &str,
    raw_url: &str,
    headers: &http::HeaderMap,
    body: &str,
) -> DispatchOutcome {
    dispatch(&harness.state, method, raw_url, headers, body)
}

fn error_body(message: &str) -> serde_json::Value {
    json!({ "status": "error", "error": message, "runtime": RUNTIME_NAME })
}

#[test]
fn parse_body_matches_ecmascript_trim_and_classifies_bad_json_as_client_error() {
    assert_eq!(
        parse_body("\u{feff}{\"ok\":true}").expect("ECMAScript trim removes FEFF"),
        json!({ "ok": true })
    );
    assert!(
        parse_body("\u{0085}{}").is_err(),
        "U+0085 is not JS whitespace"
    );
    assert_eq!(parse_body("{").unwrap_err().status, 400);
}

// ---------------------------------------------------------------------------
// Routing + 404
// ---------------------------------------------------------------------------

#[test]
fn an_unknown_route_is_a_404_naming_the_path() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    let outcome = dispatch_outcome(&harness, "GET", "/nope", &plain(), "");
    assert_eq!(outcome.status, 404);
    assert_eq!(
        outcome.body,
        json!({ "error": "not found", "path": "/nope" })
    );
}

#[test]
fn network_prefixed_and_exact_routes_reach_the_same_handler() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    let exact = dispatch_outcome(&harness, "GET", "/health", &plain(), "");
    let prefixed = dispatch_outcome(&harness, "GET", "/testnet/health", &plain(), "");
    assert_eq!(exact.status, 200);
    assert_eq!(prefixed.status, 200);
    assert_eq!(exact.body["runtime"], RUNTIME_NAME);
    assert_eq!(prefixed.body["network"], "testnet");
}

#[test]
fn a_two_segment_prefix_never_reaches_health_or_admin() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    // The mjs suite's '/evil/path/health' fixture: 404, not a health read.
    let outcome = dispatch_outcome(&harness, "GET", "/evil/path/health", &plain(), "");
    assert_eq!(outcome.status, 404);
    assert_eq!(outcome.body["error"], "not found");

    // Even with a valid token, an unmatched admin path stays a 404 — and it
    // never consumed auth.
    let outcome = dispatch_outcome(
        &harness,
        "POST",
        "/mainnet/admin/wipe",
        &bearer("s3cret"),
        "",
    );
    assert_eq!(outcome.status, 404);
}

#[test]
fn a_trailing_slash_is_stripped_once_like_the_node_dispatch() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    let outcome = dispatch_outcome(&harness, "GET", "/health/", &plain(), "");
    assert_eq!(outcome.status, 200);
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

#[test]
fn health_is_200_when_compute_and_signer_are_ready() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    let outcome = dispatch_outcome(&harness, "GET", "/health", &plain(), "");
    assert_eq!(outcome.status, 200);
    assert_eq!(outcome.body["status"], "ok");
    assert_eq!(outcome.body["ready"], true);
    assert_eq!(outcome.body["checks"]["compute"], true);
    assert_eq!(outcome.body["checks"]["signer"], true);
    assert_eq!(outcome.body["plaintext_key_provision_allowed"], false);
    assert_eq!(outcome.body["kms_diag"], json!({ "state": "not_run" }));
}

#[test]
fn health_is_503_and_carries_the_signer_error_when_degraded() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::unconfigured(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    let outcome = dispatch_outcome(&harness, "GET", "/health", &plain(), "");
    assert_eq!(outcome.status, 503);
    assert_eq!(outcome.body["status"], "degraded");
    assert_eq!(outcome.body["ready"], false);
    assert_eq!(outcome.body["key_source"]["oracle_verifier"], "none");
}

// ---------------------------------------------------------------------------
// Auth gate + fail-closed
// ---------------------------------------------------------------------------

#[test]
fn sensitive_routes_fail_closed_without_any_configured_token() {
    let harness = test_state(
        &[],
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    for (method, path) in [
        ("POST", "/oracle/fulfill"),
        ("POST", "/feed/sign"),
        ("POST", "/sign/payload"),
        ("POST", "/keys/derived"),
        ("POST", "/oracle/query"),
        ("POST", "/oracle/smart-fetch"),
        ("POST", "/oracle/decrypt"),
        ("POST", "/oracle/message-reveal"),
        ("POST", "/session/start"),
        ("POST", "/session/step"),
        ("POST", "/session/finalize"),
        ("POST", "/automation/execute"),
        ("POST", "/oracle/feed"),
    ] {
        let outcome = dispatch_outcome(&harness, method, path, &plain(), "{}");
        assert_eq!(outcome.status, 401, "{path}");
        assert_eq!(
            outcome.body,
            error_body("runtime authorization is not configured"),
            "{path}"
        );
    }
}

#[test]
fn sensitive_routes_require_a_matching_bearer() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    for (method, path) in [
        ("POST", "/oracle/fulfill"),
        ("POST", "/feed/sign"),
        ("POST", "/sign/payload"),
        ("POST", "/keys/derived"),
        ("POST", "/oracle/query"),
        ("POST", "/oracle/smart-fetch"),
        ("POST", "/oracle/decrypt"),
        ("POST", "/oracle/message-reveal"),
        ("POST", "/session/start"),
        ("POST", "/session/step"),
        ("POST", "/session/finalize"),
        ("POST", "/automation/execute"),
        ("POST", "/oracle/feed"),
    ] {
        let outcome = dispatch_outcome(&harness, method, path, &plain(), "{}");
        assert_eq!(outcome.status, 401, "{path}");
        assert_eq!(outcome.body, error_body("unauthorized"), "{path}");
    }
}

// ---------------------------------------------------------------------------
// Oracle read lanes — Phase 9: in-process
// ---------------------------------------------------------------------------

#[test]
fn the_oracle_query_lane_is_served_in_process() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    let outcome = dispatch_outcome(
        &harness,
        "POST",
        "/mainnet/oracle/query",
        &bearer("s3cret"),
        &body_json(&json!({ "url": "https://example.com/data" })),
    );
    assert_eq!(outcome.status, 200);
    // The fold's own envelope — `buildOracleResponse` — not the child's reply.
    assert_eq!(outcome.body["mode"], "fetch");
    assert_eq!(outcome.body["status_code"], 200);
    assert_eq!(outcome.body["request_source"], "chain-dispatcher");
    assert_eq!(outcome.body["result"], json!({}));
    // Nothing reached the unmigrated-fulfillment seam; the upstream went
    // through the in-process IO plane.
    assert!(harness.bridge.forwards().is_empty());
    assert_eq!(harness.oracle_io.fetches()[0].1, "https://example.com/data");
}

#[test]
fn the_oracle_public_key_route_is_ungated_and_resolves_in_process() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    // No bearer header — the lane stays public, exactly like the Node dispatch.
    let outcome = dispatch_outcome(&harness, "GET", "/oracle/public-key", &plain(), "");
    // The harness carries no oracle key material, so the full
    // ensureOracleKeyMaterial tree runs in-process and fails closed.
    assert_eq!(outcome.status, 400);
    assert!(outcome.body["error"]
        .as_str()
        .expect("error string")
        .starts_with("oracle key material unavailable"));
    // Nothing reached the unmigrated-fulfillment seam.
    assert!(harness.bridge.forwards().is_empty());
}

// ---------------------------------------------------------------------------
// Attestation over dispatch
// ---------------------------------------------------------------------------

#[test]
fn a_get_attestation_binds_the_digest_and_echoes_the_nonce() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    let outcome = dispatch_outcome(
        &harness,
        "GET",
        "/attestation?nonce=aabb&fulfillment_digest_hex=ccdd",
        &plain(),
        "",
    );
    assert_eq!(outcome.status, 200);
    assert_eq!(outcome.body["status"], "ok");
    assert_eq!(outcome.body["nonce"], "aabb");
    let expected = {
        use sha2::{Digest, Sha256};
        hex::encode(Sha256::digest([0xcc, 0xdd]))
    };
    assert_eq!(outcome.body["user_data_hex"], expected);
    let calls = harness.attest.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].nonce.as_deref(), Some(&[0xaa, 0xbb][..]));
    assert_eq!(calls[0].user_data.as_ref().map(hex::encode), Some(expected));
}

#[test]
fn an_odd_nonce_is_a_400_before_anything_else() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    let outcome = dispatch_outcome(
        &harness,
        "POST",
        "/attestation",
        &plain(),
        &body_json(&json!({ "nonce": "abc", "fulfillment_digest_hex": "zz" })),
    );
    assert_eq!(outcome.status, 400);
    assert_eq!(outcome.body, error_body("nonce must be even-length hex"));
}

// ---------------------------------------------------------------------------
// Provision over dispatch
// ---------------------------------------------------------------------------

const RUNTIME_CIPHERTEXT: &str = "runtime-token-ciphertext";
const RELEASED_TOKEN: &str = "released-runtime-token-0123456789abcdef";

fn released_envelope(version: i64, network: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "purpose": "neoos/nitro-runtime-auth/v1",
        "network": network,
        "version": version,
        "token": RELEASED_TOKEN,
    }))
    .expect("envelope")
}

#[test]
fn the_first_provision_bootstraps_from_the_kms_envelope() {
    let harness = test_state(
        &[
            ("AWS_ACCESS_KEY_ID", "AKID"),
            ("AWS_SECRET_ACCESS_KEY", "secret"),
        ],
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::releasing(RUNTIME_CIPHERTEXT, released_envelope(1, "testnet")),
    );
    let outcome = dispatch_outcome(
        &harness,
        "POST",
        "/provision",
        &bearer(RELEASED_TOKEN),
        &body_json(&json!({
            "env": {
                "MORPHEUS_RUNTIME_TOKEN_KMS_CIPHERTEXT_BASE64": RUNTIME_CIPHERTEXT,
                "TD_KEY": "twelve-data-key",
            }
        })),
    );
    assert_eq!(outcome.status, 200, "{:?}", outcome.body);
    assert_eq!(outcome.body["status"], "ok");
    assert_eq!(outcome.body["runtime"], RUNTIME_NAME);
    assert_eq!(outcome.body["network"], "testnet");
    assert_eq!(outcome.body["provisioned"], true);
    // The apply loop records every whitelisted key it materialized — the
    // ciphertext included (the mjs fixture asserts its presence too).
    assert_eq!(
        outcome.body["env_keys"],
        json!(["MORPHEUS_RUNTIME_TOKEN_KMS_CIPHERTEXT_BASE64", "TD_KEY"])
    );
    assert_eq!(outcome.body["roles"].as_array().expect("roles").len(), 6);

    // The materialized token authorizes the NEXT request — the trusted set is
    // live.
    let outcome = dispatch_outcome(
        &harness,
        "POST",
        "/keys/derived",
        &bearer(RELEASED_TOKEN),
        &body_json(&json!({ "role": "updater" })),
    );
    assert_eq!(outcome.status, 200, "{:?}", outcome.body);
}

#[test]
fn the_first_provision_refuses_a_mismatched_presented_token() {
    let harness = test_state(
        &[
            ("AWS_ACCESS_KEY_ID", "AKID"),
            ("AWS_SECRET_ACCESS_KEY", "secret"),
        ],
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::releasing(RUNTIME_CIPHERTEXT, released_envelope(1, "testnet")),
    );
    let outcome = dispatch_outcome(
        &harness,
        "POST",
        "/provision",
        &bearer("not-the-released-token-not-the-released-token"),
        &body_json(&json!({
            "env": { "MORPHEUS_RUNTIME_TOKEN_KMS_CIPHERTEXT_BASE64": RUNTIME_CIPHERTEXT }
        })),
    );
    assert_eq!(outcome.status, 401);
    assert_eq!(outcome.body, error_body("unauthorized"));
}

#[test]
fn the_first_provision_requires_the_kms_ciphertext() {
    // The mjs fixture deletes every TOKEN_ENV_KEY first: with an empty trusted
    // set the request falls through to materialization, which fails without a
    // ciphertext in the body.
    let harness = test_state(
        &[("MORPHEUS_NETWORK", "testnet")],
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    let outcome = dispatch_outcome(
        &harness,
        "POST",
        "/provision",
        &bearer("whatever"),
        &body_json(&json!({ "env": { "TD_KEY": "x" } })),
    );
    assert_eq!(outcome.status, 401);
    assert_eq!(
        outcome.body,
        error_body("first provision requires MORPHEUS_RUNTIME_TOKEN_KMS_CIPHERTEXT_BASE64")
    );
}

// ---------------------------------------------------------------------------
// Sign shims over dispatch
// ---------------------------------------------------------------------------

#[test]
fn sign_payload_passes_the_custody_body_through() {
    // SVC-B-1: the lane is retired by default, so the parity test that proves
    // the custody body passes through must opt it back in explicitly.
    let mut pairs = healthy_overlay();
    pairs.push((crate::sign::BLIND_SIGN_OPT_IN_ENV, "1"));
    let harness = test_state(
        &pairs,
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    let outcome = dispatch_outcome(
        &harness,
        "POST",
        "/sign/payload",
        &bearer("s3cret"),
        &body_json(
            &json!({ "key_role": "verifier", "data_hex": format!("0x{}", valid_payload_preimage().to_ascii_uppercase()) }),
        ),
    );
    assert_eq!(outcome.status, 200);
    assert_eq!(outcome.body["role"], "oracle_verifier");
    let calls = harness.signer.n3_transaction_calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].0, "testnet");
    assert_eq!(calls[0].1, "oracle_verifier");
    assert_eq!(calls[0].2, VALID_UNSIGNED_N3);
    assert!(calls[0].3.starts_with("n3-payload:testnet:"));
    assert!(harness.signer.sign_calls().is_empty());
}

#[test]
fn sign_payload_refuses_unknown_roles_instead_of_defaulting() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    // The Node server silently signed this with the UPDATER key. The shim
    // refuses — that divergence is the point.
    let outcome = dispatch_outcome(
        &harness,
        "POST",
        "/sign/payload",
        &bearer("s3cret"),
        &body_json(&json!({ "key_role": "typo_role", "data_hex": "cafe" })),
    );
    assert_eq!(outcome.status, 400);
    assert_eq!(
        outcome.body["error"],
        "key_role must be one of oracle_verifier, updater, relayer, worker"
    );
    assert!(harness.signer.sign_calls().is_empty());
}

#[test]
fn sign_payload_validates_the_data_hex() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    for data in ["", "abc", "zzzz"] {
        let outcome = dispatch_outcome(
            &harness,
            "POST",
            "/sign/payload",
            &bearer("s3cret"),
            &body_json(&json!({ "key_role": "updater", "data_hex": data })),
        );
        assert_eq!(outcome.status, 400, "{data}");
        assert_eq!(outcome.body, error_body("data_hex is required"), "{data}");
    }
}

#[test]
fn keys_derived_reports_the_identity_without_secrets() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    let outcome = dispatch_outcome(
        &harness,
        "POST",
        "/keys/derived",
        &bearer("s3cret"),
        &body_json(&json!({ "role": "updater" })),
    );
    assert_eq!(outcome.status, 200);
    assert_eq!(outcome.body["status"], "ok");
    assert_eq!(outcome.body["role"], "updater");
    assert_eq!(
        outcome.body["derived"]["neo_n3"]["address"],
        "Nd5tGBUrXa3YylLBYbwZSp8BhRd1vcaFqm"
    );
    assert_eq!(outcome.body["neo_n3"], outcome.body["derived"]["neo_n3"]);
}

#[test]
fn an_unconfigured_signer_is_a_503_with_the_exact_message() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::unconfigured(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    let outcome = dispatch_outcome(
        &harness,
        "POST",
        "/sign/payload",
        &bearer("s3cret"),
        &body_json(&json!({ "key_role": "updater", "data_hex": "cafe" })),
    );
    assert_eq!(outcome.status, 503);
    assert_eq!(
        outcome.body,
        error_body("updater signer is not configured or does not match pinned identity")
    );
}

// ---------------------------------------------------------------------------
// Error rendering
// ---------------------------------------------------------------------------

#[test]
fn a_malformed_body_is_a_client_error_with_the_catch_all_shape() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    let outcome = dispatch_outcome(
        &harness,
        "POST",
        "/sign/payload",
        &bearer("s3cret"),
        "{not json",
    );
    assert_eq!(outcome.status, 400);
    assert_eq!(outcome.body["status"], "error");
    assert_eq!(outcome.body["runtime"], RUNTIME_NAME);
    assert!(outcome.body["error"].is_string());
}

#[test]
fn an_unparsable_url_is_a_500_not_a_panic() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    // A URL the `url` crate refuses to join (invalid host character in base
    // comes from the header, not the path).
    let mut headers = http::HeaderMap::new();
    headers.insert(
        http::header::HOST,
        http::HeaderValue::from_static("bad host with spaces"),
    );
    let outcome = dispatch_outcome(&harness, "GET", "/health", &headers, "");
    assert_eq!(outcome.status, 500);
    assert_eq!(outcome.body["status"], "error");
}

#[test]
fn an_empty_method_is_get_and_a_whitespace_method_matches_nothing() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    assert_eq!(
        dispatch_outcome(&harness, "", "/health", &plain(), "").status,
        200
    );
    assert_eq!(
        dispatch_outcome(&harness, "   ", "/health", &plain(), "").status,
        404
    );
}

/// SVC-B-1 at the dispatch boundary: the route is reachable and authenticated
/// exactly as before, and still refuses rather than producing an
/// oracle_verifier signature over a caller-chosen digest.
#[test]
fn dispatch_refuses_the_retired_blind_sign_lane_by_default() {
    let harness = test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    let outcome = dispatch_outcome(
        &harness,
        "POST",
        "/sign/payload",
        &bearer("s3cret"),
        &body_json(&json!({ "key_role": "oracle_verifier", "data_hex": "cafe" })),
    );
    assert_eq!(outcome.status, 503);
    assert!(
        outcome.body["error"]
            .as_str()
            .unwrap_or_default()
            .contains("blind payload signing is retired"),
        "{:?}",
        outcome.body
    );
    assert!(harness.signer.sign_calls().is_empty());
}

// ---------------------------------------------------------------------------
// SVC-B-4 — admission control runs before the handler (CL-34)
// ---------------------------------------------------------------------------

/// `MORPHEUS_MAX_INFLIGHT_<ROUTE>` caps concurrency per route. With a cap of
/// one and one slot already held, the next request must be REFUSED, not
/// queued: on a single node with no reassignment path, an unbounded queue of
/// blocking handlers inside a fixed-memory enclave stops the node answering
/// even /health.
#[test]
fn a_capped_route_refuses_the_request_past_its_limit() {
    let mut pairs = healthy_overlay();
    pairs.push(("MORPHEUS_MAX_INFLIGHT_ORACLE_QUERY", "1"));
    let harness = test_state(
        &pairs,
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );

    // Hold the route's only slot, exactly as an in-flight request would.
    let env = harness
        .state
        .overlay
        .read()
        .expect("overlay lock")
        .merged_map();
    let read_env = |name: &str| env.get(name).cloned();
    let held = match harness
        .state
        .overload
        .acquire("/oracle/query", &json!({}), &read_env)
    {
        neo_os_compute::overload::AcquireOutcome::Granted(slot) => slot,
        other => panic!("the first request must be admitted: {}", other.ok()),
    };

    let outcome = dispatch_outcome(
        &harness,
        "POST",
        "/oracle/query",
        &bearer("s3cret"),
        &body_json(&json!({ "url": "https://api.example.com/x" })),
    );
    assert_eq!(outcome.status, 503);
    assert_eq!(outcome.body["error"], "overloaded");
    assert_eq!(outcome.body["route"], "oracle_query");
    assert_eq!(outcome.body["limit"], 1);

    // Releasing the slot re-opens the route: the cap bounds concurrency, it
    // does not latch the lane off.
    drop(held);
    let after = dispatch_outcome(
        &harness,
        "POST",
        "/oracle/query",
        &bearer("s3cret"),
        &body_json(&json!({ "url": "https://api.example.com/x" })),
    );
    assert_ne!(after.status, 503, "{:?}", after.body);
}

/// The reservation is released when the handler's arm ends, including when
/// the handler itself fails — otherwise one failing request would permanently
/// consume capacity.
#[test]
fn a_failing_handler_still_releases_its_slot() {
    let mut pairs = healthy_overlay();
    pairs.push(("MORPHEUS_MAX_INFLIGHT_SIGN_PAYLOAD", "1"));
    let harness = test_state(
        &pairs,
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    for _ in 0..3 {
        let outcome = dispatch_outcome(
            &harness,
            "POST",
            "/sign/payload",
            &bearer("s3cret"),
            &body_json(&json!({ "key_role": "oracle_verifier", "data_hex": "cafe" })),
        );
        // The blind-sign lane is retired (SVC-B-1), so this is its refusal —
        // what matters here is that it is never the overload 503.
        assert_ne!(outcome.body["error"], "overloaded", "{:?}", outcome.body);
    }
    assert!(
        harness.state.overload.snapshot().is_empty(),
        "no slot may be left held: {:?}",
        harness.state.overload.snapshot()
    );
}

/// A cap cannot be walked around with the optional single-segment network
/// prefix the dispatcher accepts: `/mainnet/oracle/query` shares the counter
/// with `/oracle/query`.
#[test]
fn the_network_prefix_does_not_bypass_the_cap() {
    let mut pairs = healthy_overlay();
    pairs.push(("MORPHEUS_MAX_INFLIGHT_ORACLE_QUERY", "1"));
    let harness = test_state(
        &pairs,
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    let env = harness
        .state
        .overlay
        .read()
        .expect("overlay lock")
        .merged_map();
    let read_env = |name: &str| env.get(name).cloned();
    let _held = match harness
        .state
        .overload
        .acquire("/oracle/query", &json!({}), &read_env)
    {
        neo_os_compute::overload::AcquireOutcome::Granted(slot) => slot,
        _ => panic!("the first request must be admitted"),
    };
    let outcome = dispatch_outcome(
        &harness,
        "POST",
        "/mainnet/oracle/query",
        &bearer("s3cret"),
        &body_json(&json!({ "url": "https://api.example.com/x" })),
    );
    assert_eq!(outcome.status, 503, "{:?}", outcome.body);
    assert_eq!(outcome.body["error"], "overloaded");
}

/// Admission runs AFTER authentication, so an unauthorized caller cannot
/// consume the capacity a legitimate one needs.
#[test]
fn an_unauthorized_request_consumes_no_capacity() {
    let mut pairs = healthy_overlay();
    pairs.push(("MORPHEUS_MAX_INFLIGHT_ORACLE_QUERY", "1"));
    let harness = test_state(
        &pairs,
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    let outcome = dispatch_outcome(
        &harness,
        "POST",
        "/oracle/query",
        &bearer("wrong-token"),
        &body_json(&json!({ "url": "https://api.example.com/x" })),
    );
    assert_eq!(outcome.status, 401);
    assert!(harness.state.overload.snapshot().is_empty());
}

// ---------------------------------------------------------------------------
// Strict network labels
// ---------------------------------------------------------------------------

const TEST_VRF_ROOT: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const TEST_ACCOUNT: &str = "0x11223344556677889900aabbccddeeff00112233";

/// An overlay under which every lane below signs on a reviewed network:
/// NeoDID salt and unverified-uid opt-in, the TestNet paymaster policy, a
/// KMS-sourced VRF root and the legacy blind-sign opt-in.
fn signing_overlay(network: &'static str) -> Vec<(&'static str, &'static str)> {
    vec![
        ("MORPHEUS_NETWORK", network),
        ("NITRO_API_TOKEN", "s3cret"),
        ("NEODID_SECRET_SALT", "fixture"),
        ("MORPHEUS_NEODID_ALLOW_UNVERIFIED_UID", "true"),
        ("MORPHEUS_PAYMASTER_TESTNET_ENABLED", "true"),
        ("MORPHEUS_PAYMASTER_TESTNET_POLICY_ID", "policy-1"),
        ("MORPHEUS_GAME_SECRET_ROOT_HEX", TEST_VRF_ROOT),
        ("MORPHEUS_GAME_SECRET_ROOT_SOURCE", "nitro-recipient-kms"),
        (crate::sign::BLIND_SIGN_OPT_IN_ENV, "1"),
    ]
}

/// The request body each lane accepts on TestNet, with `extra` merged in.
fn lane_body(route: &str, extra: &serde_json::Value) -> serde_json::Value {
    let mut body = match route {
        "/neodid/bind" => json!({
            "provider": "twitter",
            "provider_uid": "uid-1",
            "vault_account": TEST_ACCOUNT,
        }),
        "/neodid/action-ticket" => json!({
            "provider": "twitter",
            "provider_uid": "uid-1",
            "disposable_account": TEST_ACCOUNT,
            "action_id": "vote-1",
        }),
        "/paymaster/authorize" => json!({
            "account_id": "0x1234567890abcdef1234567890abcdef12345678",
            "target_contract": "0xabcdef1234567890abcdef1234567890abcdef12",
            "method": "transfer",
            "operation_hash": format!("0x{}", "00".repeat(31) + "01"),
            "estimated_gas_units": 100,
        }),
        "/vrf/random" => json!({ "request_id": "req-1" }),
        "/compute/execute" => json!({ "function": "hash.sha256", "input": {} }),
        "/sign/payload" => json!({ "key_role": "verifier", "data_hex": valid_payload_preimage() }),
        "/keys/derived" => json!({ "role": "worker" }),
        "/feed/sign" => json!({
            "chain": "neo_n3",
            "symbols": ["NEO-USD"],
            "write_mode": "updateFeed",
            "operation": "updateFeed",
        }),
        "/oracle/fulfill" => json!({
            "chain": "neo_n3",
            "request_type": "oracle_query",
            "request_id": "4242",
            "payload": {
                "symbol": "BTC/USD",
                "requester": format!("0x{}", "aa".repeat(20)),
            },
            "fulfillment_context": {},
            "nonce": "",
        }),
        other => panic!("no body for {other}"),
    };
    let object = body.as_object_mut().expect("lane body object");
    for (key, value) in extra.as_object().expect("extra fields object") {
        object.insert(key.clone(), value.clone());
    }
    body
}

fn assert_nothing_signed(harness: &TestState, route: &str) {
    assert!(
        harness.signer.sign_calls().is_empty(),
        "{route} signed bytes"
    );
    assert!(
        harness.signer.transaction_calls().is_empty(),
        "{route} signed a transaction"
    );
    assert!(
        harness.signer.n3_transaction_calls().is_empty(),
        "{route} signed an N3 transaction"
    );
    assert!(
        harness.signer.eip191_calls().is_empty(),
        "{route} signed an EIP-191 digest"
    );
}

fn signing_harness(network: &'static str) -> TestState {
    let harness = test_state(
        &signing_overlay(network),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    );
    // /oracle/fulfill computes its result before it signs; a canned price
    // reply keeps the fulfilment lane on its signing path.
    harness.bridge.set_reply(crate::state::BridgeReply {
        ok: true,
        status: 200,
        body: json!({ "mode": "oracle", "result": "1", "price": "1", "symbol": "BTC/USD" }),
    });
    harness
}

fn error_message(outcome: &DispatchOutcome) -> &str {
    outcome.body["error"].as_str().unwrap_or_default()
}

/// The lanes that read a network from the request refuse an explicit label
/// that is not a reviewed network with a 400 before any custody call, instead
/// of signing it as TestNet. The refusal comes from this repository's strict
/// parser, `neo_os_compute::core::resolve_payload_network_strict`, which the
/// host's `compute_execute::resolve_payload_network`, the paymaster policy and
/// the pinned NeoDID protocol module all use. `false` and `0` are explicit
/// labels, not absent ones.
#[test]
fn signing_lanes_refuse_an_explicit_unknown_payload_network_before_signing() {
    let routes = [
        "/neodid/bind",
        "/neodid/action-ticket",
        "/paymaster/authorize",
        "/vrf/random",
        "/compute/execute",
    ];
    // The same bodies sign on the reviewed network, so each refusal below is
    // caused by the label alone.
    for route in routes {
        let harness = signing_harness(TEST_NETWORK);
        let outcome = dispatch_outcome(
            &harness,
            "POST",
            route,
            &bearer("s3cret"),
            &body_json(&lane_body(route, &json!({ "network": TEST_NETWORK }))),
        );
        assert_eq!(outcome.status, 200, "{route}: {}", outcome.body);
        assert!(
            !harness.signer.sign_calls().is_empty(),
            "{route} did not sign"
        );
    }
    for label in [json!("staging"), json!("Mainnet-2"), json!(false), json!(0)] {
        for route in routes {
            let harness = signing_harness(TEST_NETWORK);
            let outcome = dispatch_outcome(
                &harness,
                "POST",
                route,
                &bearer("s3cret"),
                &body_json(&lane_body(route, &json!({ "network": label }))),
            );
            assert_eq!(outcome.status, 400, "{route} {label}: {}", outcome.body);
            assert!(
                error_message(&outcome).contains("unsupported Neo network"),
                "{route} {label}: {}",
                outcome.body
            );
            assert_nothing_signed(&harness, route);
        }
    }
}

/// A host whose own MORPHEUS_NETWORK is not a reviewed label answers every
/// signing lane, fulfilment included, with an error naming the label.
/// Nothing panics, nothing is signed, and nothing is signed as TestNet.
#[test]
fn signing_lanes_refuse_an_unreviewed_host_network() {
    for route in [
        "/sign/payload",
        "/keys/derived",
        "/feed/sign",
        "/oracle/fulfill",
        "/neodid/bind",
        "/neodid/action-ticket",
        "/paymaster/authorize",
        "/vrf/random",
        "/compute/execute",
    ] {
        let harness = signing_harness("staging");
        let outcome = dispatch_outcome(
            &harness,
            "POST",
            route,
            &bearer("s3cret"),
            &body_json(&lane_body(route, &json!({}))),
        );
        assert!(
            outcome.status == 400 || outcome.status == 503,
            "{route}: {} {}",
            outcome.status,
            outcome.body
        );
        assert!(
            error_message(&outcome).contains("unsupported Neo network"),
            "{route}: {}",
            outcome.body
        );
        assert_nothing_signed(&harness, route);
    }
}

// ---------------------------------------------------------------------------
// The read-only catalog plane (CU-149)
// ---------------------------------------------------------------------------

const CATALOG_PATHS: [&str; 5] = [
    "/feeds/catalog",
    "/providers",
    "/neodid/providers",
    "/neodid/runtime",
    "/compute/functions",
];

fn catalog_harness() -> TestState {
    test_state(
        &healthy_overlay(),
        FakeAttest::with_document(b"doc"),
        FakeSigner::healthy(),
        FakeBridge::new(),
        FakeKms::default(),
    )
}

#[test]
fn oracle_heartbeat_reads_only_the_selected_runtime_after_admission() {
    let harness = catalog_harness();
    harness.oracle_io.set_now_ms(1_700_000_000_999);
    let headers = bearer("s3cret");
    let path = "/testnet/oracle/heartbeat";
    for method in ["GET", "POST"] {
        let denied = dispatch_outcome(&harness, method, path, &plain(), "");
        assert_eq!(denied.status, 401);
        let answer = dispatch_outcome(
            &harness,
            method,
            path,
            &headers,
            r#"{"providers":{"fake":{}}}"#,
        );
        assert_eq!(answer.status, 200);
        assert_eq!(
            answer.body,
            json!({"status":"ok","providers":{},"timestamp":1_700_000_000})
        );
    }
    assert_eq!(
        dispatch_outcome(&harness, "POST", path, &headers, "{").status,
        400
    );
    let mut guard = harness.state.oracle_runtime.lock().unwrap();
    let busy = dispatch_outcome(&harness, "GET", path, &headers, "");
    assert_eq!(busy.status, 503);
    let mut provider = neo_os_compute::circuit_breaker::CircuitBreaker::new("spot");
    provider.record_success();
    let expected = provider.get_state();
    guard.breakers.insert("spot".into(), provider);
    drop(guard);
    let restored = dispatch_outcome(&harness, "GET", path, &headers, "");
    assert_eq!(restored.status, 200);
    assert_eq!(restored.body["providers"], json!({"spot":expected}));
}

#[test]
fn the_catalog_routes_answer_with_the_declared_body_shapes() {
    let harness = catalog_harness();
    let headers = bearer("s3cret");

    let feeds = dispatch_outcome(&harness, "GET", "/feeds/catalog", &headers, "");
    assert_eq!(feeds.status, 200);
    assert!(feeds.body["pairs"].is_array(), "{}", feeds.body);

    let providers = dispatch_outcome(&harness, "GET", "/providers", &headers, "");
    assert_eq!(providers.status, 200);
    assert!(providers.body["providers"].is_array(), "{}", providers.body);
    assert!(providers.body["providers"][0]["id"].is_string());

    let neodid = dispatch_outcome(&harness, "GET", "/neodid/providers", &headers, "");
    assert_eq!(neodid.status, 200);
    assert!(neodid.body["providers"].is_array(), "{}", neodid.body);
    assert_eq!(neodid.body["providers"][0]["id"], "web3auth");

    let runtime = dispatch_outcome(&harness, "GET", "/neodid/runtime", &headers, "");
    assert_eq!(runtime.status, 200);
    assert_eq!(runtime.body["service"], "neodid");
    assert_eq!(runtime.body["verifier_curve"], "secp256r1");
    assert_eq!(
        runtime.body["verification_public_key"],
        "02f8a5a1e0f3b6c9d2e5f8a1b4c7d0e3f6a9b2c5d8e1f4a7b0c3d6e9f2a5b8c1"
    );

    let functions = dispatch_outcome(&harness, "GET", "/compute/functions", &headers, "");
    assert_eq!(functions.status, 200);
    assert!(functions.body["functions"].is_array());
    assert!(functions.body["names"].is_array());
    assert_eq!(functions.body["names"][0], "hash.sha256");
}

#[test]
fn the_catalog_routes_serve_the_network_prefixed_form_too() {
    let harness = catalog_harness();
    let headers = bearer("s3cret");
    for path in CATALOG_PATHS {
        let exact = dispatch_outcome(&harness, "GET", path, &headers, "");
        let prefixed = dispatch_outcome(&harness, "GET", &format!("/mainnet{path}"), &headers, "");
        assert_eq!(exact.status, 200, "GET {path}");
        assert_eq!(prefixed.status, 200, "GET /mainnet{path}");
        assert_eq!(exact.body, prefixed.body, "GET {path}");
    }
}

#[test]
fn a_catalog_lane_is_read_only_at_the_dispatch_too() {
    // The classifier refuses a write method, and so does dispatch: the same
    // path under POST is the 404 catch-all, not a catalog body.
    let harness = catalog_harness();
    let headers = bearer("s3cret");
    for path in CATALOG_PATHS {
        for method in ["POST", "PUT", "DELETE"] {
            let outcome = dispatch_outcome(&harness, method, path, &headers, "{}");
            assert_eq!(outcome.status, 404, "{method} {path}");
            assert_eq!(
                outcome.body,
                json!({ "error": "not found", "path": path }),
                "{method} {path}"
            );
        }
    }
}

#[test]
fn the_catalog_routes_still_require_the_runtime_token() {
    let harness = catalog_harness();
    for path in CATALOG_PATHS {
        let outcome = dispatch_outcome(&harness, "GET", path, &plain(), "");
        assert_eq!(outcome.status, 401, "GET {path}");
        assert_eq!(outcome.body, error_body("unauthorized"), "GET {path}");
    }
}

#[test]
fn compute_jobs_track_the_original_execution_without_sharing_its_data() {
    let harness = catalog_harness();
    let headers_for = |token: &str, scope: char| {
        let mut headers = bearer(token);
        headers.insert(
            "x-morpheus-job-scope",
            scope.to_string().repeat(64).parse().unwrap(),
        );
        headers
    };
    let headers = headers_for("s3cret", 'a');
    let read = |path: &str, headers: &http::HeaderMap| {
        dispatch_outcome(&harness, "GET", path, headers, "")
    };
    let run = |body: &str, headers: &http::HeaderMap| {
        dispatch_outcome(&harness, "POST", "/compute/execute", headers, body)
    };
    let path = "/compute/jobs/abc-123";
    assert_eq!(read(path, &plain()).status, 401);
    assert_eq!(read(path, &bearer("s3cret")).status, 400);
    assert_eq!(read(path, &headers).status, 404);
    assert_eq!(read("/mainnet/compute/jobs/abc-123", &headers).status, 400);
    assert_eq!(
        read("/compute/jobs/abc-123?network=mainnet", &headers).status,
        400
    );
    let body =
        r#"{"request_id":"abc-123","function":"hash.sha256","input":{"data":"private_value"}}"#;
    let ordinary = run(body, &bearer("s3cret"));
    assert_eq!(ordinary.status, 200);
    assert_eq!(read(path, &headers).status, 404);
    let tracked = run(body, &headers);
    assert_eq!(tracked.status, 200, "{}", tracked.body);
    assert_eq!(ordinary.body["result"], tracked.body["result"]);
    assert!(tracked.body["result"]["digest"].is_string());
    assert_eq!(run(body, &headers).status, 409);
    assert_eq!(read(path, &headers_for("s3cret", 'b')).status, 404);
    harness
        .state
        .overlay
        .write()
        .unwrap()
        .set_runtime_token("other-token");
    assert_eq!(read(path, &headers_for("other-token", 'a')).status, 404);
    let result = read(path, &headers);
    assert_eq!(result.body["status"], "completed");
    assert!(result.body["result"].is_null());
    assert_eq!(
        run(
            r#"{"function":"no_such_function","request_id":"failed-1"}"#,
            &headers
        )
        .status,
        400
    );
    assert_eq!(
        read("/compute/jobs/failed-1", &headers).body["status"],
        "failed"
    );
    let list = dispatch_outcome(&harness, "POST", "/testnet/compute/jobs", &headers, "{}").body;
    assert_eq!(list["jobs"].as_array().unwrap().len(), 2);
    assert_eq!(list["jobs"][0]["id"], "failed-1");
    for secret in [
        "no_such_function",
        "private_value",
        "other-token",
        "digest",
        "signature",
        "error",
    ] {
        assert!(!list.to_string().contains(secret));
    }
}
