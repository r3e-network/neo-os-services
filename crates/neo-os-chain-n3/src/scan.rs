//! Request scanning: the Neo VM stack-item decoder, the two notification
//! shapes (kernel `MiniAppRequestQueued` and legacy `OracleRequested`), the
//! two request-record shapes (≥14-field kernel / ≥12-field legacy), and the
//! four scan entrypoints (per-block RPC, block-window RPC, n3index REST,
//! per-id getRequest). Ported from neo-n3.js lines 15–568.
//!
//! Identifier hygiene (load-bearing): `requestId` and `requestType` carry the
//! on-chain bytes VERBATIM — no trimming — so fulfillment digests reproduce
//! exactly what the kernel hashes. Only decode artifacts (non-strings) coerce
//! to `""` for the emptiness gates.

use serde_json::Value;

use crate::concurrency::{map_with_concurrency, resolve_scan_concurrency};
use crate::rpc::{strip_hash_prefix, NeoRpcClient};
use crate::HttpTransport;

/// Identifier hygiene coercion: JS `asEventString` — non-strings become ''.
pub fn as_event_string(value: &Value) -> String {
    value.as_str().unwrap_or("").to_string()
}

/// Strict relayer `trimString` (type-preserving: non-strings → '').
pub fn trim_string(value: &Value) -> String {
    value.as_str().map(str::trim).unwrap_or("").to_string()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Encoding {
    /// Decode ByteStrings as hex (legacy sniffer only).
    Hex,
    /// Decode ByteStrings as base64 — Neo JSON-RPC and n3index both emit
    /// base64, so every in-repo caller passes this.
    Base64,
    /// Last-resort legacy sniffing: base64 payloads made entirely of hex
    /// characters ('abcd') would otherwise be mis-decoded as hex.
    Auto,
}

fn display_byte_string(mut bytes: Vec<u8>) -> String {
    // Only a non-printable 20-byte value is displayed as a reversed script
    // hash. All bytes in the printable range are also valid UTF-8.
    if bytes.len() == 20
        && !bytes
            .iter()
            .all(|b| matches!(b, 0x09 | 0x0a | 0x0d | 0x20..=0x7e))
    {
        bytes.reverse();
        return format!("0x{}", hex(&bytes));
    }
    String::from_utf8(bytes)
        .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned())
}

fn raw_byte_string_base64(item: Option<&Value>) -> Result<Vec<u8>, String> {
    let object = item
        .and_then(Value::as_object)
        .ok_or_else(|| "Neo N3 request payload stack item is missing".to_string())?;
    let item_type = object
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_lowercase();
    if item_type != "bytestring" && item_type != "bytearray" {
        return Err("Neo N3 request payload must be a ByteString".to_string());
    }
    let raw = object
        .get("value")
        .and_then(Value::as_str)
        .ok_or_else(|| "Neo N3 request payload ByteString value is missing".to_string())?
        .trim();
    if raw.is_empty() {
        return Ok(Vec::new());
    }
    let bytes = neo_os_core::base64::decode_lenient(raw);
    if neo_os_core::base64::encode_standard(&bytes) != raw {
        return Err("Neo N3 request payload ByteString is not canonical base64".to_string());
    }
    Ok(bytes)
}

fn attach_raw_payload(event: &mut NeoN3Event, item: Option<&Value>) -> Result<(), String> {
    let bytes = raw_byte_string_base64(item)?;
    event.payload_hex = if bytes.is_empty() {
        "0x".to_string()
    } else {
        hex(&bytes)
    };
    Ok(())
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 15) as usize] as char);
    }
    out
}

fn hex_bytes(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap_or(0))
        .collect()
}

/// Decode a Neo VM stack/notification item into the plain JSON shape the
/// fulfillment pipeline consumes. `encoding` pins how ByteString values are
/// encoded by the source (both Neo JSON-RPC and n3index emit base64).
pub fn decode_neo_item(item: &Value, encoding: Encoding) -> Value {
    let Some(object) = item.as_object() else {
        return Value::Null;
    };
    let item_type = object
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_lowercase();
    let value = object.get("value").unwrap_or(&Value::Null);
    match item_type.as_str() {
        "integer" => Value::String(match value {
            Value::Null => "0".to_string(),
            other => js_value_to_string(other),
        }),
        "string" | "hash160" | "hash256" => Value::String(match value {
            Value::Null => String::new(),
            other => js_value_to_string(other),
        }),
        "boolean" => Value::Bool(value.as_bool().unwrap_or(false)),
        "bytestring" | "bytearray" => {
            let raw = value.as_str().unwrap_or("").trim();
            if raw.is_empty() {
                return Value::String(String::new());
            }
            let looks_hex = raw.bytes().all(|b| b.is_ascii_hexdigit()) && raw.len() % 2 == 0;
            if encoding == Encoding::Hex || (encoding != Encoding::Base64 && looks_hex) {
                if looks_hex {
                    Value::String(display_byte_string(hex_bytes(raw)))
                } else {
                    Value::String(raw.to_string())
                }
            } else {
                Value::String(display_byte_string(neo_os_core::base64::decode_lenient(
                    raw,
                )))
            }
        }
        "array" | "struct" => Value::Array(
            value
                .as_array()
                .map(|entries| {
                    entries
                        .iter()
                        .map(|entry| decode_neo_item(entry, encoding))
                        .collect()
                })
                .unwrap_or_default(),
        ),
        _ => value.clone(),
    }
}

/// JS `String(value)` for the primitive shapes the stack carries.
fn js_value_to_string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => {
            if let Some(integer) = number.as_i64() {
                integer.to_string()
            } else if let Some(integer) = number.as_u64() {
                integer.to_string()
            } else {
                number
                    .as_f64()
                    .map(neo_os_core::js_number::json_number_to_string)
                    .unwrap_or_default()
            }
        }
        _ => String::new(),
    }
}

/// The internal event shape the fulfillment pipeline consumes (the JS object
/// literal in buildNeoN3EventFromNotificationState / FromRequestRecord).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NeoN3Event {
    pub request_id: String,
    pub request_type: String,
    pub app_id: String,
    pub module_id: String,
    pub operation: String,
    pub requester: String,
    pub callback_contract: String,
    pub callback_method: String,
    pub payload_text: String,
    /// Lowercase hex of the exact on-chain payload bytes.
    pub payload_hex: String,
    pub created_at_ms: i64,
    pub fulfilled_at_ms: i64,
    pub block_number: i64,
    pub tx_hash: String,
    pub log_index: i64,
}

pub const LEGACY_CALLBACK_METHOD: &str = "onOracleResult";

/// Event names emitted by the oracle request entry points: the current kernel
/// contract emits `MiniAppRequestQueued`; legacy oracle contracts emit
/// `OracleRequested`. The relayer accepts both so one scan works against
/// either deployment.
pub fn is_request_event_name(event_name: &str) -> bool {
    event_name == "MiniAppRequestQueued" || event_name == "OracleRequested"
}

/// buildNeoN3EventFromNotificationState. Returns None when the event name is
/// unknown or the operation/requestType is empty.
pub fn build_event_from_notification_state(
    event_name: &str,
    decoded_state: &[Value],
    block_number: i64,
    tx_hash: &str,
    log_index: Option<i64>,
) -> Option<NeoN3Event> {
    let string_at = |index: usize| -> String {
        decoded_state
            .get(index)
            .map(as_event_string)
            .unwrap_or_default()
    };
    if event_name == "MiniAppRequestQueued" {
        // [requestId, appId, moduleId, operation, requester, sponsor, payload]
        let operation = string_at(3);
        if operation.is_empty() {
            return None;
        }
        return Some(NeoN3Event {
            request_id: if !decoded_state.is_empty() {
                string_at(0)
            } else {
                "0".to_string()
            },
            request_type: operation.clone(),
            app_id: string_at(1),
            module_id: string_at(2),
            operation,
            requester: string_at(4),
            callback_contract: String::new(),
            callback_method: LEGACY_CALLBACK_METHOD.to_string(),
            payload_text: string_at(6),
            payload_hex: String::new(),
            created_at_ms: 0,
            fulfilled_at_ms: 0,
            block_number,
            tx_hash: tx_hash.to_string(),
            log_index: log_index.unwrap_or(0),
        });
    }
    if event_name == "OracleRequested" {
        // [requestId, requestType, requester, callbackContract, callbackMethod, payload]
        let request_type = string_at(1);
        if request_type.is_empty() {
            return None;
        }
        return Some(NeoN3Event {
            request_id: if !decoded_state.is_empty() {
                string_at(0)
            } else {
                "0".to_string()
            },
            request_type: request_type.clone(),
            requester: string_at(2),
            callback_contract: string_at(3),
            callback_method: string_at(4),
            payload_text: string_at(5),
            payload_hex: String::new(),
            app_id: String::new(),
            module_id: String::new(),
            operation: String::new(),
            created_at_ms: 0,
            fulfilled_at_ms: 0,
            block_number,
            tx_hash: tx_hash.to_string(),
            log_index: log_index.unwrap_or(0),
        });
    }
    None
}

/// buildNeoN3EventFromRequestRecord: a `getRequest` record. Already-settled
/// records (fulfilledAt set, or an outcome present) return None — the relayer
/// only fulfills unsettled requests.
pub fn build_event_from_request_record(decoded: &[Value], request_id: &str) -> Option<NeoN3Event> {
    let as_string =
        |index: usize| -> String { decoded.get(index).map(as_event_string).unwrap_or_default() };
    let trim = |index: usize| -> String { decoded.get(index).map(trim_string).unwrap_or_default() };
    if decoded.len() >= 14 {
        let operation = as_string(3);
        if operation.is_empty() {
            return None;
        }
        // JS destructure: [0]=requestId, 1=appId, 2=moduleId, 3=operation,
        // 4=payloadText, 5=requester, [6 skipped], 7=callbackContract,
        // [8 skipped], 9=createdAtMs, 10=fulfilledAtMs, [11 skipped],
        // 12=resultText, 13=errorText.
        let already_settled = !trim(10).is_empty() && trim(10) != "0";
        let has_outcome = !trim(12).is_empty() || !trim(13).is_empty();
        if already_settled || has_outcome {
            return None;
        }
        let created_at_ms: i64 = trim(9).parse().unwrap_or(0);
        let fulfilled_at_ms: i64 = trim(10).parse().unwrap_or(0);
        return Some(NeoN3Event {
            request_id: {
                let first = as_string(0);
                if first.is_empty() {
                    request_id.to_string()
                } else {
                    first
                }
            },
            request_type: operation.clone(),
            app_id: as_string(1),
            module_id: as_string(2),
            operation,
            requester: as_string(5),
            callback_contract: as_string(7),
            callback_method: LEGACY_CALLBACK_METHOD.to_string(),
            payload_text: as_string(4),
            payload_hex: String::new(),
            created_at_ms,
            fulfilled_at_ms,
            block_number: created_at_ms,
            tx_hash: String::new(),
            log_index: 0,
        });
    }
    if decoded.len() >= 12 {
        let request_type = as_string(1);
        if request_type.is_empty() {
            return None;
        }
        let already_settled = !trim(8).is_empty() && trim(8) != "0";
        let has_outcome = !trim(10).is_empty() || !trim(11).is_empty();
        if already_settled || has_outcome {
            return None;
        }
        let created_at_ms: i64 = trim(7).parse().unwrap_or(0);
        let fulfilled_at_ms: i64 = trim(8).parse().unwrap_or(0);
        return Some(NeoN3Event {
            request_id: {
                let first = as_string(0);
                if first.is_empty() {
                    request_id.to_string()
                } else {
                    first
                }
            },
            request_type: request_type.clone(),
            requester: as_string(5),
            callback_contract: as_string(3),
            callback_method: as_string(4),
            payload_text: as_string(2),
            payload_hex: String::new(),
            app_id: String::new(),
            module_id: String::new(),
            operation: String::new(),
            created_at_ms,
            fulfilled_at_ms,
            block_number: created_at_ms,
            tx_hash: String::new(),
            log_index: 0,
        });
    }
    None
}

/// scanNeoN3OracleRequestBlock: one block's oracle-request notifications, in
/// in-block order (tx order → execution order → notification index). The
/// per-tx getapplicationlog reads run under a bounded concurrency of 4 with
/// order-preserving slots, so the slice matches the sequential scan exactly.
pub fn scan_oracle_request_block<T: HttpTransport>(
    client: &NeoRpcClient<T>,
    height: u32,
    target_contract: &str,
) -> Result<Vec<NeoN3Event>, String> {
    let tx_hashes = client
        .call_with("getblock", serde_json::json!([height, 1]), |block| {
            if let Some(index) = block.get("index") {
                if index.as_u64() != Some(u64::from(height)) {
                    return Err("wrong block height".into());
                }
            }
            block
                .get("tx")
                .and_then(Value::as_array)
                .ok_or("missing block transaction list")?
                .iter()
                .map(|transaction| {
                    transaction
                        .get("txid")
                        .or_else(|| transaction.get("hash"))
                        .and_then(Value::as_str)
                        .filter(|hash| !hash.trim().is_empty())
                        .map(str::to_owned)
                        .ok_or_else(|| "missing transaction hash".to_string())
                })
                .collect::<Result<Vec<_>, _>>()
        })
        .map_err(|error| error.to_string())?;

    // Keep only matching events in the ordered slots. Large VM stacks and
    // unrelated notifications die with each worker's current transaction.
    let target = strip_hash_prefix(target_contract);
    let per_tx = map_with_concurrency(&tx_hashes, 4, |tx_hash| {
        client
            .get_application_log_with(tx_hash, |log| {
                scan_transaction_log(&log, height, tx_hash, target)
            })
            .map_err(|error| error.to_string())
    })?;
    Ok(per_tx.into_iter().flatten().collect())
}

fn scan_transaction_log(
    app_log: &Value,
    height: u32,
    tx_hash: &str,
    target: &str,
) -> Result<Vec<NeoN3Event>, String> {
    let mut events = Vec::new();
    let executions = app_log
        .get("executions")
        .and_then(Value::as_array)
        .filter(|items| !items.is_empty())
        .ok_or("missing transaction executions")?;
    for execution in executions {
        let notifications = execution
            .get("notifications")
            .and_then(Value::as_array)
            .ok_or("missing execution notifications")?;
        for (notification_index, notification) in notifications.iter().enumerate() {
            let notification_contract = notification
                .get("contract")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .ok_or("missing notification contract")?;
            if !strip_hash_prefix(notification_contract).eq_ignore_ascii_case(target) {
                continue;
            }
            let event_name = notification
                .get("eventname")
                .and_then(Value::as_str)
                .ok_or("missing notification event name")?
                .trim();
            if !is_request_event_name(event_name) {
                continue;
            }
            let state = notification
                .pointer("/state/value")
                .and_then(Value::as_array)
                .ok_or("missing request notification state")?;
            let decoded_state: Vec<Value> = state
                .iter()
                .map(|entry| decode_neo_item(entry, Encoding::Base64))
                .collect();
            let mut event = build_event_from_notification_state(
                event_name,
                &decoded_state,
                height as i64,
                tx_hash,
                Some(notification_index as i64),
            )
            .ok_or("invalid request notification state")?;
            let payload_index = if event_name == "MiniAppRequestQueued" {
                6
            } else {
                5
            };
            attach_raw_payload(&mut event, state.get(payload_index))?;
            events.push(event);
        }
    }
    Ok(events)
}

/// scanNeoN3OracleRequests: a block window under bounded concurrency,
/// results in ascending height with in-block ordering preserved; any FAULT or
/// transport error fails the whole scan (the block cursor never advances past
/// an unscanned height). `target_contract` is the oracle contract hash
/// stripped and lower-cased by the orchestrator (config wiring lands in T04).
pub fn scan_oracle_requests<T: HttpTransport>(
    client: &NeoRpcClient<T>,
    target_contract: &str,
    from_block: u32,
    to_block: u32,
    concurrency: Option<usize>,
) -> Result<Vec<NeoN3Event>, String> {
    if from_block > to_block {
        return Ok(Vec::new());
    }
    let heights: Vec<u32> = (from_block..=to_block).collect();
    let per_block =
        map_with_concurrency(&heights, resolve_scan_concurrency(concurrency), |height| {
            scan_oracle_request_block(client, *height, target_contract)
        })?;
    Ok(per_block.into_iter().flatten().collect())
}

const INDEX_HEIGHTS: u32 = 200;
const INDEX_MAX_OFFSET: usize = 50_000;

// Fura returns "items 0-9/10". PostgREST can omit the unit, or use */0
// for an empty page. Never treat a count mismatch as a finished window.
fn notification_total(
    header: Option<&str>,
    offset: usize,
    length: usize,
    previous: Option<usize>,
) -> Result<Option<usize>, String> {
    let Some(header) = header else {
        return Ok(previous);
    };
    let range = header
        .trim()
        .strip_prefix("items ")
        .unwrap_or(header.trim());
    let invalid = || "n3index notification page range mismatch".to_string();
    let (page, total) = range.split_once('/').ok_or_else(invalid)?;
    let expected = if length == 0 {
        "*".to_owned()
    } else {
        format!("{}-{}", offset, offset + length - 1)
    };
    if page != expected {
        return Err(invalid());
    }
    if total == "*" {
        return Ok(previous);
    }
    let total = total.parse::<usize>().map_err(|_| invalid())?;
    if total < offset + length || previous.is_some_and(|old| old != total) {
        return Err("n3index notification count changed".into());
    }
    Ok(Some(total))
}

#[derive(serde::Deserialize)]
struct IndexedNotification {
    block_index: u32,
    txid: String,
    notification_index: u32,
    #[serde(default)]
    execution_index: u32,
    event_name: String,
    network: Option<String>,
    contract_hash: Option<String>,
    #[serde(default)]
    state_json: Value,
    #[serde(default)]
    raw_json: Value,
}

impl IndexedNotification {
    fn decode(&self) -> Result<NeoN3Event, String> {
        let state = self
            .state_json
            .get("value")
            .and_then(Value::as_array)
            .or_else(|| {
                self.raw_json
                    .pointer("/state/value")
                    .and_then(Value::as_array)
            })
            .ok_or("n3index invalid notification state")?;
        let decoded: Vec<_> = state
            .iter()
            .map(|item| decode_neo_item(item, Encoding::Base64))
            .collect();
        let name = self.event_name.trim();
        let mut event = build_event_from_notification_state(
            name,
            &decoded,
            self.block_index.into(),
            &self.txid,
            Some(self.notification_index.into()),
        )
        .ok_or("n3index invalid request notification")?;
        attach_raw_payload(
            &mut event,
            state.get(if name == "MiniAppRequestQueued" { 6 } else { 5 }),
        )?;
        Ok(event)
    }
}

/// Pin every page to a closed set of at most 200 heights, the Fura filter
/// limit. An incomplete page must fail the whole scan before cursor advance.
pub fn scan_oracle_requests_via_n3index<T: HttpTransport>(
    transport: &T,
    indexer_url: &str,
    network: &str,
    oracle_contract: &str,
    from_block: u32,
    to_block: u32,
    max_results: usize,
) -> Result<Vec<NeoN3Event>, String> {
    if from_block > to_block {
        return Ok(Vec::new());
    }
    let limit = max_results.clamp(500, 1000);
    let mut base = url::Url::parse(&format!(
        "{}/contract_notifications",
        indexer_url.trim_end_matches('/')
    ))
    .map_err(|_| "n3index invalid indexer URL")?;
    base.query_pairs_mut()
        .append_pair("network", &format!("eq.{network}"))
        .append_pair("contract_hash", &format!("eq.{oracle_contract}"))
        .append_pair("event_name", "in.(MiniAppRequestQueued,OracleRequested)")
        .append_pair(
            "order",
            "block_index.desc,txid.desc,execution_index.asc,notification_index.asc",
        )
        .append_pair("limit", &limit.to_string());
    let target = strip0x_lowercase(oracle_contract);
    let mut events = Vec::new();
    for first in (from_block..=to_block).step_by(INDEX_HEIGHTS as usize) {
        let last = first.saturating_add(INDEX_HEIGHTS - 1).min(to_block);
        let indexes = (first..=last)
            .map(|h| h.to_string())
            .collect::<Vec<_>>()
            .join(",");
        let mut window = base.clone();
        window
            .query_pairs_mut()
            .append_pair("block_index", &format!("in.({indexes})"));
        let mut offset = 0_usize;
        let mut total = None;
        let mut seen = std::collections::HashSet::new();
        loop {
            if offset > INDEX_MAX_OFFSET {
                return Err("n3index notification offset exceeded".into());
            }
            let mut page = window.clone();
            page.query_pairs_mut()
                .append_pair("offset", &offset.to_string());
            let (status, body, range) = transport.get_counted_page(page.as_str())?;
            if !matches!(status, 200 | 206) {
                return Err(format!("n3index oracle request scan failed: {status}"));
            }
            let rows: Vec<IndexedNotification> = serde_json::from_str(&body)
                .map_err(|err| format!("n3index invalid notification JSON: {err}"))?;
            let length = rows.len();
            if length > limit {
                return Err("n3index oversized notification page".into());
            }
            total = notification_total(range.as_deref(), offset, length, total)?;
            for row in rows {
                if !(first..=last).contains(&row.block_index)
                    || row.txid.trim().is_empty()
                    || row.network.as_deref().is_some_and(|net| net != network)
                    || row
                        .contract_hash
                        .as_deref()
                        .is_some_and(|hash| strip0x_lowercase(hash) != target)
                {
                    return Err("n3index unexpected notification identity".into());
                }
                let event = row.decode()?;
                if !seen.insert((row.txid, row.execution_index, row.notification_index)) {
                    return Err("n3index duplicate notification".into());
                }
                events.push(event);
            }
            offset += length;
            if total.map_or(length < limit, |count| offset == count) {
                // A legacy capped prefix at 2,000 without a total is ambiguous.
                if total.is_none() && offset == 2000 {
                    return Err("n3index unverified notification count".into());
                }
                break;
            }
            if length == 0 {
                return Err("n3index incomplete notification page".into());
            }
        }
    }
    events.sort_by_key(|event| (event.block_number, event.log_index));
    Ok(events)
}

/// scanNeoN3OracleRequestsById: per-id `getRequest` lookups under bounded
/// concurrency, results in ascending id.
pub fn scan_oracle_requests_by_id<T: HttpTransport>(
    client: &NeoRpcClient<T>,
    oracle_contract: &str,
    from_request_id: u64,
    to_request_id: u64,
    concurrency: Option<usize>,
) -> Result<Vec<NeoN3Event>, String> {
    if from_request_id > to_request_id {
        return Ok(Vec::new());
    }
    let ids: Vec<u64> = (from_request_id..=to_request_id).collect();
    let events = map_with_concurrency(&ids, resolve_scan_concurrency(concurrency), |request_id| {
        let result = client
            .invoke_function(
                oracle_contract,
                "getRequest",
                serde_json::json!([{ "type": "Integer", "value": request_id.to_string() }]),
            )
            .map_err(|error| error.to_string())?;
        if result
            .get("state")
            .and_then(Value::as_str)
            .map(|state| state.to_uppercase() == "FAULT")
            .unwrap_or(false)
        {
            let exception = result
                .get("exception")
                .and_then(Value::as_str)
                .unwrap_or("");
            return Err(if exception.is_empty() {
                format!("Neo N3 getRequest faulted for request {request_id}")
            } else {
                exception.to_string()
            });
        }
        let Some(first) = result
            .get("stack")
            .and_then(Value::as_array)
            .and_then(|s| s.first())
        else {
            return Ok(None);
        };
        let decoded = decode_neo_item(first, Encoding::Base64);
        let Some(decoded_array) = decoded.as_array() else {
            return Ok(None);
        };
        let mut event = build_event_from_request_record(decoded_array, &request_id.to_string());
        if let Some(event) = event.as_mut() {
            let raw_fields = first.get("value").and_then(Value::as_array);
            let payload_index = if decoded_array.len() >= 14 { 4 } else { 2 };
            attach_raw_payload(
                event,
                raw_fields.and_then(|fields| fields.get(payload_index)),
            )?;
        }
        Ok(event)
    })?;
    Ok(events.into_iter().flatten().collect())
}

/// getNeoN3LatestRequestId: the kernel's TotalRequests counter.
pub fn get_latest_request_id<T: HttpTransport>(
    client: &NeoRpcClient<T>,
    oracle_contract: &str,
) -> Result<u64, String> {
    let result = client
        .invoke_function(oracle_contract, "getTotalRequests", serde_json::json!([]))
        .map_err(|error| error.to_string())?;
    if result
        .get("state")
        .and_then(Value::as_str)
        .map(|state| state.to_uppercase() == "FAULT")
        .unwrap_or(false)
    {
        let exception = result
            .get("exception")
            .and_then(Value::as_str)
            .unwrap_or("");
        return Err(if exception.is_empty() {
            "Neo N3 getTotalRequests faulted".to_string()
        } else {
            exception.to_string()
        });
    }
    let first = result
        .get("stack")
        .and_then(Value::as_array)
        .and_then(|s| s.first())
        .ok_or_else(|| "Neo N3 getTotalRequests returned an empty stack".to_string())?;
    let decoded = decode_neo_item(first, Encoding::Base64);
    let text = decoded
        .as_str()
        .ok_or_else(|| "Neo N3 getTotalRequests returned a non-string value".to_string())?;
    text.parse::<u64>()
        .map_err(|_| "Neo N3 getTotalRequests returned an invalid numeric value".to_string())
}

/// getNeoN3LatestBlock: `getblockcount - 1`.
pub fn get_latest_block<T: HttpTransport>(client: &NeoRpcClient<T>) -> Result<u32, String> {
    client
        .get_block_count()
        .map(|count| count.saturating_sub(1))
        .map_err(|error| error.to_string())
}

fn strip0x_lowercase(value: &str) -> String {
    strip_hash_prefix(value).to_lowercase()
}

/// encodeUtf8ByteArrayParamValue: UTF-8 → base64, for request payloads.
pub fn encode_utf8_byte_array_param_value(value: &str) -> String {
    use neo_os_core::base64::encode_standard;
    let raw = value.trim();
    if raw.is_empty() {
        return String::new();
    }
    encode_standard(raw.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_base64_bytestrings_and_nested_arrays() {
        // Non-printable, non-20-byte base64 bytes decode through the lossy
        // UTF-8 tail — byte-identical to JS Buffer.toString('utf8').
        let item = serde_json::json!({
            "type": "ByteArray",
            "value": "AAECAwQFBgcICQ=="
        });
        let expected = String::from_utf8_lossy(&[0, 1, 2, 3, 4, 5, 6, 7, 8, 9]).to_string();
        assert_eq!(
            decode_neo_item(&item, Encoding::Base64),
            serde_json::json!(expected)
        );

        // A 20-byte value becomes the reversed 0x-hash form.
        let item = serde_json::json!({
            "type": "ByteArray",
            "value": "51f6b2601c8ca3effb5fbb4988281523f96fdbae"
        });
        assert_eq!(
            decode_neo_item(&item, Encoding::Hex),
            serde_json::json!("0xaedb6ff92315288849bb5ffbefa38c1c60b2f651")
        );
    }

    #[test]
    fn decodes_kernel_notification_state_into_the_event_shape() {
        let state = serde_json::json!([
            { "type": "Integer", "value": "42" },
            { "type": "String", "value": "demo.app" },
            { "type": "String", "value": "oracle.fetch" },
            { "type": "String", "value": "fetch" },
            { "type": "String", "value": "NbrXdur6FV9bx33ME1jxjoKyQMBLZCWtDL" },
            { "type": "String", "value": "NVVqfbA31We3H39aQvNAPoCvUwoNooXdL4" },
            { "type": "ByteArray", "value": "e30=" }
        ]);
        let decoded: Vec<Value> = state
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| decode_neo_item(entry, Encoding::Base64))
            .collect();
        let event = build_event_from_notification_state(
            "MiniAppRequestQueued",
            &decoded,
            100,
            "0xhash",
            Some(2),
        )
        .expect("kernel event");
        assert_eq!(event.request_id, "42");
        assert_eq!(event.request_type, "fetch");
        assert_eq!(event.app_id, "demo.app");
        assert_eq!(event.callback_method, "onOracleResult");
        assert_eq!(event.payload_text, "{}");
        assert_eq!(event.block_number, 100);
        assert_eq!(event.tx_hash, "0xhash");
        assert_eq!(event.log_index, 2);
    }

    #[test]
    fn rejects_unknown_event_names_and_empty_operations() {
        let state = serde_json::json!([1, 2, 3]);
        assert!(build_event_from_notification_state(
            "Unknown",
            state.as_array().unwrap(),
            1,
            "",
            None
        )
        .is_none());
        assert!(build_event_from_notification_state(
            "MiniAppRequestQueued",
            serde_json::json!([]).as_array().unwrap(),
            1,
            "",
            None
        )
        .is_none());
    }

    #[test]
    fn request_record_filters_already_settled_rows() {
        // ≥14-field kernel record with fulfilledAtMs set → filtered out.
        let record = serde_json::json!([
            "42",
            "demo.app",
            "oracle.fetch",
            "fetch",
            "{}",
            "NbrX",
            "0x0",
            "0xcallback",
            "onOracleResult",
            "1770000000000",
            "1770000000001",
            "0x0",
            "result",
            ""
        ]);
        assert!(build_event_from_request_record(record.as_array().unwrap(), "42").is_none());

        // Unsettled record passes through.
        let record = serde_json::json!([
            "42",
            "demo.app",
            "oracle.fetch",
            "fetch",
            "{}",
            "NbrX",
            "0x0",
            "0xcallback",
            "onOracleResult",
            "1770000000000",
            "0",
            "0x0",
            "",
            ""
        ]);
        let event =
            build_event_from_request_record(record.as_array().unwrap(), "42").expect("unsettled");
        assert_eq!(event.request_id, "42");
        assert_eq!(event.operation, "fetch");
    }

    #[test]
    fn identifier_hygiene_keeps_whitespace_verbatim() {
        // A requestType with leading whitespace must NOT be trimmed — the
        // kernel hashes the on-chain bytes verbatim.
        let state = serde_json::json!([
            { "type": "Integer", "value": 7 },
            { "type": "String", "value": "demo.app" },
            { "type": "String", "value": "oracle.fetch" },
            { "type": "String", "value": " fetch" },
            { "type": "String", "value": "requester" },
            { "type": "String", "value": "sponsor" },
            { "type": "String", "value": "{}" }
        ]);
        let decoded: Vec<Value> = state
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| decode_neo_item(entry, Encoding::Base64))
            .collect();
        let event = build_event_from_notification_state(
            "MiniAppRequestQueued",
            &decoded,
            1,
            "0xtx",
            Some(0),
        )
        .expect("event");
        assert_eq!(event.request_type, " fetch");
        assert_eq!(event.operation, " fetch");
    }

    #[test]
    fn raw_payload_attachment_preserves_non_utf8_and_script_hash_display_bytes() {
        let event_for = |payload: Value| {
            let state = serde_json::json!([
                { "type": "Integer", "value": "7" },
                { "type": "String", "value": "demo.app" },
                { "type": "String", "value": "oracle.fetch" },
                { "type": "String", "value": "fetch" },
                { "type": "String", "value": "requester" },
                { "type": "String", "value": "sponsor" },
                payload
            ]);
            let decoded: Vec<Value> = state
                .as_array()
                .unwrap()
                .iter()
                .map(|entry| decode_neo_item(entry, Encoding::Base64))
                .collect();
            let mut event = build_event_from_notification_state(
                "MiniAppRequestQueued",
                &decoded,
                1,
                "0xtx",
                Some(0),
            )
            .expect("event");
            attach_raw_payload(&mut event, state.get(6)).expect("raw payload");
            event
        };

        let non_utf8 = event_for(serde_json::json!({"type":"ByteString","value":"/w=="}));
        assert_eq!(non_utf8.payload_text, "\u{fffd}");
        assert_eq!(non_utf8.payload_hex, "ff");

        let raw: Vec<u8> = (1u8..=20).collect();
        let encoded = neo_os_core::base64::encode_standard(&raw);
        let hashed = event_for(serde_json::json!({"type":"ByteString","value":encoded}));
        let mut reversed = raw.clone();
        reversed.reverse();
        assert_eq!(hashed.payload_text, format!("0x{}", hex(&reversed)));
        assert_eq!(hashed.payload_hex, hex(&raw));

        let empty = event_for(serde_json::json!({"type":"ByteString","value":""}));
        assert_eq!(empty.payload_text, "");
        assert_eq!(empty.payload_hex, "0x");

        let wrong_type = serde_json::json!({"type":"String","value":"/w=="});
        for invalid in [None, Some(&wrong_type)] {
            let error = attach_raw_payload(&mut empty.clone(), invalid).expect_err("invalid raw");
            assert!(error.contains("payload"));
        }
        let noncanonical = serde_json::json!({"type":"ByteString","value":"/w"});
        assert!(attach_raw_payload(&mut empty.clone(), Some(&noncanonical)).is_err());
    }

    #[test]
    fn raw_hex_and_byte_string_display_match_both_notification_encodings() {
        let all: Vec<u8> = (0..=u8::MAX).collect();
        assert_eq!(hex(&all), hex::encode(&all));
        for raw in [
            &all[..],
            &all[..19],
            &all[..20],
            &all[..21],
            b"\t123456789abcdefg\r\n~",
            "東京".as_bytes(),
            b"\xff\xfe\xfd",
        ] {
            let expected = if raw == &all[..20] {
                "0x131211100f0e0d0c0b0a09080706050403020100".to_owned()
            } else {
                String::from_utf8_lossy(raw).into_owned()
            };
            for (encoding, value) in [
                (Encoding::Base64, neo_os_core::base64::encode_standard(raw)),
                (Encoding::Hex, hex::encode(raw)),
            ] {
                let item = serde_json::json!({"type":"ByteString","value":value});
                assert_eq!(decode_neo_item(&item, encoding), expected);
            }
        }
    }

    #[test]
    fn utf8_param_encoder_matches_the_js() {
        assert_eq!(encode_utf8_byte_array_param_value("{}"), "e30=");
        assert_eq!(encode_utf8_byte_array_param_value(""), "");
    }

    /// The configured oracle contract is a 20-byte script hash, and every
    /// documented configuration writes it with an `0x` prefix, while the RPC
    /// notification's `contract` field is normalized to bare lowercase hex
    /// before it is compared. A scan must match on the 20 bytes, never on the
    /// spelling of the configured value.
    #[test]
    fn a_request_notification_is_found_whatever_the_hash_prefix() {
        const HASH: &str = "5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a";

        struct Reply;
        impl crate::HttpTransport for Reply {
            fn post(&self, _url: &str, body: &str) -> Result<(u16, String), String> {
                let request: Value = serde_json::from_str(body).map_err(|e| e.to_string())?;
                let result = match request["method"].as_str().unwrap_or_default() {
                    "getblock" => {
                        serde_json::json!({ "tx": [{ "txid": format!("0x{}", "ab".repeat(32)) }] })
                    }
                    "getapplicationlog" => serde_json::json!({
                        "executions": [{
                            "notifications": [{
                                "contract": format!("0x{HASH}"),
                                "eventname": "MiniAppRequestQueued",
                                "state": { "value": [
                                    {"type":"Integer","value":"7"},
                                    {"type":"String","value":"cu88.private"},
                                    {"type":"String","value":"compute.run"},
                                    {"type":"String","value":"compute_hash"},
                                    {"type":"String","value":"NbrXdur6FV9bx33ME1jxjoKyQMBLZCWtDL"},
                                    {"type":"String","value":"NVVqfbA31We3H39aQvNAPoCvUwoNooXdL4"},
                                    {"type":"ByteArray","value":"e30="}
                                ]}
                            }]
                        }]
                    }),
                    other => return Err(format!("unexpected method {other}")),
                };
                Ok((
                    200,
                    serde_json::json!({"jsonrpc":"2.0","id":1,"result":result}).to_string(),
                ))
            }
            fn get(&self, _url: &str) -> Result<(u16, String), String> {
                unreachable!("the block scan never performs a GET")
            }
            fn post_local(&self, url: &str, body: &str) -> Result<(u16, String), String> {
                self.post(url, body)
            }
        }

        let client = NeoRpcClient::new_local(
            Reply,
            vec!["http://127.0.0.1:23456".to_string()],
            "test",
            894710606,
        )
        .unwrap();
        for target in [
            format!("0x{HASH}"),
            HASH.to_string(),
            format!("0x{}", HASH.to_uppercase()),
        ] {
            let events = scan_oracle_request_block(&client, 1, &target)
                .unwrap_or_else(|error| panic!("scan refused target {target}: {error}"));
            assert_eq!(
                events.len(),
                1,
                "target spelling {target} must match the kernel"
            );
            assert_eq!(events[0].request_id, "7");
            assert_eq!(events[0].app_id, "cu88.private");
        }
        let other =
            scan_oracle_request_block(&client, 1, &format!("0x{}", "11".repeat(20))).unwrap();
        assert!(other.is_empty(), "a different contract must not match");
    }
}
