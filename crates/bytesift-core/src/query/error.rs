//! Why a search couldn't be read, in words for the person who typed it.

use super::ast::Span;
use std::fmt;

/// A mistake in a search, and the part of the text it is about.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueryError {
    /// What is wrong.
    pub problem: Problem,
    /// Byte offsets into the search, on character boundaries. Empty only at
    /// the very end of the text.
    pub span: Span,
}

/// Every mistake the reader can find.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Problem {
    /// Longer than the limit; the span is the part past it.
    TooLong {
        /// The limit.
        max_bytes: usize,
    },
    /// Brackets and NOTs nested past the limit.
    TooDeep {
        /// The limit.
        max_depth: usize,
    },
    /// More conditions and values than the limit.
    TooManyConditions {
        /// The limit.
        max: usize,
    },
    /// A `"` with no `"` to end it.
    UnclosedText,
    /// A `` ` `` with no `` ` `` to end it.
    UnclosedBackticks,
    /// ``` `` ```.
    EmptyBackticks,
    /// `""`, which would match everything.
    EmptyText,
    /// `=` instead of `==`.
    SingleEquals,
    /// `!` not followed by `=` or `~`.
    LoneBang,
    /// A control character outside quotes.
    UnexpectedChar(char),
    /// A comma outside `IN (…)`.
    CommaOutsideList,
    /// A `(` with no `)`.
    UnclosedBracket,
    /// A `)` with no `(`.
    UnopenedBracket,
    /// `()`.
    EmptyBrackets,
    /// AND or OR with nothing before it.
    NothingBefore(&'static str),
    /// AND, OR or NOT with nothing after it.
    NothingAfter(&'static str),
    /// CONTAINS, ICONTAINS, IN or EXISTS where a condition should start.
    KeywordWithoutField(&'static str),
    /// An operator, or the end of the search, where a condition should start.
    OperatorWithoutField,
    /// A field name in double quotes, followed by an operator.
    QuotedFieldName,
    /// A name in backticks with no condition after it.
    BackticksWithoutCondition,
    /// `field NOT IN …` and similar.
    NotAfterField,
    /// A bare field name with characters only allowed in backticks.
    BadFieldName,
    /// A dotted name with nothing between two dots, or at either end.
    EmptyNamePart,
    /// An operator or keyword with no value, or the wrong kind of token, after it.
    MissingValue(&'static str),
    /// A bare word where a value should be.
    NeedsQuotes,
    /// A number followed by letters that aren't a duration unit.
    BadUnit(String),
    /// Starts like a number but isn't one.
    BadNumber,
    /// Beyond what a 64-bit float holds.
    NumberTooLarge,
    /// CONTAINS, ICONTAINS, `=~` or `!~` without text in double quotes.
    NeedsText(&'static str),
    /// IN not followed by `(`.
    InNeedsBrackets,
    /// `IN ()`.
    EmptyList,
    /// A comma with no value after it.
    MissingListValue,
    /// `IN (…` with no `)`.
    UnclosedList,
    /// Two values in a list with no comma between them.
    MissingComma,
    /// A value for `@ts` that isn't a readable time.
    NotATime,
    /// `@ts` with an operator that only works on text.
    TimeNeedsComparison(&'static str),
    /// `@ts` in a file with no timestamp field.
    NoTimestamp,
    /// Something other than one field name where only a field can go, as
    /// when choosing a field to count.
    NotOneField,
    /// A regular expression that can't be read, and why.
    BadPattern(String),
    /// A regular expression that would compile to more than its memory limit.
    PatternTooBig,
    /// More regular expressions than one search may have.
    TooManyPatterns {
        /// The limit.
        max: usize,
    },
}

impl fmt::Display for Problem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Problem::TooLong { max_bytes } => {
                write!(f, "a search can be at most {} KB long", max_bytes / 1024)
            }
            Problem::TooDeep { max_depth } => {
                write!(f, "brackets and NOT can only be nested {max_depth} deep")
            }
            Problem::TooManyConditions { max } => {
                write!(f, "a search can have at most {max} conditions and values")
            }
            Problem::UnclosedText => f.write_str("this text is never closed; add a \" at its end"),
            Problem::UnclosedBackticks => {
                f.write_str("this field name is never closed; add a ` at its end")
            }
            Problem::EmptyBackticks => f.write_str("there's no field name between the backticks"),
            Problem::EmptyText => f.write_str("empty text matches every record; remove it"),
            Problem::SingleEquals => f.write_str("use == to compare"),
            Problem::LoneBang => {
                f.write_str("! only works as != or !~; to search for it, put the text in quotes")
            }
            Problem::UnexpectedChar(c) if c.is_control() => {
                write!(f, "unexpected character U+{:04X}", u32::from(*c))
            }
            Problem::UnexpectedChar(c) => write!(f, "unexpected character {c}"),
            Problem::CommaOutsideList => {
                f.write_str("commas only separate values in IN (…); to search for one, quote it")
            }
            Problem::UnclosedBracket => f.write_str("this bracket is never closed"),
            Problem::UnopenedBracket => f.write_str("this bracket has no ( to match it"),
            Problem::EmptyBrackets => f.write_str("there's no condition inside these brackets"),
            Problem::NothingBefore(word) => write!(f, "{word} needs a condition before it"),
            Problem::NothingAfter(word) => write!(f, "{word} needs a condition after it"),
            Problem::KeywordWithoutField(word) => write!(
                f,
                "{word} needs a field name before it; to search for the word, put it in quotes"
            ),
            Problem::OperatorWithoutField => f.write_str("this needs a field name before it"),
            Problem::QuotedFieldName => {
                f.write_str("field names go in backticks, not double quotes: `like this`")
            }
            Problem::BackticksWithoutCondition => {
                f.write_str("a name in backticks needs a condition after it, like `name` EXISTS")
            }
            Problem::NotAfterField => f.write_str("put NOT before the field: NOT field …"),
            Problem::BadFieldName => f.write_str(
                "field names can only use letters, digits, _, -, @ and $; \
                 put other names in backticks",
            ),
            Problem::EmptyNamePart => f.write_str("a field name can't have an empty part"),
            Problem::MissingValue(after) => write!(f, "{after} needs a value after it"),
            Problem::NeedsQuotes => f.write_str("text goes in double quotes"),
            Problem::BadUnit(unit) => {
                write!(f, "{unit} isn't a unit; durations use ms, s, m or h")
            }
            Problem::BadNumber => {
                f.write_str("this isn't a number; if it's text, put it in double quotes")
            }
            Problem::NumberTooLarge => f.write_str("this number is too large"),
            Problem::NeedsText(after) => write!(f, "{after} needs text in double quotes after it"),
            Problem::InNeedsBrackets => f.write_str(
                "IN needs values in brackets, like IN (500, 502); \
                 to search for the word, put it in quotes",
            ),
            Problem::EmptyList => f.write_str("IN needs at least one value"),
            Problem::MissingListValue => f.write_str("there's no value after this comma"),
            Problem::UnclosedList => f.write_str("this list is never closed; add a )"),
            Problem::MissingComma => f.write_str("values in a list are separated by commas"),
            Problem::NotATime => f.write_str(
                "this isn't a time bytesift can read; write it like \"2026-11-28T14:30:00Z\"",
            ),
            Problem::TimeNeedsComparison(op) => {
                write!(
                    f,
                    "@ts can't use {op}; compare it with a time, such as @ts >= \"…\""
                )
            }
            Problem::NoTimestamp => f.write_str("this file has no timestamp field for @ts"),
            Problem::NotOneField => {
                f.write_str("name one field here, such as service or http.status")
            }
            Problem::BadPattern(reason) => {
                write!(f, "this regular expression isn't valid: {reason}")
            }
            Problem::PatternTooBig => {
                f.write_str("this regular expression is too big; try a simpler one")
            }
            Problem::TooManyPatterns { max } => {
                write!(f, "a search can have at most {max} regular expressions")
            }
        }
    }
}

impl fmt::Display for QueryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.problem)
    }
}

impl std::error::Error for QueryError {}
