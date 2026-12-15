use super::*;
use neo_os_compute::circuit_breaker::CircuitBreaker;

#[test]
fn provider_state_is_current_scoped_and_independent_from_the_response() {
    let main = Mutex::new(ProviderRuntime::default());
    let test = Mutex::new(ProviderRuntime::default());
    let mut breaker = CircuitBreaker::new("spot")
        .with_failure_threshold(1)
        .with_reset_timeout_ms(1_300);
    breaker.record_failure(8_700);
    let failed = breaker.get_state();
    main.lock().unwrap().breakers.insert("spot".into(), breaker);

    let first = snapshot(&main, 9_999).unwrap();
    assert_eq!(
        first,
        json!({"status":"ok","providers":{"spot":failed},"timestamp":9})
    );
    assert_eq!(first["providers"]["spot"]["state"], "open");
    assert_eq!(snapshot(&test, 9_999).unwrap()["providers"], json!({}));

    {
        let mut runtime = main.lock().unwrap();
        let spot = runtime.breakers.get_mut("spot").unwrap();
        assert!(spot.allow(10_000));
        spot.record_success();
    }
    let next = snapshot(&main, 10_000).unwrap();
    assert_eq!(next["timestamp"], 10);
    assert_eq!(next["providers"]["spot"]["state"], "closed");
    assert_eq!(next["providers"]["spot"]["successes"], 1);
    assert_eq!(first["providers"]["spot"]["state"], "open");
}

#[test]
fn unavailable_state_is_distinct_from_no_provider_history() {
    let runtime = Mutex::new(ProviderRuntime::default());
    let guard = runtime.lock().unwrap();
    assert!(snapshot(&runtime, 1_000).is_none());
    drop(guard);
    assert_eq!(snapshot(&runtime, 1_000).unwrap()["providers"], json!({}));
}
