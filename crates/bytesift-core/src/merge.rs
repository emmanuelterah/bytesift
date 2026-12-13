//! Placing several files' lines in one order, by time.
//!
//! The rule: repeatedly take the next line of whichever file's next line has
//! the earliest time, and on a tie, the file that comes first. A line without
//! a time takes the time of the line before it in its file; lines before a
//! file's first time take that first time. Each file's lines keep their own
//! order, so a merge never reorders a file, only interleaves them.
//!
//! A file is merged only if it has a time on some line and no more than 1 in
//! 100 of its timed lines go back in time (are earlier than the last time
//! before them). Other files are placed after the merged ones, whole, in the
//! order they were given.
//!
//! The merge is computed by [`Merger`], which works from each file's block
//! summaries ([`ShardTimes`]) and asks for lines' times only where it can't
//! place a whole block from its summary, as where files' times overlap. The
//! result, [`MergedOrder`], costs one byte per line.

use crate::columns::{BlockValues, ColumnStore, BLOCK_RECORDS};
use crate::search::RowSet;

/// More files than this can't be merged: a line's file is held in a byte.
pub const MAX_FILES: usize = 255;

/// Every this many lines, [`MergedOrder`] notes how many of each file's lines
/// came before, so finding a line scans at most this many.
const CHECKPOINT_EVERY: usize = 4096;

/// One block of a shard's time column, summarised.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BlockTimes {
    /// Lines in the block.
    pub rows: usize,
    /// The latest time in the block, if any line has one.
    pub max: Option<i64>,
    /// The time of the block's last timed line, if any.
    pub last: Option<i64>,
}

/// A shard's time column, summarised for merging.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShardTimes {
    /// Lines in the shard.
    pub rows: usize,
    /// Lines with a time.
    pub timed: u64,
    /// Timed lines earlier than the last time before them in the shard.
    pub backward: u64,
    /// The shard's first time, if any line has one.
    pub first: Option<i64>,
    /// The shard's last time.
    pub last: Option<i64>,
    /// In order, covering every line.
    pub blocks: Vec<BlockTimes>,
}

/// Each line's stored time in `column`, a time column, for every row of the
/// block; `None` where a line has none, including times the column couldn't
/// store.
fn block_times(store: &ColumnStore, column: usize, block: usize) -> Vec<Option<i64>> {
    let rows = store
        .rows()
        .saturating_sub(block * BLOCK_RECORDS)
        .min(BLOCK_RECORDS);
    let Some((BlockValues::Time { base, offsets }, missing)) = store.block_values(column, block)
    else {
        return vec![None; rows];
    };
    (0..rows)
        .map(|i| {
            let present = missing.get(i / 64).is_some_and(|w| w >> (i % 64) & 1 == 0);
            match (present, base, offsets.get(i)) {
                (true, Some(base), Some(&offset)) => Some(base + i64::from(offset)),
                _ => None,
            }
        })
        .collect()
}

/// Summarises time column `column` of `store`, one shard's kept fields.
pub fn shard_times(store: &ColumnStore, column: usize) -> ShardTimes {
    let mut summary = ShardTimes {
        rows: store.rows(),
        timed: 0,
        backward: 0,
        first: None,
        last: None,
        blocks: Vec::new(),
    };
    for block in 0..store.blocks().len() {
        let times = block_times(store, column, block);
        let mut summarised = BlockTimes {
            rows: times.len(),
            max: None,
            last: None,
        };
        for t in times.into_iter().flatten() {
            summary.timed += 1;
            if summary.last.is_some_and(|last| t < last) {
                summary.backward += 1;
            }
            summary.first.get_or_insert(t);
            summary.last = Some(t);
            summarised.max = Some(summarised.max.map_or(t, |m| m.max(t)));
            summarised.last = Some(t);
        }
        summary.blocks.push(summarised);
    }
    summary
}

/// The stored times of `count` lines of `store` from row `from`, in time
/// column `column`; `None` for a line without one. Shorter if the store
/// ends first.
pub fn row_times(
    store: &ColumnStore,
    column: usize,
    from: usize,
    count: usize,
) -> Vec<Option<i64>> {
    let end = from.saturating_add(count).min(store.rows());
    let mut out = Vec::with_capacity(end.saturating_sub(from));
    let mut row = from;
    while row < end {
        let block = row / BLOCK_RECORDS;
        let times = block_times(store, column, block);
        let skip = row - block * BLOCK_RECORDS;
        let take = (end - row).min(times.len().saturating_sub(skip));
        if take == 0 {
            break;
        }
        out.extend(times.into_iter().skip(skip).take(take));
        row += take;
    }
    out
}

/// Where a file's lines go, and if not merged, why.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Placement {
    /// Merged with the other files by time.
    Merged,
    /// After the merged files: no field was found to give lines a time, or
    /// it isn't kept in memory.
    NoTimestamp,
    /// After the merged files: no line has a time it could read.
    NoTimes,
    /// After the merged files: too many lines go back in time.
    OutOfOrder {
        /// Timed lines earlier than the last time before them.
        backward: u64,
        /// Lines with a time.
        timed: u64,
    },
}

/// One file's times, from its shards' summaries, in file order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileTimes {
    /// Lines in the file.
    pub rows: usize,
    /// Lines with a time.
    pub timed: u64,
    /// Timed lines earlier than the last time before them in the file.
    pub backward: u64,
    /// The file's first time.
    pub first: Option<i64>,
    /// Each block's first line in the file, and its summary.
    blocks: Vec<(usize, BlockTimes)>,
}

impl FileTimes {
    /// Joins the summaries of a file's shards, given in file order.
    pub fn from_shards(shards: &[ShardTimes]) -> Self {
        let mut file = FileTimes {
            rows: 0,
            timed: 0,
            backward: 0,
            first: None,
            blocks: Vec::new(),
        };
        let mut last: Option<i64> = None;
        for shard in shards {
            file.timed += shard.timed;
            file.backward += shard.backward;
            // The shard's first time follows the last time of the shards before.
            if let (Some(before), Some(first)) = (last, shard.first) {
                if first < before {
                    file.backward += 1;
                }
            }
            file.first = file.first.or(shard.first);
            last = shard.last.or(last);
            for block in &shard.blocks {
                file.blocks.push((file.rows, *block));
                file.rows += block.rows;
            }
        }
        file
    }

    /// Whether the file is merged by time, and if not, why.
    pub fn placement(&self) -> Placement {
        if self.timed == 0 || self.first.is_none() {
            Placement::NoTimes
        } else if self.backward.saturating_mul(100) > self.timed {
            Placement::OutOfOrder {
                backward: self.backward,
                timed: self.timed,
            }
        } else {
            Placement::Merged
        }
    }
}

/// One file to be placed: its lines, and its times if it has a kept
/// timestamp field.
#[derive(Debug, Clone)]
pub struct MergeFile {
    /// Lines in the file.
    pub rows: usize,
    /// `None` if the file has no kept timestamp field.
    pub times: Option<FileTimes>,
}

/// What [`Merger::run`] needs next.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// The times of file `file`'s lines from `row`, as many as is convenient,
    /// given with [`Merger::give_times`].
    Need {
        /// The file, by its place in the list given.
        file: usize,
        /// Its first line wanted.
        row: usize,
    },
    /// Every line is placed; call [`Merger::finish`].
    Done,
}

/// A merged file's progress.
#[derive(Debug, Clone)]
struct Cursor {
    times: FileTimes,
    /// The next line to place.
    next: usize,
    /// The time of the last line placed, or the file's first time.
    carried: i64,
    /// Lines' times given from this line on.
    window_start: usize,
    window: Vec<Option<i64>>,
}

impl Cursor {
    fn done(&self) -> bool {
        self.next >= self.times.rows
    }

    /// The time of the next line, if its time was given.
    fn head(&self) -> Option<i64> {
        let i = self.next.checked_sub(self.window_start)?;
        self.window.get(i).map(|t| t.unwrap_or(self.carried))
    }

    /// The block starting at the next line, if one does.
    fn block_here(&self) -> Option<BlockTimes> {
        let at = self
            .times
            .blocks
            .partition_point(|(first, _)| *first < self.next);
        self.times
            .blocks
            .get(at)
            .filter(|(first, _)| *first == self.next)
            .map(|(_, b)| *b)
    }
}

/// Places several files' lines in one order by time (see the module's
/// rule), asking for lines' times only where block summaries don't settle
/// the order.
#[derive(Debug, Clone)]
pub struct Merger {
    /// Every file, in the order given; `None` for files placed after.
    cursors: Vec<Option<Cursor>>,
    rows: Vec<usize>,
    placements: Vec<Placement>,
    /// Each placed line's file.
    order: Vec<u8>,
    /// The file last taken from, whose next block may be placed whole.
    current: Option<usize>,
    /// Lines whose times were given, for reporting what merging cost.
    given: u64,
}

impl Merger {
    /// Starts placing `files`, at most [`MAX_FILES`]; any beyond are ignored.
    pub fn new(files: Vec<MergeFile>) -> Self {
        let mut merger = Merger {
            cursors: Vec::new(),
            rows: Vec::new(),
            placements: Vec::new(),
            order: Vec::new(),
            current: None,
            given: 0,
        };
        for file in files.into_iter().take(MAX_FILES) {
            let placement = file
                .times
                .as_ref()
                .map_or(Placement::NoTimestamp, FileTimes::placement);
            let cursor = match (placement, file.times) {
                (Placement::Merged, Some(times)) => Some(Cursor {
                    carried: times.first.unwrap_or(0),
                    times,
                    next: 0,
                    window_start: 0,
                    window: Vec::new(),
                }),
                _ => None,
            };
            merger.cursors.push(cursor);
            merger.rows.push(file.rows);
            merger.placements.push(placement);
        }
        merger
    }

    /// Where each file goes, in the order given.
    pub fn placements(&self) -> &[Placement] {
        &self.placements
    }

    /// Gives the times of file `file`'s lines from `row` on: `None` for a
    /// line without one. Replaces any times given before for that file.
    pub fn give_times(&mut self, file: usize, row: usize, times: Vec<Option<i64>>) {
        if let Some(Some(cursor)) = self.cursors.get_mut(file) {
            self.given += times.len() as u64;
            cursor.window_start = row;
            cursor.window = times;
        }
    }

    /// Lines whose times have been given so far.
    pub fn times_given(&self) -> u64 {
        self.given
    }

    /// Places lines until every one is placed, or some line's time is needed.
    pub fn run(&mut self) -> Step {
        loop {
            let active: Vec<usize> = (0..self.cursors.len())
                .filter(|&f| self.cursor(f).is_some_and(|c| !c.done()))
                .collect();
            if active.is_empty() {
                return Step::Done;
            }
            // The file last taken from may continue with a whole block,
            // without its lines' times.
            if let Some(m) = self.current.filter(|m| active.contains(m)) {
                if let Some(block) = self.cursor(m).and_then(Cursor::block_here) {
                    if let Some(need) = self.unknown_head(&active, Some(m)) {
                        return need;
                    }
                    let carried = self.cursor(m).map_or(0, |c| c.carried);
                    // An upper bound on every line's time in the block.
                    let latest = block.max.map_or(carried, |max| max.max(carried));
                    if self.wins(m, latest, &active) {
                        self.take(m, block.rows, block.last);
                        continue;
                    }
                }
            }
            if let Some(need) = self.unknown_head(&active, None) {
                return need;
            }
            let Some(m) = self.earliest(&active) else {
                return Step::Done;
            };
            self.current = Some(m);
            self.take_while_earliest(m, &active);
        }
    }

    /// The first file in `active`, other than `except`, whose next line's time
    /// isn't known, as a request for it.
    fn unknown_head(&self, active: &[usize], except: Option<usize>) -> Option<Step> {
        active
            .iter()
            .filter(|&&f| Some(f) != except)
            .find(|&&f| self.cursor(f).is_some_and(|c| c.head().is_none()))
            .map(|&f| Step::Need {
                file: f,
                row: self.cursor(f).map_or(0, |c| c.next),
            })
    }

    /// The file whose next line comes first: earliest time, then first file.
    fn earliest(&self, active: &[usize]) -> Option<usize> {
        active
            .iter()
            .filter_map(|&f| Some((self.cursor(f)?.head()?, f)))
            .min()
            .map(|(_, f)| f)
    }

    /// Whether a line of file `m` at time `t` comes before every other
    /// active file's next line: earlier files must be later than `t`, later
    /// files no earlier.
    fn wins(&self, m: usize, t: i64, active: &[usize]) -> bool {
        active
            .iter()
            .filter(|&&o| o != m)
            .all(|&o| match self.cursor(o).and_then(Cursor::head) {
                Some(head) if o < m => t < head,
                Some(head) => t <= head,
                None => false,
            })
    }

    /// Places file `m`'s lines one by one, while each comes first and its time
    /// is known.
    fn take_while_earliest(&mut self, m: usize, active: &[usize]) {
        // Other files' next lines don't move while `m` is taken from.
        let (mut before, mut after) = (i64::MAX, i64::MAX);
        for &o in active.iter().filter(|&&o| o != m) {
            if let Some(head) = self.cursor(o).and_then(Cursor::head) {
                if o < m {
                    before = before.min(head);
                } else {
                    after = after.min(head);
                }
            }
        }
        let Some(Some(cursor)) = self.cursors.get_mut(m) else {
            return;
        };
        let mut taken = 0;
        while let Some(t) = cursor.head() {
            if cursor.done() || !(t < before && t <= after) {
                break;
            }
            cursor.carried = t;
            cursor.next += 1;
            taken += 1;
        }
        let file = m as u8;
        self.order.extend(std::iter::repeat(file).take(taken));
    }

    /// Places the next `rows` lines of file `m` whole; `last` is the time of
    /// the last timed line among them.
    fn take(&mut self, m: usize, rows: usize, last: Option<i64>) {
        if let Some(Some(cursor)) = self.cursors.get_mut(m) {
            let rows = rows.min(cursor.times.rows - cursor.next);
            cursor.next += rows;
            if let Some(last) = last {
                cursor.carried = last;
            }
            self.order.extend(std::iter::repeat(m as u8).take(rows));
        }
    }

    fn cursor(&self, f: usize) -> Option<&Cursor> {
        self.cursors.get(f).and_then(Option::as_ref)
    }

    /// The finished order: the merged lines, then each file placed after, whole.
    pub fn finish(self) -> MergedOrder {
        let mut order = self.order;
        for (f, placement) in self.placements.iter().enumerate() {
            if *placement != Placement::Merged {
                let rows = self.rows.get(f).copied().unwrap_or(0);
                order.extend(std::iter::repeat(f as u8).take(rows));
            }
        }
        MergedOrder::new(order, self.rows.len())
    }
}

/// Lines of several files in one order: for each place, which file's line is
/// there. Each file's lines keep their own order, so the line is that file's
/// next one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergedOrder {
    files: usize,
    order: Vec<u8>,
    /// For every [`CHECKPOINT_EVERY`] places, each file's lines before it.
    checkpoints: Vec<u32>,
}

impl MergedOrder {
    /// The order whose place `p` holds a line of file `order[p]`, among
    /// `files` files.
    pub fn new(mut order: Vec<u8>, files: usize) -> Self {
        order.shrink_to_fit();
        let mut checkpoints = Vec::with_capacity(order.len() / CHECKPOINT_EVERY * files + files);
        let mut counts = vec![0u32; files];
        for (p, &f) in order.iter().enumerate() {
            if p % CHECKPOINT_EVERY == 0 {
                checkpoints.extend_from_slice(&counts);
            }
            if let Some(n) = counts.get_mut(usize::from(f)) {
                *n += 1;
            }
        }
        MergedOrder {
            files,
            order,
            checkpoints,
        }
    }

    /// Lines in the order.
    pub fn len(&self) -> usize {
        self.order.len()
    }

    /// Whether there are no lines.
    pub fn is_empty(&self) -> bool {
        self.order.is_empty()
    }

    /// Each file's lines before place `p`.
    pub fn rows_before(&self, p: usize) -> Vec<usize> {
        let p = p.min(self.order.len());
        let c = p / CHECKPOINT_EVERY;
        let mut counts: Vec<usize> = self
            .checkpoints
            .get(c * self.files..(c + 1) * self.files)
            .map_or_else(
                || vec![0; self.files],
                |s| s.iter().map(|&n| n as usize).collect(),
            );
        for &f in self.order.get(c * CHECKPOINT_EVERY..p).unwrap_or_default() {
            if let Some(n) = counts.get_mut(usize::from(f)) {
                *n += 1;
            }
        }
        counts
    }

    /// The `count` lines from place `from`, as runs of `(file, first row,
    /// lines)` with consecutive lines of one file joined.
    pub fn runs(&self, from: usize, count: usize) -> Vec<(usize, usize, usize)> {
        let mut rows = self.rows_before(from);
        let end = from.saturating_add(count).min(self.order.len());
        let mut runs: Vec<(usize, usize, usize)> = Vec::new();
        for &f in self.order.get(from..end).unwrap_or_default() {
            let f = usize::from(f);
            let Some(row) = rows.get_mut(f) else {
                continue;
            };
            match runs.last_mut() {
                Some((file, first, n)) if *file == f && *first + *n == *row => *n += 1,
                _ => runs.push((f, *row, 1)),
            }
            *row += 1;
        }
        runs
    }

    /// The order of only the lines in `keep`, one set of rows per file, in
    /// file order: for a search, its matches in time order. A place in the
    /// result holds a file's next kept line, so the rows that
    /// [`runs`](Self::runs) gives count each file's kept lines from 0. A file
    /// without a set keeps none.
    pub fn select(&self, keep: &[RowSet]) -> MergedOrder {
        let mut rows = vec![0usize; self.files];
        let mut order = Vec::with_capacity(keep.iter().map(RowSet::count).sum());
        for &f in &self.order {
            let file = usize::from(f);
            let Some(row) = rows.get_mut(file) else {
                continue;
            };
            if keep.get(file).is_some_and(|k| k.contains(*row)) {
                order.push(f);
            }
            *row += 1;
        }
        MergedOrder::new(order, self.files)
    }

    /// The bytes the order takes in memory.
    pub fn memory_bytes(&self) -> usize {
        self.order.capacity() + self.checkpoints.capacity() * 4
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::columns::store_all;
    use crate::format::Format;
    use crate::schema::{FieldSpec, StoredKind};
    use crate::time::format_timestamp;

    const START: i64 = 1_795_852_800_000;

    /// A file's lines from their times: `None` for a line without one.
    fn lines(times: &[Option<i64>]) -> Vec<String> {
        times
            .iter()
            .map(|t| match t {
                Some(t) => format!("{{\"ts\":\"{}\",\"n\":1}}", format_timestamp(*t)),
                None => "{\"n\":1}".to_string(),
            })
            .collect()
    }

    fn store(times: &[Option<i64>]) -> ColumnStore {
        let lines = lines(times);
        let spec = FieldSpec {
            name: "ts".into(),
            column: None,
            kind: StoredKind::Time,
        };
        store_all(lines.iter().map(|l| l.as_bytes()), &[spec], Format::Jsonl)
    }

    /// Merges files, each split into shards of `shard_rows` lines, giving
    /// `chunk` lines' times per request. Returns the order and the requests.
    fn merge(files: &[Vec<Option<i64>>], shard_rows: usize, chunk: usize) -> (Vec<u8>, usize) {
        let stores: Vec<Vec<ColumnStore>> = files
            .iter()
            .map(|f| f.chunks(shard_rows.max(1)).map(store).collect())
            .collect();
        let merge_files = stores
            .iter()
            .zip(files)
            .map(|(shards, f)| MergeFile {
                rows: f.len(),
                times: Some(FileTimes::from_shards(
                    &shards.iter().map(|s| shard_times(s, 0)).collect::<Vec<_>>(),
                )),
            })
            .collect();
        let mut merger = Merger::new(merge_files);
        let mut requests = 0;
        while let Step::Need { file, row } = merger.run() {
            requests += 1;
            assert!(requests < 1_000_000, "the merger keeps asking");
            let shard = row / shard_rows;
            let local = row % shard_rows;
            let times = row_times(&stores[file][shard], 0, local, chunk);
            merger.give_times(file, row, times);
        }
        let order = merger.finish();
        let all = order.runs(0, order.len());
        let flat = all
            .iter()
            .flat_map(|&(f, _, n)| std::iter::repeat(f as u8).take(n))
            .collect();
        (flat, requests)
    }

    /// The rule, done the plain way: every line's time worked out first.
    fn reference(files: &[Vec<Option<i64>>]) -> Vec<u8> {
        let effective: Vec<Vec<i64>> = files
            .iter()
            .map(|f| {
                let first = f.iter().flatten().next().copied().unwrap_or(0);
                let mut carried = first;
                f.iter()
                    .map(|t| {
                        carried = t.unwrap_or(carried);
                        carried
                    })
                    .collect()
            })
            .collect();
        let merged: Vec<bool> = files
            .iter()
            .map(|f| {
                let (mut timed, mut backward, mut last) = (0u64, 0u64, None);
                for t in f.iter().flatten() {
                    timed += 1;
                    if last.is_some_and(|l| *t < l) {
                        backward += 1;
                    }
                    last = Some(*t);
                }
                timed > 0 && backward * 100 <= timed
            })
            .collect();
        let mut next = vec![0usize; files.len()];
        let mut order = Vec::new();
        loop {
            let pick = (0..files.len())
                .filter(|&f| merged[f] && next[f] < files[f].len())
                .min_by_key(|&f| (effective[f][next[f]], f));
            let Some(f) = pick else { break };
            order.push(f as u8);
            next[f] += 1;
        }
        for (f, file) in files.iter().enumerate() {
            if !merged[f] {
                order.extend(std::iter::repeat(f as u8).take(file.len()));
            }
        }
        order
    }

    /// A tiny random number generator, so tests need no dependency.
    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        fn below(&mut self, n: u64) -> u64 {
            self.next() % n
        }
    }

    /// `rows` times from `start`, `step` ms apart on average, with some
    /// lines untimed and, if `jitter`, some pairs swapped.
    fn file(rng: &mut Rng, rows: usize, start: i64, step: u64, jitter: bool) -> Vec<Option<i64>> {
        let mut t = start;
        let mut times: Vec<Option<i64>> = (0..rows)
            .map(|_| {
                t += rng.below(step * 2) as i64;
                (rng.below(50) != 0).then_some(t)
            })
            .collect();
        if jitter {
            for i in (1..rows).step_by(400) {
                times.swap(i - 1, i);
            }
        }
        times
    }

    #[test]
    fn the_merge_follows_the_rule() {
        let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
        let overlapping = vec![
            file(&mut rng, 9_000, START, 5, false),
            file(&mut rng, 7_000, START + 3, 7, true),
            file(&mut rng, 5_000, START, 9, false),
        ];
        let back_to_back = vec![
            file(&mut rng, 10_000, START + 10_000_000, 3, false),
            file(&mut rng, 10_000, START, 3, false),
        ];
        let mut shuffled = file(&mut rng, 3_000, START, 5, false);
        for i in 0..shuffled.len() {
            let j = rng.below(shuffled.len() as u64) as usize;
            shuffled.swap(i, j);
        }
        let mixed = vec![
            file(&mut rng, 6_000, START, 4, false),
            shuffled,
            vec![None; 500],
            vec![Some(START + 2_000); 300],
            file(&mut rng, 6_000, START, 4, false),
        ];
        for files in [&overlapping, &back_to_back, &mixed] {
            let want = reference(files);
            for (shard_rows, chunk) in [(100_000, 100_000), (5_000, 4096), (3_001, 1_000)] {
                let (got, _) = merge(files, shard_rows, chunk);
                assert_eq!(got.len(), want.len());
                let first_difference = got.iter().zip(&want).position(|(a, b)| a != b);
                assert_eq!(
                    first_difference, None,
                    "shards of {shard_rows}, chunks of {chunk}"
                );
            }
        }
    }

    #[test]
    fn files_that_dont_overlap_are_placed_by_block() {
        let mut rng = Rng(7);
        let files = vec![
            file(&mut rng, 40_000, START + 50_000_000, 3, false),
            file(&mut rng, 40_000, START, 3, false),
        ];
        let (got, requests) = merge(&files, 100_000, 4096);
        assert_eq!(got, reference(&files));
        // Each file's first lines, and nothing else, were asked for.
        assert!(requests <= 3, "{requests} requests");
    }

    #[test]
    fn placement_says_why_a_file_comes_after() {
        let summary =
            |times: &[Option<i64>]| FileTimes::from_shards(&[shard_times(&store(times), 0)]);
        assert_eq!(summary(&[None, None]).placement(), Placement::NoTimes);
        let mut rng = Rng(3);
        let mut jittery = file(&mut rng, 2_000, START, 5, false);
        assert_eq!(summary(&jittery).placement(), Placement::Merged);
        // About 2 in 100 lines going back is too many.
        for i in (50..2_000).step_by(50) {
            jittery.swap(i - 1, i);
        }
        assert!(matches!(
            summary(&jittery).placement(),
            Placement::OutOfOrder { .. }
        ));
        let no_field = MergeFile {
            rows: 3,
            times: None,
        };
        assert_eq!(
            Merger::new(vec![no_field]).placements(),
            &[Placement::NoTimestamp]
        );
    }

    #[test]
    fn selecting_keeps_the_order_of_the_lines_kept() {
        // Files 0, 1, 0, 1, 1, 0, 2, ...
        let order = MergedOrder::new((0..30_000u32).map(|i| (i * 7 % 3) as u8).collect(), 3);
        let mut keep: Vec<RowSet> = (0..3).map(|_| RowSet::empty(10_000)).collect();
        for row in (0..10_000).step_by(3) {
            keep[0].insert(row);
        }
        for row in (5..10_000).step_by(5) {
            keep[1].insert(row);
        }
        let picked = order.select(&keep[..2]);
        assert_eq!(picked.len(), keep[0].count() + keep[1].count());
        // Walk both: each place of the selection is the next kept line.
        let mut seen = [0usize; 3];
        let mut want = Vec::new();
        for (f, first, n) in order.runs(0, order.len()) {
            for row in first..first + n {
                if keep.get(f).is_some_and(|k| f < 2 && k.contains(row)) {
                    want.push((f, seen[f]));
                    seen[f] += 1;
                }
            }
        }
        let got: Vec<(usize, usize)> = picked
            .runs(0, picked.len())
            .into_iter()
            .flat_map(|(f, first, n)| (first..first + n).map(move |k| (f, k)))
            .collect();
        assert_eq!(got, want);
    }

    #[test]
    fn runs_join_a_files_consecutive_lines() {
        let order = MergedOrder::new(vec![0, 0, 1, 0, 1, 1, 1], 2);
        assert_eq!(
            order.runs(0, 7),
            vec![(0, 0, 2), (1, 0, 1), (0, 2, 1), (1, 1, 3)]
        );
        assert_eq!(order.runs(3, 2), vec![(0, 2, 1), (1, 1, 1)]);
        let long = MergedOrder::new((0..20_000).map(|i| (i % 3 == 0) as u8).collect(), 2);
        assert_eq!(long.rows_before(10_001), vec![6_667, 3_334]);
    }
}
