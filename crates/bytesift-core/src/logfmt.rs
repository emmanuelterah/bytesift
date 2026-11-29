//! Walking the `key=value` pairs of a logfmt record.
//!
//! Follows the grammar of the Go logfmt decoders: a key is a run of bytes above
//! space other than `=` and `"`; a value is such a run or a quoted string with
//! backslash escapes; `key=` has an empty value and a lone `key` is a flag.
//! Anything else between pairs is skipped. Only an unclosed quote is an error.

use crate::fields::{quoted_end, Field, FieldError, Key, Kind, Name, Problem, Value};

/// The pairs of one logfmt record, in order. After an error, nothing more.
#[derive(Debug, Clone)]
pub struct LogfmtFields<'a> {
    buf: &'a [u8],
    pos: usize,
    done: bool,
}

impl<'a> LogfmtFields<'a> {
    /// Pairs of `record`.
    pub fn new(record: &'a [u8]) -> Self {
        Self {
            buf: record,
            pos: 0,
            done: false,
        }
    }

    /// Moves past a run of key bytes and returns it.
    fn take_ident(&mut self) -> &'a [u8] {
        let start = self.pos;
        while self.buf.get(self.pos).is_some_and(|&b| is_ident(b)) {
            self.pos += 1;
        }
        self.buf.get(start..self.pos).unwrap_or_default()
    }
}

/// Bytes allowed in a key or an unquoted value.
fn is_ident(byte: u8) -> bool {
    byte > b' ' && byte != b'=' && byte != b'"'
}

impl<'a> Iterator for LogfmtFields<'a> {
    type Item = Result<Field<'a>, FieldError>;

    /// The next pair, or the error that ends the walk.
    fn next(&mut self) -> Option<Self::Item> {
        if self.done {
            return None;
        }
        while self.buf.get(self.pos).is_some_and(|&b| !is_ident(b)) {
            self.pos += 1;
        }
        let key = self.take_ident();
        if key.is_empty() {
            self.done = true;
            return None;
        }
        let key = Key::Name(Name::new(key, false));
        if self.buf.get(self.pos) != Some(&b'=') {
            let value = Value {
                raw: b"",
                kind: Kind::Flag,
            };
            return Some(Ok(Field { key, value }));
        }
        self.pos += 1;
        let value = if self.buf.get(self.pos) == Some(&b'"') {
            let Some((end, escaped)) = quoted_end(self.buf, self.pos) else {
                self.done = true;
                return Some(Err(FieldError {
                    at: self.pos,
                    problem: Problem::UnclosedQuote,
                }));
            };
            let raw = self.buf.get(self.pos + 1..end - 1).unwrap_or_default();
            self.pos = end;
            Value {
                raw,
                kind: if escaped { Kind::Escaped } else { Kind::Quoted },
            }
        } else {
            Value {
                raw: self.take_ident(),
                kind: Kind::Bare,
            }
        };
        Some(Ok(Field { key, value }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn walk(line: &str) -> Vec<(String, Kind, String)> {
        LogfmtFields::new(line.as_bytes())
            .map(|f| {
                let f = f.unwrap();
                let Key::Name(name) = f.key else {
                    panic!("logfmt keys are names")
                };
                (
                    name.text().into_owned(),
                    f.value.kind,
                    f.value.text().into_owned(),
                )
            })
            .collect()
    }

    #[test]
    fn reads_the_grammar() {
        let got =
            walk(r#"ts=2026-11-28T08:00:00Z level=info msg="said \"hi\"\n" empty= debug x=1"#);
        let want = [
            ("ts", Kind::Bare, "2026-11-28T08:00:00Z"),
            ("level", Kind::Bare, "info"),
            ("msg", Kind::Escaped, "said \"hi\"\n"),
            ("empty", Kind::Bare, ""),
            ("debug", Kind::Flag, "true"),
            ("x", Kind::Bare, "1"),
        ];
        let want: Vec<_> = want
            .iter()
            .map(|(k, kind, v)| (k.to_string(), *kind, v.to_string()))
            .collect();
        assert_eq!(got, want);
    }

    #[test]
    fn skips_garbage_between_pairs() {
        let got = walk(r#"  =junk "stray a=1   b=2=3 "#);
        let names: Vec<_> = got.iter().map(|(k, _, v)| format!("{k}={v}")).collect();
        assert_eq!(names, ["junk=true", "stray=true", "a=1", "b=2", "3=true"]);
    }

    #[test]
    fn an_unclosed_quote_ends_the_walk() {
        let fields: Vec<_> = LogfmtFields::new(br#"a=1 msg="open b=2"#).collect();
        assert!(fields[0].is_ok());
        assert_eq!(
            fields[1].as_ref().unwrap_err().problem,
            Problem::UnclosedQuote
        );
        assert_eq!(fields.len(), 2);
    }

    #[test]
    fn empty_and_blank_records_have_no_pairs() {
        assert!(walk("").is_empty());
        assert!(walk("   \t ").is_empty());
    }
}
