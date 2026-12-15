use neo_os_chain_n3::{rpc::NeoRpcClient, scan::scan_oracle_request_block, HttpTransport};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};

struct Fixture<F>(F);
impl<F: Fn(&str, &Value) -> Value + Send + Sync> HttpTransport for Fixture<F> {
    fn post(&self, _: &str, body: &str) -> Result<(u16, String), String> {
        let request: Value = serde_json::from_str(body).unwrap();
        let result = (self.0)(request["method"].as_str().unwrap(), &request["params"]);
        Ok((
            200,
            format!(r#"{{"jsonrpc":"2.0","id":1,"result":{result}}}"#),
        ))
    }
    fn get(&self, _: &str) -> Result<(u16, String), String> {
        panic!("unexpected GET")
    }
}

fn request(id: usize) -> Value {
    json!({"contract":"0XABC","eventname":"OracleRequested","state":{"value":[
        {"type":"Integer","value":id.to_string()},{"type":"String","value":"query"},
        {"type":"String","value":"user"},{"type":"String","value":"target"},
        {"type":"String","value":"callback"},{"type":"ByteString","value":"/w=="}
    ]}})
}

fn scan(count: usize, extra: usize) {
    let reads = AtomicUsize::new(0);
    let rpc = Fixture(|method: &str, params: &Value| match method {
        "getblock" => {
            json!({"tx":(0..count).map(|i|json!({"hash":i.to_string()})).collect::<Vec<_>>() })
        }
        "getapplicationlog" => {
            reads.fetch_add(1, Ordering::Relaxed);
            let i: usize = params[0].as_str().unwrap().parse().unwrap();
            let ignored = json!({"contract":"0x00","eventname":"Transfer","state":{"value":["a".repeat(extra)]}});
            json!({"executions":[
                {"notifications":[ignored, request(i*2)]},
                {"notifications":[request(i*2+1)]}
            ]})
        }
        _ => panic!("unexpected {method}"),
    });
    let client = NeoRpcClient::new(rpc, vec!["https://rpc.invalid".into()], false).unwrap();
    let events = scan_oracle_request_block(&client, 42, "abc").unwrap();
    assert_eq!(reads.load(Ordering::Relaxed), count);
    assert_eq!(events.len(), 2 * count);
    for (i, e) in events.iter().enumerate() {
        assert_eq!(e.request_id, i.to_string());
        assert_eq!(e.tx_hash, (i / 2).to_string());
        assert_eq!(e.log_index, (1 - i % 2) as i64);
        assert_eq!(e.block_number, 42);
        assert_eq!(e.payload_hex, "ff");
    }
}

#[test]
fn preserves_transaction_execution_and_notification_order() {
    for count in [0, 1, 25] {
        scan(count, 10);
    }
}

#[test]
#[ignore = "manual peak-memory probe, run the compiled test binary under a memory profiler"]
fn large_unrelated_logs() {
    scan(512, 128 * 1024);
}

#[test]
fn incomplete_replies_do_not_look_like_empty_blocks() {
    for block in [
        Value::Null,
        json!({"index":41,"tx":[]}),
        json!({"tx":[{}]}),
        json!({"tx":[{"txid":""}]}),
    ] {
        let rpc = Fixture(|method: &str, _: &Value| {
            assert_eq!(method, "getblock");
            block.clone()
        });
        let client = NeoRpcClient::new(rpc, vec!["https://rpc.invalid".into()], false).unwrap();
        assert!(
            scan_oracle_request_block(&client, 42, "abc").is_err(),
            "{block}"
        );
    }
    for log in [
        Value::Null,
        json!({"executions":[]}),
        json!({"executions":[{}]}),
        json!({"txid":"other","executions":[{"notifications":[]}]}),
        json!({"executions":[{"notifications":[null]}]}),
        json!({"executions":[{"notifications":[request(1),{"contract":"abc","eventname":"OracleRequested"}]}]}),
    ] {
        let rpc = Fixture(|method: &str, _: &Value| match method {
            "getblock" => json!({"index":42,"tx":[{"txid":"0x00"}]}),
            _ => log.clone(),
        });
        let client = NeoRpcClient::new(rpc, vec!["https://rpc.invalid".into()], false).unwrap();
        assert!(
            scan_oracle_request_block(&client, 42, "abc").is_err(),
            "{log}"
        );
    }
}

#[test]
fn falls_back_before_promoting_a_node_or_publishing_partial_events() {
    let calls = AtomicUsize::new(0);
    let rpc =
        Fixture(
            |method: &str, _: &Value| match (calls.fetch_add(1, Ordering::SeqCst), method) {
                (0, "getblock") => json!({"index":42,"tx":[{"txid":"0xFf"}]}),
                (1, "getapplicationlog") => {
                    json!({"executions":[{"notifications":[request(1)]},{}]})
                }
                (2, "getapplicationlog") => {
                    json!({"txid":"ff","executions":[{"notifications":[request(2)]}]})
                }
                (3, "getblock") => json!({"index":43,"tx":[{"hash":"0xab"}]}),
                (4, "getapplicationlog") => json!({"executions":[{"notifications":[]}]}),
                other => panic!("unexpected {other:?}"),
            },
        );
    let client = NeoRpcClient::new(
        rpc,
        vec![
            "https://primary.invalid".into(),
            "https://fallback.invalid".into(),
        ],
        false,
    )
    .unwrap();
    let events = scan_oracle_request_block(&client, 42, "abc").unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].request_id, "2");
    assert_eq!(client.urls()[0], "https://fallback.invalid");
    assert!(scan_oracle_request_block(&client, 43, "abc")
        .unwrap()
        .is_empty());
    assert_eq!(calls.load(Ordering::SeqCst), 5);
}

#[test]
fn id_scan_borrows_the_first_stack_item_and_preserves_binary_payloads() {
    use neo_os_chain_n3::scan::{get_latest_request_id, scan_oracle_requests_by_id};
    let rpc = Fixture(|method: &str, params: &Value| {
        assert_eq!(method, "invokefunction");
        let first = if params[1] == "getTotalRequests" {
            json!({"type":"Integer","value":"3"})
        } else {
            let id = params[2][0]["value"].as_str().unwrap();
            let mut fields = [
                id, "app", "module", " fetch", "", "owner", "", "callback", "", "500", "0", "", "",
                "",
            ]
            .into_iter()
            .map(|val| json!({"type":"String","value":val}))
            .collect::<Vec<_>>();
            fields[4] = json!({"type":"ByteArray","value":"/w=="});
            if id == "2" {
                fields[10] = json!({"type":"Integer","value":"123"});
            }
            json!({"type":"Struct","value":fields})
        };
        json!({"state":"HALT","stack":[first,{"type":"String","value":"unused"}]})
    });
    let client = NeoRpcClient::new(rpc, vec!["https://rpc.invalid".into()], false).unwrap();
    let last = get_latest_request_id(&client, "abc").unwrap();
    assert_eq!(last, 3);
    let events = scan_oracle_requests_by_id(&client, "abc", 1, last, Some(2)).unwrap();
    assert_eq!(
        events
            .iter()
            .map(|e| e.request_id.as_str())
            .collect::<Vec<_>>(),
        ["1", "3"]
    );
    assert!(events
        .iter()
        .all(|e| e.payload_hex == "ff" && e.operation == " fetch"));
}
