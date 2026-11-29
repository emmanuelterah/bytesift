//! The bytesift engine: recognising log formats and finding records.
//!
//! The core of a ports-and-adapters design. It works only on bytes it is handed
//! (no files, clock or network), so it runs the same natively and in the
//! browser. `bytesift-wasm` and `bytesift-cli` are the adapters.

pub mod csv;
pub mod fields;
pub mod format;
pub mod index;
pub mod json;
pub mod logfmt;
pub mod time;

pub use csv::{CsvHeader, Scan};
pub use fields::{record_fields, Field, FieldError, Key, Kind, Value};
pub use format::{is_gzip, sniff, Format};
pub use index::{
    find_records, first_record_start, next_record_start, RecordIndexer, RecordRule, SparseIndex,
    CHECKPOINT_EVERY,
};
pub use time::{format_timestamp, parse_timestamp};
