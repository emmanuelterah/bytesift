//! Recognising which log format a file is in.

use crate::csv::unquoted_commas;
use crate::index::{find_records, RecordRule};

/// The log formats bytesift recognises.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    /// JSON lines.
    Jsonl,
    /// `key=value` pairs, one record per line.
    Logfmt,
    /// Comma-separated values with a header row.
    Csv,
    /// Anything else; searchable as text only.
    Text,
}

impl Format {
    /// Parses a name produced by [`as_str`](Self::as_str).
    pub fn parse(name: &str) -> Option<Format> {
        match name {
            "jsonl" => Some(Format::Jsonl),
            "logfmt" => Some(Format::Logfmt),
            "csv" => Some(Format::Csv),
            "text" => Some(Format::Text),
            _ => None,
        }
    }

    /// Short name, as used by the web app.
    pub fn as_str(self) -> &'static str {
        match self {
            Format::Jsonl => "jsonl",
            Format::Logfmt => "logfmt",
            Format::Csv => "csv",
            Format::Text => "text",
        }
    }
}

/// True if `head` starts with the gzip marker bytes.
pub fn is_gzip(head: &[u8]) -> bool {
    head.starts_with(&[0x1f, 0x8b])
}

/// Guesses the format from about the first 1 MB of a file.
///
/// Of up to 50 non-blank lines, the last (usually cut short) is ignored. JSON
/// lines if 90% look like `{…}`, logfmt if 90% have two or more `key=value`
/// pairs, CSV if 90% of records have as many fields as the header, else text.
pub fn sniff(sample: &[u8]) -> Format {
    let lines: Vec<&[u8]> = sample
        .split(|&b| b == b'\n')
        .map(|l| l.strip_suffix(b"\r").unwrap_or(l))
        .filter(|l| !l.iter().all(u8::is_ascii_whitespace))
        .take(50)
        .collect();
    let lines = match lines.len() {
        0 => return Format::Text,
        1 | 2 => &lines[..],
        n => lines.get(..n - 1).unwrap_or_default(),
    };
    let n = lines.len();
    let at_least_90_percent = |hits: usize| hits * 10 >= n * 9;

    let json_hits = lines.iter().filter(|l| looks_like_json_object(l)).count();
    if at_least_90_percent(json_hits) {
        return Format::Jsonl;
    }

    let logfmt_hits = lines.iter().filter(|l| logfmt_pairs(l) >= 2).count();
    if at_least_90_percent(logfmt_hits) {
        return Format::Logfmt;
    }

    if looks_like_csv(sample) {
        return Format::Csv;
    }
    Format::Text
}

/// True if the header has two or more fields and 90% of up to 50 following
/// records have as many. Quoted commas and line breaks don't count; a cut last
/// record is ignored.
fn looks_like_csv(sample: &[u8]) -> bool {
    let records = find_records(sample, 0, 51, false, RecordRule::Csv);
    let mut fields = records
        .iter()
        .map(|r| unquoted_commas(sample.get(r.clone()).unwrap_or_default()));
    let Some(header_commas) = fields.next() else {
        return false;
    };
    let rows: Vec<usize> = fields.collect();
    let matching = rows.iter().filter(|&&c| c == header_commas).count();
    header_commas > 0 && !rows.is_empty() && matching * 10 >= rows.len() * 9
}

/// Starts with `{` and ends with `}`, ignoring surrounding spaces.
fn looks_like_json_object(line: &[u8]) -> bool {
    let t = line.trim_ascii();
    t.first() == Some(&b'{') && t.last() == Some(&b'}')
}

/// Space-separated `key=value` pairs in `line`; a key is letters, digits, `_`,
/// `.` or `-`.
fn logfmt_pairs(line: &[u8]) -> usize {
    line.split(|&b| b == b' ')
        .filter(|token| match token.iter().position(|&b| b == b'=') {
            Some(eq) if eq > 0 => token
                .iter()
                .take(eq)
                .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')),
            _ => false,
        })
        .count()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sniffs_each_format() {
        assert_eq!(sniff(b"{\"a\":1}\n{\"a\":2}\n{\"a\":3}\n"), Format::Jsonl);
        assert_eq!(
            sniff(b"ts=1 level=info msg=\"ok\"\nts=2 level=warn msg=slow\nts=3 level=info msg=x\n"),
            Format::Logfmt
        );
        assert_eq!(
            sniff(b"ts,level,msg\n1,info,ok\n2,warn,slow\n3,info,x\n"),
            Format::Csv
        );
        assert_eq!(
            sniff(b"plain words here\nmore words\nand more\n"),
            Format::Text
        );
        assert_eq!(sniff(b""), Format::Text);
    }

    #[test]
    fn sniffs_csv_with_quoted_commas_and_line_breaks() {
        let csv = b"ts,level,msg\n1,info,\"a, b\"\n2,warn,\"two\nlines, here\"\n3,info,x\n4,i,y\n";
        assert_eq!(sniff(csv), Format::Csv);
    }

    #[test]
    fn format_names_round_trip() {
        for f in [Format::Jsonl, Format::Logfmt, Format::Csv, Format::Text] {
            assert_eq!(Format::parse(f.as_str()), Some(f));
        }
        assert_eq!(Format::parse("xml"), None);
    }

    #[test]
    fn detects_gzip() {
        assert!(is_gzip(&[0x1f, 0x8b, 8, 0]));
        assert!(!is_gzip(b"{}"));
    }
}
