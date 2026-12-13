//! A shard's index and stored fields as bytes, so the browser can keep them
//! and skip reading the file again next time (ADR-026).
//!
//! The bytes start with a tag and a format version and end with a checksum of
//! everything before it. Anything that doesn't check out is refused, never
//! half-read: a saved index from an older version, or one damaged on disk,
//! simply isn't used. Lengths are checked against the bytes left before
//! anything is allocated, so damaged bytes can't ask for huge memory.

use crate::columns::ColumnStore;
use crate::format::Format;
use crate::index::SparseIndex;

/// The first four bytes of every saved shard.
const TAG: &[u8; 4] = b"BSIX";

/// Bumped whenever the layout below changes; older saves are then refused.
pub const SAVED_VERSION: u32 = 1;

/// Why saved bytes weren't used.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SavedError {
    /// The bytes aren't a saved shard at all.
    NotSaved,
    /// Saved by another version of bytesift.
    OtherVersion,
    /// The checksum or the layout doesn't check out.
    Damaged,
}

impl core::fmt::Display for SavedError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str(match self {
            SavedError::NotSaved => "this isn't a saved index",
            SavedError::OtherVersion => "this index was saved by another version of bytesift",
            SavedError::Damaged => "this saved index is damaged",
        })
    }
}

/// Writes a shard's `index` and, if fields are kept, its `store`.
pub fn save_shard(index: &SparseIndex, store: Option<&ColumnStore>) -> Vec<u8> {
    let mut w = Writer::default();
    w.bytes_raw(TAG);
    w.u32(SAVED_VERSION);
    w.u64(index.start);
    w.u64(index.end);
    w.u64(index.records);
    w.u64(index.quotes);
    w.len(index.checkpoints.len());
    for &c in &index.checkpoints {
        w.u64(c);
    }
    match store {
        Some(store) => {
            w.u8(1);
            store.save(&mut w);
        }
        None => w.u8(0),
    }
    let sum = checksum(&w.out);
    w.u64(sum);
    w.out
}

/// Reads bytes written by [`save_shard`].
pub fn restore_shard(bytes: &[u8]) -> Result<(SparseIndex, Option<ColumnStore>), SavedError> {
    if bytes.get(..4) != Some(TAG.as_slice()) {
        return Err(SavedError::NotSaved);
    }
    let body_len = bytes.len().checked_sub(8).ok_or(SavedError::Damaged)?;
    let (body, sum) = bytes.split_at(body_len);
    let mut r = Reader { bytes: body, at: 4 };
    if r.u32()? != SAVED_VERSION {
        return Err(SavedError::OtherVersion);
    }
    let mut tail = Reader { bytes: sum, at: 0 };
    if tail.u64()? != checksum(body) {
        return Err(SavedError::Damaged);
    }
    let start = r.u64()?;
    let end = r.u64()?;
    let records = r.u64()?;
    let quotes = r.u64()?;
    let n = r.len(8)?;
    let mut checkpoints = Vec::with_capacity(n);
    for _ in 0..n {
        checkpoints.push(r.u64()?);
    }
    let index = SparseIndex {
        checkpoints,
        records,
        start,
        end,
        quotes,
    };
    let store = match r.u8()? {
        0 => None,
        1 => Some(ColumnStore::restore(&mut r)?),
        _ => return Err(SavedError::Damaged),
    };
    if r.at != body.len() || store.as_ref().is_some_and(|s| s.rows() as u64 != records) {
        return Err(SavedError::Damaged);
    }
    Ok((index, store))
}

/// A fast checksum over 8-byte words, for catching damage, not tampering.
fn checksum(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mut words = bytes.chunks_exact(8);
    for word in &mut words {
        let mut w = [0u8; 8];
        w.copy_from_slice(word);
        h = (h ^ u64::from_le_bytes(w))
            .wrapping_mul(0x0100_0000_01b3)
            .rotate_left(29);
    }
    for &b in words.remainder() {
        h = (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3);
    }
    h ^ bytes.len() as u64
}

/// Appends values little-endian.
#[derive(Debug, Default)]
pub(crate) struct Writer {
    out: Vec<u8>,
}

impl Writer {
    pub(crate) fn u8(&mut self, n: u8) {
        self.out.push(n);
    }
    pub(crate) fn u16(&mut self, n: u16) {
        self.out.extend_from_slice(&n.to_le_bytes());
    }
    pub(crate) fn u32(&mut self, n: u32) {
        self.out.extend_from_slice(&n.to_le_bytes());
    }
    pub(crate) fn u64(&mut self, n: u64) {
        self.out.extend_from_slice(&n.to_le_bytes());
    }
    pub(crate) fn i32(&mut self, n: i32) {
        self.out.extend_from_slice(&n.to_le_bytes());
    }
    pub(crate) fn i64(&mut self, n: i64) {
        self.out.extend_from_slice(&n.to_le_bytes());
    }
    pub(crate) fn f32(&mut self, n: f32) {
        self.out.extend_from_slice(&n.to_le_bytes());
    }
    pub(crate) fn f64(&mut self, n: f64) {
        self.out.extend_from_slice(&n.to_le_bytes());
    }
    pub(crate) fn len(&mut self, n: usize) {
        self.u64(n as u64);
    }
    /// A length, then the bytes.
    pub(crate) fn bytes(&mut self, b: &[u8]) {
        self.len(b.len());
        self.out.extend_from_slice(b);
    }
    fn bytes_raw(&mut self, b: &[u8]) {
        self.out.extend_from_slice(b);
    }
    pub(crate) fn format(&mut self, format: Format) {
        self.u8(match format {
            Format::Jsonl => 0,
            Format::Logfmt => 1,
            Format::Csv => 2,
            Format::Text => 3,
        });
    }
}

/// Reads what [`Writer`] wrote; every read fails past the end.
#[derive(Debug)]
pub(crate) struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Reader<'_> {
    fn take<const N: usize>(&mut self) -> Result<[u8; N], SavedError> {
        let end = self.at.checked_add(N).ok_or(SavedError::Damaged)?;
        let mut out = [0u8; N];
        out.copy_from_slice(self.bytes.get(self.at..end).ok_or(SavedError::Damaged)?);
        self.at = end;
        Ok(out)
    }
    pub(crate) fn u8(&mut self) -> Result<u8, SavedError> {
        Ok(self.take::<1>()?[0])
    }
    pub(crate) fn u16(&mut self) -> Result<u16, SavedError> {
        self.take().map(u16::from_le_bytes)
    }
    pub(crate) fn u32(&mut self) -> Result<u32, SavedError> {
        self.take().map(u32::from_le_bytes)
    }
    pub(crate) fn u64(&mut self) -> Result<u64, SavedError> {
        self.take().map(u64::from_le_bytes)
    }
    pub(crate) fn i32(&mut self) -> Result<i32, SavedError> {
        self.take().map(i32::from_le_bytes)
    }
    pub(crate) fn i64(&mut self) -> Result<i64, SavedError> {
        self.take().map(i64::from_le_bytes)
    }
    pub(crate) fn f32(&mut self) -> Result<f32, SavedError> {
        self.take().map(f32::from_le_bytes)
    }
    pub(crate) fn f64(&mut self) -> Result<f64, SavedError> {
        self.take().map(f64::from_le_bytes)
    }
    /// A count of items at least `item_bytes` each, refused if the bytes
    /// left couldn't hold that many.
    pub(crate) fn len(&mut self, item_bytes: usize) -> Result<usize, SavedError> {
        let n = usize::try_from(self.u64()?).map_err(|_| SavedError::Damaged)?;
        let left = self.bytes.len().saturating_sub(self.at);
        if !n
            .checked_mul(item_bytes.max(1))
            .is_some_and(|need| need <= left)
        {
            return Err(SavedError::Damaged);
        }
        Ok(n)
    }
    /// A number of things not stored item by item, such as bits.
    pub(crate) fn count(&mut self) -> Result<usize, SavedError> {
        usize::try_from(self.u64()?).map_err(|_| SavedError::Damaged)
    }
    pub(crate) fn bytes(&mut self) -> Result<&[u8], SavedError> {
        let n = self.len(1)?;
        let out = self
            .bytes
            .get(self.at..self.at + n)
            .ok_or(SavedError::Damaged)?;
        self.at += n;
        Ok(out)
    }
    pub(crate) fn format(&mut self) -> Result<Format, SavedError> {
        Ok(match self.u8()? {
            0 => Format::Jsonl,
            1 => Format::Logfmt,
            2 => Format::Csv,
            3 => Format::Text,
            _ => return Err(SavedError::Damaged),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::columns::store_all;
    use crate::index::{RecordIndexer, RecordRule};
    use crate::schema::{FieldSpec, StoredKind};

    fn spec(name: &str, kind: StoredKind) -> FieldSpec {
        FieldSpec {
            name: name.into(),
            column: None,
            kind,
        }
    }

    /// Ten thousand records over three blocks, with every kind of column, a
    /// widened number column and values that can't be stored.
    fn sample() -> (Vec<u8>, SparseIndex, ColumnStore) {
        let mut text = Vec::new();
        for i in 0..10_000u32 {
            let level = ["INFO", "warn", "ERROR"][(i % 3) as usize];
            let status = if i == 7000 { 70_000 } else { 200 + i % 5 };
            let time = if i % 97 == 0 {
                String::from("\"not a time\"")
            } else {
                format!("\"2026-11-28T10:{:02}:{:02}Z\"", (i / 60) % 60, i % 60)
            };
            let line = format!(
                "{{\"ts\":{time},\"level\":\"{level}\",\"status\":{status},\
                 \"ms\":{}.5,\"svc\":\"s{}\\u00e9\"}}\n",
                i % 1000,
                i % 13
            );
            text.extend_from_slice(line.as_bytes());
        }
        let mut indexer = RecordIndexer::new(0, RecordRule::for_format(Format::Jsonl));
        indexer.push(&text);
        let index = indexer.finish();
        let fields = [
            spec("ts", StoredKind::Time),
            spec("level", StoredKind::Level),
            spec("status", StoredKind::SmallInt),
            spec("ms", StoredKind::Number),
            spec("svc", StoredKind::Category),
        ];
        let store = store_all(
            text.split_inclusive(|&b| b == b'\n'),
            &fields,
            Format::Jsonl,
        );
        (text, index, store)
    }

    #[test]
    fn a_saved_shard_comes_back_the_same() {
        let (_, index, store) = sample();
        let bytes = save_shard(&index, Some(&store));
        let Ok((back_index, Some(back))) = restore_shard(&bytes) else {
            unreachable!("the bytes were just saved");
        };
        assert_eq!(back_index, index);
        assert_eq!(back.rows(), store.rows());
        assert!(back.fields().eq(store.fields()));
        assert_eq!(back.blocks(), store.blocks());
        assert!(back.stats().eq(store.stats()));
        assert_eq!(back.summarised(), store.summarised());
        for column in 0..5 {
            for row in 0..store.rows() {
                assert_eq!(
                    back.cell(row, column),
                    store.cell(row, column),
                    "{row} {column}"
                );
            }
            assert_eq!(back.level_spellings(column), store.level_spellings(column));
            let mut a: Vec<_> = back.category_values(column).into_iter().flatten().collect();
            let mut b: Vec<_> = store
                .category_values(column)
                .into_iter()
                .flatten()
                .collect();
            a.sort_unstable();
            b.sort_unstable();
            assert_eq!(a, b);
        }
        assert_eq!(save_shard(&back_index, Some(&back)), bytes);
    }

    #[test]
    fn a_shard_without_fields_comes_back_without_them() {
        let (_, index, _) = sample();
        let bytes = save_shard(&index, None);
        assert!(matches!(restore_shard(&bytes), Ok((i, None)) if i == index));
    }

    #[test]
    fn damaged_or_foreign_bytes_are_refused() {
        let (_, index, store) = sample();
        let bytes = save_shard(&index, Some(&store));
        assert_eq!(restore_shard(b"hello").err(), Some(SavedError::NotSaved));
        let mut other = bytes.clone();
        other[4] = 99;
        assert_eq!(restore_shard(&other).err(), Some(SavedError::OtherVersion));
        for at in [40, bytes.len() / 2, bytes.len() - 9] {
            let mut flipped = bytes.clone();
            flipped[at] ^= 0x10;
            assert_eq!(
                restore_shard(&flipped).err(),
                Some(SavedError::Damaged),
                "{at}"
            );
        }
        for cut in [10, 100, bytes.len() / 3, bytes.len() - 1] {
            assert!(restore_shard(&bytes[..cut]).is_err(), "{cut}");
        }
    }
}
