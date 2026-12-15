//! Provider heartbeat for the current network. Mirrors the worker's
//! `handleOracleHeartbeat` using the breakers that serve real Oracle queries.

use std::sync::Mutex;

use neo_os_compute::oracle::providers::ProviderRuntime;
use serde_json::{json, Map, Value};

pub(crate) fn snapshot(runtime: &Mutex<ProviderRuntime>, now_ms: u64) -> Option<Value> {
    // An upstream fetch owns this lock for the entire provider request.
    // A probe must neither queue behind it nor report an empty healthy set.
    let state = runtime.try_lock().ok()?;
    let providers: Map<String, Value> = state
        .breakers
        .iter()
        .map(|(id, breaker)| (id.clone(), breaker.get_state()))
        .collect();
    drop(state);
    let mut response = json!({"status": "ok", "timestamp": now_ms / 1000});
    response["providers"] = Value::Object(providers);
    Some(response)
}

#[cfg(test)]
#[path = "../tests/unit/oracle_heartbeat.rs"]
mod tests;
