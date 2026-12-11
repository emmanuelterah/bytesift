//! Running searches: what conditions mean, answering from memory, and
//! checking records.

pub mod count;
pub mod histogram;
pub mod meaning;
pub mod memory;
pub mod plan;
pub mod prefilter;
pub mod reads;
pub mod record;
pub mod session;

pub use count::{locate_field, Counts, FieldCount, NumberSummary, MAX_DISTINCT};
pub use memory::{answer, Answer, RowSet};
pub use plan::{plan, Locator, Plan, Schema};
pub use reads::{reads, Read};
pub use record::{matches, Checker};
pub use session::{pick_records, ShardSearch};
