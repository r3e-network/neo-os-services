use super::*;

#[test]
fn running_completed_failed_and_expiry_are_real_transitions() {
    let history = History::default();
    let now = Instant::now();
    let scope = [1; 32];
    let execution = history.reserve(scope, "job-1", now, 10).unwrap();
    let read = |at| history.lookup(scope, Some("job-1"), at).unwrap();
    assert_eq!(read(now).body["status"], "running");
    assert_eq!(
        history
            .reserve(scope, "job-1", now, 20)
            .err()
            .unwrap()
            .status,
        409
    );
    execution.finish(true, now + Duration::from_millis(25));
    let result = read(now + RETENTION);
    assert_eq!(result.body["status"], "completed");
    assert_eq!(result.body["finished_at_ms"], 35);
    assert!(result.body["result"].is_null());
    let expires = now + RETENTION + Duration::from_millis(25);
    assert_eq!(read(expires).status, 404);
    history
        .reserve(scope, "job-1", expires, 500)
        .unwrap()
        .finish(false, expires);
    assert_eq!(read(expires).body["status"], "failed");
}

#[test]
fn capacity_prefers_terminal_records_and_never_evicts_running_work() {
    let history = History::default();
    let now = Instant::now();
    let scope = [3; 32];
    let mut active = Vec::new();
    for i in 0..MAX_PER_SCOPE {
        active.push(history.reserve(scope, &format!("job-{i}"), now, 0).unwrap());
    }
    assert_eq!(
        history
            .reserve(scope, "overflow", now, 0)
            .err()
            .unwrap()
            .status,
        503
    );
    drop(active.remove(1));
    drop(history.reserve(scope, "retry", now, 0).unwrap());
    assert_eq!(
        history.lookup(scope, Some("job-1"), now).unwrap().status,
        404
    );
    let list = history.lookup(scope, None, now).unwrap().body;
    assert_eq!(list["jobs"].as_array().unwrap().len(), MAX_PER_SCOPE);
    assert_eq!(list["jobs"][0]["id"], "retry");
    for i in 0..MAX_TOTAL {
        drop(
            history
                .reserve([7 + i as u8 % 128; 32], &format!("key-{i}"), now, 0)
                .unwrap(),
        );
    }
    assert_eq!(history.entries(now).unwrap().len(), MAX_TOTAL);
    assert_eq!(
        history.lookup(scope, Some("job-0"), now).unwrap().body["status"],
        "running"
    );
}

#[test]
fn simultaneous_reservations_execute_once_and_drop_marks_an_unfinished_job_failed() {
    let history = History::default();
    let start = std::sync::Barrier::new(8);
    let scope = [6; 32];
    let admitted = std::thread::scope(|workers| {
        let handles: Vec<_> = (0..8)
            .map(|_| {
                workers.spawn(|| {
                    start.wait();
                    match history.reserve(scope, "shared", Instant::now(), 50) {
                        Ok(_guard) => 1,
                        Err(error) => {
                            assert_eq!(error.status, 409);
                            0
                        }
                    }
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().unwrap())
            .sum::<usize>()
    });
    assert_eq!(admitted, 1);
    assert_eq!(
        history
            .lookup(scope, Some("shared"), Instant::now())
            .unwrap()
            .body["status"],
        "failed"
    );
}
