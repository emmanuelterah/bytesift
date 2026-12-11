//! Counting one field's values among a shard's rows, such as a search's
//! matches: which values it has, and how many rows have each.
//!
//! Values are grouped the way `==` compares them. Values that read as the
//! same number (see [`number`]) are one value, so `500`, `"500"` and `5e2`
//! are counted together; any other value is grouped by its decoded text.
//! Clicking a counted value to search for it therefore finds the rows that
//! were counted. A record without the field counts as missing.
//!
//! A kept field is counted from memory wherever memory holds the value
//! exactly; the rest of the rows (all of them, for a field that isn't kept)
//! have their records read, the same way a search reads the rows it can't
//! settle. A shard counts at most [`MAX_DISTINCT`] distinct values; rows
//! with a value past that are added up as uncounted.

use super::meaning::number;
use super::memory::{kept_column, RowSet};
use super::plan::{plan, Locator, Plan, Schema};
use super::reads::{reads, Read};
use super::record::only_value;
use super::session::{JOIN_GAP_BYTES, MAX_READ_BYTES};
use crate::columns::{BlockValues, ColumnStore, Spelling, BLOCK_RECORDS};
use crate::format::Format;
use crate::index::{find_records, RecordRule, SparseIndex};
use crate::query::{Check, Expr, Problem, Query, QueryError};
use crate::schema::StoredKind;
use std::collections::HashMap;

/// The most distinct values one shard counts.
pub const MAX_DISTINCT: usize = 100_000;

/// The smallest, largest and total of the values that read as numbers.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct NumberSummary {
    /// Rows whose value reads as a number.
    pub count: u64,
    /// The smallest such value.
    pub min: f64,
    /// The largest.
    pub max: f64,
    /// Their sum, for the average.
    pub sum: f64,
}

/// One field's values counted among some rows.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Counts {
    /// Rows counted: the rows asked about.
    pub rows: u64,
    /// Rows without the field.
    pub missing: u64,
    /// Values that don't read as numbers, by decoded text, in no order.
    pub texts: Vec<(Box<[u8]>, u64)>,
    /// Values that read as numbers, in no order. Zero is never negative.
    pub numbers: Vec<(f64, u64)>,
    /// Rows whose value wasn't counted because [`MAX_DISTINCT`] were already.
    pub uncounted: u64,
    /// Over every value that reads as a number, counted or not; `None` if
    /// none did.
    pub summary: Option<NumberSummary>,
    /// Rows settled from memory, without reading their records.
    pub from_memory: u64,
    /// Records read.
    pub read: u64,
}

/// Values counted so far.
#[derive(Debug, Clone, Default)]
struct Tally {
    texts: HashMap<Box<[u8]>, u64>,
    /// By the bits of the number, with zero always positive.
    numbers: HashMap<u64, u64>,
    missing: u64,
    uncounted: u64,
    summary: Option<NumberSummary>,
}

impl Tally {
    /// Counts `times` rows whose value has the decoded text `text`.
    fn text(&mut self, text: &[u8], times: u64) {
        if let Some(n) = number(text) {
            self.number(n, times);
            return;
        }
        if let Some(count) = self.texts.get_mut(text) {
            *count += times;
        } else if self.distinct() < MAX_DISTINCT {
            self.texts.insert(text.into(), times);
        } else {
            self.uncounted += times;
        }
    }

    /// Counts `times` rows whose value reads as the number `n`.
    fn number(&mut self, n: f64, times: u64) {
        // -0 and 0 are the same value to `==`.
        let n = if n == 0.0 { 0.0 } else { n };
        let summary = self.summary.get_or_insert(NumberSummary {
            count: 0,
            min: n,
            max: n,
            sum: 0.0,
        });
        summary.count += times;
        summary.min = summary.min.min(n);
        summary.max = summary.max.max(n);
        summary.sum += n * times as f64;
        let key = n.to_bits();
        if let Some(count) = self.numbers.get_mut(&key) {
            *count += times;
        } else if self.distinct() < MAX_DISTINCT {
            self.numbers.insert(key, times);
        } else {
            self.uncounted += times;
        }
    }

    fn distinct(&self) -> usize {
        self.texts.len() + self.numbers.len()
    }
}

/// Where the one field named by `text` is found, as a search would find it:
/// `service`, `http.status`, `` `user name` `` or `@ts`. Fails if `text` is
/// anything other than one field name, or is `@ts` in a file without a
/// timestamp field.
pub fn locate_field(text: &str, schema: &Schema<'_>) -> Result<Plan, QueryError> {
    let not_one = || QueryError {
        problem: Problem::NotOneField,
        span: 0..text.len(),
    };
    let query = Query::parse(&format!("{text} EXISTS"))
        .map_err(|_| not_one())?
        .ok_or_else(not_one)?;
    match query.expr() {
        Expr::Test(test) if matches!(test.check, Check::Exists) && test.span.start == 0 => {}
        _ => return Err(not_one()),
    }
    let found = plan(&query, schema)?;
    if found.fields.len() != 1 {
        return Err(not_one());
    }
    Ok(found)
}

/// One shard's count of one field.
#[derive(Debug, Clone)]
pub struct FieldCount {
    /// Holds just the field.
    field: Plan,
    format: Format,
    rule: RecordRule,
    /// Rows whose records are still to be read.
    left: RowSet,
    tally: Tally,
    rows: u64,
    from_memory: u64,
    read: u64,
}

impl FieldCount {
    /// Starts counting the field of `field`, from [`locate_field`], among
    /// `rows`. With `store`, the kept fields of every row, a kept field is
    /// counted from memory first, where memory holds values exactly.
    pub fn start(field: Plan, format: Format, store: Option<&ColumnStore>, rows: &RowSet) -> Self {
        let mut count = FieldCount {
            format,
            rule: RecordRule::for_format(format),
            left: RowSet::empty(rows.len()),
            tally: Tally::default(),
            rows: rows.count() as u64,
            from_memory: 0,
            read: 0,
            field,
        };
        let locator = count.field.fields.first().cloned();
        if matches!(locator, None | Some(Locator::Nowhere)) {
            // A CSV column the header doesn't have: no row has it.
            count.tally.missing = count.rows;
            count.from_memory = count.rows;
            return count;
        }
        let store = store.filter(|s| s.rows() == rows.len());
        let kept = locator
            .zip(store)
            .and_then(|(l, s)| Some((kept_column(&l, s)?, s)));
        match kept {
            // A time's text can't be told from the stored milliseconds.
            Some(((column, kind), store)) if kind != StoredKind::Time => {
                count.count_stored(store, column, rows);
            }
            _ => count.left = rows.clone(),
        }
        count
    }

    /// Counts what memory holds exactly of kept column `column` among `rows`,
    /// leaving the other rows to be read.
    fn count_stored(&mut self, store: &ColumnStore, column: usize, rows: &RowSet) {
        let codes = store.category_count(column);
        let mut by_code = vec![0u64; codes];
        let mut small: HashMap<u16, u64> = HashMap::new();
        let mut levels = [0u64; 7];
        // Levels written one way only can be counted as that text.
        let spelled: [Option<&[u8]>; 7] = match store.level_spellings(column) {
            Some(spellings) => core::array::from_fn(|l| match spellings.get(l) {
                Some(Spelling::One(text)) => Some(text.as_ref()),
                _ => None,
            }),
            None => [None; 7],
        };
        let words = rows.words();
        for (block, summary) in store.blocks().iter().enumerate() {
            let first_word = block * BLOCK_RECORDS / 64;
            let wanted = words
                .get(first_word..(first_word + BLOCK_RECORDS / 64).min(words.len()))
                .unwrap_or_default();
            if wanted.iter().all(|&w| w == 0) {
                continue;
            }
            let Some((values, missing)) = store.block_values(column, block) else {
                continue;
            };
            let unstored = summary.unstored >> column & 1 == 1;
            let inexact = summary.inexact >> column & 1 == 1;
            for (w, &word) in wanted.iter().enumerate() {
                let mut bits = word;
                while bits != 0 {
                    let bit = bits.trailing_zeros() as usize;
                    bits &= bits - 1;
                    let i = w * 64 + bit;
                    let row = block * BLOCK_RECORDS + i;
                    if missing.get(w).is_some_and(|m| m >> bit & 1 == 1) {
                        // Unstored values hide behind some missing markers.
                        if unstored {
                            self.left.insert(row);
                        } else {
                            self.tally.missing += 1;
                            self.from_memory += 1;
                        }
                        continue;
                    }
                    let exact = match values {
                        BlockValues::Category(codes) => codes
                            .get(i)
                            .and_then(|&c| by_code.get_mut(usize::from(c)))
                            .map(|n| *n += 1)
                            .is_some(),
                        BlockValues::SmallInt(ints) => ints
                            .get(i)
                            .map(|&n| *small.entry(n).or_default() += 1)
                            .is_some(),
                        BlockValues::Number(floats) if !inexact => floats
                            .get(i)
                            .map(|&n| self.tally.number(f64::from(n), 1))
                            .is_some(),
                        BlockValues::Level(codes) => codes
                            .get(i)
                            .map(|&l| usize::from(l))
                            .filter(|&l| spelled.get(l).copied().flatten().is_some())
                            .and_then(|l| levels.get_mut(l))
                            .map(|n| *n += 1)
                            .is_some(),
                        _ => false,
                    };
                    if exact {
                        self.from_memory += 1;
                    } else {
                        self.left.insert(row);
                    }
                }
            }
        }
        if let Some(values) = store.category_values(column) {
            for (text, code) in values {
                match by_code.get(usize::from(code)) {
                    Some(&n) if n > 0 => self.tally.text(text, n),
                    _ => {}
                }
            }
        }
        for (n, times) in small {
            self.tally.number(f64::from(n), times);
        }
        for (level, &times) in levels.iter().enumerate() {
            if let (true, Some(Some(text))) = (times > 0, spelled.get(level)) {
                self.tally.text(text, times);
            }
        }
    }

    /// The stretches of `index`'s range holding the records left to read.
    pub fn reads(&self, index: &SparseIndex) -> Vec<Read> {
        reads(index, &self.left, JOIN_GAP_BYTES, MAX_READ_BYTES)
    }

    /// Counts the records left to read in `bytes`, whole records starting at
    /// row `first_row`, as one of [`FieldCount::reads`] gave.
    pub fn check(&mut self, bytes: &[u8], first_row: u64) {
        let records = find_records(bytes, 0, usize::MAX, true, self.rule);
        for (i, range) in records.into_iter().enumerate() {
            if let Some(record) = bytes.get(range) {
                self.check_one(first_row as usize + i, record);
            }
        }
    }

    /// Counts `record`, the record of `row`, if it is left to read: for
    /// stretches too long to read at once, whose records are visited one by
    /// one as they stream past.
    pub fn check_one(&mut self, row: usize, record: &[u8]) {
        if !self.left.contains(row) {
            return;
        }
        self.read += 1;
        match only_value(&self.field, record, self.format) {
            Some(value) => self.tally.text(&value.text_bytes(), 1),
            None => self.tally.missing += 1,
        }
    }

    /// The counts, once every read has been checked.
    pub fn finish(self) -> Counts {
        let Tally {
            texts,
            numbers,
            missing,
            uncounted,
            summary,
        } = self.tally;
        Counts {
            rows: self.rows,
            missing,
            texts: texts.into_iter().collect(),
            numbers: numbers
                .into_iter()
                .map(|(bits, n)| (f64::from_bits(bits), n))
                .collect(),
            uncounted,
            summary,
            from_memory: self.from_memory,
            read: self.read,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::columns::store_all;
    use crate::index::RecordIndexer;
    use crate::schema::FieldSpec;

    fn schema() -> Schema<'static> {
        Schema {
            format: Format::Jsonl,
            header: None,
            timestamp: None,
        }
    }

    /// Counts `field` among `rows` of `lines`, keeping `kept` in memory.
    fn count(lines: &[String], kept: &[FieldSpec], field: &str, rows: &RowSet) -> Counts {
        let data: Vec<u8> = lines
            .iter()
            .flat_map(|l| format!("{l}\n").into_bytes())
            .collect();
        let mut indexer = RecordIndexer::new(0, RecordRule::Lines);
        indexer.push(&data);
        let index = indexer.finish();
        let store = store_all(lines.iter().map(|l| l.as_bytes()), kept, Format::Jsonl);
        let field = locate_field(field, &schema()).unwrap();
        let mut counting = FieldCount::start(field, Format::Jsonl, Some(&store), rows);
        for read in counting.reads(&index) {
            counting.check(
                &data[read.start as usize..read.end as usize],
                read.first_row,
            );
        }
        counting.finish()
    }

    /// The same, reading every record: the reference.
    fn by_reading(lines: &[String], field: &str, rows: &RowSet) -> Counts {
        count(lines, &[], field, rows)
    }

    /// Texts and numbers, each sorted.
    type Sorted = (Vec<(String, u64)>, Vec<(f64, u64)>);

    fn sorted(c: &Counts) -> Sorted {
        let mut texts: Vec<_> = c
            .texts
            .iter()
            .map(|(t, n)| (String::from_utf8_lossy(t).into_owned(), *n))
            .collect();
        texts.sort();
        let mut numbers = c.numbers.clone();
        numbers.sort_by(|a, b| a.0.total_cmp(&b.0));
        (texts, numbers)
    }

    fn spec(name: &str, kind: StoredKind) -> FieldSpec {
        FieldSpec {
            name: name.into(),
            column: None,
            kind,
        }
    }

    fn lines() -> Vec<String> {
        (0..10_000)
            .map(|i| {
                let service = ["auth", "ledger", "gateway", "café"][i % 4];
                let status = match i % 7 {
                    0 => "\"500\"".to_string(),
                    1 => "\"unknown\"".to_string(),
                    2 => "5e2".to_string(),
                    _ => (200 + (i % 3) * 100).to_string(),
                };
                let level = ["INFO", "info", "ERROR", "WARN"][i % 4];
                let latency = if i % 11 == 0 {
                    "1.1".into()
                } else {
                    format!("{}", i % 50)
                };
                match i % 13 {
                    0 => format!("{{\"level\":\"{level}\"}}"),
                    _ => format!(
                        "{{\"service\":\"{service}\",\"status\":{status},\"level\":\"{level}\",\
                         \"latency\":{latency},\"http\":{{\"m\":\"GET\"}}}}"
                    ),
                }
            })
            .collect()
    }

    #[test]
    fn values_are_grouped_as_equals_compares_them() {
        let lines = lines();
        let all = RowSet::all(lines.len());
        let status = by_reading(&lines, "status", &all);
        let (texts, numbers) = sorted(&status);
        let unknown = texts.iter().find(|(t, _)| t == "unknown").map(|t| t.1);
        assert_eq!(
            unknown,
            Some(lines.iter().filter(|l| l.contains("unknown")).count() as u64)
        );
        // "500" and 5e2 are both the number 500.
        let five = numbers.iter().find(|(n, _)| *n == 500.0).map(|n| n.1);
        let written = (0..10_000).filter(|i| i % 13 != 0 && matches!(i % 7, 0 | 2));
        assert_eq!(five, Some(written.count() as u64));
        assert_eq!(
            status.missing,
            (0..10_000).filter(|i| i % 13 == 0).count() as u64
        );
        let counted: u64 = status.texts.iter().map(|t| t.1).sum::<u64>()
            + status.numbers.iter().map(|n| n.1).sum::<u64>();
        assert_eq!(counted + status.missing, 10_000);
        let summary = status.summary.unwrap();
        assert_eq!((summary.min, summary.max), (200.0, 500.0));
    }

    #[test]
    fn memory_gives_the_same_counts_as_reading() {
        let lines = lines();
        let kept = [
            spec("service", StoredKind::Category),
            spec("status", StoredKind::SmallInt),
            spec("level", StoredKind::Level),
            spec("latency", StoredKind::Number),
        ];
        let mut some = RowSet::empty(lines.len());
        (0..lines.len())
            .filter(|r| r % 3 != 0)
            .for_each(|r| some.insert(r));
        for rows in [RowSet::all(lines.len()), some] {
            for field in ["service", "status", "level", "latency", "http.m", "nothing"] {
                let fast = count(&lines, &kept, field, &rows);
                let slow = by_reading(&lines, field, &rows);
                assert_eq!(sorted(&fast), sorted(&slow), "{field}");
                assert_eq!(fast.missing, slow.missing, "{field}");
                assert_eq!(fast.rows, slow.rows);
                assert_eq!(fast.from_memory + fast.read, fast.rows, "{field}");
                let (a, b) = (fast.summary, slow.summary);
                assert_eq!(
                    a.map(|s| (s.count, s.min, s.max)),
                    b.map(|s| (s.count, s.min, s.max))
                );
            }
        }
        // Service and status are mostly settled from memory; levels written
        // two ways ("INFO" and "info") are read.
        let all = RowSet::all(lines.len());
        assert_eq!(count(&lines, &kept, "service", &all).read, 0);
        let status = count(&lines, &kept, "status", &all);
        assert!(status.from_memory > 5_000 && status.read > 0);
        assert!(count(&lines, &kept, "level", &all).read > 0);
    }

    #[test]
    fn past_the_limit_values_are_added_up_as_uncounted() {
        let lines: Vec<String> = (0..MAX_DISTINCT + 10)
            .map(|i| format!("{{\"id\":\"v{i}\"}}"))
            .collect();
        let counts = by_reading(&lines, "id", &RowSet::all(lines.len()));
        assert_eq!(counts.texts.len(), MAX_DISTINCT);
        assert_eq!(counts.uncounted, 10);
    }

    #[test]
    fn only_one_field_can_be_counted() {
        for good in ["service", "http.status", "`user name`"] {
            assert!(locate_field(good, &schema()).is_ok(), "{good}");
        }
        for bad in [
            "",
            "a == 1",
            "a OR b",
            "a EXISTS OR b",
            "\"a\"",
            "@ts",
            "(a)",
            "NOT a",
        ] {
            assert!(locate_field(bad, &schema()).is_err(), "{bad}");
        }
    }
}
