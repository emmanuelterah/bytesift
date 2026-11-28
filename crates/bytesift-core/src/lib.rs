//! The bytesift engine: recognising log formats and finding records.
//!
//! This crate is the core of a ports-and-adapters design. It works only on
//! data it is handed and never reads files, the clock or the network, so it
//! runs the same natively and in the browser. `bytesift-wasm` and
//! `bytesift-cli` are adapters that feed it.

pub mod format;
pub mod index;

pub use format::{is_gzip, sniff, Format};
pub use index::{find_records, first_record_start, NewlineIndexer, SparseIndex, CHECKPOINT_EVERY};
