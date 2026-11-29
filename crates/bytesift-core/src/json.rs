//! Walking the top-level fields of a JSON object without parsing it whole.
//!
//! Strings are scanned to their closing quote and nested objects and arrays
//! skipped by counting brackets, so a field nobody asks for costs one scan.
//! Skipped values are not checked: `{"a":[1,}` reads as one field, `a`, whose
//! raw value is malformed. Duplicate keys are all returned, in order.

use crate::fields::{quoted_end as string_end, Field, FieldError, Key, Kind, Name, Problem, Value};

/// The fields of one JSON object, in order. After an error, nothing more.
#[derive(Debug, Clone)]
pub struct JsonFields<'a> {
    buf: &'a [u8],
    pos: usize,
    state: State,
}

/// Where the walk is between fields.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Start,
    AfterValue,
    Done,
}

impl<'a> JsonFields<'a> {
    /// Fields of `object`, a JSON object possibly surrounded by whitespace.
    pub fn new(object: &'a [u8]) -> Self {
        Self {
            buf: object,
            pos: 0,
            state: State::Start,
        }
    }

    /// The byte at the current position.
    fn peek(&self) -> Option<u8> {
        self.buf.get(self.pos).copied()
    }

    /// JSON whitespace only: space, tab, line feed, carriage return.
    fn skip_whitespace(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.pos += 1;
        }
    }

    /// Ends the walk with `problem` at the current position.
    fn fail(&mut self, problem: Problem) -> Option<Result<Field<'a>, FieldError>> {
        self.state = State::Done;
        Some(Err(FieldError {
            at: self.pos,
            problem,
        }))
    }

    /// Ends the walk after `}`, failing if more than whitespace follows.
    fn finish(&mut self) -> Option<Result<Field<'a>, FieldError>> {
        self.skip_whitespace();
        if self.pos < self.buf.len() {
            return self.fail(Problem::TextAfterEnd);
        }
        self.state = State::Done;
        None
    }

    /// Reads `"key": value` starting at a key.
    fn read_field(&mut self) -> Option<Result<Field<'a>, FieldError>> {
        self.skip_whitespace();
        if self.peek() != Some(b'"') {
            return self.fail(Problem::ExpectedKey);
        }
        let Some((key_end, key_escaped)) = string_end(self.buf, self.pos) else {
            return self.fail(Problem::UnclosedQuote);
        };
        let raw_key = self.buf.get(self.pos + 1..key_end - 1).unwrap_or_default();
        self.pos = key_end;
        self.skip_whitespace();
        if self.peek() != Some(b':') {
            return self.fail(Problem::ExpectedColon);
        }
        self.pos += 1;
        self.skip_whitespace();
        let value = match self.read_value() {
            Ok(value) => value,
            Err(problem) => return self.fail(problem),
        };
        self.state = State::AfterValue;
        let key = Key::Name(Name::new(raw_key, key_escaped));
        Some(Ok(Field { key, value }))
    }

    /// Reads the value at the current position and moves past it.
    fn read_value(&mut self) -> Result<Value<'a>, Problem> {
        let start = self.pos;
        let (end, kind) = match self.peek() {
            Some(b'"') => match string_end(self.buf, start).ok_or(Problem::UnclosedQuote)? {
                (end, true) => (end, Kind::Escaped),
                (end, false) => (end, Kind::Quoted),
            },
            Some(b'{') => (
                nested_end(self.buf, start).ok_or(Problem::UnclosedBracket)?,
                Kind::Object,
            ),
            Some(b'[') => (
                nested_end(self.buf, start).ok_or(Problem::UnclosedBracket)?,
                Kind::Array,
            ),
            Some(b't') => (literal_end(self.buf, start, b"true")?, Kind::Bool),
            Some(b'f') => (literal_end(self.buf, start, b"false")?, Kind::Bool),
            Some(b'n') => (literal_end(self.buf, start, b"null")?, Kind::Null),
            Some(b'-' | b'0'..=b'9') => (number_end(self.buf, start), Kind::Number),
            _ => return Err(Problem::BadValue),
        };
        self.pos = end;
        let raw = match kind {
            Kind::Escaped | Kind::Quoted => self.buf.get(start + 1..end - 1),
            _ => self.buf.get(start..end),
        };
        Ok(Value {
            raw: raw.unwrap_or_default(),
            kind,
        })
    }
}

impl<'a> Iterator for JsonFields<'a> {
    type Item = Result<Field<'a>, FieldError>;

    /// The next field, or the error that ends the walk.
    fn next(&mut self) -> Option<Self::Item> {
        match self.state {
            State::Done => None,
            State::Start => {
                self.skip_whitespace();
                if self.peek() != Some(b'{') {
                    return self.fail(Problem::NotAnObject);
                }
                self.pos += 1;
                self.skip_whitespace();
                if self.peek() == Some(b'}') {
                    self.pos += 1;
                    return self.finish();
                }
                self.read_field()
            }
            State::AfterValue => {
                self.skip_whitespace();
                match self.peek() {
                    Some(b',') => {
                        self.pos += 1;
                        self.read_field()
                    }
                    Some(b'}') => {
                        self.pos += 1;
                        self.finish()
                    }
                    _ => self.fail(Problem::ExpectedCommaOrEnd),
                }
            }
        }
    }
}

/// The offset just past the bracket closing the one at `start`. Brackets
/// inside strings don't count.
fn nested_end(buf: &[u8], start: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut at = start;
    while let Some(&byte) = buf.get(at) {
        match byte {
            b'"' => {
                at = string_end(buf, at)?.0;
                continue;
            }
            b'{' | b'[' => depth += 1,
            b'}' | b']' => {
                depth -= 1;
                if depth == 0 {
                    return Some(at + 1);
                }
            }
            _ => {}
        }
        at += 1;
    }
    None
}

/// The offset past `literal` at `start`, which must match it exactly.
fn literal_end(buf: &[u8], start: usize, literal: &[u8]) -> Result<usize, Problem> {
    let end = start + literal.len();
    (buf.get(start..end) == Some(literal))
        .then_some(end)
        .ok_or(Problem::BadValue)
}

/// Numbers are not validated here; [`Value::number`] does that on demand.
fn number_end(buf: &[u8], start: usize) -> usize {
    let len = buf
        .get(start..)
        .unwrap_or_default()
        .iter()
        .take_while(|b| matches!(b, b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E'))
        .count();
    start + len
}

#[cfg(test)]
mod tests {
    use super::*;

    fn walk(json: &str) -> Vec<Result<(String, Kind, String), FieldError>> {
        JsonFields::new(json.as_bytes())
            .map(|f| {
                f.map(|f| {
                    let Key::Name(name) = f.key else {
                        panic!("JSON keys are names")
                    };
                    (
                        name.text().into_owned(),
                        f.value.kind,
                        f.value.text().into_owned(),
                    )
                })
            })
            .collect()
    }

    fn problem(json: &str) -> Problem {
        walk(json)
            .into_iter()
            .find_map(Result::err)
            .unwrap()
            .problem
    }

    #[test]
    fn reads_every_kind_of_value() {
        let got = walk(
            r#" { "s":"x\"y", "n":-1.5e3, "t":true, "f":false, "z":null,
                 "o":{"a":[1,"}"]}, "a":[{"b":"]"}] } "#,
        );
        let want = [
            ("s", Kind::Escaped, "x\"y"),
            ("n", Kind::Number, "-1.5e3"),
            ("t", Kind::Bool, "true"),
            ("f", Kind::Bool, "false"),
            ("z", Kind::Null, "null"),
            ("o", Kind::Object, r#"{"a":[1,"}"]}"#),
            ("a", Kind::Array, r#"[{"b":"]"}]"#),
        ];
        assert_eq!(got.len(), want.len());
        for (g, (k, kind, text)) in got.into_iter().zip(want) {
            assert_eq!(g.unwrap(), (k.to_string(), kind, text.to_string()));
        }
    }

    #[test]
    fn escaped_keys_decode_and_empty_objects_have_no_fields() {
        assert_eq!(walk(r#"{"ab":1}"#)[0].as_ref().unwrap().0, "ab");
        assert!(walk("{}").is_empty());
        assert!(walk(" { } ").is_empty());
    }

    #[test]
    fn problems_are_reported_where_they_are() {
        assert_eq!(problem("[1,2]"), Problem::NotAnObject);
        assert_eq!(problem(r#"{"a":"open}"#), Problem::UnclosedQuote);
        assert_eq!(problem(r#"{"a":{"b":1}"#), Problem::ExpectedCommaOrEnd);
        assert_eq!(problem(r#"{"a":{"b":1"#), Problem::UnclosedBracket);
        assert_eq!(problem(r#"{a:1}"#), Problem::ExpectedKey);
        assert_eq!(problem(r#"{"a" 1}"#), Problem::ExpectedColon);
        assert_eq!(problem(r#"{"a":nope}"#), Problem::BadValue);
        assert_eq!(problem(r#"{"a":1} trailing"#), Problem::TextAfterEnd);
        assert_eq!(problem(r#"{"a":1 "b":2}"#), Problem::ExpectedCommaOrEnd);
        let fields = walk(r#"{"a":1,"b":"open}"#);
        assert!(fields[0].is_ok() && fields[1].is_err() && fields.len() == 2);
    }

    #[test]
    fn nested_objects_walk_the_same_way() {
        let record = br#"{"http":{"status":502,"path":"/pay"}}"#;
        let Some(Ok(outer)) = JsonFields::new(record).next() else {
            panic!()
        };
        let inner: Vec<_> = JsonFields::new(outer.value.raw)
            .map(Result::unwrap)
            .collect();
        assert_eq!(inner[0].value.number(), Some(502.0));
    }
}
