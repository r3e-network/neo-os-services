//! Optional status for synchronous compute. The result lives only in the
//! original response. A history belongs to one host state, not to the service
//! database or the control plane. No payload, result or error is retained.

use http::HeaderMap;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::{
    auth::extract_request_token, compute_execute::resolve_payload_network, http_error,
    routes::valid_job_id, state::AppState, DispatchOutcome, RuntimeError,
};

pub(crate) const SCOPE_HEADER: &str = "x-morpheus-job-scope";
const RETENTION: Duration = Duration::from_secs(900);
const MAX_TOTAL: usize = 256;
const MAX_PER_SCOPE: usize = 32;
type Scope = [u8; 32];

/// Called only after authentication. The token alone is often shared across
/// users. Never store either credential or derive a scope from a query string.
fn namespace(
    state: &AppState,
    headers: &HeaderMap,
    url: &url::Url,
    payload: &Value,
) -> Result<Scope, RuntimeError> {
    let mut scopes = headers.get_all(SCOPE_HEADER).iter();
    let raw = scopes.next().and_then(|s| s.to_str().ok()).unwrap_or("");
    if scopes.next().is_some() || raw.len() != 64 || !raw.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(http_error(
            400,
            "X-Morpheus-Job-Scope requires 64 hex digits",
        ));
    }
    let network = resolve_payload_network(state, payload)?;
    let mut networks = headers.get_all("x-morpheus-network").iter();
    let header = networks.next().map(|h| h.to_str().unwrap_or(""));
    let prefix = url.path().split('/').nth(1).filter(|s| *s != "compute");
    let conflicts = |v: &str| !v.trim().eq_ignore_ascii_case(&network);
    if networks.next().is_some()
        || header.is_some_and(conflicts)
        || prefix.is_some_and(conflicts)
        || url.query_pairs().any(|(k, v)| {
            matches!(
                k.as_ref(),
                "network" | "morpheus_network" | "runtime_network" | "environment"
            ) && conflicts(&v)
        })
    {
        return Err(http_error(400, "compute tracking network mismatch"));
    }
    let mut hash = Sha256::new();
    for value in [
        network,
        extract_request_token(headers),
        raw.to_ascii_lowercase(),
    ] {
        hash.update(value.as_bytes());
        hash.update([0]);
    }
    Ok(hash.finalize().into())
}

struct Job {
    id: String,
    scope: Scope,
    started: Instant,
    started_ms: u64,
    finished: OnceLock<(bool, Instant)>,
}

impl Job {
    fn summary(&self) -> Value {
        let (status, finished_ms) = match self.finished.get() {
            Some((ok, at)) => (
                if *ok { "completed" } else { "failed" },
                Some(
                    self.started_ms
                        .saturating_add(at.duration_since(self.started).as_millis() as u64),
                ),
            ),
            None => ("running", None),
        };
        json!({"id":self.id,"status":status,"started_at_ms":self.started_ms,"finished_at_ms":finished_ms})
    }
}

// Only the admitted execution owns this guard. Unwinding cannot leave a
// permanent "running" row. No history lock is held during computation.
struct Execution(Arc<Job>);
impl Execution {
    fn finish(self, succeeded: bool, at: Instant) {
        let _ = self.0.finished.set((succeeded, at));
    }
}
impl Drop for Execution {
    fn drop(&mut self) {
        let _ = self.0.finished.set((false, Instant::now()));
    }
}

#[derive(Default)]
pub struct History(Mutex<Vec<Arc<Job>>>);

impl History {
    fn entries(
        &self,
        now: Instant,
    ) -> Result<std::sync::MutexGuard<'_, Vec<Arc<Job>>>, RuntimeError> {
        let mut entries = self
            .0
            .lock()
            .map_err(|_| http_error(503, "compute history unavailable"))?;
        entries.retain(|j| {
            j.finished
                .get()
                .is_none_or(|(_, end)| now.saturating_duration_since(*end) < RETENTION)
        });
        Ok(entries)
    }

    fn reserve(
        &self,
        scope: Scope,
        id: &str,
        now: Instant,
        started_ms: u64,
    ) -> Result<Execution, RuntimeError> {
        if !valid_job_id(id) {
            return Err(http_error(400, "tracking requires a valid request_id"));
        }
        let mut entries = self.entries(now)?;
        let mut size = 0;
        for job in entries.iter().filter(|job| job.scope == scope) {
            if job.id == id {
                return Err(http_error(409, "compute request_id already tracked"));
            }
            size += 1;
        }
        let full = size >= MAX_PER_SCOPE;
        if full || entries.len() >= MAX_TOTAL {
            let oldest = entries
                .iter()
                .position(|j| (!full || j.scope == scope) && j.finished.get().is_some())
                .ok_or_else(|| http_error(503, "compute history busy"))?;
            entries.remove(oldest);
        }
        let job = Arc::new(Job {
            id: id.to_owned(),
            scope,
            started: now,
            started_ms,
            finished: OnceLock::new(),
        });
        entries.push(Arc::clone(&job));
        Ok(Execution(job))
    }

    fn lookup(
        &self,
        scope: Scope,
        id: Option<&str>,
        now: Instant,
    ) -> Result<DispatchOutcome, RuntimeError> {
        let jobs: Vec<_> = self
            .entries(now)?
            .iter()
            .rev()
            .filter(|j| j.scope == scope && id.is_none_or(|s| j.id == s))
            .cloned()
            .collect();
        if let Some(id) = id {
            let Some(job) = jobs.first() else {
                return Ok(DispatchOutcome {
                    status: 404,
                    body: json!({"id":id,"status":"not_found","error":"compute job not found"}),
                });
            };
            let mut body = job.summary();
            body["mode"] = json!("morpheus-compute");
            body["result"] = Value::Null;
            return Ok(DispatchOutcome::ok(body));
        }
        let rows: Vec<_> = jobs.iter().map(|job| job.summary()).collect();
        Ok(DispatchOutcome::ok(
            json!({"jobs":rows,"mode":"morpheus-compute","retention_seconds":RETENTION.as_secs(),"limit":MAX_PER_SCOPE}),
        ))
    }
}

pub(crate) fn execute(
    state: &AppState,
    headers: &HeaderMap,
    url: &url::Url,
    payload: &Value,
) -> Result<Value, RuntimeError> {
    if !headers.contains_key(SCOPE_HEADER) {
        return crate::compute_execute::handle_compute_execute(state, payload);
    }
    let scope = namespace(state, headers, url, payload)?;
    let id = payload
        .get("request_id")
        .and_then(Value::as_str)
        .unwrap_or("");
    let execution =
        state
            .compute_jobs
            .reserve(scope, id, Instant::now(), state.oracle_io.now_ms())?;
    let result = crate::compute_execute::handle_compute_execute(state, payload);
    execution.finish(result.is_ok(), Instant::now());
    result
}

pub(crate) fn read(
    state: &AppState,
    headers: &HeaderMap,
    url: &url::Url,
    payload: &Value,
    id: Option<&str>,
) -> Result<DispatchOutcome, RuntimeError> {
    state
        .compute_jobs
        .lookup(namespace(state, headers, url, payload)?, id, Instant::now())
}

#[cfg(test)]
#[path = "../tests/unit/compute_jobs.rs"]
mod tests;
