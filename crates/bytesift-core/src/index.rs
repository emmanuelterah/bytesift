//! Sparse checkpoint index over newline-delimited records (JSONL, logfmt).
//!
//! Instead of storing every record's `[start, end]` (16 bytes/record), the
//! index stores the absolute byte offset of every 64th record. Row `r` is found
//! by reading from `checkpoints[r / 64]` and skipping `r % 64` records, which
//! touches at most a few KB. For 8M records that is ~1 MB instead of 128 MB.
//!
//! Record rule (shared by indexing and lookup, so they can never disagree):
//! a record is a maximal run of bytes between `\n` separators that is not
//! empty and not just `\r`. Blank lines are skipped and do not get row numbers.

use memchr::memchr_iter;

/// One checkpoint every this many records.
pub const CHECKPOINT_EVERY: u64 = 64;

/// The finished index for one shard's byte range.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SparseIndex {
    /// Absolute byte offset of records 0, 64, 128, ...
    pub checkpoints: Vec<u64>,
    /// Number of non-blank records in the range.
    pub records: u64,
    /// Absolute start of the indexed range.
    pub start: u64,
    /// Absolute end (exclusive) of the indexed range.
    pub end: u64,
}

impl SparseIndex {
    /// Where to start reading for `row`, and how many records to skip there.
    pub fn locate(&self, row: u64) -> Option<(u64, u32)> {
        if row >= self.records {
            return None;
        }
        let cp = (row / CHECKPOINT_EVERY) as usize;
        Some((self.checkpoints[cp], (row % CHECKPOINT_EVERY) as u32))
    }

    /// Heap bytes used by the index itself.
    pub fn heap_bytes(&self) -> usize {
        self.checkpoints.capacity() * std::mem::size_of::<u64>()
    }
}

/// Streaming indexer: feed consecutive chunks of one shard's range with
/// [`push`](Self::push), then call [`finish`](Self::finish).
///
/// Only absolute offsets are tracked, so a record split across two chunks
/// needs no residual buffer here. (Field extraction in M2 will carry one.)
#[derive(Debug)]
pub struct NewlineIndexer {
    start: u64,
    /// Absolute offset of the first byte of the next chunk.
    base: u64,
    /// Absolute offset where the currently open record began.
    record_start: u64,
    /// Whether the open record so far is only `\r` (or empty).
    open_is_blank: bool,
    records: u64,
    checkpoints: Vec<u64>,
}

impl NewlineIndexer {
    /// `start` must be the absolute offset of a record boundary.
    pub fn new(start: u64) -> Self {
        Self {
            start,
            base: start,
            record_start: start,
            open_is_blank: true,
            records: 0,
            checkpoints: Vec::new(),
        }
    }

    /// Pre-size the checkpoint vector from an estimate, so it never doubles.
    pub fn with_estimated_records(start: u64, estimated_records: u64) -> Self {
        let mut s = Self::new(start);
        s.checkpoints
            .reserve((estimated_records / CHECKPOINT_EVERY + 1) as usize);
        s
    }

    pub fn push(&mut self, chunk: &[u8]) {
        let mut seg_from = 0usize;
        for nl in memchr_iter(b'\n', chunk) {
            if self.open_is_blank && !is_blank(&chunk[seg_from..nl]) {
                self.open_is_blank = false;
            }
            if !self.open_is_blank {
                self.close_record();
            }
            self.record_start = self.base + nl as u64 + 1;
            self.open_is_blank = true;
            seg_from = nl + 1;
        }
        if self.open_is_blank && !is_blank(&chunk[seg_from..]) {
            self.open_is_blank = false;
        }
        self.base += chunk.len() as u64;
    }

    fn close_record(&mut self) {
        if self.records % CHECKPOINT_EVERY == 0 {
            self.checkpoints.push(self.record_start);
        }
        self.records += 1;
    }

    /// Records closed so far (the open tail record is not counted yet).
    pub fn records_so_far(&self) -> u64 {
        self.records
    }

    /// Bytes consumed so far.
    pub fn bytes_so_far(&self) -> u64 {
        self.base - self.start
    }

    pub fn finish(mut self) -> SparseIndex {
        if !self.open_is_blank {
            self.close_record();
        }
        self.checkpoints.shrink_to_fit();
        SparseIndex {
            checkpoints: self.checkpoints,
            records: self.records,
            start: self.start,
            end: self.base,
        }
    }
}

/// True if `seg` is empty or only `\r` bytes (CRLF line endings, blank lines).
#[inline]
fn is_blank(seg: &[u8]) -> bool {
    seg.iter().all(|&b| b == b'\r')
}

/// Strip one trailing `\r`.
#[inline]
fn trim_cr(rec: &[u8]) -> &[u8] {
    rec.strip_suffix(b"\r").unwrap_or(rec)
}

/// Return the `n`-th non-blank record in `buf`, using the same rule as the
/// indexer. `buf` must start at a record boundary (a checkpoint offset).
///
/// Returns `None` if `buf` ends before the record is complete; the caller
/// should read more bytes and retry. Pass `at_eof = true` when `buf` runs to
/// the end of the shard, so a final record without `\n` is accepted.
pub fn nth_record(buf: &[u8], n: u32, at_eof: bool) -> Option<&[u8]> {
    let mut seen = 0u32;
    let mut from = 0usize;
    for nl in memchr_iter(b'\n', buf) {
        let seg = &buf[from..nl];
        if !is_blank(seg) {
            if seen == n {
                return Some(trim_cr(seg));
            }
            seen += 1;
        }
        from = nl + 1;
    }
    if at_eof {
        let seg = &buf[from..];
        if !is_blank(seg) && seen == n {
            return Some(trim_cr(seg));
        }
    }
    None
}

/// Offset of the first record start in `window`, for snapping a shard's
/// nominal start to a record boundary.
///
/// `window` must begin one byte *before* the nominal start, so that a nominal
/// start that already sits right after a `\n` is kept. At file offset 0 pass
/// `at_file_start = true` and a window starting at 0. Returns `None` if the
/// window holds no `\n` (read a bigger window).
///
/// The returned offset is relative to the window.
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
    fn locate_then_nth_record_round_trips_every_row() {
        let mut data = lines(500);
        // Sprinkle blank lines and CRLF to exercise the shared rule.
        // Insert right after the 10th line so no record is split.
        let at = memchr_iter(b'\n', &data).nth(9).unwrap() + 1;
        data.splice(at..at, b"\n\r\n".iter().copied());
        let ix = index_in_chunks(&data, 13);
        assert_eq!(ix.records, 500);
        for row in 0..ix.records {
            let (off, skip) = ix.locate(row).unwrap();
            let rec = nth_record(&data[off as usize..], skip, true).unwrap();
            let s = std::str::from_utf8(rec).unwrap();
            assert!(
                s.starts_with("{\"i\":") && s.ends_with('}'),
                "row {row}: {s}"
            );
        }
        assert!(ix.locate(500).is_none());
    }

    #[test]
    fn nth_record_asks_for_more_bytes_when_cut() {
        assert_eq!(nth_record(b"a\nbbb", 1, false), None);
        assert_eq!(nth_record(b"a\nbbb", 1, true), Some(&b"bbb"[..]));
    }

    #[test]
    fn first_record_start_snaps_forward() {
        // window starts one byte before the nominal start
        assert_eq!(first_record_start(b"\nabc\n", false), Some(1)); // already aligned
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
