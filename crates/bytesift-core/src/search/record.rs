//! Checking one record against a plan by reading its fields: the reference
//! for what a search matches, and how records that memory can't decide are
//! checked.

use super::plan::{Locator, Node, Plan};
use crate::fields::{record_fields, Key, Kind, Value};
use crate::format::Format;
use crate::json::JsonFields;
use memchr::memmem;

/// Whether `record`, in `format`, matches `plan`.
///
/// Text to find anywhere matches if it appears in the record as written, or
/// in the decoded text of a top-level key or value: `"café"` finds
/// `"café"`.
pub fn matches(plan: &Plan, record: &[u8], format: Format) -> bool {
    let values = find_values(plan, record, format);
    eval(&plan.root, &values, record, format)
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
            .is_some_and(|v| condition.holds(&v.text_bytes()) == Some(true)),
        Node::Text(text) => contains_text(record, text, format),
    }
}

/// The value of each of the plan's fields in `record`.
fn find_values<'a>(plan: &Plan, record: &'a [u8], format: Format) -> Vec<Option<Value<'a>>> {
    let mut values = vec![None; plan.fields.len()];
    // For paths: the first object under the path's first part.
    let mut objects: Vec<Option<Value<'a>>> = vec![None; plan.fields.len()];
    for field in record_fields(record, format).map_while(Result::ok) {
        for (i, locator) in plan.fields.iter().enumerate() {
            let (Some(slot), Some(object)) = (values.get_mut(i), objects.get_mut(i)) else {
                continue;
            };
            if slot.is_some() {
                continue;
            }
            match (locator, &field.key) {
                (Locator::Key(name), Key::Name(key)) if key.is(name) => *slot = Some(field.value),
                (Locator::Column(c), Key::Column(k)) if c == k => *slot = Some(field.value),
                (Locator::Path { whole, .. }, Key::Name(key)) if key.is(whole) => {
                    *slot = Some(field.value);
                }
                (Locator::Path { parts, .. }, Key::Name(key))
                    if object.is_none()
                        && field.value.kind == Kind::Object
                        && parts.first().is_some_and(|p| key.is(p)) =>
                {
                    *object = Some(field.value);
                }
                _ => {}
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
    values
}

/// The value at `parts[1..]` inside `object`, the value of `parts[0]`.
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
