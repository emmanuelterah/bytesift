//! Searches: reading them, and putting them in a standard form.
//!
//! The grammar is in `docs/ARCHITECTURE.md`. The page's text is read once
//! by the coordinator, which sends shards the standard form; shards read
//! that again, which takes microseconds and keeps one reader to trust.

pub mod ast;
pub mod error;
mod lex;
mod parse;
pub mod tidy;

pub use ast::{Check, Compare, Expr, FieldRef, Span, Test, Value};
pub use error::{Problem, QueryError};

/// The longest search a person can type, in bytes.
pub const MAX_QUERY_BYTES: usize = 16 * 1024;
/// The longest standard form accepted. It can be longer than what was typed:
/// `2s` becomes `2000`, and a time becomes a full timestamp.
pub const MAX_STANDARD_BYTES: usize = 8 * MAX_QUERY_BYTES;
/// How deeply brackets and NOTs may nest, which bounds the reader's
/// recursion. 64 is far beyond anything typed by hand.
pub const MAX_DEPTH: usize = 64;
/// Conditions, search texts and listed values in one search, together.
pub const MAX_CONDITIONS: usize = 1_000;

/// A search that has been read and tidied.
#[derive(Debug, Clone)]
pub struct Query {
    expr: Expr,
    standard: String,
}

impl Query {
    /// Reads a search as a person typed it. `Ok(None)` if it is blank.
    pub fn parse(text: &str) -> Result<Option<Query>, QueryError> {
        Self::read(text, MAX_QUERY_BYTES)
    }

    /// Reads a search's standard form, as [`Query::standard`] wrote it.
    pub fn from_standard(text: &str) -> Result<Option<Query>, QueryError> {
        Self::read(text, MAX_STANDARD_BYTES)
    }

    fn read(text: &str, max_bytes: usize) -> Result<Option<Query>, QueryError> {
        if text.len() > max_bytes {
            let mut cut = max_bytes;
            while !text.is_char_boundary(cut) {
                cut -= 1;
            }
            let problem = Problem::TooLong { max_bytes };
            return Err(QueryError {
                problem,
                span: cut..text.len(),
            });
        }
        Ok(parse::parse(text)?.map(|expr| {
            let expr = tidy::tidy(expr);
            let standard = expr.to_string();
            Query { expr, standard }
        }))
    }

    /// The tidied tree. Spans point into the text it was read from.
    pub fn expr(&self) -> &Expr {
        &self.expr
    }

    /// The standard form: the same for every search that tidies to the same
    /// tree, and read back by [`Query::from_standard`] as that tree.
    pub fn standard(&self) -> &str {
        &self.standard
    }

    /// Whether every record this search matches is also matched by `broader`:
    /// true when each part of `broader`'s top-level AND is also a part of
    /// this one's. False doesn't mean it isn't so, only that it isn't plain.
    pub fn narrows(&self, broader: &Query) -> bool {
        fn parts(expr: &Expr) -> Vec<String> {
            match expr {
                Expr::And(parts) => parts.iter().map(Expr::to_string).collect(),
                other => vec![other.to_string()],
            }
        }
        let mine = parts(&self.expr);
        parts(&broader.expr).iter().all(|p| mine.contains(p))
    }
}

#[cfg(test)]
mod tests {
    use super::ast::{Check, Compare, Expr, Test};
    use super::{parse, tidy, Query};
    use std::collections::HashMap;

    /// Decides every simple condition at random, but the same way each time
    /// it is seen. `IN` holds if `==` holds for any of its values, so lists
    /// can be reordered and shortened.
    struct Truth {
        seen: HashMap<String, bool>,
        state: u64,
    }

    impl Truth {
        fn of(&mut self, key: String) -> bool {
            let state = &mut self.state;
            *self.seen.entry(key).or_insert_with(|| {
                *state ^= *state << 13;
                *state ^= *state >> 7;
                *state ^= *state << 17;
                *state & 1 == 1
            })
        }

        fn eval(&mut self, expr: &Expr) -> bool {
            match expr {
                Expr::And(parts) => parts.iter().fold(true, |all, p| self.eval(p) & all),
                Expr::Or(parts) => parts.iter().fold(false, |any, p| self.eval(p) | any),
                Expr::Not(inner) => !self.eval(inner),
                Expr::Test(Test {
                    field,
                    check: Check::In(values),
                    span,
                }) => values.iter().fold(false, |any, value| {
                    let check = Check::Compare(Compare::Eq, value.clone());
                    let test = Test {
                        field: field.clone(),
                        check,
                        span: span.clone(),
                    };
                    self.eval(&Expr::Test(test)) | any
                }),
                leaf => self.of(leaf.to_string()),
            }
        }
    }

    const SEARCHES: &[&str] = &[
        "NOT (a == 1 OR b == 2) AND c == 3",
        "NOT NOT (x EXISTS AND NOT (y == 1 OR (z == 2 AND w == 3)))",
        "a == 1 OR (b == 2 AND (c == 3 OR NOT d == 4)) OR a == 1",
        "s IN (3, 1, 2, 1) OR NOT s IN (2) OR t IN (\"b\", \"a\")",
        "(p OR q) (q OR p) NOT (r AND (s OR NOT t))",
        "x == 1 x == 1 (x == 1 OR x == 1) NOT NOT x == 1",
    ];

    #[test]
    fn tidying_never_changes_what_a_search_means() {
        for search in SEARCHES {
            let original = parse::parse(search).unwrap().unwrap();
            let tidied = tidy::tidy(original.clone());
            for seed in 1..200u64 {
                let mut truth = Truth {
                    seen: HashMap::new(),
                    state: seed * 0x9E37_79B9,
                };
                assert_eq!(
                    truth.eval(&original),
                    truth.eval(&tidied),
                    "{search}, seed {seed}"
                );
            }
        }
    }

    #[test]
    fn a_search_narrows_one_whose_conditions_it_all_has() {
        let q = |text: &str| Query::parse(text).unwrap().unwrap();
        assert!(q("a == 1 AND b == 2").narrows(&q("a == 1")));
        assert!(q("b == 2 a == 1 c EXISTS").narrows(&q("a == 1 AND b == 2")));
        assert!(q("a == 1").narrows(&q("a == 1")));
        assert!(q("(x OR y) AND z").narrows(&q("y OR x")));
        assert!(!q("a == 1").narrows(&q("a == 1 AND b == 2")));
        assert!(!q("a == 1 OR b == 2").narrows(&q("a == 1")));
        assert!(!q("NOT (a == 1 AND b == 2)").narrows(&q("NOT a == 1")));
    }

    #[test]
    fn tidied_trees_have_not_only_on_single_conditions() {
        fn check(expr: &Expr) {
            match expr {
                Expr::And(parts) | Expr::Or(parts) => {
                    assert!(parts.len() > 1);
                    parts.iter().for_each(check);
                }
                Expr::Not(inner) => assert!(matches!(**inner, Expr::Test(_) | Expr::Text { .. })),
                _ => {}
            }
        }
        for search in SEARCHES {
            check(Query::parse(search).unwrap().unwrap().expr());
        }
    }
}
