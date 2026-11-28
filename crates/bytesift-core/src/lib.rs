//! bytesift-core: record scanning, sparse indexing and (later) querying.
//!
//! This crate has no WASM or browser dependencies, so everything here is
//! tested and benchmarked natively. `bytesift-wasm` is a thin binding layer.
//!
//! Module map (see docs/ARCHITECTURE.md):
//! - [`format`]  — format sniffing; per-format adapters arrive in M2
//! - [`index`]   — sparse checkpoint index over record boundaries
//! - `columns`   — hot-field columns (M2)
//! - `query`     — parser, planner, evaluator (M3)

pub mod format;
pub mod index;

pub use format::{is_gzip, sniff, Format};
pub use index::{first_record_start, nth_record, NewlineIndexer, SparseIndex, CHECKPOINT_EVERY};
