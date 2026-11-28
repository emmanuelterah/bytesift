//! The bytesift engine on the command line, an adapter around `bytesift-core`.
//!
//! - `bytesift index <file>`: index a file and report records, time and speed
//! - `bytesift row <file> <n>`: print record `n` (counting from 0)
//! - `bytesift sniff <file>`: print the detected format
//!
//! Files are read 4 MB at a time, the same as in the browser, so the two can
//! be timed against each other.

use bytesift_core::{find_records, sniff, NewlineIndexer, SparseIndex};
use std::fmt;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::process::ExitCode;
use std::time::Instant;

/// Bytes read from the file at a time while indexing.
const CHUNK_BYTES: usize = 4 * 1024 * 1024;
/// First read size when fetching a record. Grows if the record is longer.
const FIRST_WINDOW_BYTES: usize = 64 * 1024;
/// Bytes read to detect the format.
const SNIFF_BYTES: u64 = 1024 * 1024;
/// How to call the program, shown when the arguments are wrong.
const USAGE: &str = "usage:\n  bytesift index <file>\n  bytesift row <file> <n>\n  \
                     bytesift sniff <file>";

/// Everything that can stop a command.
enum CliError {
    /// The command line could not be understood.
    Usage(String),
    /// Reading or writing failed.
    Io {
        /// What was being read or written.
        what: String,
        /// What went wrong.
        source: io::Error,
    },
    /// The requested row is past the last record.
    RowOutOfRange {
        /// The row that was asked for.
        row: u64,
        /// How many records the file has.
        records: u64,
    },
}

impl fmt::Display for CliError {
    /// Writes a one-line description of the error.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CliError::Usage(problem) => write!(f, "{problem}\n{USAGE}"),
            CliError::Io { what, source } => write!(f, "{what}: {source}"),
            CliError::RowOutOfRange { row, records } => {
                write!(
                    f,
                    "row {row} does not exist; the file has {records} records (0 to {})",
                    records.saturating_sub(1)
                )
            }
        }
    }
}

/// Returns a function that wraps an I/O error with a note on what was happening.
fn io_context(what: impl Into<String>) -> impl FnOnce(io::Error) -> CliError {
    let what = what.into();
    move |source| CliError::Io { what, source }
}

/// Runs the requested command and turns the outcome into an exit code.
/// Errors are printed to standard error.
fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        ["index", path] => cmd_index(path),
        ["row", path, n] => n
            .parse::<u64>()
            .map_err(|_| CliError::Usage(format!("row number must be 0 or more, got {n}")))
            .and_then(|row| cmd_row(path, row)),
        ["sniff", path] => cmd_sniff(path),
        _ => Err(CliError::Usage("unknown command".to_string())),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e @ CliError::Usage(_)) => {
            eprintln!("{e}");
            ExitCode::from(2)
        }
        Err(e) => {
            eprintln!("error: {e}");
            ExitCode::FAILURE
        }
    }
}

/// Opens `path` for reading, naming the file in any error.
fn open(path: &str) -> Result<File, CliError> {
    File::open(path).map_err(io_context(format!("could not open {path}")))
}

/// Indexes the whole file at `path`.
/// Returns the index and the seconds spent reading and indexing.
fn build_index(path: &str) -> Result<(SparseIndex, f64), CliError> {
    let mut file = open(path)?;
    let mut buf = vec![0u8; CHUNK_BYTES];
    let mut indexer = NewlineIndexer::new(0);
    let started = Instant::now();
    loop {
        let n = file
            .read(&mut buf)
            .map_err(io_context(format!("could not read {path}")))?;
        let Some(chunk) = buf.get(..n).filter(|c| !c.is_empty()) else {
            break;
        };
        indexer.push(chunk);
    }
    Ok((indexer.finish(), started.elapsed().as_secs_f64()))
}

/// Indexes the file at `path` and prints its size, record count, index size,
/// time taken and speed to standard output.
fn cmd_index(path: &str) -> Result<(), CliError> {
    let (index, secs) = build_index(path)?;
    let mib = index.end as f64 / (1024.0 * 1024.0);
    let report = format!(
        "bytes       {}\nrecords     {}\ncheckpoints {}\nindex heap  {:.1} KB\n\
         elapsed     {:.3} s\nthroughput  {:.0} MB/s\n",
        index.end,
        index.records,
        index.checkpoints.len(),
        index.heap_bytes() as f64 / 1024.0,
        secs,
        mib / secs.max(1e-9),
    );
    io::stdout()
        .write_all(report.as_bytes())
        .map_err(io_context("could not write output"))
}

/// Prints record `row` of the file at `path` to standard output.
/// Fails if the row does not exist or the file cannot be read.
fn cmd_row(path: &str, row: u64) -> Result<(), CliError> {
    let (index, _) = build_index(path)?;
    let (offset, skip) = index.locate(row).ok_or(CliError::RowOutOfRange {
        row,
        records: index.records,
    })?;
    let mut file = open(path)?;
    let mut window = FIRST_WINDOW_BYTES;
    loop {
        file.seek(SeekFrom::Start(offset))
            .map_err(io_context(format!("could not read {path}")))?;
        let mut buf = Vec::with_capacity(window);
        (&mut file)
            .take(window as u64)
            .read_to_end(&mut buf)
            .map_err(io_context(format!("could not read {path}")))?;
        let at_end = offset + buf.len() as u64 >= index.end;
        if let Some(range) = find_records(&buf, skip, 1, at_end).into_iter().next() {
            let record = buf.get(range).unwrap_or_default();
            let mut out = io::stdout().lock();
            return out
                .write_all(record)
                .and_then(|()| out.write_all(b"\n"))
                .map_err(io_context("could not write output"));
        }
        if at_end {
            // The index promised this row exists, so the file changed since indexing.
            return Err(CliError::Io {
                what: format!("could not read row {row} of {path}"),
                source: io::Error::other("the file changed while it was being read"),
            });
        }
        window = window.saturating_mul(4);
    }
}

/// Prints the detected format of the file at `path` to standard output.
fn cmd_sniff(path: &str) -> Result<(), CliError> {
    let mut sample = Vec::new();
    open(path)?
        .take(SNIFF_BYTES)
        .read_to_end(&mut sample)
        .map_err(io_context(format!("could not read {path}")))?;
    let line = format!("{}\n", sniff(&sample).as_str());
    io::stdout()
        .write_all(line.as_bytes())
        .map_err(io_context("could not write output"))
}
