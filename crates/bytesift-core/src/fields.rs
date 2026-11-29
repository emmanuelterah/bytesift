//! Reading the fields of one record, in any format, without copying it.
//!
//! [`record_fields`] walks a record's top-level fields in order. Values are
//! borrowed from the record and decoded only when asked
//! ([`Value::text`], [`Value::number`], [`Value::timestamp`]), so skipping a
//! field costs a scan, never an allocation.

use crate::format::Format;
use crate::{csv::CsvFields, json::JsonFields, logfmt::LogfmtFields, time};
use core::fmt;
use std::borrow::Cow;

/// One field of a record.
#[derive(Debug, Clone, PartialEq)]
pub struct Field<'a> {
    /// Its name or column.
    pub key: Key<'a>,
    /// Its value, still encoded.
    pub value: Value<'a>,
}

/// How a field is named.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Key<'a> {
    /// JSON and logfmt keys.
    Name(Name<'a>),
    /// CSV columns, from 0; names come from [`CsvHeader`](crate::csv::CsvHeader).
    Column(usize),
}

/// A key as written in the record, decoded only on request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Name<'a> {
    raw: &'a [u8],
    /// Holds backslash escapes.
    escaped: bool,
}

impl<'a> Name<'a> {
    /// A key as found between its quotes (or bare, for logfmt).
    pub fn new(raw: &'a [u8], escaped: bool) -> Self {
        Self { raw, escaped }
    }

    /// Escapes decoded, invalid UTF-8 replaced with `�`.
    pub fn text(&self) -> Cow<'a, str> {
        if self.escaped {
            decode_escaped(self.raw)
        } else {
            String::from_utf8_lossy(self.raw)
        }
    }

    /// Compares without decoding unless the key has escapes.
    pub fn is(&self, name: &str) -> bool {
        if self.escaped {
            self.text() == name
        } else {
            self.raw == name.as_bytes()
        }
    }
}

impl fmt::Display for Name<'_> {
    /// The decoded key.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.text())
    }
}

impl PartialEq<str> for Name<'_> {
    /// See [`Name::is`].
    fn eq(&self, other: &str) -> bool {
        self.is(other)
    }
}

impl PartialEq<String> for Name<'_> {
    /// See [`Name::is`].
    fn eq(&self, other: &String) -> bool {
        self.is(other)
    }
}

/// A field's value, still encoded as it is in the record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Value<'a> {
    /// Without surrounding quotes; with brackets for objects and arrays.
    pub raw: &'a [u8],
    /// Decides how `raw` decodes.
    pub kind: Kind,
}

/// What a value's bytes are, which decides how they decode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// Quoted with no backslash escapes: most JSON strings and quoted logfmt
    /// values, which need no decoding.
    Quoted,
    /// Quoted, with backslash escapes.
    Escaped,
    /// A quoted CSV value, where `""` stands for `"`.
    Doubled,
    /// Unquoted logfmt or CSV text.
    Bare,
    /// A JSON number.
    Number,
    /// JSON `true` or `false`.
    Bool,
    /// JSON `null`.
    Null,
    /// A JSON object; read it with [`JsonFields`].
    Object,
    /// A JSON array.
    Array,
    /// A logfmt key with no `=`, which means true.
    Flag,
}

impl<'a> Value<'a> {
    /// The value as text: escapes decoded, invalid UTF-8 replaced with `�`.
    /// Borrows when nothing needs decoding.
    pub fn text(&self) -> Cow<'a, str> {
        match self.kind {
            Kind::Escaped => decode_escaped(self.raw),
            Kind::Quoted => String::from_utf8_lossy(self.raw),
            Kind::Doubled => decode_doubled(self.raw),
            Kind::Flag => Cow::Borrowed("true"),
            _ => String::from_utf8_lossy(self.raw),
        }
    }

    /// The value's text as bytes, decoded but not checked for UTF-8. Borrows
    /// unless there are escapes, so comparing and hashing it is cheap.
    pub fn text_bytes(&self) -> Cow<'a, [u8]> {
        match self.kind {
            Kind::Escaped => Cow::Owned(decode_escaped(self.raw).into_owned().into_bytes()),
            Kind::Doubled if self.raw.windows(2).any(|w| w == b"\"\"") => {
                Cow::Owned(decode_doubled(self.raw).into_owned().into_bytes())
            }
            Kind::Flag => Cow::Borrowed(b"true"),
            _ => Cow::Borrowed(self.raw),
        }
    }

    /// The value as a finite number. A JSON string is text, so `"200"` is not
    /// one; unquoted and CSV text is read as a number when it looks like one.
    pub fn number(&self) -> Option<f64> {
        let text = match self.kind {
            Kind::Number | Kind::Bare => Cow::Borrowed(core::str::from_utf8(self.raw).ok()?),
            Kind::Doubled => decode_doubled(self.raw),
            _ => return None,
        };
        let text = text.trim();
        // Rust also parses "inf" and "NaN", which are never numbers in a log.
        let first = text.bytes().next()?;
        if !(first.is_ascii_digit() || matches!(first, b'-' | b'+' | b'.')) {
            return None;
        }
        text.parse::<f64>().ok().filter(|n| n.is_finite())
    }

    /// The value as milliseconds since 1970, in any form [`time`] understands.
    pub fn timestamp(&self) -> Option<i64> {
        match self.kind {
            Kind::Number | Kind::Bare | Kind::Quoted => time::parse_timestamp(self.raw),
            Kind::Escaped | Kind::Doubled => time::parse_timestamp(&self.text_bytes()),
            _ => None,
        }
    }
}

/// Why a record's fields could not all be read. Fields before the problem
/// were still returned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FieldError {
    /// Byte offset in the record.
    pub at: usize,
    /// What was wrong there.
    pub problem: Problem,
}

/// What was wrong, in terms a person reading the record can check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Problem {
    /// The record doesn't start with `{`.
    NotAnObject,
    /// A `"` is never closed.
    UnclosedQuote,
    /// A `{` or `[` is never closed.
    UnclosedBracket,
    /// Something other than `"` where a key should start.
    ExpectedKey,
    /// No `:` after a key.
    ExpectedColon,
    /// Something other than `,` or `}` after a value.
    ExpectedCommaOrEnd,
    /// Not a string, number, `true`, `false`, `null`, object or array.
    BadValue,
    /// More than whitespace after the closing `}`.
    TextAfterEnd,
}

impl fmt::Display for FieldError {
    /// Like "byte 12: a quote is never closed".
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let what = match self.problem {
            Problem::NotAnObject => "the record is not a JSON object",
            Problem::UnclosedQuote => "a quote is never closed",
            Problem::UnclosedBracket => "a bracket is never closed",
            Problem::ExpectedKey => "expected a quoted key",
            Problem::ExpectedColon => "expected ':' after a key",
            Problem::ExpectedCommaOrEnd => "expected ',' or '}'",
            Problem::BadValue => "this is not a JSON value",
            Problem::TextAfterEnd => "there is text after the closing '}'",
        };
        write!(f, "byte {}: {what}", self.at)
    }
}

/// The fields of one record, in order. Plain text has none.
pub enum RecordFields<'a> {
    /// A JSON lines record.
    Json(JsonFields<'a>),
    /// A logfmt record.
    Logfmt(LogfmtFields<'a>),
    /// A CSV record.
    Csv(CsvFields<'a>),
    /// Plain text: no fields.
    Text,
}

/// Walks the top-level fields of `record`, which is in `format`. After an
/// error, the walk ends.
pub fn record_fields(record: &[u8], format: Format) -> RecordFields<'_> {
    match format {
        Format::Jsonl => RecordFields::Json(JsonFields::new(record)),
        Format::Logfmt => RecordFields::Logfmt(LogfmtFields::new(record)),
        Format::Csv => RecordFields::Csv(CsvFields::new(record)),
        Format::Text => RecordFields::Text,
    }
}

impl<'a> Iterator for RecordFields<'a> {
    type Item = Result<Field<'a>, FieldError>;

    /// The next field, or the error that ends the walk.
    fn next(&mut self) -> Option<Self::Item> {
        match self {
            RecordFields::Json(fields) => fields.next(),
            RecordFields::Logfmt(fields) => fields.next(),
            RecordFields::Csv(fields) => fields.next().map(Ok),
            RecordFields::Text => None,
        }
    }
}

/// Decodes JSON-style backslash escapes, which logfmt writers use too.
/// A broken escape or a lone surrogate becomes `�`.
pub fn decode_escaped(raw: &[u8]) -> Cow<'_, str> {
    if !raw.contains(&b'\\') {
        return String::from_utf8_lossy(raw);
    }
    let mut out = Vec::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(at) = memchr::memchr(b'\\', rest) {
        out.extend_from_slice(rest.get(..at).unwrap_or_default());
        let escape = rest.get(at + 1..).unwrap_or_default();
        let (decoded, used) = decode_one_escape(escape);
        let mut buf = [0; 4];
        out.extend_from_slice(decoded.encode_utf8(&mut buf).as_bytes());
        rest = escape.get(used..).unwrap_or_default();
    }
    out.extend_from_slice(rest);
    Cow::Owned(String::from_utf8_lossy(&out).into_owned())
}

/// Decodes the escape that `after` starts with (just past the backslash).
/// Returns the character and how many bytes of `after` it used.
fn decode_one_escape(after: &[u8]) -> (char, usize) {
    let simple = match after.first() {
        None => return ('\\', 0),
        Some(b'n') => '\n',
        Some(b't') => '\t',
        Some(b'r') => '\r',
        Some(b'b') => '\u{8}',
        Some(b'f') => '\u{c}',
        Some(b'u') => return decode_unicode_escape(after),
        Some(&other) if other.is_ascii() => other as char,
        Some(_) => return (char::REPLACEMENT_CHARACTER, 0),
    };
    (simple, 1)
}

/// Decodes `uXXXX`, joining a surrogate pair written as `uD83D\uDE00`.
fn decode_unicode_escape(after: &[u8]) -> (char, usize) {
    let Some(high) = hex4(after.get(1..5)) else {
        return (char::REPLACEMENT_CHARACTER, 1);
    };
    if (0xD800..0xDC00).contains(&high) && after.get(5..7) == Some(b"\\u") {
        if let Some(low) = hex4(after.get(7..11)).filter(|l| (0xDC00..0xE000).contains(l)) {
            let joined = 0x10000 + ((high - 0xD800) << 10) + (low - 0xDC00);
            return (
                char::from_u32(joined).unwrap_or(char::REPLACEMENT_CHARACTER),
                11,
            );
        }
    }
    (
        char::from_u32(high).unwrap_or(char::REPLACEMENT_CHARACTER),
        5,
    )
}

/// Four hex digits as a number.
fn hex4(digits: Option<&[u8]>) -> Option<u32> {
    let digits = digits?;
    if !digits.iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    u32::from_str_radix(core::str::from_utf8(digits).ok()?, 16).ok()
}

/// The offset just past the closing quote of the string opening at `start`,
/// where a backslash escapes the byte after it, and whether any did.
pub(crate) fn quoted_end(buf: &[u8], start: usize) -> Option<(usize, bool)> {
    let mut at = start + 1;
    let mut escaped = false;
    loop {
        let found = at + memchr::memchr2(b'"', b'\\', buf.get(at..)?)?;
        if buf.get(found) == Some(&b'"') {
            return Some((found + 1, escaped));
        }
        escaped = true;
        at = found + 2;
    }
}

/// Turns each `""` of a quoted CSV value back into `"`.
pub fn decode_doubled(raw: &[u8]) -> Cow<'_, str> {
    let text = String::from_utf8_lossy(raw);
    if text.contains("\"\"") {
        Cow::Owned(text.replace("\"\"", "\""))
    } else {
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn value(raw: &str, kind: Kind) -> Value<'_> {
        Value {
            raw: raw.as_bytes(),
            kind,
        }
    }

    #[test]
    fn escapes_decode_like_json() {
        let cases = [
            (r"plain", "plain"),
            (r#"a\"b\\c\/d"#, "a\"b\\c/d"),
            (r"tab\there\nnew", "tab\there\nnew"),
            (r"é€", "é€"),
            (r"😀", "😀"),
            (r"\ud83d alone", "\u{FFFD} alone"),
            (r"bad \uZZZZ", "bad \u{FFFD}ZZZZ"),
            (r"ends \", "ends \\"),
        ];
        for (raw, want) in cases {
            assert_eq!(decode_escaped(raw.as_bytes()), want, "{raw}");
        }
        assert!(matches!(decode_escaped(b"no escapes"), Cow::Borrowed(_)));
    }

    #[test]
    fn numbers_only_from_numeric_kinds() {
        assert_eq!(value("200", Kind::Number).number(), Some(200.0));
        assert_eq!(value("-1.5e3", Kind::Bare).number(), Some(-1500.0));
        assert_eq!(value("12", Kind::Doubled).number(), Some(12.0));
        assert_eq!(value("200", Kind::Escaped).number(), None);
        for not_number in ["inf", "NaN", "12ms", "", "1e999"] {
            assert_eq!(value(not_number, Kind::Bare).number(), None, "{not_number}");
        }
    }

    #[test]
    fn timestamps_from_text_and_numbers() {
        let epoch = 1_795_852_800_000;
        assert_eq!(
            value("2026-11-28T08:00:00Z", Kind::Escaped).timestamp(),
            Some(epoch)
        );
        assert_eq!(value("1795852800", Kind::Number).timestamp(), Some(epoch));
        assert_eq!(value("200", Kind::Number).timestamp(), None);
        assert_eq!(value("true", Kind::Bool).timestamp(), None);
    }

    #[test]
    fn error_messages_name_the_byte() {
        let e = FieldError {
            at: 12,
            problem: Problem::UnclosedQuote,
        };
        assert_eq!(e.to_string(), "byte 12: a quote is never closed");
    }
}
