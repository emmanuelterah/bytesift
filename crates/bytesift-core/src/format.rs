//! Format sniffing. Each format gets a full `FormatAdapter` (record
//! boundaries + field extraction) in M2; M1 only needs to tell them apart.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Jsonl,
    Logfmt,
    Csv,
    /// Unstructured text: full-text search only.
    Text,
}

impl Format {
    pub fn as_str(self) -> &'static str {
        match self {
            Format::Jsonl => "jsonl",
            Format::Logfmt => "logfmt",
            Format::Csv => "csv",
            Format::Text => "text",
        }
    }
}

/// gzip magic bytes.
pub fn is_gzip(head: &[u8]) -> bool {
    head.starts_with(&[0x1f, 0x8b])
}

/// Guess the format from the first ~1 MB of (decompressed) data.
///
/// Looks at up to 50 non-blank lines:
/// - JSONL if at least 90% start with `{` and end with `}`
/// - logfmt if at least 90% contain 2+ `key=value` tokens
/// - CSV if the first line and at least 90% of the rest share the same
///   non-zero comma count (quoted multi-line fields may break this; the user
///   can override)
/// - otherwise Text
pub fn sniff(sample: &[u8]) -> Format {
    let lines: Vec<&[u8]> = sample
        .split(|&b| b == b'\n')
        .map(|l| l.strip_suffix(b"\r").unwrap_or(l))
        .filter(|l| !l.iter().all(u8::is_ascii_whitespace))
        .take(50)
        .collect();
    // The last line of a sample is usually cut mid-record; ignore it if we have plenty.
    let lines = if lines.len() > 2 {
        &lines[..lines.len() - 1]
    } else {
        &lines[..]
    };
    if lines.is_empty() {
        return Format::Text;
    }
    let n = lines.len();
    let at_least_90 = |hits: usize| hits * 10 >= n * 9;

    let json_hits = lines
        .iter()
        .filter(|l| {
            let t = l.trim_ascii();
            t.first() == Some(&b'{') && t.last() == Some(&b'}')
        })
        .count();
    if at_least_90(json_hits) {
        return Format::Jsonl;
    }

    let logfmt_hits = lines.iter().filter(|l| logfmt_pairs(l) >= 2).count();
    if at_least_90(logfmt_hits) {
        return Format::Logfmt;
    }

    let commas = |l: &&[u8]| l.iter().filter(|&&b| b == b',').count();
    let header_commas = commas(&lines[0]);
    if header_commas > 0 && n > 1 {
        let same = lines[1..]
            .iter()
            .filter(|l| commas(l) == header_commas)
            .count();
        if same * 10 >= (n - 1) * 9 {
            return Format::Csv;
        }
    }
    Format::Text
}

/// Count `key=value` tokens whose key is an identifier-ish run.
fn logfmt_pairs(line: &[u8]) -> usize {
    line.split(|&b| b == b' ')
        .filter(|tok| {
            if let Some(eq) = tok.iter().position(|&b| b == b'=') {
                eq > 0
                    && tok[..eq]
                        .iter()
                        .all(|&b| b.is_ascii_alphanumeric() || b == b'_' || b == b'.' || b == b'-')
            } else {
                false
            }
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
