//! `bytesift-gen [--size-mb N] [--seed N] [--out FILE]`
//!
//! Writes sample JSON-lines logs to FILE, or to standard output.

use std::fmt;
use std::fs::File;
use std::io::{self, BufWriter, Write};
use std::process::ExitCode;

/// How to call the program, shown when the arguments are wrong.
const USAGE: &str = "usage: bytesift-gen [--size-mb N] [--seed N] [--out FILE]";

/// Settings read from the command line.
struct Options {
    /// Approximate output size, in mebibytes.
    size_mb: u64,
    /// Random seed. The same seed always gives the same output.
    seed: u64,
    /// File to write, or `None` for standard output.
    out: Option<String>,
}

/// Everything that can stop the program.
enum GenError {
    /// The command line could not be understood.
    Usage(String),
    /// Writing the output failed.
    Write {
        /// Where the output was going.
        target: String,
        /// What went wrong.
        source: io::Error,
    },
}

impl fmt::Display for GenError {
    /// Writes a one-line description of the error.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            GenError::Usage(problem) => write!(f, "{problem}\n{USAGE}"),
            GenError::Write { target, source } => write!(f, "could not write {target}: {source}"),
        }
    }
}

/// Runs the program and turns the outcome into an exit code.
/// Prints the line count on success, or the error on failure, to standard error.
fn main() -> ExitCode {
    match parse_options(std::env::args().skip(1)).and_then(|o| run(&o).map(|n| (n, o.seed))) {
        Ok((lines, seed)) => {
            eprintln!("wrote {lines} lines (seed {seed})");
            ExitCode::SUCCESS
        }
        Err(e @ GenError::Usage(_)) => {
            eprintln!("{e}");
            ExitCode::from(2)
        }
        Err(e) => {
            eprintln!("error: {e}");
            ExitCode::FAILURE
        }
    }
}

/// Reads the options from `args`, starting from the defaults (100 MB, seed 42,
/// standard output). Fails on an unknown flag, a missing value or a bad number.
fn parse_options(mut args: impl Iterator<Item = String>) -> Result<Options, GenError> {
    let mut options = Options {
        size_mb: 100,
        seed: 42,
        out: None,
    };
    while let Some(flag) = args.next() {
        let value = args
            .next()
            .ok_or_else(|| GenError::Usage(format!("{flag} needs a value")))?;
        let number = || {
            value
                .parse::<u64>()
                .map_err(|_| GenError::Usage(format!("{flag}: not a number")))
        };
        match flag.as_str() {
            "--size-mb" => options.size_mb = number()?,
            "--seed" => options.seed = number()?,
            "--out" => options.out = Some(value),
            other => return Err(GenError::Usage(format!("unknown option {other}"))),
        }
    }
    Ok(options)
}

/// Generates the logs described by `options` and writes them out.
/// Returns the number of lines written. On failure, a partly written file may remain.
fn run(options: &Options) -> Result<u64, GenError> {
    let target_bytes = options.size_mb.saturating_mul(1024 * 1024);
    let target = options
        .out
        .clone()
        .unwrap_or_else(|| "standard output".to_string());
    let fail = |source| GenError::Write {
        target: target.clone(),
        source,
    };
    match &options.out {
        Some(path) => {
            let file = File::create(path).map_err(fail)?;
            write_all(
                BufWriter::with_capacity(1 << 20, file),
                options.seed,
                target_bytes,
            )
            .map_err(fail)
        }
        None => {
            let stdout = BufWriter::with_capacity(1 << 20, io::stdout().lock());
            write_all(stdout, options.seed, target_bytes).map_err(fail)
        }
    }
}

/// Writes the generated logs to `out` and flushes it.
/// Returns the number of lines written, or the first write error.
fn write_all(mut out: impl Write, seed: u64, target_bytes: u64) -> io::Result<u64> {
    let lines = bytesift_gen::generate_jsonl(seed, target_bytes, &mut out)?;
    out.flush()?;
    Ok(lines)
}
