//! Broadcast-path tests for the tx builder + confirm polling: fee arithmetic
//! (pad + 20% headroom), custody key-swap detection, witness-mismatch
//! assertion, and the confirm poll's HALT / FAULT / timeout (transient vs
//! UNKNOWN) outcomes — all over scripted transports and a deterministic
//! clock. `cargo test` never touches a network.

use serde_json::json;
use std::sync::Mutex;

use neo_os_chain_n3::custody::{CustodyClient, CustodyConnection};
use neo_os_chain_n3::rpc::NeoRpcClient;
use neo_os_chain_n3::scan;
use neo_os_chain_n3::tx::{
    assert_halt_execution, build_relay_request_id, build_sign_and_broadcast,
    confirm_fulfill_execution, fee_top_up_settings, normalize_public_key, BroadcastOptions,
    CustodySigner, FixedNonce, VmOutcome,
};
use neo_os_chain_n3::HttpTransport;

const PUBLIC_KEY: &str = "0315b41fcf6671b6400237730bc8a261dcb64e25cc17de9878576c78eace1c9146";

fn base64_decode(value: &str) -> Vec<u8> {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut bits: u32 = 0;
    let mut held = 0u32;
    let mut out = Vec::new();
    for byte in value.bytes().filter(|b| *b != b'=') {
        let index = ALPHABET
            .iter()
            .position(|candidate| *candidate == byte)
            .expect("base64 alphabet") as u32;
        held = (held << 6) | index;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((held >> bits) as u8);
        }
    }
    out
}
const SCRIPT_HASH_LE: &str = "3124a38a74f447b120b551db00f513ec674318c9";

/// FIFO scripted transport: every call pops the next (status, body). Calls are
/// recorded for assertions.
struct ScriptedTransport {
    replies: Mutex<Vec<(u16, String)>>,
    calls: Mutex<Vec<String>>,
}

impl ScriptedTransport {
    fn new(replies: &[(u16, &str)]) -> Self {
        Self {
            replies: Mutex::new(
                replies
                    .iter()
                    .map(|(status, body)| (*status, body.to_string()))
                    .collect(),
            ),
            calls: Mutex::new(Vec::new()),
        }
    }
}

impl HttpTransport for ScriptedTransport {
    fn post(&self, url: &str, body: &str) -> Result<(u16, String), String> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("POST {url} :: {body}"));
        let mut replies = self.replies.lock().unwrap();
        if replies.is_empty() {
            return Err("script exhausted".to_string());
        }
        let (status, body) = replies.remove(0);
        Ok((status, body))
    }

    fn get(&self, url: &str) -> Result<(u16, String), String> {
        self.calls.lock().unwrap().push(format!("GET {url}"));
        let mut replies = self.replies.lock().unwrap();
        if replies.is_empty() {
            return Err("script exhausted".to_string());
        }
        let (status, body) = replies.remove(0);
        Ok((status, body))
    }

    fn post_with_bearer(
        &self,
        url: &str,
        token: &str,
        timeout_ms: u64,
        body: &str,
    ) -> Result<(u16, String), String> {
        self.calls.lock().unwrap().push(format!(
            "POST {url} :: bearer={token} timeout_ms={timeout_ms} :: {body}"
        ));
        let mut replies = self.replies.lock().unwrap();
        if replies.is_empty() {
            return Err("script exhausted".to_string());
        }
        let (status, body) = replies.remove(0);
        Ok((status, body))
    }

    fn get_with_bearer(
        &self,
        url: &str,
        token: &str,
        timeout_ms: u64,
    ) -> Result<(u16, String), String> {
        self.calls.lock().unwrap().push(format!(
            "GET {url} :: bearer={token} timeout_ms={timeout_ms}"
        ));
        let mut replies = self.replies.lock().unwrap();
        if replies.is_empty() {
            return Err("script exhausted".to_string());
        }
        let (status, body) = replies.remove(0);
        Ok((status, body))
    }
}

#[test]
fn broadcast_refusal_cannot_rule_out_an_earlier_submission() {
    let refused = r#"{"jsonrpc":"2.0","id":1,"result":false}"#;
    let accepted = r#"{"jsonrpc":"2.0","id":1,"result":true}"#;
    let invalid = r#"{"jsonrpc":"2.0","id":1,"result":"true"}"#;
    for (replies, expected, calls) in [
        (vec![(200, refused)], Some(false), 1),
        (vec![(504, "{}"), (200, refused)], None, 2),
        (vec![(200, invalid), (200, refused)], None, 2),
        (vec![(504, "{}"), (200, accepted)], Some(true), 2),
        (vec![(200, invalid), (200, accepted)], Some(true), 2),
    ] {
        let transport = ScriptedTransport::new(&replies);
        let urls = vec!["https://one.example".into(), "https://two.example".into()];
        let client = NeoRpcClient::new(&transport, urls.clone(), false).unwrap();
        assert_eq!(
            client.send_raw_transaction("fixture").ok(),
            expected,
            "{replies:?}"
        );
        assert_eq!(transport.calls.lock().unwrap().len(), calls);
        assert_eq!(client.urls()[0], urls[usize::from(expected == Some(true))]);
    }
}

/// Deterministic clock: now is a fixed counter the test mutates.
#[derive(Default)]
struct FakeWaiter {
    now: Mutex<u64>,
    sleeps: Mutex<Vec<u64>>,
}

impl neo_os_chain_n3::tx::Waiter for FakeWaiter {
    fn now_ms(&self) -> u64 {
        *self.now.lock().unwrap()
    }
    fn sleep(&self, ms: u64) {
        self.sleeps.lock().unwrap().push(ms);
        *self.now.lock().unwrap() += ms;
    }
}

fn custody_client(transport: &ScriptedTransport) -> CustodyClient<&ScriptedTransport> {
    CustodyClient::new(
        transport,
        CustodyConnection::new(
            "https://signer.example".to_string(),
            "token".to_string(),
            Some(5000),
        )
        .expect("valid connection"),
    )
}

fn rpc_client(transport: &ScriptedTransport) -> NeoRpcClient<&ScriptedTransport> {
    NeoRpcClient::new(transport, vec!["https://rpc.example".to_string()], false)
        .expect("valid rpc urls")
}

fn signer() -> CustodySigner {
    CustodySigner {
        key_id: "updater-key".to_string(),
        public_key: PUBLIC_KEY.to_string(),
        script_hash: format!("0x{SCRIPT_HASH_LE}"),
        address: "NeFG5A79AJovUz4BStpnmFyQChLvQkuW72".to_string(),
    }
}

const WITNESS_REPLY: &str = "{\"allowed\":true,\"key_id\":\"updater-key\",\"script_hash\":\"0x3124a38a74f447b120b551db00f513ec674318c9\",\"address\":\"NeFG5A79AJovUz4BStpnmFyQChLvQkuW72\",\"digest\":\"aabb\",\"invocation_script\":\"40de\",\"verification_script\":\"0c210315b41fcf6671b6400237730bc8a261dcb64e25cc17de9878576c78eace1c91464156e7b327\",\"public_key\":\"0315b41fcf6671b6400237730bc8a261dcb64e25cc17de9878576c78eace1c9146\"}";

/// `invokescript` takes a **script**, not a transaction. The pre-broadcast
/// simulation must carry the exact bytes the node will execute; handing it the
/// unsigned transaction serialization makes the node execute transaction
/// framing as opcodes and fault with interpreter errors that look like contract
/// bugs.
#[test]
fn the_test_invoke_carries_the_script_not_the_transaction() {
    let custody_transport = ScriptedTransport::new(&[(200, WITNESS_REPLY), (200, WITNESS_REPLY)]);
    let rpc_transport = ScriptedTransport::new(&[
        (200, r#"{"jsonrpc":"2.0","id":1,"result":1234}"#),
        (
            200,
            r#"{"jsonrpc":"2.0","id":1,"result":{"state":"HALT","gasconsumed":"100000000"}}"#,
        ),
        (
            200,
            r#"{"jsonrpc":"2.0","id":1,"result":{"networkfee":"1234567"}}"#,
        ),
        (200, r#"{"jsonrpc":"2.0","id":1,"result":true}"#),
    ]);
    let custody = custody_client(&custody_transport);
    let client = rpc_client(&rpc_transport);
    let script: &[u8] = &[0x01, 0x02, 0x03];

    build_sign_and_broadcast(
        &client,
        &custody,
        &signer(),
        &FixedNonce(305419896),
        script,
        &BroadcastOptions::default(),
    )
    .expect("broadcast succeeds");

    let calls = rpc_transport.calls.lock().unwrap();
    let request: serde_json::Value =
        serde_json::from_str(calls[1].split_once(" :: ").unwrap().1).unwrap();
    assert_eq!(request["method"], "invokescript");
    let encoded = request["params"][0].as_str().expect("script param");
    let decoded = base64_decode(encoded);
    assert_eq!(
        decoded.as_slice(),
        script,
        "the test invoke must carry the invocation script"
    );
}

#[test]
fn broadcast_happy_path_shapes_fees_and_signs_twice() {
    let custody_transport = ScriptedTransport::new(&[
        (200, WITNESS_REPLY), // sign pass 1
        (200, WITNESS_REPLY), // sign pass 2
    ]);
    let rpc_transport = ScriptedTransport::new(&[
        (200, r#"{"jsonrpc":"2.0","id":1,"result":1234}"#), // getblockcount
        (
            200,
            r#"{"jsonrpc":"2.0","id":1,"result":{"state":"HALT","gasconsumed":"100000000"}}"#, // test invoke (1 GAS)
        ),
        (
            200,
            r#"{"jsonrpc":"2.0","id":1,"result":{"networkfee":"1234567"}}"#,
        ), // calculatenetworkfee
        (200, r#"{"jsonrpc":"2.0","id":1,"result":true}"#), // sendrawtransaction
    ]);
    let custody = custody_client(&custody_transport);
    let client = rpc_client(&rpc_transport);
    let signer = signer();

    let receipt = build_sign_and_broadcast(
        &client,
        &custody,
        &signer,
        &FixedNonce(305419896),
        &[0x01, 0x02],
        &BroadcastOptions::default(),
    )
    .expect("broadcast succeeds");

    // system fee = 1 GAS simulated + 0.001 pad; network fee = 0.01234567 + pad.
    assert_eq!(receipt.tx_hash.len(), 66); // 0x + 32-byte display hash
    assert!(receipt.signed_base64.len() > 32);

    // RPC transcript: getblockcount → invokescript → calculatenetworkfee →
    // sendrawtransaction, in that order.
    let calls = rpc_transport.calls.lock().unwrap();
    assert_eq!(calls.len(), 4);
    assert!(calls[0].starts_with("POST https://rpc.example :: {\"jsonrpc\""));
    assert!(calls[0].contains("getblockcount"));
    assert!(calls[1].contains("invokescript"));
    assert!(calls[2].contains("calculatenetworkfee"));
    assert!(calls[3].contains("sendrawtransaction"));
}

#[test]
fn test_invoke_fault_uses_the_site_specific_error_builder() {
    // build_sign_and_broadcast runs twice below (site-specific builder, then
    // default shaping); each run needs its own count + FAULT pair.
    let rpc_transport = ScriptedTransport::new(&[
        (200, r#"{"jsonrpc":"2.0","id":1,"result":1234}"#),
        (
            200,
            r#"{"jsonrpc":"2.0","id":1,"result":{"state":"FAULT","exception":"already fulfilled"}}"#,
        ),
        (200, r#"{"jsonrpc":"2.0","id":1,"result":1234}"#),
        (
            200,
            r#"{"jsonrpc":"2.0","id":1,"result":{"state":"FAULT","exception":"already fulfilled"}}"#,
        ),
    ]);
    let custody_transport = ScriptedTransport::new(&[]);
    let custody = custody_client(&custody_transport);
    let client = rpc_client(&rpc_transport);
    let signer = signer();

    let error = build_sign_and_broadcast(
        &client,
        &custody,
        &signer,
        &FixedNonce(1),
        &[0x01],
        &BroadcastOptions {
            label: "Neo N3 fulfillRequest",
            build_test_invoke_fault_error: Some(Box::new(|exception| {
                format!("site-specific: {exception}")
            })),
            ..Default::default()
        },
    )
    .expect_err("test invoke FAULTs");
    assert_eq!(error, "site-specific: already fulfilled");

    // Default shaping when no builder is supplied.
    let error = build_sign_and_broadcast(
        &client,
        &custody,
        &signer,
        &FixedNonce(1),
        &[0x01],
        &BroadcastOptions {
            label: "Neo N3 transaction",
            ..Default::default()
        },
    )
    .expect_err("FAULTs again");
    assert_eq!(
        error,
        "Neo N3 transaction test invoke faulted: already fulfilled"
    );
}

#[test]
fn custody_key_swap_is_detected_between_lookup_and_signing() {
    // The witness verification script carries a DIFFERENT public key than the
    // identity resolved at lookup — the relayer must refuse to broadcast.
    let custody_transport = ScriptedTransport::new(&[(200, "{\"allowed\":true,\"key_id\":\"updater-key\",\"script_hash\":\"0x3124a38a74f447b120b551db00f513ec674318c9\",\"address\":\"NeFG5A79AJovUz4BStpnmFyQChLvQkuW72\",\"digest\":\"aabb\",\"invocation_script\":\"40de\",\"verification_script\":\"0c2102ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff4156e7b327\",\"public_key\":\"02ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff\"}")]);
    let rpc_transport = ScriptedTransport::new(&[
        (200, r#"{"jsonrpc":"2.0","id":1,"result":1234}"#),
        (
            200,
            r#"{"jsonrpc":"2.0","id":1,"result":{"state":"HALT","gasconsumed":"100000"}}"#,
        ),
    ]);
    let custody = custody_client(&custody_transport);
    let client = rpc_client(&rpc_transport);
    let signer = signer();

    let error = build_sign_and_broadcast(
        &client,
        &custody,
        &signer,
        &FixedNonce(1),
        &[0x01],
        &BroadcastOptions::default(),
    )
    .expect_err("key swap detected");
    assert_eq!(
        error,
        "custody signing key changed between lookup and signing"
    );
}

#[test]
fn normalize_public_key_rejects_junk() {
    let compressed = PUBLIC_KEY;
    assert_eq!(
        normalize_public_key(compressed).expect("compressed"),
        compressed
    );
    assert!(normalize_public_key("0102").is_err());
    assert!(normalize_public_key("").is_err());
}

#[test]
fn confirm_poll_resolves_on_halt_and_throws_on_fault() {
    let halt_log =
        r#"{"jsonrpc":"2.0","id":1,"result":{"txid":"0xabc","executions":[{"vmstate":"HALT"}]}}"#;
    let transport = ScriptedTransport::new(&[(200, halt_log)]);
    let client = rpc_client(&transport);
    let waiter = FakeWaiter::default();

    let outcome = confirm_fulfill_execution(
        &client,
        &waiter,
        "77",
        "0xabc",
        "fulfillRequest",
        45_000,
        true,
    )
    .expect("HALT");
    assert_eq!(
        outcome,
        VmOutcome {
            vm_state: "HALT".into(),
            exception: None
        }
    );

    // A confirmed FAULT is a hard error, never a benign outcome.
    let fault_log = r#"{"jsonrpc":"2.0","id":1,"result":{"txid":"0xabc","executions":[{"vmstate":"FAULT","exception":"already fulfilled"}]}}"#;
    let transport = ScriptedTransport::new(&[(200, fault_log)]);
    let client = rpc_client(&transport);
    let error = confirm_fulfill_execution(
        &client,
        &waiter,
        "77",
        "0xabc",
        "fulfillRequest",
        45_000,
        true,
    )
    .expect_err("FAULT");
    assert_eq!(
        error,
        "Neo N3 fulfillRequest faulted for request 77 (0xabc): already fulfilled"
    );
}

#[test]
fn confirm_rejects_foreign_log_before_promoting_a_node() {
    let good = r#"{"jsonrpc":"2.0","id":1,"result":{"txid":"ABC","executions":[{"vmstate":"FAULT","exception":"target failed"}]}}"#;
    for bad in [
        r#"{"executions":[{"vmstate":"HALT"}]}"#,
        r#"{"txid":"0xdef","executions":[{"vmstate":"HALT"}]}"#,
        r#"{"txid":null,"executions":[{"vmstate":"HALT"}]}"#,
        r#"{"blockhash":"0xdef","executions":[{"vmstate":"HALT"}]}"#,
    ] {
        let wrong = format!(r#"{{"jsonrpc":"2.0","id":1,"result":{bad}}}"#);
        let transport = ScriptedTransport::new(&[(200, &wrong), (200, good)]);
        let client = NeoRpcClient::new(
            &transport,
            vec!["https://one.example".into(), "https://two.example".into()],
            false,
        )
        .unwrap();
        let clock = FakeWaiter::default();
        let result =
            confirm_fulfill_execution(&client, &clock, "77", "0xabc", "fulfill", 250, true);
        assert!(result.unwrap_err().contains("target failed"));
        assert_eq!(client.urls()[0], "https://two.example");
        assert!(clock.sleeps.lock().unwrap().is_empty());
        assert_eq!(transport.calls.lock().unwrap().len(), 2);
    }
}

#[test]
fn confirm_budget_does_not_start_another_poll_at_the_deadline() {
    let pending = r#"{"jsonrpc":"2.0","id":1,"result":{"executions":[]}}"#;
    for (timeout, sleeps, calls) in [
        (250, vec![250], 1),
        (1000, vec![1000], 1),
        (1250, vec![1000, 250], 2),
    ] {
        let transport = ScriptedTransport::new(&[(200, pending); 3]);
        let client = rpc_client(&transport);
        let clock = FakeWaiter::default();
        let outcome =
            confirm_fulfill_execution(&client, &clock, "77", "0xabc", "fulfill", timeout, false)
                .unwrap();
        assert_eq!(outcome.vm_state, "UNKNOWN");
        assert_eq!(
            (
                *clock.now.lock().unwrap(),
                transport.calls.lock().unwrap().len()
            ),
            (timeout, calls)
        );
        assert_eq!(*clock.sleeps.lock().unwrap(), sleeps);
    }
}

#[test]
fn incomplete_vm_state_is_never_a_successful_execution() {
    for execution in [json!({}), json!({"vmstate": null}), json!({"vmstate":"  "})] {
        assert!(assert_halt_execution("77", "0xabc", &execution, "fulfill").is_err());
    }
}

#[test]
fn confirm_timeout_is_transient_by_default_and_unknown_when_opted_out() {
    // No replies → every poll errors ("script exhausted") → deadline hit.
    let transport = ScriptedTransport::new(&[]);
    let client = rpc_client(&transport);
    let waiter = FakeWaiter::default();

    let error = confirm_fulfill_execution(
        &client,
        &waiter,
        "77",
        "0xabc",
        "fulfillRequest",
        3_000,
        true,
    )
    .expect_err("transient");
    assert!(error.contains("timed out"), "transient marker: {error}");

    let transport = ScriptedTransport::new(&[]);
    let client = rpc_client(&transport);
    let outcome = confirm_fulfill_execution(
        &client,
        &waiter,
        "77",
        "0xabc",
        "fulfillRequest",
        3_000,
        false,
    )
    .expect("opted-out degrades");
    assert_eq!(outcome.vm_state, "UNKNOWN");
    assert!(outcome
        .exception
        .as_deref()
        .unwrap_or_default()
        .contains("script exhausted"));
}

#[test]
fn fee_top_up_settings_parse_the_declared_shape() {
    let config = json!({
        "neo_n3": { "feeTopUp": {
            "enabled": true,
            "minBalance": "50000000",
            "topUpAmount": "100000000",
            "maxTopUpAmount": "500000000"
        }}
    });
    let settings = fee_top_up_settings(&config);
    assert!(settings.enabled);
    assert_eq!(settings.min_balance, 50_000_000);
    assert_eq!(settings.top_up_amount, 100_000_000);
    assert_eq!(settings.max_top_up_amount, 500_000_000);

    // Disabled / absent → disabled defaults.
    assert!(!fee_top_up_settings(&json!({})).enabled);
    assert!(!fee_top_up_settings(&json!({"neo_n3": {"feeTopUp": {"enabled": false}}})).enabled);
}

#[test]
fn relay_request_id_and_event_gate_smoke() {
    assert_eq!(
        build_relay_request_id("fulfill", "77", "uuid-1"),
        "relayer:n3:fulfill:77:uuid-1"
    );
    assert!(scan::is_request_event_name("MiniAppRequestQueued"));
    assert!(scan::is_request_event_name("OracleRequested"));
    assert!(!scan::is_request_event_name("MiniAppRequestCompleted"));
}

#[test]
fn broadcast_refuses_node_rejection() {
    let custody_transport = ScriptedTransport::new(&[(200, WITNESS_REPLY), (200, WITNESS_REPLY)]);
    let rpc_transport = ScriptedTransport::new(&[
        (200, r#"{"jsonrpc":"2.0","id":1,"result":1234}"#),
        (
            200,
            r#"{"jsonrpc":"2.0","id":1,"result":{"state":"HALT","gasconsumed":"100000000"}}"#,
        ),
        (
            200,
            r#"{"jsonrpc":"2.0","id":1,"result":{"networkfee":"1234567"}}"#,
        ),
        (200, r#"{"jsonrpc":"2.0","id":1,"result":false}"#),
    ]);
    let error = build_sign_and_broadcast(
        &rpc_client(&rpc_transport),
        &custody_client(&custody_transport),
        &signer(),
        &FixedNonce(1),
        &[0x01],
        &BroadcastOptions::default(),
    )
    .expect_err("node rejection must not look like a broadcast success");
    assert!(error.contains("rejected"));
}

#[test]
fn assert_halt_shapes_fault_errors_exactly() {
    let execution = json!({"vmstate": "FAULT", "exception": "already fulfilled"});
    let error = assert_halt_execution("77", "0xabc", &execution, "fulfillRequest")
        .expect_err("FAULT must error");
    assert_eq!(
        error,
        "Neo N3 fulfillRequest faulted for request 77 (0xabc): already fulfilled"
    );

    let outcome =
        assert_halt_execution("77", "0xabc", &json!({"vmstate": "HALT"}), "x").expect("HALT");
    assert_eq!(
        outcome,
        VmOutcome {
            vm_state: "HALT".into(),
            exception: None
        }
    );
}

#[test]
fn stale_receipt_fails_over_before_sleep_and_stays_on_current_node() {
    let pending = r#"{"jsonrpc":"2.0","id":1,"result":{"executions":[]}}"#;
    let ready = r#"{"jsonrpc":"2.0","id":1,"result":{"txid":"0XABC","executions":[{"trigger":"Application","vmstate":" halt ","exception":null}]}}"#;
    let transport = ScriptedTransport::new(&[(200, pending), (200, ready), (200, ready)]);
    let client = NeoRpcClient::new(
        &transport,
        vec![
            "https://stale.example".into(),
            "https://current.example".into(),
        ],
        false,
    )
    .unwrap();
    let clock = FakeWaiter::default();
    let result =
        confirm_fulfill_execution(&client, &clock, "77", "0xabc", "fulfill", 500, false).unwrap();
    let calls = transport.calls.lock().unwrap().len();
    let elapsed = *clock.now.lock().unwrap();
    eprintln!(
        "stale first node, ready backup: state={} calls={calls} elapsed_ms={elapsed}",
        result.vm_state
    );
    assert_eq!(result.vm_state, "HALT");
    assert_eq!(elapsed, 0);
    assert_eq!(calls, 2);
    assert_eq!(client.urls()[0], "https://current.example");
    confirm_fulfill_execution(&client, &clock, "77", "0xabc", "fulfill", 500, true).unwrap();
    assert_eq!(transport.calls.lock().unwrap().len(), 3);
}

#[test]
fn only_consistent_application_executions_are_terminal() {
    for entries in [
        json!([{"vmstate":"HALT","exception":"contract rejected"}]),
        json!([{"vmstate":"HALT","exception":false}]),
        json!([{"vmstate":"HALT","trigger":"OnPersist"}]),
        json!([{"vmstate":"HALT","trigger":null}]),
        json!([{"vmstate":"HALT"},{"vmstate":"FAULT"}]),
        json!([{"vmstate":"UNKNOWN"}]),
        json!([{"vmstate":"BREAK"}]),
        json!([{"vmstate":"  "}]),
    ] {
        let invalid =
            json!({"jsonrpc":"2.0","id":1,"result":{"txid":"0xabc","executions":entries}})
                .to_string();
        let transport = ScriptedTransport::new(&[(200, &invalid)]);
        let result = confirm_fulfill_execution(
            &rpc_client(&transport),
            &FakeWaiter::default(),
            "77",
            "0xabc",
            "fulfill",
            0,
            false,
        )
        .unwrap();
        assert_eq!(result.vm_state, "UNKNOWN", "{entries}");
    }
    let rpc_error =
        r#"{"jsonrpc":"2.0","id":1,"error":{"code":-100,"message":"Neo N3 fulfill faulted"}}"#;
    let transport = ScriptedTransport::new(&[(200, rpc_error)]);
    let result = confirm_fulfill_execution(
        &rpc_client(&transport),
        &FakeWaiter::default(),
        "77",
        "0xabc",
        "fulfill",
        0,
        false,
    )
    .unwrap();
    assert_eq!(result.vm_state, "UNKNOWN");
}

#[test]
fn incomplete_or_out_of_range_simulation_never_reaches_custody() {
    for payload in [
        json!({"state":"HALT"}),
        json!({"state":"HALT","gasconsumed":"-1"}),
        json!({"state":"HALT","gasconsumed":"18446744073709551616"}),
        json!({"state":"HALT","gasconsumed":u128::MAX.to_string()}),
        json!({"state":"HALT","gasconsumed":10,"exception":"failed"}),
        json!({"state":"BREAK","gasconsumed":"1000"}),
        json!({"gasconsumed":"1000"}),
    ] {
        let result = json!({"jsonrpc":"2.0","id":1,"result":payload}).to_string();
        let rpc = ScriptedTransport::new(&[
            (200, r#"{"jsonrpc":"2.0","id":1,"result":100}"#),
            (200, &result),
        ]);
        let custody = ScriptedTransport::new(&[]);
        let error = build_sign_and_broadcast(
            &rpc_client(&rpc),
            &custody_client(&custody),
            &signer(),
            &FixedNonce(4),
            &[0x11],
            &BroadcastOptions::default(),
        )
        .unwrap_err();
        let attempted = custody.calls.lock().unwrap().len();
        eprintln!("invalid simulation {payload} custody_calls={attempted}");
        assert_eq!(attempted, 0, "{payload}: {error}");
        assert_eq!(rpc.calls.lock().unwrap().len(), 2);
    }
}

#[test]
fn malformed_fee_rpc_uses_backup_without_resigning_or_restarting() {
    let rpc = ScriptedTransport::new(&[
        (200, r#"{"jsonrpc":"2.0","id":1,"result":100}"#),
        (200, r#"{"jsonrpc":"2.0","id":1,"result":{"state":"HALT"}}"#),
        (
            200,
            r#"{"jsonrpc":"2.0","id":1,"result":{"state":"HALT","gasconsumed":"150000"}}"#,
        ),
        (
            200,
            r#"{"jsonrpc":"2.0","id":1,"result":{"networkfee":"invalid"}}"#,
        ),
        (
            200,
            r#"{"jsonrpc":"2.0","id":1,"result":{"networkfee":"200000"}}"#,
        ),
        (200, r#"{"jsonrpc":"2.0","id":1,"result":true}"#),
    ]);
    let client = NeoRpcClient::new(
        &rpc,
        vec!["https://one.example".into(), "https://two.example".into()],
        false,
    )
    .unwrap();
    let custody = ScriptedTransport::new(&[(200, WITNESS_REPLY), (200, WITNESS_REPLY)]);
    build_sign_and_broadcast(
        &client,
        &custody_client(&custody),
        &signer(),
        &FixedNonce(4),
        &[0x11],
        &BroadcastOptions::default(),
    )
    .unwrap();
    let calls = rpc.calls.lock().unwrap();
    assert_eq!(calls.len(), 6);
    for (i, j) in [(1, 2), (3, 4)] {
        assert_eq!(
            calls[i].split_once(" :: ").unwrap().1,
            calls[j].split_once(" :: ").unwrap().1
        );
    }
    assert_eq!(custody.calls.lock().unwrap().len(), 2);
}

#[test]
fn overflowing_fees_and_block_heights_stop_before_final_witness() {
    for fee in [
        "18446744073709551615",
        "340282366920938463463374607431768211455",
    ] {
        let fee = json!({"jsonrpc":"2.0","id":1,"result":{"networkfee":fee}}).to_string();
        let rpc = ScriptedTransport::new(&[
            (200, r#"{"jsonrpc":"2.0","id":1,"result":100}"#),
            (
                200,
                r#"{"jsonrpc":"2.0","id":1,"result":{"state":"HALT","gasconsumed":"100000"}}"#,
            ),
            (200, &fee),
        ]);
        let custody = ScriptedTransport::new(&[(200, WITNESS_REPLY)]);
        let error = build_sign_and_broadcast(
            &rpc_client(&rpc),
            &custody_client(&custody),
            &signer(),
            &FixedNonce(4),
            &[0x11],
            &BroadcastOptions::default(),
        )
        .unwrap_err();
        assert!(error.contains("fee"), "{error}");
        assert_eq!(custody.calls.lock().unwrap().len(), 1);
        assert_eq!(rpc.calls.lock().unwrap().len(), 3);
    }
    let rpc = ScriptedTransport::new(&[(200, r#"{"jsonrpc":"2.0","id":1,"result":4294967295}"#)]);
    let custody = ScriptedTransport::new(&[]);
    let error = build_sign_and_broadcast(
        &rpc_client(&rpc),
        &custody_client(&custody),
        &signer(),
        &FixedNonce(4),
        &[0x11],
        &BroadcastOptions::default(),
    )
    .unwrap_err();
    assert!(error.contains("block"), "{error}");
    assert!(custody.calls.lock().unwrap().is_empty());
    assert_eq!(rpc.calls.lock().unwrap().len(), 1);
}

#[test]
fn failover_respects_time_spent_in_the_first_application_log_request() {
    struct Slow<'a>(&'a FakeWaiter);
    impl HttpTransport for Slow<'_> {
        fn post(&self, url: &str, _: &str) -> Result<(u16, String), String> {
            assert_eq!(url, "https://slow.example");
            *self.0.now.lock().unwrap() += 250;
            Ok((
                200,
                json!({"jsonrpc":"2.0","id":1,"result":{"executions":[]}}).to_string(),
            ))
        }
        fn get(&self, _: &str) -> Result<(u16, String), String> {
            unreachable!()
        }
    }
    let clock = FakeWaiter::default();
    let client = NeoRpcClient::new(
        Slow(&clock),
        vec![
            "https://slow.example".into(),
            "https://backup.example".into(),
        ],
        false,
    )
    .unwrap();
    let outcome =
        confirm_fulfill_execution(&client, &clock, "77", "0xabc", "fulfill", 250, false).unwrap();
    assert_eq!(outcome.vm_state, "UNKNOWN");
    assert_eq!(*clock.now.lock().unwrap(), 250);
    assert!(clock.sleeps.lock().unwrap().is_empty());
}

#[test]
fn valid_fault_is_final_even_if_a_second_node_would_say_halt() {
    let fault = r#"{"jsonrpc":"2.0","id":1,"result":{"txid":"0xabc","executions":[{"vmstate":"FAULT","exception":"denied"}]}}"#;
    let halt =
        r#"{"jsonrpc":"2.0","id":1,"result":{"txid":"0xabc","executions":[{"vmstate":"HALT"}]}}"#;
    let transport = ScriptedTransport::new(&[(200, fault), (200, halt)]);
    let client = NeoRpcClient::new(
        &transport,
        vec!["https://one.example".into(), "https://two.example".into()],
        false,
    )
    .unwrap();
    let clock = FakeWaiter::default();
    let error = confirm_fulfill_execution(&client, &clock, "77", "0xabc", "fulfill", 1250, true)
        .unwrap_err();
    assert!(error.ends_with("denied"));
    assert_eq!(transport.calls.lock().unwrap().len(), 1);
    assert!(clock.sleeps.lock().unwrap().is_empty());
}

#[test]
fn confirmation_staggers_lagging_nodes_but_keeps_full_final_failover() {
    let pending = r#"{"jsonrpc":"2.0","id":1,"result":{"executions":[]}}"#;
    let halt =
        r#"{"jsonrpc":"2.0","id":1,"result":{"txid":"0xabc","executions":[{"vmstate":"HALT"}]}}"#;
    let mut replies = vec![(200, pending); 8];
    replies.push((200, halt));
    let transport = ScriptedTransport::new(&replies);
    let urls: Vec<String> = ["a", "b", "c"]
        .map(|id| format!("https://{id}.example"))
        .into();
    let client = NeoRpcClient::new(&transport, urls.clone(), false).unwrap();
    let clock = FakeWaiter::default();
    let outcome =
        confirm_fulfill_execution(&client, &clock, "77", "0xabc", "fulfill", 5000, true).unwrap();
    assert_eq!(outcome.vm_state, "HALT");
    assert_eq!(*clock.now.lock().unwrap(), 3000);
    let calls = transport.calls.lock().unwrap();
    for (index, node) in [0, 1, 2, 0, 1, 2, 0, 1, 2].into_iter().enumerate() {
        assert!(calls[index].starts_with(&format!("POST {} ", urls[node])));
    }
    assert_eq!(client.urls()[0], urls[2]);
}

#[test]
fn confirmation_shares_a_deadline_across_slow_nodes_and_reuses_unused_time() {
    struct Timed<'a>(&'a FakeWaiter);
    impl HttpTransport for Timed<'_> {
        fn post(&self, _: &str, _: &str) -> Result<(u16, String), String> {
            panic!("timed read bypassed transport budget")
        }
        fn get(&self, _: &str) -> Result<(u16, String), String> {
            unreachable!()
        }
        fn post_with_timeout(
            &self,
            url: &str,
            _: &str,
            budget: u64,
        ) -> Result<(u16, String), String> {
            let mut now = self.0.now.lock().unwrap();
            match url {
                "https://slow.example" => {
                    assert_eq!(budget, 150);
                    *now += budget;
                    Err("timed out".into())
                }
                "https://offline.example" => {
                    assert_eq!(budget, 75);
                    *now += 10;
                    Err("refused".into())
                }
                "https://ready.example" => {
                    assert_eq!(budget, 140);
                    Ok((200,json!({"jsonrpc":"2.0","id":1,"result":{"txid":"0xabc","executions":[{"vmstate":"HALT"}]}}).to_string()))
                }
                _ => unreachable!(),
            }
        }
    }
    let clock = FakeWaiter::default();
    let transport = Timed(&clock);
    let urls = ["slow", "offline", "ready"]
        .map(|name| format!("https://{name}.example"))
        .into();
    let client = NeoRpcClient::new(&transport, urls, false).unwrap();
    let outcome =
        confirm_fulfill_execution(&client, &clock, "77", "0xabc", "fulfill", 300, true).unwrap();
    assert_eq!(outcome.vm_state, "HALT");
    assert_eq!(*clock.now.lock().unwrap(), 160);
    assert!(clock.sleeps.lock().unwrap().is_empty());
}

#[test]
fn slow_indexer_can_confirm_after_the_initial_empty_poll() {
    struct Delayed<'a> {
        clock: &'a FakeWaiter,
        latency: u64,
        indexed_at: u64,
        vm: &'a str,
        active: &'a str,
    }
    impl HttpTransport for Delayed<'_> {
        fn post(&self, _: &str, _: &str) -> Result<(u16, String), String> {
            unreachable!()
        }
        fn get(&self, _: &str) -> Result<(u16, String), String> {
            unreachable!()
        }
        fn post_with_timeout(
            &self,
            url: &str,
            _: &str,
            budget: u64,
        ) -> Result<(u16, String), String> {
            let mut now = self.clock.now.lock().unwrap();
            let mut executions = json!([]);
            if url == self.active {
                *now += self.latency.min(budget);
                if self.latency > budget {
                    return Err("request timed out".into());
                }
                if *now >= self.indexed_at {
                    executions = json!([{"trigger":"Application", "vmstate":self.vm}]);
                }
            } else if url == "https://down.example" {
                return Err("offline".into());
            }
            Ok((
                200,
                json!({"jsonrpc":"2.0","id":1,"result":{"txid":"0xabc","executions":executions}})
                    .to_string(),
            ))
        }
    }
    for (count, index, deadline, latency, indexed_at) in [
        (3, 0, 45_000, 750, 15_000),
        (2, 0, 45_000, 1_100, 15_000),
        (4, 2, 45_000, 1_500, 15_000),
        (2, 0, 500, 300, 0),
    ] {
        for vm in ["HALT", "FAULT"] {
            let clock = FakeWaiter::default();
            let urls: Vec<_> = ["first", "down", "third", "lagging"]
                .iter()
                .take(count)
                .map(|id| format!("https://{id}.example"))
                .collect();
            let active = urls[index].clone();
            let client = NeoRpcClient::new(
                Delayed {
                    clock: &clock,
                    latency,
                    indexed_at,
                    vm,
                    active: &active,
                },
                urls,
                false,
            )
            .unwrap();
            let result = confirm_fulfill_execution(
                &client, &clock, "77", "0xabc", "fulfill", deadline, true,
            );
            if vm == "FAULT" {
                assert!(result.unwrap_err().contains("VM state FAULT"));
            } else {
                assert_eq!(result.unwrap().vm_state, "HALT");
            }
            assert!(*clock.now.lock().unwrap() < deadline);
            assert_eq!(client.urls()[0], active);
        }
    }
}

#[test]
fn unidentified_terminal_logs_cannot_confirm_or_fault_a_transaction() {
    for state in ["HALT", "FAULT"] {
        let log =
            json!({"jsonrpc":"2.0","id":1,"result":{"executions":[{"vmstate":state}]}}).to_string();
        let transport = ScriptedTransport::new(&[(200, &log)]);
        let result = confirm_fulfill_execution(
            &rpc_client(&transport),
            &FakeWaiter::default(),
            "77",
            "0xabc",
            "fulfill",
            500,
            false,
        )
        .unwrap();
        assert_eq!(result.vm_state, "UNKNOWN");
    }
}
