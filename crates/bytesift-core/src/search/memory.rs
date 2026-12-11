//! Answering a search from the fields kept in memory.
//!
//! Every row comes out as yes, no or maybe. Yes and no are certain; maybe
//! means memory can't tell, and the record itself must be checked with
//! [`record::matches`](super::record::matches). Conditions on fields that
//! aren't kept, and text to find anywhere, are maybe for every row.
//!
//! Each block is first judged from its summary. A block where the search
//! can't match is skipped without looking at a single row.

use super::meaning::{Condition, Target};
use super::plan::{Locator, Node, Plan};
use crate::columns::{BlockValues, ColumnStore, Spelling, BLOCK_RECORDS};
use crate::query::Compare;
use crate::schema::StoredKind;

/// A set of a shard's rows, one bit each.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RowSet {
    words: Vec<u64>,
    len: usize,
}

impl RowSet {
    /// No rows, out of `len`.
    pub fn empty(len: usize) -> RowSet {
        RowSet {
            words: vec![0; len.div_ceil(64)],
            len,
        }
    }

    /// Every row, out of `len`.
    pub fn all(len: usize) -> RowSet {
        let mut set = RowSet::empty(len);
        for (w, word) in set.words.iter_mut().enumerate() {
            let left = len - w * 64;
            *word = if left >= 64 {
                u64::MAX
            } else {
                (1u64 << left) - 1
            };
        }
        set
    }

    /// Whether `row` is in the set; false past the end.
    pub fn contains(&self, row: usize) -> bool {
        row < self.len
            && self
                .words
                .get(row / 64)
                .is_some_and(|w| w >> (row % 64) & 1 == 1)
    }

    /// How many rows are in the set.
    pub fn count(&self) -> usize {
        self.words.iter().map(|w| w.count_ones() as usize).sum()
    }

    /// The rows in the set, in order.
    pub fn rows(&self) -> impl Iterator<Item = usize> + '_ {
        self.words.iter().enumerate().flat_map(|(i, &word)| {
            let mut w = word;
            core::iter::from_fn(move || {
                (w != 0).then(|| {
                    let bit = w.trailing_zeros() as usize;
                    w &= w - 1;
                    i * 64 + bit
                })
            })
        })
    }

    /// Adds `row`; does nothing past the end.
    pub fn insert(&mut self, row: usize) {
        if row < self.len {
            if let Some(word) = self.words.get_mut(row / 64) {
                *word |= 1 << (row % 64);
            }
        }
    }

    /// Keeps only the rows that are also in `other`.
    pub fn keep_only(&mut self, other: &RowSet) {
        for (i, word) in self.words.iter_mut().enumerate() {
            *word &= other.words.get(i).copied().unwrap_or(0);
        }
    }

    /// One word per 64 rows: bit `i` of word `w` is row `w * 64 + i`.
    pub fn words(&self) -> &[u64] {
        &self.words
    }

    /// Rows the set can hold.
    pub fn len(&self) -> usize {
        self.len
    }

    /// True if the set can hold no rows at all.
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }
}

/// What memory says about every row of a shard.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Answer {
    /// Rows that certainly match.
    pub yes: RowSet,
    /// Rows whose record must be checked.
    pub maybe: RowSet,
    /// Blocks ruled out by their summary alone.
    pub skipped_blocks: usize,
}

/// Answers `plan` for every row of `store`.
pub fn answer(plan: &Plan, store: &ColumnStore) -> Answer {
    let rows = store.rows();
    let mut answer = Answer {
        yes: RowSet::empty(rows),
        maybe: RowSet::empty(rows),
        skipped_blocks: 0,
    };
    let tree = compile(&plan.root, plan, store);
    for block in 0..rows.div_ceil(BLOCK_RECORDS) {
        let n = (rows - block * BLOCK_RECORDS).min(BLOCK_RECORDS);
        let found = match judge(&tree, store, block) {
            Judged::No => {
                answer.skipped_blocks += 1;
                continue;
            }
            Judged::Yes => Rows {
                yes: full(n),
                maybe: [0; WORDS],
            },
            Judged::Mixed => rows_of(&tree, store, block, n),
        };
        let at = block * WORDS;
        for (w, (&yes, &maybe)) in found.yes.iter().zip(&found.maybe).enumerate() {
            if let Some(word) = answer.yes.words.get_mut(at + w) {
                *word = yes;
            }
            if let Some(word) = answer.maybe.words.get_mut(at + w) {
                *word = maybe;
            }
        }
    }
    answer
}

const WORDS: usize = BLOCK_RECORDS / 64;
type Bits = [u64; WORDS];

/// One block's rows: `yes` and `maybe` never share a bit.
struct Rows {
    yes: Bits,
    maybe: Bits,
}

/// The first `n` bits set.
fn full(n: usize) -> Bits {
    let mut bits = [0; WORDS];
    for (w, word) in bits.iter_mut().enumerate() {
        let left = n.saturating_sub(w * 64);
        *word = if left >= 64 {
            u64::MAX
        } else {
            (1u64 << left) - 1
        };
    }
    bits
}

/// An answer for one row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Tri {
    No,
    Maybe,
    Yes,
}

impl Tri {
    fn of(holds: bool) -> Tri {
        if holds {
            Tri::Yes
        } else {
            Tri::No
        }
    }

    fn or(self, other: Tri) -> Tri {
        self.max(other)
    }
}

impl PartialOrd for Tri {
    fn partial_cmp(&self, other: &Self) -> Option<core::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Tri {
    fn cmp(&self, other: &Self) -> core::cmp::Ordering {
        (*self as u8).cmp(&(*other as u8))
    }
}

/// A search with each condition worked out against the columns.
enum Mem {
    And(Vec<Mem>),
    Or(Vec<Mem>),
    Not(Box<Mem>),
    /// The same answer for every row.
    Always(Tri),
    Column {
        column: usize,
        test: ColumnTest,
    },
}

/// A condition on a kept column, for a row that has a stored value. A row
/// whose value is missing is no, or maybe if its block had values that
/// couldn't be stored.
enum ColumnTest {
    /// Per code of a text column.
    Codes {
        answers: Vec<Tri>,
        /// Some code isn't no.
        any: bool,
    },
    /// Per `Level as u8`.
    Levels([Tri; 7]),
    /// Yes if any comparison holds, otherwise `otherwise`.
    Numbers {
        tests: Vec<(Compare, f64)>,
        otherwise: Tri,
    },
    /// The same, on milliseconds.
    Times {
        tests: Vec<(Compare, i64)>,
        otherwise: Tri,
    },
}

fn compile(node: &Node, plan: &Plan, store: &ColumnStore) -> Mem {
    let all = |parts: &[Node]| parts.iter().map(|p| compile(p, plan, store)).collect();
    match node {
        Node::And(parts) => Mem::And(all(parts)),
        Node::Or(parts) => Mem::Or(all(parts)),
        Node::Not(inner) => Mem::Not(Box::new(compile(inner, plan, store))),
        Node::Text(_) => Mem::Always(Tri::Maybe),
        Node::Test { field, condition } => match plan.fields.get(*field) {
            Some(Locator::Nowhere) => Mem::Always(Tri::No),
            Some(locator) => match kept_column(locator, store) {
                Some((column, kind)) => Mem::Column {
                    column,
                    test: column_test(condition, column, kind, store),
                },
                None => Mem::Always(Tri::Maybe),
            },
            None => Mem::Always(Tri::Maybe),
        },
    }
}

/// The kept column `locator` names, and how it is stored.
pub(crate) fn kept_column(locator: &Locator, store: &ColumnStore) -> Option<(usize, StoredKind)> {
    store.fields().enumerate().find_map(|(i, spec)| {
        let same = match locator {
            Locator::Key(name) => spec.column.is_none() && spec.name == *name,
            Locator::Column(c) => spec.column == Some(*c),
            Locator::Path { .. } | Locator::Nowhere => false,
        };
        same.then_some((i, spec.kind))
    })
}

fn column_test(
    condition: &Condition,
    column: usize,
    kind: StoredKind,
    store: &ColumnStore,
) -> ColumnTest {
    match kind {
        StoredKind::Category => {
            let mut answers = vec![Tri::No; store.category_count(column)];
            for (text, code) in store.category_values(column).into_iter().flatten() {
                if let Some(a) = answers.get_mut(usize::from(code)) {
                    *a = Tri::of(condition.holds(text));
                }
            }
            let any = answers.iter().any(|&a| a != Tri::No);
            ColumnTest::Codes { answers, any }
        }
        StoredKind::Level => {
            let mut answers = [Tri::No; 7];
            for (answer, spelling) in answers
                .iter_mut()
                .zip(store.level_spellings(column).into_iter().flatten())
            {
                *answer = match spelling {
                    Spelling::Unseen => Tri::No,
                    Spelling::One(text) => Tri::of(condition.holds(text)),
                    Spelling::Several => Tri::Maybe,
                };
            }
            ColumnTest::Levels(answers)
        }
        StoredKind::SmallInt | StoredKind::Number => {
            let (tests, otherwise) = number_tests(condition);
            ColumnTest::Numbers { tests, otherwise }
        }
        StoredKind::Time => {
            let (tests, otherwise) = time_tests(condition);
            ColumnTest::Times { tests, otherwise }
        }
    }
}

/// `condition` for a value whose text reads as a number: comparisons on the
/// number, and the answer when none applies.
///
/// A number's text could be `500`, `500.0` or `5e2`, so tests on the text
/// itself are maybe. Text that isn't a number never equals one.
fn number_tests(condition: &Condition) -> (Vec<(Compare, f64)>, Tri) {
    let one = |op: Compare, target: &Target| -> (Option<(Compare, f64)>, Tri) {
        match target {
            Target::Number(n)
            | Target::Text {
                number: Some(n), ..
            } => (Some((op, *n)), Tri::No),
            Target::Text { number: None, .. } => (None, unequal(op, Tri::Maybe)),
            Target::Bool(_) => (None, unequal(op, Tri::No)),
            // A number with nine or more digits can also be a time.
            Target::Time(_) => (None, Tri::Maybe),
        }
    };
    gather(condition, one)
}

/// `condition` for a value whose text reads as a time.
///
/// The text might also read as a number (Unix time), which decides how it
/// compares with a number or numeric text, so those are maybe.
fn time_tests(condition: &Condition) -> (Vec<(Compare, i64)>, Tri) {
    let one = |op: Compare, target: &Target| -> (Option<(Compare, i64)>, Tri) {
        match target {
            Target::Time(t)
            | Target::Text {
                number: None,
                time: Some(t),
                ..
            } => (Some((op, *t)), Tri::No),
            Target::Text {
                number: None,
                time: None,
                ..
            } => (None, unequal(op, Tri::Maybe)),
            Target::Number(_)
            | Target::Text {
                number: Some(_), ..
            } => (None, Tri::Maybe),
            Target::Bool(_) => (None, unequal(op, Tri::No)),
        }
    };
    gather(condition, one)
}

/// For a target that can't equal the value: `==` is no, `!=` yes, and the
/// rest `ordered`.
fn unequal(op: Compare, ordered: Tri) -> Tri {
    match op {
        Compare::Eq => Tri::No,
        Compare::Ne => Tri::Yes,
        _ => ordered,
    }
}

/// Builds the comparisons for `condition` from `one`'s answer per target.
fn gather<T>(
    condition: &Condition,
    one: impl Fn(Compare, &Target) -> (Option<(Compare, T)>, Tri),
) -> (Vec<(Compare, T)>, Tri) {
    let mut tests = Vec::new();
    let mut otherwise = Tri::No;
    let mut add = |(test, tri): (Option<(Compare, T)>, Tri)| {
        tests.extend(test);
        otherwise = otherwise.or(tri);
    };
    match condition {
        Condition::Compare(op, target) => add(one(*op, target)),
        Condition::In(targets) => targets.iter().for_each(|t| add(one(Compare::Eq, t))),
        Condition::Exists => otherwise = Tri::Yes,
        Condition::Contains(_) | Condition::ContainsAnyCase(_) | Condition::Matches { .. } => {
            otherwise = Tri::Maybe;
        }
    }
    (tests, otherwise)
}

/// A whole block's answer, judged from its summary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Judged {
    No,
    Yes,
    Mixed,
}

fn judge(tree: &Mem, store: &ColumnStore, block: usize) -> Judged {
    match tree {
        Mem::And(parts) => {
            let mut all_yes = true;
            for part in parts {
                match judge(part, store, block) {
                    Judged::No => return Judged::No,
                    Judged::Mixed => all_yes = false,
                    Judged::Yes => {}
                }
            }
            if all_yes {
                Judged::Yes
            } else {
                Judged::Mixed
            }
        }
        Mem::Or(parts) => {
            let mut all_no = true;
            for part in parts {
                match judge(part, store, block) {
                    Judged::Yes => return Judged::Yes,
                    Judged::Mixed => all_no = false,
                    Judged::No => {}
                }
            }
            if all_no {
                Judged::No
            } else {
                Judged::Mixed
            }
        }
        Mem::Not(inner) => match judge(inner, store, block) {
            Judged::No => Judged::Yes,
            Judged::Yes => Judged::No,
            Judged::Mixed => Judged::Mixed,
        },
        Mem::Always(Tri::No) => Judged::No,
        Mem::Always(Tri::Yes) => Judged::Yes,
        Mem::Always(Tri::Maybe) => Judged::Mixed,
        Mem::Column { column, test } => judge_column(*column, test, store, block),
    }
}

/// No if no row of the block can match the column test; otherwise mixed.
fn judge_column(column: usize, test: &ColumnTest, store: &ColumnStore, block: usize) -> Judged {
    let Some(summary) = store.blocks().get(block) else {
        return Judged::Mixed;
    };
    if summary.unstored >> column & 1 == 1 {
        return Judged::Mixed;
    }
    let none_possible = match test {
        ColumnTest::Codes { any, .. } => !any,
        ColumnTest::Levels(answers) => {
            store.summarised().1 == Some(column)
                && answers
                    .iter()
                    .enumerate()
                    .all(|(l, &a)| a == Tri::No || summary.levels >> l & 1 == 0)
        }
        ColumnTest::Numbers { tests, otherwise } => {
            *otherwise == Tri::No
                && summary.inexact >> column & 1 == 0
                && match summary.ranges.get(column).copied().flatten() {
                    Some((lo, hi)) => !tests.iter().any(|&(op, c)| possible(op, c, lo, hi)),
                    None => true,
                }
        }
        ColumnTest::Times { tests, otherwise } => {
            *otherwise == Tri::No
                && store.summarised().0 == Some(column)
                && match summary.time {
                    Some((lo, hi)) => !tests.iter().any(|&(op, c)| possible(op, c, lo, hi)),
                    None => true,
                }
        }
    };
    if none_possible {
        Judged::No
    } else {
        Judged::Mixed
    }
}

/// Whether some value from `lo` to `hi` can satisfy `op c`.
fn possible<T: PartialOrd>(op: Compare, c: T, lo: T, hi: T) -> bool {
    match op {
        Compare::Eq => lo <= c && c <= hi,
        Compare::Ne => !(lo == hi && lo == c),
        Compare::Gt => hi > c,
        Compare::Ge => hi >= c,
        Compare::Lt => lo < c,
        Compare::Le => lo <= c,
    }
}

fn rows_of(tree: &Mem, store: &ColumnStore, block: usize, n: usize) -> Rows {
    match tree {
        Mem::And(parts) => {
            let mut yes = full(n);
            let mut possible = full(n);
            for part in parts {
                let r = rows_of(part, store, block, n);
                for (((y, p), ry), rm) in
                    yes.iter_mut().zip(&mut possible).zip(&r.yes).zip(&r.maybe)
                {
                    *y &= ry;
                    *p &= ry | rm;
                }
            }
            for (p, y) in possible.iter_mut().zip(&yes) {
                *p &= !y;
            }
            Rows {
                yes,
                maybe: possible,
            }
        }
        Mem::Or(parts) => {
            let mut rows = Rows {
                yes: [0; WORDS],
                maybe: [0; WORDS],
            };
            for part in parts {
                let r = rows_of(part, store, block, n);
                for (((y, m), ry), rm) in rows
                    .yes
                    .iter_mut()
                    .zip(&mut rows.maybe)
                    .zip(&r.yes)
                    .zip(&r.maybe)
                {
                    *y |= ry;
                    *m |= rm;
                }
            }
            for (m, y) in rows.maybe.iter_mut().zip(&rows.yes) {
                *m &= !y;
            }
            rows
        }
        Mem::Not(inner) => {
            let r = rows_of(inner, store, block, n);
            let mut yes = full(n);
            for ((y, ry), rm) in yes.iter_mut().zip(&r.yes).zip(&r.maybe) {
                *y &= !(ry | rm);
            }
            Rows {
                yes,
                maybe: r.maybe,
            }
        }
        Mem::Always(tri) => {
            let mut rows = Rows {
                yes: [0; WORDS],
                maybe: [0; WORDS],
            };
            match tri {
                Tri::Yes => rows.yes = full(n),
                Tri::Maybe => rows.maybe = full(n),
                Tri::No => {}
            }
            rows
        }
        Mem::Column { column, test } => match judge_column(*column, test, store, block) {
            Judged::No => Rows {
                yes: [0; WORDS],
                maybe: [0; WORDS],
            },
            _ => column_rows(*column, test, store, block, n),
        },
    }
}

/// Every row's answer to `test` on `column` in `block`.
fn column_rows(
    column: usize,
    test: &ColumnTest,
    store: &ColumnStore,
    block: usize,
    n: usize,
) -> Rows {
    let mut rows = Rows {
        yes: [0; WORDS],
        maybe: [0; WORDS],
    };
    let (Some((values, missing)), Some(summary)) =
        (store.block_values(column, block), store.blocks().get(block))
    else {
        rows.maybe = full(n);
        return rows;
    };
    let absent = if summary.unstored >> column & 1 == 1 {
        Tri::Maybe
    } else {
        Tri::No
    };
    let exact = summary.inexact >> column & 1 == 0;
    let mut put = |row: usize, tri: Tri| {
        let (w, bit) = (row / 64, 1u64 << (row % 64));
        let is_missing = missing.get(w).is_some_and(|m| m & bit != 0);
        let tri = if is_missing { absent } else { tri };
        if let (Some(y), Some(m)) = (rows.yes.get_mut(w), rows.maybe.get_mut(w)) {
            match tri {
                Tri::Yes => *y |= bit,
                Tri::Maybe => *m |= bit,
                Tri::No => {}
            }
        }
    };
    match (values, test) {
        (BlockValues::Category(codes), ColumnTest::Codes { answers, .. }) => {
            for (row, &code) in codes.iter().enumerate().take(n) {
                put(
                    row,
                    answers
                        .get(usize::from(code))
                        .copied()
                        .unwrap_or(Tri::Maybe),
                );
            }
        }
        (BlockValues::Level(levels), ColumnTest::Levels(answers)) => {
            for (row, &level) in levels.iter().enumerate().take(n) {
                put(
                    row,
                    answers
                        .get(usize::from(level))
                        .copied()
                        .unwrap_or(Tri::Maybe),
                );
            }
        }
        (BlockValues::SmallInt(ints), ColumnTest::Numbers { tests, otherwise }) => {
            for (row, &v) in ints.iter().enumerate().take(n) {
                let v = f64::from(v);
                let hit = tests.iter().any(|&(op, c)| holds(op, v, c));
                put(row, if hit { Tri::Yes } else { *otherwise });
            }
        }
        (BlockValues::Number(floats), ColumnTest::Numbers { tests, otherwise }) => {
            for (row, &v) in floats.iter().enumerate().take(n) {
                let tri = tests
                    .iter()
                    .map(|&(op, c)| {
                        if exact {
                            Tri::of(holds(op, f64::from(v), c))
                        } else {
                            near(v, op, c)
                        }
                    })
                    .fold(*otherwise, Tri::or);
                put(row, tri);
            }
        }
        (BlockValues::Time { base, offsets }, ColumnTest::Times { tests, otherwise }) => {
            let base = base.unwrap_or(0);
            for (row, &offset) in offsets.iter().enumerate().take(n) {
                let v = base + i64::from(offset);
                let hit = tests.iter().any(|&(op, c)| holds(op, v, c));
                put(row, if hit { Tri::Yes } else { *otherwise });
            }
        }
        // A column and its test always match in kind; anything else is maybe.
        _ => rows.maybe = full(n),
    }
    rows
}

fn holds<T: PartialOrd>(op: Compare, v: T, c: T) -> bool {
    match op {
        Compare::Eq => v == c,
        Compare::Ne => v != c,
        Compare::Gt => v > c,
        Compare::Ge => v >= c,
        Compare::Lt => v < c,
        Compare::Le => v <= c,
    }
}

/// `x op c`, where `x` is some number that rounds to `stored` as a 32-bit
/// float: certain unless `c` is close enough that it depends on `x`.
fn near(stored: f32, op: Compare, c: f64) -> Tri {
    let (lo, hi) = rounds_from(stored);
    let all = |test: &dyn Fn(f64) -> bool| test(lo) && test(hi);
    let none = |test: &dyn Fn(f64) -> bool| !test(lo) && !test(hi);
    let test = |x: f64| holds(op, x, c);
    // Equality can hold at a single point between lo and hi.
    match op {
        Compare::Eq if c < lo || c > hi => Tri::No,
        Compare::Ne if c < lo || c > hi => Tri::Yes,
        Compare::Eq | Compare::Ne => Tri::Maybe,
        _ if all(&test) => Tri::Yes,
        _ if none(&test) => Tri::No,
        _ => Tri::Maybe,
    }
}

/// The smallest and largest numbers that round to `stored`, ends included.
fn rounds_from(stored: f32) -> (f64, f64) {
    if stored == 0.0 {
        let tiny = f64::from(f32::from_bits(1)) / 2.0;
        return (-tiny, tiny);
    }
    if stored.is_infinite() {
        let max = f64::from(f32::MAX);
        return if stored > 0.0 {
            (max, f64::INFINITY)
        } else {
            (f64::NEG_INFINITY, -max)
        };
    }
    let s = f64::from(stored);
    // Adding one to the bits moves away from zero, for either sign.
    let away = f64::from(f32::from_bits(stored.to_bits() + 1));
    let toward = f64::from(f32::from_bits(stored.to_bits() - 1));
    let (below, above) = if stored > 0.0 {
        (toward, away)
    } else {
        (away, toward)
    };
    ((s + below) / 2.0, (s + above) / 2.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounding_ranges_hold_exactly_the_numbers_that_round_there() {
        for stored in [
            1.0f32,
            -1.0,
            1200.0001,
            16_777_216.0,
            3.0e38,
            1.0e-40,
            -2.5e-42,
        ] {
            let (lo, hi) = rounds_from(stored);
            assert!(lo < f64::from(stored) && f64::from(stored) < hi, "{stored}");
            let inside = |x: f64| x as f32 == stored;
            assert!(
                inside(lo + (hi - lo) * 0.01) && inside(hi - (hi - lo) * 0.01),
                "{stored}"
            );
            assert!(
                !inside(lo - (hi - lo) * 0.01) && !inside(hi + (hi - lo) * 0.01),
                "{stored}"
            );
        }
        assert_eq!(near(1200.0001, Compare::Eq, 1200.0001), Tri::Maybe);
        assert_eq!(near(1200.0, Compare::Gt, 1000.0), Tri::Yes);
        assert_eq!(near(1200.0, Compare::Lt, 1000.0), Tri::No);
        assert_eq!(near(0.0, Compare::Ne, 1.0), Tri::Yes);
    }
}
