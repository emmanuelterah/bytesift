//! Realistic sample logs that come out identical for the same seed.
//!
//! M1 produces ordinary background traffic so the speed tests have data. The
//! scripted `payments-502` incident described in `docs/ARCHITECTURE.md` is
//! added in M4.
//!
//! To keep output identical on every platform, this crate uses its own small
//! random number generator, never reads the clock, and never depends on the
//! iteration order of a hash map.

use std::fmt::Write as _;
use std::io::{self, Write};

/// Start of every generated timeline: 2026-11-28T08:00:00Z, in milliseconds.
pub const EPOCH_MS: i64 = 1_795_852_800_000;
/// Length of every generated timeline: six hours, in milliseconds.
pub const WINDOW_MS: i64 = 6 * 60 * 60 * 1000;

/// The SplitMix64 random number generator: fast, small and fully predictable.
#[derive(Debug, Clone, Copy)]
pub struct SplitMix64(u64);

impl SplitMix64 {
    /// Creates a generator. The same `seed` always gives the same sequence.
    pub fn new(seed: u64) -> Self {
        Self(seed)
    }

    /// Advances the generator and returns its next 64-bit number.
    pub fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// Advances the generator and returns a number in `[0, 1)`.
    pub fn next_f64(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 / (1u64 << 53) as f64
    }

    /// Advances the generator and returns one item of a non-empty array.
    /// An empty array is rejected when the code is compiled.
    pub fn pick<'a, T, const N: usize>(&mut self, items: &'a [T; N]) -> &'a T {
        const { assert!(N > 0, "pick needs at least one item") };
        let i = (self.next_u64() % N as u64) as usize;
        &items[i % N]
    }
}

/// Services that appear in the generated logs.
const SERVICES: [&str; 5] = ["api-gateway", "payments", "ledger", "auth", "healthcheck"];
/// Request paths that appear in the generated logs.
const PATHS: [&str; 5] = [
    "/api/v2/payments/authorize",
    "/api/v2/payments/capture",
    "/api/v2/accounts/balance",
    "/api/v1/auth/token",
    "/healthz",
];
/// Messages for successful requests.
const OK_MESSAGES: [&str; 4] = ["request completed", "cache hit", "token issued", "ok"];
/// Messages for warnings.
const WARN_MESSAGES: [&str; 3] = ["slow upstream response", "retrying request", "cache miss"];
/// Messages for errors.
const ERROR_MESSAGES: [&str; 3] = [
    "connection reset by peer",
    "upstream returned 503",
    "validation failed",
];

/// Average length of a generated line in bytes. Used to spread timestamps
/// evenly across the six-hour window.
const AVERAGE_LINE_BYTES: u64 = 180;

/// Writes about `target_bytes` of JSON-lines logs to `out`.
///
/// Output depends only on `seed` and `target_bytes`. Returns the number of
/// lines written, or the first write error from `out`.
pub fn generate_jsonl<W: Write>(seed: u64, target_bytes: u64, out: &mut W) -> io::Result<u64> {
    let mut rng = SplitMix64::new(seed);
    let expected_lines = (target_bytes / AVERAGE_LINE_BYTES).max(1);
    let step_ms = WINDOW_MS as f64 / expected_lines as f64;
    let mut line = String::with_capacity(320);
    let mut written = 0u64;
    let mut lines = 0u64;
    while written < target_bytes {
        line.clear();
        let ts = EPOCH_MS + (lines as f64 * step_ms) as i64;
        write_line(&mut rng, ts, &mut line);
        out.write_all(line.as_bytes())?;
        written += line.len() as u64;
        lines += 1;
    }
    Ok(lines)
}

/// Appends one generated log line, ending in `\n`, to `line`.
/// Advances `rng`; the same generator state always gives the same line.
fn write_line(rng: &mut SplitMix64, ts_ms: i64, line: &mut String) {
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
    let trace_id = rng.next_u64();
    // Writing to a String cannot fail, so the result is safely ignored.
    let _ = writeln!(
        line,
        concat!(
            r#"{{"ts":"{}","level":"{}","service":"{}","status":{},"latency_ms":{},"#,
            r#""path":"{}","trace_id":"{:016x}","message":"{}"}}"#
        ),
        rfc3339_ms(ts_ms),
        level,
        service,
        status,
        latency_ms,
        path,
        trace_id,
        message
    );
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

/// Converts days since 1970-01-01 to a (year, month, day) date.
/// Uses Howard Hinnant's `civil_from_days` algorithm, valid for any `i64` day
/// count that fits a calendar year in `i64`.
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

    /// Length and FNV-1a hash of `generate_jsonl(42, 100_000)`.
    const PINNED_FINGERPRINT: (usize, u64) = (100_013, 484_638_791_454_252_681);
}
