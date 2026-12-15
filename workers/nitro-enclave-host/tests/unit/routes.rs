//! Route-table tests — the dispatch fixtures from `enclave-server.test.mjs`
//! (lines ~1514-1560) ported to the classifier. The property under test is
//! the same one the Node suite pins: a network prefix is ONE segment, never
//! a suffix match, and method mismatches fall through to 404.

use super::*;

fn classify_get(path: &str) -> Target {
    classify("GET", path)
}

fn classify_post(path: &str) -> Target {
    classify("POST", path)
}

#[test]
fn oracle_heartbeat_classifies_only_supported_methods_and_one_network_prefix() {
    for method in ["GET", "POST"] {
        for path in [
            "/oracle/heartbeat",
            "/mainnet/oracle/heartbeat",
            "/testnet/oracle/heartbeat",
        ] {
            let target = classify(method, path);
            assert_eq!(target, Target::OracleHeartbeat);
            assert_eq!(target.canonical_path(), Some("/oracle/heartbeat"));
        }
        assert_eq!(classify(method, "/a/b/oracle/heartbeat"), Target::NotFound);
    }
    for method in ["PUT", "DELETE", "PATCH"] {
        assert_eq!(classify(method, "/oracle/heartbeat"), Target::NotFound);
    }
}

#[test]
fn the_exact_routes_classify() {
    assert_eq!(classify_get("/health"), Target::Health);
    assert_eq!(classify_get("/attestation"), Target::Attestation);
    assert_eq!(classify_post("/attestation"), Target::Attestation);
    assert_eq!(classify_post("/provision"), Target::Provision);
    assert_eq!(
        classify_post("/provision/credentials"),
        Target::ProvisionCredentials
    );
    assert_eq!(classify_post("/oracle/fulfill"), Target::OracleFulfill);
    assert_eq!(classify_post("/feed/sign"), Target::FeedSign);
    assert_eq!(classify_post("/sign/payload"), Target::SignPayload);
    assert_eq!(classify_post("/keys/derived"), Target::KeysDerived);
    assert_eq!(classify_post("/neodid/bind"), Target::NeoDidBind);
    assert_eq!(
        classify_post("/neodid/action-ticket"),
        Target::NeoDidActionTicket
    );
    assert_eq!(
        classify_post("/neodid/recovery-ticket"),
        Target::NeoDidRecoveryTicket
    );
    assert_eq!(
        classify_post("/neodid/zklogin-ticket"),
        Target::NeoDidZkLoginTicket
    );
    assert_eq!(classify_post("/vrf/random"), Target::VrfRandom);
    assert_eq!(
        classify_post("/paymaster/authorize"),
        Target::PaymasterAuthorize
    );
    assert_eq!(classify_post("/session/start"), Target::SessionStart);
    assert_eq!(classify_post("/session/step"), Target::SessionStep);
    assert_eq!(classify_post("/session/finalize"), Target::SessionFinalize);
    assert_eq!(
        classify_post("/automation/execute"),
        Target::AutomationExecute
    );
    assert_eq!(classify_post("/oracle/feed"), Target::OracleFeed);
    assert_eq!(classify_post("/oracle/query"), Target::OracleQuery);
    assert_eq!(
        classify_post("/oracle/smart-fetch"),
        Target::OracleSmartFetch
    );
    assert_eq!(classify_post("/oracle/decrypt"), Target::OracleDecrypt);
    assert_eq!(
        classify_post("/oracle/message-reveal"),
        Target::OracleMessageReveal
    );
    assert_eq!(classify_get("/oracle/public-key"), Target::OraclePublicKey);
    assert_eq!(classify_post("/oracle/public-key"), Target::OraclePublicKey);
}

#[test]
fn the_former_passthrough_routes_classify_in_process() {
    // Former child-forwarded lanes classify straight to their in-process
    // targets; there is no passthrough variant or manifest to re-arm.
    for (path, target) in [
        ("/oracle/query", Target::OracleQuery),
        ("/oracle/smart-fetch", Target::OracleSmartFetch),
        ("/oracle/decrypt", Target::OracleDecrypt),
        ("/oracle/message-reveal", Target::OracleMessageReveal),
    ] {
        let prefixed = format!("/mainnet{path}");
        assert_eq!(classify_post(path), target, "exact {path}");
        assert_eq!(classify_post(&prefixed), target, "prefixed {path}");
        assert_eq!(
            classify_get(path),
            Target::NotFound,
            "GET {path} is not a route"
        );
    }
}

#[test]
fn a_single_network_prefix_is_accepted() {
    assert_eq!(classify_get("/testnet/health"), Target::Health);
    assert_eq!(classify_get("/mainnet/health"), Target::Health);
    assert_eq!(
        classify_get("/mainnet/oracle/public-key"),
        Target::OraclePublicKey
    );
    assert_eq!(classify_post("/testnet/attestation"), Target::Attestation);
}

#[test]
fn a_two_segment_prefix_is_a_suffix_match_and_refused() {
    // '/evil/path/health' ends with '/health' but the prefix is two segments —
    // exactly the shape matchesRoute exists to refuse.
    assert_eq!(classify_get("/evil/path/health"), Target::NotFound);
    assert_eq!(classify_post("/mainnet/admin/wipe"), Target::NotFound);
}

#[test]
fn method_mismatches_fall_through_to_not_found() {
    assert_eq!(classify_get("/provision"), Target::NotFound);
    assert_eq!(classify_post("/health"), Target::NotFound);
    assert_eq!(classify_get("/oracle/fulfill"), Target::NotFound);
    assert_eq!(classify_post("/oracle/public-key"), Target::OraclePublicKey);
    // Whitespace-only method collapses like the Node trimString does — no
    // route matches an empty method.
    assert_eq!(classify("   ", "/health"), Target::NotFound);
}

#[test]
fn lookalikes_do_not_match() {
    assert_eq!(classify_get("/healthz"), Target::NotFound);
    assert_eq!(classify_get("/xhealth"), Target::NotFound);
    assert_eq!(classify_get("/health/extra"), Target::NotFound);
    assert_eq!(classify_get("/health/sub/deep"), Target::NotFound);
}

#[test]
fn first_occurrence_indexof_semantics_are_preserved() {
    // Node uses indexOf (FIRST occurrence): '/a/oracle/fulfill/oracle/fulfill'
    // first sees '/oracle/fulfill' at index 2, prefix '/a' is one segment,
    // but the route does not END the path — refused. The prefix trick
    // '/oracle/fulfill-x' style paths likewise refuse.
    assert_eq!(classify_post("/a/oracle/fulfill/tail"), Target::NotFound);
    assert_eq!(classify_post("/a/oracle/fulfill"), Target::OracleFulfill);
}

#[test]
fn prefix_charset_matches_the_node_regex() {
    // ^\/[A-Za-z0-9._-]+$ — a prefix outside this charset is refused.
    assert_eq!(classify_get("/network_1/health"), Target::Health);
    assert_eq!(classify_get("/a.b-c/health"), Target::Health);
    assert_eq!(classify_get("/with space/health"), Target::NotFound);
    assert_eq!(classify_get("/with/slash/health"), Target::NotFound);
    assert_eq!(classify_get("/中文/health"), Target::NotFound);
}

#[test]
fn matches_route_agrees_with_the_node_implementation() {
    assert!(matches_route("/health", "/health"));
    assert!(matches_route("/mainnet/health", "/health"));
    assert!(!matches_route("/a/b/health", "/health"));
    assert!(!matches_route("/health", "/mainnet/health"));
    // path === route is the first branch of the Node matcher.
    assert!(matches_route("/mainnet/health", "/mainnet/health"));
    // First-occurrence: the route appears early but the path continues.
    assert!(!matches_route(
        "/oracle/fulfill/and/more",
        "/oracle/fulfill"
    ));
}

// ---------------------------------------------------------------------------
// The read-only catalog plane (CU-149)
// ---------------------------------------------------------------------------

/// Every catalog lane the capability registry declares and the web proxies
/// reach. Read-only means the classifier serves it for GET and for nothing
/// else: a POST that reaches a catalog body would be a write surface wearing
/// a read-only name.
const CATALOG_ROUTES: [(&str, Target); 5] = [
    ("/feeds/catalog", Target::FeedsCatalog),
    ("/providers", Target::Providers),
    ("/neodid/providers", Target::NeoDidProviders),
    ("/neodid/runtime", Target::NeoDidRuntime),
    ("/compute/functions", Target::ComputeFunctions),
];

#[test]
fn the_catalog_routes_classify_for_get_only() {
    for (path, target) in CATALOG_ROUTES {
        assert_eq!(classify_get(path), target, "GET {path}");
        assert_eq!(
            classify_get(&format!("/mainnet{path}")),
            target,
            "GET /mainnet{path}"
        );
        assert_eq!(
            classify_get(&format!("/testnet{path}")),
            target,
            "GET /testnet{path}"
        );
        for method in ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] {
            assert_eq!(
                classify(method, path),
                Target::NotFound,
                "{method} {path} must not reach a read-only catalog lane"
            );
        }
    }
}

#[test]
fn every_catalog_route_names_its_canonical_path() {
    // Admission control keys on the canonical path, so the prefixed form
    // shares one capacity counter with the exact form.
    for (path, target) in CATALOG_ROUTES {
        assert_eq!(target.canonical_path(), Some(path), "{path}");
    }
}

#[test]
fn the_catalog_routes_do_not_shadow_each_other() {
    // '/neodid/providers' ends with '/providers' as a string, so the
    // first-occurrence + end-of-path rule has to be what separates them.
    assert_eq!(classify_get("/neodid/providers"), Target::NeoDidProviders);
    assert_eq!(classify_get("/providers"), Target::Providers);
    assert_eq!(classify_get("/providers/extra"), Target::NotFound);
    assert_eq!(classify_get("/neodid/providers/extra"), Target::NotFound);
    assert_eq!(classify_get("/x/providers"), Target::Providers);
    assert_eq!(classify_get("/x/neodid/providers"), Target::NeoDidProviders);
}

#[test]
fn job_routes_require_an_exact_single_id() {
    for method in ["GET", "POST"] {
        assert_eq!(classify(method, "/compute/jobs"), Target::ComputeJobs);
        for path in [
            "/testnet/compute/jobs/abc-1",
            "/compute/jobs/build:1.2_3",
            "/mainnet/compute/jobs/A",
        ] {
            assert_eq!(classify(method, path), Target::ComputeJob);
        }
        for path in [
            "/compute/jobs/",
            "/foo/compute/jobs/id",
            "/compute/jobs/a/b",
            "/compute/jobs/%2f",
            "/compute/jobs/:id",
        ] {
            assert_eq!(classify(method, path), Target::NotFound);
        }
    }
    assert_eq!(classify("PUT", "/compute/jobs/job-1"), Target::NotFound);
    assert_eq!(
        classify("GET", &format!("/compute/jobs/{}", "a".repeat(97))),
        Target::NotFound
    );
}

#[test]
fn price_routes_accept_only_a_single_canonical_symbol_segment() {
    for method in ["GET", "POST"] {
        assert_eq!(classify(method, "/testnet/feeds/price"), Target::FeedsPrice);
        for path in [
            "/feeds/price/GAS",
            "/mainnet/feeds/price/NEO-USD",
            "/testnet/feeds/price/BINANCE-SPOT:NEO-USD",
        ] {
            assert_eq!(classify(method, path), Target::FeedsPriceSymbol);
        }
        for path in [
            "/other/feeds/price/GAS",
            "/feeds/price/",
            "/feeds/price/a/b",
            "/feeds/price/:symbol",
            "/feeds/price/x:a:b",
            "/feeds/price/x%2Fy",
        ] {
            assert_eq!(classify(method, path), Target::NotFound);
        }
    }
    assert_eq!(classify("PUT", "/feeds/price/NEO-USD"), Target::NotFound);
}
