import { createMemo, onCleanup, Show } from "solid-js";
import { engine, runSearch } from "../engine";
import type { SearchResult } from "../protocol/messages";
import { bytes, count } from "./format";
import { registerSearchFocus } from "./searchFocus";
import { searchText, setSearchText } from "./searchText";

/**
 * The search box. Enter runs the search and Escape clears it. A mistake is
 * underlined in the box itself: an invisible copy of the text lies exactly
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

  registerSearchFocus(() => input.focus());
  onCleanup(() => registerSearchFocus(null));

  return (
    <div class="flex flex-col gap-1">
      <div class="flex items-center gap-2">
        <div class="relative min-w-0 flex-1">
          <input
            ref={input}
            class="w-full rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono
              text-[12.5px] text-zinc-200 placeholder:text-zinc-600 focus:border-sky-600
              focus:outline-none"
            classList={{ "border-red-800": mistake() !== null }}
            value={text()}
            onInput={(e) => setText(e.currentTarget.value)}
            onKeyDown={onKey}
            placeholder={'Search, e.g. status >= 500 AND "timeout"   (Enter to search, / to focus)'}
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
                  border border-transparent px-2 py-1 font-mono text-[12.5px] text-transparent"
                aria-hidden="true"
              >
                <span>{m().text.slice(0, m().start)}</span>
                <span class="underline decoration-red-500 decoration-wavy underline-offset-4">
                  {m().text.slice(m().start, m().end) || " "}
                </span>
              </div>
            )}
          </Show>
        </div>
        <button
          class="rounded-md border border-zinc-700 px-3 py-1 text-xs text-zinc-300
            hover:border-sky-600 hover:text-sky-300"
          onClick={() => runSearch(text())}
        >
          Search
        </button>
      </div>
      <div id="search-status" class="min-h-4 text-xs" role="status">
        <SearchStatus />
      </div>
    </div>
  );
}

/** One line on the search: how it's going, what it found, or what's wrong. */
function SearchStatus() {
  return (
    <>
      {(() => {
        const s = engine.search();
        switch (s.status) {
          case "none":
            return <span class="text-zinc-600">Searches every record of the file.</span>;
          case "mistake":
            return <span class="text-red-300">{s.message}</span>;
          case "failed":
            return <span class="text-red-300">The search stopped: {s.message}</span>;
          case "running": {
            const share = s.bytesTotal > 0 ? Math.floor((s.bytesDone / s.bytesTotal) * 100) : 0;
            return <span class="text-sky-300">Searching… {share}%</span>;
          }
          case "done":
            return <Found result={s.result} />;
        }
      })()}
    </>
  );
}

/** What a finished search found, and what it cost. */
function Found(props: { result: SearchResult }) {
  const r = () => props.result;
  return (
    <span class="text-zinc-400">
      <span class="text-zinc-200">{count(r().matches)}</span>{" "}
      {r().matches === 1 ? "match" : "matches"}
      <Show when={!r().reused} fallback=" · the same search as before, shown again">
        {" "}
        in {(r().elapsedMs / 1000).toFixed(2)} s · {count(r().certain)} settled from memory,{" "}
        {count(r().checked)} records checked, {bytes(r().bytesRead)} read
        <Show when={r().narrowed !== undefined}> · only an earlier search's matches</Show>
      </Show>
    </span>
  );
}
