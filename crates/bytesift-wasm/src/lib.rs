//! Connects the bytesift engine to the browser. An adapter: it converts types
//! and passes calls through, and makes no decisions of its own.
//!
//! Each shard worker owns one [`Shard`]. Byte offsets cross into JavaScript as
//! `f64`, which holds whole numbers exactly up to 2^53 (8 PiB).

use bytesift_core::{self as core, NewlineIndexer, SparseIndex};
use wasm_bindgen::prelude::*;

/// The index of one shard: being built, then finished.
#[wasm_bindgen]
pub struct Shard {
    /// The index while chunks are still arriving.
    indexer: Option<NewlineIndexer>,
    /// The index once [`Shard::finish`] has been called.
    index: Option<SparseIndex>,
}

#[wasm_bindgen]
impl Shard {
    /// Starts an index for a range that begins at byte `start`, the start of a
    /// record. `estimated_records` reserves memory up front (0 if unknown).
    #[wasm_bindgen(constructor)]
    pub fn new(start: f64, estimated_records: f64) -> Shard {
        Shard {
            indexer: Some(NewlineIndexer::with_estimated_records(
                start as u64,
                estimated_records as u64,
            )),
            index: None,
        }
    }

    /// Indexes the next chunk of the range.
    /// Throws if [`finish`](Shard::finish) was already called.
    pub fn push(&mut self, chunk: &[u8]) -> Result<(), JsError> {
        self.indexer
            .as_mut()
            .ok_or_else(|| JsError::new("this shard's index is already finished"))?
            .push(chunk);
        Ok(())
    }

    /// Completes the index. Throws if it was already completed.
    pub fn finish(&mut self) -> Result<(), JsError> {
        let indexer = self
            .indexer
            .take()
            .ok_or_else(|| JsError::new("this shard's index is already finished"))?;
        self.index = Some(indexer.finish());
        Ok(())
    }

    /// Returns the number of records found so far, or in total once finished.
    #[wasm_bindgen(js_name = recordCount)]
    pub fn record_count(&self) -> f64 {
        match (&self.indexer, &self.index) {
            (Some(indexer), _) => indexer.records_so_far() as f64,
            (None, Some(index)) => index.records as f64,
            (None, None) => 0.0,
        }
    }

    /// Finds where to start reading for shard-local `row`.
    /// Returns `[offset, recordsToSkip]`, or an empty array if the row does not
    /// exist or the index is not finished.
    pub fn locate(&self, row: f64) -> Vec<f64> {
        self.index
            .as_ref()
            .and_then(|index| index.locate(row as u64))
            .map_or_else(Vec::new, |(offset, skip)| {
                vec![offset as f64, f64::from(skip)]
            })
    }

    /// Returns the bytes of memory the finished index occupies (0 before then).
    #[wasm_bindgen(js_name = indexBytes)]
    pub fn index_bytes(&self) -> f64 {
        self.index
            .as_ref()
            .map_or(0.0, |index| index.heap_bytes() as f64)
    }
}

/// Finds up to `max` records in `buf` after skipping `skip`, in one call.
///
/// `buf` must start at a record boundary. Returns start and end positions within
/// `buf`, flattened as `[start0, end0, start1, end1, …]`. `at_end` means `buf`
/// runs to the end of the shard. Fewer than `max` records with `at_end` false
/// means `buf` was too short.
#[wasm_bindgen(js_name = findRecords)]
pub fn find_records(buf: &[u8], skip: u32, max: u32, at_end: bool) -> Vec<u32> {
    let ranges = core::find_records(buf, skip, max as usize, at_end);
    let mut flat = Vec::with_capacity(ranges.len() * 2);
    for range in ranges {
        // `buf` comes from JavaScript, so its length always fits in a u32.
        flat.push(u32::try_from(range.start).unwrap_or(u32::MAX));
        flat.push(u32::try_from(range.end).unwrap_or(u32::MAX));
    }
    flat
}

/// Finds the first record start in `window`, which begins one byte before a
/// proposed shard boundary. Returns its position in `window`, or -1 if `window`
/// has no line break.
#[wasm_bindgen(js_name = firstRecordStart)]
pub fn first_record_start(window: &[u8], at_file_start: bool) -> f64 {
    core::first_record_start(window, at_file_start).map_or(-1.0, |p| p as f64)
}

/// Returns the detected format of `sample`: "jsonl", "logfmt", "csv" or "text".
#[wasm_bindgen(js_name = sniffFormat)]
pub fn sniff_format(sample: &[u8]) -> String {
    core::sniff(sample).as_str().to_string()
}

/// Returns true if `head` starts with the gzip marker bytes.
#[wasm_bindgen(js_name = isGzip)]
pub fn is_gzip(head: &[u8]) -> bool {
    core::is_gzip(head)
}
