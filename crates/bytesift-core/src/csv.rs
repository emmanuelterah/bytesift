//! Finding CSV record starts mid-file.
//!
//! Whether a line break ends a record depends on whether it is inside quotes,
//! which a shard starting mid-file can't know. The coordinator guesses each
//! boundary ([`guess_record_start`]), checks it against the shards' quote
//! counts, and corrects a wrong one with [`next_record_start`]. In valid CSV a
//! guess is wrong only when its window holds no telling quote.

use crate::fields::{Field, Key, Kind, Value};
use crate::index::is_blank;
use memchr::{memchr, memchr2_iter};

/// Where the next record starts, or the quote state to continue scanning from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scan {
    /// Offset in the buffer.
    Found(usize),
    /// No record starts in the buffer.
    NotFound {
        /// The buffer ended inside a quoted value.
        in_quote: bool,
    },
}

/// Finds the offset just past the first line break outside quotes in `buf`,
/// which starts inside a quoted value if `in_quote`.
pub fn next_record_start(buf: &[u8], in_quote: bool) -> Scan {
    let mut in_quote = in_quote;
    for hit in memchr2_iter(b'"', b'\n', buf) {
        if buf.get(hit) == Some(&b'"') {
            in_quote = !in_quote;
        } else if !in_quote {
            return Scan::Found(hit + 1);
        }
    }
    Scan::NotFound { in_quote }
}

/// Guesses the first record start in `window`, which begins one byte before a
/// proposed shard boundary. `None` means no line break to snap to.
///
/// Quotes inside a value come in pairs, so an odd run of quotes with a
/// separator on one side only must open or close a value; the state after it
/// decides which line breaks count. With no such run, the first line break is
/// used, which is wrong only if the whole window is inside one value.
pub fn guess_record_start(window: &[u8]) -> Option<usize> {
    match quote_state_evidence(window) {
        Some((after_run, in_quote)) => {
            match next_record_start(window.get(after_run..)?, in_quote) {
                Scan::Found(offset) => Some(after_run + offset),
                Scan::NotFound { .. } => None,
            }
        }
        None => memchr(b'\n', window).map(|p| p + 1),
    }
}

/// Returns the offset past the first quote run that must open or close a
/// value, and whether that offset is inside quotes.
fn quote_state_evidence(window: &[u8]) -> Option<(usize, bool)> {
    let is_separator = |b: Option<&u8>| matches!(b, Some(b',' | b'\n' | b'\r'));
    let mut from = 0;
    while let Some(found) = window.get(from..).and_then(|rest| memchr(b'"', rest)) {
        let run_start = from + found;
        let run_len = window
            .get(run_start..)
            .unwrap_or_default()
            .iter()
            .take_while(|&&b| b == b'"')
            .count();
        let run_end = run_start + run_len;
        from = run_end;
        // A run at either edge of the window may continue past it: no evidence.
        if run_start == 0 || run_end >= window.len() || run_len % 2 == 0 {
            continue;
        }
        let opens = is_separator(window.get(run_start - 1));
        let closes = is_separator(window.get(run_end));
        if opens != closes {
            return Some((run_end, opens));
        }
    }
    None
}

/// Returns the offset past the header, the first non-blank record, of `buf`
/// (the start of the file). `None` means it doesn't end within `buf`, unless
/// `at_end` says `buf` is the whole file.
pub fn header_end(buf: &[u8], at_end: bool) -> Option<usize> {
    let mut from = 0;
    loop {
        let rest = buf.get(from..)?;
        match next_record_start(rest, false) {
            Scan::Found(offset) => {
                let record = rest.get(..offset - 1).unwrap_or_default();
                from += offset;
                if !is_blank(record) {
                    return Some(from);
                }
            }
            Scan::NotFound { .. } => return (at_end && !is_blank(rest)).then_some(buf.len()),
        }
    }
}

/// The fields of one CSV record, by column. Never fails: a stray quote just
/// makes the rest of its field part of one value, as it does for records.
#[derive(Debug, Clone)]
pub struct CsvFields<'a> {
    buf: &'a [u8],
    pos: usize,
    column: usize,
    done: bool,
}

impl<'a> CsvFields<'a> {
    /// Fields of `record`, which starts outside quotes.
    pub fn new(record: &'a [u8]) -> Self {
        Self {
            buf: record,
            pos: 0,
            column: 0,
            done: false,
        }
    }
}

impl<'a> Iterator for CsvFields<'a> {
    type Item = Field<'a>;

    /// The next column's field. An empty record has one empty field.
    fn next(&mut self) -> Option<Self::Item> {
        if self.done {
            return None;
        }
        let rest = self.buf.get(self.pos..).unwrap_or_default();
        let mut in_quote = false;
        let mut len = rest.len();
        for hit in memchr2_iter(b'"', b',', rest) {
            if rest.get(hit) == Some(&b'"') {
                in_quote = !in_quote;
            } else if !in_quote {
                len = hit;
                break;
            }
        }
        let field = rest.get(..len).unwrap_or_default();
        self.done = len == rest.len();
        self.pos += len + 1;
        let value = match field {
            [b'"', inner @ .., b'"'] => Value {
                raw: inner,
                kind: Kind::Doubled,
            },
            _ => Value {
                raw: field,
                kind: Kind::Bare,
            },
        };
        let key = Key::Column(self.column);
        self.column += 1;
        Some(Field { key, value })
    }
}

/// Column names, read from a header record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CsvHeader {
    names: Vec<String>,
}

impl CsvHeader {
    /// Reads the names in `header`, the file's first record.
    pub fn parse(header: &[u8]) -> Self {
        let names = CsvFields::new(header)
            .map(|f| f.value.text().into_owned())
            .collect();
        Self { names }
    }

    /// `None` for a column past the header's last.
    pub fn name(&self, column: usize) -> Option<&str> {
        self.names.get(column).map(String::as_str)
    }

    /// The first column with this name.
    pub fn column(&self, name: &str) -> Option<usize> {
        self.names.iter().position(|n| n == name)
    }

    /// Every name, in column order.
    pub fn names(&self) -> &[String] {
        &self.names
    }
}

/// Commas in `record` outside quoted values.
pub fn unquoted_commas(record: &[u8]) -> usize {
    let mut in_quote = false;
    let mut commas = 0;
    for hit in memchr2_iter(b'"', b',', record) {
        if record.get(hit) == Some(&b'"') {
            in_quote = !in_quote;
        } else if !in_quote {
            commas += 1;
        }
    }
    commas
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::{find_records, RecordIndexer, RecordRule};

    const RULE: RecordRule = RecordRule::Csv;

    /// A CSV file with multi-line values, escaped quotes, CRLF and blank lines.
    fn sample(rows: usize) -> Vec<u8> {
        let mut v = b"ts,level,message\r\n".to_vec();
        for i in 0..rows {
            let line = match i % 5 {
                0 => format!("{i},INFO,\"line one\nline two, with comma\"\n"),
                1 => format!("{i},WARN,\"she said \"\"hi\"\"\"\r\n"),
                2 => format!("{i},INFO,plain\n\n"),
                3 => format!("{i},ERROR,\"\",\"\n\"\n"),
                _ => format!("{i},INFO,\"a,\"\"\nb\"\"\"\n"),
            };
            v.extend_from_slice(line.as_bytes());
        }
        v
    }

    fn index_from(data: &[u8], start: usize, end: usize, chunk: usize) -> crate::SparseIndex {
        let mut ix = RecordIndexer::new(start as u64, RULE);
        for c in data[start..end].chunks(chunk.max(1)) {
            ix.push(c);
        }
        ix.finish()
    }

    /// Record starts found by reading from the beginning.
    fn true_starts(data: &[u8]) -> Vec<usize> {
        let mut starts = vec![];
        let mut at = 0;
        while let Scan::Found(p) = next_record_start(&data[at..], false) {
            at += p;
            starts.push(at);
        }
        starts
    }

    #[test]
    fn quoted_line_breaks_do_not_end_records() {
        let data = sample(10);
        let ix = index_from(&data, 0, data.len(), data.len());
        assert_eq!(ix.records, 11); // header + 10
        assert_eq!(ix.quotes % 2, 0);
    }

    #[test]
    fn chunk_size_never_changes_the_result() {
        let data = sample(400);
        let reference = index_from(&data, 0, data.len(), data.len());
        for size in [1, 2, 3, 7, 64, 4096] {
            assert_eq!(
                index_from(&data, 0, data.len(), size),
                reference,
                "chunk {size}"
            );
        }
    }

    #[test]
    fn locate_then_find_records_round_trips_every_row() {
        let data = sample(300);
        let start = header_end(&data, true).unwrap();
        let ix = index_from(&data, start, data.len(), 11);
        assert_eq!(ix.records, 300);
        for row in 0..ix.records {
            let (off, skip) = ix.locate(row).unwrap();
            let buf = &data[off as usize..];
            let found = find_records(buf, skip, 1, true, RULE);
            let text = std::str::from_utf8(&buf[found[0].clone()]).unwrap();
            assert!(text.starts_with(&format!("{row},")), "row {row}: {text:?}");
            assert!(!text.ends_with('\r'));
        }
    }

    #[test]
    fn header_end_skips_leading_blank_lines() {
        assert_eq!(header_end(b"\n\r\na,b\nc,d\n", false), Some(7));
        assert_eq!(header_end(b"a,\"b\nc\",d\n1,2,3\n", false), Some(10));
        assert_eq!(header_end(b"a,b", false), None);
        assert_eq!(header_end(b"a,b", true), Some(3));
        assert_eq!(header_end(b"\n\n", true), None);
    }

    #[test]
    fn guess_matches_the_truth_at_every_offset() {
        let data = sample(200);
        let truth = true_starts(&data);
        for proposed in 1..data.len() - 1 {
            let window = &data[proposed - 1..(proposed + 4096).min(data.len())];
            let Some(found) = guess_record_start(window) else {
                continue;
            };
            let at = proposed - 1 + found;
            // Every quote in the sample is telling, so every guess is a real start.
            assert!(truth.contains(&at), "proposed {proposed} guessed {at}");
            assert!(at >= proposed);
        }
    }

    #[test]
    fn guess_without_evidence_takes_the_first_line_break() {
        assert_eq!(guess_record_start(b"xa,b\nc,d\n"), Some(5));
        assert_eq!(guess_record_start(b"no line break"), None);
    }

    #[test]
    fn scanning_carries_quote_state_across_buffers() {
        assert_eq!(
            next_record_start(b"a\"b\n", false),
            Scan::NotFound { in_quote: true }
        );
        assert_eq!(next_record_start(b"c\"\nd", true), Scan::Found(3));
    }

    fn columns(record: &str) -> Vec<(usize, Kind, String)> {
        CsvFields::new(record.as_bytes())
            .map(|f| {
                let Key::Column(c) = f.key else {
                    panic!("CSV keys are columns")
                };
                (c, f.value.kind, f.value.text().into_owned())
            })
            .collect()
    }

    #[test]
    fn fields_split_on_commas_outside_quotes() {
        let got = columns("a,\"b,c\",\"say \"\"hi\"\"\",,\"line\nbreak\",\"\"");
        let want = [
            (0, Kind::Bare, "a"),
            (1, Kind::Doubled, "b,c"),
            (2, Kind::Doubled, "say \"hi\""),
            (3, Kind::Bare, ""),
            (4, Kind::Doubled, "line\nbreak"),
            (5, Kind::Doubled, ""),
        ];
        let want: Vec<_> = want
            .iter()
            .map(|(c, k, t)| (*c, *k, t.to_string()))
            .collect();
        assert_eq!(got, want);
        assert_eq!(columns("").len(), 1);
        assert_eq!(columns("x,").len(), 2);
    }

    #[test]
    fn header_names_columns() {
        let header = CsvHeader::parse(b"ts,\"level\",msg");
        assert_eq!(header.name(1), Some("level"));
        assert_eq!(header.column("msg"), Some(2));
        assert_eq!(header.name(3), None);
    }

    #[test]
    fn commas_inside_quotes_are_not_counted() {
        assert_eq!(unquoted_commas(b"a,\"b,c\",d"), 2);
        assert_eq!(unquoted_commas(b"\"x\"\"y,z\",1"), 1);
    }

    #[test]
    fn sharded_indexing_with_checked_starts_matches_single_pass() {
        let data = sample(3000);
        let start = header_end(&data, true).unwrap();
        let whole = index_from(&data, start, data.len(), 4096);
        let mut starts = vec![start];
        for k in 1..7 {
            let nominal = start + (data.len() - start) * k / 7;
            let window = &data[nominal - 1..];
            starts.push(nominal - 1 + guess_record_start(window).unwrap());
        }
        starts.push(data.len());
        let parts: Vec<_> = starts
            .windows(2)
            .map(|w| index_from(&data, w[0], w[1], 4096))
            .collect();
        let mut quotes_before = 0;
        for part in &parts {
            assert_eq!(quotes_before % 2, 0, "a shard starts inside quotes");
            quotes_before += part.quotes;
        }
        assert_eq!(parts.iter().map(|p| p.records).sum::<u64>(), whole.records);
    }
}
