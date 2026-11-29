import { createMemo, onCleanup, Show } from "solid-js";
import { engine, runSearch } from "../engine";
import type { SearchResult } from "../protocol/messages";
import { bytes, count } from "./format";
import { SearchIcon } from "./icons";
import { searchText, setSearchText } from "./searchText";

/**
 * The search field. Enter runs the search and Escape clears it. A mistake is
 * underlined in the field itself: an invisible copy of the text lies exactly
 * over the input, and only its mistaken part shows, as a wavy underline. The
 * underline stays until the text is edited.
 */
export default function SearchBar() {
  let input!: HTMLInputElement;
  const [text, setText] = [searchText, setSearchText];

  /** The mistake, while the text is still what was searched. */
  const mistake = createMemo(() => {
    const state = engine.search();
    return state.status === "mistake" && state.text === text() ? state : null;
  });

  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Enter") {
      runSearch(text());
      event.preventDefault();
    } else if (event.key === "Escape") {
      setText("");
      runSearch("");
      event.preventDefault();
    }
  };

  // "/" searches from anywhere, unless the person is already typing somewhere.
  const onSlash = (event: KeyboardEvent) => {
    if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, textarea, select, [contenteditable]")) return;
    event.preventDefault();
    input.focus();
  };
  document.addEventListener("keydown", onSlash);
  onCleanup(() => document.removeEventListener("keydown", onSlash));

  return (
    <div class="flex flex-col gap-1.5">
      <div
        class="flex h-10 items-center gap-3 rounded-full border bg-layer pr-1 pl-4
          transition-colors duration-[var(--dur-small)] focus-within:border-accent"
        classList={{
          "border-error": mistake() !== null,
          "border-hairline hover:border-hairline-strong": mistake() === null,
        }}
      >
        <SearchIcon class="text-ink-3" />
        <div class="relative min-w-0 flex-1">
          <input
            ref={input}
            class="h-8 w-full bg-transparent font-mono text-[12.5px] text-ink outline-none
              placeholder:font-sans placeholder:text-ink-3 focus-visible:outline-none"
            value={text()}
            onInput={(e) => setText(e.currentTarget.value)}
            onKeyDown={onKey}
            placeholder='Search, such as status >= 500 AND "timeout"'
            spellcheck={false}
            autocomplete="off"
            aria-label="Search"
            aria-invalid={mistake() !== null}
            aria-describedby="search-status"
          />
          <Show when={mistake()}>
            {(m) => (
              <div
                class="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre
                  font-mono text-[12.5px] leading-8 text-transparent"
                aria-hidden="true"
              >
                <span>{m().text.slice(0, m().start)}</span>
                <span class="underline decoration-error decoration-wavy underline-offset-4">
                  {m().text.slice(m().start, m().end) || " "}
                </span>
              </div>
            )}
          </Show>
        </div>
        <Summary />
        <button
          class="press h-8 shrink-0 rounded-full bg-raised px-4 text-[12.5px] font-medium
            text-ink hover:bg-hairline"
          onClick={() => runSearch(text())}
        >
          Search
        </button>
      </div>
      <div id="search-status" class="min-h-4 px-4 text-[12px]" role="status">
        <SearchStatus />
      </div>
    </div>
  );
}

/** The result in a few words, inside the field: matches and time, or progress. */
function Summary() {
  return (
    <span class="hidden shrink-0 text-[12.5px] text-ink-2 sm:inline" aria-hidden="true">
      {(() => {
        const s = engine.search();
        if (s.status === "running") {
          const share = s.bytesTotal > 0 ? Math.floor((s.bytesDone / s.bytesTotal) * 100) : 0;
          return `Searching, ${share}%`;
        }
        if (s.status !== "done") return "";
        const r = s.result;
        const noun = r.matches === 1 ? "match" : "matches";
        return (
          <>
            <span class="font-medium text-ink">{count(r.matches)}</span> {noun}
            {r.reused ? "" : ` in ${duration(r.elapsedMs)}`}
          </>
        );
      })()}
    </span>
  );
}

/** One line under the field: how a search is going, what it cost, or what's wrong. */
function SearchStatus() {
  return (
    <>
      {(() => {
        const s = engine.search();
        switch (s.status) {
          case "none":
            return (
              <span class="text-ink-3">
                Searches every record. Press / to search from anywhere, Escape to clear.
              </span>
            );
          case "mistake":
            return <span class="text-error">{s.message}</span>;
          case "failed":
            return <span class="text-error">The search stopped: {s.message}</span>;
          case "running": {
            const share = s.bytesTotal > 0 ? Math.floor((s.bytesDone / s.bytesTotal) * 100) : 0;
            return <span class="text-ink-2">Searching, {share}% read</span>;
          }
          case "done":
            return <Found result={s.result} />;
        }
      })()}
    </>
  );
}

/** What a finished search found, and what it cost to find. */
function Found(props: { result: SearchResult }) {
  const r = () => props.result;
  const noun = () => (r().matches === 1 ? "match" : "matches");
  return (
    <span class="text-ink-3">
      <Show
        when={!r().reused}
        fallback={
        <>
          <span class="sr-only">
            {count(r().matches)} {noun()}.{" "}
          </span>
          The same search as before, shown again.
        </>
      }
      >
        <span class="sr-only">
          {count(r().matches)} {noun()} in {duration(r().elapsedMs)}.{" "}
        </span>
        <Show
          when={r().checked > 0}
          fallback="Answered entirely from memory, without reading the file."
        >
          {count(r().certain)} settled from memory; {count(r().checked)} records read from the
          file and checked ({bytes(r().bytesRead)}).
        </Show>
        <Show when={r().narrowed !== undefined}>
          {" Only the previous search's matches were checked."}
        </Show>
      </Show>
    </span>
  );
}

/** A search's time: `9 ms`, `0.42 s`, `3.1 s`. */
function duration(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}
