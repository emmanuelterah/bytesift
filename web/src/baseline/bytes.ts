/** Small helpers for working with text as UTF-8 bytes, as the engine does. */

/**
 * Unicode White_Space, as the engine's readers trim and split by: tab to
 * carriage return, space, next line, no-break space, ogham space, the
 * U+2000 to U+200A spaces, line and paragraph separators, narrow no-break,
 * medium mathematical and ideographic spaces.
 */
export const WHITE_SPACE = String.fromCharCode(
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
);

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });
const strict = new TextDecoder("utf-8", { fatal: true });

/** `text` as UTF-8. */
export function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}

/** `bytes` as text, invalid sequences replaced by U+FFFD. */
export function lossy(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

/** `bytes` as text, or `null` if they aren't valid UTF-8. */
export function strictText(bytes: Uint8Array): string | null {
  try {
    return strict.decode(bytes);
  } catch {
    return null;
  }
}

/** Each byte as one character, so a JavaScript pattern can match bytes. */
export function latin1(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return out;
}

/** Whether two byte strings are the same. */
export function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** -1, 0 or 1 as `a` sorts before, with, or after `b`, byte by byte. */
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

/** Whether `needle` appears in `hay`; an empty needle always does. */
export function contains(hay: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0) return true;
  const first = needle[0]!;
  const last = hay.length - needle.length;
  outer: for (let i = 0; i <= last; i++) {
    if (hay[i] !== first) continue;
    for (let j = 1; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

/** A to Z lowered; every other byte as it is. */
function lowerAscii(byte: number): number {
  return byte >= 65 && byte <= 90 ? byte + 32 : byte;
}

/** Whether `needle` appears in `hay`, ignoring the case of A to Z. */
export function containsAnyCase(hay: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0) return true;
  const last = hay.length - needle.length;
  outer: for (let i = 0; i <= last; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (lowerAscii(hay[i + j]!) !== lowerAscii(needle[j]!)) continue outer;
    }
    return true;
  }
  return false;
}
