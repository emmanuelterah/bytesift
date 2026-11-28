//! Recognising which log format a file is in.
//!
//! Each format gets its own record and field rules in M2. For now the engine
//! only needs to tell the formats apart.

/// The log formats bytesift recognises.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    /// One JSON object per line.
    Jsonl,
    /// One line of `key=value` pairs per record.
    Logfmt,
    /// Comma-separated values with a header row.
    Csv,
    /// Anything else. Searchable as plain text only.
    Text,
}

impl Format {
    /// Returns the format's short name, as used by the web app.
    pub fn as_str(self) -> &'static str {
        match self {
            Format::Jsonl => "jsonl",
            Format::Logfmt => "logfmt",
            Format::Csv => "csv",
            Format::Text => "text",
        }
    }
}

/// Returns true if `head` starts with the two bytes that mark a gzip file.
pub fn is_gzip(head: &[u8]) -> bool {
    head.starts_with(&[0x1f, 0x8b])
}

/// Guesses the format from the start of a file (about 1 MB is plenty).
///
/// Looks at up to 50 non-blank lines, ignoring the last one, which is usually
/// cut short. Returns JSON lines if at least 90% look like `{…}` objects,
/// logfmt if 90% have two or more `key=value` pairs, CSV if 90% of rows have as
/// many commas as the header, and plain text otherwise.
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

    if let Some((header, rows)) = lines.split_first() {
        let header_commas = comma_count(header);
        let matching = rows
            .iter()
            .filter(|r| comma_count(r) == header_commas)
            .count();
        if header_commas > 0 && !rows.is_empty() && matching * 10 >= rows.len() * 9 {
            return Format::Csv;
        }
    }
    Format::Text
}

/// Returns true if `line`, ignoring surrounding spaces, starts with `{` and ends with `}`.
fn looks_like_json_object(line: &[u8]) -> bool {
    let t = line.trim_ascii();
    t.first() == Some(&b'{') && t.last() == Some(&b'}')
}

/// Returns how many commas `line` contains.
fn comma_count(line: &[u8]) -> usize {
    line.iter().filter(|&&b| b == b',').count()
}

/// Returns how many space-separated `key=value` pairs `line` has, where the key
/// is letters, digits, `_`, `.` or `-`.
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
    fn detects_gzip() {
        assert!(is_gzip(&[0x1f, 0x8b, 8, 0]));
        assert!(!is_gzip(b"{}"));
    }
}
