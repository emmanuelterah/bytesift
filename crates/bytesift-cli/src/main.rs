//! The bytesift engine on the command line, an adapter around `bytesift-core`.
//!
//! - `bytesift index <file>`: index a file and report records, time and speed
//! - `bytesift row <file> <n>`: print record `n` (counting from 0; a CSV header
//!   is not a record)
//! - `bytesift fields <file> <n>`: print record `n`'s fields, with any number or
//!   time each one reads as
//! - `bytesift columns <file> [n]`: choose fields to keep, store them, and
//!   report memory and speed; with `n`, print record `n`'s stored values
//! - `bytesift sniff <file>`: print the detected format
//! - `bytesift check <search>`: print a search's standard form, or point at its
//!   mistake
//! - `bytesift search <file> <search> [--check-all]`: answer a search, from the
//!   kept fields where they can; with `--check-all`, also check every record
//!   and confirm the answers agree
//!
//! Files are read 4 MB at a time, as in the browser, so the two can be timed
//! against each other.

use bytesift_core::csv::header_end;
use bytesift_core::schema::{chosen_specs, survey_sample, timestamp_field};
use bytesift_core::search::{self, Schema};
use bytesift_core::{
    find_records, format_timestamp, record_fields, sniff, ColumnStore, CsvHeader, FieldError,
    Format, Key, Kind, Query, QueryError, RecordIndexer, RecordRule, SparseIndex,
};
use std::fmt;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::process::ExitCode;
use std::time::Instant;

const CHUNK_BYTES: usize = 4 * 1024 * 1024;
/// Grows if the record is longer.
const FIRST_WINDOW_BYTES: usize = 64 * 1024;
const SNIFF_BYTES: u64 = 1024 * 1024;
const USAGE: &str = "usage:\n  bytesift index <file>\n  bytesift row <file> <n>\n  \
                     bytesift fields <file> <n>\n  bytesift columns <file> [n]\n  \
                     bytesift sniff <file>\n  bytesift check <search>\n  \
                     bytesift search <file> <search> [--check-all]";
/// Longer values are cut, so each field stays on one line.
const SHOWN_VALUE_CHARS: usize = 100;

/// Everything that can stop a command.
enum CliError {
    Usage(String),
    Io {
        /// What was being read or written.
        what: String,
        source: io::Error,
    },
    RowOutOfRange {
        row: u64,
        records: u64,
    },
    BadRecord {
        row: u64,
        error: FieldError,
    },
    BadSearch {
        search: String,
        error: QueryError,
    },
    /// `search --check-all` found a record memory answered wrongly: a bug.
    Disagree {
        row: usize,
    },
}

impl fmt::Display for CliError {
    /// One line, except usage errors, which add the usage text.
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
            CliError::BadRecord { row, error } => {
                write!(f, "row {row} stops making sense at {error}")
            }
            CliError::Disagree { row } => write!(
                f,
                "row {row} matches differently when its record is checked; \
                 this is a bug in bytesift, please report it"
            ),
            CliError::BadSearch { search, error } => {
                let before = search
                    .get(..error.span.start)
                    .map_or(0, |t| t.chars().count());
                let under = search
                    .get(error.span.clone())
                    .map_or(0, |t| t.chars().count());
                let marks = "^".repeat(under.max(1));
                write!(f, "{error}\n  {search}\n  {}{marks}", " ".repeat(before))
            }
        }
    }
}

/// Wraps an I/O error with what was being done.
fn io_context(what: impl Into<String>) -> impl FnOnce(io::Error) -> CliError {
    let what = what.into();
    move |source| CliError::Io { what, source }
}

/// Runs the command. Errors go to standard error; usage errors exit with 2.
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
        ["fields", path, n] => n
            .parse::<u64>()
            .map_err(|_| CliError::Usage(format!("row number must be 0 or more, got {n}")))
            .and_then(|row| cmd_fields(path, row)),
        ["columns", path] => cmd_columns(path, None),
        ["columns", path, n] => n
            .parse::<u64>()
            .map_err(|_| CliError::Usage(format!("row number must be 0 or more, got {n}")))
            .and_then(|row| cmd_columns(path, Some(row))),
        ["sniff", path] => cmd_sniff(path),
        ["check", search] => cmd_check(search),
        ["search", path, search] => cmd_search(path, search, false),
        ["search", path, search, "--check-all"] => cmd_search(path, search, true),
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

/// The error names the file.
fn open(path: &str) -> Result<File, CliError> {
    File::open(path).map_err(io_context(format!("could not open {path}")))
}

/// Reads up to the first MB, for format detection.
fn read_sample(path: &str) -> Result<Vec<u8>, CliError> {
    let mut sample = Vec::new();
    open(path)?
        .take(SNIFF_BYTES)
        .read_to_end(&mut sample)
        .map_err(io_context(format!("could not read {path}")))?;
    Ok(sample)
}

/// An indexed file and how it was read.
struct Indexed {
    /// Covers every record after any CSV header.
    index: SparseIndex,
    rule: RecordRule,
    format: Format,
    /// For CSV files.
    header: Option<CsvHeader>,
    /// The kept fields, when asked for.
    store: Option<ColumnStore>,
    /// The timestamp field `@ts` stands for, when fields are kept.
    timestamp: Option<String>,
    /// Where the first record starts.
    start: u64,
    /// Spent reading and indexing.
    secs: f64,
}

/// Detects the format, then indexes the whole file, starting after any CSV
/// header, and stores the chosen fields if `keep_fields`. Fails if a CSV header
/// is longer than 1 MB.
fn build_index(path: &str, keep_fields: bool) -> Result<Indexed, CliError> {
    let sample = read_sample(path)?;
    let format = sniff(&sample);
    let rule = RecordRule::for_format(format);
    let (start, header) = match format {
        Format::Csv => {
            let whole_file = (sample.len() as u64) < SNIFF_BYTES;
            let end = header_end(&sample, whole_file).ok_or_else(|| CliError::Io {
                what: format!("could not read the CSV header of {path}"),
                source: io::Error::other("the header is longer than 1 MB"),
            })?;
            let header_bytes = sample.get(..end).unwrap_or_default();
            let record = find_records(header_bytes, 0, 1, true, rule)
                .into_iter()
                .next();
            let header =
                CsvHeader::parse(record.and_then(|r| header_bytes.get(r)).unwrap_or_default());
            (end as u64, Some(header))
        }
        Format::Jsonl | Format::Logfmt | Format::Text => (0, None),
    };
    let mut file = open(path)?;
    file.seek(SeekFrom::Start(start))
        .map_err(io_context(format!("could not read {path}")))?;
    let candidates = match keep_fields {
        true => {
            let records = sample.get(start as usize..).unwrap_or_default();
            let whole = (sample.len() as u64) < SNIFF_BYTES;
            survey_sample(records, whole, format, header.as_ref())
        }
        false => Vec::new(),
    };
    let timestamp = timestamp_field(&candidates).map(|c| c.name.clone());
    let mut store = keep_fields.then(|| ColumnStore::new(&chosen_specs(&candidates), format));
    let mut buf = vec![0u8; CHUNK_BYTES];
    let mut indexer = RecordIndexer::new(start, rule);
    let started = Instant::now();
    loop {
        let n = file
            .read(&mut buf)
            .map_err(io_context(format!("could not read {path}")))?;
        let Some(chunk) = buf.get(..n).filter(|c| !c.is_empty()) else {
            break;
        };
        match &mut store {
            Some(s) => indexer.push_visiting(chunk, &mut |r| s.push(r)),
            None => indexer.push(chunk),
        }
    }
    let index = match &mut store {
        Some(s) => indexer.finish_visiting(&mut |r| s.push(r)),
        None => indexer.finish(),
    };
    Ok(Indexed {
        index,
        store,
        timestamp,
        start,
        rule,
        format,
        header,
        secs: started.elapsed().as_secs_f64(),
    })
}

/// Prints size, record count, index size, time and speed.
fn cmd_index(path: &str) -> Result<(), CliError> {
    let Indexed {
        index,
        format,
        secs,
        ..
    } = build_index(path, false)?;
    let mib = index.end as f64 / (1024.0 * 1024.0);
    let report = format!(
        "format      {}\nbytes       {}\nrecords     {}\ncheckpoints {}\n\
         index heap  {:.1} KB\nelapsed     {:.3} s\nthroughput  {:.0} MB/s\n",
        format.as_str(),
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

/// Prints record `row` exactly as stored; a CSV record may span lines.
fn cmd_row(path: &str, row: u64) -> Result<(), CliError> {
    let record = read_record(path, &build_index(path, false)?, row)?;
    let mut out = io::stdout().lock();
    out.write_all(&record)
        .and_then(|()| out.write_all(b"\n"))
        .map_err(io_context("could not write output"))
}

/// Prints one line per field of record `row`: name, kind, value, and the
/// number or time it reads as. Fails after printing the readable fields if
/// the record is malformed.
fn cmd_fields(path: &str, row: u64) -> Result<(), CliError> {
    let indexed = build_index(path, false)?;
    let record = read_record(path, &indexed, row)?;
    let mut lines = String::new();
    let mut failure = None;
    for field in record_fields(&record, indexed.format) {
        let field = match field {
            Ok(field) => field,
            Err(error) => {
                failure = Some(CliError::BadRecord { row, error });
                break;
            }
        };
        let name = match &field.key {
            Key::Name(name) => name.to_string(),
            Key::Column(c) => indexed
                .header
                .as_ref()
                .and_then(|h| h.name(*c))
                .map_or_else(|| format!("column {}", c + 1), str::to_string),
        };
        let value = field.value;
        let reads_as = match (value.timestamp(), value.number()) {
            (Some(ms), _) => format!("  = time {}", format_timestamp(ms)),
            (None, Some(n)) if value.kind != Kind::Number => format!("  = number {n}"),
            _ => String::new(),
        };
        let kind = match value.kind {
            Kind::Quoted | Kind::Escaped | Kind::Doubled | Kind::Bare => "text",
            Kind::Number => "number",
            Kind::Bool => "bool",
            Kind::Null => "null",
            Kind::Object => "object",
            Kind::Array => "array",
            Kind::Flag => "flag",
        };
        let text = value.text().replace('\n', " ↵ ");
        let shown: String = text.chars().take(SHOWN_VALUE_CHARS).collect();
        let cut = if shown.len() < text.len() { "…" } else { "" };
        lines.push_str(&format!("{name:<14} {kind:<6} {shown}{cut}{reads_as}\n"));
    }
    io::stdout()
        .write_all(lines.as_bytes())
        .map_err(io_context("could not write output"))?;
    failure.map_or(Ok(()), Err)
}

/// Without `row`: the kept fields, how each is stored, how many records lack
/// it, memory, and speed. With `row`: that record's stored values, one per
/// line, `-` where missing.
fn cmd_columns(path: &str, row: Option<u64>) -> Result<(), CliError> {
    let Indexed {
        index, store, secs, ..
    } = build_index(path, true)?;
    let Some(store) = store else {
        return Ok(());
    };
    let mut out = String::new();
    match row {
        Some(row) => {
            if row >= index.records {
                return Err(CliError::RowOutOfRange {
                    row,
                    records: index.records,
                });
            }
            for (column, spec) in store.fields().enumerate() {
                let cell = store.cell(row as usize, column);
                let value =
                    cell.map_or_else(|| "-".to_string(), |c| c.to_string().replace('\n', " ↵ "));
                out.push_str(&format!("{:<14} {}\n", spec.name, value));
            }
        }
        None => {
            for (spec, stats) in store.fields().zip(store.stats()) {
                out.push_str(&format!(
                    "{:<14} {:<12} missing {}\n",
                    spec.name,
                    spec.kind.as_str(),
                    stats.missing
                ));
            }
            let mib = index.end as f64 / (1024.0 * 1024.0);
            out.push_str(&format!(
                "records     {}\nfield heap  {:.1} MB ({:.1} bytes per record)\n\
                 elapsed     {:.3} s\nthroughput  {:.0} MB/s\n",
                index.records,
                store.heap_bytes() as f64 / 1048576.0,
                store.heap_bytes() as f64 / (index.records.max(1) as f64),
                secs,
                mib / secs.max(1e-9),
            ));
        }
    }
    io::stdout()
        .write_all(out.as_bytes())
        .map_err(io_context("could not write output"))
}

/// Reads record `row`, growing the read until the record fits.
fn read_record(path: &str, indexed: &Indexed, row: u64) -> Result<Vec<u8>, CliError> {
    let Indexed { index, rule, .. } = indexed;
    let rule = *rule;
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
        if let Some(range) = find_records(&buf, skip, 1, at_end, rule).into_iter().next() {
            return Ok(buf.get(range).unwrap_or_default().to_vec());
        }
        if at_end {
            // The index says this row exists, so the file changed meanwhile.
            return Err(CliError::Io {
                what: format!("could not read row {row} of {path}"),
                source: io::Error::other("the file changed while it was being read"),
            });
        }
        window = window.saturating_mul(4);
    }
}

/// Prints the detected format.
/// Calls `visit` with every record of the file after `start`, in order.
fn each_record(
    path: &str,
    start: u64,
    rule: RecordRule,
    visit: &mut impl FnMut(&[u8]),
) -> Result<(), CliError> {
    let mut file = open(path)?;
    file.seek(SeekFrom::Start(start))
        .map_err(io_context(format!("could not read {path}")))?;
    let mut buf = vec![0u8; CHUNK_BYTES];
    let mut indexer = RecordIndexer::new(start, rule);
    loop {
        let n = file
            .read(&mut buf)
            .map_err(io_context(format!("could not read {path}")))?;
        let Some(chunk) = buf.get(..n).filter(|c| !c.is_empty()) else {
            break;
        };
        indexer.push_visiting(chunk, visit);
    }
    indexer.finish_visiting(visit);
    Ok(())
}

/// Matching records shown by `search`.
const SHOWN_MATCHES: usize = 5;
/// Characters of each shown record.
const SHOWN_RECORD_CHARS: usize = 160;

/// One line for a matching record: its row and its start.
fn show_match(row: usize, record: &[u8]) -> String {
    let text: String = String::from_utf8_lossy(record)
        .chars()
        .take(SHOWN_RECORD_CHARS)
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    format!("  row {row:<10} {text}")
}

/// Answers `search` from memory, checks the records memory couldn't settle in
/// one more pass, and prints counts, times and the first matches. With
/// `check_all`, also checks every record, failing if any answer differs.
fn cmd_search(path: &str, search: &str, check_all: bool) -> Result<(), CliError> {
    let bad = |error| CliError::BadSearch {
        search: search.to_string(),
        error,
    };
    let Some(query) = Query::parse(search).map_err(bad)? else {
        return Err(CliError::Usage("the search is blank".to_string()));
    };
    let indexed = build_index(path, true)?;
    let Some(store) = &indexed.store else {
        return Ok(());
    };
    let schema = Schema {
        format: indexed.format,
        header: indexed.header.as_ref(),
        timestamp: indexed.timestamp.as_deref(),
    };
    let plan = search::plan(&query, &schema).map_err(bad)?;

    let started = Instant::now();
    let answer = search::answer(&plan, store);
    let memory_secs = started.elapsed().as_secs_f64();

    let started = Instant::now();
    let maybe = answer.maybe.count();
    let mut matched = answer.yes.clone();
    let (mut row, mut disagree, mut shown) = (0usize, None, Vec::new());
    if maybe > 0 || check_all {
        each_record(path, indexed.start, indexed.rule, &mut |record| {
            let certain = answer.yes.contains(row);
            let checked = answer.maybe.contains(row);
            if checked || check_all {
                let truth = search::matches(&plan, record, indexed.format);
                if checked && truth {
                    matched.insert(row);
                }
                if check_all && !checked && truth != certain && disagree.is_none() {
                    disagree = Some(row);
                }
            }
            if shown.len() < SHOWN_MATCHES && matched.contains(row) {
                shown.push(show_match(row, record));
            }
            row += 1;
        })?;
    }
    let records_secs = started.elapsed().as_secs_f64();
    if let Some(row) = disagree {
        return Err(CliError::Disagree { row });
    }
    // No pass was made, so read the few records shown one by one.
    if maybe == 0 && !check_all {
        for row in matched.rows().take(SHOWN_MATCHES) {
            let record = read_record(path, &indexed, row as u64)?;
            shown.push(show_match(row, &record));
        }
    }

    let blocks = store.blocks().len();
    let mut out = format!(
        "search      {}\nmatches     {} of {} records\n\
         memory      {} certain, {} to check, {} of {blocks} blocks skipped, {:.1} ms\n",
        query.standard(),
        matched.count(),
        store.rows(),
        answer.yes.count(),
        maybe,
        answer.skipped_blocks,
        memory_secs * 1000.0,
    );
    if maybe > 0 || check_all {
        let what = if check_all {
            "every record checked"
        } else {
            "records checked"
        };
        out.push_str(&format!("records     {what} in {records_secs:.2} s\n"));
    }
    if check_all {
        out.push_str("agreement   every record agrees with the answer from memory\n");
    }
    for line in shown {
        out.push_str(&line);
        out.push('\n');
    }
    io::stdout()
        .write_all(out.as_bytes())
        .map_err(io_context("could not write output"))
}

/// Prints the standard form of `search`, or nothing if it is blank.
fn cmd_check(search: &str) -> Result<(), CliError> {
    let query = Query::parse(search).map_err(|error| CliError::BadSearch {
        search: search.to_string(),
        error,
    })?;
    let line = query.map_or_else(String::new, |q| format!("{}\n", q.standard()));
    io::stdout()
        .write_all(line.as_bytes())
        .map_err(io_context("could not write output"))
}

fn cmd_sniff(path: &str) -> Result<(), CliError> {
    let line = format!("{}\n", sniff(&read_sample(path)?).as_str());
    io::stdout()
        .write_all(line.as_bytes())
        .map_err(io_context("could not write output"))
}
