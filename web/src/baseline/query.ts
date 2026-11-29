/**
 * Reading a search into a tree, following the grammar in the architecture
 * doc's appendix. Mistakes throw {@link SearchMistake}; unlike the engine's
 * reader, this one doesn't say where.
 */

import { utf8, WHITE_SPACE } from "./bytes";
import { parseTimestamp } from "./time";

export type Op = "==" | "!=" | ">" | ">=" | "<" | "<=";

export type FieldRef =
  | { type: "ts" }
  | { type: "name"; name: string }
  | { type: "path"; parts: string[] };

export type Value =
  | { type: "number"; n: number }
  | { type: "text"; text: string }
  | { type: "bool"; b: boolean }
  | { type: "time"; ms: number };

export type Check =
  | { type: "compare"; op: Op; value: Value }
  | { type: "in"; values: Value[] }
  | { type: "contains"; text: string; anyCase: boolean }
  | { type: "matches"; pattern: string; negated: boolean }
  | { type: "exists" };

export type Node =
  | { type: "and"; parts: Node[] }
  | { type: "or"; parts: Node[] }
  | { type: "not"; inner: Node }
  | { type: "text"; text: string }
  | { type: "test"; field: FieldRef; check: Check };

/** A search that can't be read. */
export class SearchMistake extends Error {}

const MAX_BYTES = 16 * 1024;
const MAX_DEPTH = 64;
const MAX_CONDITIONS = 1000;

type Token =
  | { t: "(" | ")" | "," | "=~" | "!~" }
  | { t: "op"; op: Op }
  | { t: "quoted"; text: string }
  | { t: "backticked"; name: string }
  | { t: "bare"; word: string };

const WHITE = new RegExp(`[${WHITE_SPACE}]`, "u");
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/u;
const ENDS_WORD = new Set(["(", ")", '"', "`", ",", "=", "!", "<", ">"]);

function mistake(): never {
  throw new SearchMistake("not a valid search");
}

function tokens(text: string): Token[] {
  const chars = Array.from(text);
  const out: Token[] = [];
  let i = 0;
  while (i < chars.length) {
    const c = chars[i]!;
    const next = chars[i + 1];
    if (WHITE.test(c)) {
      i++;
    } else if (c === "(" || c === ")" || c === ",") {
      out.push({ t: c });
      i++;
    } else if (c === "=" || c === "!") {
      if (next === "=") out.push({ t: "op", op: c === "=" ? "==" : "!=" });
      else if (next === "~") out.push({ t: c === "=" ? "=~" : "!~" });
      else mistake();
      i += 2;
    } else if (c === ">" || c === "<") {
      const op = (next === "=" ? `${c}=` : c) as Op;
      out.push({ t: "op", op });
      i += op.length;
    } else if (c === '"') {
      let value = "";
      i++;
      for (;;) {
        const d = chars[i];
        if (d === undefined) mistake();
        if (d === '"') break;
        if (d === "\\" && (chars[i + 1] === '"' || chars[i + 1] === "\\")) {
          value += chars[i + 1];
          i += 2;
        } else {
          value += d;
          i++;
        }
      }
      out.push({ t: "quoted", text: value });
      i++;
    } else if (c === "`") {
      const close = chars.indexOf("`", i + 1);
      if (close < 0 || close === i + 1) mistake();
      out.push({ t: "backticked", name: chars.slice(i + 1, close).join("") });
      i = close + 1;
    } else if (CONTROL.test(c)) {
      mistake();
    } else {
      let word = "";
      while (i < chars.length) {
        const d = chars[i]!;
        if (WHITE.test(d) || CONTROL.test(d) || ENDS_WORD.has(d)) break;
        word += d;
        i++;
      }
      out.push({ t: "bare", word });
    }
  }
  return out;
}

/** `word` with a to z raised; other letters as they are, as keywords compare. */
const upperAscii = (word: string) => word.replace(/[a-z]/g, (c) => c.toUpperCase());
const lowerAscii = (word: string) => word.replace(/[A-Z]/g, (c) => c.toLowerCase());
const isKeyword = (word: string, ...keywords: string[]) =>
  keywords.some((k) => upperAscii(word) === k);
const KEYWORDS = ["AND", "OR", "NOT", "CONTAINS", "ICONTAINS", "IN", "EXISTS"];
const CHECKS = ["CONTAINS", "ICONTAINS", "IN", "EXISTS"];

/** Whether `token` starts the check after a field. */
function startsCheck(token: Token | undefined): boolean {
  if (!token) return false;
  if (token.t === "op" || token.t === "=~" || token.t === "!~") return true;
  return token.t === "bare" && isKeyword(token.word, ...CHECKS);
}

/** Reads `text` into a tree, or `null` if it is blank. */
export function parseSearch(text: string): Node | null {
  if (utf8(text).length > MAX_BYTES) mistake();
  const list = tokens(text);
  if (list.length === 0) return null;
  let at = 0;
  let depth = 0;
  let conditions = 0;
  const peek = (ahead = 0) => list[at + ahead];
  const keyword = (token: Token | undefined, k: string) =>
    token?.t === "bare" && isKeyword(token.word, k);
  const count = () => {
    if (++conditions > MAX_CONDITIONS) mistake();
  };
  const enter = () => {
    if (++depth > MAX_DEPTH) mistake();
  };
  const boundary = () => {
    const token = peek();
    return !token || token.t === ")" || keyword(token, "AND") || keyword(token, "OR");
  };

  const or = (): Node => {
    const parts = [and()];
    while (keyword(peek(), "OR")) {
      at++;
      if (boundary()) mistake();
      parts.push(and());
    }
    return parts.length === 1 ? parts[0]! : { type: "or", parts };
  };

  const and = (): Node => {
    const parts = [not()];
    for (;;) {
      if (keyword(peek(), "AND")) {
        at++;
        if (boundary()) mistake();
      } else if (boundary()) {
        break;
      }
      parts.push(not());
    }
    return parts.length === 1 ? parts[0]! : { type: "and", parts };
  };

  const not = (): Node => {
    if (!keyword(peek(), "NOT")) return atom();
    enter();
    at++;
    if (boundary()) mistake();
    const inner = not();
    depth--;
    return { type: "not", inner };
  };

  const atom = (): Node => {
    const token = peek();
    if (!token) mistake();
    switch (token.t) {
      case "(": {
        enter();
        at++;
        if (peek()?.t === ")") mistake();
        const inner = or();
        if (peek()?.t !== ")") mistake();
        at++;
        depth--;
        return inner;
      }
      case "quoted":
        if (startsCheck(peek(1)) || token.text === "") mistake();
        count();
        at++;
        return { type: "text", text: token.text };
      case "backticked":
        if (!startsCheck(peek(1))) mistake();
        at++;
        return test({ type: "name", name: token.name });
      case "bare": {
        if (isKeyword(token.word, "AND", "OR", ...CHECKS)) mistake();
        if (startsCheck(peek(1))) {
          at++;
          return test(fieldRef(token.word));
        }
        if (keyword(peek(1), "NOT") && startsCheck(peek(2))) mistake();
        count();
        at++;
        return { type: "text", text: token.word };
      }
      default:
        mistake();
    }
  };

  const test = (field: FieldRef): Node => {
    count();
    const token = list[at++]!;
    const time = field.type === "ts";
    let check: Check;
    if (token.t === "op") {
      check = { type: "compare", op: token.op, value: value(time) };
    } else if (token.t === "=~" || token.t === "!~") {
      if (time) mistake();
      const next = peek();
      if (next?.t !== "quoted") mistake();
      at++;
      check = { type: "matches", pattern: next.text, negated: token.t === "!~" };
    } else if (token.t === "bare" && isKeyword(token.word, "EXISTS")) {
      check = { type: "exists" };
    } else if (token.t === "bare" && isKeyword(token.word, "IN")) {
      check = { type: "in", values: list_(time) };
    } else if (token.t === "bare") {
      if (time) mistake();
      const next = peek();
      if (next?.t !== "quoted" || next.text === "") mistake();
      at++;
      check = { type: "contains", text: next.text, anyCase: isKeyword(token.word, "ICONTAINS") };
    } else {
      mistake();
    }
    return { type: "test", field, check };
  };

  const list_ = (time: boolean): Value[] => {
    if (peek()?.t !== "(") mistake();
    at++;
    if (peek()?.t === ")") mistake();
    const values: Value[] = [];
    for (;;) {
      count();
      values.push(value(time));
      const next = peek();
      if (next?.t === ",") {
        at++;
        if (!peek() || peek()!.t === ")") mistake();
      } else if (next?.t === ")") {
        at++;
        return values;
      } else {
        mistake();
      }
    }
  };

  const value = (time: boolean): Value => {
    const token = peek();
    let found: Value;
    if (token?.t === "quoted") {
      found = time ? timeValue(token.text) : { type: "text", text: token.text };
    } else if (token?.t === "bare" && !isKeyword(token.word, ...KEYWORDS)) {
      found = time ? timeValue(token.word) : bareValue(token.word);
    } else {
      mistake();
    }
    at++;
    return found;
  };

  const tree = or();
  if (at < list.length) mistake();
  return tree;
}

/** A bare field name: `@ts`, one name, or a dotted path. */
function fieldRef(word: string): FieldRef {
  if (word === "@ts") return { type: "ts" };
  const parts = word.split(".");
  for (const part of parts) {
    if (part === "" || !/^[\p{Alphabetic}\p{Nd}\p{Nl}\p{No}_\-@$]+$/u.test(part)) mistake();
  }
  return parts.length === 1 ? { type: "name", name: parts[0]! } : { type: "path", parts };
}

function timeValue(text: string): Value {
  const ms = parseTimestamp(utf8(text));
  if (ms === null) mistake();
  return { type: "time", ms };
}

const UNITS: Record<string, number> = { "": 1, ms: 1, s: 1000, m: 60000, h: 3600000 };

function bareValue(word: string): Value {
  const lower = lowerAscii(word);
  if (lower === "true" || lower === "false") return { type: "bool", b: lower === "true" };
  const m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(word);
  if (!m) mistake();
  const scale = UNITS[word.slice(m[0].length)];
  if (scale === undefined) mistake();
  const n = Number(m[0]) * scale;
  if (!Number.isFinite(n)) mistake();
  return { type: "number", n: n === 0 ? 0 : n };
}
