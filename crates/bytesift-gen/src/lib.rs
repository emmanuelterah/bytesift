//! Realistic sample logs that come out identical for the same seed.
//!
//! Ordinary background traffic, as JSON lines or CSV, for the speed tests. The
//! scripted `payments-502` incident in `docs/ARCHITECTURE.md` comes in M4.
//!
//! To stay identical on every platform it uses its own random number
//! generator, never reads the clock and never iterates a hash map.

use std::fmt::Write as _;
use std::io::{self, Write};

/// 2026-11-28T08:00:00Z, the start of every timeline.
pub const EPOCH_MS: i64 = 1_795_852_800_000;
/// Six hours, the length of every timeline.
pub const WINDOW_MS: i64 = 6 * 60 * 60 * 1000;

/// SplitMix64: fast, small and fully predictable.
#[derive(Debug, Clone, Copy)]
pub struct SplitMix64(u64);

impl SplitMix64 {
    /// The same `seed` always gives the same sequence.
    pub fn new(seed: u64) -> Self {
        Self(seed)
    }

    /// Next 64-bit number.
    pub fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// Next number in `[0, 1)`.
    pub fn next_f64(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 / (1u64 << 53) as f64
    }

    /// One item of `items`. An empty array fails to compile.
    pub fn pick<'a, T, const N: usize>(&mut self, items: &'a [T; N]) -> &'a T {
        const { assert!(N > 0, "pick needs at least one item") };
        let i = (self.next_u64() % N as u64) as usize;
        &items[i % N]
    }
}

const SERVICES: [&str; 5] = ["api-gateway", "payments", "ledger", "auth", "healthcheck"];
const PATHS: [&str; 5] = [
    "/api/v2/payments/authorize",
    "/api/v2/payments/capture",
    "/api/v2/accounts/balance",
    "/api/v1/auth/token",
    "/healthz",
];
const OK_MESSAGES: [&str; 4] = ["request completed", "cache hit", "token issued", "ok"];
const WARN_MESSAGES: [&str; 3] = ["slow upstream response", "retrying request", "cache miss"];
const ERROR_MESSAGES: [&str; 3] = [
    "connection reset by peer",
    "upstream returned 503",
    "validation failed",
];

/// Measured average, used to spread timestamps evenly over the window.
const AVERAGE_LINE_BYTES: u64 = 180;
/// As [`AVERAGE_LINE_BYTES`]; about half, since CSV repeats no keys.
const AVERAGE_CSV_RECORD_BYTES: u64 = 95;
/// As [`AVERAGE_LINE_BYTES`]; logfmt drops JSON's quotes around keys.
const AVERAGE_LOGFMT_RECORD_BYTES: u64 = 150;

/// What the generator writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputFormat {
    /// JSON lines.
    Jsonl,
    /// CSV with a header. About 2% of messages span several lines and some
    /// hold commas and escaped quotes, as real exports do.
    Csv,
    /// logfmt. About 3% of messages hold escaped quotes, and about 2% of
    /// records end with a bare `retry` key, which logfmt reads as true.
    Logfmt,
}

/// Written before the first CSV record.
pub const CSV_HEADER: &str = "ts,level,service,status,latency_ms,path,trace_id,message\n";

/// [`generate`] for JSON lines.
pub fn generate_jsonl<W: Write>(seed: u64, target_bytes: u64, out: &mut W) -> io::Result<u64> {
    generate(OutputFormat::Jsonl, seed, target_bytes, out)
}

/// Writes about `target_bytes` of logs to `out` and returns the record count,
/// excluding a CSV header. Output depends only on the arguments, and both
/// formats carry the same events for the same seed.
pub fn generate<W: Write>(
    format: OutputFormat,
    seed: u64,
    target_bytes: u64,
    out: &mut W,
) -> io::Result<u64> {
    let mut rng = SplitMix64::new(seed);
    // Choices of one format use their own generator, so events match JSONL's.
    let mut csv_rng = SplitMix64::new(seed ^ 0xC5F0_0000_0000_0001);
    let mut logfmt_rng = SplitMix64::new(seed ^ 0x106F_0000_0000_0001);
    let average = match format {
        OutputFormat::Jsonl => AVERAGE_LINE_BYTES,
        OutputFormat::Csv => AVERAGE_CSV_RECORD_BYTES,
        OutputFormat::Logfmt => AVERAGE_LOGFMT_RECORD_BYTES,
    };
    let expected_lines = (target_bytes / average).max(1);
    let step_ms = WINDOW_MS as f64 / expected_lines as f64;
    let mut line = String::with_capacity(320);
    let mut written = 0u64;
    if format == OutputFormat::Csv {
        out.write_all(CSV_HEADER.as_bytes())?;
        written += CSV_HEADER.len() as u64;
    }
    let mut lines = 0u64;
    while written < target_bytes {
        line.clear();
        let ts = EPOCH_MS + (lines as f64 * step_ms) as i64;
        let event = next_event(&mut rng, ts);
        match format {
            OutputFormat::Jsonl => write_jsonl(&event, &mut line),
            OutputFormat::Csv => write_csv(&event, &mut csv_rng, &mut line),
            OutputFormat::Logfmt => write_logfmt(&event, &mut logfmt_rng, &mut line),
        }
        out.write_all(line.as_bytes())?;
        written += line.len() as u64;
        lines += 1;
    }
    Ok(lines)
}

/// One log event, before it is written in a format.
struct Event {
    /// Milliseconds since 1970.
    ts_ms: i64,
    level: &'static str,
    service: &'static str,
    status: u16,
    latency_ms: u64,
    path: &'static str,
    trace_id: u64,
    message: &'static str,
}

/// The event at `ts_ms`; the same `rng` state always gives the same event.
fn next_event(rng: &mut SplitMix64, ts_ms: i64) -> Event {
    let service = *rng.pick(&SERVICES);
    let path = if service == "healthcheck" {
        "/healthz"
    } else {
        *rng.pick(&PATHS)
    };
    let roll = rng.next_f64();
    let (level, status, message) = if roll < 0.01 {
        (
            "ERROR",
            *rng.pick(&[500u16, 502, 503]),
            *rng.pick(&ERROR_MESSAGES),
        )
    } else if roll < 0.05 {
        ("WARN", *rng.pick(&[200u16, 429]), *rng.pick(&WARN_MESSAGES))
    } else {
        (
            "INFO",
            *rng.pick(&[200u16, 200, 200, 201, 204]),
            *rng.pick(&OK_MESSAGES),
        )
    };
    // Mostly tens of milliseconds, with a long tail of slow requests.
    let latency_ms = (8.0 + 40.0 * (-(1.0 - rng.next_f64()).ln()).powf(1.6)).round() as u64;
    Event {
        ts_ms,
        level,
        service,
        status,
        latency_ms,
        path,
        trace_id: rng.next_u64(),
        message,
    }
}

/// Appends `event` as one JSON line.
fn write_jsonl(event: &Event, line: &mut String) {
    // Writing to a String cannot fail.
    let _ = writeln!(
        line,
        concat!(
            r#"{{"ts":"{}","level":"{}","service":"{}","status":{},"latency_ms":{},"#,
            r#""path":"{}","trace_id":"{:016x}","message":"{}"}}"#
        ),
        rfc3339_ms(event.ts_ms),
        event.level,
        event.service,
        event.status,
        event.latency_ms,
        event.path,
        event.trace_id,
        event.message
    );
}

/// Appends `event` as one CSV record. `rng` decides the message's shape: about
/// 2% multi-line, 3% quoted with a comma and quotes, the rest plain.
fn write_csv(event: &Event, rng: &mut SplitMix64, line: &mut String) {
    // Writing to a String cannot fail.
    let _ = write!(
        line,
        "{},{},{},{},{},{},{:016x},",
        rfc3339_ms(event.ts_ms),
        event.level,
        event.service,
        event.status,
        event.latency_ms,
        event.path,
        event.trace_id,
    );
    let roll = rng.next_f64();
    if roll < 0.02 {
        let _ = writeln!(
            line,
            "\"{}\nupstream said: {{\"\"error\"\": \"\"bad gateway\"\"}}\n  at {}\"",
            event.message, event.path
        );
    } else if roll < 0.05 {
        let _ = writeln!(line, "\"{}, see \"\"{}\"\"\"", event.message, event.service);
    } else {
        let _ = writeln!(line, "{}", event.message);
    }
}

/// Appends `event` as one logfmt record. `rng` decides about 3% of messages
/// with escaped quotes and about 2% of records with a bare `retry` key.
fn write_logfmt(event: &Event, rng: &mut SplitMix64, line: &mut String) {
    // Writing to a String cannot fail.
    let _ = write!(
        line,
        "ts={} level={} service={} status={} latency_ms={} path={} trace_id={:016x} ",
        rfc3339_ms(event.ts_ms),
        event.level,
        event.service,
        event.status,
        event.latency_ms,
        event.path,
        event.trace_id,
    );
    let roll = rng.next_f64();
    if roll < 0.03 {
        let _ = write!(
            line,
            "msg=\"{}, upstream said \\\"bad gateway\\\"\"",
            event.message
        );
    } else {
        let _ = write!(line, "msg=\"{}\"", event.message);
    }
    if rng.next_f64() < 0.02 {
        line.push_str(" retry");
    }
    line.push('\n');
}

/// Formats milliseconds since 1970 as UTC text, like `2026-11-28T08:00:00.000Z`.
pub fn rfc3339_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let milli = ms.rem_euclid(1000);
    let (y, m, d) = civil_from_days(secs.div_euclid(86_400));
    let second_of_day = secs.rem_euclid(86_400);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{milli:03}Z",
        second_of_day / 3600,
        (second_of_day % 3600) / 60,
        second_of_day % 60
    )
}

/// Days since 1970-01-01 to (year, month, day), by Howard Hinnant's
/// `civil_from_days` algorithm.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let mp = (5 * day_of_year + 2) / 153;
    // Both values below are small and non-negative by construction.
    let day = (day_of_year - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn epoch_formats_correctly() {
        assert_eq!(rfc3339_ms(EPOCH_MS), "2026-11-28T08:00:00.000Z");
        assert_eq!(rfc3339_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(rfc3339_ms(951_782_400_000), "2000-02-29T00:00:00.000Z");
    }

    #[test]
    fn same_seed_same_bytes() {
        let mut a = Vec::new();
        let mut b = Vec::new();
        generate_jsonl(42, 200_000, &mut a).unwrap();
        generate_jsonl(42, 200_000, &mut b).unwrap();
        assert_eq!(a, b);
        let mut c = Vec::new();
        generate_jsonl(43, 200_000, &mut c).unwrap();
        assert_ne!(a, c);
    }

    #[test]
    fn output_is_valid_looking_jsonl() {
        let mut v = Vec::new();
        let n = generate_jsonl(7, 50_000, &mut v).unwrap();
        let text = String::from_utf8(v).unwrap();
        assert_eq!(text.lines().count() as u64, n);
        assert!(text
            .lines()
            .all(|l| l.starts_with("{\"ts\":\"2026-11-28T") && l.ends_with('}')));
    }

    #[test]
    fn output_matches_the_pinned_fingerprint() {
        // Guards determinism: any change to the generated bytes fails here.
        let mut v = Vec::new();
        generate_jsonl(42, 100_000, &mut v).unwrap();
        let fnv = v.iter().fold(0xcbf2_9ce4_8422_2325u64, |h, &b| {
            (h ^ u64::from(b)).wrapping_mul(0x0000_0100_0000_01b3)
        });
        assert_eq!((v.len(), fnv), PINNED_FINGERPRINT);
    }

    #[test]
    fn csv_carries_the_same_events_with_tricky_messages() {
        let mut json = Vec::new();
        let mut csv = Vec::new();
        let n = generate_jsonl(9, 200_000, &mut json).unwrap();
        let m = generate(OutputFormat::Csv, 9, 200_000, &mut csv).unwrap();
        let text = String::from_utf8(csv).unwrap();
        assert!(text.starts_with(CSV_HEADER));
        assert!(text.contains("\"\"error\"\""), "no escaped quotes");
        assert!(text.lines().count() as u64 > m + 1);
        let first_json = String::from_utf8(json).unwrap();
        assert!(text.lines().nth(1).unwrap().starts_with(&first_json[7..31]));
        // Both timelines end close to six hours after the start.
        let last_csv = text.lines().rev().find(|l| l.starts_with("2026")).unwrap();
        assert!(last_csv.starts_with("2026-11-28T1"), "{last_csv}");
        assert!(n > 0 && m > 0);
    }

    /// Length and FNV-1a hash of `generate_jsonl(42, 100_000)`.
    const PINNED_FINGERPRINT: (usize, u64) = (100_013, 484_638_791_454_252_681);
}
