/**
 * Splits search text into coloured pieces, and finds where a field name is
 * being typed. Only for showing: the engine reads the search itself, and this
 * never rejects anything, since half-typed text must still colour sensibly.
 * Words end where the engine's reader ends them (`lex.rs`).
 */

/** What a piece of search text is, for its colour. */
export type Tone = "field" | "keyword" | "operator" | "value" | "word" | "plain";

/** A piece of the text: `[start, end)` in characters, and its tone. */
export interface Piece {
  start: number;
  end: number;
  tone: Tone;
}

/** The words that join or turn conditions, compared by ASCII case only. */
const JOINERS = new Set(["AND", "OR", "NOT"]);
/** The words that follow a field name. */
const CHECKS = new Set(["CONTAINS", "ICONTAINS", "IN", "EXISTS"]);
const OPERATORS = ["==", "!=", ">=", "<=", "=~", "!~", ">", "<", "=", "!"];

/** Characters that end a bare word, as in the engine's reader. */
const endsWord = (c: string) => /[\s()"`,=!<>]/.test(c) || c < " ";

interface Raw {
  start: number;
  end: number;
  kind: "open" | "close" | "comma" | "operator" | "string" | "backticked" | "bare";
}

/** The text's tokens, tolerating anything unfinished. */
function lex(text: string): Raw[] {
  const out: Raw[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const start = i;
    if (c === "(" || c === ")" || c === ",") {
      out.push({ start, end: ++i, kind: c === "(" ? "open" : c === ")" ? "close" : "comma" });
    } else if (c === '"') {
      i++;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      i = Math.min(text.length, i + 1);
      out.push({ start, end: i, kind: "string" });
    } else if (c === "`") {
      const close = text.indexOf("`", i + 1);
      i = close < 0 ? text.length : close + 1;
      out.push({ start, end: i, kind: "backticked" });
    } else {
      const op = OPERATORS.find((o) => text.startsWith(o, i));
      if (op) {
        i += op.length;
        out.push({ start, end: i, kind: "operator" });
      } else {
        i++;
        while (i < text.length && !endsWord(text[i]!)) i++;
        out.push({ start, end: i, kind: "bare" });
      }
    }
  }
  return out;
}

const upper = (s: string) => s.replace(/[a-z]/g, (c) => c.toUpperCase());

/** The text's pieces with their tones. Spaces between pieces are left out. */
export function pieces(text: string): Piece[] {
  const raw = lex(text);
  const word = (t: Raw | undefined) =>
    t?.kind === "bare" ? upper(text.slice(t.start, t.end)) : "";
  let inList = false;
  return raw.map((t, k) => {
    const next = raw[k + 1];
    const prev = raw[k - 1];
    const piece = (tone: Tone): Piece => ({ start: t.start, end: t.end, tone });
    if (t.kind === "open") {
      inList = word(prev) === "IN";
      return piece("plain");
    }
    if (t.kind === "close") {
      inList = false;
      return piece("plain");
    }
    if (t.kind === "comma") return piece("plain");
    if (t.kind === "operator") return piece("operator");
    const followsCheck = next?.kind === "operator" || CHECKS.has(word(next));
    if (t.kind === "backticked") return piece(followsCheck ? "field" : "word");
    if (t.kind === "string") {
      const isValue = prev?.kind === "operator" || CHECKS.has(word(prev)) || inList;
      return piece(isValue ? "value" : "word");
    }
    const w = word(t);
    if (JOINERS.has(w) || CHECKS.has(w)) return piece("keyword");
    if (followsCheck) return piece("field");
    if (prev?.kind === "operator" || inList || CHECKS.has(word(prev))) return piece("value");
    return piece("word");
  });
}

/**
 * The word being typed at `caret`, when it's where a field name could go: at
 * the start, or after AND, OR, NOT or an opening bracket, and not a keyword.
 * Returns its start and the letters typed so far.
 */
export function fieldBeingTyped(
  text: string,
  caret: number,
): { start: number; typed: string } | null {
  const raw = lex(text.slice(0, caret));
  const last = raw[raw.length - 1];
  if (!last || last.kind !== "bare" || last.end !== caret) return null;
  const typed = text.slice(last.start, caret);
  // A word only counts once the caret is at its end, not part-way through.
  if (caret < text.length && !endsWord(text[caret]!)) return null;
  const before = raw[raw.length - 2];
  const placeForField =
    before === undefined ||
    before.kind === "open" ||
    JOINERS.has(upper(text.slice(before.start, before.end)));
  if (!placeForField || JOINERS.has(upper(typed)) || CHECKS.has(upper(typed))) return null;
  return { start: last.start, typed };
}

/** A field name as it must be written: in backticks if it holds a character that ends a word. */
export function asWritten(name: string): string {
  return [...name].some(endsWord) ? `\`${name}\`` : name;
}
