//! The bytesift engine: recognising log formats, finding records, and searching.
//!
//! The core of a ports-and-adapters design. It works only on bytes it is handed
//! (no files, clock or network), so it runs the same natively and in the
//! browser. `bytesift-wasm` and `bytesift-cli` are the adapters.

pub mod columns;
pub mod csv;
pub mod fields;
pub mod format;
pub mod index;
pub mod json;
pub mod level;
pub mod logfmt;
pub mod merge;
pub mod pages;
pub mod query;
pub mod saved;
pub mod schema;
pub mod search;
pub mod time;

pub use columns::{
    BlockSummary, BlockValues, Cell, ColumnStats, ColumnStore, Spelling, BLOCK_RECORDS,
};
pub use csv::{CsvHeader, Scan};
pub use fields::{record_fields, Field, FieldError, Key, Kind, Value};
pub use format::{is_gzip, sniff, Format};
pub use index::{
    find_records, first_record_start, next_record_start, RecordIndexer, RecordRule, SparseIndex,
    CHECKPOINT_EVERY,
};
pub use level::Level;
pub use query::{Query, QueryError};
pub use saved::{restore_shard, save_shard, SavedError, SAVED_VERSION};
pub use schema::{choose_fields, chosen_specs, FieldSpec, StoredKind};
pub use time::{format_timestamp, parse_timestamp};
