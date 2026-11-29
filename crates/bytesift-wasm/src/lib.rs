//! The browser adapter: converts types and passes calls to `bytesift-core`,
//! deciding nothing itself. Functions mirror the core's; see there for details.
//!
//! Byte offsets cross into JavaScript as `f64`, exact up to 2^53 (8 PiB).
//! Formats are passed by name; an unknown name throws.

use bytesift_core::{self as core, csv, Format, RecordIndexer, RecordRule, Scan, SparseIndex};
use wasm_bindgen::prelude::*;

/// One shard worker's index: being built, then finished.
#[wasm_bindgen]
pub struct Shard {
    indexer: Option<RecordIndexer>,
    index: Option<SparseIndex>,
}

#[wasm_bindgen]
impl Shard {
    /// Starts an index at record start `start`. `estimated_records` reserves
    /// memory up front (0 if unknown).
    #[wasm_bindgen(constructor)]
    pub fn new(start: f64, estimated_records: f64, format: &str) -> Result<Shard, JsError> {
        Ok(Shard {
            indexer: Some(RecordIndexer::with_estimated_records(
                start as u64,
                rule_for(format)?,
                estimated_records as u64,
            )),
            index: None,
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
