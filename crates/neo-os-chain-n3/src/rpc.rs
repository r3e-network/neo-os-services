//! The JSON-RPC client: URL failover with known-good promotion and the exact
//! JS error strings. Ported from neo-n3.js `neoRpcCall` / `createNeoRpcError` /
//! `promoteNeoN3RpcUrl` / `getNeoN3RpcUrls`.
//!
//! Behavior parity notes:
//! * URLs are de-duplicated order-preserving at construction;
//! * a successful call moves its URL to the FRONT of the list (a best-effort
//!   health-stickiness heuristic — explicitly not consistency-critical);
//! * each URL failure produces `Neo RPC {method} failed via {url} ({status}): {detail}`;
//! * an empty URL list produces `Neo RPC {method} failed: no RPC endpoint configured`;
//! * after all URLs fail, the LAST error is returned (JS throws lastError).

use serde_json::{json, Value};
use std::sync::Mutex;

use crate::ssrf::{classify_url, SsrfDecision};
use crate::HttpTransport;

pub const RPC_TIMEOUT_MS: u64 = 30_000;
pub const GAS_CONTRACT_HASH: &str = "0xd2a4cff31913016155e38e474a2c06d08be276cf";

pub(crate) fn strip_hash_prefix(value: &str) -> &str {
    let trimmed = value.trim();
    trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed)
}

/// An RPC failure: the fully formatted message (JS `Error` parity).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NeoRpcError(pub String);

impl std::fmt::Display for NeoRpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for NeoRpcError {}

/// A single synchronous confirmation pass. Snapshot the configured order
/// once per confirmation so concurrent promotions cannot starve a backup.
pub(crate) struct ConfirmationPoll<'a> {
    pub urls: &'a [String],
    pub remaining_ms: &'a dyn Fn() -> u64,
    pub prefer_primary: bool,
}

/// Guarded + failover JSON-RPC client. `T` is the injected transport.
pub struct NeoRpcClient<T: HttpTransport> {
    transport: T,
    /// Current URL order, front = next to try. Mutated by promotion.
    urls: Mutex<Vec<String>>,
    /// Reject URLs that classify as SSRF targets (defense in depth: the
    /// constructor validates too, but per-call re-validation catches a
    /// promotion list that was somehow replaced).
    enforce_ssrf: bool,
    local_chain: bool,
}

impl<T: HttpTransport> NeoRpcClient<T> {
    /// Builds a client over the configured URLs (order-preserving dedup).
    /// Every URL passes the SSRF guard — an operator-configured private or
    /// loopback endpoint is a configuration error, not a runtime fallback.
    pub fn new(transport: T, urls: Vec<String>, enforce_ssrf: bool) -> Result<Self, String> {
        let urls = unique_ordered(urls);
        if enforce_ssrf {
            for url in &urls {
                if let SsrfDecision::Rejected(reason) =
                    classify_url(url, &crate::ssrf::SystemResolve)
                {
                    return Err(format!("neo rpc url rejected: {reason} ({url})"));
                }
            }
        }
        Ok(Self {
            transport,
            urls: Mutex::new(urls),
            enforce_ssrf,
            local_chain: false,
        })
    }

    /// Explicit non-production seam; public client construction is unchanged.
    pub fn new_local(
        transport: T,
        urls: Vec<String>,
        node_env: &str,
        network_magic: u32,
    ) -> Result<Self, String> {
        validate_local_chain_context(node_env, network_magic)?;
        if urls.is_empty() {
            return Err("local-chain requires explicit loopback RPC URLs".into());
        }
        for url in &urls {
            validate_local_chain_url(url)?;
        }
        let mut client = Self::new(transport, urls, false)?;
        client.local_chain = true;
        Ok(client)
    }

    pub fn urls(&self) -> Vec<String> {
        self.urls.lock().expect("urls lock").clone()
    }

    /// `neoRpcCall`: fail over the configured URLs in order; promote the URL
    /// that answered to the front.
    pub fn call(&self, method: &str, params: Value) -> Result<Value, NeoRpcError> {
        self.call_with(method, params, Ok)
    }

    // For snapshot reads the caller may require more than a valid envelope.
    // Complete decoding before promoting a node or advancing a scan cursor.
    pub(crate) fn call_with<R>(
        &self,
        method: &str,
        params: Value,
        decode: impl Fn(Value) -> Result<R, String>,
    ) -> Result<R, NeoRpcError> {
        self.call_with_failover(method, params, None, decode)
    }

    fn call_with_failover<R>(
        &self,
        method: &str,
        params: Value,
        poll: Option<ConfirmationPoll<'_>>,
        decode: impl Fn(Value) -> Result<R, String>,
    ) -> Result<R, NeoRpcError> {
        let current;
        let urls = if let Some(poll) = &poll {
            poll.urls
        } else {
            current = self.urls();
            &current
        };
        if urls.is_empty() {
            return Err(NeoRpcError(format!(
                "Neo RPC {method} failed: no RPC endpoint configured"
            )));
        }

        let body =
            json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).to_string();
        let mut last_error: Option<String> = None;
        let mut attempts = 0;
        for (index, rpc_url) in urls.iter().enumerate() {
            if index > 0 && poll.as_ref().is_some_and(|p| (p.remaining_ms)() == 0) {
                break;
            }
            if self.enforce_ssrf {
                if let SsrfDecision::Rejected(reason) =
                    classify_url(rpc_url, &crate::ssrf::SystemResolve)
                {
                    last_error = Some(format!(
                        "Neo RPC {method} failed via {rpc_url} (0): {reason}"
                    ));
                    continue;
                }
            }
            // Recheck after name resolution. Reserve time for each backup
            // and redistribute any unused time when a node fails quickly.
            let budget = poll.as_ref().map(|p| (p.remaining_ms)());
            if budget == Some(0) && index > 0 {
                break;
            }
            let timeout = budget.map(|ms| {
                let count = (urls.len() - index) as u64;
                // With no time for a second poll, give the preferred node
                // two shares and still reserve one for every fallback.
                if index == 0 && poll.as_ref().is_some_and(|p| p.prefer_primary) {
                    (ms.saturating_mul(2) / (count + 1)).max(1)
                } else {
                    (ms / count).max(1)
                }
            });
            attempts += 1;
            let call = if self.local_chain {
                // Recheck before I/O as well as at construction.
                validate_local_chain_context("", 894710606).map_err(NeoRpcError)?;
                validate_local_chain_url(rpc_url).map_err(NeoRpcError)?;
                match timeout {
                    Some(ms) => self.transport.post_local_with_timeout(rpc_url, &body, ms),
                    None => self.transport.post_local(rpc_url, &body),
                }
            } else if let Some(ms) = timeout {
                self.transport.post_with_timeout(rpc_url, &body, ms)
            } else {
                self.transport.post(rpc_url, &body)
            };
            let (status, raw_body) = match call {
                Ok(pair) => pair,
                Err(transport_error) => {
                    last_error = Some(transport_error);
                    continue;
                }
            };
            let mut parsed: Value = match serde_json::from_str(&raw_body) {
                Ok(value) => value,
                Err(_) => {
                    last_error = Some(format_neo_rpc_error(
                        method,
                        rpc_url,
                        status,
                        "non-JSON response",
                    ));
                    continue;
                }
            };
            if status != 200 && status != 201 {
                let detail = parsed
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .or_else(|| parsed.get("message").and_then(Value::as_str))
                    .unwrap_or("")
                    .to_string();
                last_error = Some(format_neo_rpc_error(method, rpc_url, status, &detail));
                continue;
            }
            match validate_rpc_response(&parsed, &json!(1)) {
                // A backup can refuse a duplicate after the first node
                // accepted it but lost its reply. Do not turn that into
                // a definitive refusal, promote the backup, or send again.
                Ok(Value::Bool(false)) if method == "sendrawtransaction" && attempts > 1 => {
                    return Err(NeoRpcError(
                        "sendrawtransaction outcome unknown after a fallback refusal".into(),
                    ));
                }
                Ok(result) if method == "getblockcount" && block_count(result).is_none() => {
                    last_error = Some(format_neo_rpc_error(
                        method,
                        rpc_url,
                        status,
                        "expected a positive uint32 block count",
                    ));
                }
                Ok(_) => match decode(parsed["result"].take()) {
                    Ok(result) => {
                        self.promote(rpc_url);
                        return Ok(result);
                    }
                    Err(detail) => {
                        last_error = Some(format_neo_rpc_error(method, rpc_url, status, &detail));
                    }
                },
                Err(detail) => {
                    last_error = Some(format_neo_rpc_error(method, rpc_url, status, detail));
                }
            }
        }
        Err(NeoRpcError(
            last_error.unwrap_or_else(|| format!("Neo RPC {method} failed")),
        ))
    }

    fn promote(&self, rpc_url: &str) {
        let mut urls = self.urls.lock().expect("urls lock");
        if let Some(index) = urls.iter().position(|url| url == rpc_url) {
            urls[..=index].rotate_right(1);
        }
    }

    // ---- typed wrappers (the relayer's actual surface) ----

    /// `getblockcount` → the latest block index (`Number(blockCount) - 1` is
    /// the caller's concern; this returns the raw count as JS would see it).
    pub fn get_block_count(&self) -> Result<u32, NeoRpcError> {
        let value = self.call("getblockcount", json!([]))?;
        block_count(&value).ok_or_else(|| NeoRpcError("invalid block count".into()))
    }

    /// `getblock {height, 1}` — verbose: headers + tx bodies (no notifications).
    pub fn get_block(&self, height: u32) -> Result<Value, NeoRpcError> {
        self.call("getblock", json!([height, 1]))
    }

    /// `getapplicationlog {txHash}`.
    pub fn get_application_log(&self, tx_hash: &str) -> Result<Value, NeoRpcError> {
        self.get_application_log_with(tx_hash, Ok)
    }

    /// Check the transaction before either a scan or confirmation can accept
    /// the result and promote its node. Scans allow an omitted ID, but
    /// transaction_execution_polled requires one for a terminal result.
    pub(crate) fn get_application_log_with<R>(
        &self,
        tx_hash: &str,
        decode: impl Fn(Value) -> Result<R, String>,
    ) -> Result<R, NeoRpcError> {
        self.get_application_log_polled(tx_hash, None, decode)
    }

    pub(crate) fn get_application_log_polled<R>(
        &self,
        tx_hash: &str,
        poll: Option<ConfirmationPoll<'_>>,
        decode: impl Fn(Value) -> Result<R, String>,
    ) -> Result<R, NeoRpcError> {
        let expected = strip_hash_prefix(tx_hash);
        self.call_with_failover("getapplicationlog", json!([tx_hash]), poll, |log| {
            if let Some(id) = log.get("txid") {
                if !id.as_str().is_some_and(|value| {
                    !expected.is_empty() && strip_hash_prefix(value).eq_ignore_ascii_case(expected)
                }) {
                    return Err("wrong application log transaction".into());
                }
            } else if log.get("blockhash").is_some() {
                return Err("expected a transaction application log, got a block".into());
            }
            decode(log)
        })
    }

    /// `invokefunction {contract, method, params}`.
    pub fn invoke_function(
        &self,
        contract: &str,
        method: &str,
        params: Value,
    ) -> Result<Value, NeoRpcError> {
        self.call("invokefunction", json!([contract, method, params]))
    }

    /// `sendrawtransaction {base64}` — true when the node accepted it.
    pub fn send_raw_transaction(&self, signed_base64: &str) -> Result<bool, NeoRpcError> {
        self.call_with("sendrawtransaction", json!([signed_base64]), |value| {
            // NeoGo returns the accepted hash. Keep the legacy public-client
            // response contract unchanged; this shape is needed by the local seam.
            if self.local_chain
                && value
                    .get("hash")
                    .and_then(Value::as_str)
                    .is_some_and(|hash| {
                        hash.strip_prefix("0x").is_some_and(|hex| {
                            hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit())
                        })
                    })
            {
                return Ok(true);
            }
            value
                .as_bool()
                .ok_or_else(|| "sendrawtransaction returned a non-boolean result".into())
        })
    }

    /// `calculatenetworkfee {base64}` — returns the raw `networkfee` field.
    pub fn calculate_network_fee(&self, signed_base64: &str) -> Result<u128, NeoRpcError> {
        self.calculate_network_fee_with(signed_base64, Ok)
    }

    pub(crate) fn calculate_network_fee_with<R>(
        &self,
        signed_base64: &str,
        decode: impl Fn(u128) -> Result<R, String>,
    ) -> Result<R, NeoRpcError> {
        self.call_with("calculatenetworkfee", json!([signed_base64]), |value| {
            let raw = parse_u128_field(&value, "networkfee")
                .ok_or("calculatenetworkfee response had no networkfee")?;
            decode(raw)
        })
    }

    /// `getcontractstate {contract}`.
    pub fn get_contract_state(&self, contract: &str) -> Result<Value, NeoRpcError> {
        self.call("getcontractstate", json!([contract]))
    }
}

/// Local mode accepts literal loopback IPs only: no DNS, credentials or fragment.
pub fn validate_local_chain_url(value: &str) -> Result<(), String> {
    let url = url::Url::parse(value).map_err(|_| "local-chain URL is invalid")?;
    let loopback = match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        _ => false,
    };
    if !matches!(url.scheme(), "http" | "https")
        || !loopback
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "local-chain requires HTTP(S) literal loopback URLs without credentials or fragments"
                .into(),
        );
    }
    Ok(())
}

pub fn validate_local_chain_context(node_env: &str, network_magic: u32) -> Result<(), String> {
    if node_env.trim().eq_ignore_ascii_case("production")
        || std::env::var("NODE_ENV").is_ok_and(|v| v.trim().eq_ignore_ascii_case("production"))
    {
        return Err("local-chain is refused in production".into());
    }
    if network_magic != 894710606 {
        return Err("local-chain requires testnet magic 894710606".into());
    }
    Ok(())
}

// Count includes genesis. Reject invalid results while failover is still possible.
fn block_count(value: &Value) -> Option<u32> {
    u32::try_from(value.as_u64()?)
        .ok()
        .filter(|count| *count > 0)
}

fn validate_rpc_response<'a>(
    response: &'a Value,
    request_id: &Value,
) -> Result<&'a Value, &'a str> {
    let object = response.as_object().ok_or("response must be an object")?;
    if object.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Err("jsonrpc must be 2.0");
    }
    if object.get("id") != Some(request_id) {
        return Err("response id does not match request");
    }
    match (object.get("result"), object.get("error")) {
        (Some(result), None) => Ok(result),
        (None, Some(error)) => {
            let message = error
                .as_object()
                .filter(|object| object.get("code").and_then(Value::as_i64).is_some())
                .and_then(|object| object.get("message"))
                .and_then(Value::as_str)
                .ok_or("error must contain an integer code and string message")?;
            Err(message)
        }
        _ => Err("response must contain exactly one of result or error"),
    }
}

pub fn parse_u128_field(value: &Value, field: &str) -> Option<u128> {
    match value.get(field) {
        Some(Value::String(text)) => text.parse::<u128>().ok(),
        Some(Value::Number(number)) => number.as_u128(),
        _ => None,
    }
}

fn format_neo_rpc_error(method: &str, rpc_url: &str, status: u16, detail: &str) -> String {
    let suffix = detail.trim();
    if suffix.is_empty() {
        format!("Neo RPC {method} failed via {rpc_url} ({status})")
    } else {
        format!("Neo RPC {method} failed via {rpc_url} ({status}): {suffix}")
    }
}

fn unique_ordered(values: Vec<String>) -> Vec<String> {
    let mut seen = Vec::new();
    for value in values {
        let trimmed = value.trim().to_string();
        if !trimmed.is_empty() && !seen.contains(&trimmed) {
            seen.push(trimmed);
        }
    }
    seen
}

#[cfg(test)]
mod tests {
    use super::*;

    struct OneShotTransport {
        status: u16,
        body: String,
    }
    impl HttpTransport for OneShotTransport {
        fn post(&self, _url: &str, _body: &str) -> Result<(u16, String), String> {
            Ok((self.status, self.body.clone()))
        }
        fn get(&self, _url: &str) -> Result<(u16, String), String> {
            Ok((self.status, "{}".to_string()))
        }
    }

    fn client_with_response(body: Value) -> NeoRpcClient<OneShotTransport> {
        NeoRpcClient::new(
            OneShotTransport {
                status: 200,
                body: body.to_string(),
            },
            vec!["https://rpc.example".to_string()],
            false,
        )
        .unwrap()
    }

    #[test]
    fn accepts_every_generic_result_type_including_explicit_null() {
        for result in [
            json!(null),
            json!(false),
            json!(42),
            json!("ok"),
            json!([]),
            json!({}),
        ] {
            let client = client_with_response(json!({"jsonrpc":"2.0","id":1,"result":result}));
            assert_eq!(client.call("test", json!([])).unwrap(), result);
        }
    }

    #[test]
    fn rejects_non_object_responses() {
        for body in [json!(null), json!([]), json!(true), json!(1), json!("ok")] {
            let error = client_with_response(body)
                .call("test", json!([]))
                .unwrap_err();
            assert!(error.0.contains("response must be an object"), "{error}");
        }
    }

    #[test]
    fn rejects_missing_or_invalid_protocol_version() {
        for version in [None, Some(json!(null)), Some(json!(2)), Some(json!("1.0"))] {
            let mut body = json!({"id":1,"result":42});
            if let Some(version) = version {
                body["jsonrpc"] = version;
            }
            let error = client_with_response(body)
                .call("test", json!([]))
                .unwrap_err();
            assert!(error.0.contains("jsonrpc must be 2.0"), "{error}");
        }
    }

    #[test]
    fn rejects_missing_mismatched_or_wrong_type_response_ids() {
        for id in [
            None,
            Some(json!(null)),
            Some(json!(2)),
            Some(json!("1")),
            Some(json!(1.0)),
            Some(json!(true)),
        ] {
            let mut body = json!({"jsonrpc":"2.0","result":42});
            if let Some(id) = id {
                body["id"] = id;
            }
            let error = client_with_response(body)
                .call("test", json!([]))
                .unwrap_err();
            assert!(
                error.0.contains("response id does not match request"),
                "{error}"
            );
        }
    }

    #[test]
    fn requires_exactly_one_result_or_error() {
        for body in [
            json!({"jsonrpc":"2.0","id":1}),
            json!({"jsonrpc":"2.0","id":1,"result":null,"error":null}),
            json!({"jsonrpc":"2.0","id":1,"result":42,"error":{"code":-1,"message":"failed"}}),
        ] {
            let error = client_with_response(body)
                .call("test", json!([]))
                .unwrap_err();
            assert!(
                error.0.contains("exactly one of result or error"),
                "{error}"
            );
        }
    }

    #[test]
    fn rejects_malformed_rpc_errors() {
        for error in [
            json!(null),
            json!([]),
            json!("failed"),
            json!({}),
            json!({"code":-1}),
            json!({"message":"failed"}),
            json!({"code":"-1","message":"failed"}),
            json!({"code":-1.5,"message":"failed"}),
            json!({"code":-1,"message":null}),
        ] {
            let body = json!({"jsonrpc":"2.0","id":1,"error":error});
            let error = client_with_response(body)
                .call("test", json!([]))
                .unwrap_err();
            assert!(
                error
                    .0
                    .contains("error must contain an integer code and string message"),
                "{error}"
            );
        }
    }

    #[test]
    fn preserves_valid_rpc_error_messages() {
        let client = client_with_response(json!({"jsonrpc":"2.0","id":1,
            "error":{"code":-32601,"message":"Method not found","data":{}}}));
        assert_eq!(
            client.call("test", json!([])).unwrap_err().0,
            "Neo RPC test failed via https://rpc.example (200): Method not found"
        );
    }

    struct FailoverTransport {
        fallback: Value,
        calls: Mutex<Vec<String>>,
    }

    impl HttpTransport for FailoverTransport {
        fn post(&self, url: &str, body: &str) -> Result<(u16, String), String> {
            let request: Value = serde_json::from_str(body).unwrap();
            assert_eq!(request["id"], json!(1));
            assert_eq!(request["jsonrpc"], json!("2.0"));
            self.calls.lock().unwrap().push(url.to_string());
            if url == "https://primary.example" {
                Err("primary unavailable".into())
            } else {
                Ok((201, self.fallback.to_string()))
            }
        }

        fn get(&self, _: &str) -> Result<(u16, String), String> {
            panic!("RPC must only use POST")
        }
    }

    #[test]
    fn only_valid_success_promotes_a_fallback_endpoint() {
        for (response, succeeds) in [
            (json!({"jsonrpc":"2.0","id":1,"result":null}), true),
            (json!({"jsonrpc":"2.0","id":2,"result":42}), false),
            (json!({"jsonrpc":"2.0","id":1}), false),
            (
                json!({"jsonrpc":"2.0","id":1,"error":{"code":-1,"message":"unavailable"}}),
                false,
            ),
        ] {
            let urls = vec![
                "https://primary.example".to_string(),
                "https://fallback.example".to_string(),
            ];
            let client = NeoRpcClient::new(
                FailoverTransport {
                    fallback: response,
                    calls: Mutex::new(Vec::new()),
                },
                urls.clone(),
                false,
            )
            .unwrap();
            assert_eq!(client.call("test", json!([])).is_ok(), succeeds);
            assert_eq!(*client.transport.calls.lock().unwrap(), urls);
            let expected = if succeeds {
                vec![urls[1].clone(), urls[0].clone()]
            } else {
                urls
            };
            assert_eq!(client.urls(), expected);
        }
    }

    #[test]
    fn rejects_invalid_block_counts_before_promoting_endpoints() {
        for result in [
            json!(0),
            json!(-1),
            json!(null),
            json!("1"),
            json!(1.5),
            json!(4294967296_u64),
        ] {
            let urls = vec![
                "https://primary.example".to_string(),
                "https://fallback.example".to_string(),
            ];
            let client = NeoRpcClient::new(
                FailoverTransport {
                    fallback: json!({"jsonrpc":"2.0", "id":1,"result":result}),
                    calls: Mutex::new(Vec::new()),
                },
                urls.clone(),
                false,
            )
            .unwrap();
            assert!(client.get_block_count().is_err());
            assert_eq!(client.urls(), urls);
        }
        for count in [1, u32::MAX] {
            let client = client_with_response(json!({"jsonrpc":"2.0","id":1,"result":count}));
            assert_eq!(client.get_block_count().unwrap(), count);
        }
    }

    #[test]
    fn call_unwraps_the_json_rpc_result_envelope() {
        let transport = OneShotTransport {
            status: 200,
            body: r#"{"jsonrpc":"2.0","id":1,"result":1234}"#.to_string(),
        };
        let client = NeoRpcClient::new(transport, vec!["https://rpc.example".to_string()], false)
            .expect("urls pass the guard");
        let count = client.get_block_count().expect("number");
        assert_eq!(count, 1234);
    }
}
