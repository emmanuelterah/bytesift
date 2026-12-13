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
//! - `bytesift rows <file> <searches>`: answer each search in the file
//!   `searches`, one per line, and print every matching row, for comparing
//!   with the TypeScript baseline
//! - `bytesift merge [--searches <list>] <file>...`: place several files'
//!   lines in one order by time, as the browser does, and print where each
//!   file went and the order as runs; with a list of searches, one a line,
//!   also each search's matches across the files in that order, for
//!   comparing with the baseline
//! - `bytesift counts <file> <list>`: for each line of the file `list`, a field
//!   name, a tab and a search (blank for every row), count the field's values
//!   among the matches and print every one, for comparing with the baseline
//!
//! Files are read 4 MB at a time, as in the browser, so the two can be timed
//! against each other.

use bytesift_core::columns::BLOCK_RECORDS;
use bytesift_core::csv::header_end;
use bytesift_core::merge;
use bytesift_core::schema::{chosen_specs, survey_sample, timestamp_field};
use bytesift_core::search::histogram::time_column;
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
                     bytesift search <file> <search> [--check-all]\n  \
                     bytesift rows <file> <searches>\n  bytesift counts <file> <list>\n  \
                     bytesift merge [--searches <list>] <file>...";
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
    /// Merging asked for times past the end of a file: a bug.
    MergeStuck {
        file: usize,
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
            CliError::MergeStuck { file, row } => write!(
                f,
                "merging asked for file {file}'s times from row {row}, which it doesn't have; \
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
        ["rows", path, searches] => cmd_rows(path, searches),
        ["counts", path, list] => cmd_counts(path, list),
        ["merge", "--searches", list, paths @ ..] if !paths.is_empty() => {
            cmd_merge(paths, Some(list))
        }
        ["merge", paths @ ..] if !paths.is_empty() => cmd_merge(paths, None),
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
/// Matching records shown by `search`.
const SHOWN_MATCHES: usize = 5;
/// Characters of each shown record.
const SHOWN_RECORD_CHARS: usize = 160;
/// Stretches of records to check this close together are read as one.
const JOIN_GAP_BYTES: u64 = 64 * 1024;
/// The longest single read, as in the browser.
const MAX_READ_BYTES: u64 = 16 * 1024 * 1024;

/// One line for a matching record: its row and its start.
fn show_match(row: usize, record: &[u8]) -> String {
    let text: String = String::from_utf8_lossy(record)
        .chars()
        .take(SHOWN_RECORD_CHARS)
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    format!("  row {row:<10} {text}")
}

/// What one thread found in its share of the reads.
#[derive(Default)]
struct Checked {
    matched: Vec<usize>,
    records: usize,
    bytes: u64,
    /// With `--check-all`, the first row where answers differed.
    disagree: Option<usize>,
}

/// Checks the records of `reads` against `plan`, using one thread per core,
/// each reading its own share of the file. Rows not in `wanted` are skipped.
/// With `check_all`, every record is also read in full, and both answers are
/// compared with memory's `answer`.
fn check_records(
    path: &str,
    indexed: &Indexed,
    plan: &search::Plan,
    answer: &search::Answer,
    wanted: &search::RowSet,
    check_all: bool,
) -> Result<(Checked, usize), CliError> {
    let reads = search::reads(&indexed.index, wanted, JOIN_GAP_BYTES, MAX_READ_BYTES);
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get());
    let total: u64 = reads.iter().map(|r| r.end - r.start).sum();
    // Contiguous shares of about equal size, so each thread reads forward.
    let mut shares: Vec<Vec<search::Read>> = vec![Vec::new(); threads];
    let mut done = 0;
    for read in reads {
        let share = ((done * threads as u64) / total.max(1)) as usize;
        done += read.end - read.start;
        if let Some(s) = shares.get_mut(share.min(threads - 1)) {
            s.push(read);
        }
    }
    let checker = search::Checker::new(plan, indexed.format);
    let results = std::thread::scope(|scope| {
        let handles: Vec<_> = shares
            .iter()
            .map(|share| {
                let checker = &checker;
                scope.spawn(move || -> Result<Checked, CliError> {
                    let mut found = Checked::default();
                    let mut file = open(path)?;
                    let mut buf = Vec::new();
                    for read in share {
                        let len = usize::try_from(read.end - read.start).unwrap_or(usize::MAX);
                        buf.resize(len, 0);
                        file.seek(SeekFrom::Start(read.start))
                            .and_then(|_| file.read_exact(&mut buf))
                            .map_err(io_context(format!("could not read {path}")))?;
                        found.bytes += read.end - read.start;
                        let records = find_records(&buf, 0, usize::MAX, true, indexed.rule);
                        for (i, range) in records.into_iter().enumerate() {
                            let row = read.first_row as usize + i;
                            let Some(record) = buf.get(range).filter(|_| wanted.contains(row))
                            else {
                                continue;
                            };
                            found.records += 1;
                            let fast = checker.matches(record);
                            if fast {
                                found.matched.push(row);
                            }
                            if check_all && found.disagree.is_none() {
                                let truth = search::matches(plan, record, indexed.format);
                                let memory_wrong = !answer.maybe.contains(row)
                                    && answer.yes.contains(row) != truth;
                                if truth != fast || memory_wrong {
                                    found.disagree = Some(row);
                                }
                            }
                        }
                    }
                    Ok(found)
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|h| {
                h.join()
                    .unwrap_or_else(|_| Err(CliError::Usage("a thread failed".into())))
            })
            .collect::<Vec<_>>()
    });
    let mut all = Checked::default();
    for result in results {
        let found = result?;
        all.matched.extend(found.matched);
        all.records += found.records;
        all.bytes += found.bytes;
        all.disagree = all.disagree.or(found.disagree);
    }
    Ok((all, threads))
}

/// Answers `search` from memory, checks the records memory couldn't settle on
/// every core, and prints counts, times and the first matches. With
/// `check_all`, also checks every record in full, failing if any answer
/// differs.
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
    let mut records_line = None;
    if maybe > 0 || check_all {
        let wanted = if check_all {
            search::RowSet::all(store.rows())
        } else {
            answer.maybe.clone()
        };
        let (checked, threads) = check_records(path, &indexed, &plan, &answer, &wanted, check_all)?;
        if let Some(row) = checked.disagree {
            return Err(CliError::Disagree { row });
        }
        for row in checked.matched {
            matched.insert(row);
        }
        records_line = Some(format!(
            "records     {} checked, {:.1} MB read, {:.2} s on {threads} threads\n",
            checked.records,
            checked.bytes as f64 / 1048576.0,
            started.elapsed().as_secs_f64(),
        ));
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
    out.push_str(&records_line.unwrap_or_default());
    if check_all {
        out.push_str("agreement   every record agrees with the answer from memory\n");
    }
    for row in matched.rows().take(SHOWN_MATCHES) {
        let record = read_record(path, &indexed, row as u64)?;
        out.push_str(&show_match(row, &record));
        out.push('\n');
    }
    io::stdout()
        .write_all(out.as_bytes())
        .map_err(io_context("could not write output"))
}

/// Answers each line of the file `searches` in the file at `path`, opened
/// once. Prints `timestamp <name>` (`-` if none), then for each search either
/// `<count>` and every matching row, space-separated, or `error <message>`.
fn cmd_rows(path: &str, searches: &str) -> Result<(), CliError> {
    let list = std::fs::read_to_string(searches)
        .map_err(io_context(format!("could not read {searches}")))?;
    let indexed = build_index(path, true)?;
    let Some(store) = &indexed.store else {
        return Ok(());
    };
    let schema = Schema {
        format: indexed.format,
        header: indexed.header.as_ref(),
        timestamp: indexed.timestamp.as_deref(),
    };
    let mut out = format!(
        "timestamp {}\n",
        indexed.timestamp.as_deref().unwrap_or("-")
    );
    for search in list.lines() {
        let planned = Query::parse(search).and_then(|query| match query {
            Some(q) => search::plan(&q, &schema).map(Some),
            None => Ok(None),
        });
        let plan = match planned {
            Ok(Some(plan)) => plan,
            Ok(None) => {
                out.push_str("error the search is blank\n");
                continue;
            }
            Err(e) => {
                out.push_str(&format!("error {e}\n"));
                continue;
            }
        };
        let matched = matching_rows(path, &indexed, store, &plan)?;
        out.push_str(&matched.count().to_string());
        for row in matched.rows() {
            out.push(' ');
            out.push_str(&row.to_string());
        }
        out.push('\n');
    }
    io::stdout()
        .write_all(out.as_bytes())
        .map_err(io_context("could not write output"))
}

/// The rows `plan` matches: answered from `store`, then the rest checked on
/// every core.
fn matching_rows(
    path: &str,
    indexed: &Indexed,
    store: &ColumnStore,
    plan: &search::Plan,
) -> Result<search::RowSet, CliError> {
    let answer = search::answer(plan, store);
    let mut matched = answer.yes.clone();
    if answer.maybe.count() > 0 {
        let (checked, _) = check_records(path, indexed, plan, &answer, &answer.maybe, false)?;
        checked
            .matched
            .into_iter()
            .for_each(|row| matched.insert(row));
    }
    Ok(matched)
}

/// For each line of the file `list` (a field, a tab, then a search or
/// nothing), counts the field's values in the file at `path`, opened once,
/// among the search's matches or every row. Prints `timestamp <name>`, then
/// per line either `error <message>`, or `counts <rows> <missing>
/// <uncounted> <from memory> <read>` followed by one line per value:
/// `n <rows> <number>` or `t <rows> <text>`, the text with `\`, line breaks
/// and tabs escaped as `\\`, `\n`, `\r` and `\t`, and finally `end`.
fn cmd_counts(path: &str, list: &str) -> Result<(), CliError> {
    let lines =
        std::fs::read_to_string(list).map_err(io_context(format!("could not read {list}")))?;
    let indexed = build_index(path, true)?;
    let Some(store) = &indexed.store else {
        return Ok(());
    };
    let schema = Schema {
        format: indexed.format,
        header: indexed.header.as_ref(),
        timestamp: indexed.timestamp.as_deref(),
    };
    let mut out = format!(
        "timestamp {}\n",
        indexed.timestamp.as_deref().unwrap_or("-")
    );
    for line in lines.lines() {
        let (field, text) = line.split_once('\t').unwrap_or((line, ""));
        let rows = match Query::parse(text) {
            Ok(None) => Ok(search::RowSet::all(store.rows())),
            Ok(Some(query)) => match search::plan(&query, &schema) {
                Ok(plan) => Ok(matching_rows(path, &indexed, store, &plan)?),
                Err(e) => Err(e),
            },
            Err(e) => Err(e),
        };
        let located = rows.and_then(|rows| Ok((search::locate_field(field, &schema)?, rows)));
        let (located, rows) = match located {
            Ok(found) => found,
            Err(e) => {
                out.push_str(&format!("error {e}\n"));
                continue;
            }
        };
        let mut counting = search::FieldCount::start(located, indexed.format, Some(store), &rows);
        let mut file = open(path)?;
        let mut buf = Vec::new();
        for read in counting.reads(&indexed.index) {
            let len = usize::try_from(read.end - read.start).unwrap_or(usize::MAX);
            buf.resize(len, 0);
            file.seek(SeekFrom::Start(read.start))
                .and_then(|_| file.read_exact(&mut buf))
                .map_err(io_context(format!("could not read {path}")))?;
            counting.check(&buf, read.first_row);
        }
        let counts = counting.finish();
        out.push_str(&format!(
            "counts {} {} {} {} {}\n",
            counts.rows, counts.missing, counts.uncounted, counts.from_memory, counts.read
        ));
        for (n, rows) in &counts.numbers {
            out.push_str(&format!("n {rows} {n}\n"));
        }
        for (text, rows) in &counts.texts {
            let text = String::from_utf8_lossy(text)
                .replace('\\', "\\\\")
                .replace('\n', "\\n")
                .replace('\r', "\\r")
                .replace('\t', "\\t");
            out.push_str(&format!("t {rows} {text}\n"));
        }
        out.push_str("end\n");
    }
    io::stdout()
        .write_all(out.as_bytes())
        .map_err(io_context("could not write output"))
}

/// Places the lines of the files at `paths` in one order by time, each
/// file's times read from its kept timestamp field. Prints, per file,
/// `file <placement> <rows> <timestamp>`, where placement is `merged`,
/// `no-timestamp`, `no-times` or `out-of-order`; then `run <file> <first
/// row> <lines>` for each run of the order; then `times <given>`, the lines
/// whose times the merge asked for. With `searches`, a file of searches one a
/// line, then per search either `search refused`, if no file can run it, or
/// `search <matches>` and `match <file> <first row> <lines>` for each run of
/// its matches in the merged order, and `end`. A file that can't run a search
/// (as `@ts` without a timestamp field) has no matches for it.
fn cmd_merge(paths: &[&str], searches: Option<&str>) -> Result<(), CliError> {
    let searches = match searches {
        Some(list) => {
            std::fs::read_to_string(list).map_err(io_context(format!("could not read {list}")))?
        }
        None => String::new(),
    };
    let mut indexed = Vec::new();
    for path in paths {
        indexed.push(build_index(path, true)?);
    }
    let columns: Vec<Option<(&ColumnStore, usize)>> = indexed
        .iter()
        .map(|file| {
            let store = file.store.as_ref()?;
            let name = file.timestamp.as_deref()?;
            let csv_column = match &file.header {
                Some(header) => Some(header.column(name)?),
                None => None,
            };
            Some((store, time_column(store, name, csv_column)?))
        })
        .collect();
    let files = indexed
        .iter()
        .zip(&columns)
        .map(|(file, column)| merge::MergeFile {
            rows: file.index.records as usize,
            times: column
                .map(|(store, c)| merge::FileTimes::from_shards(&[merge::shard_times(store, c)])),
        })
        .collect();
    let mut merger = merge::Merger::new(files);
    while let merge::Step::Need { file, row } = merger.run() {
        let times = columns
            .get(file)
            .copied()
            .flatten()
            .map_or_else(Vec::new, |(store, c)| {
                merge::row_times(store, c, row, BLOCK_RECORDS)
            });
        if times.is_empty() {
            return Err(CliError::MergeStuck { file, row });
        }
        merger.give_times(file, row, times);
    }
    let mut out = String::new();
    for ((placement, file), path) in merger.placements().iter().zip(&indexed).zip(paths) {
        let word = match placement {
            merge::Placement::Merged => "merged",
            merge::Placement::NoTimestamp => "no-timestamp",
            merge::Placement::NoTimes => "no-times",
            merge::Placement::OutOfOrder { .. } => "out-of-order",
        };
        let timestamp = file.timestamp.as_deref().unwrap_or("-");
        out.push_str(&format!(
            "file {word} {} {timestamp} {path}\n",
            file.index.records
        ));
    }
    let given = merger.times_given();
    let order = merger.finish();
    for (file, first, lines) in order.runs(0, order.len()) {
        out.push_str(&format!("run {file} {first} {lines}\n"));
    }
    out.push_str(&format!("times {given}\n"));
    for text in searches.lines() {
        let mut matched: Vec<Option<search::RowSet>> = Vec::new();
        for (file, path) in indexed.iter().zip(paths) {
            let schema = Schema {
                format: file.format,
                header: file.header.as_ref(),
                timestamp: file.timestamp.as_deref(),
            };
            let rows = match Query::parse(text) {
                Ok(Some(query)) => match (search::plan(&query, &schema), &file.store) {
                    (Ok(plan), Some(store)) => Some(matching_rows(path, file, store, &plan)?),
                    _ => None,
                },
                Ok(None) => Some(search::RowSet::all(file.index.records as usize)),
                Err(_) => None,
            };
            matched.push(rows);
        }
        if matched.iter().all(Option::is_none) {
            out.push_str("search refused\n");
            continue;
        }
        let keep: Vec<search::RowSet> = matched
            .into_iter()
            .zip(&indexed)
            .map(|(rows, file)| {
                rows.unwrap_or_else(|| search::RowSet::empty(file.index.records as usize))
            })
            .collect();
        let rows: Vec<Vec<usize>> = keep.iter().map(|k| k.rows().collect()).collect();
        let picked = order.select(&keep);
        out.push_str(&format!("search {}\n", picked.len()));
        // Each run counts a file's matches; turn them back into its rows.
        let mut runs: Vec<(usize, usize, usize)> = Vec::new();
        for (file, first, n) in picked.runs(0, picked.len()) {
            for k in first..first + n {
                let Some(&row) = rows.get(file).and_then(|r| r.get(k)) else {
                    continue;
                };
                match runs.last_mut() {
                    Some((f, r, len)) if *f == file && *r + *len == row => *len += 1,
                    _ => runs.push((file, row, 1)),
                }
            }
        }
        for (file, row, lines) in runs {
            out.push_str(&format!("match {file} {row} {lines}\n"));
        }
        out.push_str("end\n");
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
