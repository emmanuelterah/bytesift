//! The browser adapter: converts types and passes calls to `bytesift-core`,
//! deciding nothing itself. Functions mirror the core's; see there for details.
//!
//! Byte offsets cross into JavaScript as `f64`, exact up to 2^53 (8 PiB).
//! Formats are passed by name; an unknown name throws.

use bytesift_core::merge::{self, BlockTimes, FileTimes, MergeFile, MergedOrder, ShardTimes, Step};
use bytesift_core::schema::{chosen_specs, survey_sample, Candidate};
use bytesift_core::search::histogram::{histogram, time_column, time_range, Buckets};
use bytesift_core::search::{
    self, locate_field, pick_records, Counts, FieldCount, RowSet, Schema, ShardSearch,
};
use bytesift_core::{
    self as core, csv, ColumnStore, CsvHeader, FieldSpec, Format, Query, RecordIndexer, RecordRule,
    Scan, SparseIndex, StoredKind,
};

/// Matching rows of a search's results are read in stretches this close
/// together as one.
const PAGE_JOIN_GAP_BYTES: u64 = 256 * 1024;
use wasm_bindgen::prelude::*;

/// Work that reads records: one runs at a time, and a new one replaces it.
enum Job {
    Search(ShardSearch),
    Count(FieldCount),
}

impl Job {
    /// Passes whole records in `bytes`, from row `first_row`, to the job.
    fn check(&mut self, bytes: &[u8], first_row: u64) {
        match self {
            Job::Search(s) => s.check(bytes, first_row),
            Job::Count(c) => c.check(bytes, first_row),
        }
    }

    /// Passes the record of `row` to the job.
    fn check_one(&mut self, row: usize, record: &[u8]) {
        match self {
            Job::Search(s) => s.check_one(row, record),
            Job::Count(c) => c.check_one(row, record),
        }
    }
}

/// One shard worker's index and stored fields. The index is built first, so
/// rows can be shown; the fields are filled in a second pass over the same
/// range.
#[wasm_bindgen]
pub struct Shard {
    start: u64,
    format: Format,
    rule: RecordRule,
    indexer: Option<RecordIndexer>,
    index: Option<SparseIndex>,
    /// `None` when no fields are kept.
    store: Option<ColumnStore>,
    /// Finds records for the store during the second pass.
    filler: Option<RecordIndexer>,
    fields_done: bool,
    /// The search or count being read, by run.
    active: Option<(u32, Job)>,
    /// Finished searches the coordinator still offers, by run.
    finished: Vec<(u32, ShardSearch)>,
    /// A stretch of the active search being streamed, and its next row.
    streaming: Option<(RecordIndexer, usize)>,
}

#[wasm_bindgen]
impl Shard {
    /// Starts an index at record start `start`, keeping the fields described by
    /// `names`, `kinds` (see [`FieldChoice::kind`]) and `columns` (-1 for named
    /// keys), which must be the same length. `estimated_records` reserves
    /// memory up front (0 if unknown).
    #[wasm_bindgen(constructor)]
    pub fn new(
        start: f64,
        estimated_records: f64,
        format: &str,
        names: Vec<String>,
        kinds: Vec<u8>,
        columns: Vec<i32>,
    ) -> Result<Shard, JsError> {
        let format_parsed = Format::parse(format)
            .ok_or_else(|| JsError::new(&format!("unknown log format: {format}")))?;
        let specs = specs_from(names, kinds, columns)?;
        let rule = RecordRule::for_format(format_parsed);
        let store = (!specs.is_empty()).then(|| ColumnStore::new(&specs, format_parsed));
        Ok(Shard {
            start: start as u64,
            format: format_parsed,
            rule,
            indexer: Some(RecordIndexer::with_estimated_records(
                start as u64,
                rule,
                estimated_records as u64,
            )),
            index: None,
            store,
            filler: None,
            fields_done: false,
            active: None,
            finished: Vec::new(),
            streaming: None,
        })
    }

    /// A shard saved by [`save`](Self::save), for a file in `format`, ready
    /// at once with its index and stored fields. Throws if the bytes are
    /// damaged or from another version of bytesift.
    pub fn restore(bytes: &[u8], format: &str) -> Result<Shard, JsError> {
        let format_parsed = Format::parse(format)
            .ok_or_else(|| JsError::new(&format!("unknown log format: {format}")))?;
        let (index, store) =
            core::restore_shard(bytes).map_err(|e| JsError::new(&e.to_string()))?;
        Ok(Shard {
            start: index.start,
            format: format_parsed,
            rule: RecordRule::for_format(format_parsed),
            indexer: None,
            index: Some(index),
            fields_done: store.is_some(),
            store,
            filler: None,
            active: None,
            finished: Vec::new(),
            streaming: None,
        })
    }

    /// The index and stored fields as bytes, for [`restore`](Self::restore).
    /// Throws until indexing, and storing any kept fields, is finished.
    pub fn save(&self) -> Result<Vec<u8>, JsError> {
        let index = self
            .index
            .as_ref()
            .ok_or_else(|| JsError::new("this shard is still being indexed"))?;
        if self.store.is_some() && !self.fields_done {
            return Err(JsError::new("this shard's fields are still being stored"));
        }
        Ok(core::save_shard(index, self.store.as_ref()))
    }

    /// Indexes the next chunk. Throws once finished.
    pub fn push(&mut self, chunk: &[u8]) -> Result<(), JsError> {
        self.indexer
            .as_mut()
            .ok_or_else(|| JsError::new("this shard's index is already finished"))?
            .push(chunk);
        Ok(())
    }

    /// Completes the index. Throws if already finished.
    pub fn finish(&mut self) -> Result<(), JsError> {
        let indexer = self
            .indexer
            .take()
            .ok_or_else(|| JsError::new("this shard's index is already finished"))?;
        self.index = Some(indexer.finish());
        Ok(())
    }

    /// Starts over with a new set of fields to keep, given as for
    /// [`new`](Self::new): the stored fields are dropped and the next
    /// [`pushFields`](Self::push_fields) begins a fresh second pass. Throws if
    /// the lists differ in length or a kind is unknown.
    #[wasm_bindgen(js_name = setFields)]
    pub fn set_fields(
        &mut self,
        names: Vec<String>,
        kinds: Vec<u8>,
        columns: Vec<i32>,
    ) -> Result<(), JsError> {
        let specs = specs_from(names, kinds, columns)?;
        self.store = (!specs.is_empty()).then(|| ColumnStore::new(&specs, self.format));
        self.filler = None;
        self.fields_done = false;
        Ok(())
    }

    /// Stores the fields of the records in the next chunk of the second pass,
    /// which must cover the same range as the first, from its start. Throws
    /// before the index is finished, after the fields are, or if no fields are
    /// kept.
    #[wasm_bindgen(js_name = pushFields)]
    pub fn push_fields(&mut self, chunk: &[u8]) -> Result<(), JsError> {
        if self.index.is_none() || self.fields_done {
            return Err(JsError::new("fields are stored after indexing, once"));
        }
        let store = self
            .store
            .as_mut()
            .ok_or_else(|| JsError::new("no fields are kept"))?;
        let filler = self
            .filler
            .get_or_insert_with(|| RecordIndexer::new(self.start, self.rule));
        filler.push_visiting(chunk, &mut |record| store.push(record));
        Ok(())
    }

    /// Completes the second pass. Throws if it found a different number of
    /// records than the index, which means the file changed in between.
    #[wasm_bindgen(js_name = finishFields)]
    pub fn finish_fields(&mut self) -> Result<(), JsError> {
        let store = self
            .store
            .as_mut()
            .ok_or_else(|| JsError::new("no fields are kept"))?;
        let filler = self
            .filler
            .take()
            .unwrap_or_else(|| RecordIndexer::new(self.start, self.rule));
        filler.finish_visiting(&mut |record| store.push(record));
        let expected = self.index.as_ref().map_or(0, |i| i.records);
        if store.rows() as u64 != expected {
            return Err(JsError::new(
                "the file changed between indexing and reading fields; open it again",
            ));
        }
        self.fields_done = true;
        Ok(())
    }

    /// The stored fields of `count` rows from shard-local `from`, row by row:
    /// one string per kept field, or null where it is missing or not read yet.
    pub fn cells(&self, from: f64, count: f64) -> Vec<JsValue> {
        let Some(store) = &self.store else {
            return Vec::new();
        };
        let columns = store.fields().count();
        let from = from as usize;
        let end = from.saturating_add(count as usize).min(store.rows());
        let mut out = Vec::with_capacity(end.saturating_sub(from) * columns);
        for row in from..end {
            for column in 0..columns {
                out.push(
                    store
                        .cell(row, column)
                        .map_or(JsValue::NULL, |c| c.to_string().into()),
                );
            }
        }
        out
    }

    /// Heap bytes of the stored fields, 0 if none are kept.
    #[wasm_bindgen(js_name = fieldBytes)]
    pub fn field_bytes(&self) -> f64 {
        self.store.as_ref().map_or(0.0, |s| s.heap_bytes() as f64)
    }

    /// Records missing each kept field, in field order.
    #[wasm_bindgen(js_name = missingCounts)]
    pub fn missing_counts(&self) -> Vec<f64> {
        self.store.as_ref().map_or_else(Vec::new, |s| {
            s.stats().map(|st| st.missing as f64).collect()
        })
    }

    /// The kinds the fields ended up stored as, which can differ from those
    /// asked for: a small-number field widens when a value doesn't fit.
    #[wasm_bindgen(js_name = storedKinds)]
    pub fn stored_kinds(&self) -> Vec<u8> {
        self.store
            .as_ref()
            .map_or_else(Vec::new, |s| s.fields().map(|f| f.kind as u8).collect())
    }

    /// Records so far, or in total once finished.
    #[wasm_bindgen(js_name = recordCount)]
    pub fn record_count(&self) -> f64 {
        match (&self.indexer, &self.index) {
            (Some(indexer), _) => indexer.records_so_far() as f64,
            (None, Some(index)) => index.records as f64,
            (None, None) => 0.0,
        }
    }

    /// `[offset, recordsToSkip]` for shard-local `row`, or `[]` if there is no
    /// such row or the index is unfinished.
    pub fn locate(&self, row: f64) -> Vec<f64> {
        self.index
            .as_ref()
            .and_then(|index| index.locate(row as u64))
            .map_or_else(Vec::new, |(offset, skip)| {
                vec![offset as f64, f64::from(skip)]
            })
    }

    /// `"` bytes in a finished CSV range, else 0.
    #[wasm_bindgen(js_name = quoteCount)]
    pub fn quote_count(&self) -> f64 {
        self.index.as_ref().map_or(0.0, |index| index.quotes as f64)
    }

    /// Heap bytes of the finished index, 0 before then.
    #[wasm_bindgen(js_name = indexBytes)]
    pub fn index_bytes(&self) -> f64 {
        self.index
            .as_ref()
            .map_or(0.0, |index| index.heap_bytes() as f64)
    }
}

/// Searching: one search is read at a time, and finished ones are kept for
/// paging through their matches. Rows here are shard-local.
#[wasm_bindgen]
impl Shard {
    /// Starts search `run`, a standard form, replacing any unfinished one, and
    /// returns the stretches to read and check as `[start, end, firstRow, …]`.
    /// Kept fields answer it first once they are all stored. `header` is a CSV
    /// file's header record and `timestamp` the field `@ts` stands for. With
    /// `within`, a finished run this one narrows, only its matches can match.
    /// Throws if the index is unfinished or the search can't be planned.
    #[wasm_bindgen(js_name = startSearch)]
    pub fn start_search(
        &mut self,
        run: u32,
        standard: &str,
        header: Option<String>,
        timestamp: Option<String>,
        within: Option<u32>,
    ) -> Result<Vec<f64>, JsError> {
        self.active = None;
        self.streaming = None;
        let index = self
            .index
            .as_ref()
            .ok_or_else(|| JsError::new("this shard hasn't finished indexing"))?;
        let query = Query::from_standard(standard)
            .map_err(|e| JsError::new(&e.to_string()))?
            .ok_or_else(|| JsError::new("the search is blank"))?;
        let header = header.map(|h| CsvHeader::parse(h.as_bytes()));
        let schema = Schema {
            format: self.format,
            header: header.as_ref(),
            timestamp: timestamp.as_deref(),
        };
        let store = self.store.as_ref().filter(|_| self.fields_done);
        let within = within.and_then(|w| self.finished.iter().find(|(r, _)| *r == w));
        let rows = index.records as usize;
        let found = ShardSearch::start(
            &query,
            &schema,
            rows,
            store,
            within.map(|(_, s)| s.matched()),
        )
        .map_err(|e| JsError::new(&e.to_string()))?;
        let reads = found
            .reads(index)
            .iter()
            .flat_map(|r| [r.start as f64, r.end as f64, r.first_row as f64])
            .collect();
        self.active = Some((run, Job::Search(found)));
        Ok(reads)
    }

    /// Checks one stretch of search or count `run`, `bytes` read from `[start, end)`
    /// as given, holding whole records from `first_row`. Throws if `run`
    /// isn't the search being read.
    #[wasm_bindgen(js_name = checkRead)]
    pub fn check_read(&mut self, run: u32, bytes: &[u8], first_row: f64) -> Result<(), JsError> {
        match &mut self.active {
            Some((r, job)) if *r == run => {
                job.check(bytes, first_row as u64);
                Ok(())
            }
            _ => Err(JsError::new("this search or count is no longer running")),
        }
    }

    /// Starts streaming a stretch of search or count `run` that is too long to read at
    /// once, from record start `start`, row `first_row`. Records longer than
    /// 1 MB are checked on their first 1 MB, as when storing fields.
    #[wasm_bindgen(js_name = streamStart)]
    pub fn stream_start(&mut self, run: u32, start: f64, first_row: f64) -> Result<(), JsError> {
        self.running(run)?;
        self.streaming = Some((
            RecordIndexer::new(start as u64, self.rule),
            first_row as usize,
        ));
        Ok(())
    }

    /// Checks the records completed by the next `chunk` of the stretch.
    #[wasm_bindgen(js_name = streamPush)]
    pub fn stream_push(&mut self, run: u32, chunk: &[u8]) -> Result<(), JsError> {
        self.stream(run, |indexer, mut visit| {
            indexer.push_visiting(chunk, &mut visit)
        })
    }

    /// Checks the stretch's last record and ends the stretch.
    #[wasm_bindgen(js_name = streamFinish)]
    pub fn stream_finish(&mut self, run: u32) -> Result<(), JsError> {
        self.stream(run, |indexer, mut visit| {
            let done = std::mem::replace(indexer, RecordIndexer::new(0, RecordRule::Lines));
            done.finish_visiting(&mut visit);
        })?;
        self.streaming = None;
        Ok(())
    }

    /// Finishes search `run` and returns `[matches, certain, checked]`:
    /// rows matched, how many memory settled, records read. Keeps it, and of
    /// the earlier ones only those in `keep`. Throws if `run` isn't running.
    #[wasm_bindgen(js_name = finishSearch)]
    pub fn finish_search(&mut self, run: u32, keep: Vec<u32>) -> Result<Vec<f64>, JsError> {
        let (r, mut found) = match self.active.take() {
            Some((r, Job::Search(found))) if r == run => (r, found),
            other => {
                self.active = other;
                return Err(JsError::new("this search or count is no longer running"));
            }
        };
        found.finish();
        let stats = vec![
            found.matched().count() as f64,
            found.certain() as f64,
            found.checked() as f64,
        ];
        self.finished.retain(|(k, _)| keep.contains(k));
        self.finished.push((r, found));
        Ok(stats)
    }

    /// Stops any unfinished search or count.
    #[wasm_bindgen(js_name = stopSearch)]
    pub fn stop_search(&mut self) {
        self.active = None;
        self.streaming = None;
    }

    /// Keeps only the finished searches in `keep`.
    #[wasm_bindgen(js_name = keepSearches)]
    pub fn keep_searches(&mut self, keep: Vec<u32>) {
        self.finished.retain(|(k, _)| keep.contains(k));
    }

    /// The rows of up to `count` matches of finished search `run`, from the
    /// `from`th. Throws if `run` isn't kept.
    #[wasm_bindgen(js_name = matchRows)]
    pub fn match_rows(&self, run: u32, from: f64, count: f64) -> Result<Vec<u32>, JsError> {
        let (_, found) = self
            .finished
            .iter()
            .find(|(r, _)| *r == run)
            .ok_or_else(|| JsError::new("this search's results are no longer kept"))?;
        Ok(found
            .rows_at(from as usize, count as usize)
            .into_iter()
            .map(|row| u32::try_from(row).unwrap_or(u32::MAX))
            .collect())
    }

    /// The stretches holding `rows` (sorted), as `[start, end, firstRow, …]`,
    /// joining nearby ones. Empty before the index is finished.
    #[wasm_bindgen(js_name = readsForRows)]
    pub fn reads_for_rows(&self, rows: Vec<u32>) -> Vec<f64> {
        let Some(index) = &self.index else {
            return Vec::new();
        };
        let mut set = RowSet::empty(index.records as usize);
        rows.iter().for_each(|&r| set.insert(r as usize));
        search::reads(
            index,
            &set,
            PAGE_JOIN_GAP_BYTES,
            search::session::MAX_READ_BYTES,
        )
        .iter()
        .flat_map(|r| [r.start as f64, r.end as f64, r.first_row as f64])
        .collect()
    }

    /// The records of `rows` (sorted) in `bytes`, whole records from
    /// `first_row`, as `[row, start, end, …]`.
    #[wasm_bindgen(js_name = pickRecords)]
    pub fn pick_records(&self, bytes: &[u8], first_row: f64, rows: Vec<u32>) -> Vec<u32> {
        let rows: Vec<u64> = rows.into_iter().map(u64::from).collect();
        pick_records(bytes, first_row as u64, self.rule, &rows)
            .into_iter()
            .flat_map(|(row, range)| {
                let as32 = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
                [
                    u32::try_from(row).unwrap_or(u32::MAX),
                    as32(range.start),
                    as32(range.end),
                ]
            })
            .collect()
    }

    /// As [`cells`](Self::cells), for each of `rows`.
    #[wasm_bindgen(js_name = cellsOf)]
    pub fn cells_of(&self, rows: Vec<u32>) -> Vec<JsValue> {
        let Some(store) = &self.store else {
            return Vec::new();
        };
        let columns = store.fields().count();
        let mut out = Vec::with_capacity(rows.len() * columns);
        for row in rows {
            for column in 0..columns {
                out.push(
                    store
                        .cell(row as usize, column)
                        .map_or(JsValue::NULL, |c| c.to_string().into()),
                );
            }
        }
        out
    }
}

/// The histogram: rows counted over time from the kept timestamp field.
#[wasm_bindgen]
impl Shard {
    /// The earliest and latest kept time of field `timestamp` (with `header`,
    /// a CSV file's header record), as `[first, last]` in milliseconds; empty
    /// if it isn't kept, has no times, or fields aren't all stored yet.
    #[wasm_bindgen(js_name = timeRange)]
    pub fn time_range(&self, timestamp: &str, header: Option<String>) -> Vec<f64> {
        let Some((store, column)) = self.time_store(timestamp, header) else {
            return Vec::new();
        };
        time_range(store, column).map_or(Vec::new(), |(lo, hi)| vec![lo as f64, hi as f64])
    }

    /// Counts rows in `count` buckets of `width` ms from `start`: every row,
    /// or with `search`, a finished run, its matches. Returns the counts, then
    /// the error counts, then how many rows had no time. Throws if the field
    /// isn't kept, fields aren't all stored, or the search isn't kept.
    pub fn histogram(
        &self,
        timestamp: &str,
        header: Option<String>,
        search: Option<u32>,
        start: f64,
        width: f64,
        count: u32,
    ) -> Result<Vec<f64>, JsError> {
        let (store, column) = self
            .time_store(timestamp, header)
            .ok_or_else(|| JsError::new("the timestamp field isn't kept in memory"))?;
        let rows = match search {
            Some(run) => Some(
                self.finished
                    .iter()
                    .find(|(r, _)| *r == run)
                    .map(|(_, s)| s.matched())
                    .ok_or_else(|| JsError::new("this search's results are no longer kept"))?,
            ),
            None => None,
        };
        let buckets = Buckets {
            start: start as i64,
            width: (width as i64).max(1),
            count: count as usize,
        };
        let found = histogram(store, column, store.summarised().1, rows, &buckets);
        let mut out: Vec<f64> = found.counts.iter().map(|&c| f64::from(c)).collect();
        out.extend(found.errors.iter().map(|&e| f64::from(e)));
        out.push(found.untimed as f64);
        Ok(out)
    }
}

/// Counting a field's values among every row or a search's matches.
#[wasm_bindgen]
impl Shard {
    /// Starts count `run` of the field named `field` (as in a search, with
    /// `header` and `timestamp` as for [`startSearch`](Self::start_search))
    /// among every row, or with `search`, a finished run, its matches. It
    /// replaces any unfinished search or count. Returns the stretches to read
    /// as `[start, end, firstRow, …]`, read with `checkRead` or streamed as
    /// for a search. Throws if the index is unfinished, `field` isn't one
    /// field name, or the search isn't kept.
    #[wasm_bindgen(js_name = startCount)]
    pub fn start_count(
        &mut self,
        run: u32,
        field: &str,
        header: Option<String>,
        timestamp: Option<String>,
        search: Option<u32>,
    ) -> Result<Vec<f64>, JsError> {
        self.active = None;
        self.streaming = None;
        let index = self
            .index
            .as_ref()
            .ok_or_else(|| JsError::new("this shard hasn't finished indexing"))?;
        let header = header.map(|h| CsvHeader::parse(h.as_bytes()));
        let schema = Schema {
            format: self.format,
            header: header.as_ref(),
            timestamp: timestamp.as_deref(),
        };
        let located = locate_field(field, &schema).map_err(|e| JsError::new(&e.to_string()))?;
        let rows = match search {
            Some(run) => self
                .finished
                .iter()
                .find(|(r, _)| *r == run)
                .map(|(_, s)| s.matched().clone())
                .ok_or_else(|| JsError::new("this search's results are no longer kept"))?,
            None => RowSet::all(index.records as usize),
        };
        let store = self.store.as_ref().filter(|_| self.fields_done);
        let counting = FieldCount::start(located, self.format, store, &rows);
        let reads = counting
            .reads(index)
            .iter()
            .flat_map(|r| [r.start as f64, r.end as f64, r.first_row as f64])
            .collect();
        self.active = Some((run, Job::Count(counting)));
        Ok(reads)
    }

    /// Finishes count `run` and returns what it found. Throws if `run` isn't
    /// the count running.
    #[wasm_bindgen(js_name = finishCount)]
    pub fn finish_count(&mut self, run: u32) -> Result<CountResult, JsError> {
        match self.active.take() {
            Some((r, Job::Count(counting))) if r == run => Ok(CountResult {
                counts: counting.finish(),
            }),
            other => {
                self.active = other;
                Err(JsError::new("this count is no longer running"))
            }
        }
    }
}

/// One shard's counts, read out field by field and then freed.
#[wasm_bindgen]
pub struct CountResult {
    counts: Counts,
}

#[wasm_bindgen]
impl CountResult {
    /// The values that aren't numbers, as text.
    pub fn texts(&self) -> Vec<String> {
        self.counts
            .texts
            .iter()
            .map(|(t, _)| String::from_utf8_lossy(t).into_owned())
            .collect()
    }

    /// Rows with each of [`texts`](Self::texts), in the same order.
    #[wasm_bindgen(js_name = textCounts)]
    pub fn text_counts(&self) -> Vec<f64> {
        self.counts.texts.iter().map(|(_, n)| *n as f64).collect()
    }

    /// The values that read as numbers.
    pub fn numbers(&self) -> Vec<f64> {
        self.counts.numbers.iter().map(|(v, _)| *v).collect()
    }

    /// Rows with each of [`numbers`](Self::numbers), in the same order.
    #[wasm_bindgen(js_name = numberCounts)]
    pub fn number_counts(&self) -> Vec<f64> {
        self.counts.numbers.iter().map(|(_, n)| *n as f64).collect()
    }

    /// `[rows, missing, uncounted, fromMemory, read]`, then, if any value
    /// read as a number, `[count, min, max, sum]` of those values.
    pub fn totals(&self) -> Vec<f64> {
        let c = &self.counts;
        let mut out = vec![
            c.rows as f64,
            c.missing as f64,
            c.uncounted as f64,
            c.from_memory as f64,
            c.read as f64,
        ];
        if let Some(s) = c.summary {
            out.extend([s.count as f64, s.min, s.max, s.sum]);
        }
        out
    }
}

/// Times for placing several files' lines in one order.
#[wasm_bindgen]
impl Shard {
    /// This shard's times in the kept time field `timestamp` (with `header`
    /// for CSV), summarised for merging: `[rows, timed, backward, first,
    /// last]`, then `[rows, max, last]` per block, with NaN for no time.
    /// Empty if the field isn't kept, or fields aren't stored yet.
    #[wasm_bindgen(js_name = timeSummary)]
    pub fn time_summary(&self, timestamp: &str, header: Option<String>) -> Vec<f64> {
        let Some((store, column)) = self.time_store(timestamp, header) else {
            return Vec::new();
        };
        let summary = merge::shard_times(store, column);
        let time = |t: Option<i64>| t.map_or(f64::NAN, |t| t as f64);
        let mut out = vec![
            summary.rows as f64,
            summary.timed as f64,
            summary.backward as f64,
            time(summary.first),
            time(summary.last),
        ];
        for block in &summary.blocks {
            out.extend([block.rows as f64, time(block.max), time(block.last)]);
        }
        out
    }

    /// The kept times of `count` lines from this shard's row `from`, NaN for
    /// a line without one; shorter if the shard ends first, empty if the field
    /// isn't kept.
    #[wasm_bindgen(js_name = rowTimes)]
    pub fn row_times(
        &self,
        timestamp: &str,
        header: Option<String>,
        from: u32,
        count: u32,
    ) -> Vec<f64> {
        let Some((store, column)) = self.time_store(timestamp, header) else {
            return Vec::new();
        };
        merge::row_times(store, column, from as usize, count as usize)
            .into_iter()
            .map(|t| t.map_or(f64::NAN, |t| t as f64))
            .collect()
    }
}

/// Matches of a finished search, for several files' merged order.
#[wasm_bindgen]
impl Shard {
    /// Finished search `run`'s matches as bits, one per row of this shard,
    /// 32 to a number, lowest row in the lowest bit. Throws if the search
    /// isn't kept.
    #[wasm_bindgen(js_name = matchBits)]
    pub fn match_bits(&self, run: u32) -> Result<Vec<u32>, JsError> {
        let found = self
            .finished
            .iter()
            .find(|(r, _)| *r == run)
            .ok_or_else(|| JsError::new("this search's results are no longer kept"))?;
        Ok(found
            .1
            .matched()
            .words()
            .iter()
            .flat_map(|&w| [w as u32, (w >> 32) as u32])
            .collect())
    }
}

/// Builds the order of a search's matches across several files, from each
/// shard's [`Shard::match_bits`].
#[wasm_bindgen]
pub struct OrderSelector {
    keep: Vec<RowSet>,
}

#[wasm_bindgen]
impl OrderSelector {
    /// A selector for files of these many rows each, in the order merged.
    #[wasm_bindgen(constructor)]
    pub fn new(rows: &[f64]) -> OrderSelector {
        OrderSelector {
            keep: rows.iter().map(|&r| RowSet::empty(r as usize)).collect(),
        }
    }

    /// Adds a shard's matches, `bits` as [`Shard::match_bits`] gives them,
    /// for file `file` from its row `first_row`.
    #[wasm_bindgen(js_name = addBits)]
    pub fn add_bits(&mut self, file: u32, first_row: f64, bits: &[u32]) {
        let Some(keep) = self.keep.get_mut(file as usize) else {
            return;
        };
        let first = first_row as usize;
        for (w, &word) in bits.iter().enumerate() {
            let mut rest = word;
            while rest != 0 {
                let bit = rest.trailing_zeros() as usize;
                rest &= rest - 1;
                let row = first + w * 32 + bit;
                if row < keep.len() {
                    keep.insert(row);
                }
            }
        }
    }

    /// The matches' order: the places of `order` whose lines were added, in
    /// that order, each file's counted from 0.
    pub fn select(&self, order: &LineOrder) -> LineOrder {
        LineOrder {
            order: order.order.select(&self.keep),
        }
    }
}

/// Why `field` can't be counted in a file in `format` (with CSV `header` and
/// the field `timestamp` for `@ts`), or an empty string if it can.
#[wasm_bindgen(js_name = fieldProblem)]
pub fn field_problem(
    field: &str,
    format: &str,
    header: Option<String>,
    timestamp: Option<String>,
) -> String {
    let Some(format) = Format::parse(format) else {
        return format!("unknown log format: {format}");
    };
    let header = header.map(|h| CsvHeader::parse(h.as_bytes()));
    let schema = Schema {
        format,
        header: header.as_ref(),
        timestamp: timestamp.as_deref(),
    };
    locate_field(field, &schema).map_or_else(|e| e.to_string(), |_| String::new())
}

/// Makes the sample outage (see `bytesift_gen::Scenario::Outage`) a piece at
/// a time, so the whole file is never held in the engine's memory.
#[wasm_bindgen]
pub struct SampleMaker {
    generator: bytesift_gen::Generator,
    text: String,
}

#[wasm_bindgen]
impl SampleMaker {
    /// Starts about `megabytes` MB of the outage in `format`: `jsonl`, `csv`
    /// or `logfmt`. Throws for any other format.
    #[wasm_bindgen(constructor)]
    pub fn new(format: &str, megabytes: u32) -> Result<SampleMaker, JsError> {
        let format = match format {
            "jsonl" => bytesift_gen::OutputFormat::Jsonl,
            "csv" => bytesift_gen::OutputFormat::Csv,
            "logfmt" => bytesift_gen::OutputFormat::Logfmt,
            other => return Err(JsError::new(&format!("no sample in the format {other}"))),
        };
        Ok(SampleMaker {
            generator: bytesift_gen::Generator::new(
                format,
                bytesift_gen::Scenario::Outage,
                42,
                u64::from(megabytes) * 1024 * 1024,
            ),
            text: String::new(),
        })
    }

    /// The next piece of about `bytes` bytes, ending on a whole record; empty
    /// once the sample is done.
    pub fn next(&mut self, bytes: u32) -> Vec<u8> {
        self.text.clear();
        while self.text.len() < bytes as usize && self.generator.next_into(&mut self.text) {}
        self.text.as_bytes().to_vec()
    }
}

/// A time from JavaScript: NaN for none.
fn time_from(t: f64) -> Option<i64> {
    (!t.is_nan()).then_some(t as i64)
}

/// A shard's summary from [`Shard::time_summary`]'s numbers; `None` if
/// they're malformed.
fn shard_times_from(values: &[f64]) -> Option<ShardTimes> {
    let (head, blocks) = values.split_at_checked(5)?;
    if blocks.len() % 3 != 0 {
        return None;
    }
    Some(ShardTimes {
        rows: *head.first()? as usize,
        timed: *head.get(1)? as u64,
        backward: *head.get(2)? as u64,
        first: time_from(*head.get(3)?),
        last: time_from(*head.get(4)?),
        blocks: blocks
            .chunks_exact(3)
            .map(|b| BlockTimes {
                rows: b[0] as usize,
                max: time_from(b[1]),
                last: time_from(b[2]),
            })
            .collect(),
    })
}

/// Places several files' lines in one order by time, in the coordinator.
/// Give every file with [`addFile`](Self::add_file), then call
/// [`run`](Self::run) and give the times it asks for until it's done.
#[wasm_bindgen]
pub struct Merger {
    files: Vec<MergeFile>,
    merger: Option<merge::Merger>,
}

#[wasm_bindgen]
impl Merger {
    /// A merger with no files yet.
    #[wasm_bindgen(constructor)]
    pub fn new() -> Merger {
        Merger {
            files: Vec::new(),
            merger: None,
        }
    }

    /// Adds a file of `rows` lines, with its shards' time summaries in file
    /// order, each as [`Shard::time_summary`] gave it and prefixed with its
    /// length. Empty `shards` means it has no kept timestamp field. Throws if
    /// a summary is malformed, or merging has started.
    #[wasm_bindgen(js_name = addFile)]
    pub fn add_file(&mut self, rows: f64, shards: &[f64]) -> Result<(), JsError> {
        if self.merger.is_some() {
            return Err(JsError::new(
                "files can't be added once merging has started",
            ));
        }
        let mut summaries = Vec::new();
        let mut rest = shards;
        while let Some((&len, tail)) = rest.split_first() {
            let (one, after) = tail
                .split_at_checked(len as usize)
                .ok_or_else(|| JsError::new("a shard's time summary is cut short"))?;
            summaries.push(
                shard_times_from(one)
                    .ok_or_else(|| JsError::new("a shard's time summary is malformed"))?,
            );
            rest = after;
        }
        self.files.push(MergeFile {
            rows: rows as usize,
            times: (!summaries.is_empty()).then(|| FileTimes::from_shards(&summaries)),
        });
        Ok(())
    }

    /// Places lines until one's time is needed: returns `[file, row]` to ask
    /// for that file's times from that row, or `[]` when every line is placed.
    pub fn run(&mut self) -> Vec<f64> {
        let files = std::mem::take(&mut self.files);
        let merger = self.merger.get_or_insert_with(|| merge::Merger::new(files));
        match merger.run() {
            Step::Need { file, row } => vec![file as f64, row as f64],
            Step::Done => Vec::new(),
        }
    }

    /// Gives the times (NaN for none) of file `file`'s lines from `row`.
    #[wasm_bindgen(js_name = giveTimes)]
    pub fn give_times(&mut self, file: u32, row: f64, times: &[f64]) {
        if let Some(merger) = &mut self.merger {
            let times = times.iter().map(|&t| time_from(t)).collect();
            merger.give_times(file as usize, row as usize, times);
        }
    }

    /// Per file, `[placement, backward, timed]`: placement 0 merged, 1 no
    /// timestamp field, 2 no times, 3 out of order (with the counts).
    pub fn placements(&self) -> Vec<f64> {
        let Some(merger) = &self.merger else {
            return Vec::new();
        };
        merger
            .placements()
            .iter()
            .flat_map(|p| match p {
                merge::Placement::Merged => [0.0, 0.0, 0.0],
                merge::Placement::NoTimestamp => [1.0, 0.0, 0.0],
                merge::Placement::NoTimes => [2.0, 0.0, 0.0],
                merge::Placement::OutOfOrder { backward, timed } => {
                    [3.0, *backward as f64, *timed as f64]
                }
            })
            .collect()
    }

    /// Lines whose times were given.
    #[wasm_bindgen(js_name = timesGiven)]
    pub fn times_given(&self) -> f64 {
        self.merger.as_ref().map_or(0.0, |m| m.times_given() as f64)
    }

    /// The finished order. Throws unless [`run`](Self::run) returned `[]`.
    pub fn finish(&mut self) -> Result<LineOrder, JsError> {
        let merger = self
            .merger
            .take()
            .ok_or_else(|| JsError::new("merging hasn't started"))?;
        Ok(LineOrder {
            order: merger.finish(),
        })
    }
}

impl Default for Merger {
    fn default() -> Self {
        Self::new()
    }
}

/// Several files' lines in one order: which file's line is at each place.
#[wasm_bindgen]
pub struct LineOrder {
    order: MergedOrder,
}

#[wasm_bindgen]
impl LineOrder {
    /// Lines in the order.
    pub fn len(&self) -> f64 {
        self.order.len() as f64
    }

    /// Whether the order is empty.
    #[wasm_bindgen(js_name = isEmpty)]
    pub fn is_empty(&self) -> bool {
        self.order.is_empty()
    }

    /// The `count` lines from place `from`, as `[file, first row, lines, …]`.
    pub fn runs(&self, from: f64, count: f64) -> Vec<f64> {
        self.order
            .runs(from as usize, count as usize)
            .into_iter()
            .flat_map(|(f, r, n)| [f as f64, r as f64, n as f64])
            .collect()
    }

    /// Bytes the order takes in memory.
    #[wasm_bindgen(js_name = memoryBytes)]
    pub fn memory_bytes(&self) -> f64 {
        self.order.memory_bytes() as f64
    }
}

impl Shard {
    /// The finished store and its time column for `timestamp`.
    fn time_store(&self, timestamp: &str, header: Option<String>) -> Option<(&ColumnStore, usize)> {
        let store = self.store.as_ref().filter(|_| self.fields_done)?;
        let csv_column = header.and_then(|h| CsvHeader::parse(h.as_bytes()).column(timestamp));
        if self.format == Format::Csv && csv_column.is_none() {
            return None;
        }
        Some((store, time_column(store, timestamp, csv_column)?))
    }

    /// Fails unless `run` is the search being read.
    fn running(&self, run: u32) -> Result<(), JsError> {
        match &self.active {
            Some((r, _)) if *r == run => Ok(()),
            _ => Err(JsError::new("this search or count is no longer running")),
        }
    }

    /// Runs `step` on the streamed stretch, checking each record it visits.
    fn stream(
        &mut self,
        run: u32,
        step: impl FnOnce(&mut RecordIndexer, &mut dyn FnMut(&[u8])),
    ) -> Result<(), JsError> {
        let (Some((r, job)), Some((indexer, row))) = (&mut self.active, &mut self.streaming) else {
            return Err(JsError::new("no stretch of this search is being streamed"));
        };
        if *r != run {
            return Err(JsError::new("this search or count is no longer running"));
        }
        step(indexer, &mut |record| {
            job.check_one(*row, record);
            *row += 1;
        });
        Ok(())
    }
}

/// Every field found at the start of a file, with how each would be stored
/// and which the automatic choice keeps. See `schema::survey_fields`.
#[wasm_bindgen]
pub struct Survey {
    candidates: Vec<Candidate>,
    /// Indexes into `candidates` of the chosen fields, time and level first.
    chosen: Vec<u32>,
    sampled: usize,
}

#[wasm_bindgen]
impl Survey {
    /// How many fields were found.
    pub fn len(&self) -> usize {
        self.candidates.len()
    }

    /// True if the records had no fields.
    #[wasm_bindgen(js_name = isEmpty)]
    pub fn is_empty(&self) -> bool {
        self.candidates.is_empty()
    }

    /// Records sampled.
    pub fn sampled(&self) -> usize {
        self.sampled
    }

    /// Field `i`'s name; empty past the end.
    pub fn name(&self, i: usize) -> String {
        self.candidates
            .get(i)
            .map_or_else(String::new, |c| c.name.clone())
    }

    /// Field `i`'s CSV column, or -1 for a named key or past the end.
    pub fn column(&self, i: usize) -> i32 {
        self.candidates
            .get(i)
            .and_then(|c| c.column)
            .and_then(|c| i32::try_from(c).ok())
            .unwrap_or(-1)
    }

    /// Sampled records with field `i`.
    pub fn present(&self, i: usize) -> usize {
        self.candidates.get(i).map_or(0, |c| c.present)
    }

    /// How field `i` would be stored: 0 time, 1 level, 2 small number,
    /// 3 number, 4 text; 255 if it can't be, or past the end.
    pub fn kind(&self, i: usize) -> u8 {
        self.candidates
            .get(i)
            .and_then(|c| c.kind.ok())
            .map_or(255, |k| k as u8)
    }

    /// Why field `i` can't be stored; empty if it can.
    pub fn refusal(&self, i: usize) -> String {
        self.candidates
            .get(i)
            .and_then(|c| c.kind.err())
            .map_or_else(String::new, |r| r.as_str().to_string())
    }

    /// The fields the automatic choice keeps, as indexes, time and level first.
    pub fn chosen(&self) -> Vec<u32> {
        self.chosen.clone()
    }
}

/// `schema::survey_sample`. `header` is a CSV file's header record, or empty.
#[wasm_bindgen(js_name = surveyFields)]
pub fn survey_fields(
    sample: &[u8],
    whole: bool,
    format: &str,
    header: &[u8],
) -> Result<Survey, JsError> {
    let format = Format::parse(format)
        .ok_or_else(|| JsError::new(&format!("unknown log format: {format}")))?;
    let header = (!header.is_empty()).then(|| CsvHeader::parse(header));
    let candidates = survey_sample(sample, whole, format, header.as_ref());
    let chosen = chosen_specs(&candidates)
        .iter()
        .filter_map(|spec| {
            let at = candidates
                .iter()
                .position(|c| c.name == spec.name && c.column == spec.column)?;
            u32::try_from(at).ok()
        })
        .collect();
    let sampled = candidates.first().map_or(0, |c| c.sampled);
    Ok(Survey {
        candidates,
        chosen,
        sampled,
    })
}

/// Field specs from the parallel lists the browser sends. Errors if they
/// differ in length or a kind is unknown.
fn specs_from(
    names: Vec<String>,
    kinds: Vec<u8>,
    columns: Vec<i32>,
) -> Result<Vec<FieldSpec>, JsError> {
    if names.len() != kinds.len() || names.len() != columns.len() {
        return Err(JsError::new(
            "field names, kinds and columns differ in length",
        ));
    }
    names
        .into_iter()
        .zip(kinds)
        .zip(columns)
        .map(|((name, kind), column)| {
            let kind = StoredKind::from_u8(kind)
                .ok_or_else(|| JsError::new(&format!("unknown field kind {kind}")))?;
            Ok(FieldSpec {
                name,
                column: usize::try_from(column).ok(),
                kind,
            })
        })
        .collect()
}

/// Errors with the name if it isn't a known format.
fn rule_for(format: &str) -> Result<RecordRule, JsError> {
    Format::parse(format)
        .map(RecordRule::for_format)
        .ok_or_else(|| JsError::new(&format!("unknown log format: {format}")))
}

/// `core::find_records`, flattened as `[start0, end0, start1, end1, …]`.
#[wasm_bindgen(js_name = findRecords)]
pub fn find_records(
    buf: &[u8],
    skip: u32,
    max: u32,
    at_end: bool,
    format: &str,
) -> Result<Vec<u32>, JsError> {
    let ranges = core::find_records(buf, skip, max as usize, at_end, rule_for(format)?);
    let mut flat = Vec::with_capacity(ranges.len() * 2);
    for range in ranges {
        // A JavaScript buffer's length always fits in a u32.
        flat.push(u32::try_from(range.start).unwrap_or(u32::MAX));
        flat.push(u32::try_from(range.end).unwrap_or(u32::MAX));
    }
    Ok(flat)
}

/// `core::first_record_start`, with -1 for none.
#[wasm_bindgen(js_name = firstRecordStart)]
pub fn first_record_start(window: &[u8], at_file_start: bool) -> f64 {
    core::first_record_start(window, at_file_start).map_or(-1.0, |p| p as f64)
}

/// `csv::guess_record_start`, with -1 for none.
#[wasm_bindgen(js_name = guessCsvRecordStart)]
pub fn guess_csv_record_start(window: &[u8]) -> f64 {
    csv::guess_record_start(window).map_or(-1.0, |p| p as f64)
}

/// `core::next_record_start`, with -1 for none, or -2 for none and `buf`
/// ending inside quotes.
#[wasm_bindgen(js_name = nextRecordStart)]
pub fn next_record_start(buf: &[u8], in_quote: bool, format: &str) -> Result<f64, JsError> {
    Ok(
        match core::next_record_start(buf, in_quote, rule_for(format)?) {
            Scan::Found(p) => p as f64,
            Scan::NotFound { in_quote: false } => -1.0,
            Scan::NotFound { in_quote: true } => -2.0,
        },
    )
}

/// `csv::header_end`, with -1 for none.
#[wasm_bindgen(js_name = csvHeaderEnd)]
pub fn csv_header_end(buf: &[u8], at_end: bool) -> f64 {
    csv::header_end(buf, at_end).map_or(-1.0, |p| p as f64)
}

/// The layout version of saved shards; saves of another version aren't used.
#[wasm_bindgen(js_name = savedVersion)]
pub fn saved_version() -> u32 {
    core::SAVED_VERSION
}

/// `core::sniff`, as a format name.
#[wasm_bindgen(js_name = sniffFormat)]
pub fn sniff_format(sample: &[u8]) -> String {
    core::sniff(sample).as_str().to_string()
}

/// `core::is_gzip`.
#[wasm_bindgen(js_name = isGzip)]
pub fn is_gzip(head: &[u8]) -> bool {
    core::is_gzip(head)
}

/// A search as `Query::parse` read it: blank, its standard form, or its
/// mistake. Places in the text are UTF-16 code units, as JavaScript counts.
#[wasm_bindgen]
pub struct SearchCheck {
    /// `Ok(None)` for a blank search.
    result: Result<Option<String>, String>,
    start: u32,
    end: u32,
}

#[wasm_bindgen]
impl SearchCheck {
    /// True if the search was blank, meaning no search.
    #[wasm_bindgen(js_name = isBlank)]
    pub fn is_blank(&self) -> bool {
        matches!(self.result, Ok(None))
    }

    /// True if the search was read.
    #[wasm_bindgen(js_name = isOk)]
    pub fn is_ok(&self) -> bool {
        self.result.is_ok()
    }

    /// The standard form; empty if blank or not read.
    pub fn standard(&self) -> String {
        match &self.result {
            Ok(Some(text)) => text.clone(),
            _ => String::new(),
        }
    }

    /// What is wrong; empty if the search was read.
    pub fn message(&self) -> String {
        self.result.as_ref().err().cloned().unwrap_or_default()
    }

    /// Where the mistake starts; 0 if there is none.
    pub fn start(&self) -> u32 {
        self.start
    }

    /// Where the mistake ends, past its last unit; 0 if there is none.
    pub fn end(&self) -> u32 {
        self.end
    }
}

/// Reads a search as typed in the search bar and checks it can run on a file
/// in `format`, with CSV `header` and the field `timestamp` for `@ts`: see
/// `Query::parse` and `search::plan`.
#[wasm_bindgen(js_name = checkSearch)]
pub fn check_search(
    text: &str,
    format: &str,
    header: Option<String>,
    timestamp: Option<String>,
) -> Result<SearchCheck, JsError> {
    let format = Format::parse(format)
        .ok_or_else(|| JsError::new(&format!("unknown log format: {format}")))?;
    let utf16 = |byte: usize| {
        let units = text
            .get(..byte)
            .map_or(0, |before| before.encode_utf16().count());
        u32::try_from(units).unwrap_or(u32::MAX)
    };
    let header = header.map(|h| CsvHeader::parse(h.as_bytes()));
    let schema = Schema {
        format,
        header: header.as_ref(),
        timestamp: timestamp.as_deref(),
    };
    let checked = Query::parse(text).and_then(|query| match query {
        Some(q) => search::plan(&q, &schema).map(|_| Some(q.standard().to_string())),
        None => Ok(None),
    });
    Ok(match checked {
        Ok(standard) => SearchCheck {
            result: Ok(standard),
            start: 0,
            end: 0,
        },
        Err(e) => SearchCheck {
            result: Err(e.to_string()),
            start: utf16(e.span.start),
            end: utf16(e.span.end),
        },
    })
}

/// At most `at_most` round buckets covering `first` to `last` (milliseconds),
/// as `[start, width, count]`. See `Buckets::covering`.
#[wasm_bindgen(js_name = histogramBuckets)]
pub fn histogram_buckets(first: f64, last: f64, at_most: u32) -> Vec<f64> {
    let b = Buckets::covering(first as i64, last as i64, at_most as usize);
    vec![b.start as f64, b.width as f64, b.count as f64]
}

/// Whether search `narrower` only matches records `broader` matches, both
/// standard forms; see `Query::narrows`. False if either can't be read.
#[wasm_bindgen(js_name = searchNarrows)]
pub fn search_narrows(narrower: &str, broader: &str) -> bool {
    match (
        Query::from_standard(narrower),
        Query::from_standard(broader),
    ) {
        (Ok(Some(n)), Ok(Some(b))) => n.narrows(&b),
        _ => false,
    }
}
