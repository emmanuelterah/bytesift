//! The chosen fields of every record, kept in memory as compact columns, with
//! a summary of every block of records for skipping during search.
//!
//! A value that is missing, or doesn't read as its column's kind, is marked
//! missing and stored as zero. Two cases also count as missing, each tallied
//! in [`ColumnStats`]: a time more than about 24 days from its block's first
//! time, and text past the 65,536th distinct value of a column. Blocks note
//! which columns had such values, so a search can tell "missing" from
//! "there but not stored".

use crate::fields::{record_fields, Key, Value};
use crate::format::Format;
use crate::level::Level;
use crate::pages::{Bits, Pages};
use crate::schema::{FieldSpec, StoredKind, MAX_STORED_FIELDS};
use std::collections::HashMap;

/// Records per block summary.
pub const BLOCK_RECORDS: usize = 4096;

/// One field's stored values.
#[derive(Debug, Clone)]
enum Data {
    Time {
        /// The first time in each block; offsets count from it.
        block_base: Vec<Option<i64>>,
        offsets: Pages<i32>,
    },
    Level {
        levels: Pages<u8>,
        /// How each level was written, indexed by `Level as u8`.
        spellings: Box<[Spelling; 7]>,
    },
    SmallInt(Pages<u16>),
    Number(Pages<f32>),
    Category {
        codes: Pages<u16>,
        lookup: HashMap<Box<[u8]>, u16>,
        values: Vec<Box<str>>,
    },
}

/// How the values stored as one level were written, as decoded text.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum Spelling {
    /// No value was stored as this level.
    #[default]
    Unseen,
    /// Every value stored as this level was exactly this text.
    One(Box<[u8]>),
    /// Values stored as this level were written in more than one way.
    Several,
}

/// A stored value, decoded.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Cell<'a> {
    /// Milliseconds since 1970.
    Time(i64),
    /// A log level.
    Level(Level),
    /// A number, from either numeric kind.
    Number(f64),
    /// Text from a value list.
    Text(&'a str),
}

impl core::fmt::Display for Cell<'_> {
    /// Times as RFC 3339 in UTC, levels by name, numbers as their shortest
    /// 32-bit form (they were stored that precisely), text as is.
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Cell::Time(ms) => f.write_str(&crate::time::format_timestamp(*ms)),
            Cell::Level(level) => f.write_str(level.as_str()),
            Cell::Number(n) => write!(f, "{}", *n as f32),
            Cell::Text(text) => f.write_str(text),
        }
    }
}

/// What one column holds and what it couldn't keep.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ColumnStats {
    /// Records with no usable value.
    pub missing: usize,
    /// Times too far from their block's first time to store.
    pub out_of_range: usize,
    /// Distinct values in a text column.
    pub distinct: usize,
    /// Text values dropped because the value list was full.
    pub overflowed: usize,
}

/// One column's stored values in one block, one per row, for searching. A
/// row marked missing holds zero.
#[derive(Debug, Clone, Copy)]
pub enum BlockValues<'a> {
    /// Milliseconds after `base`, the block's first time; `base` is `None`
    /// if no row in the block has a time.
    Time {
        /// The block's first time.
        base: Option<i64>,
        /// Each row's time, as an offset from `base`.
        offsets: &'a [i32],
    },
    /// [`Level`]s as `u8`.
    Level(&'a [u8]),
    /// Whole numbers.
    SmallInt(&'a [u16]),
    /// 32-bit floats.
    Number(&'a [f32]),
    /// Codes into the column's value list.
    Category(&'a [u16]),
}

/// One block of [`BLOCK_RECORDS`] records, summarised.
#[derive(Debug, Clone, PartialEq)]
pub struct BlockSummary {
    /// Earliest and latest stored time, if the block has a time column with
    /// any values.
    pub time: Option<(i64, i64)>,
    /// One bit per [`Level`] that appears (see [`Level::bit`]).
    pub levels: u8,
    /// Smallest and largest value of each column, for numeric columns with any
    /// values in the block; `None` for other columns.
    pub ranges: Vec<Option<(f64, f64)>>,
    /// Bit `i` is set if column `i` had a value in this block that it couldn't
    /// store, so a missing marker there may hide a value.
    pub unstored: u8,
    /// Bit `i` is set if column `i`, a 32-bit float column, stored a value in
    /// this block that it couldn't hold exactly.
    pub inexact: u8,
}

/// A column and its missing markers.
#[derive(Debug, Clone)]
struct Column {
    spec: FieldSpec,
    data: Data,
    missing: Bits,
    stats: ColumnStats,
}

/// The kept fields of one shard's records, filled one record at a time.
#[derive(Debug, Clone)]
pub struct ColumnStore {
    format: Format,
    columns: Vec<Column>,
    /// For CSV: column position in the record to slot, `usize::MAX` if not kept.
    csv_slots: Vec<usize>,
    /// The time and level columns that block summaries follow: the first of
    /// each, if more than one is kept.
    summary_time: Option<usize>,
    summary_level: Option<usize>,
    rows: usize,
    blocks: Vec<BlockSummary>,
}

impl ColumnStore {
    /// Stores `fields` of records in `format`, up to [`MAX_STORED_FIELDS`].
    /// CSV fields are found by column.
    pub fn new(fields: &[FieldSpec], format: Format) -> Self {
        let fields = fields
            .get(..fields.len().min(MAX_STORED_FIELDS))
            .unwrap_or_default();
        let columns = fields
            .iter()
            .map(|spec| Column {
                spec: spec.clone(),
                data: match spec.kind {
                    StoredKind::Time => Data::Time {
                        block_base: Vec::new(),
                        offsets: Pages::new(),
                    },
                    StoredKind::Level => Data::Level {
                        levels: Pages::new(),
                        spellings: Box::default(),
                    },
                    StoredKind::SmallInt => Data::SmallInt(Pages::new()),
                    StoredKind::Number => Data::Number(Pages::new()),
                    StoredKind::Category => Data::Category {
                        codes: Pages::new(),
                        lookup: HashMap::new(),
                        values: Vec::new(),
                    },
                },
                missing: Bits::new(),
                stats: ColumnStats::default(),
            })
            .collect::<Vec<_>>();
        let mut csv_slots = Vec::new();
        for (slot, spec) in fields.iter().enumerate() {
            if let Some(c) = spec.column {
                if csv_slots.len() <= c {
                    csv_slots.resize(c + 1, usize::MAX);
                }
                if let Some(s) = csv_slots.get_mut(c) {
                    *s = slot;
                }
            }
        }
        let first = |kind| fields.iter().position(|f| f.kind == kind);
        Self {
            format,
            summary_time: first(StoredKind::Time),
            summary_level: first(StoredKind::Level),
            columns,
            csv_slots,
            rows: 0,
            blocks: Vec::new(),
        }
    }

    /// Reads the kept fields out of `record` and appends them as the next row.
    /// The first occurrence of a repeated key is used. A malformed record keeps
    /// the fields before the problem.
    pub fn push(&mut self, record: &[u8]) {
        let mut found: [Option<Value<'_>>; MAX_STORED_FIELDS] = [None; MAX_STORED_FIELDS];
        let wanted = self.columns.len();
        let mut have = 0;
        for field in record_fields(record, self.format).map_while(Result::ok) {
            let slot = match &field.key {
                Key::Name(name) => self.columns.iter().position(|c| name.is(&c.spec.name)),
                Key::Column(c) => match self.csv_slots.get(*c) {
                    Some(&s) if s != usize::MAX => Some(s),
                    Some(_) => None,
                    None => break, // Past the last kept column.
                },
            };
            if let Some(cell) = slot.and_then(|s| found.get_mut(s)) {
                if cell.is_none() {
                    *cell = Some(field.value);
                    have += 1;
                    if have == wanted {
                        break;
                    }
                }
            }
        }

        let row = self.rows;
        let block = row / BLOCK_RECORDS;
        if row % BLOCK_RECORDS == 0 {
            self.blocks.push(BlockSummary {
                time: None,
                levels: 0,
                ranges: vec![None; self.columns.len()],
                unstored: 0,
                inexact: 0,
            });
        }
        for (slot, column) in self.columns.iter_mut().enumerate() {
            let value = found.get(slot).copied().flatten();
            let Some(summary) = self.blocks.last_mut() else {
                break;
            };
            let summarise = Some(slot) == self.summary_time || Some(slot) == self.summary_level;
            let stored = column.store(value, block, summary, slot, summarise);
            column.missing.push(!stored);
            if !stored {
                column.stats.missing += 1;
                if value.is_some() {
                    summary.unstored |= 1 << slot;
                }
            }
        }
        self.rows += 1;
    }

    /// Rows stored.
    pub fn rows(&self) -> usize {
        self.rows
    }

    /// The fields kept, in column order.
    pub fn fields(&self) -> impl Iterator<Item = &FieldSpec> {
        self.columns.iter().map(|c| &c.spec)
    }

    /// `None` if the row is missing the value, or either index is too big.
    pub fn cell(&self, row: usize, column: usize) -> Option<Cell<'_>> {
        let c = self.columns.get(column)?;
        if row >= self.rows || c.missing.get(row) {
            return None;
        }
        Some(match &c.data {
            Data::Time {
                block_base,
                offsets,
            } => {
                let base = (*block_base.get(row / BLOCK_RECORDS)?)?;
                Cell::Time(base + i64::from(offsets.get(row)?))
            }
            Data::Level { levels, .. } => Cell::Level(Level::from_u8(levels.get(row)?)?),
            Data::SmallInt(p) => Cell::Number(f64::from(p.get(row)?)),
            Data::Number(p) => Cell::Number(f64::from(p.get(row)?)),
            Data::Category { codes, values, .. } => {
                Cell::Text(values.get(usize::from(codes.get(row)?))?)
            }
        })
    }

    /// Column `column`'s values in block `block`, and the block's missing
    /// markers (see [`Bits::page`]). `None` if either is out of range.
    pub fn block_values(&self, column: usize, block: usize) -> Option<(BlockValues<'_>, &[u64])> {
        let c = self.columns.get(column)?;
        let values = match &c.data {
            Data::Time {
                block_base,
                offsets,
            } => BlockValues::Time {
                base: block_base.get(block).copied().flatten(),
                offsets: offsets.page(block)?,
            },
            Data::Level { levels, .. } => BlockValues::Level(levels.page(block)?),
            Data::SmallInt(p) => BlockValues::SmallInt(p.page(block)?),
            Data::Number(p) => BlockValues::Number(p.page(block)?),
            Data::Category { codes, .. } => BlockValues::Category(codes.page(block)?),
        };
        Some((values, c.missing.page(block)?))
    }

    /// The time and level columns that block summaries follow, if any.
    pub fn summarised(&self) -> (Option<usize>, Option<usize>) {
        (self.summary_time, self.summary_level)
    }

    /// How a level column's values were written, by `Level as u8`; `None` if
    /// `column` isn't a level column.
    pub fn level_spellings(&self, column: usize) -> Option<&[Spelling; 7]> {
        match &self.columns.get(column)?.data {
            Data::Level { spellings, .. } => Some(spellings),
            _ => None,
        }
    }

    /// A text column's distinct values as their decoded bytes, with the code
    /// each is stored as; `None` if `column` isn't a text column.
    pub fn category_values(&self, column: usize) -> Option<impl Iterator<Item = (&[u8], u16)>> {
        match &self.columns.get(column)?.data {
            Data::Category { lookup, .. } => Some(lookup.iter().map(|(k, &c)| (k.as_ref(), c))),
            _ => None,
        }
    }

    /// How many distinct values a text column holds; 0 for other columns.
    pub fn category_count(&self, column: usize) -> usize {
        match self.columns.get(column).map(|c| &c.data) {
            Some(Data::Category { values, .. }) => values.len(),
            _ => 0,
        }
    }

    /// One summary per [`BLOCK_RECORDS`] rows; the last may cover fewer.
    pub fn blocks(&self) -> &[BlockSummary] {
        &self.blocks
    }

    /// Per column, in column order.
    pub fn stats(&self) -> impl Iterator<Item = ColumnStats> + '_ {
        self.columns.iter().map(|c| c.stats)
    }

    /// Heap bytes of every column, marker and summary.
    pub fn heap_bytes(&self) -> usize {
        let columns: usize = self.columns.iter().map(Column::heap_bytes).sum();
        let summaries = self.blocks.capacity() * core::mem::size_of::<BlockSummary>()
            + self.blocks.len() * self.columns.len() * core::mem::size_of::<Option<(f64, f64)>>();
        columns + summaries
    }
}

impl Column {
    /// Appends `value` to this column, updating the block's number ranges and
    /// inexact marks, and its time range or levels if `summarise`. Returns
    /// false, storing zero, if there is nothing to store.
    fn store(
        &mut self,
        value: Option<Value<'_>>,
        block: usize,
        summary: &mut BlockSummary,
        slot: usize,
        summarise: bool,
    ) -> bool {
        match &mut self.data {
            Data::Time {
                block_base,
                offsets,
            } => {
                if block_base.len() <= block {
                    block_base.resize(block + 1, None);
                }
                let ms = value.and_then(|v| v.timestamp());
                let base_slot = block_base.get_mut(block);
                let offset = match (ms, base_slot) {
                    (Some(ms), Some(base)) => {
                        let base_ms = *base.get_or_insert(ms);
                        match i32::try_from(ms - base_ms) {
                            Ok(offset) => Some((ms, offset)),
                            Err(_) => {
                                self.stats.out_of_range += 1;
                                None
                            }
                        }
                    }
                    _ => None,
                };
                offsets.push(offset.map_or(0, |(_, o)| o));
                if let Some((ms, _)) = offset.filter(|_| summarise) {
                    let (lo, hi) = summary.time.get_or_insert((ms, ms));
                    *lo = (*lo).min(ms);
                    *hi = (*hi).max(ms);
                }
                offset.is_some()
            }
            Data::Level { levels, spellings } => {
                let text = value.map(|v| v.text_bytes());
                let level = text
                    .as_ref()
                    .map(|t| Level::parse(t).unwrap_or(Level::Other));
                levels.push(level.map_or(0, |l| l as u8));
                if let (Some(l), Some(text)) = (level, &text) {
                    if let Some(spelling) = spellings.get_mut(l as usize) {
                        match spelling {
                            Spelling::Unseen => *spelling = Spelling::One(text.as_ref().into()),
                            Spelling::One(seen) if **seen != **text => {
                                *spelling = Spelling::Several;
                            }
                            _ => {}
                        }
                    }
                }
                if let Some(l) = level.filter(|_| summarise) {
                    summary.levels |= l.bit();
                }
                level.is_some()
            }
            Data::SmallInt(ints) => {
                let n = value.and_then(|v| v.number());
                match n {
                    Some(n) if n.fract() == 0.0 && (0.0..=65535.0).contains(&n) => {
                        ints.push(n as u16);
                    }
                    Some(_) => {
                        // Doesn't fit 16 bits: widen the whole column, keep going.
                        let mut widened = Pages::new();
                        for old in ints.iter() {
                            widened.push(f32::from(old));
                        }
                        self.data = Data::Number(widened);
                        return self.store_widened(n, summary, slot);
                    }
                    None => ints.push(0),
                }
                if let Some(n) = n {
                    widen_range(summary, slot, n);
                }
                n.is_some()
            }
            Data::Number(numbers) => {
                let n = value.and_then(|v| v.number());
                numbers.push(n.map_or(0.0, |n| n as f32));
                if let Some(n) = n {
                    note_number(summary, slot, n);
                }
                n.is_some()
            }
            Data::Category {
                codes,
                lookup,
                values,
            } => {
                let Some(value) = value else {
                    codes.push(0);
                    return false;
                };
                // Looked up by raw bytes: no UTF-8 check unless the value is new.
                let bytes = value.text_bytes();
                let code = match lookup.get(bytes.as_ref()) {
                    Some(&code) => Some(code),
                    None => match u16::try_from(values.len()) {
                        Ok(code) => {
                            lookup.insert(bytes.as_ref().into(), code);
                            values.push(String::from_utf8_lossy(&bytes).into());
                            self.stats.distinct = values.len();
                            Some(code)
                        }
                        Err(_) => {
                            self.stats.overflowed += 1;
                            None
                        }
                    },
                };
                codes.push(code.unwrap_or(0));
                code.is_some()
            }
        }
    }

    /// Finishes storing after [`store`](Self::store) widened a 16-bit column.
    fn store_widened(&mut self, n: Option<f64>, summary: &mut BlockSummary, slot: usize) -> bool {
        if let Data::Number(numbers) = &mut self.data {
            numbers.push(n.map_or(0.0, |n| n as f32));
        }
        if let Some(n) = n {
            note_number(summary, slot, n);
        }
        self.spec.kind = StoredKind::Number;
        n.is_some()
    }

    /// Heap bytes of values, markers and value list.
    fn heap_bytes(&self) -> usize {
        let data = match &self.data {
            Data::Time {
                block_base,
                offsets,
            } => block_base.capacity() * core::mem::size_of::<Option<i64>>() + offsets.heap_bytes(),
            Data::Level { levels, .. } => levels.heap_bytes(),
            Data::SmallInt(p) => p.heap_bytes(),
            Data::Number(p) => p.heap_bytes(),
            Data::Category {
                codes,
                lookup,
                values,
            } => {
                let text: usize = values.iter().map(|v| v.len() * 2).sum();
                codes.heap_bytes()
                    + text
                    + lookup.capacity() * (core::mem::size_of::<(Box<[u8]>, u16)>() + 1)
                    + values.capacity() * core::mem::size_of::<Box<str>>()
            }
        };
        data + self.missing.heap_bytes()
    }
}

/// Records `n`, stored as a 32-bit float in column `slot`: grows the range to
/// include the stored value, and marks the column inexact if it changed `n`.
fn note_number(summary: &mut BlockSummary, slot: usize, n: f64) {
    let stored = f64::from(n as f32);
    if stored != n {
        summary.inexact |= 1 << slot;
    }
    widen_range(summary, slot, stored);
}

/// Grows column `slot`'s range in `summary` to include `n`.
fn widen_range(summary: &mut BlockSummary, slot: usize, n: f64) {
    if let Some(range) = summary.ranges.get_mut(slot) {
        let (lo, hi) = range.get_or_insert((n, n));
        *lo = lo.min(n);
        *hi = hi.max(n);
    }
}

/// Fills a store by walking `records`, for tests and the command line.
pub fn store_all<'a>(
    records: impl IntoIterator<Item = &'a [u8]>,
    fields: &[FieldSpec],
    format: Format,
) -> ColumnStore {
    let mut store = ColumnStore::new(fields, format);
    for record in records {
        store.push(record);
    }
    store
}
