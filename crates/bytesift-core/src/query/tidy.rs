//! Rewriting a tree into one standard shape, so searches that mean the same
//! thing look the same.

use super::ast::{Check, Compare, Expr, Test};

/// Returns `expr` with NOT moved down onto single conditions (De Morgan's
/// laws), nested ANDs and ORs merged, their parts sorted by their text with
/// repeats removed, and `IN` lists sorted the same way. `IN` with one value
/// becomes `==`, which means the same, a missing field included.
///
/// NOT is never folded into an operator: `NOT status == 500` holds for
/// records without `status`, while `status != 500` doesn't.
pub fn tidy(expr: Expr) -> Expr {
    sort(push_not(expr, false))
}

fn push_not(expr: Expr, negate: bool) -> Expr {
    match expr {
        Expr::And(parts) => {
            let parts = parts.into_iter().map(|p| push_not(p, negate)).collect();
            if negate {
                Expr::Or(parts)
            } else {
                Expr::And(parts)
            }
        }
        Expr::Or(parts) => {
            let parts = parts.into_iter().map(|p| push_not(p, negate)).collect();
            if negate {
                Expr::And(parts)
            } else {
                Expr::Or(parts)
            }
        }
        Expr::Not(inner) => push_not(*inner, !negate),
        leaf => {
            let leaf = single_in_to_eq(leaf);
            if negate {
                Expr::Not(Box::new(leaf))
            } else {
                leaf
            }
        }
    }
}

fn single_in_to_eq(expr: Expr) -> Expr {
    match expr {
        Expr::Test(Test {
            field,
            check: Check::In(mut values),
            span,
        }) if values.len() == 1 => {
            let check = Check::Compare(Compare::Eq, values.remove(0));
            Expr::Test(Test { field, check, span })
        }
        other => other,
    }
}

/// Merges, sorts and de-duplicates, from the leaves up.
fn sort(expr: Expr) -> Expr {
    match expr {
        Expr::And(parts) => join(parts, true),
        Expr::Or(parts) => join(parts, false),
        Expr::Not(inner) => Expr::Not(Box::new(sort(*inner))),
        Expr::Test(Test {
            field,
            check: Check::In(values),
            span,
        }) => {
            let mut keyed: Vec<_> = values.into_iter().map(|v| (v.to_string(), v)).collect();
            keyed.sort_by(|a, b| a.0.cmp(&b.0));
            keyed.dedup_by(|a, b| a.0 == b.0);
            let mut values: Vec<_> = keyed.into_iter().map(|(_, v)| v).collect();
            let check = match values.len() {
                1 => Check::Compare(Compare::Eq, values.remove(0)),
                _ => Check::In(values),
            };
            Expr::Test(Test { field, check, span })
        }
        leaf => leaf,
    }
}

/// The tidied AND (`is_and`) or OR of `parts`, or the only part left.
fn join(parts: Vec<Expr>, is_and: bool) -> Expr {
    let mut flat = Vec::with_capacity(parts.len());
    for part in parts {
        match sort(part) {
            Expr::And(inner) if is_and => flat.extend(inner),
            Expr::Or(inner) if !is_and => flat.extend(inner),
            other => flat.push(other),
        }
    }
    let mut keyed: Vec<_> = flat.into_iter().map(|e| (e.to_string(), e)).collect();
    keyed.sort_by(|a, b| a.0.cmp(&b.0));
    keyed.dedup_by(|a, b| a.0 == b.0);
    let mut parts: Vec<_> = keyed.into_iter().map(|(_, e)| e).collect();
    match (parts.len(), is_and) {
        (1, _) => parts.remove(0),
        (_, true) => Expr::And(parts),
        (_, false) => Expr::Or(parts),
    }
}
