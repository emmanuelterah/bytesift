//! What a search means once read: a tree of conditions.
//!
//! `Display` writes a tree back as search text in one fixed spelling, which
//! reads back as the same tree. After `tidy`, that text is the search's
//! standard form: two searches that mean the same thing write the same text.

use std::fmt;
use std::ops::Range;

/// Byte offsets into the search text.
pub type Span = Range<usize>;

/// A search, or part of one.
#[derive(Debug, Clone)]
pub enum Expr {
    /// Every part must hold. Never empty.
    And(Vec<Expr>),
    /// At least one part must hold. Never empty.
    Or(Vec<Expr>),
    /// The part must not hold.
    Not(Box<Expr>),
    /// A condition on one field.
    Test(Test),
    /// Text to find anywhere in a record.
    Text {
        /// Never empty.
        text: String,
        /// Where it was written.
        span: Span,
    },
}

/// A condition on one field.
#[derive(Debug, Clone)]
pub struct Test {
    /// The field the condition is about.
    pub field: FieldRef,
    /// What it checks.
    pub check: Check,
    /// The whole condition, field to last value, in the text it was read from.
    pub span: Span,
}

/// Which field a condition is about.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FieldRef {
    /// `@ts`: the file's timestamp field, whatever it is called.
    Timestamp,
    /// A field with exactly this name: a plain word, or anything in backticks.
    Name(String),
    /// A dotted name such as `http.status`, two parts or more.
    Path(Vec<String>),
}

/// What a condition checks.
#[derive(Debug, Clone)]
pub enum Check {
    /// `field op value`.
    Compare(Compare, Value),
    /// `CONTAINS`, or `ICONTAINS` when `ignore_case`.
    Contains {
        /// Never empty.
        text: String,
        /// Upper and lower case count as the same.
        ignore_case: bool,
    },
    /// `=~`, or `!~` when `negated`. The pattern is checked when the search
    /// is planned, not when it is read.
    Matches {
        /// A regular expression, unchecked.
        pattern: String,
        /// `!~`: the pattern must not match.
        negated: bool,
    },
    /// `IN (…)`, never empty.
    In(Vec<Value>),
    /// `EXISTS`: the record has the field.
    Exists,
}

/// A comparison operator.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Compare {
    /// `==`
    Eq,
    /// `!=`
    Ne,
    /// `>`
    Gt,
    /// `>=`
    Ge,
    /// `<`
    Lt,
    /// `<=`
    Le,
}

/// A value written in a search.
#[derive(Debug, Clone)]
pub enum Value {
    /// A number, or a duration in milliseconds. Always finite, never `-0`.
    Number(f64),
    /// Text written in double quotes.
    Text(String),
    /// `true` or `false`.
    Bool(bool),
    /// A time compared with `@ts`, in milliseconds since 1970 (UTC).
    Time(i64),
}

impl Compare {
    /// The operator as written, such as `>=`.
    pub fn as_str(self) -> &'static str {
        match self {
            Compare::Eq => "==",
            Compare::Ne => "!=",
            Compare::Gt => ">",
            Compare::Ge => ">=",
            Compare::Lt => "<",
            Compare::Le => "<=",
        }
    }
}

/// Words with a meaning of their own, which a plain field name can't be.
pub const KEYWORDS: [&str; 7] = ["AND", "OR", "NOT", "CONTAINS", "ICONTAINS", "IN", "EXISTS"];

/// Whether `word` is a keyword, in any case.
pub fn is_keyword(word: &str) -> bool {
    KEYWORDS.iter().any(|k| word.eq_ignore_ascii_case(k))
}

/// Whether `c` may appear in a field name written without backticks.
pub fn is_name_char(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '-' | '@' | '$')
}

/// Whether a field called `name` can be written without backticks: name
/// characters only, and not a keyword or `@ts`.
fn is_plain_name(name: &str) -> bool {
    !name.is_empty() && name.chars().all(is_name_char) && !is_keyword(name) && name != "@ts"
}

impl fmt::Display for FieldRef {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            FieldRef::Timestamp => f.write_str("@ts"),
            FieldRef::Name(name) if is_plain_name(name) => f.write_str(name),
            FieldRef::Name(name) => write!(f, "`{name}`"),
            FieldRef::Path(parts) => f.write_str(&parts.join(".")),
        }
    }
}

/// Writes `text` in double quotes. `"` is escaped, and so is a `\` that
/// comes before `"`, another `\` or the end; other backslashes are left
/// alone, as the reader leaves them, so patterns stay readable.
fn write_quoted(f: &mut fmt::Formatter<'_>, text: &str) -> fmt::Result {
    f.write_str("\"")?;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '"' => f.write_str("\\\"")?,
            '\\' if matches!(chars.peek(), None | Some('"' | '\\')) => f.write_str("\\\\")?,
            c => write!(f, "{c}")?,
        }
    }
    f.write_str("\"")
}

impl fmt::Display for Value {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            // Whole numbers below 2^53 print exactly as integers; the rest use
            // Rust's shortest round-trip form, which may have an exponent.
            Value::Number(n) if n.fract() == 0.0 && n.abs() < 9.0e15 => write!(f, "{}", *n as i64),
            Value::Number(n) => write!(f, "{n:?}"),
            Value::Text(text) => write_quoted(f, text),
            Value::Bool(b) => write!(f, "{b}"),
            Value::Time(ms) => write!(f, "\"{}\"", crate::time::format_timestamp(*ms)),
        }
    }
}

impl fmt::Display for Test {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let field = &self.field;
        match &self.check {
            Check::Compare(op, value) => write!(f, "{field} {} {value}", op.as_str()),
            Check::Contains { text, ignore_case } => {
                let word = if *ignore_case {
                    "ICONTAINS"
                } else {
                    "CONTAINS"
                };
                write!(f, "{field} {word} ")?;
                write_quoted(f, text)
            }
            Check::Matches { pattern, negated } => {
                write!(f, "{field} {} ", if *negated { "!~" } else { "=~" })?;
                write_quoted(f, pattern)
            }
            Check::In(values) => {
                write!(f, "{field} IN (")?;
                for (i, value) in values.iter().enumerate() {
                    if i > 0 {
                        f.write_str(", ")?;
                    }
                    write!(f, "{value}")?;
                }
                f.write_str(")")
            }
            Check::Exists => write!(f, "{field} EXISTS"),
        }
    }
}

impl fmt::Display for Expr {
    /// Brackets only where they're needed: around an OR inside an AND, and
    /// around anything but a single condition after NOT.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Expr::And(parts) => {
                for (i, part) in parts.iter().enumerate() {
                    if i > 0 {
                        f.write_str(" AND ")?;
                    }
                    match part {
                        Expr::Or(_) => write!(f, "({part})")?,
                        _ => write!(f, "{part}")?,
                    }
                }
                Ok(())
            }
            Expr::Or(parts) => {
                for (i, part) in parts.iter().enumerate() {
                    if i > 0 {
                        f.write_str(" OR ")?;
                    }
                    write!(f, "{part}")?;
                }
                Ok(())
            }
            Expr::Not(inner) => match inner.as_ref() {
                Expr::Test(_) | Expr::Text { .. } | Expr::Not(_) => write!(f, "NOT {inner}"),
                _ => write!(f, "NOT ({inner})"),
            },
            Expr::Test(test) => write!(f, "{test}"),
            Expr::Text { text, .. } => write_quoted(f, text),
        }
    }
}
