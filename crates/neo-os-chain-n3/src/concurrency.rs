//! Order-preserving bounded-concurrency map — the Rust port of shared utils'
//! `mapWithConcurrency`. Semantics that must not drift:
//! * results keep the INPUT order (slot-per-index),
//! * workers pull the next index only while no failure has been recorded,
//! * in-flight items run to completion after a failure (JS cannot cancel
//!   promises either), queued items are skipped,
//! * the returned error is the one from the LOWEST failing index (the JS
//!   `Promise.all` surfaces the first rejection in input order).
//!
//! The caller runs one lane, including when a block worker scans transactions.

use std::sync::Mutex;

pub fn map_with_concurrency<T, R, E, F>(items: &[T], limit: usize, worker: F) -> Result<Vec<R>, E>
where
    T: Sync,
    R: Send,
    E: Send,
    F: Fn(&T) -> Result<R, E> + Sync,
{
    if items.is_empty() {
        return Ok(Vec::new());
    }
    let width = limit.clamp(1, items.len());
    if width == 1 {
        return items.iter().map(worker).collect();
    }

    let results: Mutex<Vec<Option<R>>> = Mutex::new((0..items.len()).map(|_| None).collect());
    // Claim work and publish errors under one lock, without holding it during
    // the actual RPC. In-flight workers can still report a lower failed index.
    let queue = Mutex::new((0usize, None::<(usize, E)>));
    std::thread::scope(|scope| {
        let run = || loop {
            let index = {
                let mut guard = queue.lock().expect("queue lock");
                let (next, failure) = &mut *guard;
                if failure.is_some() || *next >= items.len() {
                    return;
                }
                let index = *next;
                *next += 1;
                index
            };
            match worker(&items[index]) {
                Ok(value) => {
                    results.lock().expect("results lock")[index] = Some(value);
                }
                Err(error) => {
                    let mut guard = queue.lock().expect("queue lock");
                    let (_, failure) = &mut *guard;
                    if failure.as_ref().is_none_or(|(prior, _)| index < *prior) {
                        *failure = Some((index, error));
                    }
                    return;
                }
            }
        };
        // Start the other lanes first. Running one lane here keeps the
        // same concurrency bound without parking a thread at every level.
        for _ in 1..width {
            scope.spawn(run);
        }
        run();
    });

    if let (_, Some((_, error))) = queue.into_inner().expect("queue lock") {
        return Err(error);
    }
    let slots = results.into_inner().expect("results lock");
    Ok(slots
        .into_iter()
        .map(|slot| slot.expect("no gaps after success"))
        .collect())
}

/// Bounded scan concurrency: a positive `config.concurrency` clamps to
/// [1, 8]; anything else falls back to 4 (shared utils' resolveScanConcurrency).
pub fn resolve_scan_concurrency(configured: Option<usize>) -> usize {
    match configured {
        Some(value) if value > 0 => value.min(8),
        _ => 4,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn preserves_input_order_under_concurrency() {
        let items: Vec<u32> = (0..50).collect();
        // Reverse-sleep ordering tricks: later items finish first, but slots
        // keep input order. (Deterministic: no sleeping, just slot mapping.)
        let out = map_with_concurrency(&items, 8, |value| Ok::<_, String>(value * 2))
            .expect("all succeed");
        assert_eq!(out, items.iter().map(|v| v * 2).collect::<Vec<_>>());
    }

    #[test]
    fn returns_the_lowest_index_error_and_skips_queued_items() {
        let items: Vec<u32> = (0..100).collect();
        let started = AtomicUsize::new(0);
        let error = map_with_concurrency(&items, 1, |value| {
            started.fetch_add(1, Ordering::SeqCst);
            if *value == 3 {
                Err(format!("boom at {value}"))
            } else {
                Ok(*value)
            }
        })
        .expect_err("item 3 fails");
        assert_eq!(error, "boom at 3");
        // Concurrency 1 + skip-after-failure: exactly items 0..=3 started.
        assert_eq!(started.load(Ordering::SeqCst), 4);
    }

    #[test]
    fn failure_reports_lowest_input_index_even_if_that_worker_finishes_later() {
        let started = std::sync::Barrier::new(2);
        let error = map_with_concurrency(&[0, 1], 2, |&index| {
            started.wait();
            if index == 0 {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            Err::<(), _>(index)
        });
        assert_eq!(error, Err(0));
    }

    #[test]
    fn resolve_scan_concurrency_clamps_to_one_through_eight() {
        assert_eq!(resolve_scan_concurrency(None), 4);
        assert_eq!(resolve_scan_concurrency(Some(0)), 4);
        assert_eq!(resolve_scan_concurrency(Some(2)), 2);
        assert_eq!(resolve_scan_concurrency(Some(99)), 8);
    }

    #[test]
    fn serial_work_needs_no_extra_worker_thread() {
        let caller = std::thread::current().id();
        for (items, width) in [(vec![1], 4), (vec![1, 2], 1)] {
            let output = map_with_concurrency(&items, width, |value| {
                assert_eq!(std::thread::current().id(), caller);
                Ok::<_, ()>(*value)
            })
            .unwrap();
            assert_eq!(output, items);
        }
    }

    #[test]
    fn nested_scans_reuse_callers_without_losing_parallelism() {
        // Two blocks, each with two transactions. Force every lane to be
        // active together so no fast worker can consume its sibling's work.
        let caller = std::thread::current().id();
        let active = std::sync::Barrier::new(4);
        let blocks = map_with_concurrency(&[0, 1], 2, |_| {
            let block_thread = std::thread::current().id();
            let tx_threads = map_with_concurrency(&[0, 1], 4, |_| {
                active.wait();
                Ok::<_, ()>(std::thread::current().id())
            })?;
            Ok::<_, ()>((block_thread, tx_threads))
        })
        .unwrap();
        assert!(blocks.iter().any(|(thread, _)| *thread == caller));
        for (thread, tx_threads) in blocks {
            assert!(tx_threads.contains(&thread));
        }
    }

    #[test]
    fn empty_input_short_circuits() {
        let items: Vec<u32> = Vec::new();
        let out: Vec<u32> = map_with_concurrency(&items, 4, |_| Err::<u32, _>("never".to_string()))
            .expect("empty input never fails");
        assert!(out.is_empty());
    }
}
