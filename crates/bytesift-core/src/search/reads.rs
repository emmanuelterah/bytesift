//! Which parts of a shard's file to read for the records a search must check.
//!
//! The sparse index saves where every 64th record starts, and a [`RowSet`]
//! holds 64 rows per word, so each word says whether one stretch of the file
//! is needed. Nearby stretches are joined, because one larger read costs
//! less than two small ones.

use super::memory::RowSet;
use crate::index::{SparseIndex, CHECKPOINT_EVERY};

/// A stretch of the file holding whole records, from row `first_row`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Read {
    /// File offset of the first record.
    pub start: u64,
    /// File offset just past the last record.
    pub end: u64,
    /// The shard-local row of the first record.
    pub first_row: u64,
}

/// The stretches of `index`'s range holding every row in `wanted`, in order.
/// Stretches less than `max_gap` bytes apart are joined, as long as a joined
/// stretch stays within `max_bytes`; a single 64-record stretch may exceed it.
pub fn reads(index: &SparseIndex, wanted: &RowSet, max_gap: u64, max_bytes: u64) -> Vec<Read> {
    let mut out: Vec<Read> = Vec::new();
    for (group, &word) in wanted.words().iter().enumerate() {
        if word == 0 {
            continue;
        }
        let (Some(&start), first_row) = (
            index.checkpoints.get(group),
            group as u64 * CHECKPOINT_EVERY,
        ) else {
            break;
        };
        let end = index
            .checkpoints
            .get(group + 1)
            .copied()
            .unwrap_or(index.end);
        match out.last_mut() {
            Some(last) if start - last.end <= max_gap && end - last.start <= max_bytes => {
                last.end = end;
            }
            _ => out.push(Read {
                start,
                end,
                first_row,
            }),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index(records: u64) -> SparseIndex {
        // Every record 10 bytes long, from offset 100.
        let checkpoints = (0..records.div_ceil(CHECKPOINT_EVERY))
            .map(|g| 100 + g * CHECKPOINT_EVERY * 10)
            .collect();
        SparseIndex {
            checkpoints,
            records,
            start: 100,
            end: 100 + records * 10,
            quotes: 0,
        }
    }

    fn rows(len: usize, rows: &[usize]) -> RowSet {
        let mut set = RowSet::empty(len);
        rows.iter().for_each(|&r| set.insert(r));
        set
    }

    #[test]
    fn only_needed_stretches_are_read() {
        let index = index(1000);
        assert_eq!(reads(&index, &rows(1000, &[]), 0, u64::MAX), vec![]);
        let one = reads(&index, &rows(1000, &[70]), 0, u64::MAX);
        assert_eq!(
            one,
            vec![Read {
                start: 740,
                end: 1380,
                first_row: 64
            }]
        );
        let last = reads(&index, &rows(1000, &[999]), 0, u64::MAX);
        assert_eq!(
            last,
            vec![Read {
                start: 9700,
                end: 10100,
                first_row: 960
            }]
        );
    }

    #[test]
    fn nearby_stretches_join_within_the_size_limit() {
        let index = index(1000);
        let wanted = rows(1000, &[0, 64, 200, 900]);
        let apart = reads(&index, &wanted, 0, u64::MAX);
        assert_eq!(
            apart.iter().map(|r| r.first_row).collect::<Vec<_>>(),
            [0, 192, 896]
        );
        let joined = reads(&index, &wanted, 1000, u64::MAX);
        assert_eq!(
            joined.iter().map(|r| r.first_row).collect::<Vec<_>>(),
            [0, 896]
        );
        let capped = reads(&index, &wanted, 1000, 1280);
        assert_eq!(
            capped.iter().map(|r| r.first_row).collect::<Vec<_>>(),
            [0, 192, 896]
        );
    }
}
