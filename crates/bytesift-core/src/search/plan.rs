//! A search prepared for one file: every field resolved, once, to where its
//! value is found in a record.

use super::meaning::Condition;
use crate::csv::CsvHeader;
use crate::format::Format;
use crate::query::{Expr, FieldRef, Problem, Query, QueryError, Test};

/// What a plan needs to know about the file.
#[derive(Debug, Clone, Copy)]
pub struct Schema<'a> {
    /// The file's format.
    pub format: Format,
    /// For CSV, its header, which names the columns.
    pub header: Option<&'a CsvHeader>,
    /// The name of the field `@ts` stands for: the timestamp field the
    /// automatic field choice picks, kept in memory or not.
    pub timestamp: Option<&'a str>,
}

/// Where a field's value is found in a record. A key that appears twice
/// counts the first time only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Locator {
    /// A key with this name.
    Key(String),
    /// A CSV column, counting from 0.
    Column(usize),
    /// A dotted name: a key with the whole dotted name if the record has one,
    /// otherwise the key `parts[0]` holding an object, its key `parts[1]`, and
    /// so on.
    Path {
        /// The parts joined with dots.
        whole: String,
        /// Two or more.
        parts: Vec<String>,
    },
    /// A CSV column name the header doesn't have: never present.
    Nowhere,
}

/// A search, with fields resolved to [`Plan::fields`].
#[derive(Debug, Clone)]
pub enum Node {
    /// Every part holds.
    And(Vec<Node>),
    /// Some part holds.
    Or(Vec<Node>),
    /// The part doesn't hold.
    Not(Box<Node>),
    /// A condition on a field that the record has; false if it doesn't.
    Test {
        /// An index into [`Plan::fields`].
        field: usize,
        /// What the field's value must satisfy.
        condition: Condition,
    },
    /// Text that must appear somewhere in the record.
    Text(Box<[u8]>),
}

/// A search ready to run on one file.
#[derive(Debug, Clone)]
pub struct Plan {
    /// The search.
    pub root: Node,
    /// Every field the search uses, each once.
    pub fields: Vec<Locator>,
}

/// Prepares `query` for a file described by `schema`. Fails if it uses `@ts`
/// and the file has no timestamp field, or uses a regular expression, which
/// can't be searched for yet.
pub fn plan(query: &Query, schema: &Schema<'_>) -> Result<Plan, QueryError> {
    let mut fields = Vec::new();
    let root = node(query.expr(), schema, &mut fields)?;
    Ok(Plan { root, fields })
}

fn node(expr: &Expr, schema: &Schema<'_>, fields: &mut Vec<Locator>) -> Result<Node, QueryError> {
    let all = |parts: &[Expr], fields: &mut Vec<Locator>| {
        parts
            .iter()
            .map(|p| node(p, schema, fields))
            .collect::<Result<Vec<_>, _>>()
    };
    Ok(match expr {
        Expr::And(parts) => Node::And(all(parts, fields)?),
        Expr::Or(parts) => Node::Or(all(parts, fields)?),
        Expr::Not(inner) => Node::Not(Box::new(node(inner, schema, fields)?)),
        Expr::Text { text, .. } => Node::Text(text.as_bytes().into()),
        Expr::Test(test) => {
            if matches!(test.check, crate::query::Check::Matches { .. }) {
                return Err(error(Problem::PatternsNotReady, test));
            }
            let locator =
                locate(&test.field, schema).ok_or_else(|| error(Problem::NoTimestamp, test))?;
            let field = match fields.iter().position(|f| *f == locator) {
                Some(i) => i,
                None => {
                    fields.push(locator);
                    fields.len() - 1
                }
            };
            Node::Test {
                field,
                condition: Condition::new(&test.check),
            }
        }
    })
}

fn error(problem: Problem, test: &Test) -> QueryError {
    QueryError {
        problem,
        span: test.span.clone(),
    }
}

/// Where `field` is found; `None` for `@ts` in a file without a timestamp.
fn locate(field: &FieldRef, schema: &Schema<'_>) -> Option<Locator> {
    let named = |name: &str| match (schema.format, schema.header) {
        (Format::Csv, Some(header)) => header
            .column(name)
            .map_or(Locator::Nowhere, Locator::Column),
        (Format::Csv, None) => Locator::Nowhere,
        _ => Locator::Key(name.to_string()),
    };
    Some(match field {
        FieldRef::Timestamp => named(schema.timestamp?),
        FieldRef::Name(name) => named(name),
        FieldRef::Path(parts) => match schema.format {
            Format::Jsonl => Locator::Path {
                whole: parts.join("."),
                parts: parts.clone(),
            },
            _ => named(&parts.join(".")),
        },
    })
}
