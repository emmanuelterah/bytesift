//! A search prepared for one file: every field resolved, once, to where its
//! value is found in a record.

use super::meaning::Condition;
use crate::csv::CsvHeader;
use crate::format::Format;
use crate::query::{Check, Expr, FieldRef, Problem, Query, QueryError, Test};

/// Regular expressions in one search. Each is compiled in every shard, and
/// this bounds their memory, as [`Condition::new`]'s limits bound each one.
pub const MAX_PATTERNS: usize = 16;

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
/// and the file has no timestamp field, or has a regular expression that is
/// invalid, too big, or one too many.
pub fn plan(query: &Query, schema: &Schema<'_>) -> Result<Plan, QueryError> {
    let mut fields = Vec::new();
    let root = node(query.expr(), schema, &mut fields, &mut 0)?;
    Ok(Plan { root, fields })
}

/// `expr` with its fields resolved and added to `fields`; `patterns` counts
/// regular expressions so far.
fn node(
    expr: &Expr,
    schema: &Schema<'_>,
    fields: &mut Vec<Locator>,
    patterns: &mut usize,
) -> Result<Node, QueryError> {
    let mut all = |parts: &[Expr]| {
        parts
            .iter()
            .map(|p| node(p, schema, fields, patterns))
            .collect::<Result<Vec<_>, _>>()
    };
    Ok(match expr {
        Expr::And(parts) => Node::And(cheapest_first(all(parts)?)),
        Expr::Or(parts) => Node::Or(cheapest_first(all(parts)?)),
        Expr::Not(inner) => Node::Not(Box::new(node(inner, schema, fields, patterns)?)),
        Expr::Text { text, .. } => Node::Text(text.as_bytes().into()),
        Expr::Test(test) => {
            if matches!(test.check, Check::Matches { .. }) {
                *patterns += 1;
                if *patterns > MAX_PATTERNS {
                    let problem = Problem::TooManyPatterns { max: MAX_PATTERNS };
                    return Err(error(problem, test));
                }
            }
            let condition = Condition::new(&test.check).map_err(|p| error(p, test))?;
            let locator =
                locate(&test.field, schema).ok_or_else(|| error(Problem::NoTimestamp, test))?;
            let field = match fields.iter().position(|f| *f == locator) {
                Some(i) => i,
                None => {
                    fields.push(locator);
                    fields.len() - 1
                }
            };
            Node::Test { field, condition }
        }
    })
}

/// `parts` ordered by how much checking a record against them costs, so an
/// AND or OR is usually settled before its costly parts are reached. The
/// order never changes the answer.
fn cheapest_first(mut parts: Vec<Node>) -> Vec<Node> {
    parts.sort_by_key(cost);
    parts
}

/// A rough cost of checking one record against `node`: finding text is cheap,
/// a regular expression dear.
fn cost(node: &Node) -> u32 {
    match node {
        Node::And(parts) | Node::Or(parts) => parts.iter().map(cost).sum(),
        Node::Not(inner) => cost(inner),
        Node::Text(_) => 1,
        Node::Test { condition, .. } => match condition {
            Condition::Matches { .. } => 20,
            Condition::In(targets) => 2 + targets.len() as u32,
            _ => 2,
        },
    }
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
