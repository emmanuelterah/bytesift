//! Finding records in newline-separated files (JSON lines, logfmt).
//!
//! Instead of remembering where every record starts (16 bytes each), the index
//! remembers where every 64th record starts. To reach any other record it jumps
//! to the nearest saved position and walks forward, reading a few KB at most.
//! For 8 million records the index is about 1 MB instead of 128 MB.
//!
//! One rule defines a record, and both indexing and reading follow it: a record
//! is the text between two line breaks that is neither empty nor only `\r`.
//! Blank lines are skipped and get no row number. A trailing `\r` is not part of
//! the record.

use core::ops::Range;
use memchr::memchr_iter;

/// A saved position is kept for every this many records.
pub const CHECKPOINT_EVERY: u64 = 64;

/// The finished index for one shard's byte range.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SparseIndex {
    /// Byte offsets, from the start of the file, of records 0, 64, 128, ...
    pub checkpoints: Vec<u64>,
    /// Number of records in the range.
    pub records: u64,
    /// Offset of the first byte of the range.
    pub start: u64,
    /// Offset just past the last byte of the range.
    pub end: u64,
}

impl SparseIndex {
    /// Finds where to start reading for shard-local `row`.
    /// Returns the nearest saved offset at or before it and how many records to
    /// skip from there, or `None` if `row` is past the last record.
    pub fn locate(&self, row: u64) -> Option<(u64, u32)> {
        if row >= self.records {
            return None;
        }
        let checkpoint = usize::try_from(row / CHECKPOINT_EVERY).ok()?;
        let offset = *self.checkpoints.get(checkpoint)?;
        // The remainder is below CHECKPOINT_EVERY (64), so it always fits.
        let skip = u32::try_from(row % CHECKPOINT_EVERY).ok()?;
        Some((offset, skip))
    }

    /// Returns how many bytes of memory the saved offsets occupy.
    pub fn heap_bytes(&self) -> usize {
        self.checkpoints.capacity() * core::mem::size_of::<u64>()
    }
}

/// Builds a [`SparseIndex`] from the consecutive chunks of one byte range.
///
/// Feed chunks in order with [`push`](Self::push), then call
/// [`finish`](Self::finish). Only offsets are tracked, so a record split across
/// two chunks needs no copying.
#[derive(Debug)]
pub struct NewlineIndexer {
    /// Offset of the first byte of the range.
    start: u64,
    /// Offset of the first byte of the next chunk.
    next_chunk_at: u64,
    /// Offset where the record currently being read began.
    record_start: u64,
    /// Whether the record being read is, so far, empty or only `\r`.
    record_is_blank: bool,
    /// Records completed so far.
    records: u64,
    /// Saved offsets so far.
    checkpoints: Vec<u64>,
}

impl NewlineIndexer {
    /// Starts an index for a range beginning at `start`.
    /// `start` must be the first byte of a record (or of the file).
    pub fn new(start: u64) -> Self {
        Self {
            start,
            next_chunk_at: start,
            record_start: start,
            record_is_blank: true,
            records: 0,
            checkpoints: Vec::new(),
        }
    }

    /// Starts an index like [`new`](Self::new), reserving room for about
    /// `estimated_records` records so the offset list is allocated once.
    pub fn with_estimated_records(start: u64, estimated_records: u64) -> Self {
        let mut indexer = Self::new(start);
        let slots = estimated_records / CHECKPOINT_EVERY + 1;
        indexer
            .checkpoints
            .reserve(usize::try_from(slots).unwrap_or(0));
        indexer
    }

    /// Reads the next chunk of the range and records every record that ends in it.
    pub fn push(&mut self, chunk: &[u8]) {
        let mut segment_start = 0;
        for newline in memchr_iter(b'\n', chunk) {
            let segment = chunk.get(segment_start..newline).unwrap_or_default();
            if self.record_is_blank && !is_blank(segment) {
                self.record_is_blank = false;
            }
            if !self.record_is_blank {
                self.complete_record();
            }
            self.record_start = self.next_chunk_at + newline as u64 + 1;
            self.record_is_blank = true;
            segment_start = newline + 1;
        }
        let tail = chunk.get(segment_start..).unwrap_or_default();
        if self.record_is_blank && !is_blank(tail) {
            self.record_is_blank = false;
        }
        self.next_chunk_at += chunk.len() as u64;
    }

    /// Counts the record that just ended, saving its offset if it is a checkpoint.
    fn complete_record(&mut self) {
        if self.records % CHECKPOINT_EVERY == 0 {
            self.checkpoints.push(self.record_start);
        }
        self.records += 1;
    }

    /// Returns how many records have been completed so far.
    /// A record still waiting for its line break is not counted yet.
    pub fn records_so_far(&self) -> u64 {
        self.records
    }

    /// Returns how many bytes have been read so far.
    pub fn bytes_so_far(&self) -> u64 {
        self.next_chunk_at - self.start
    }

    /// Completes the index. A last record with no final line break is counted.
    /// Unused reserved memory is released.
    pub fn finish(mut self) -> SparseIndex {
        if !self.record_is_blank {
            self.complete_record();
        }
        self.checkpoints.shrink_to_fit();
        SparseIndex {
            checkpoints: self.checkpoints,
            records: self.records,
            start: self.start,
            end: self.next_chunk_at,
        }
    }
}

/// Returns true if `segment` is empty or only `\r` bytes.
fn is_blank(segment: &[u8]) -> bool {
    segment.iter().all(|&b| b == b'\r')
}

/// Returns `segment` without one trailing `\r`, as a range within its buffer.
fn trim_cr(range: Range<usize>, buf: &[u8]) -> Range<usize> {
    let ends_with_cr = range.end > range.start && buf.get(range.end - 1) == Some(&b'\r');
    if ends_with_cr {
        range.start..range.end - 1
    } else {
        range
    }
}

/// Finds records in `buf`, which must start at a record boundary.
///
/// Skips the first `skip` records, then returns the byte ranges of up to `max`
/// records that follow, in order, without line breaks or trailing `\r`.
/// A last record with no line break after it is included only when `at_end` is
/// true, meaning `buf` runs to the end of the range. Fewer than `max` ranges
/// with `at_end` false means `buf` was too short: read more and call again.
pub fn find_records(buf: &[u8], skip: u32, max: usize, at_end: bool) -> Vec<Range<usize>> {
    let mut found = Vec::with_capacity(max.min(1024));
    if max == 0 {
        return found;
    }
    let mut to_skip = skip;
    let mut segment_start = 0;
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
    for newline in memchr_iter(b'\n', buf) {
        take(segment_start..newline, &mut found);
        if found.len() == max {
            return found;
        }
        segment_start = newline + 1;
    }
    if at_end {
        take(segment_start..buf.len(), &mut found);
    }
    found
}

/// Finds the first record start in `window`, to move a shard boundary onto one.
///
/// `window` must begin one byte before the proposed boundary, so a boundary that
/// already follows a line break stays where it is. Pass `at_file_start` for a
/// boundary at offset 0. Returns the start as an offset within `window`, or
/// `None` if `window` contains no line break (read a larger window).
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
        let mut ix = NewlineIndexer::new(0);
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
    fn locate_then_find_records_round_trips_every_row() {
        let mut data = lines(500);
        // Insert blank and CRLF-blank lines right after the 10th line.
        let at = memchr_iter(b'\n', &data).nth(9).unwrap() + 1;
        data.splice(at..at, b"\n\r\n".iter().copied());
        let ix = index_in_chunks(&data, 13);
        assert_eq!(ix.records, 500);
        for row in 0..ix.records {
            let (off, skip) = ix.locate(row).unwrap();
            let buf = &data[off as usize..];
            let found = find_records(buf, skip, 1, true);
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
        let found = find_records(buf, skip, 200, true);
        assert_eq!(found.len(), 200);
        let got = texts(buf, &found);
        assert_eq!(got[0], "{\"i\":70}");
        assert_eq!(got[199], "{\"i\":269}");
    }

    #[test]
    fn find_records_trims_cr_and_skips_blank_lines() {
        let buf = b"a\r\n\r\n\nb\r\nc";
        assert_eq!(
            texts(buf, &find_records(buf, 0, 10, true)),
            vec!["a", "b", "c"]
        );
        assert_eq!(texts(buf, &find_records(buf, 1, 10, true)), vec!["b", "c"]);
    }

    #[test]
    fn find_records_holds_back_a_cut_record() {
        assert_eq!(find_records(b"a\nbbb", 0, 5, false).len(), 1);
        assert_eq!(find_records(b"a\nbbb", 0, 5, true).len(), 2);
        assert!(find_records(b"a\nb\n", 0, 0, true).is_empty());
    }

    #[test]
    fn first_record_start_snaps_forward() {
        // The window starts one byte before the proposed boundary.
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
            let mut ix = NewlineIndexer::new(w[0] as u64);
            ix.push(&data[w[0]..w[1]]);
            total += ix.finish().records;
        }
        assert_eq!(total, whole.records);
    }
}
