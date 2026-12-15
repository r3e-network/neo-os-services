use neo_os_chain_n3::{scan::scan_oracle_requests_via_n3index, HttpTransport};
use serde_json::{json, Value};
use std::sync::Mutex;
use url::Url;

type Page = (u16, String, Option<String>);
struct Index<F>(F);
impl<F: Fn(&str) -> Page + Send + Sync> HttpTransport for Index<F> {
    fn post(&self, _: &str, _: &str) -> Result<(u16, String), String> {
        panic!("unexpected POST")
    }
    fn get(&self, _: &str) -> Result<(u16, String), String> {
        panic!("expected count request")
    }
    fn get_counted_page(&self, url: &str) -> Result<Page, String> {
        Ok((self.0)(url))
    }
}
fn notification(i: usize) -> Value {
    json!({"network":"testnet","contract_hash":"0xabc","txid":"tx","block_index":100,"notification_index":i,
    "event_name":"OracleRequested","state_json":{"value":[
    {"type":"Integer","value":i.to_string()},{"type":"String","value":"query"},
    {"type":"String","value":"user"},{"type":"String","value":"target"},{"type":"String","value":"callback"},
    {"type":"ByteString","value":"/w=="}
    ]}})
}

#[test]
fn paginates_closed_windows_with_exact_counts() {
    let calls = Mutex::new(vec![]);
    let index = Index(|url: &str| {
        let url = Url::parse(url).unwrap();
        let q: std::collections::HashMap<_, _> = url.query_pairs().collect();
        let heights = q["block_index"]
            .strip_prefix("in.(")
            .unwrap()
            .strip_suffix(')')
            .unwrap();
        let blocks = heights.split(',').collect::<Vec<_>>();
        assert!(blocks.len() <= 200);
        let offset = q["offset"].parse::<usize>().unwrap();
        calls
            .lock()
            .unwrap()
            .push((blocks[0].parse::<usize>().unwrap(), offset));
        if blocks[0] == "300" {
            return (200, "[]".to_owned(), Some("items */0".into()));
        }
        let end = (offset + 500).min(2501);
        let rows: Vec<_> = (offset..end).map(notification).collect();
        (
            206,
            serde_json::to_string(&rows).unwrap(),
            Some(format!("items {offset}-{}/2501", end - 1)),
        )
    });
    let events = scan_oracle_requests_via_n3index(
        &&index,
        "https://index.test",
        "testnet",
        "0xabc",
        100,
        300,
        500,
    )
    .unwrap();
    assert_eq!(events.len(), 2501);
    assert!(events
        .iter()
        .enumerate()
        .all(|(i, e)| e.log_index == i as i64 && e.payload_hex == "ff"));
    assert_eq!(
        calls.into_inner().unwrap(),
        [
            (100, 0),
            (100, 500),
            (100, 1000),
            (100, 1500),
            (100, 2000),
            (100, 2500),
            (300, 0)
        ]
    );
}

#[test]
fn rejects_corrupt_pages_and_mismatched_counts() {
    let row = notification(1);
    let mut wrong = row.clone();
    wrong["network"] = json!("mainnet");
    for (body, range) in [
        ("broken".into(), None),
        ("{}".into(), None),
        ("[]".into(), Some("items */1")),
        (json!([wrong]).to_string(), None),
        (json!([row, row]).to_string(), None),
        (json!([row]).to_string(), Some("1-1/2")),
        (json!([row]).to_string(), Some("0-0/0")),
    ] {
        let index = Index(|_: &str| (200, body.clone(), range.map(str::to_owned)));
        assert!(scan_oracle_requests_via_n3index(
            &index,
            "https://index.test",
            "testnet",
            "0xabc",
            100,
            100,
            500
        )
        .is_err());
    }
}

#[test]
fn partial_pages_follow_total_but_reject_drift() {
    for changed in [true, false] {
        let index = Index(|url: &str| {
            if url.ends_with("offset=0") {
                (
                    206,
                    json!([notification(1)]).to_string(),
                    Some("0-0/2".into()),
                )
            } else {
                assert!(url.ends_with("offset=1"));
                (
                    206,
                    json!([notification(0)]).to_string(),
                    Some(if changed { "1-1/3" } else { "1-1/2" }.into()),
                )
            }
        });
        let result = scan_oracle_requests_via_n3index(
            &index,
            "https://index.test",
            "testnet",
            "0xabc",
            100,
            100,
            500,
        );
        if changed {
            assert!(result.is_err())
        } else {
            let events = result.unwrap();
            assert_eq!(events.len(), 2);
            assert_eq!(events[0].log_index, 0);
        }
    }
}
