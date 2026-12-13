//! `bytesift-gen [--size-mb N] [--seed N] [--format jsonl|csv|logfmt]
//! [--scenario traffic|outage] [--out FILE]`
//!
//! Writes sample logs (JSON lines unless `--format` says otherwise; ordinary
//! traffic unless `--scenario` says outage) to FILE, or to standard output.

use bytesift_gen::{OutputFormat, Scenario};
use std::fmt;
use std::fs::File;
use std::io::{self, BufWriter, Write};
use std::process::ExitCode;

const USAGE: &str = "usage: bytesift-gen [--size-mb N] [--seed N] [--format jsonl|csv|logfmt] \
                     [--scenario traffic|outage] [--out FILE]";

/// Settings from the command line.
struct Options {
    /// Approximate, in mebibytes.
    size_mb: u64,
    seed: u64,
    format: OutputFormat,
    scenario: Scenario,
    /// `None` for standard output.
    out: Option<String>,
}

/// Everything that can stop the program.
enum GenError {
    Usage(String),
    Write {
        /// Where the output was going.
        target: String,
        source: io::Error,
    },
}

impl fmt::Display for GenError {
    /// One line, except usage errors, which add the usage text.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            GenError::Usage(problem) => write!(f, "{problem}\n{USAGE}"),
            GenError::Write { target, source } => write!(f, "could not write {target}: {source}"),
        }
    }
}

/// Runs the program, reporting the record count or the error on standard
/// error. Usage errors exit with 2.
fn main() -> ExitCode {
    match parse_options(std::env::args().skip(1)).and_then(|o| run(&o).map(|n| (n, o.seed))) {
        Ok((lines, seed)) => {
            eprintln!("wrote {lines} records (seed {seed})");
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

/// Parses `args` over the defaults: 100 MB, seed 42, JSON lines, standard
/// output.
fn parse_options(mut args: impl Iterator<Item = String>) -> Result<Options, GenError> {
    let mut options = Options {
        size_mb: 100,
        seed: 42,
        format: OutputFormat::Jsonl,
        scenario: Scenario::Traffic,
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
            "--format" => {
                options.format = match value.as_str() {
                    "jsonl" => OutputFormat::Jsonl,
                    "csv" => OutputFormat::Csv,
                    "logfmt" => OutputFormat::Logfmt,
                    _ => return Err(GenError::Usage(format!("unknown format {value}"))),
                }
            }
            "--scenario" => {
                options.scenario = match value.as_str() {
                    "traffic" => Scenario::Traffic,
                    "outage" => Scenario::Outage,
                    _ => return Err(GenError::Usage(format!("unknown scenario {value}"))),
                }
            }
            other => return Err(GenError::Usage(format!("unknown option {other}"))),
        }
    }
    Ok(options)
}

/// Writes the logs and returns the record count. A failed run may leave a
/// partly written file.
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
                options,
                target_bytes,
            )
            .map_err(fail)
        }
        None => {
            let stdout = BufWriter::with_capacity(1 << 20, io::stdout().lock());
            write_all(stdout, options, target_bytes).map_err(fail)
        }
    }
}

/// Writes the logs to `out`, flushes it and returns the record count.
fn write_all(mut out: impl Write, options: &Options, target_bytes: u64) -> io::Result<u64> {
    let (format, scenario, seed) = (options.format, options.scenario, options.seed);
    let lines = bytesift_gen::generate_scenario(format, scenario, seed, target_bytes, &mut out)?;
    out.flush()?;
    Ok(lines)
}
