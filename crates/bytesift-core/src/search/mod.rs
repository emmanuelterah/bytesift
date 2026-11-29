//! Running searches: what conditions mean, answering from memory, and
//! checking records.

pub mod meaning;
pub mod memory;
pub mod plan;
pub mod record;

pub use memory::{answer, Answer, RowSet};
pub use plan::{plan, Locator, Plan, Schema};
pub use record::matches;
