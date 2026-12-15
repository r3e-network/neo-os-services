use neo_os_chain_evm::{rpc::EvmRpcClient, EvmWaiter, HttpTransport};
use std::sync::Mutex;

struct Scripted(Mutex<Vec<(u16, String)>>);
impl HttpTransport for Scripted {
    fn post(&self, _: &str, _: &str) -> Result<(u16, String), String> {
        Ok(self.0.lock().unwrap().remove(0))
    }
    fn get(&self, _: &str) -> Result<(u16, String), String> {
        unreachable!()
    }
}
fn client(replies: Vec<(u16, String)>) -> EvmRpcClient<Scripted> {
    EvmRpcClient::new(
        "https://a.example".into(),
        vec!["https://b.example".into()],
        Scripted(Mutex::new(replies)),
    )
}

#[test]
fn unhealthy_rpc_responses_fail_over_before_json_decoding() {
    for first in [
        (502, "<html>upstream unavailable</html>".into()),
        (429, "rate limited".into()),
        (200, "broken JSON".into()),
        (
            200,
            r#"{"error":{"code":-32002,"message":"resource unavailable"}}"#.into(),
        ),
        (
            200,
            r#"{"error":{"code":-32005,"message":"limit exceeded"}}"#.into(),
        ),
    ] {
        assert_eq!(
            client(vec![first, (200, r#"{"result":"0x2a"}"#.into())])
                .block_number()
                .unwrap(),
            42
        );
    }
}

#[test]
fn scan_never_swallows_unresolved_request_or_bad_abi() {
    for reply in [
        r#"{"error":{"code":3,"message":"execution reverted"}}"#,
        r#"{"result":"0x"}"#,
        r#"{"result":"0x1234"}"#,
        r#"{"result":"0x1"}"#,
        r#"{"result":"0xgg"}"#,
    ] {
        assert!(client(vec![(200, reply.into())])
            .scan_requests_by_id("0xabc", 102, 102)
            .is_err());
    }
}

#[test]
fn get_request_decodes_the_real_solidity_dynamic_struct_envelope() {
    let vector: serde_json::Value =
        serde_json::from_str(include_str!("vectors/get_request.json")).unwrap();
    let record = client(vec![(
        200,
        serde_json::json!({"result":vector["encoded"]}).to_string(),
    )])
    .get_request("0xabc", 42)
    .unwrap()
    .unwrap();
    assert_eq!(record["id"], 42);
    assert_eq!(record["appId"], "app");
    assert_eq!(record["moduleId"], "module");
    assert_eq!(record["status"], 2);
    assert_eq!(record["payload"], "0x010203");
    assert_eq!(record["resultBytes"], "0xaa");
}

#[test]
fn send_raw_transaction_requires_a_valid_hash() {
    for result in [
        r#"{"result":""}"#,
        r#"{"result":"0x1234"}"#,
        r#"{"result":"0xzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"}"#,
        r#"{"result":true}"#,
    ] {
        assert!(client(vec![(200, result.into())])
            .send_raw_transaction("0xdead")
            .is_err());
    }
    let hash = format!("0x{}", "ab".repeat(32));
    let body = serde_json::json!({"result": hash}).to_string();
    assert!(client(vec![(200, body)])
        .send_raw_transaction("0xdead")
        .is_ok());
}

#[test]
fn a_valid_record_for_another_id_cannot_advance_the_scan() {
    let vector: serde_json::Value =
        serde_json::from_str(include_str!("vectors/get_request.json")).unwrap();
    let result = serde_json::json!({"result": vector["encoded"]}).to_string();
    let rpc = client(vec![(200, result.clone()), (200, result)]);
    let records = rpc.scan_requests_by_id("0xabc", 42, 43);
    assert!(
        records.is_err(),
        "accepted IDs {:?}",
        records
            .unwrap()
            .iter()
            .map(|r| &r["id"])
            .collect::<Vec<_>>()
    );
}

#[derive(Default)]
struct Clock(std::cell::Cell<u64>);

impl EvmWaiter for Clock {
    fn now_ms(&self) -> u64 {
        self.0.get()
    }
    fn sleep(&self, duration: std::time::Duration) {
        self.0.set(self.0.get() + duration.as_millis() as u64);
    }
}

#[test]
fn receipt_budget_stops_before_late_receipts() {
    let pending = (200, r#"{"result":null}"#.to_string());
    let success = (
        200,
        r#"{"result":{"transactionHash":"0xabc","status":"0x1","blockNumber":"0x10"}}"#.to_string(),
    );
    for timeout in [250, 1000, 1250] {
        let count = if timeout > 1000 { 2 } else { 1 };
        let mut script = vec![pending.clone(); count];
        script.push(success.clone());
        let rpc = client(script);
        let clock = Clock::default();
        let result = rpc.wait_for_receipt(&clock, "0xabc", timeout);
        assert_eq!((clock.now_ms(), result.is_err()), (timeout, true));
        assert!(result.unwrap_err().is_transport());
        assert!(rpc.transaction_receipt("0xabc").unwrap().is_some());
    }
    let clock = Clock::default();
    let receipt = client(vec![pending, success])
        .wait_for_receipt(&clock, "0xabc", 1001)
        .unwrap();
    assert_eq!((clock.now_ms(), receipt.block_number), (1000, 16));
}

#[test]
fn wrong_rpc_response_id_cannot_resolve_a_pending_receipt() {
    let stale = (200, r#"{"jsonrpc":"2.0","id":2,"result":{"transactionHash":"0xabc","status":"0x1","blockNumber":"0x10"}}"#.to_string());
    let pending = (200, r#"{"jsonrpc":"2.0","id":1,"result":null}"#.to_string());
    assert_eq!(
        client(vec![stale.clone(), pending])
            .transaction_receipt("0xabc")
            .unwrap(),
        None
    );
    assert!(client(vec![stale.clone(), stale])
        .transaction_receipt("0xabc")
        .unwrap_err()
        .is_transport());
}

#[test]
fn an_invalid_receipt_status_is_not_an_observed_revert() {
    let invalid = (
        200,
        r#"{"result":{"transactionHash":"0xabc","status":"0x2","blockNumber":"0x10"}}"#.to_string(),
    );
    let revert = (
        200,
        r#"{"result":{"transactionHash":"0xabc","status":"0x0","blockNumber":"0x11"}}"#.to_string(),
    );
    let clock = Clock::default();
    let error = client(vec![invalid])
        .wait_for_receipt(&clock, "0xabc", 250)
        .unwrap_err();
    assert!(error.to_string().contains("invalid status 2"), "{error}");
    let error = client(vec![revert])
        .wait_for_receipt(&clock, "0xabc", 250)
        .unwrap_err();
    assert!(error.to_string().contains("reverted in block 17"));
    assert_eq!(clock.now_ms(), 0);
}
