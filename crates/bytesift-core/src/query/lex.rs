//! Splitting search text into tokens.

use super::ast::{Compare, Span};
use super::error::{Problem, QueryError};

/// One piece of a search.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum Token<'a> {
    Open,
    Close,
    Comma,
    Compare(Compare),
    Match,
    NotMatch,
    /// Text in double quotes, escapes undone.
    Quoted(String),
    /// A field name in backticks, without them.
    Backticked(&'a str),
    /// A run of anything else: a keyword, field name, number, duration or word.
    Bare(&'a str),
}

/// Characters that end a bare word.
fn ends_word(c: char) -> bool {
    c.is_whitespace()
        || c.is_control()
        || matches!(c, '(' | ')' | '"' | '`' | ',' | '=' | '!' | '<' | '>')
}

/// Splits `text` into tokens and their spans.
///
/// Inside double quotes, `\"` is a quote and `\\` a backslash; any other
/// backslash stays as written, so regular expressions such as `"\d+\.json"`
/// need no doubling.
pub(super) fn tokens(text: &str) -> Result<Vec<(Token<'_>, Span)>, QueryError> {
    let mut out = Vec::new();
    let mut chars = text.char_indices().peekable();
    while let Some((start, c)) = chars.next() {
        let simple = |token, len: usize| Ok((token, start..start + len));
        let next_is = |chars: &mut std::iter::Peekable<std::str::CharIndices<'_>>, want| {
            chars.next_if(|&(_, c)| c == want).is_some()
        };
        let item = match c {
            c if c.is_whitespace() => continue,
            '(' => simple(Token::Open, 1),
            ')' => simple(Token::Close, 1),
            ',' => simple(Token::Comma, 1),
            '=' if next_is(&mut chars, '=') => simple(Token::Compare(Compare::Eq), 2),
            '=' if next_is(&mut chars, '~') => simple(Token::Match, 2),
            '=' => Err(error(Problem::SingleEquals, start..start + 1)),
            '!' if next_is(&mut chars, '=') => simple(Token::Compare(Compare::Ne), 2),
            '!' if next_is(&mut chars, '~') => simple(Token::NotMatch, 2),
            '!' => Err(error(Problem::LoneBang, start..start + 1)),
            '>' if next_is(&mut chars, '=') => simple(Token::Compare(Compare::Ge), 2),
            '>' => simple(Token::Compare(Compare::Gt), 1),
            '<' if next_is(&mut chars, '=') => simple(Token::Compare(Compare::Le), 2),
            '<' => simple(Token::Compare(Compare::Lt), 1),
            '"' => quoted(start, &mut chars),
            '`' => match chars.find(|&(_, c)| c == '`') {
                Some((end, _)) if end == start + 1 => {
                    Err(error(Problem::EmptyBackticks, start..end + 1))
                }
                Some((end, _)) => Ok((Token::Backticked(&text[start + 1..end]), start..end + 1)),
                None => Err(error(Problem::UnclosedBackticks, start..start + 1)),
            },
            c if c.is_control() => Err(error(
                Problem::UnexpectedChar(c),
                start..start + c.len_utf8(),
            )),
            _ => {
                let mut end = start + c.len_utf8();
                while let Some((at, c)) = chars.next_if(|&(_, c)| !ends_word(c)) {
                    end = at + c.len_utf8();
                }
                Ok((Token::Bare(&text[start..end]), start..end))
            }
        };
        out.push(item?);
    }
    Ok(out)
}

/// Reads text in double quotes whose opening quote is at `start`.
fn quoted<'a>(
    start: usize,
    chars: &mut std::iter::Peekable<std::str::CharIndices<'a>>,
) -> Result<(Token<'a>, Span), QueryError> {
    let mut value = String::new();
    while let Some((at, c)) = chars.next() {
        match c {
            '"' => return Ok((Token::Quoted(value), start..at + 1)),
            '\\' => match chars.next_if(|&(_, c)| c == '"' || c == '\\') {
                Some((_, escaped)) => value.push(escaped),
                None => value.push('\\'),
            },
            c => value.push(c),
        }
    }
    Err(error(Problem::UnclosedText, start..start + 1))
}

fn error(problem: Problem, span: Span) -> QueryError {
    QueryError { problem, span }
}
