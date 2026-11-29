//! What a condition means for one value, decided from the value's decoded
//! text alone. How the value was written (JSON number or string, quoted or
//! bare) never matters, and neither does whether the field is kept in memory:
//! answers from memory must agree with this module exactly.
//!
//! - A text reads as a number if, with surrounding spaces trimmed, it starts
//!   with a digit, `-`, `+` or `.` and is a finite decimal number.
//! - A text reads as a time if [`parse_timestamp`] reads it.
//! - Comparing with text compares numbers if both sides read as numbers,
//!   otherwise times if both read as times, otherwise the bytes.
//! - `!=` and `!~` hold for any value that `==` and `=~` don't, so a field
//!   that exists but doesn't read as a number is `!= 500`.
//! - `ICONTAINS` ignores the case of the letters A to Z only.
//! - Regular expressions match bytes in ASCII mode: `\d`, `\w`, `\s` and
//!   `(?i)` cover ASCII only, and `.` is any one byte but a line break. They
//!   take linear time whatever the pattern.

use crate::query::{Check, Compare, Problem, Value};
use crate::time::parse_timestamp;
use core::cmp::Ordering;
use memchr::memmem;
use regex::bytes::{Regex, RegexBuilder};

/// The most memory one compiled pattern may take. Generous for anything
/// typed, small enough that many shards can each hold several.
const PATTERN_BYTES: usize = 512 * 1024;
/// The most memory one pattern's matching cache may grow to.
const PATTERN_CACHE_BYTES: usize = 256 * 1024;

/// `text` read as a number; see the module docs.
pub fn number(text: &[u8]) -> Option<f64> {
    let text = core::str::from_utf8(text).ok()?.trim();
    let first = *text.as_bytes().first()?;
    if !(first.is_ascii_digit() || matches!(first, b'-' | b'+' | b'.')) {
        return None;
    }
    text.parse::<f64>().ok().filter(|n| n.is_finite())
}

/// A value from a search, with the readings comparisons need worked out once.
#[derive(Debug, Clone, PartialEq)]
pub enum Target {
    /// A number or duration.
    Number(f64),
    /// Text, and what it reads as.
    Text {
        /// The text.
        bytes: Box<[u8]>,
        /// See [`number`].
        number: Option<f64>,
        /// See [`parse_timestamp`].
        time: Option<i64>,
    },
    /// `true` or `false`.
    Bool(bool),
    /// A time for `@ts`, in milliseconds.
    Time(i64),
}

impl Target {
    /// Works out `value`'s readings.
    pub fn new(value: &Value) -> Target {
        match value {
            Value::Number(n) => Target::Number(*n),
            Value::Text(text) => Target::Text {
                bytes: text.as_bytes().into(),
                number: number(text.as_bytes()),
                time: parse_timestamp(text.as_bytes()),
            },
            Value::Bool(b) => Target::Bool(*b),
            Value::Time(ms) => Target::Time(*ms),
        }
    }

    /// How `text` orders against this target, or `None` if they can't be
    /// compared: a number target with text that isn't a number, say.
    pub fn order(&self, text: &[u8]) -> Option<Ordering> {
        match self {
            Target::Number(n) => number(text)?.partial_cmp(n),
            Target::Text {
                bytes,
                number: n,
                time: t,
            } => {
                if let (Some(n), Some(mine)) = (n, number(text)) {
                    return mine.partial_cmp(n);
                }
                if let (Some(t), Some(mine)) = (t, parse_timestamp(text)) {
                    return Some(mine.cmp(t));
                }
                Some(text.cmp(bytes))
            }
            Target::Bool(b) => match text {
                b"true" => Some(true.cmp(b)),
                b"false" => Some(false.cmp(b)),
                _ => None,
            },
            Target::Time(t) => Some(parse_timestamp(text)?.cmp(t)),
        }
    }

    /// Whether `text op self` holds.
    pub fn compare(&self, op: Compare, text: &[u8]) -> bool {
        let order = self.order(text);
        match op {
            Compare::Eq => order == Some(Ordering::Equal),
            Compare::Ne => order != Some(Ordering::Equal),
            Compare::Gt => order == Some(Ordering::Greater),
            Compare::Ge => matches!(order, Some(Ordering::Greater | Ordering::Equal)),
            Compare::Lt => order == Some(Ordering::Less),
            Compare::Le => matches!(order, Some(Ordering::Less | Ordering::Equal)),
        }
    }
}

/// A condition on one field, ready to test values against.
#[derive(Debug, Clone)]
pub enum Condition {
    /// `op value`.
    Compare(Compare, Target),
    /// `IN (…)`: `==` any of these.
    In(Vec<Target>),
    /// `CONTAINS`.
    Contains(Box<[u8]>),
    /// `ICONTAINS`, the text with A to Z lowered.
    ContainsAnyCase(Box<[u8]>),
    /// `=~`, or `!~` when `negated`.
    Matches {
        /// The compiled pattern.
        regex: Regex,
        /// `!~`.
        negated: bool,
    },
    /// `EXISTS`.
    Exists,
}

impl Condition {
    /// Prepares `check` for testing. Fails if it has a regular expression
    /// that isn't valid or is too big.
    pub fn new(check: &Check) -> Result<Condition, Problem> {
        Ok(match check {
            Check::Compare(op, value) => Condition::Compare(*op, Target::new(value)),
            Check::In(values) => Condition::In(values.iter().map(Target::new).collect()),
            Check::Contains {
                text,
                ignore_case: false,
            } => Condition::Contains(text.as_bytes().into()),
            Check::Contains {
                text,
                ignore_case: true,
            } => Condition::ContainsAnyCase(text.to_ascii_lowercase().into_bytes().into()),
            Check::Matches { pattern, negated } => Condition::Matches {
                regex: compile(pattern)?,
                negated: *negated,
            },
            Check::Exists => Condition::Exists,
        })
    }

    /// Whether the condition holds for a field whose decoded text is `text`.
    pub fn holds(&self, text: &[u8]) -> bool {
        match self {
            Condition::Compare(op, target) => target.compare(*op, text),
            Condition::In(targets) => targets.iter().any(|t| t.compare(Compare::Eq, text)),
            Condition::Contains(needle) => memmem::find(text, needle).is_some(),
            Condition::ContainsAnyCase(needle) => contains_any_case(text, needle),
            Condition::Matches { regex, negated } => regex.is_match(text) != *negated,
            Condition::Exists => true,
        }
    }
}

/// Compiles `pattern` in ASCII mode, within the memory limits.
fn compile(pattern: &str) -> Result<Regex, Problem> {
    RegexBuilder::new(pattern)
        .unicode(false)
        .size_limit(PATTERN_BYTES)
        .dfa_size_limit(PATTERN_CACHE_BYTES)
        .build()
        .map_err(|e| match e {
            regex::Error::CompiledTooBig(_) => Problem::PatternTooBig,
            // The crate's message draws the pattern with a caret; only its
            // last line, the reason, is wanted.
            other => {
                let text = other.to_string();
                let reason = text.lines().rev().find_map(|l| l.strip_prefix("error: "));
                Problem::BadPattern(reason.unwrap_or("it can't be read").to_string())
            }
        })
}

/// Whether `lower`, already lowered, appears in `text` ignoring the case of
/// A to Z.
pub fn contains_any_case(text: &[u8], lower: &[u8]) -> bool {
    let Some(&first) = lower.first() else {
        return true;
    };
    let upper = first.to_ascii_uppercase();
    let mut from = 0;
    while let Some(found) = text
        .get(from..)
        .and_then(|rest| memchr::memchr2(first, upper, rest))
    {
        let at = from + found;
        let candidate = text.get(at..at + lower.len());
        if candidate.is_some_and(|c| c.eq_ignore_ascii_case(lower)) {
            return true;
        }
        from = at + 1;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn holds(check: &str, text: &str) -> bool {
        let search = format!("f {check}");
        let query = crate::Query::parse(&search).unwrap().unwrap();
        let crate::query::Expr::Test(test) = query.expr() else {
            panic!("{search} is not one condition")
        };
        Condition::new(&test.check).unwrap().holds(text.as_bytes())
    }

    #[test]
    fn numbers_compare_as_numbers_however_written() {
        assert!(holds("== 500", "500"));
        assert!(holds("== 500", "500.0"));
        assert!(holds("== 500", " 5e2 "));
        assert!(holds("== \"500\"", "500.00"));
        assert!(holds("> 2s", "2001"));
        assert!(!holds("> 2s", "2000"));
        assert!(!holds("== 500", "abc"));
        assert!(holds("!= 500", "abc"), "exists and isn't 500");
        assert!(!holds("> 5", "abc"));
        assert!(!holds("== 0", "inf"));
        assert!(!holds("== 0", "nan"));
    }

    #[test]
    fn text_compares_as_numbers_then_times_then_bytes() {
        assert!(holds(
            "== \"2026-11-28T14:30:00Z\"",
            "2026-11-28T14:30:00.000Z"
        ));
        assert!(holds(
            "< \"2026-11-28T14:30:00Z\"",
            "2026-11-28T17:29:00+03:00"
        ));
        assert!(holds("== \"ERROR\"", "ERROR"));
        assert!(!holds("== \"ERROR\"", "error"));
        assert!(holds("< \"b\"", "a"));
        assert!(holds("> \"9\"", "10"), "both numbers, so 10 > 9");
        assert!(holds("< \"9\"", "10x"), "\"10x\" is text, and sorts first");
    }

    #[test]
    fn booleans_match_their_text() {
        assert!(holds("== true", "true"));
        assert!(!holds("== true", "TRUE"));
        assert!(holds("!= true", "false"));
        assert!(holds("< true", "false"));
    }

    #[test]
    fn patterns_match_bytes_in_ascii_mode() {
        assert!(holds("=~ \"^/api/v2/pay\"", "/api/v2/payments"));
        assert!(!holds("=~ \"^/api/v2/pay\"", "x/api/v2/payments"));
        assert!(holds("=~ \"\\d{3}\"", "status 503"));
        assert!(holds("=~ \"(?i)reset\"", "RESET"));
        assert!(
            holds("=~ \"caf.\"", "caf\u{e9}"),
            ". is one byte, the first of é"
        );
        assert!(holds("=~ \"café\"", "café"));
        assert!(holds("!~ \"x\"", "abc"));
        assert!(!holds("!~ \"b\"", "abc"));
    }

    fn problem(pattern: &str) -> Problem {
        let check = Check::Matches {
            pattern: pattern.into(),
            negated: false,
        };
        Condition::new(&check).unwrap_err()
    }

    #[test]
    fn bad_patterns_say_why_in_one_line() {
        let Problem::BadPattern(reason) = problem("(unclosed") else {
            panic!("not BadPattern")
        };
        assert_eq!(reason, "unclosed group");
        assert!(matches!(problem("\\p{Greek}"), Problem::BadPattern(_)));
        assert_eq!(problem("(a{1000}){1000}"), Problem::PatternTooBig);
    }

    #[test]
    fn contains_and_any_case() {
        assert!(holds("CONTAINS \"time\"", "a timeout"));
        assert!(!holds("CONTAINS \"Time\"", "a timeout"));
        assert!(holds("ICONTAINS \"TimeOut\"", "a TIMEOUT!"));
        assert!(holds("ICONTAINS \"t\"", "T"));
        assert!(!holds("ICONTAINS \"é\"", "É"), "only A to Z fold");
        assert!(!holds("ICONTAINS \"abc\"", "ab"));
        assert!(holds("IN (1, 2)", "2"));
        assert!(holds("EXISTS", ""));
    }
}
