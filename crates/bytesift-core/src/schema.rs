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
    nested: usize,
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
        if matches!(value.kind, Kind::Object | Kind::Array) {
            self.nested += 1;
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

/// One field found while surveying a sample: how it can be stored, or why it
/// can't, and whether the automatic choice keeps it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    /// As [`FieldSpec::name`].
    pub name: String,
    /// As [`FieldSpec::column`].
    pub column: Option<usize>,
    /// Sampled records that have the field.
    pub present: usize,
    /// Records sampled.
    pub sampled: usize,
    /// How it would be stored, or why it can't be.
    pub kind: Result<StoredKind, Refusal>,
    /// Kept by the automatic choice.
    pub chosen: bool,
}

/// Why a field can't be kept in memory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// Text where nearly every value differs, like a trace id.
    TooManyValues,
    /// Objects or arrays, which aren't kept yet.
    Nested,
    /// Less than 95% of its values read the same way.
    Mixed,
}

impl Refusal {
    /// A short reason, as the web app shows it.
    pub fn as_str(self) -> &'static str {
        match self {
            Refusal::TooManyValues => "too many different values",
            Refusal::Nested => "nested values",
            Refusal::Mixed => "values of mixed kinds",
        }
    }
}

impl Candidate {
    /// The spec to store it with; `None` if it can't be stored.
    pub fn spec(&self) -> Option<FieldSpec> {
        let kind = self.kind.ok()?;
        Some(FieldSpec {
            name: self.name.clone(),
            column: self.column,
            kind,
        })
    }
}

/// Surveys the first [`SAMPLE_RECORDS`] of `records`: every field found (up
/// to 256), in the order first seen, marking the ones the automatic choice
/// keeps. CSV fields are named from `header`.
pub fn survey_fields<'a>(
    records: impl IntoIterator<Item = &'a [u8]>,
    format: Format,
    header: Option<&CsvHeader>,
) -> Vec<Candidate> {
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

    let mut fields: Vec<((String, Option<usize>), Seen)> = seen.into_iter().collect();
    fields.sort_by_key(|(_, s)| s.first_at);
    let mut candidates: Vec<Candidate> = fields
        .iter()
        .map(|((name, column), s)| Candidate {
            name: name.clone(),
            column: *column,
            present: s.present,
            sampled,
            kind: kind_of(name, s),
            chosen: false,
        })
        .collect();

    // The automatic choice: common fields only, one time and one level first.
    let common = |c: &Candidate| c.present * 10 >= c.sampled * 9 && c.sampled > 0;
    let pick = |kind: StoredKind, names: &[&str], candidates: &[Candidate]| {
        let passing: Vec<usize> = (0..candidates.len())
            .filter(|&i| common(&candidates[i]) && candidates[i].kind == Ok(kind))
            .collect();
        names
            .iter()
            .find_map(|want| {
                passing
                    .iter()
                    .copied()
                    .find(|&i| candidates[i].name.eq_ignore_ascii_case(want))
            })
            .or_else(|| passing.first().copied())
    };
    let time = pick(
        StoredKind::Time,
        &["ts", "time", "timestamp", "@timestamp", "datetime", "date"],
        &candidates,
    );
    let level = pick(
        StoredKind::Level,
        &[
            "level",
            "lvl",
            "severity",
            "loglevel",
            "log_level",
            "@level",
        ],
        &candidates,
    );
    let mut kept = 0;
    for i in [time, level].into_iter().flatten() {
        if let Some(c) = candidates.get_mut(i) {
            c.chosen = true;
            kept += 1;
        }
    }
    for c in &mut candidates {
        if kept >= MAX_STORED_FIELDS {
            break;
        }
        let other = matches!(
            c.kind,
            Ok(StoredKind::SmallInt | StoredKind::Number | StoredKind::Category)
        );
        if !c.chosen && other && common(c) {
            c.chosen = true;
            kept += 1;
        }
    }
    candidates
}

/// How a field seen as `s` would be stored, checking time, then level, then
/// number, then text.
fn kind_of(name: &str, s: &Seen) -> Result<StoredKind, Refusal> {
    if s.mostly(s.times) {
        return Ok(StoredKind::Time);
    }
    // Numeric levels (pino's 30) only count under a level-like name.
    if s.mostly(s.levels) && (s.numeric_levels == 0 || is_level_name(name)) {
        return Ok(StoredKind::Level);
    }
    if s.mostly(s.numbers) {
        return Ok(if s.small_ints == s.numbers {
            StoredKind::SmallInt
        } else {
            StoredKind::Number
        });
    }
    if s.mostly(s.nested) {
        return Err(Refusal::Nested);
    }
    if s.mostly(s.text) {
        let few = s.distinct.len() <= MAX_CATEGORY_VALUES && s.distinct.len() * 10 <= s.present;
        return if few {
            Ok(StoredKind::Category)
        } else {
            Err(Refusal::TooManyValues)
        };
    }
    Err(Refusal::Mixed)
}

/// The fields the automatic choice keeps; see [`survey_fields`].
pub fn choose_fields<'a>(
    records: impl IntoIterator<Item = &'a [u8]>,
    format: Format,
    header: Option<&CsvHeader>,
) -> Vec<FieldSpec> {
    chosen_specs(&survey_fields(records, format, header))
}

/// The timestamp field the automatic choice picks, which `@ts` stands for
/// whichever fields end up kept.
pub fn timestamp_field(candidates: &[Candidate]) -> Option<&Candidate> {
    candidates
        .iter()
        .find(|c| c.chosen && c.kind == Ok(StoredKind::Time))
}

/// The chosen candidates as specs: time first, then level, then the rest in
/// the order they were first seen.
pub fn chosen_specs(candidates: &[Candidate]) -> Vec<FieldSpec> {
    let rank = |s: &FieldSpec| match s.kind {
        StoredKind::Time => 0,
        StoredKind::Level => 1,
        _ => 2,
    };
    let mut specs: Vec<FieldSpec> = candidates
        .iter()
        .filter(|c| c.chosen)
        .filter_map(Candidate::spec)
        .collect();
    specs.sort_by_key(rank);
    specs
}

/// The fields the automatic choice keeps from `sample`; see [`survey_sample`].
pub fn choose_fields_in_sample(
    sample: &[u8],
    whole: bool,
    format: Format,
    header: Option<&CsvHeader>,
) -> Vec<FieldSpec> {
    chosen_specs(&survey_sample(sample, whole, format, header))
}

/// [`survey_fields`] over the records in `sample`, the start of a file's
/// records. `whole` says `sample` runs to the end of the file, so its last
/// record is complete.
pub fn survey_sample(
    sample: &[u8],
    whole: bool,
    format: Format,
    header: Option<&CsvHeader>,
) -> Vec<Candidate> {
    let rule = RecordRule::for_format(format);
    let records = find_records(sample, 0, SAMPLE_RECORDS, whole, rule);
    survey_fields(
        records.into_iter().filter_map(|r| sample.get(r)),
        format,
        header,
    )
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
    fn survey_explains_what_cannot_be_kept() {
        let mut text = jsonl(100);
        text.push_str(&"\n{\"rare\":7,\"obj\":{\"a\":1}}".repeat(10));
        let lines: Vec<&[u8]> = text.lines().map(str::as_bytes).collect();
        let survey = survey_fields(lines, Format::Jsonl, None);
        let find = |name: &str| survey.iter().find(|c| c.name == name).unwrap();
        assert_eq!(find("id").kind, Err(Refusal::TooManyValues));
        assert_eq!(find("obj").kind, Err(Refusal::Nested));
        let rare = find("rare");
        assert_eq!(
            (rare.kind, rare.chosen, rare.present),
            (Ok(StoredKind::SmallInt), false, 10)
        );
        assert!(find("time").chosen && find("svc").chosen);
        assert_eq!(survey[0].name, "msg", "first seen first");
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
