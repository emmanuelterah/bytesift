//! Deterministic synthetic logs.
//!
//! M1 ships a plain background-traffic generator so the I/O benchmarks have
//! data. The scripted `payments-502` incident from the spec lands in M4 on top
//! of this.
//!
//! Determinism rules: a hand-rolled SplitMix64 PRNG (no dependency whose
//! output could change across versions), no wall clock, no hash-map
//! iteration. The same seed and size give the same bytes on every platform.

use std::io::{self, Write};

/// Fixed epoch for generated timestamps: 2026-11-28T08:00:00Z, in ms.
pub const EPOCH_MS: i64 = 1_795_852_800_000;
/// Generated logs span six hours.
pub const WINDOW_MS: i64 = 6 * 60 * 60 * 1000;

#[derive(Debug, Clone, Copy)]
pub struct SplitMix64(u64);

impl SplitMix64 {
    pub fn new(seed: u64) -> Self {
        Self(seed)
    }
    pub fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    /// Uniform in [0, 1).
    pub fn next_f64(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 / (1u64 << 53) as f64
    }
    pub fn below(&mut self, n: u64) -> u64 {
        self.next_u64() % n
    }
    pub fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[self.below(items.len() as u64) as usize]
    }
}

const SERVICES: &[&str] = &["api-gateway", "payments", "ledger", "auth", "healthcheck"];
const PATHS: &[&str] = &[
    "/api/v2/payments/authorize",
    "/api/v2/payments/capture",
    "/api/v2/accounts/balance",
    "/api/v1/auth/token",
    "/healthz",
];
const OK_MSGS: &[&str] = &["request completed", "cache hit", "token issued", "ok"];
const WARN_MSGS: &[&str] = &["slow upstream response", "retrying request", "cache miss"];
const ERR_MSGS: &[&str] = &[
    "connection reset by peer",
    "upstream returned 503",
    "validation failed",
];

/// Average bytes per generated line, used to spread timestamps evenly.
const AVG_LINE: u64 = 180;

/// Write about `target_bytes` of JSONL to `out`. Returns lines written.
pub fn generate_jsonl<W: Write>(seed: u64, target_bytes: u64, out: &mut W) -> io::Result<u64> {
    let mut rng = SplitMix64::new(seed);
    let expected = (target_bytes / AVG_LINE).max(1);
    let step = WINDOW_MS as f64 / expected as f64;
    let mut written = 0u64;
    let mut lines = 0u64;
    let mut line = String::with_capacity(320);
    while written < target_bytes {
        let ts = EPOCH_MS + (lines as f64 * step) as i64;
        let service = *rng.pick(SERVICES);
        let path = if service == "healthcheck" {
            "/healthz"
        } else {
            *rng.pick(PATHS)
        };
        let roll = rng.next_f64();
        let (level, status, msg) = if roll < 0.01 {
            ("ERROR", *rng.pick(&[500u16, 502, 503]), *rng.pick(ERR_MSGS))
        } else if roll < 0.05 {
            ("WARN", *rng.pick(&[200u16, 429]), *rng.pick(WARN_MSGS))
        } else {
            (
                "INFO",
                *rng.pick(&[200u16, 200, 200, 201, 204]),
                *rng.pick(OK_MSGS),
            )
        };
        // Log-normal-ish latency: mostly tens of ms, long tail.
        let latency = (8.0 + 40.0 * (-(1.0 - rng.next_f64()).ln()).powf(1.6)).round() as u64;
        line.clear();
        use std::fmt::Write as _;
        let _ = writeln!(
            line,
            "{{\"ts\":\"{}\",\"level\":\"{}\",\"service\":\"{}\",\"status\":{},\"latency_ms\":{},\"path\":\"{}\",\"trace_id\":\"{:016x}\",\"message\":\"{}\"}}",
            rfc3339_ms(ts),
            level,
            service,
            status,
            latency,
            path,
            rng.next_u64(),
            msg
        );
        out.write_all(line.as_bytes())?;
        written += line.len() as u64;
        lines += 1;
    }
    Ok(lines)
}

/// Format epoch milliseconds as `YYYY-MM-DDTHH:MM:SS.mmmZ` (UTC).
pub fn rfc3339_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let milli = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{milli:03}Z",
        sod / 3600,
        (sod % 3600) / 60,
        sod % 60
    )
}

/// Howard Hinnant's days-to-civil algorithm.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn epoch_formats_correctly() {
        assert_eq!(rfc3339_ms(EPOCH_MS), "2026-11-28T08:00:00.000Z");
        assert_eq!(rfc3339_ms(0), "1970-01-01T00:00:00.000Z");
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
}
