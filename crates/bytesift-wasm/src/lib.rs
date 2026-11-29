//! The browser adapter: converts types and passes calls to `bytesift-core`,
//! deciding nothing itself. Functions mirror the core's; see there for details.
//!
//! Byte offsets cross into JavaScript as `f64`, exact up to 2^53 (8 PiB).
//! Formats are passed by name; an unknown name throws.

use bytesift_core::schema::{chosen_specs, survey_sample, Candidate};
use bytesift_core::{
    self as core, csv, ColumnStore, CsvHeader, FieldSpec, Format, Query, RecordIndexer, RecordRule,
    Scan, SparseIndex, StoredKind,
};
use wasm_bindgen::prelude::*;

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
        })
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

/// Reads a search as typed in the search bar. See `Query::parse`.
#[wasm_bindgen(js_name = checkSearch)]
pub fn check_search(text: &str) -> SearchCheck {
    let utf16 = |byte: usize| {
        let units = text
            .get(..byte)
            .map_or(0, |before| before.encode_utf16().count());
        u32::try_from(units).unwrap_or(u32::MAX)
    };
    match Query::parse(text) {
        Ok(query) => SearchCheck {
            result: Ok(query.map(|q| q.standard().to_string())),
            start: 0,
            end: 0,
        },
        Err(e) => SearchCheck {
            result: Err(e.to_string()),
            start: utf16(e.span.start),
            end: utf16(e.span.end),
        },
    }
}
