//! Checking one record against a plan by reading its fields: the reference
//! for what a search matches, and how records that memory can't decide are
//! checked.

use super::plan::{Locator, Node, Plan};
use super::prefilter::{need, Need};
use crate::fields::{record_fields, Key, Kind, Value};
use crate::format::Format;
use crate::json::JsonFields;
use memchr::memmem;

/// Whether `record`, in `format`, matches `plan`, read in full: the
/// reference a [`Checker`] agrees with.
///
/// Text to find anywhere matches if it appears in the record as written, or
/// in the decoded text of a top-level key or value: `"café"` finds
/// `"café"`.
pub fn matches(plan: &Plan, record: &[u8], format: Format) -> bool {
    with_values(plan, record, format, |values| {
        eval(&plan.root, values, record, format)
    })
}

/// Checks records against one plan, quickly: records without the words a
/// match needs are turned away before their fields are read.
#[derive(Debug, Clone)]
pub struct Checker<'p> {
    plan: &'p Plan,
    need: Need,
    format: Format,
}

impl<'p> Checker<'p> {
    /// Prepares to check records in `format` against `plan`.
    pub fn new(plan: &'p Plan, format: Format) -> Self {
        Checker {
            plan,
            need: need(plan, format),
            format,
        }
    }

    /// Whether `record` matches; always the same answer as [`matches`].
    pub fn matches(&self, record: &[u8]) -> bool {
        self.need.passes(record, self.format) && matches(self.plan, record, self.format)
    }

    /// Whether `record` passes the quick check of its raw text alone.
    pub fn passes(&self, record: &[u8]) -> bool {
        self.need.passes(record, self.format)
    }
}

/// The value of the one field of `plan` in `record`, found the way a search
/// finds it: the first key with the name, or a dotted name's object path.
/// `None` if the field is absent, or `plan` has more or fewer fields than one.
pub(crate) fn only_value<'a>(plan: &Plan, record: &'a [u8], format: Format) -> Option<Value<'a>> {
    if plan.fields.len() != 1 {
        return None;
    }
    let (mut values, mut objects) = ([None], [None]);
    find_values(plan, record, format, &mut values, &mut objects);
    let [value] = values;
    value
}

/// Up to this many fields are found without allocating.
const FEW_FIELDS: usize = 8;

/// Calls `then` with the value of each of `plan`'s fields in `record`.
fn with_values<R>(
    plan: &Plan,
    record: &[u8],
    format: Format,
    then: impl FnOnce(&[Option<Value<'_>>]) -> R,
) -> R {
    let n = plan.fields.len();
    if n <= FEW_FIELDS {
        let (mut values, mut objects) = ([None; FEW_FIELDS], [None; FEW_FIELDS]);
        let (Some(values), Some(objects)) = (values.get_mut(..n), objects.get_mut(..n)) else {
            return then(&[]);
        };
        find_values(plan, record, format, values, objects);
        then(values)
    } else {
        let (mut values, mut objects) = (vec![None; n], vec![None; n]);
        find_values(plan, record, format, &mut values, &mut objects);
        then(&values)
    }
}

fn eval(node: &Node, values: &[Option<Value<'_>>], record: &[u8], format: Format) -> bool {
    match node {
        Node::And(parts) => parts.iter().all(|p| eval(p, values, record, format)),
        Node::Or(parts) => parts.iter().any(|p| eval(p, values, record, format)),
        Node::Not(inner) => !eval(inner, values, record, format),
        Node::Test { field, condition } => values
            .get(*field)
            .copied()
            .flatten()
            .is_some_and(|v| condition.holds(&v.text_bytes())),
        Node::Text(text) => contains_text(record, text, format),
    }
}

/// Fills `values` with the value of each of the plan's fields in `record`.
/// For paths, `objects` collects the first object under each path's first
/// part. Stops reading once every field is found, unless a path may still
/// meet a key with its whole name.
fn find_values<'a>(
    plan: &Plan,
    record: &'a [u8],
    format: Format,
    values: &mut [Option<Value<'a>>],
    objects: &mut [Option<Value<'a>>],
) {
    let mut left = plan.fields.len();
    let paths = plan
        .fields
        .iter()
        .any(|f| matches!(f, Locator::Path { .. }));
    for field in record_fields(record, format).map_while(Result::ok) {
        if left == 0 && !paths {
            break;
        }
        for (i, locator) in plan.fields.iter().enumerate() {
            let (Some(slot), Some(object)) = (values.get_mut(i), objects.get_mut(i)) else {
                continue;
            };
            if slot.is_some() {
                continue;
            }
            let found = match (locator, &field.key) {
                (Locator::Key(name), Key::Name(key)) => key.is(name),
                (Locator::Column(c), Key::Column(k)) => c == k,
                (Locator::Path { whole, .. }, Key::Name(key)) => key.is(whole),
                _ => false,
            };
            if found {
                *slot = Some(field.value);
                left -= 1;
            } else if let (Locator::Path { parts, .. }, Key::Name(key)) = (locator, &field.key) {
                let first = parts.first().is_some_and(|p| key.is(p));
                if object.is_none() && field.value.kind == Kind::Object && first {
                    *object = Some(field.value);
                }
            }
        }
    }
    for (i, locator) in plan.fields.iter().enumerate() {
        if let (Locator::Path { parts, .. }, Some(slot)) = (locator, values.get_mut(i)) {
            if slot.is_none() {
                *slot = objects
                    .get(i)
                    .copied()
                    .flatten()
                    .and_then(|o| descend(o, parts));
            }
        }
    }
}

fn descend<'a>(object: Value<'a>, parts: &[String]) -> Option<Value<'a>> {
    let mut value = object;
    for part in parts.get(1..)? {
        if value.kind != Kind::Object {
            return None;
        }
        value = JsonFields::new(value.raw)
            .map_while(Result::ok)
            .find(|f| matches!(&f.key, Key::Name(k) if k.is(part)))?
            .value;
    }
    Some(value)
}

/// Whether `text` appears in `record` as written, or in a decoded key or value.
fn contains_text(record: &[u8], text: &[u8], format: Format) -> bool {
    if memmem::find(record, text).is_some() {
        return true;
    }
    // Decoding only changes text with backslash escapes, or CSV's `""`.
    let may_decode = match format {
        Format::Csv => memmem::find(record, b"\"\"").is_some(),
        _ => memchr::memchr(b'\\', record).is_some(),
    };
    may_decode
        && record_fields(record, format)
            .map_while(Result::ok)
            .any(|f| {
                let key = match &f.key {
                    Key::Name(name) => memmem::find(name.text().as_bytes(), text).is_some(),
                    Key::Column(_) => false,
                };
                key || memmem::find(&f.value.text_bytes(), text).is_some()
            })
}
