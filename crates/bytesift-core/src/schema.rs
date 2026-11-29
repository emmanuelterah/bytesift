//! Choosing which fields to keep in memory, from a sample of records.
//!
//! A field qualifies only if at least 90% of sampled records have it and at
//! least 95% of those values read the same way. Then, up to eight fields:
//! - one timestamp, preferring a field named like `ts` or `time`;
//! - one log level, preferring a field named like `level`;
//! - numbers, stored in 16 bits if every sampled value is a whole number from
//!   0 to 65535, otherwise as 32-bit floats;
//! - text with few distinct values (at most 1,000, and at most one per ten
//!   records), such as service names. Unique values like trace ids are left
//!   out, since a lookup table for them would cost more than it saves.
//!
//! Fields keep the order they first appear in, after the time and level.

use crate::csv::CsvHeader;
use crate::fields::{record_fields, Key, Kind, Value};
use crate::format::Format;
use crate::index::{find_records, RecordRule};
use crate::level::Level;
use std::collections::{HashMap, HashSet};

/// The most fields kept in memory.
pub const MAX_STORED_FIELDS: usize = 8;
/// The most records looked at when choosing.
pub const SAMPLE_RECORDS: usize = 10_000;
/// Text with more distinct values than this is never kept.
const MAX_CATEGORY_VALUES: usize = 1_000;
/// Field names tracked while sampling, so a crafted file can't use unbounded
/// memory with millions of different keys.
const MAX_TRACKED_FIELDS: usize = 256;

/// How a kept field is stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoredKind {
    /// Milliseconds since 1970.
    Time,
    /// One of the seven [`Level`]s.
    Level,
    /// A whole number from 0 to 65535, in 16 bits.
    SmallInt,
    /// Any other number, as a 32-bit float (about 7 significant digits).
    Number,
    /// Text, as a reference into a list of the distinct values.
    Category,
}

impl StoredKind {
    /// Lower-case name, as the web app shows it.
    pub fn as_str(self) -> &'static str {
        match self {
            StoredKind::Time => "time",
            StoredKind::Level => "level",
            StoredKind::SmallInt => "small number",
            StoredKind::Number => "number",
            StoredKind::Category => "text",
        }
    }

    /// Inverse of `kind as u8`; `None` above 4.
    pub fn from_u8(n: u8) -> Option<StoredKind> {
        [
            Self::Time,
            Self::Level,
            Self::SmallInt,
            Self::Number,
            Self::Category,
        ]
        .get(usize::from(n))
        .copied()
    }
}

/// One kept field.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FieldSpec {
    /// The key as JSON or logfmt writes it, or the column's header name.
    pub name: String,
    /// For CSV; `None` for formats with named keys.
    pub column: Option<usize>,
    /// How it is stored.
    pub kind: StoredKind,
}

/// What a sample of one field looked like.
#[derive(Debug, Default)]
struct Seen {
    first_at: usize,
    present: usize,
    times: usize,
    levels: usize,
    numeric_levels: usize,
    numbers: usize,
    small_ints: usize,
    text: usize,
    /// Stops growing past [`MAX_CATEGORY_VALUES`].
    distinct: HashSet<Vec<u8>>,
}

impl Seen {
    /// Tallies how `value` reads.
    fn note(&mut self, value: &Value<'_>) {
        self.present += 1;
        if value.timestamp().is_some() {
            self.times += 1;
        }
        let text = value.text_bytes();
        if Level::parse(&text).is_some() {
            self.levels += 1;
            if text.trim_ascii().iter().all(u8::is_ascii_digit) {
                self.numeric_levels += 1;
            }
        }
        if let Some(n) = value.number() {
            self.numbers += 1;
            if n.fract() == 0.0 && (0.0..=65535.0).contains(&n) {
                self.small_ints += 1;
            }
        }
        if matches!(
            value.kind,
            Kind::Quoted | Kind::Escaped | Kind::Doubled | Kind::Bare
        ) {
            self.text += 1;
            if self.distinct.len() <= MAX_CATEGORY_VALUES {
                self.distinct.insert(text.into_owned());
            }
        }
    }

    /// At least 95% of present values pass.
    fn mostly(&self, count: usize) -> bool {
        self.present > 0 && count * 100 >= self.present * 95
    }
}

/// Chooses up to [`MAX_STORED_FIELDS`] fields from the first
/// [`SAMPLE_RECORDS`] of `records`. CSV fields are named from `header`.
pub fn choose_fields<'a>(
    records: impl IntoIterator<Item = &'a [u8]>,
    format: Format,
    header: Option<&CsvHeader>,
) -> Vec<FieldSpec> {
    let mut seen: HashMap<(String, Option<usize>), Seen> = HashMap::new();
    let mut sampled = 0;
    for record in records.into_iter().take(SAMPLE_RECORDS) {
        sampled += 1;
        for field in record_fields(record, format).map_while(Result::ok) {
            let id = match field.key {
                Key::Name(name) => (name.text().into_owned(), None),
                Key::Column(c) => {
                    let name = header
                        .and_then(|h| h.name(c))
                        .map_or_else(|| format!("column {}", c + 1), str::to_string);
                    (name, Some(c))
                }
            };
            let tracked = seen.len();
            if !seen.contains_key(&id) && tracked >= MAX_TRACKED_FIELDS {
                continue;
            }
            let entry = seen.entry(id).or_insert_with(|| Seen {
                first_at: tracked,
                ..Seen::default()
            });
            entry.note(&field.value);
        }
    }

    let mut fields: Vec<((String, Option<usize>), Seen)> = seen
        .into_iter()
        .filter(|(_, s)| s.present * 10 >= sampled * 9 && sampled > 0)
        .collect();
    fields.sort_by_key(|(_, s)| s.first_at);

    let mut chosen = Vec::new();
    let mut take = |index: usize, kind: StoredKind, fields: &mut Vec<_>| {
        let ((name, column), _): ((String, Option<usize>), Seen) = fields.remove(index);
        chosen.push(FieldSpec { name, column, kind });
    };

    let time = best(
        &fields,
        &["ts", "time", "timestamp", "@timestamp", "datetime", "date"],
        |s| s.mostly(s.times),
    );
    if let Some(i) = time {
        take(i, StoredKind::Time, &mut fields);
    }
    let level = best(
        &fields,
        &[
            "level",
            "lvl",
            "severity",
            "loglevel",
            "log_level",
            "@level",
        ],
        |s| s.mostly(s.levels),
    );
    let level = level.filter(|&i| {
        // Numeric levels (pino's 30) only count under a level-like name.
        let ((name, _), s) = &fields[i];
        s.numeric_levels == 0 || is_level_name(name)
    });
    if let Some(i) = level {
        take(i, StoredKind::Level, &mut fields);
    }
    for (index, (_, s)) in fields.iter().enumerate() {
        if chosen.len() >= MAX_STORED_FIELDS {
            break;
        }
        let kind = if s.mostly(s.numbers) {
            if s.small_ints == s.numbers {
                StoredKind::SmallInt
            } else {
                StoredKind::Number
            }
        } else if s.mostly(s.text)
            && s.distinct.len() <= MAX_CATEGORY_VALUES
            && s.distinct.len() * 10 <= s.present
        {
            StoredKind::Category
        } else {
            continue;
        };
        let ((name, column), _) = &fields[index];
        chosen.push(FieldSpec {
            name: name.clone(),
            column: *column,
            kind,
        });
    }
    chosen
}

/// [`choose_fields`] over the records in `sample`, the start of a file's
/// records. `whole` says `sample` runs to the end of the file, so its last
/// record is complete.
pub fn choose_fields_in_sample(
    sample: &[u8],
    whole: bool,
    format: Format,
    header: Option<&CsvHeader>,
) -> Vec<FieldSpec> {
    let rule = RecordRule::for_format(format);
    let records = find_records(sample, 0, SAMPLE_RECORDS, whole, rule);
    choose_fields(
        records.into_iter().filter_map(|r| sample.get(r)),
        format,
        header,
    )
}

/// The index in `fields` of the first that passes `test`, preferring one whose
/// name is in `names` (earlier names first, any case).
fn best(
    fields: &[((String, Option<usize>), Seen)],
    names: &[&str],
    test: impl Fn(&Seen) -> bool,
) -> Option<usize> {
    let passing: Vec<usize> = (0..fields.len()).filter(|&i| test(&fields[i].1)).collect();
    names
        .iter()
        .find_map(|want| {
            passing
                .iter()
                .copied()
                .find(|&i| fields[i].0 .0.eq_ignore_ascii_case(want))
        })
        .or_else(|| passing.first().copied())
}

/// Contains "level", or is `lvl` or `severity`, in any case.
fn is_level_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains("level") || lower == "lvl" || lower == "severity"
}

#[cfg(test)]
mod tests {
    use super::*;

    fn choose(text: &str, format: Format) -> Vec<(String, StoredKind)> {
        let lines: Vec<&[u8]> = text.lines().map(str::as_bytes).collect();
        let (header, rows) = match format {
            Format::Csv => (Some(CsvHeader::parse(lines[0])), &lines[1..]),
            _ => (None, &lines[..]),
        };
        choose_fields(rows.iter().copied(), format, header.as_ref())
            .into_iter()
            .map(|f| (f.name, f.kind))
            .collect()
    }

    fn jsonl(n: usize) -> String {
        (0..n)
            .map(|i| {
                format!(
                    concat!(
                        r#"{{"msg":"m{}","time":"2026-11-28T08:00:{:02}Z","lvl":"{}","#,
                        r#""status":{},"lat":{}.5,"svc":"s{}","id":"{:x}"}}"#
                    ),
                    i % 3,
                    i % 60,
                    ["info", "warn"][i % 2],
                    200 + i % 3,
                    i,
                    i % 4,
                    i
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn picks_time_level_numbers_and_categories_in_order() {
        let got = choose(&jsonl(200), Format::Jsonl);
        let want = [
            ("time", StoredKind::Time),
            ("lvl", StoredKind::Level),
            ("msg", StoredKind::Category),
            ("status", StoredKind::SmallInt),
            ("lat", StoredKind::Number),
            ("svc", StoredKind::Category),
        ];
        let want: Vec<_> = want.iter().map(|(n, k)| (n.to_string(), *k)).collect();
        assert_eq!(got, want);
    }

    #[test]
    fn rare_fields_and_unique_text_are_left_out() {
        let mut text = jsonl(100);
        text.push_str("\n{\"rare\":1}".repeat(20).as_str());
        let names: Vec<_> = choose(&text, Format::Jsonl)
            .into_iter()
            .map(|(n, _)| n)
            .collect();
        assert!(!names.contains(&"rare".to_string()));
        assert!(!names.contains(&"id".to_string()));
    }

    #[test]
    fn csv_and_logfmt_too() {
        let csv = "ts,level,code,service\n".to_string()
            + &(0..50)
                .map(|i| format!("1795852800{:03},ERROR,{},api{}", i, i % 5, i % 2))
                .collect::<Vec<_>>()
                .join("\n");
        assert_eq!(
            choose(&csv, Format::Csv),
            [
                ("ts".to_string(), StoredKind::Time),
                ("level".to_string(), StoredKind::Level),
                ("code".to_string(), StoredKind::SmallInt),
                ("service".to_string(), StoredKind::Category)
            ]
        );
        let logfmt = (0..30)
            .map(|i| format!("at=2026-11-28T08:00:00Z level=30 dur={}", i))
            .collect::<Vec<_>>()
            .join("\n");
        assert_eq!(
            choose(&logfmt, Format::Logfmt),
            [
                ("at".to_string(), StoredKind::Time),
                ("level".to_string(), StoredKind::Level),
                ("dur".to_string(), StoredKind::SmallInt)
            ]
        );
    }

    #[test]
    fn numeric_levels_need_a_level_name() {
        let text = (0..30)
            .map(|i| format!("{{\"n\":{}}}", [10, 20, 30][i % 3]))
            .collect::<Vec<_>>();
        let got = choose(&text.join("\n"), Format::Jsonl);
        assert_eq!(got, [("n".to_string(), StoredKind::SmallInt)]);
    }

    #[test]
    fn never_more_than_eight() {
        let line = (0..20)
            .map(|i| format!("\"f{i}\":{i}"))
            .collect::<Vec<_>>()
            .join(",");
        let text = vec![format!("{{{line}}}"); 20].join("\n");
        assert_eq!(choose(&text, Format::Jsonl).len(), MAX_STORED_FIELDS);
    }
}
