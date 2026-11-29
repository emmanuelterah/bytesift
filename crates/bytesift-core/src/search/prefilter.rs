//! A quick check of a record's raw text for words any match must contain,
//! made before its fields are read. Most records of a selective search fail
//! it and cost one scan for a word.
//!
//! The words come from text on its own, `CONTAINS`, `ICONTAINS`, `==` with
//! text that reads as neither a number nor a time, and the names of fields a
//! condition needs, which JSON and logfmt write in every record that has them.
//! Decoding can turn other bytes into a word, so a record with a backslash, or
//! for CSV a `""`, always passes.

use super::meaning::{contains_any_case, Condition, Target};
use super::plan::{Locator, Node, Plan};
use crate::format::Format;
use crate::query::Compare;
use memchr::memmem::Finder;

/// What a record's raw text must contain to possibly match.
#[derive(Debug, Clone)]
pub enum Need {
    /// Nothing known.
    Anything,
    /// These bytes.
    Bytes(Box<Finder<'static>>),
    /// These bytes, A to Z in any case; already lowered.
    AnyCase(Box<[u8]>),
    /// Every one of these.
    All(Vec<Need>),
    /// At least one of these.
    Either(Vec<Need>),
}

/// The words `plan`'s matches need, for records in `format`.
pub fn need(plan: &Plan, format: Format) -> Need {
    of(&plan.root, plan, format)
}

impl Need {
    /// Whether `record` could match: it has what is needed, or has text that
    /// decoding could change.
    pub fn passes(&self, record: &[u8], format: Format) -> bool {
        matches!(self, Need::Anything) || may_decode(record, format) || self.found(record)
    }

    /// Whether nothing is needed, so [`Need::passes`] is always true.
    pub fn is_anything(&self) -> bool {
        matches!(self, Need::Anything)
    }

    fn found(&self, record: &[u8]) -> bool {
        match self {
            Need::Anything => true,
            Need::Bytes(finder) => finder.find(record).is_some(),
            Need::AnyCase(lower) => contains_any_case(record, lower),
            Need::All(needs) => needs.iter().all(|n| n.found(record)),
            Need::Either(needs) => needs.iter().any(|n| n.found(record)),
        }
    }
}

/// Whether decoding `record`'s values could produce bytes it doesn't contain.
fn may_decode(record: &[u8], format: Format) -> bool {
    match format {
        Format::Csv => memchr::memmem::find(record, b"\"\"").is_some(),
        _ => memchr::memchr(b'\\', record).is_some(),
    }
}

fn bytes(text: &[u8]) -> Need {
    if text.is_empty() {
        return Need::Anything;
    }
    Need::Bytes(Box::new(Finder::new(text).into_owned()))
}

fn of(node: &Node, plan: &Plan, format: Format) -> Need {
    match node {
        Node::And(parts) => all(parts.iter().map(|p| of(p, plan, format)).collect()),
        Node::Or(parts) => either(parts.iter().map(|p| of(p, plan, format)).collect()),
        // A record can fail a condition by lacking anything at all.
        Node::Not(_) => Need::Anything,
        Node::Text(text) => bytes(text),
        Node::Test { field, condition } => {
            let key = match (plan.fields.get(*field), format) {
                (Some(Locator::Key(name)), Format::Jsonl | Format::Logfmt) => {
                    bytes(name.as_bytes())
                }
                // Found nested or flat, the record has the last part's name.
                (Some(Locator::Path { parts, .. }), Format::Jsonl) => {
                    parts.last().map_or(Need::Anything, |p| bytes(p.as_bytes()))
                }
                _ => Need::Anything,
            };
            all(vec![key, value(condition, format)])
        }
    }
}

/// What a value satisfying `condition` makes its record contain.
fn value(condition: &Condition, format: Format) -> Need {
    let exact = |target: &Target| match target {
        // A logfmt key written alone reads as `true` without the word.
        Target::Text { bytes: text, .. } if format == Format::Logfmt && **text == *b"true" => {
            Need::Anything
        }
        Target::Text {
            bytes: text,
            number: None,
            time: None,
        } => bytes(text),
        _ => Need::Anything,
    };
    match condition {
        Condition::Compare(Compare::Eq, target) => exact(target),
        Condition::In(targets) => either(targets.iter().map(exact).collect()),
        Condition::Contains(text) => bytes(text),
        Condition::ContainsAnyCase(lower) if lower.is_empty() => Need::Anything,
        Condition::ContainsAnyCase(lower) => Need::AnyCase(lower.clone()),
        _ => Need::Anything,
    }
}

/// Every need, without the ones that need nothing.
fn all(needs: Vec<Need>) -> Need {
    let mut kept: Vec<Need> = needs.into_iter().filter(|n| !n.is_anything()).collect();
    match kept.len() {
        0 => Need::Anything,
        1 => kept.remove(0),
        _ => Need::All(kept),
    }
}

/// One of the needs; nothing at all if any of them needs nothing.
fn either(mut needs: Vec<Need>) -> Need {
    if needs.is_empty() || needs.iter().any(Need::is_anything) {
        return Need::Anything;
    }
    match needs.len() {
        1 => needs.remove(0),
        _ => Need::Either(needs),
    }
}
