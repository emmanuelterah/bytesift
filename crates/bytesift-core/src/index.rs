//! Finding records in log files.
//!
//! The index keeps the start of every 64th record, not every record: 1 MB
//! instead of 128 MB for 8 million records. Any other record is reached by
//! jumping to the nearest saved start and walking forward a few KB.
//!
//! Indexing and reading share one definition of a record: text up to a line
//! break (outside quotes, for CSV), not empty or only `\r`, with a trailing `\r`
//! dropped. Blank records get no row number.

use crate::csv::{self, Scan};
use crate::format::Format;
use core::ops::Range;
use memchr::{memchr2_iter, memchr_iter};

/// A start is saved for every this many records.
pub const CHECKPOINT_EVERY: u64 = 64;

/// The most of one record a visitor is shown. A record split across chunks is
/// copied to be shown whole, so this caps the copy for a crafted file with no
/// line breaks.
pub const MAX_VISIT_BYTES: usize = 1 << 20;

/// Where records end.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecordRule {
    /// At every line break: JSON lines, logfmt, plain text.
    Lines,
    /// At line breaks outside double-quoted values (RFC 4180).
    Csv,
}

impl RecordRule {
    /// The rule `format` uses.
    pub fn for_format(format: Format) -> Self {
        match format {
            Format::Csv => RecordRule::Csv,
            Format::Jsonl | Format::Logfmt | Format::Text => RecordRule::Lines,
        }
    }
}

/// The finished index for one shard's byte range.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SparseIndex {
    /// File offsets of records 0, 64, 128, ...
    pub checkpoints: Vec<u64>,
    /// Records in the range.
    pub records: u64,
    /// First byte of the range.
    pub start: u64,
    /// Byte just past the range.
    pub end: u64,
    /// `"` bytes in the range under the CSV rule, else 0. An odd total before a
    /// shard means it starts inside a quoted value.
    pub quotes: u64,
}

impl SparseIndex {
    /// Returns the nearest saved offset at or before shard-local `row` and how
    /// many records to skip from there, or `None` past the last record.
    pub fn locate(&self, row: u64) -> Option<(u64, u32)> {
        if row >= self.records {
            return None;
        }
        let checkpoint = usize::try_from(row / CHECKPOINT_EVERY).ok()?;
        let offset = *self.checkpoints.get(checkpoint)?;
        let skip = u32::try_from(row % CHECKPOINT_EVERY).ok()?;
        Some((offset, skip))
    }

    /// Heap bytes held by the saved offsets.
    pub fn heap_bytes(&self) -> usize {
        self.checkpoints.capacity() * core::mem::size_of::<u64>()
    }
}

/// Builds a [`SparseIndex`] from the chunks of one byte range, pushed in order.
/// Only offsets are tracked, so a record split across chunks is never copied.
#[derive(Debug)]
pub struct RecordIndexer {
    rule: RecordRule,
    start: u64,
    next_chunk_at: u64,
    record_start: u64,
    /// Empty or only `\r` so far.
    record_is_blank: bool,
    in_quote: bool,
    /// Counted under the CSV rule only.
    quotes: u64,
    records: u64,
    checkpoints: Vec<u64>,
    /// The part of the current record seen in earlier chunks, when visiting.
    carry: Vec<u8>,
}

impl RecordIndexer {
    /// Starts an index at `start`, which must be a record start: for CSV, also
    /// outside quotes.
    pub fn new(start: u64, rule: RecordRule) -> Self {
        Self {
            rule,
            start,
            next_chunk_at: start,
            record_start: start,
            record_is_blank: true,
            in_quote: false,
            quotes: 0,
            records: 0,
            checkpoints: Vec::new(),
            carry: Vec::new(),
        }
    }

    /// Like [`new`](Self::new), reserving room for about `estimated_records`
    /// so the offset list is allocated once.
    pub fn with_estimated_records(start: u64, rule: RecordRule, estimated_records: u64) -> Self {
        let mut indexer = Self::new(start, rule);
        let slots = estimated_records / CHECKPOINT_EVERY + 1;
        indexer
            .checkpoints
            .reserve(usize::try_from(slots).unwrap_or(0));
        indexer
    }

    /// Indexes the next chunk of the range.
    pub fn push(&mut self, chunk: &[u8]) {
        self.push_inner::<false>(chunk, &mut |_| {});
    }

    /// Like [`push`](Self::push), also calling `visit` with every record that
    /// ends in `chunk`, in row order, exactly as [`find_records`] would return
    /// it. A record longer than [`MAX_VISIT_BYTES`] is shown cut to that.
    pub fn push_visiting(&mut self, chunk: &[u8], visit: &mut impl FnMut(&[u8])) {
        self.push_inner::<true>(chunk, visit);
    }

    /// `VISIT` is a constant, so plain indexing compiles without the visiting.
    fn push_inner<const VISIT: bool>(&mut self, chunk: &[u8], visit: &mut impl FnMut(&[u8])) {
        match self.rule {
            RecordRule::Lines => self.push_lines::<VISIT>(chunk, visit),
            RecordRule::Csv => self.push_csv::<VISIT>(chunk, visit),
        }
        self.next_chunk_at += chunk.len() as u64;
    }

    /// Every line break ends a record.
    fn push_lines<const VISIT: bool>(&mut self, chunk: &[u8], visit: &mut impl FnMut(&[u8])) {
        let mut segment_start = 0;
        for newline in memchr_iter(b'\n', chunk) {
            self.end_record_at::<VISIT>(chunk, segment_start, newline, visit);
            segment_start = newline + 1;
        }
        self.note_tail::<VISIT>(chunk, segment_start);
    }

    /// Every `"` flips the quote state; an escaped `""` flips twice, so it needs
    /// no special case.
    fn push_csv<const VISIT: bool>(&mut self, chunk: &[u8], visit: &mut impl FnMut(&[u8])) {
        let mut segment_start = 0;
        for hit in memchr2_iter(b'"', b'\n', chunk) {
            if chunk.get(hit) == Some(&b'"') {
                self.in_quote = !self.in_quote;
                self.quotes += 1;
                self.record_is_blank = false;
            } else if !self.in_quote {
                self.end_record_at::<VISIT>(chunk, segment_start, hit, visit);
                segment_start = hit + 1;
            }
        }
        self.note_tail::<VISIT>(chunk, segment_start);
    }

    /// Ends the record at the line break `newline`, counting it unless blank.
    /// Its part in `chunk` began at `segment_start`.
    fn end_record_at<const VISIT: bool>(
        &mut self,
        chunk: &[u8],
        segment_start: usize,
        newline: usize,
        visit: &mut impl FnMut(&[u8]),
    ) {
        let segment = chunk.get(segment_start..newline).unwrap_or_default();
        if self.record_is_blank && !is_blank(segment) {
            self.record_is_blank = false;
        }
        if !self.record_is_blank {
            self.complete_record();
            if VISIT {
                let record = if self.record_start >= self.next_chunk_at {
                    segment
                } else {
                    append_capped(&mut self.carry, segment);
                    &self.carry
                };
                let end = trim_cr(0..record.len(), record).end;
                visit(record.get(..end).unwrap_or_default());
            }
        }
        if VISIT {
            self.carry.clear();
        }
        self.record_start = self.next_chunk_at + newline as u64 + 1;
        self.record_is_blank = true;
    }

    /// Notes whether the unfinished record at the end of `chunk` has content,
    /// and keeps it for the visitor.
    fn note_tail<const VISIT: bool>(&mut self, chunk: &[u8], segment_start: usize) {
        let tail = chunk.get(segment_start..).unwrap_or_default();
        if self.record_is_blank && !is_blank(tail) {
            self.record_is_blank = false;
        }
        if VISIT {
            append_capped(&mut self.carry, tail);
        }
    }

    /// Saves the record's start if it is a checkpoint.
    fn complete_record(&mut self) {
        if self.records % CHECKPOINT_EVERY == 0 {
            self.checkpoints.push(self.record_start);
        }
        self.records += 1;
    }

    /// Records completed so far; one still waiting for its line break is not.
    pub fn records_so_far(&self) -> u64 {
        self.records
    }

    /// Bytes pushed so far.
    pub fn bytes_so_far(&self) -> u64 {
        self.next_chunk_at - self.start
    }

    /// Completes the index, counting a last record with no line break or with a
    /// quoted value that never closes. Frees unused reserved memory.
    pub fn finish(self) -> SparseIndex {
        self.finish_visiting(&mut |_| {})
    }

    /// Like [`finish`](Self::finish), showing `visit` the last record if it
    /// had no line break.
    pub fn finish_visiting(mut self, visit: &mut impl FnMut(&[u8])) -> SparseIndex {
        if !self.record_is_blank {
            self.complete_record();
            let end = trim_cr(0..self.carry.len(), &self.carry).end;
            visit(self.carry.get(..end).unwrap_or_default());
        }
        self.checkpoints.shrink_to_fit();
        SparseIndex {
            checkpoints: self.checkpoints,
            records: self.records,
            start: self.start,
            end: self.next_chunk_at,
            quotes: self.quotes,
        }
    }
}

/// Appends as much of `bytes` as fits under [`MAX_VISIT_BYTES`].
fn append_capped(carry: &mut Vec<u8>, bytes: &[u8]) {
    let room = MAX_VISIT_BYTES.saturating_sub(carry.len());
    carry.extend_from_slice(bytes.get(..room.min(bytes.len())).unwrap_or_default());
}

/// Empty or only `\r`.
pub(crate) fn is_blank(segment: &[u8]) -> bool {
    segment.iter().all(|&b| b == b'\r')
}

/// Drops one trailing `\r` from `range` of `buf`.
fn trim_cr(range: Range<usize>, buf: &[u8]) -> Range<usize> {
    let ends_with_cr = range.end > range.start && buf.get(range.end - 1) == Some(&b'\r');
    if ends_with_cr {
        range.start..range.end - 1
    } else {
        range
    }
}

/// Skips `skip` records of `buf`, which starts at a record boundary, and returns
/// the ranges of up to `max` that follow, without line break or trailing `\r`.
///
/// A last record with no line break is included only if `at_end` says `buf`
/// runs to the end of the range. Fewer than `max` without `at_end` means `buf`
/// was too short: read more and call again.
pub fn find_records(
    buf: &[u8],
    skip: u32,
    max: usize,
    at_end: bool,
    rule: RecordRule,
) -> Vec<Range<usize>> {
    match rule {
        RecordRule::Lines => collect_records(buf, skip, max, at_end, memchr_iter(b'\n', buf)),
        RecordRule::Csv => collect_records(buf, skip, max, at_end, memchr2_iter(b'"', b'\n', buf)),
    }
}

/// [`find_records`] over the line breaks (and, for CSV, quotes) in `hits`.
/// Generic, so each rule compiles its own loop with no per-byte dispatch.
fn collect_records(
    buf: &[u8],
    skip: u32,
    max: usize,
    at_end: bool,
    hits: impl Iterator<Item = usize>,
) -> Vec<Range<usize>> {
    let mut found = Vec::with_capacity(max.min(1024));
    if max == 0 {
        return found;
    }
    let mut to_skip = skip;
    let mut take = |range: Range<usize>, found: &mut Vec<Range<usize>>| {
        if is_blank(buf.get(range.clone()).unwrap_or_default()) {
            return;
        }
        if to_skip > 0 {
            to_skip -= 1;
        } else {
            found.push(trim_cr(range, buf));
        }
    };
    let mut record_start = 0;
    let mut in_quote = false;
    for hit in hits {
        if buf.get(hit) == Some(&b'"') {
            in_quote = !in_quote;
            continue;
        }
        if in_quote {
            continue;
        }
        take(record_start..hit, &mut found);
        if found.len() == max {
            return found;
        }
        record_start = hit + 1;
    }
    if at_end {
        take(record_start..buf.len(), &mut found);
    }
    found
}

/// Returns the offset just past the line break ending the record `buf` starts
/// in. `in_quote` (CSV only) says whether `buf` starts inside a quoted value.
/// Used to step over a record too long to read whole.
pub fn next_record_start(buf: &[u8], in_quote: bool, rule: RecordRule) -> Scan {
    match rule {
        RecordRule::Lines => memchr::memchr(b'\n', buf)
            .map_or(Scan::NotFound { in_quote: false }, |p| Scan::Found(p + 1)),
        RecordRule::Csv => csv::next_record_start(buf, in_quote),
    }
}

/// Returns the first record start in `window`, under the lines rule, or `None`
/// if it has no line break (read a larger window).
///
/// `window` begins one byte before the proposed shard boundary, so a boundary
/// already following a line break stays put.
pub fn first_record_start(window: &[u8], at_file_start: bool) -> Option<usize> {
    if at_file_start {
        return Some(0);
    }
    memchr::memchr(b'\n', window).map(|p| p + 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index_in_chunks(data: &[u8], chunk: usize) -> SparseIndex {
        let mut ix = RecordIndexer::new(0, RecordRule::Lines);
        for c in data.chunks(chunk.max(1)) {
            ix.push(c);
        }
        ix.finish()
    }

    fn lines(n: usize) -> Vec<u8> {
        let mut v = Vec::new();
        for i in 0..n {
            v.extend_from_slice(format!("{{\"i\":{i}}}\n").as_bytes());
        }
        v
    }

    fn texts<'a>(buf: &'a [u8], ranges: &[Range<usize>]) -> Vec<&'a str> {
        ranges
            .iter()
            .map(|r| std::str::from_utf8(&buf[r.clone()]).unwrap())
            .collect()
    }

    #[test]
    fn counts_records_with_and_without_trailing_newline() {
        assert_eq!(index_in_chunks(b"a\nb\nc\n", 4).records, 3);
        assert_eq!(index_in_chunks(b"a\nb\nc", 4).records, 3);
        assert_eq!(index_in_chunks(b"", 4).records, 0);
    }

    #[test]
    fn skips_blank_and_crlf_blank_lines() {
        let ix = index_in_chunks(b"\n\na\r\n\r\n\nb\n\r", 3);
        assert_eq!(ix.records, 2);
        assert_eq!(ix.checkpoints, vec![2]);
    }

    #[test]
    fn chunk_size_never_changes_the_result() {
        let data = lines(1000);
        let reference = index_in_chunks(&data, data.len());
        for size in [1, 2, 3, 7, 64, 4096] {
            assert_eq!(index_in_chunks(&data, size), reference, "chunk {size}");
        }
        assert_eq!(reference.records, 1000);
        assert_eq!(reference.checkpoints.len(), 16); // ceil(1000 / 64)
    }

    #[test]
    fn visiting_shows_what_find_records_finds_at_any_chunk_size() {
        let mut data = lines(300);
        data.extend_from_slice(b"\r\n\n  spaced \r\nlast\r");
        for rule in [RecordRule::Lines, RecordRule::Csv] {
            let want: Vec<Vec<u8>> = find_records(&data, 0, usize::MAX, true, rule)
                .into_iter()
                .map(|r| data[r].to_vec())
                .collect();
            for size in [1, 2, 7, 64, 4096] {
                let mut seen = Vec::new();
                let mut ix = RecordIndexer::new(0, rule);
                for c in data.chunks(size) {
                    ix.push_visiting(c, &mut |r| seen.push(r.to_vec()));
                }
                let index = ix.finish_visiting(&mut |r| seen.push(r.to_vec()));
                assert_eq!(seen, want, "{rule:?} chunk {size}");
                assert_eq!(index.records as usize, want.len());
            }
        }
    }

    #[test]
    fn visiting_caps_one_huge_record() {
        let data = vec![b'x'; MAX_VISIT_BYTES + 10];
        let mut longest = 0;
        let mut ix = RecordIndexer::new(0, RecordRule::Lines);
        for c in data.chunks(4096) {
            ix.push_visiting(c, &mut |r| longest = longest.max(r.len()));
        }
        ix.finish_visiting(&mut |r| longest = longest.max(r.len()));
        assert_eq!(longest, MAX_VISIT_BYTES);
    }

    #[test]
    fn locate_then_find_records_round_trips_every_row() {
        let mut data = lines(500);
        let at = memchr_iter(b'\n', &data).nth(9).unwrap() + 1;
        data.splice(at..at, b"\n\r\n".iter().copied());
        let ix = index_in_chunks(&data, 13);
        assert_eq!(ix.records, 500);
        for row in 0..ix.records {
            let (off, skip) = ix.locate(row).unwrap();
            let buf = &data[off as usize..];
            let found = find_records(buf, skip, 1, true, RecordRule::Lines);
            assert_eq!(
                texts(buf, &found),
                vec![format!("{{\"i\":{row}}}")],
                "row {row}"
            );
        }
        assert!(ix.locate(500).is_none());
    }

    #[test]
    fn find_records_returns_a_whole_page_in_one_call() {
        let data = lines(300);
        let ix = index_in_chunks(&data, 4096);
        let (off, skip) = ix.locate(70).unwrap();
        let buf = &data[off as usize..];
        let found = find_records(buf, skip, 200, true, RecordRule::Lines);
        assert_eq!(found.len(), 200);
        let got = texts(buf, &found);
        assert_eq!(got[0], "{\"i\":70}");
        assert_eq!(got[199], "{\"i\":269}");
    }

    #[test]
    fn find_records_trims_cr_and_skips_blank_lines() {
        let buf = b"a\r\n\r\n\nb\r\nc";
        assert_eq!(
            texts(buf, &find_records(buf, 0, 10, true, RecordRule::Lines)),
            vec!["a", "b", "c"]
        );
        assert_eq!(
            texts(buf, &find_records(buf, 1, 10, true, RecordRule::Lines)),
            vec!["b", "c"]
        );
    }

    #[test]
    fn find_records_holds_back_a_cut_record() {
        assert_eq!(
            find_records(b"a\nbbb", 0, 5, false, RecordRule::Lines).len(),
            1
        );
        assert_eq!(
            find_records(b"a\nbbb", 0, 5, true, RecordRule::Lines).len(),
            2
        );
        assert!(find_records(b"a\nb\n", 0, 0, true, RecordRule::Lines).is_empty());
    }

    #[test]
    fn next_record_start_follows_the_rule() {
        let buf = b"a,\"x\ny\"\nb\n";
        assert_eq!(
            next_record_start(buf, false, RecordRule::Lines),
            Scan::Found(5)
        );
        assert_eq!(
            next_record_start(buf, false, RecordRule::Csv),
            Scan::Found(8)
        );
        assert_eq!(
            next_record_start(b"abc", false, RecordRule::Lines),
            Scan::NotFound { in_quote: false }
        );
    }

    #[test]
    fn first_record_start_snaps_forward() {
        assert_eq!(first_record_start(b"\nabc\n", false), Some(1));
        assert_eq!(first_record_start(b"xabc\ndef", false), Some(5));
        assert_eq!(first_record_start(b"no newline", false), None);
        assert_eq!(first_record_start(b"abc", true), Some(0));
    }

    #[test]
    fn sharded_indexing_matches_single_pass() {
        let data = lines(3000);
        let whole = index_in_chunks(&data, 4096);
        let n_shards = 5;
        let mut starts = vec![0usize];
        for k in 1..n_shards {
            let nominal = data.len() * k / n_shards;
            let w = &data[nominal - 1..];
            starts.push(nominal - 1 + first_record_start(w, false).unwrap());
        }
        starts.push(data.len());
        let mut total = 0;
        for w in starts.windows(2) {
            let mut ix = RecordIndexer::new(w[0] as u64, RecordRule::Lines);
            ix.push(&data[w[0]..w[1]]);
            total += ix.finish().records;
        }
        assert_eq!(total, whole.records);
    }
}
