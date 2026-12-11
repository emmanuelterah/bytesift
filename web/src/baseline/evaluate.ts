/**
 * What a search matches, decided record by record from each field's decoded
 * text, by the rules in the architecture doc's "What a condition means".
 */

import {
  compareBytes,
  contains,
  containsAnyCase,
  latin1,
  same,
  strictText,
  utf8,
  WHITE_SPACE,
} from "./bytes";
import { keyIs, keyName, keyText, readFields, valueText, type Field, type Format } from "./fields";
import { SearchMistake, type Check, type FieldRef, type Node, type Op, type Value } from "./query";
import { parseTimestamp } from "./time";

/** What a search needs to know about the file. */
export interface FileInfo {
  format: Format;
  /** A CSV file's column names. */
  header: string[] | null;
  /** The field `@ts` stands for. */
  timestamp: string | null;
}

/** A record, with its fields read once and kept for later searches. */
export interface Record_ {
  bytes: Uint8Array;
  fields?: Field[];
}

/** Regular expressions one search may have, as in the engine. */
const MAX_PATTERNS = 16;

/** Prepares `node` for testing records of the file `info` describes. */
export function compile(node: Node, info: FileInfo): (record: Record_) => boolean {
  let patterns = 0;
  const build = (n: Node): ((r: Record_) => boolean) => {
    switch (n.type) {
      case "and": {
        const parts = n.parts.map(build);
        return (r) => parts.every((p) => p(r));
      }
      case "or": {
        const parts = n.parts.map(build);
        return (r) => parts.some((p) => p(r));
      }
      case "not": {
        const inner = build(n.inner);
        return (r) => !inner(r);
      }
      case "text": {
        const needle = utf8(n.text);
        return (r) => contains(r.bytes, needle) || fieldsOf(r, info).some(
          (f) => contains(keyText(f), needle) || contains(valueText(f), needle),
        );
      }
      case "test": {
        if (n.check.type === "matches" && ++patterns > MAX_PATTERNS) {
          throw new SearchMistake("too many regular expressions");
        }
        const find = locate(n.field, info);
        const holds = condition(n.check);
        return (r) => {
          const field = find(r);
          return field !== null && holds(valueText(field));
        };
      }
    }
  };
  return build(node);
}

function fieldsOf(record: Record_, info: FileInfo): Field[] {
  record.fields ??= readFields(record.bytes, info.format);
  return record.fields;
}

/** How to find `ref`'s value in a record: the first field it names. */
export function locate(ref: FieldRef, info: FileInfo): (r: Record_) => Field | null {
  const named = (name: string): ((r: Record_) => Field | null) => {
    if (info.format === "csv") {
      const column = info.header?.indexOf(name) ?? -1;
      if (column < 0) return () => null;
      return (r) => fieldsOf(r, info).find((f) => f.column === column) ?? null;
    }
    const key = keyName(name);
    return (r) => fieldsOf(r, info).find((f) => keyIs(f, key)) ?? null;
  };
  if (ref.type === "ts") {
    if (info.timestamp === null) throw new SearchMistake("no timestamp field");
    return named(info.timestamp);
  }
  if (ref.type === "name") return named(ref.name);
  const whole = ref.parts.join(".");
  if (info.format !== "jsonl") return named(whole);
  const wholeKey = keyName(whole);
  const parts = ref.parts.map(keyName);
  // A key with the whole dotted name if there is one, else nested objects.
  return (r) => {
    const fields = fieldsOf(r, info);
    const flat = fields.find((f) => keyIs(f, wholeKey));
    if (flat) return flat;
    let current = fields.find((f) => keyIs(f, parts[0]!) && f.kind === "object");
    for (const part of parts.slice(1)) {
      if (!current || current.kind !== "object") return null;
      current = readFields(current.raw, "jsonl").find((f) => keyIs(f, part));
    }
    return current ?? null;
  };
}

const TRIM = new RegExp(`^[${WHITE_SPACE}]+|[${WHITE_SPACE}]+$`, "gu");

/** `bytes` read as a number: trimmed, starting with a digit, sign or dot. */
export function number(bytes: Uint8Array): number | null {
  const text = strictText(bytes)?.replace(TRIM, "");
  if (!text || !/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

const cmp = (a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0);

/** How `text` orders against `value`, or `null` if they can't be compared. */
function orderer(value: Value): (text: Uint8Array) => number | null {
  switch (value.type) {
    case "number":
      return (text) => {
        const n = number(text);
        return n === null ? null : cmp(n, value.n);
      };
    case "time":
      return (text) => {
        const t = parseTimestamp(text);
        return t === null ? null : cmp(t, value.ms);
      };
    case "bool":
      return (text) => {
        const b = same(text, utf8("true")) ? true : same(text, utf8("false")) ? false : null;
        return b === null ? null : cmp(Number(b), Number(value.b));
      };
    case "text": {
      const bytes = utf8(value.text);
      const asNumber = number(bytes);
      const asTime = parseTimestamp(bytes);
      return (text) => {
        if (asNumber !== null) {
          const n = number(text);
          if (n !== null) return cmp(n, asNumber);
        }
        if (asTime !== null) {
          const t = parseTimestamp(text);
          if (t !== null) return cmp(t, asTime);
        }
        return compareBytes(text, bytes);
      };
    }
  }
}

function holdsOp(op: Op, order: number | null): boolean {
  switch (op) {
    case "==":
      return order === 0;
    case "!=":
      return order !== 0;
    case ">":
      return order === 1;
    case ">=":
      return order === 1 || order === 0;
    case "<":
      return order === -1;
    case "<=":
      return order === -1 || order === 0;
  }
}

/** Whether a present field's decoded text satisfies `check`. */
function condition(check: Check): (text: Uint8Array) => boolean {
  switch (check.type) {
    case "compare": {
      const order = orderer(check.value);
      return (text) => holdsOp(check.op, order(text));
    }
    case "in": {
      const orders = check.values.map(orderer);
      return (text) => orders.some((o) => o(text) === 0);
    }
    case "contains": {
      const needle = utf8(check.text);
      if (check.anyCase) return (text) => containsAnyCase(text, needle);
      return (text) => contains(text, needle);
    }
    case "matches": {
      const regex = toJsRegex(check.pattern);
      return (text) => regex.test(latin1(text)) !== check.negated;
    }
    case "exists":
      return () => true;
  }
}

/**
 * A JavaScript pattern that matches bytes as the engine's ASCII-mode pattern
 * does, run on text whose characters are the bytes. Covers what both pattern
 * languages share: literals, classes, `\d \w \s \b` and their opposites,
 * groups, alternation, repetition, anchors, and `(?i)` at the very start.
 * Anything else, or an invalid pattern, is a mistake.
 */
export function toJsRegex(pattern: string): RegExp {
  let source = latin1(utf8(pattern));
  let flags = "";
  if (source.startsWith("(?i)")) {
    flags = "i";
    source = source.slice(4);
  }
  let out = "";
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (c === "\\") {
      const e = source[i + 1];
      if (e === undefined) throw new SearchMistake("invalid pattern");
      i++;
      if (e === "s") out += inClass ? "\\t\\n\\v\\f\\r " : "[\\t\\n\\v\\f\\r ]";
      else if (e === "S" && !inClass) out += "[^\\t\\n\\v\\f\\r ]";
      else if ("dDwWbB.\\/^$|?*+()[]{}-tnrfv".includes(e)) out += `\\${e}`;
      else throw new SearchMistake(`unsupported escape \\${e}`);
    } else if (inClass) {
      if (c === "]") inClass = false;
      out += c;
    } else if (c === "[") {
      inClass = true;
      out += c;
      // A `]` or `^]` right after the opening is a literal in both languages.
      if (source[i + 1] === "^") out += source[++i];
      if (source[i + 1] === "]") out += `\\${source[++i]}`;
    } else if (c === ".") {
      // Any byte but a line break; a JavaScript dot also refuses `\r`.
      out += "[^\\n]";
    } else if (c === "(" && source[i + 1] === "?" && source[i + 2] !== ":") {
      throw new SearchMistake("unsupported group");
    } else {
      out += c;
    }
  }
  try {
    return new RegExp(out, flags);
  } catch {
    throw new SearchMistake("invalid pattern");
  }
}
