/**
 * Reading timestamps, as the engine's rules describe:
 * - RFC 3339 and its relaxations: a space or lower-case `t` before the time,
 *   `,` or `.` before a fraction (first three digits kept, rounded down),
 *   offsets `Z`, `±HH:MM`, `±HHMM`, `±HH`, or none for UTC;
 * - Unix time as digits, the unit told by the count: 9–11 seconds (with an
 *   optional fraction), 12–14 milliseconds, 15–17 microseconds, 18–19
 *   nanoseconds;
 * - access-log time, `DD/Mon/YYYY:HH:MM:SS ±HHMM`, optionally in brackets.
 * Calendar parts are checked: no 31 April, no hour 24; second 60 is allowed.
 */

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Milliseconds since 1970 (UTC) for `bytes`, or `null` if they aren't a time. */
export function parseTimestamp(bytes: Uint8Array): number | null {
  let start = 0;
  let end = bytes.length;
  while (start < end && isSpace(bytes[start]!)) start++;
  while (end > start && isSpace(bytes[end - 1]!)) end--;
  // Longer than any form that can be read.
  if (end - start > 64) return null;
  const text = String.fromCharCode(...bytes.subarray(start, end));
  if (text === "") return null;
  if (text.startsWith("[")) {
    return text.endsWith("]") ? accessLog(text.slice(1, -1)) : null;
  }
  if (!isDigit(text[0]!)) return null;
  if (text[4] === "-") return rfc3339(text);
  if (text[2] === "/") return accessLog(text);
  return unix(text);
}

/** Space, tab, line feed, form feed or carriage return: not vertical tab. */
function isSpace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d;
}

function isDigit(c: string): boolean {
  return c >= "0" && c <= "9";
}

/** `text` if it is 1 to 19 digits, as a BigInt. */
function digits(text: string): bigint | null {
  return /^\d{1,19}$/.test(text) ? BigInt(text) : null;
}

/** `len` digits at `at`, as a number. */
function numberAt(text: string, at: number, len: number): number | null {
  const part = text.slice(at, at + len);
  return part.length === len && /^\d+$/.test(part) ? Number(part) : null;
}

const I64_MAX = 9223372036854775807n;

function unix(text: string): number | null {
  const dot = text.indexOf(".");
  const whole = dot < 0 ? text : text.slice(0, dot);
  const fraction = dot < 0 ? null : text.slice(dot + 1);
  const value = digits(whole);
  if (value === null || value > I64_MAX) return null;
  const n = whole.length;
  if (n >= 9 && n <= 11) {
    let ms = 0;
    if (fraction !== null) {
      if (!/^\d{1,19}$/.test(fraction)) return null;
      ms = Number((fraction + "000").slice(0, 3));
    }
    return Number(value * 1000n) + ms;
  }
  if (n >= 12 && n <= 14) {
    return fraction === null || digits(fraction) !== null ? Number(value) : null;
  }
  if (n >= 15 && n <= 17 && fraction === null) return Number(value / 1000n);
  if (n >= 18 && n <= 19 && fraction === null) return Number(value / 1000000n);
  return null;
}

function rfc3339(text: string): number | null {
  const year = numberAt(text, 0, 4);
  const month = numberAt(text, 5, 2);
  const day = numberAt(text, 8, 2);
  const hour = numberAt(text, 11, 2);
  const minute = numberAt(text, 14, 2);
  const second = numberAt(text, 17, 2);
  if (text[7] !== "-" || text[13] !== ":" || text[16] !== ":") return null;
  if (!["T", "t", " "].includes(text[10] ?? "")) return null;
  if ([year, month, day, hour, minute, second].includes(null)) return null;
  let rest = text.slice(19);
  let ms = 0;
  if (rest.startsWith(".") || rest.startsWith(",")) {
    const run = /^\d*/.exec(rest.slice(1))![0];
    if (run.length === 0 || run.length > 19) return null;
    ms = Number((run + "000").slice(0, 3));
    rest = rest.slice(1 + run.length);
  }
  const offset = offsetMinutes(rest);
  if (offset === null) return null;
  const local = civil(year!, month!, day!, hour!, minute!, second!);
  return local === null ? null : local + ms - offset * 60000;
}

function accessLog(text: string): number | null {
  if (text.length !== 26) return null;
  const day = numberAt(text, 0, 2);
  const month = MONTHS.indexOf(text.slice(3, 6).toLowerCase()) + 1;
  const year = numberAt(text, 7, 4);
  const hour = numberAt(text, 12, 2);
  const minute = numberAt(text, 15, 2);
  const second = numberAt(text, 18, 2);
  if (text[2] !== "/" || text[6] !== "/" || text[11] !== ":") return null;
  if (text[14] !== ":" || text[17] !== ":" || text[20] !== " ") return null;
  if (month === 0 || [day, year, hour, minute, second].includes(null)) return null;
  const offset = offsetMinutes(text.slice(21));
  if (offset === null) return null;
  const local = civil(year!, month, day!, hour!, minute!, second!);
  return local === null ? null : local - offset * 60000;
}

/** Minutes east of UTC: `Z`, `±HH:MM`, `±HHMM`, `±HH`, or nothing. */
function offsetMinutes(text: string): number | null {
  if (text === "" || text === "Z" || text === "z") return 0;
  const m = /^([+-])(\d\d)(?::?(\d\d))?$/.exec(text);
  if (!m) return null;
  // `+03:` and the like don't match; `+0300` and `+03:00` do.
  if (text.length === 4 || text.length === 6 && text[3] !== ":") return null;
  const hours = Number(m[2]);
  const minutes = Number(m[3] ?? "0");
  if (hours > 23 || minutes > 59) return null;
  return (m[1] === "-" ? -1 : 1) * (hours * 60 + minutes);
}

/** Milliseconds since 1970 for a checked UTC calendar time. */
function civil(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | null {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (days === undefined || day < 1 || day > days) return null;
  if (hour > 23 || minute > 59 || second > 60) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  return date.getTime();
}
