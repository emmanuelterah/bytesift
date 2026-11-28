//! bytesift-gen --size-mb 100 [--seed 42] [--out FILE]
//! Writes deterministic JSONL to FILE or stdout.

use std::fs::File;
use std::io::{self, BufWriter, Write};
use std::process::ExitCode;

fn main() -> ExitCode {
    let mut size_mb: u64 = 100;
    let mut seed: u64 = 42;
    let mut out_path: Option<String> = None;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        let val = args.next();
        let ok = match (a.as_str(), val) {
            ("--size-mb", Some(v)) => v.parse().map(|v| size_mb = v).is_ok(),
            ("--seed", Some(v)) => v.parse().map(|v| seed = v).is_ok(),
            ("--out", Some(v)) => {
                out_path = Some(v);
                true
            }
            _ => false,
        };
        if !ok {
            eprintln!("usage: bytesift-gen [--size-mb N] [--seed N] [--out FILE]");
            return ExitCode::from(2);
        }
    }
    let target = size_mb * 1024 * 1024;
    let result = match out_path {
        Some(p) => File::create(&p).and_then(|f| {
            let mut w = BufWriter::with_capacity(1 << 20, f);
            let n = bytesift_gen::generate_jsonl(seed, target, &mut w)?;
            w.flush()?;
            Ok(n)
        }),
        None => {
            let stdout = io::stdout();
            let mut w = BufWriter::with_capacity(1 << 20, stdout.lock());
            bytesift_gen::generate_jsonl(seed, target, &mut w).and_then(|n| w.flush().map(|_| n))
        }
    };
    match result {
        Ok(n) => {
            eprintln!("wrote {n} lines (seed {seed})");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("error: {e}");
            ExitCode::FAILURE
        }
    }
}
