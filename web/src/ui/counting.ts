import { createEffect, createRoot, createSignal, on } from "solid-js";
import { countField, engine, forgetCount, runSearch } from "../engine";
import type { CountedValue } from "../protocol/messages";
import { searchText, setSearchText } from "./searchText";
import { asWritten } from "./searchTokens";

/**
 * The field whose values the counts panel shows, or null when it's closed.
 * While it's open, the field is counted again whenever the matches on
 * screen change, so the counts always describe the rows beside them.
 */
const [counted, setCounted] = createSignal<string | null>(null);

/** The field and search last counted, so the same count isn't asked twice. */
let asked: { field: string; run: number | undefined } | null = null;

/** Opens the counts panel on `field`, a name as written in a search. */
export function showCounts(field: string): void {
  setCounted(field);
  recount(field, true);
}

/** Closes the counts panel, stopping any count still running. */
export function closeCounts(): void {
  setCounted(null);
  asked = null;
  forgetCount();
}

/**
 * Counts `field` among the matches on screen, or every row without a
 * search; unless `again`, only if that isn't what was counted last. Waits
 * while a search runs, since its matches aren't settled yet.
 */
function recount(field: string, again = false): void {
  if (engine.search().status === "running") return;
  const run = engine.shown()?.run;
  if (!again && asked?.field === field && asked.run === run) return;
  asked = { field, run };
  countField(field, run);
}

createRoot(() => {
  // Counted again when a search finishes or is cleared.
  createEffect(
    on([() => engine.shown()?.run, () => engine.search().status], () => {
      const field = counted();
      if (field !== null) recount(field);
    }),
  );
  // Another file's fields are different: the panel closes.
  createEffect(on(engine.generation, () => closeCounts(), { defer: true }));
});

export { counted };

/** Longer values aren't offered as searches, to keep the search readable. */
const MAX_SEARCHED_CHARS = 1000;

/**
 * The condition that finds `value` of `field`, or null if it can't be typed
 * in the search field: empty text, line breaks and other control characters,
 * or a value too long to read.
 */
export function conditionFor(field: string, value: CountedValue): string | null {
  const text = value.text;
  // eslint-disable-next-line no-control-regex
  if (text === "" || text.length > MAX_SEARCHED_CHARS || /[\u0000-\u001f\u007f]/.test(text)) {
    return null;
  }
  // Quoted either way: a quoted number still compares as a number.
  return `${asWritten(field)} == "${text.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

/** The condition for rows without `field`. */
export function missingCondition(field: string): string {
  return `NOT ${asWritten(field)} EXISTS`;
}

/** Adds `condition` to the search field's text with AND, and searches. */
export function narrowSearch(condition: string): void {
  const before = searchText().trim();
  // Brackets keep an OR in the earlier text from swallowing the condition.
  const joined = /\bOR\b/i.test(before) ? `(${before})` : before;
  const next = before ? `${joined} AND ${condition}` : condition;
  setSearchText(next);
  runSearch(next);
}
