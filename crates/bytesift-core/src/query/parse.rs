//! Reading a search's tokens into a tree, by recursive descent over the
//! grammar in `docs/ARCHITECTURE.md`.

use super::ast::{is_keyword, is_name_char, Check, Expr, FieldRef, Span, Test, Value};
use super::error::{Problem, QueryError};
use super::lex::{tokens, Token};
use super::{MAX_CONDITIONS, MAX_DEPTH};
use crate::time::parse_timestamp;

/// Reads `text` into a tree, or `None` if it is blank. Limits on depth and
/// size apply; the length limit is the caller's.
pub(super) fn parse(text: &str) -> Result<Option<Expr>, QueryError> {
    let tokens = tokens(text)?;
    if tokens.is_empty() {
        return Ok(None);
    }
    let mut parser = Parser {
        tokens,
        at: 0,
        end: text.len(),
        depth: 0,
        conditions: 0,
    };
    let expr = parser.or()?;
    match parser.peek() {
        None => Ok(Some(expr)),
        Some(_) => Err(parser.error(Problem::UnopenedBracket)),
    }
}

struct Parser<'a> {
    tokens: Vec<(Token<'a>, Span)>,
    at: usize,
    /// The text's length, where errors about a missing end point.
    end: usize,
    /// Brackets and NOTs currently open.
    depth: usize,
    /// Conditions, texts and listed values so far.
    conditions: usize,
}

/// The case-insensitive keyword `word`, if `token` is it.
fn keyword<'a>(token: Option<&Token<'a>>, word: &str) -> bool {
    matches!(token, Some(Token::Bare(w)) if w.eq_ignore_ascii_case(word))
}

/// Whether `token` can start a condition on the field before it.
fn starts_check(token: Option<&Token<'_>>) -> bool {
    match token {
        Some(Token::Compare(_) | Token::Match | Token::NotMatch) => true,
        Some(Token::Bare(w)) => ["CONTAINS", "ICONTAINS", "IN", "EXISTS"]
            .iter()
            .any(|k| w.eq_ignore_ascii_case(k)),
        _ => false,
    }
}

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<&Token<'a>> {
        self.tokens.get(self.at).map(|(t, _)| t)
    }

    fn peek_at(&self, ahead: usize) -> Option<&Token<'a>> {
        self.tokens.get(self.at + ahead).map(|(t, _)| t)
    }

    /// The current token's span, or the empty span at the end of the text.
    fn span(&self) -> Span {
        self.tokens
            .get(self.at)
            .map_or(self.end..self.end, |(_, s)| s.clone())
    }

    fn bump(&mut self) -> Option<(Token<'a>, Span)> {
        let item = self.tokens.get(self.at).cloned();
        self.at += 1;
        item
    }

    fn error(&self, problem: Problem) -> QueryError {
        QueryError {
            problem,
            span: self.span(),
        }
    }

    /// Counts one more condition or value, failing past the limit.
    fn count(&mut self) -> Result<(), QueryError> {
        self.conditions += 1;
        if self.conditions > MAX_CONDITIONS {
            return Err(self.error(Problem::TooManyConditions {
                max: MAX_CONDITIONS,
            }));
        }
        Ok(())
    }

    /// Opens one more level of nesting at the current token.
    fn enter(&mut self) -> Result<(), QueryError> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return Err(self.error(Problem::TooDeep {
                max_depth: MAX_DEPTH,
            }));
        }
        Ok(())
    }

    /// Whether the current token can't start a condition: the end, `)`, AND or OR.
    fn at_boundary(&self) -> bool {
        let token = self.peek();
        matches!(token, None | Some(Token::Close)) || keyword(token, "AND") || keyword(token, "OR")
    }

    /// Fails with `NothingAfter(word)` at `span` if no condition follows.
    fn expect_condition(&self, word: &'static str, span: Span) -> Result<(), QueryError> {
        if self.at_boundary() {
            return Err(QueryError {
                problem: Problem::NothingAfter(word),
                span,
            });
        }
        Ok(())
    }

    fn or(&mut self) -> Result<Expr, QueryError> {
        let mut parts = vec![self.and()?];
        while keyword(self.peek(), "OR") {
            let span = self.span();
            self.bump();
            self.expect_condition("OR", span)?;
            parts.push(self.and()?);
        }
        Ok(if parts.len() == 1 {
            parts.remove(0)
        } else {
            Expr::Or(parts)
        })
    }

    /// Conditions joined by AND, or simply written side by side.
    fn and(&mut self) -> Result<Expr, QueryError> {
        let mut parts = vec![self.not()?];
        loop {
            if keyword(self.peek(), "AND") {
                let span = self.span();
                self.bump();
                self.expect_condition("AND", span)?;
            } else if self.at_boundary() {
                break;
            }
            parts.push(self.not()?);
        }
        Ok(if parts.len() == 1 {
            parts.remove(0)
        } else {
            Expr::And(parts)
        })
    }

    fn not(&mut self) -> Result<Expr, QueryError> {
        if !keyword(self.peek(), "NOT") {
            return self.atom();
        }
        let span = self.span();
        self.enter()?;
        self.bump();
        self.expect_condition("NOT", span)?;
        let inner = self.not()?;
        self.depth -= 1;
        Ok(Expr::Not(Box::new(inner)))
    }

    fn atom(&mut self) -> Result<Expr, QueryError> {
        let span = self.span();
        let Some(token) = self.peek().cloned() else {
            return Err(self.error(Problem::OperatorWithoutField));
        };
        match token {
            Token::Open => self.brackets(span),
            Token::Close => Err(self.error(Problem::UnopenedBracket)),
            Token::Comma => Err(self.error(Problem::CommaOutsideList)),
            Token::Compare(_) | Token::Match | Token::NotMatch => {
                Err(self.error(Problem::OperatorWithoutField))
            }
            Token::Quoted(_) if starts_check(self.peek_at(1)) => {
                Err(self.error(Problem::QuotedFieldName))
            }
            Token::Quoted(text) if text.is_empty() => Err(self.error(Problem::EmptyText)),
            Token::Quoted(text) => {
                self.count()?;
                self.bump();
                Ok(Expr::Text { text, span })
            }
            Token::Backticked(name) => {
                if !starts_check(self.peek_at(1)) {
                    return Err(self.error(Problem::BackticksWithoutCondition));
                }
                self.bump();
                self.test(FieldRef::Name(name.to_string()), span)
            }
            Token::Bare(word) => self.bare(word, span),
        }
    }

    fn brackets(&mut self, open: Span) -> Result<Expr, QueryError> {
        self.enter()?;
        self.bump();
        if matches!(self.peek(), Some(Token::Close)) {
            let close = self.span();
            return Err(QueryError {
                problem: Problem::EmptyBrackets,
                span: open.start..close.end,
            });
        }
        let inner = self.or()?;
        if !matches!(self.peek(), Some(Token::Close)) {
            return Err(QueryError {
                problem: Problem::UnclosedBracket,
                span: open,
            });
        }
        self.bump();
        self.depth -= 1;
        Ok(inner)
    }

    /// A bare word where a condition starts: a field before its check, or a
    /// word to search for.
    fn bare(&mut self, word: &'a str, span: Span) -> Result<Expr, QueryError> {
        for k in ["AND", "OR"] {
            if word.eq_ignore_ascii_case(k) {
                return Err(self.error(Problem::NothingBefore(k)));
            }
        }
        for k in ["CONTAINS", "ICONTAINS", "IN", "EXISTS"] {
            if word.eq_ignore_ascii_case(k) {
                return Err(self.error(Problem::KeywordWithoutField(k)));
            }
        }
        if starts_check(self.peek_at(1)) {
            self.bump();
            return self.test(field_ref(word, span.clone())?, span);
        }
        if keyword(self.peek_at(1), "NOT") && starts_check(self.peek_at(2)) {
            self.bump();
            return Err(self.error(Problem::NotAfterField));
        }
        self.count()?;
        self.bump();
        Ok(Expr::Text {
            text: word.to_string(),
            span,
        })
    }

    /// The check after `field`, whose name started at `start`.
    fn test(&mut self, field: FieldRef, start: Span) -> Result<Expr, QueryError> {
        self.count()?;
        let (token, op_span) = self.bump().unwrap_or((Token::Close, self.end..self.end));
        let is_time = field == FieldRef::Timestamp;
        let check = match token {
            Token::Compare(op) => Check::Compare(op, self.value(op.as_str(), &op_span, is_time)?),
            Token::Match | Token::NotMatch => {
                let negated = token == Token::NotMatch;
                let word = if negated { "!~" } else { "=~" };
                if is_time {
                    return Err(QueryError {
                        problem: Problem::TimeNeedsComparison(word),
                        span: op_span,
                    });
                }
                Check::Matches {
                    pattern: self.text_after(word, &op_span, true)?,
                    negated,
                }
            }
            Token::Bare(w) if w.eq_ignore_ascii_case("EXISTS") => Check::Exists,
            Token::Bare(w) if w.eq_ignore_ascii_case("IN") => {
                Check::In(self.list(&op_span, is_time)?)
            }
            Token::Bare(w) => {
                let ignore_case = w.eq_ignore_ascii_case("ICONTAINS");
                let word = if ignore_case { "ICONTAINS" } else { "CONTAINS" };
                if is_time {
                    return Err(QueryError {
                        problem: Problem::TimeNeedsComparison(word),
                        span: op_span,
                    });
                }
                Check::Contains {
                    text: self.text_after(word, &op_span, false)?,
                    ignore_case,
                }
            }
            _ => {
                return Err(QueryError {
                    problem: Problem::MissingValue("this"),
                    span: op_span,
                })
            }
        };
        let end = self
            .tokens
            .get(self.at.wrapping_sub(1))
            .map_or(start.end, |(_, s)| s.end);
        Ok(Expr::Test(Test {
            field,
            check,
            span: start.start..end,
        }))
    }

    /// Text in double quotes after `word`, which may be empty if `allow_empty`.
    fn text_after(
        &mut self,
        word: &'static str,
        at: &Span,
        allow_empty: bool,
    ) -> Result<String, QueryError> {
        match self.peek().cloned() {
            Some(Token::Quoted(text)) if text.is_empty() && !allow_empty => {
                Err(self.error(Problem::EmptyText))
            }
            Some(Token::Quoted(text)) => {
                self.bump();
                Ok(text)
            }
            Some(_) => Err(self.error(Problem::NeedsText(word))),
            None => Err(QueryError {
                problem: Problem::NeedsText(word),
                span: at.clone(),
            }),
        }
    }

    /// `( value, … )` after IN.
    fn list(&mut self, in_span: &Span, is_time: bool) -> Result<Vec<Value>, QueryError> {
        if !matches!(self.peek(), Some(Token::Open)) {
            return Err(QueryError {
                problem: Problem::InNeedsBrackets,
                span: in_span.clone(),
            });
        }
        let open = self.span();
        self.bump();
        if matches!(self.peek(), Some(Token::Close)) {
            let close = self.span();
            return Err(QueryError {
                problem: Problem::EmptyList,
                span: open.start..close.end,
            });
        }
        let mut values = Vec::new();
        let mut after = in_span.clone();
        loop {
            self.count()?;
            values.push(self.value("IN", &after, is_time)?);
            match self.peek() {
                Some(Token::Comma) => {
                    after = self.span();
                    self.bump();
                    if matches!(self.peek(), None | Some(Token::Close)) {
                        return Err(QueryError {
                            problem: Problem::MissingListValue,
                            span: after,
                        });
                    }
                }
                Some(Token::Close) => {
                    self.bump();
                    return Ok(values);
                }
                None => {
                    return Err(QueryError {
                        problem: Problem::UnclosedList,
                        span: open,
                    })
                }
                Some(_) => return Err(self.error(Problem::MissingComma)),
            }
        }
    }

    /// One value after `after` (an operator, IN or a comma, at `after_span`):
    /// a time if `is_time`, otherwise a number, duration, true, false or text.
    fn value(
        &mut self,
        after: &'static str,
        after_span: &Span,
        is_time: bool,
    ) -> Result<Value, QueryError> {
        let span = self.span();
        let missing = || QueryError {
            problem: Problem::MissingValue(after),
            span: after_span.clone(),
        };
        let value = match self.peek().cloned() {
            None => return Err(missing()),
            Some(Token::Quoted(text)) if is_time => time_value(&text, span)?,
            Some(Token::Bare(word)) if is_time && !is_keyword(word) => time_value(word, span)?,
            Some(Token::Quoted(text)) => Value::Text(text),
            Some(Token::Bare(word)) if !is_keyword(word) => bare_value(word, span)?,
            Some(_) => {
                return Err(QueryError {
                    problem: Problem::MissingValue(after),
                    span,
                })
            }
        };
        self.bump();
        Ok(value)
    }
}

/// The field a bare `word` names: `@ts`, a plain name, or a dotted path.
fn field_ref(word: &str, span: Span) -> Result<FieldRef, QueryError> {
    if word == "@ts" {
        return Ok(FieldRef::Timestamp);
    }
    let mut at = span.start;
    let mut parts = Vec::new();
    for part in word.split('.') {
        let part_span = at..at + part.len();
        if part.is_empty() {
            let span = at.saturating_sub(1).max(span.start)..(at + 1).min(span.end);
            return Err(QueryError {
                problem: Problem::EmptyNamePart,
                span,
            });
        }
        if !part.chars().all(is_name_char) {
            return Err(QueryError {
                problem: Problem::BadFieldName,
                span: part_span,
            });
        }
        parts.push(part.to_string());
        at += part.len() + 1;
    }
    Ok(match parts.len() {
        1 => FieldRef::Name(parts.remove(0)),
        _ => FieldRef::Path(parts),
    })
}

/// A time for `@ts`, in any form [`parse_timestamp`] reads.
fn time_value(text: &str, span: Span) -> Result<Value, QueryError> {
    match parse_timestamp(text.as_bytes()) {
        Some(ms) => Ok(Value::Time(ms)),
        None => Err(QueryError {
            problem: Problem::NotATime,
            span,
        }),
    }
}

/// A number, duration (as milliseconds), `true` or `false`, written bare.
fn bare_value(word: &str, span: Span) -> Result<Value, QueryError> {
    if word.eq_ignore_ascii_case("true") || word.eq_ignore_ascii_case("false") {
        return Ok(Value::Bool(word.eq_ignore_ascii_case("true")));
    }
    let len = number_len(word);
    if len == 0 {
        return Err(QueryError {
            problem: Problem::NeedsQuotes,
            span,
        });
    }
    let (number, unit) = word.split_at(len);
    let scale = match unit {
        "" => 1.0,
        "ms" => 1.0,
        "s" => 1_000.0,
        "m" => 60_000.0,
        "h" => 3_600_000.0,
        u if u.bytes().all(|b| b.is_ascii_alphabetic()) => {
            let problem = Problem::BadUnit(u.to_string());
            return Err(QueryError {
                problem,
                span: span.start + len..span.end,
            });
        }
        _ => {
            return Err(QueryError {
                problem: Problem::BadNumber,
                span,
            })
        }
    };
    let value = number.parse::<f64>().map_err(|_| QueryError {
        problem: Problem::BadNumber,
        span: span.clone(),
    })? * scale;
    if !value.is_finite() {
        return Err(QueryError {
            problem: Problem::NumberTooLarge,
            span,
        });
    }
    // -0 and 0 compare equal; keeping one spelling keeps the standard form unique.
    Ok(Value::Number(if value == 0.0 { 0.0 } else { value }))
}

/// How many leading bytes of `word` form a number: `-`, digits, an optional
/// fraction and an optional exponent. 0 if it doesn't start with one.
fn number_len(word: &str) -> usize {
    let b = word.as_bytes();
    let digits = |from: usize| {
        b[from.min(b.len())..]
            .iter()
            .take_while(|c| c.is_ascii_digit())
            .count()
    };
    let mut at = usize::from(b.first() == Some(&b'-'));
    let whole = digits(at);
    if whole == 0 {
        return 0;
    }
    at += whole;
    if b.get(at) == Some(&b'.') && digits(at + 1) > 0 {
        at += 1 + digits(at + 1);
    }
    if matches!(b.get(at), Some(b'e' | b'E')) {
        let sign = usize::from(matches!(b.get(at + 1), Some(b'+' | b'-')));
        let exponent = digits(at + 1 + sign);
        if exponent > 0 {
            at += 1 + sign + exponent;
        }
    }
    at
}
