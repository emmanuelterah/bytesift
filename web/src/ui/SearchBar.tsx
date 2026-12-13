import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { engine, runSearch } from "../engine";
import { STORED_KINDS, type SearchResult } from "../protocol/messages";
import { severalFiles } from "./files";
import { bytes, count } from "./format";
import { SearchIcon } from "./icons";
import { page, showPage } from "./pages";
import { searchText, setSearchText } from "./searchText";
import { asWritten, fieldBeingTyped, pieces, type Tone } from "./searchTokens";

/** How each kind of piece is coloured in the field. */
const TONES: Record<Tone, string> = {
  field: "text-[var(--tok-field)]",
  keyword: "text-ink-3 font-medium",
  operator: "text-ink-3",
  value: "text-ink",
  word: "text-ink",
  plain: "text-ink-2",
};

/** At most this many field names are suggested at once. */
const MAX_SUGGESTIONS = 6;

/**
 * The search field. Enter runs the search and Escape clears it. The text is
 * coloured as it's typed: field names, keywords, values. The input's own text
 * is transparent, and a copy lies exactly under it in colour, moved with the
 * input when it scrolls sideways. A mistake is underlined the same way, until
 * the text is edited. Where a field name could go, matching names from the
 * file are suggested: the arrow keys choose, Tab completes, Escape closes.
 */
export default function SearchBar() {
  let input!: HTMLInputElement;
  let layers!: HTMLDivElement;
  const [text, setText] = [searchText, setSearchText];
  const [caret, setCaret] = createSignal(0);
  const [chosen, setChosen] = createSignal(0);
  const [dismissed, setDismissed] = createSignal(false);
  const [charWidth, setCharWidth] = createSignal(7.5);
  /** The search Escape last cleared, offered back until something else is typed or run. */
  const [cleared, setCleared] = createSignal<string | null>(null);

  const coloured = createMemo(() => pieces(text()));

  /** Names a field could be, with how they're stored and how often they appear. */
  const fieldNames = createMemo(() => {
    const info = engine.info();
    if (!info) return [];
    const sampled = Math.max(1, info.sampled);
    const names = info.candidates.map((c) => ({
      name: c.name,
      about:
        c.kind === 255
          ? `in ${Math.round((100 * c.present) / sampled)}% of records`
          : `${STORED_KINDS[c.kind]}, in ${Math.round((100 * c.present) / sampled)}%`,
    }));
    return [{ name: "@ts", about: "the timestamp, whatever it's called" }, ...names];
  });

  /** The word being typed where a field name could go, and the names that fit it. */
  const suggesting = createMemo(() => {
    if (dismissed()) return null;
    const at = fieldBeingTyped(text(), caret());
    if (!at) return null;
    const typed = at.typed.toLowerCase();
    const all = fieldNames();
    const starts = all.filter((f) => f.name.toLowerCase().startsWith(typed));
    const within = all.filter(
      (f) => !f.name.toLowerCase().startsWith(typed) && f.name.toLowerCase().includes(typed),
    );
    const list = [...starts, ...within]
      .filter((f) => f.name !== at.typed)
      .slice(0, MAX_SUGGESTIONS);
    return list.length ? { start: at.start, list } : null;
  });

  /** Puts the chosen name in place of the word being typed. */
  const complete = (name: string) => {
    const s = suggesting();
    if (!s) return;
    const now = text();
    const written = `${asWritten(name)} `;
    const next = now.slice(0, s.start) + written + now.slice(caret()).replace(/^\s+/, "");
    setText(next);
    const at = s.start + written.length;
    input.value = next;
    input.setSelectionRange(at, at);
    setCaret(at);
    setChosen(0);
  };

  /** Follows the caret, and keeps the coloured copy under the input's text. */
  const track = () => {
    setCaret(input.selectionStart ?? text().length);
    layers.style.transform = `translateX(${-input.scrollLeft}px)`;
  };

  /** The mistake, while the text is still what was searched. */
  const mistake = createMemo(() => {
    const state = engine.search();
    return state.status === "mistake" && state.text === text() ? state : null;
  });

  const onKey = (event: KeyboardEvent) => {
    const s = suggesting();
    if (s && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      const step = event.key === "ArrowDown" ? 1 : -1;
      setChosen((c) => (c + step + s.list.length) % s.list.length);
      event.preventDefault();
    } else if (s && event.key === "Tab" && !event.shiftKey) {
      complete(s.list[Math.min(chosen(), s.list.length - 1)]!.name);
      event.preventDefault();
    } else if (s && event.key === "Escape") {
      setDismissed(true);
      event.preventDefault();
    } else if (event.key === "Enter") {
      setCleared(null);
      runSearch(text());
      event.preventDefault();
    } else if (event.key === "Escape") {
      if (text().trim()) setCleared(text());
      setText("");
      runSearch("");
      event.preventDefault();
    }
  };

  /** Puts back the search Escape cleared, and runs it again. */
  const restore = () => {
    const was = cleared();
    if (was === null) return;
    setCleared(null);
    setText(was);
    runSearch(was);
    input.focus();
    input.setSelectionRange(was.length, was.length);
  };

  // "/" searches from anywhere, unless the person is already typing somewhere.
  const onSlash = (event: KeyboardEvent) => {
    if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, textarea, select, [contenteditable]")) return;
    event.preventDefault();
    // The File page has no search field; searching starts on Lines.
    if (page() === "file") {
      showPage("lines");
      requestAnimationFrame(() => input.focus());
    } else input.focus();
  };
  document.addEventListener("keydown", onSlash);
  onCleanup(() => document.removeEventListener("keydown", onSlash));

  return (
    <div class="flex flex-col gap-1.5">
      <div
        class="flex h-10 items-center gap-3 rounded-full border bg-layer pr-1 pl-4
          transition-[border-color,box-shadow] duration-[var(--dur-small)]
          focus-within:border-accent focus-within:shadow-[0_0_0_3px_var(--accent-wash)]"
        classList={{
          "border-error": mistake() !== null,
          "border-hairline hover:border-hairline-strong": mistake() === null,
        }}
      >
        <SearchIcon class="text-ink-3" />
        <div class="relative min-w-0 flex-1">
          <div class="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
            <div
              ref={layers}
              class="relative h-8 font-mono text-log leading-8 whitespace-pre"
            >
              <span>
                <For each={coloured()}>
                  {(piece, k) => (
                    <>
                      {text().slice(k() === 0 ? 0 : coloured()[k() - 1]!.end, piece.start)}
                      <span class={TONES[piece.tone]}>{text().slice(piece.start, piece.end)}</span>
                    </>
                  )}
                </For>
              </span>
              <span
                ref={(el) => {
                  // The log font's character width, for placing the suggestions.
                  requestAnimationFrame(() => setCharWidth(el.getBoundingClientRect().width / 10));
                }}
                class="invisible absolute"
              >
                0000000000
              </span>
              <Show when={mistake()}>
                {(m) => (
                  <div class="absolute inset-0 text-transparent">
                    <span>{m().text.slice(0, m().start)}</span>
                    <span class="underline decoration-error decoration-wavy underline-offset-4">
                      {m().text.slice(m().start, m().end) || " "}
                    </span>
                  </div>
                )}
              </Show>
            </div>
          </div>
          <input
            ref={input}
            class="relative h-8 w-full bg-transparent font-mono text-log text-transparent
              caret-[var(--ink)] outline-none selection:bg-accent-wash placeholder:font-sans
              placeholder:text-ink-3 focus-visible:outline-none"
            value={text()}
            onInput={(e) => {
              setText(e.currentTarget.value);
              setCleared(null);
              setDismissed(false);
              setChosen(0);
              track();
            }}
            onKeyUp={track}
            onClick={track}
            onScroll={track}
            onSelect={track}
            onBlur={() => setDismissed(true)}
            onFocus={() => setDismissed(false)}
            onKeyDown={onKey}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={suggesting() !== null}
            aria-controls="field-suggestions"
            aria-activedescendant={
              suggesting() ? `field-suggestion-${chosen()}` : undefined
            }
            placeholder='Search, such as status >= 500 AND "timeout"'
            spellcheck={false}
            autocomplete="off"
            aria-label="Search"
            aria-invalid={mistake() !== null}
            aria-describedby="search-status"
          />
          <Show when={suggesting()}>
            {(s) => (
              <ul
                id="field-suggestions"
                class="glass arrive absolute top-full z-30 mt-2.5 w-80 rounded-panel p-1"
                role="listbox"
                aria-label="Field names"
                style={{ left: `${Math.max(0, s().start * charWidth() - 12)}px` }}
              >
                <For each={s().list}>
                  {(f, k) => (
                    <li
                      class="flex h-8 cursor-default items-center justify-between gap-4
                        rounded-inner px-3"
                      classList={{
                        "bg-accent-soft shadow-[inset_0_0_0_1px_var(--accent)]": k() === chosen(),
                      }}
                      id={`field-suggestion-${k()}`}
                      role="option"
                      aria-selected={k() === chosen()}
                      // Before the input loses focus, so the click still completes.
                      onPointerDown={(e) => {
                        e.preventDefault();
                        complete(f.name);
                      }}
                    >
                      <span class="truncate font-mono text-log text-ink">{f.name}</span>
                      <span class="shrink-0 text-meta text-ink-3">{f.about}</span>
                    </li>
                  )}
                </For>
                <li class="px-3 pt-1.5 pb-1 text-caption text-ink-3" role="presentation">
                  Tab to complete, arrows to choose, Escape to close
                </li>
              </ul>
            )}
          </Show>
        </div>
        <Summary />
        <button
          class="press h-8 shrink-0 rounded-full bg-raised px-4 text-body font-medium
            text-ink hover:bg-hairline"
          onClick={() => {
            setCleared(null);
            runSearch(text());
          }}
        >
          Search
        </button>
      </div>
      <div id="search-status" class="min-h-4 px-4 text-meta" role="status">
        <SearchStatus cleared={cleared() !== null} onRestore={restore} />
      </div>
    </div>
  );
}

/** The result in a few words, inside the field: matches and time, or progress. */
function Summary() {
  return (
    <span class="hidden shrink-0 text-body text-ink-2 sm:inline" aria-hidden="true">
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

/**
 * One line under the field: how a search is going, what it cost, or what's
 * wrong. Just after Escape clears a search, it offers that search back.
 */
function SearchStatus(props: { cleared: boolean; onRestore: () => void }) {
  return (
    <>
      {(() => {
        const s = engine.search();
        switch (s.status) {
          case "none":
            if (props.cleared) {
              return (
                <span class="text-ink-2">
                  Search cleared.{" "}
                  <button
                    class="rounded-sm font-medium text-accent underline-offset-2
                      hover:underline"
                    onClick={() => props.onRestore()}
                  >
                    Restore search
                  </button>
                </span>
              );
            }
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
          fallback={`Answered entirely from memory, without reading ${theFiles()}.`}
        >
          {count(r().certain)} settled from memory; {count(r().checked)} records read from{" "}
          {theFiles()} and checked ({bytes(r().bytesRead)}).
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

/** "the file", or with several open, "the files". */
function theFiles(): string {
  return severalFiles() ? "the files" : "the file";
}
