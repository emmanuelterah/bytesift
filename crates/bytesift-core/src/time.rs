//! Reading and writing timestamps, as milliseconds since 1970-01-01 UTC.
//!
//! Understood forms:
//! - RFC 3339 and its common relaxations: `2026-11-28T08:00:00.152Z`, a space
//!   or lower-case `t` before the time, `,` before the fraction (Python's
//!   logging), offsets as `+03:00`, `+0300` or `+03`. No offset reads as UTC.
//! - Unix time as digits, the unit told by length: 9–11 digits are seconds
//!   (1973 to 5138, with an optional fraction), 12–14 milliseconds, 15–17
//!   microseconds, 18–19 nanoseconds. Shorter numbers are not timestamps, so
//!   status codes and durations are never mistaken for 1970.
//! - Web-server access logs: `28/Nov/2026:08:00:00 +0000`, brackets optional.
//!
//! A leap second (`:60`) reads as the first moment of the next minute.

const MS_PER_DAY: i64 = 86_400_000;

/// English month abbreviations, as access logs write them.
const MONTHS: [&[u8; 3]; 12] = [
    b"jan", b"feb", b"mar", b"apr", b"may", b"jun", b"jul", b"aug", b"sep", b"oct", b"nov", b"dec",
];

/// Parses `text` in any understood form. `None` if it is not one, or names a
/// date that doesn't exist.
pub fn parse_timestamp(text: &[u8]) -> Option<i64> {
    let text = text.trim_ascii();
    match text.first()? {
        b'0'..=b'9' if text.get(4) == Some(&b'-') => parse_rfc3339(text),
        b'0'..=b'9' if text.get(2) == Some(&b'/') => parse_access_log(text),
        b'0'..=b'9' => parse_unix(text),
        b'[' => parse_access_log(text.strip_prefix(b"[")?.strip_suffix(b"]")?),
        _ => None,
    }
}

/// Unix time as digits, unit told by length; see the module docs.
fn parse_unix(text: &[u8]) -> Option<i64> {
    let (whole, fraction) = match text.iter().position(|&b| b == b'.') {
        Some(dot) => (text.get(..dot)?, Some(text.get(dot + 1..)?)),
        None => (text, None),
    };
    let value = i64::try_from(digits(whole)?).ok()?;
    match whole.len() {
        9..=11 => {
            let ms = match fraction {
                Some(f) => i64::from(fraction_ms(f)?),
                None => 0,
            };
            value.checked_mul(1000)?.checked_add(ms)
        }
        // Sub-millisecond fractions of these units are dropped.
        12..=14 if fraction.map_or(true, |f| digits(f).is_some()) => Some(value),
        15..=17 if fraction.is_none() => Some(value / 1000),
        18..=19 if fraction.is_none() => Some(value / 1_000_000),
        _ => None,
    }
}

/// `YYYY-MM-DD[T ]HH:MM:SS[.fff][Z|±HH:MM|±HHMM|±HH]`.
fn parse_rfc3339(text: &[u8]) -> Option<i64> {
    let year = number_at(text, 0, 4)?;
    expect(text, 4, b'-')?;
    let month = number_at(text, 5, 2)?;
    expect(text, 7, b'-')?;
    let day = number_at(text, 8, 2)?;
    if !matches!(text.get(10)?, b'T' | b't' | b' ') {
        return None;
    }
    let hour = number_at(text, 11, 2)?;
    expect(text, 13, b':')?;
    let minute = number_at(text, 14, 2)?;
    expect(text, 16, b':')?;
    let second = number_at(text, 17, 2)?;

    let mut rest = text.get(19..)?;
    let mut ms = 0;
    if let Some((&(b'.' | b','), after)) = rest.split_first() {
        let len = after.iter().take_while(|b| b.is_ascii_digit()).count();
        ms = fraction_ms(after.get(..len)?)?;
        rest = after.get(len..)?;
    }
    let offset_minutes = parse_offset(rest)?;
    let local = civil_ms(year, month, day, hour, minute, second)? + i64::from(ms);
    Some(local - i64::from(offset_minutes) * 60_000)
}

/// `DD/Mon/YYYY:HH:MM:SS ±HHMM`, the time format of Apache and nginx logs.
fn parse_access_log(text: &[u8]) -> Option<i64> {
    let day = number_at(text, 0, 2)?;
    expect(text, 2, b'/')?;
    let name = text.get(3..6)?.to_ascii_lowercase();
    let month = MONTHS.iter().position(|m| m.as_slice() == name)? as u32 + 1;
    expect(text, 6, b'/')?;
    let year = number_at(text, 7, 4)?;
    expect(text, 11, b':')?;
    let hour = number_at(text, 12, 2)?;
    expect(text, 14, b':')?;
    let minute = number_at(text, 15, 2)?;
    expect(text, 17, b':')?;
    let second = number_at(text, 18, 2)?;
    expect(text, 20, b' ')?;
    let offset_minutes = parse_offset(text.get(21..)?).filter(|_| text.len() == 26)?;
    let local = civil_ms(year, month, day, hour, minute, second)?;
    Some(local - i64::from(offset_minutes) * 60_000)
}

/// Minutes east of UTC for `Z`, `±HH:MM`, `±HHMM`, `±HH` or nothing (UTC).
/// `None` for anything else, including trailing text.
fn parse_offset(text: &[u8]) -> Option<i32> {
    let (sign, rest) = match text.split_first() {
        None => return Some(0),
        Some((b'Z' | b'z', [])) => return Some(0),
        Some((b'+', rest)) => (1, rest),
        Some((b'-', rest)) => (-1, rest),
        Some(_) => return None,
    };
    let hours = number_at(rest, 0, 2)?;
    let minutes = match rest.len() {
        2 => 0,
        4 => number_at(rest, 2, 2)?,
        5 if rest.get(2) == Some(&b':') => number_at(rest, 3, 2)?,
        _ => return None,
    };
    if hours > 23 || minutes > 59 {
        return None;
    }
    Some(sign * (hours * 60 + minutes) as i32)
}

/// Milliseconds since 1970 for a UTC calendar time, checking every part.
fn civil_ms(year: u32, month: u32, day: u32, hour: u32, minute: u32, second: u32) -> Option<i64> {
    let valid = (1..=12).contains(&month)
        && day >= 1
        && day <= days_in_month(year, month)
        && hour < 24
        && minute < 60
        && second <= 60;
    if !valid {
        return None;
    }
    let days = days_from_civil(i64::from(year), month, day);
    let seconds = i64::from(hour * 3600 + minute * 60 + second);
    Some(days * MS_PER_DAY + seconds * 1000)
}

fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Days since 1970-01-01, by Howard Hinnant's `days_from_civil` algorithm.
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let year_of_era = y.rem_euclid(400);
    let mp = i64::from((month + 9) % 12);
    let day_of_year = (153 * mp + 2) / 5 + i64::from(day) - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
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

/// Like `2026-11-28T08:00:00.000Z`.
pub fn format_timestamp(ms: i64) -> String {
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

/// The first three digits of a fraction as milliseconds, rounded down. `None`
/// if it is empty or not all digits.
fn fraction_ms(fraction: &[u8]) -> Option<u32> {
    digits(fraction)?;
    let mut ms = 0;
    for place in 0..3 {
        let digit = fraction.get(place).map_or(0, |b| u32::from(b - b'0'));
        ms = ms * 10 + digit;
    }
    Some(ms)
}

/// `len` digits at `at` as a number.
fn number_at(text: &[u8], at: usize, len: usize) -> Option<u32> {
    u32::try_from(digits(text.get(at..at + len)?)?).ok()
}

/// All of `text` as a number, if it is 1 to 19 digits.
fn digits(text: &[u8]) -> Option<u64> {
    if text.is_empty() || text.len() > 19 {
        return None;
    }
    text.iter().try_fold(0u64, |n, &b| {
        b.is_ascii_digit().then(|| n * 10 + u64::from(b - b'0'))
    })
}

fn expect(text: &[u8], at: usize, byte: u8) -> Option<()> {
    (text.get(at) == Some(&byte)).then_some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const EPOCH: i64 = 1_795_852_800_000; // 2026-11-28T08:00:00Z

    fn ts(text: &str) -> Option<i64> {
        parse_timestamp(text.as_bytes())
    }

    #[test]
    fn rfc3339_and_its_relaxations() {
        assert_eq!(ts("2026-11-28T08:00:00Z"), Some(EPOCH));
        assert_eq!(ts("2026-11-28t08:00:00z"), Some(EPOCH));
        assert_eq!(ts("2026-11-28 08:00:00"), Some(EPOCH));
        assert_eq!(ts("2026-11-28T08:00:00.152Z"), Some(EPOCH + 152));
        assert_eq!(ts("2026-11-28T08:00:00.1529999Z"), Some(EPOCH + 152));
        assert_eq!(ts("2026-11-28 08:00:00,5"), Some(EPOCH + 500));
        assert_eq!(ts("2026-11-28T11:00:00+03:00"), Some(EPOCH));
        assert_eq!(ts("2026-11-28T11:00:00+0300"), Some(EPOCH));
        assert_eq!(ts("2026-11-28T05:30:00-02:30"), Some(EPOCH));
        assert_eq!(ts("2026-11-28T11:00:00+03"), Some(EPOCH));
        assert_eq!(ts("  2026-11-28T08:00:00Z "), Some(EPOCH));
    }

    #[test]
    fn impossible_dates_and_trailing_text_are_rejected() {
        for bad in [
            "2026-02-29T00:00:00Z",
            "2026-13-01T00:00:00Z",
            "2026-11-31T00:00:00Z",
            "2026-11-28T24:00:00Z",
            "2026-11-28T08:00:00Zx",
            "2026-11-28T08:00:00+3:00",
            "2026-11-28",
            "2026-11-28T08:00",
            "2026-11-28T08:00:00.Z",
        ] {
            assert_eq!(ts(bad), None, "{bad}");
        }
        assert!(ts("2024-02-29T00:00:00Z").is_some());
        assert_eq!(ts("2026-11-28T07:59:60Z"), Some(EPOCH));
    }

    #[test]
    fn unix_time_unit_follows_length() {
        assert_eq!(ts("1795852800"), Some(EPOCH));
        assert_eq!(ts("1795852800.152"), Some(EPOCH + 152));
        assert_eq!(ts("1795852800152"), Some(EPOCH + 152));
        assert_eq!(ts("1795852800152999"), Some(EPOCH + 152));
        assert_eq!(ts("1795852800152999999"), Some(EPOCH + 152));
        for not_time in [
            "200",
            "41",
            "12345678",
            "1795852800.",
            "17958528001529999999",
            "-1",
        ] {
            assert_eq!(ts(not_time), None, "{not_time}");
        }
    }

    #[test]
    fn access_log_time() {
        assert_eq!(ts("28/Nov/2026:08:00:00 +0000"), Some(EPOCH));
        assert_eq!(ts("[28/nov/2026:11:00:00 +0300]"), Some(EPOCH));
        assert_eq!(ts("28/Nov/2026:08:00:00"), None);
        assert_eq!(ts("28/Foo/2026:08:00:00 +0000"), None);
    }

    #[test]
    fn formatting_round_trips() {
        for ms in [0, EPOCH + 152, 951_782_400_000, -86_400_000] {
            assert_eq!(ts(&format_timestamp(ms)), Some(ms));
        }
        assert_eq!(format_timestamp(EPOCH), "2026-11-28T08:00:00.000Z");
    }

    #[test]
    fn calendar_conversion_agrees_both_ways() {
        for days in (-800_000..800_000).step_by(997) {
            let (y, m, d) = civil_from_days(days);
            assert_eq!(days_from_civil(y, m, d), days);
        }
    }
}
