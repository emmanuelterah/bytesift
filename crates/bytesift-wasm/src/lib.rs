//! Thin wasm-bindgen layer. One `Shard` lives in each shard worker and owns
//! the index for that worker's byte range. Offsets cross the JS boundary as
//! `f64`, which is exact up to 2^53 bytes (8 PiB).

use bytesift_core::{self as core, NewlineIndexer, SparseIndex};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct Shard {
    indexer: Option<NewlineIndexer>,
    index: Option<SparseIndex>,
}

#[wasm_bindgen]
impl Shard {
    /// `start`: absolute byte offset of this shard's first record.
    /// `estimated_records`: pre-sizes the checkpoint vector (0 if unknown).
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

    /// Feed the next consecutive chunk of this shard's range.
    pub fn push(&mut self, chunk: &[u8]) -> Result<(), JsError> {
        self.indexer
            .as_mut()
            .ok_or_else(|| JsError::new("shard already finished"))?
            .push(chunk);
        Ok(())
    }

    /// Records counted so far during indexing.
    #[wasm_bindgen(js_name = recordsSoFar)]
    pub fn records_so_far(&self) -> f64 {
        match (&self.indexer, &self.index) {
            (Some(ix), _) => ix.records_so_far() as f64,
            (None, Some(idx)) => idx.records as f64,
            _ => 0.0,
        }
    }

    pub fn finish(&mut self) -> Result<(), JsError> {
        let ix = self
            .indexer
            .take()
            .ok_or_else(|| JsError::new("shard already finished"))?;
        self.index = Some(ix.finish());
        Ok(())
    }

    #[wasm_bindgen(js_name = recordCount)]
    pub fn record_count(&self) -> f64 {
        self.index.as_ref().map_or(0.0, |i| i.records as f64)
    }

    /// `[checkpointOffset, recordsToSkip]` for a shard-local row, or empty.
    pub fn locate(&self, row: f64) -> Vec<f64> {
        self.index
            .as_ref()
            .and_then(|i| i.locate(row as u64))
            .map_or_else(Vec::new, |(off, skip)| vec![off as f64, skip as f64])
    }

    /// Bytes of WASM heap the index holds (for the HUD).
    #[wasm_bindgen(js_name = indexBytes)]
    pub fn index_bytes(&self) -> f64 {
        self.index.as_ref().map_or(0.0, |i| i.heap_bytes() as f64)
    }
}

/// The `n`-th record in `buf` (which starts at a checkpoint), or `undefined`
/// if `buf` is too short. `at_eof`: `buf` runs to the end of the shard.
#[wasm_bindgen(js_name = nthRecord)]
pub fn nth_record(buf: &[u8], n: u32, at_eof: bool) -> Option<Vec<u8>> {
    core::nth_record(buf, n, at_eof).map(<[u8]>::to_vec)
}

/// Offset of the first record start in a window that begins one byte before
/// a nominal shard start, or -1 if the window has no newline.
#[wasm_bindgen(js_name = firstRecordStart)]
pub fn first_record_start(window: &[u8], at_file_start: bool) -> f64 {
    core::first_record_start(window, at_file_start).map_or(-1.0, |p| p as f64)
}

/// "jsonl" | "logfmt" | "csv" | "text"
#[wasm_bindgen(js_name = sniffFormat)]
pub fn sniff_format(sample: &[u8]) -> String {
    core::sniff(sample).as_str().to_string()
}

#[wasm_bindgen(js_name = isGzip)]
pub fn is_gzip(head: &[u8]) -> bool {
    core::is_gzip(head)
}
