//! Counting records over time, from the kept timestamp column, for the
//! histogram: all records, or a search's matches, with errors counted apart.

use super::memory::RowSet;
use crate::columns::{BlockValues, ColumnStore, BLOCK_RECORDS};
use crate::level::Level;
use crate::schema::StoredKind;

/// Equal stretches of time, from `start`, each `width` milliseconds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Buckets {
    /// The first bucket's start, in milliseconds since 1970 (UTC).
    pub start: i64,
    /// Milliseconds per bucket.
    pub width: i64,
    /// How many buckets.
    pub count: usize,
}

const SECOND: i64 = 1_000;
const MINUTE: i64 = 60 * SECOND;
const HOUR: i64 = 60 * MINUTE;
const DAY: i64 = 24 * HOUR;

/// Bucket widths that read well on a time axis, smallest first.
const WIDTHS: [i64; 33] = [
    1,
    2,
    5,
    10,
    20,
    50,
    100,
    200,
    500,
    SECOND,
    2 * SECOND,
    5 * SECOND,
    10 * SECOND,
    15 * SECOND,
    30 * SECOND,
    MINUTE,
    2 * MINUTE,
    5 * MINUTE,
    10 * MINUTE,
    15 * MINUTE,
    30 * MINUTE,
    HOUR,
    2 * HOUR,
    3 * HOUR,
    6 * HOUR,
    12 * HOUR,
    DAY,
    2 * DAY,
    7 * DAY,
    14 * DAY,
    30 * DAY,
    90 * DAY,
    365 * DAY,
];

impl Buckets {
    /// At most `at_most` buckets (at least 1) covering `first` to `last`,
    /// using the narrowest width from a fixed list of round ones, so bucket
    /// edges fall on whole seconds, minutes or hours.
    pub fn covering(first: i64, last: i64, at_most: usize) -> Buckets {
        let (first, last) = (first.min(last), first.max(last));
        let at_most = at_most.max(1) as i64;
        let fits = |width: i64| {
            let start = first.div_euclid(width) * width;
            (last - start) / width < at_most
        };
        let width = WIDTHS.into_iter().find(|&w| fits(w)).unwrap_or_else(|| {
            // Longer than the widest round width allows: plain division.
            let span = (last - first).saturating_add(1);
            span / at_most + 1
        });
        let start = first.div_euclid(width) * width;
        let count = ((last - start) / width + 1) as usize;
        Buckets {
            start,
            width,
            count,
        }
    }

    /// The bucket holding `ms`, if any.
    fn of(&self, ms: i64) -> Option<usize> {
        let i = (ms - self.start).checked_div(self.width)?;
        if ms < self.start || i >= self.count as i64 {
            return None;
        }
        usize::try_from(i).ok()
    }
}

/// Records per bucket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Histogram {
    /// Records in each bucket.
    pub counts: Vec<u32>,
    /// Of those, the ones at level error or fatal.
    pub errors: Vec<u32>,
    /// Records counted that have no stored time, so belong to no bucket.
    pub untimed: u64,
}

/// The kept time column called `name`, if there is one.
pub fn time_column(store: &ColumnStore, name: &str, csv_column: Option<usize>) -> Option<usize> {
    store.fields().position(|spec| {
        spec.kind == StoredKind::Time
            && match csv_column {
                Some(c) => spec.column == Some(c),
                None => spec.column.is_none() && spec.name == name,
            }
    })
}

/// The earliest and latest time in `column`, from block summaries when they
/// follow it, otherwise from every value. `None` if it has none.
pub fn time_range(store: &ColumnStore, column: usize) -> Option<(i64, i64)> {
    let summarised = store.summarised().0 == Some(column);
    let mut range: Option<(i64, i64)> = None;
    let mut widen = |lo: i64, hi: i64| {
        range = Some(range.map_or((lo, hi), |(a, b)| (a.min(lo), b.max(hi))));
    };
    for (block, summary) in store.blocks().iter().enumerate() {
        if summarised {
            if let Some((lo, hi)) = summary.time {
                widen(lo, hi);
            }
            continue;
        }
        let Some((
            BlockValues::Time {
                base: Some(base),
                offsets,
            },
            missing,
        )) = store.block_values(column, block)
        else {
            continue;
        };
        for (i, &offset) in offsets.iter().enumerate() {
            if missing.get(i / 64).is_some_and(|w| w >> (i % 64) & 1 == 0) {
                let t = base + i64::from(offset);
                widen(t, t);
            }
        }
    }
    range
}

/// Counts the records of `rows` (every record if `None`) per bucket, by the
/// time in `column`. Errors are counted from `levels`, a level column, if
/// given. Blocks wholly outside the buckets, or with no rows wanted, are
/// skipped.
pub fn histogram(
    store: &ColumnStore,
    column: usize,
    levels: Option<usize>,
    rows: Option<&RowSet>,
    buckets: &Buckets,
) -> Histogram {
    let mut out = Histogram {
        counts: vec![0; buckets.count],
        errors: vec![0; buckets.count],
        untimed: 0,
    };
    let end = buckets
        .start
        .saturating_add(buckets.width.saturating_mul(buckets.count as i64));
    let summarised = store.summarised().0 == Some(column);
    let wanted_words = rows.map(RowSet::words);
    for (block, summary) in store.blocks().iter().enumerate() {
        let first_word = block * BLOCK_RECORDS / 64;
        let words = BLOCK_RECORDS / 64;
        let wanted = wanted_words.map(|w| w.get(first_word..(first_word + words).min(w.len())));
        if let Some(Some(w)) = wanted {
            if w.iter().all(|&word| word == 0) {
                continue;
            }
        }
        let outside = summarised
            && summary.unstored >> column & 1 == 0
            && summary
                .time
                .is_some_and(|(lo, hi)| hi < buckets.start || lo >= end);
        let Some((BlockValues::Time { base, offsets }, missing)) =
            store.block_values(column, block)
        else {
            continue;
        };
        let level_values = levels.and_then(|l| match store.block_values(l, block) {
            Some((BlockValues::Level(values), _)) => Some(values),
            _ => None,
        });
        let base = base.unwrap_or(0);
        for (i, &offset) in offsets.iter().enumerate() {
            let (w, bit) = (i / 64, 1u64 << (i % 64));
            if let Some(Some(wanted)) = wanted {
                if wanted.get(w).map_or(true, |word| word & bit == 0) {
                    continue;
                }
            }
            if missing.get(w).is_some_and(|m| m & bit != 0) {
                out.untimed += 1;
                continue;
            }
            if outside {
                continue;
            }
            let Some(b) = buckets.of(base + i64::from(offset)) else {
                continue;
            };
            if let Some(c) = out.counts.get_mut(b) {
                *c += 1;
            }
            let level = level_values
                .and_then(|v| v.get(i))
                .and_then(|&l| Level::from_u8(l));
            if matches!(level, Some(Level::Error | Level::Fatal)) {
                if let Some(e) = out.errors.get_mut(b) {
                    *e += 1;
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::columns::store_all;
    use crate::format::Format;
    use crate::schema::FieldSpec;

    #[test]
    fn bucket_widths_are_round_and_cover_the_range() {
        let b = Buckets::covering(1_000, 1_000 + 59 * MINUTE, 120);
        assert_eq!((b.width, b.count), (30 * SECOND, 119));
        let b = Buckets::covering(7 * HOUR + 1234, 7 * HOUR + 1234, 120);
        assert_eq!((b.start, b.width, b.count), (7 * HOUR + 1234, 1, 1));
        let b = Buckets::covering(0, 10 * DAY, 120);
        assert_eq!(b.width, 3 * HOUR);
        assert!(b.start <= 0 && b.start + b.width * b.count as i64 > 10 * DAY);
        let wide = Buckets::covering(0, 1000 * 365 * DAY, 120);
        assert!(
            wide.count <= 120 && wide.start + wide.width * wide.count as i64 > 1000 * 365 * DAY
        );
        let before = Buckets::covering(-5 * SECOND - 1, -1, 120);
        assert!(before.start < -5 * SECOND);
    }

    fn store(lines: &[String]) -> ColumnStore {
        let specs = [
            FieldSpec {
                name: "ts".into(),
                column: None,
                kind: StoredKind::Time,
            },
            FieldSpec {
                name: "level".into(),
                column: None,
                kind: StoredKind::Level,
            },
        ];
        store_all(lines.iter().map(|l| l.as_bytes()), &specs, Format::Jsonl)
    }

    #[test]
    fn records_are_counted_in_their_buckets() {
        // One record a second for 10,000 seconds; every fifth an error; every
        // hundredth without a time.
        let lines: Vec<String> = (0..10_000)
            .map(|i| match i % 100 {
                99 => "{\"level\":\"INFO\"}".to_string(),
                _ => format!(
                    "{{\"ts\":{},\"level\":\"{}\"}}",
                    1_795_824_000 + i,
                    if i % 5 == 0 { "ERROR" } else { "INFO" }
                ),
            })
            .collect();
        let store = store(&lines);
        let ts = time_column(&store, "ts", None).unwrap();
        let (lo, hi) = time_range(&store, ts).unwrap();
        assert_eq!((lo, hi), (1_795_824_000_000, 1_795_824_000_000 + 9_998_000));
        let b = Buckets::covering(lo, hi, 120);
        let all = histogram(&store, ts, Some(1), None, &b);
        assert_eq!(all.counts.iter().sum::<u32>(), 9_900);
        assert_eq!(all.errors.iter().sum::<u32>(), 2_000);
        assert_eq!(all.untimed, 100);
        // Matches only: the first 3,000 rows.
        let mut rows = RowSet::empty(10_000);
        (0..3_000).for_each(|r| rows.insert(r));
        let some = histogram(&store, ts, Some(1), Some(&rows), &b);
        assert_eq!(some.counts.iter().sum::<u32>(), 2_970);
        assert_eq!(some.untimed, 30);
        // Rows counted in a bucket are the ones whose time falls in it.
        let first = some.counts[0] as i64;
        assert_eq!(
            first,
            (b.width - (lo - b.start)) / 1000 - (b.width / 1000) / 100
        );
    }
}
