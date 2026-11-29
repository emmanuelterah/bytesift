//! One shard's search, from memory's answer to the rows it matched: what a
//! shard worker holds while it reads the records left to check, and keeps
//! afterwards so the results can be paged through.

use super::memory::{answer, RowSet};
use super::plan::{plan, Plan, Schema};
use super::prefilter::{need, Need};
use super::reads::{reads, Read};
use super::record::matches;
use crate::columns::ColumnStore;
use crate::format::Format;
use crate::index::{find_records, RecordRule, SparseIndex};
use crate::query::{Query, QueryError};

/// Stretches of records to check this close together are read as one.
pub const JOIN_GAP_BYTES: u64 = 64 * 1024;
/// The longest single read.
pub const MAX_READ_BYTES: u64 = 16 * 1024 * 1024;

/// A search of one shard's rows.
#[derive(Debug, Clone)]
pub struct ShardSearch {
    plan: Plan,
    need: Need,
    format: Format,
    rule: RecordRule,
    /// Rows whose records are still to be checked.
    left: RowSet,
    matched: RowSet,
    /// Settled from memory.
    certain: usize,
    /// Records read and checked so far.
    checked: usize,
    /// Matches before each word of `matched`, once finished.
    ranks: Vec<u32>,
}

impl ShardSearch {
    /// Starts `query` on a shard of `rows` rows. With `store`, the kept
    /// fields of every row, it is answered from memory first; without, every
    /// record must be checked. With `within`, only those rows can match, as
    /// when narrowing an earlier search. Fails as [`plan`] does.
    pub fn start(
        query: &Query,
        schema: &Schema<'_>,
        rows: usize,
        store: Option<&ColumnStore>,
        within: Option<&RowSet>,
    ) -> Result<ShardSearch, QueryError> {
        let plan = plan(query, schema)?;
        let (mut matched, mut left) = match store.filter(|s| s.rows() == rows) {
            Some(store) => {
                let found = answer(&plan, store);
                (found.yes, found.maybe)
            }
            None => (RowSet::empty(rows), RowSet::all(rows)),
        };
        if let Some(within) = within {
            matched.keep_only(within);
            left.keep_only(within);
        }
        Ok(ShardSearch {
            need: need(&plan, schema.format),
            format: schema.format,
            rule: RecordRule::for_format(schema.format),
            certain: matched.count(),
            checked: 0,
            ranks: Vec::new(),
            plan,
            left,
            matched,
        })
    }

    /// The stretches of `index`'s range holding the records left to check.
    pub fn reads(&self, index: &SparseIndex) -> Vec<Read> {
        reads(index, &self.left, JOIN_GAP_BYTES, MAX_READ_BYTES)
    }

    /// Checks the records left to check in `bytes`, whole records starting at
    /// row `first_row`, as one of [`ShardSearch::reads`] gave.
    pub fn check(&mut self, bytes: &[u8], first_row: u64) {
        let records = find_records(bytes, 0, usize::MAX, true, self.rule);
        for (i, range) in records.into_iter().enumerate() {
            if let Some(record) = bytes.get(range) {
                self.check_one(first_row as usize + i, record);
            }
        }
    }

    /// Checks `record`, the record of `row`, if it is left to check: for
    /// stretches too long to read at once, whose records are visited one by
    /// one as they stream past.
    pub fn check_one(&mut self, row: usize, record: &[u8]) {
        if !self.left.contains(row) {
            return;
        }
        self.checked += 1;
        if self.need.passes(record, self.format) && matches(&self.plan, record, self.format) {
            self.matched.insert(row);
        }
    }

    /// Ends the search once every read has been checked, so its matches can
    /// be paged through.
    pub fn finish(&mut self) {
        let mut before = 0u32;
        self.ranks = self
            .matched
            .words()
            .iter()
            .map(|w| {
                let rank = before;
                before += w.count_ones();
                rank
            })
            .collect();
    }

    /// Rows that match so far, every one once finished.
    pub fn matched(&self) -> &RowSet {
        &self.matched
    }

    /// Matches settled from memory, without reading their records.
    pub fn certain(&self) -> usize {
        self.certain
    }

    /// Records read and checked so far.
    pub fn checked(&self) -> usize {
        self.checked
    }

    /// The rows of up to `count` matches from the `from`th (counting from
    /// 0), in order. Empty before [`ShardSearch::finish`].
    pub fn rows_at(&self, from: usize, count: usize) -> Vec<u64> {
        let words = self.matched.words();
        // The last word whose matches start at or before `from`.
        let mut w = self
            .ranks
            .partition_point(|&r| r as usize <= from)
            .saturating_sub(1);
        let mut skip = from.saturating_sub(self.ranks.get(w).copied().unwrap_or(0) as usize);
        let mut out = Vec::with_capacity(count.min(4096));
        while out.len() < count {
            let Some(&word) = words.get(w) else { break };
            let mut bits = word;
            while bits != 0 && out.len() < count {
                let bit = bits.trailing_zeros();
                bits &= bits - 1;
                if skip > 0 {
                    skip -= 1;
                } else {
                    out.push((w * 64) as u64 + u64::from(bit));
                }
            }
            w += 1;
        }
        out
    }
}

/// The records of `rows` (sorted, shard-local) found in `bytes`, whole records
/// starting at row `first_row`: each row with the range of its record.
pub fn pick_records(
    bytes: &[u8],
    first_row: u64,
    rule: RecordRule,
    rows: &[u64],
) -> Vec<(u64, core::ops::Range<usize>)> {
    let last = rows.last().copied().unwrap_or(0);
    let wanted = usize::try_from(last.saturating_sub(first_row) + 1).unwrap_or(usize::MAX);
    find_records(bytes, 0, wanted, true, rule)
        .into_iter()
        .enumerate()
        .map(|(i, range)| (first_row + i as u64, range))
        .filter(|(row, _)| rows.binary_search(row).is_ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::RecordIndexer;

    fn lines(n: usize) -> Vec<u8> {
        (0..n)
            .flat_map(|i| format!("{{\"i\":{i},\"m\":\"x{}\"}}\n", i % 7).into_bytes())
            .collect()
    }

    fn index(data: &[u8]) -> SparseIndex {
        let mut indexer = RecordIndexer::new(0, RecordRule::Lines);
        indexer.push(data);
        indexer.finish()
    }

    fn run(data: &[u8], text: &str, within: Option<&RowSet>) -> ShardSearch {
        let index = index(data);
        let query = Query::parse(text).unwrap().unwrap();
        let schema = Schema {
            format: Format::Jsonl,
            header: None,
            timestamp: None,
        };
        let mut search =
            ShardSearch::start(&query, &schema, index.records as usize, None, within).unwrap();
        for read in search.reads(&index) {
            let bytes = &data[read.start as usize..read.end as usize];
            search.check(bytes, read.first_row);
        }
        search.finish();
        search
    }

    #[test]
    fn a_search_finds_every_match_and_pages_through_them() {
        let data = lines(1000);
        let search = run(&data, "m == \"x3\"", None);
        let all: Vec<u64> = (0..1000).filter(|i| i % 7 == 3).collect();
        assert_eq!(search.matched().count(), all.len());
        assert_eq!(search.rows_at(0, 1000), all);
        assert_eq!(search.rows_at(10, 3), all[10..13]);
        assert_eq!(search.rows_at(all.len() - 1, 5), [*all.last().unwrap()]);
        assert!(search.rows_at(all.len(), 5).is_empty());
        assert_eq!(search.checked(), 1000);
    }

    #[test]
    fn narrowing_only_checks_the_earlier_matches() {
        let data = lines(1000);
        let broad = run(&data, "m == \"x3\"", None);
        let narrow = run(&data, "m == \"x3\" AND i > 500", Some(broad.matched()));
        let full = run(&data, "m == \"x3\" AND i > 500", None);
        assert_eq!(narrow.matched(), full.matched());
        assert_eq!(narrow.checked(), broad.matched().count());
    }

    #[test]
    fn records_are_picked_by_row() {
        let data = lines(100);
        let picked = pick_records(&data, 0, RecordRule::Lines, &[3, 50, 99]);
        let rows: Vec<u64> = picked.iter().map(|(r, _)| *r).collect();
        assert_eq!(rows, [3, 50, 99]);
        assert_eq!(&data[picked[1].1.clone()], b"{\"i\":50,\"m\":\"x1\"}");
    }
}
