use neo_os_games::{
    abi::{OpMeta, OpOutcome},
    sheep,
};
use serde_json::{json, Value};
use std::{hint::black_box, time::Instant};

fn operations(difficulty: u8) -> Vec<Value> {
    let start = [16, 24, 30][difficulty as usize];
    vec![
        json!({"type":"pick","cardId":start}),
        json!({"type":"pick","cardId":start+1}),
        json!({"type":"pick","cardId":start+2}),
        json!({"type":"remove3"}),
        json!({"type":"pick","cardId":start+3}),
        json!({"type":"shuffle"}),
        json!({"type":"undo"}),
        json!({"type":"pick","cardId":start+3}),
        json!({"type":"pick","cardId":start+4}),
    ]
}

fn interactive(seed: &[u8; 32], difficulty: u8, ops: &[Value]) -> Result<Value, String> {
    let (mut state, _) = sheep::deal(seed, difficulty);
    for (i, op) in ops.iter().enumerate() {
        let meta = OpMeta::resumed(*seed, difficulty, i);
        let out = if op["type"] == "undo" {
            sheep::apply_undo(&mut state, &meta)
        } else {
            sheep::apply_op(&mut state, op, &meta)
        };
        match out {
            OpOutcome::Rejected { message, .. } => {
                return Err(format!("invalid replay op at index {i}: {message}"))
            }
            OpOutcome::View(view) => {
                for slot in view["slots"].as_array().unwrap() {
                    assert_eq!(slot, &view["cards"][slot["id"].as_u64().unwrap() as usize]);
                }
                assert_eq!(
                    view["slots"].as_array().unwrap().len(),
                    state["slot"].as_array().unwrap().len()
                );
            }
        }
        if state["won"] == true || state["gameOver"] == true {
            break;
        }
    }
    Ok(state)
}

#[test]
fn interactive_and_replay_agree_on_state_and_errors() {
    for difficulty in 0..3 {
        let ops = operations(difficulty);
        for seed in [[0; 32], [38; 32], [255; 32]] {
            for n in 0..=ops.len() {
                let result = interactive(&seed, difficulty, &ops[..n]).unwrap();
                assert_eq!(sheep::replay(&seed, &ops[..n], difficulty).unwrap(), result);
            }
            for bad in [
                json!({"type":"pick","cardId":0}),
                json!({"type":"pick","cardId":999}),
                json!({"type":"pick","cardId":-1}),
                json!({"type":"pick","cardId":16}),
                json!({"type":"remove3"}),
                json!({"type":"shuffle"}),
                json!({"type":"other"}),
            ] {
                let mut list = ops.clone();
                list.push(bad);
                assert_eq!(
                    sheep::replay(&seed, &list, difficulty),
                    interactive(&seed, difficulty, &list)
                );
            }
        }
    }
}

#[test]
#[ignore = "manual timing, run with --release --ignored --nocapture"]
fn sheep_timing() {
    let ops = operations(2);
    for mode in ["replay", "interactive"] {
        let mut samples = Vec::new();
        for round in 0..65 {
            let start = Instant::now();
            for i in 0..20 {
                let seed = black_box([i; 32]);
                let result = if mode == "replay" {
                    sheep::replay(&seed, &ops, 2)
                } else {
                    interactive(&seed, 2, &ops)
                };
                black_box(result.unwrap());
            }
            if round >= 4 {
                samples.push(start.elapsed().as_nanos() / 20);
            }
        }
        samples.sort();
        println!("{mode} n=61 ns p50={} p95={}", samples[30], samples[57]);
    }
}
