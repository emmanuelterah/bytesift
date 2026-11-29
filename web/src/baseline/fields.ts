/**
 * Reading a record's top-level fields: JSON objects, logfmt pairs and CSV
 * columns. Reading stops at the first thing that doesn't fit the format, and
 * the fields before it still count.
 */

import { lossy, same, utf8 } from "./bytes";

/** How a value was written, which decides how its text is decoded. */
export type Kind =
  | "quoted"
  | "escaped"
  | "doubled"
  | "bare"
  | "number"
  | "bool"
  | "null"
  | "object"
  | "array"
  | "flag";

/** One field: its key (a name, or a CSV column) and its value. */
export interface Field {
  /** The key as written, for JSON and logfmt; `null` for CSV. */
  key: Uint8Array | null;
  /** The key has backslash escapes. */
  keyEscaped: boolean;
  /** The CSV column, counting from 0; -1 otherwise. */
  column: number;
  kind: Kind;
  /** The value as written, without a string's quotes. */
  raw: Uint8Array;
}

export type Format = "jsonl" | "logfmt" | "csv" | "text";

/** The fields of `record`, in order, as far as they can be read. */
export function readFields(record: Uint8Array, format: Format): Field[] {
  switch (format) {
    case "jsonl":
      return jsonFields(record);
    case "logfmt":
      return logfmtFields(record);
    case "csv":
      return csvFields(record);
    default:
      return [];
  }
}

/** A name to look fields up by, as text and as UTF-8. */
export interface KeyName {
  text: string;
  bytes: Uint8Array;
}

/** `name`, ready for {@link keyIs}. */
export function keyName(name: string): KeyName {
  return { text: name, bytes: utf8(name) };
}

/** Whether the field's key is `name`: decoded if it has escapes, else as written. */
export function keyIs(field: Field, name: KeyName): boolean {
  if (field.key === null) return false;
  if (field.keyEscaped) return lossy(decodeEscapes(field.key)) === name.text;
  return same(field.key, name.bytes);
}

/** The key's text, escapes decoded. */
export function keyText(field: Field): Uint8Array {
  if (field.key === null) return new Uint8Array();
  return field.keyEscaped ? utf8(lossy(decodeEscapes(field.key))) : utf8(lossy(field.key));
}

/** The value's text, decoded the way its kind is written. */
export function valueText(field: Field): Uint8Array {
  switch (field.kind) {
    case "escaped":
      return utf8(lossy(decodeEscapes(field.raw)));
    case "doubled": {
      const text = lossy(field.raw);
      return text.includes('""') ? utf8(text.replaceAll('""', '"')) : field.raw;
    }
    case "flag":
      return utf8("true");
    default:
      return field.raw;
  }
}

/** JSON whitespace: space, tab, line feed, carriage return. */
function isJsonSpace(b: number | undefined): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

/**
 * The end of the string whose opening quote is at `at` (just past its
 * closing quote), and whether it has escapes. A backslash always takes the
 * next byte with it. `null` if it never closes.
 */
function stringEnd(bytes: Uint8Array, at: number): [number, boolean] | null {
  let escaped = false;
  for (let i = at + 1; i < bytes.length; i++) {
    if (bytes[i] === 0x5c) {
      escaped = true;
      i++;
    } else if (bytes[i] === 0x22) {
      return [i + 1, escaped];
    }
  }
  return null;
}

function jsonFields(bytes: Uint8Array): Field[] {
  const fields: Field[] = [];
  let i = 0;
  const skip = () => {
    while (isJsonSpace(bytes[i])) i++;
  };
  skip();
  if (bytes[i] !== 0x7b) return fields;
  i++;
  skip();
  if (bytes[i] === 0x7d) return fields;
  for (;;) {
    skip();
    if (bytes[i] !== 0x22) return fields;
    const keyEnd = stringEnd(bytes, i);
    if (!keyEnd) return fields;
    const key = bytes.subarray(i + 1, keyEnd[0] - 1);
    i = keyEnd[0];
    skip();
    if (bytes[i] !== 0x3a) return fields;
    i++;
    skip();
    const value = jsonValue(bytes, i);
    if (!value) return fields;
    fields.push({ key, keyEscaped: keyEnd[1], column: -1, kind: value.kind, raw: value.raw });
    i = value.end;
    skip();
    if (bytes[i] === 0x2c) {
      i++;
      continue;
    }
    // A `}` ends the object; anything else is an error. Either way, done.
    return fields;
  }
}

/** The JSON value at `at`: its kind, raw text and end. */
function jsonValue(
  bytes: Uint8Array,
  at: number,
): { kind: Kind; raw: Uint8Array; end: number } | null {
  const b = bytes[at];
  if (b === 0x22) {
    const end = stringEnd(bytes, at);
    if (!end) return null;
    const kind = end[1] ? "escaped" : "quoted";
    return { kind, raw: bytes.subarray(at + 1, end[0] - 1), end: end[0] };
  }
  if (b === 0x7b || b === 0x5b) {
    // Brackets of either shape count alike; strings inside are skipped.
    let depth = 0;
    for (let i = at; i < bytes.length; i++) {
      const c = bytes[i];
      if (c === 0x22) {
        const end = stringEnd(bytes, i);
        if (!end) return null;
        i = end[0] - 1;
      } else if (c === 0x7b || c === 0x5b) {
        depth++;
      } else if (c === 0x7d || c === 0x5d) {
        depth--;
        if (depth === 0) {
          const kind = b === 0x7b ? "object" : "array";
          return { kind, raw: bytes.subarray(at, i + 1), end: i + 1 };
        }
      }
    }
    return null;
  }
  for (const [word, kind] of [
    ["true", "bool"],
    ["false", "bool"],
    ["null", "null"],
  ] as const) {
    if (b === word.charCodeAt(0)) {
      const raw = bytes.subarray(at, at + word.length);
      return same(raw, utf8(word)) ? { kind, raw, end: at + word.length } : null;
    }
  }
  if (b === 0x2d || (b !== undefined && b >= 0x30 && b <= 0x39)) {
    let end = at;
    while (end < bytes.length && /[0-9+\-.eE]/.test(String.fromCharCode(bytes[end]!))) end++;
    return { kind: "number", raw: bytes.subarray(at, end), end };
  }
  return null;
}

/** A logfmt key or bare value byte: above space, not `=` or `"`. */
function isIdent(b: number | undefined): boolean {
  return b !== undefined && b > 0x20 && b !== 0x3d && b !== 0x22;
}

function logfmtFields(bytes: Uint8Array): Field[] {
  const fields: Field[] = [];
  let i = 0;
  for (;;) {
    while (i < bytes.length && !isIdent(bytes[i])) i++;
    const keyStart = i;
    while (isIdent(bytes[i])) i++;
    if (i === keyStart) return fields;
    const key = bytes.subarray(keyStart, i);
    if (bytes[i] !== 0x3d) {
      fields.push({ key, keyEscaped: false, column: -1, kind: "flag", raw: new Uint8Array() });
      continue;
    }
    i++;
    if (bytes[i] === 0x22) {
      const end = stringEnd(bytes, i);
      if (!end) return fields;
      const kind = end[1] ? "escaped" : "quoted";
      const raw = bytes.subarray(i + 1, end[0] - 1);
      fields.push({ key, keyEscaped: false, column: -1, kind, raw });
      i = end[0];
    } else {
      const start = i;
      while (isIdent(bytes[i])) i++;
      const raw = bytes.subarray(start, i);
      fields.push({ key, keyEscaped: false, column: -1, kind: "bare", raw });
    }
  }
}

function csvFields(bytes: Uint8Array): Field[] {
  const fields: Field[] = [];
  let start = 0;
  let quoted = false;
  const push = (end: number) => {
    const value = bytes.subarray(start, end);
    const wrapped = value.length >= 2 && value[0] === 0x22 && value[value.length - 1] === 0x22;
    fields.push({
      key: null,
      keyEscaped: false,
      column: fields.length,
      kind: wrapped ? "doubled" : "bare",
      raw: wrapped ? value.subarray(1, value.length - 1) : value,
    });
  };
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x22) quoted = !quoted;
    else if (bytes[i] === 0x2c && !quoted) {
      push(i);
      start = i + 1;
    }
  }
  push(bytes.length);
  return fields;
}

/** One-letter escapes, by the letter's byte. */
const SIMPLE_ESCAPES: Record<number, string> = {
  0x6e: "\n",
  0x74: "\t",
  0x72: "\r",
  0x62: "\b",
  0x66: "\f",
};

/**
 * Decodes JSON-style backslash escapes: the usual one-letter ones, `\uXXXX`
 * with surrogate pairs joined, and any other ASCII character standing for
 * itself. Escapes that can't be decoded become U+FFFD.
 */
export function decodeEscapes(raw: Uint8Array): Uint8Array {
  const out: number[] = [];
  const push = (text: string) => out.push(...utf8(text));
  for (let i = 0; i < raw.length; i++) {
    const b = raw[i]!;
    if (b !== 0x5c) {
      out.push(b);
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) {
      push("\\");
      continue;
    }
    if (SIMPLE_ESCAPES[next] !== undefined) {
      push(SIMPLE_ESCAPES[next]);
      i++;
    } else if (next === 0x75) {
      const hex = (from: number) => {
        const text = String.fromCharCode(...raw.subarray(from, from + 4));
        return /^[0-9a-fA-F]{4}$/.test(text) ? parseInt(text, 16) : null;
      };
      const high = hex(i + 2);
      if (high === null) {
        push("�");
        i += 1;
        continue;
      }
      const low = raw[i + 6] === 0x5c && raw[i + 7] === 0x75 ? hex(i + 8) : null;
      if (high >= 0xd800 && high < 0xdc00 && low !== null && low >= 0xdc00 && low < 0xe000) {
        push(String.fromCodePoint(0x10000 + ((high - 0xd800) << 10) + (low - 0xdc00)));
        i += 11;
      } else {
        // A lone surrogate isn't a character.
        push(high >= 0xd800 && high < 0xe000 ? "�" : String.fromCharCode(high));
        i += 5;
      }
    } else if (next < 0x80) {
      out.push(next);
      i++;
    } else {
      // A backslash before a non-ASCII byte: U+FFFD, and the byte is kept.
      push("�");
    }
  }
  return Uint8Array.from(out);
}
