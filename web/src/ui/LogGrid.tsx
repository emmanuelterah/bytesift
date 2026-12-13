import {
  createEffect,
  createMemo,
  createRenderEffect,
  createSignal,
  For,
  Index,
  on,
  onCleanup,
  onMount,
  Show,
  untrack,
} from "solid-js";
import { engine, fetchRows, keptFields } from "../engine";
import type { Candidate, RowView } from "../protocol/messages";
import FieldPicker from "./FieldPicker";
import { count, oneLine } from "./format";
import { levelClass, levelWord } from "./levels";
import CountsPanel from "./CountsPanel";
import { fileColour, fileName, severalFiles } from "./files";
import { closeCounts, counted, showCounts } from "./counting";
import { asWritten } from "./searchTokens";
import RecordDetail from "./RecordDetail";
import { registerScrollControl } from "./scrollControl";

/**
 * Must match `h-[24px]` and `leading-[24px]`. Fixed sizes are CSS classes:
 * Solid writes constant styles as a style="" attribute, which the production
 * security policy blocks.
 */
const ROW_HEIGHT = 24;
const PAGE_SIZE = 200;
/** The pages furthest from the view are dropped first. */
const MAX_CACHED_PAGES = 50;

/** Pages fetched for one opened file. */
interface PageCache {
  /** See `engine.generation`. */
  generation: number;
  /**
   * Which rows and fields the pages carry: the search shown (`all` for the
   * whole file) and the set of kept fields (`ready:<run>`, or `pending` while
   * they are read). Pages fetched under another key hold other rows, blanks,
   * or another set's values, so they are dropped when the key changes.
   */
  fieldsKey: string;
  pages: Map<number, RowView[]>;
}

/**
 * The scrolling list of records.
 *
 * Browsers cap element height at roughly 17 to 33 million pixels, and 20 million
 * rows would need 440 million. So the position is a row number, a small pool of
 * row elements is reused, and the scrollbar is drawn here.
 */
export default function LogGrid() {
  let viewport!: HTMLDivElement;
  let track!: HTMLDivElement;
  const [height, setHeight] = createSignal(600);
  const [topRow, setTopRow] = createSignal(0);
  const [cache, setCache] = createSignal<PageCache>({
    generation: -1,
    fieldsKey: "pending",
    pages: new Map(),
  });
  const searchKey = createMemo(() => engine.shown()?.run ?? "all");
  const fieldsKey = createMemo(() => {
    const state = engine.fields();
    return `${searchKey()}|${state.status === "ready" ? `ready:${state.run}` : "pending"}`;
  });
  /** Where the level is among a row's kept fields, or -1. */
  const levelAt = createMemo(() => keptFields().findIndex((f) => f.kind === 1));
  /** The selected row, shown in full below when `detailOpen`. */
  const [selected, setSelected] = createSignal<number | null>(null);
  const [detailOpen, setDetailOpen] = createSignal(false);
  // Replaced on every open, so a fetch for an older file can never clear an
  // entry belonging to a newer one.
  let inFlight = new Set<number>();
  const [loadError, setLoadError] = createSignal<string | null>(null);

  /** Positions in the view: the file's rows, or the shown search's matches. */
  const totalRows = () => engine.shown()?.matches ?? engine.info()?.rows ?? 0;
  const visibleRows = createMemo(() => Math.max(1, Math.floor(height() / ROW_HEIGHT)));
  const lastTopRow = () => Math.max(0, totalRows() - visibleRows());
  const clamp = (row: number) => Math.min(Math.max(0, row), lastTopRow());
  const firstShown = () => Math.floor(topRow());

  createEffect(
    on(engine.generation, (generation) => {
      setCache({ generation, fieldsKey: fieldsKey(), pages: new Map() });
      inFlight = new Set();
      setLoadError(null);
      setTopRow(0);
      setSelected(null);
      setDetailOpen(false);
    }),
  );

  // Fetch again when the kept fields change, keeping the scroll position.
  createEffect(
    on(fieldsKey, (key) => {
      setCache((latest) => ({ generation: latest.generation, fieldsKey: key, pages: new Map() }));
      inFlight = new Set();
    }),
  );

  // A new set of rows starts at the top, with nothing selected. The rows settle
  // in as the timeline's bars do: one beat, on the one element holding them.
  createEffect(
    on(
      searchKey,
      () => {
        setTopRow(0);
        setSelected(null);
        setDetailOpen(false);
        setLoadError(null);
        settle(viewport);
      },
      { defer: true },
    ),
  );

  // Plus one page either side of the view.
  createEffect(() => {
    if (totalRows() === 0) return;
    const { generation, fieldsKey: key, pages } = cache();
    const fetching = inFlight;
    const search = engine.shown()?.run;
    const firstPage = Math.floor(firstShown() / PAGE_SIZE);
    const lastPage = Math.floor((firstShown() + visibleRows()) / PAGE_SIZE);
    for (let page = firstPage - 1; page <= lastPage + 1; page++) {
      const exists = page >= 0 && page * PAGE_SIZE < totalRows();
      if (!exists || pages.has(page) || fetching.has(page)) continue;
      fetching.add(page);
      fetchRows(page * PAGE_SIZE, PAGE_SIZE, search)
        .then((rows) =>
          // Into the latest cache: other pages may have arrived meanwhile.
          setCache((latest) => {
            // An older file, or another set of kept fields.
            if (latest.generation !== generation || latest.fieldsKey !== key) return latest;
            const merged = new Map(latest.pages).set(page, rows);
            dropFarPages(merged, Math.floor(firstShown() / PAGE_SIZE));
            return { generation, fieldsKey: key, pages: merged };
          }),
        )
        .catch((err: unknown) => {
          if (cache().generation !== generation) return;
          setLoadError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => fetching.delete(page));
    }
  });

  const shownRows = createMemo(() => {
    const { pages } = cache();
    const rows: { row: number; view?: RowView }[] = [];
    const end = Math.min(totalRows(), firstShown() + visibleRows() + 1);
    for (let row = firstShown(); row < end; row++) {
      rows.push({ row, view: pages.get(Math.floor(row / PAGE_SIZE))?.[row % PAGE_SIZE] });
    }
    return rows;
  });

  onMount(() => {
    const observer = new ResizeObserver(() => setHeight(viewport.clientHeight));
    observer.observe(viewport);
    onCleanup(() => observer.disconnect());
    registerScrollControl({
      scrollTo: (row) => setTopRow(clamp(row)),
      topRow,
      totalRows,
      visibleRows,
      waiting: () => shownRows().filter((item) => !item.view).length,
    });
    onCleanup(() => registerScrollControl(null));
  });

  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    const pixels =
      event.deltaMode === 1
        ? event.deltaY * ROW_HEIGHT
        : event.deltaMode === 2
          ? event.deltaY * height()
          : event.deltaY;
    setTopRow((row) => clamp(row + pixels / ROW_HEIGHT));
  };

  /** The cached view of `row`, if its page has arrived. */
  const viewOf = (row: number) =>
    cache().pages.get(Math.floor(row / PAGE_SIZE))?.[row % PAGE_SIZE];

  /** Selects `row`, scrolling just enough to keep it in view. */
  const select = (row: number) => {
    const next = Math.min(Math.max(0, row), totalRows() - 1);
    setSelected(next);
    if (next < firstShown()) setTopRow(clamp(next));
    else if (next >= firstShown() + visibleRows()) setTopRow(clamp(next - visibleRows() + 1));
  };

  /**
   * Arrows, j/k, Page Up/Down, Space, Home, End scroll. With a row selected,
   * the arrows and j/k move the selection instead. Enter shows the selected
   * row in full, in place of any counts; Escape closes the counts or the row,
   * then clears the selection. "/" is handled
   * by the search field, from anywhere.
   */
  const onKey = (event: KeyboardEvent) => {
    const chosen = selected();
    const move: Record<string, number> = { ArrowDown: 1, j: 1, ArrowUp: -1, k: -1 };
    if (event.key === "Enter") {
      if (chosen === null) select(firstShown());
      if (counted() !== null) {
        closeCounts();
        setDetailOpen(true);
      } else {
        setDetailOpen((open) => !open || chosen === null);
      }
      event.preventDefault();
      return;
    }
    if (event.key === "Escape") {
      if (counted() !== null) closeCounts();
      else if (detailOpen()) setDetailOpen(false);
      else setSelected(null);
      event.preventDefault();
      return;
    }
    if (chosen !== null && move[event.key] !== undefined) {
      select(chosen + move[event.key]!);
      event.preventDefault();
      return;
    }
    const steps: Record<string, number> = {
      ArrowDown: 1,
      j: 1,
      ArrowUp: -1,
      k: -1,
      PageDown: visibleRows(),
      " ": visibleRows(),
      PageUp: -visibleRows(),
    };
    const step = steps[event.key];
    if (event.key === "Home") setTopRow(0);
    else if (event.key === "End") setTopRow(lastTopRow());
    else if (step !== undefined) setTopRow((row) => clamp(Math.floor(row) + step));
    else return;
    event.preventDefault();
  };

  /** Proportional to the share of rows in view, 24 px at least. */
  const thumbHeight = () => {
    // The track is as tall as the view. Reading its size here would make the
    // browser lay out the page on every scroll step, so the view's height is used.
    const trackHeight = height();
    return Math.max(24, totalRows() ? (trackHeight * visibleRows()) / totalRows() : trackHeight);
  };
  const thumbTop = () => {
    const free = height() - thumbHeight();
    return lastTopRow() ? (topRow() / lastTopRow()) * free : 0;
  };
  /** Puts the thumb, held `grabOffset` px below its top, at `clientY`. */
  const dragTo = (clientY: number, grabOffset: number) => {
    const rect = track.getBoundingClientRect();
    const free = rect.height - thumbHeight();
    const fraction = free > 0 ? (clientY - rect.top - grabOffset) / free : 0;
    setTopRow(clamp(Math.round(fraction * lastTopRow())));
  };
  const onThumbDown = (event: PointerEvent) => {
    event.preventDefault();
    const grab = event.clientY - (event.currentTarget as HTMLElement).getBoundingClientRect().top;
    const move = (e: PointerEvent) => dragTo(e.clientY, grab);
    const release = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", release);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", release);
  };
  /** Centres the thumb where the track was clicked. */
  const onTrackDown = (event: PointerEvent) => {
    if (event.target === track) dragTo(event.clientY, thumbHeight() / 2);
  };

  // Text columns are sized to what they hold, once per set of kept fields: from
  // the first page to arrive, so the columns don't shift while scrolling.
  const [fitted, setFitted] = createSignal<{ key: string; widths: (string | null)[] }>({
    key: "",
    widths: [],
  });
  createEffect(() => {
    const state = engine.fields();
    if (state.status !== "ready") return;
    const key = `${engine.generation()}:${state.run}`;
    if (untrack(fitted).key === key) return;
    // Pages fetched before these fields were ready hold blanks.
    const { generation, fieldsKey: pagesKey, pages } = cache();
    if (generation !== engine.generation() || !pagesKey.endsWith(`|ready:${state.run}`)) return;
    const sample = pages.values().next().value;
    if (!sample) return;
    const widths = keptFields().map((field, c) =>
      field.kind === 4 ? textWidth(field.name, sample.map((v) => v.fields[c] ?? null)) : null,
    );
    setFitted({ key, widths });
  });
  const columns = createMemo(() =>
    keptFields().map((field, c) => {
      const column = columnFor(field);
      const width = fitted().widths[c];
      return width ? { ...column, width } : column;
    }),
  );
  const fieldsWords = () => {
    const state = engine.fields();
    if (state.status === "reading") {
      const share = state.bytesTotal ? (100 * state.bytesDone) / state.bytesTotal : 0;
      return `Reading the kept fields, ${Math.min(99, share).toFixed(0)}%`;
    }
    if (state.status === "failed") return `The kept fields couldn't be read: ${state.message}`;
    return "";
  };

  /**
   * The selected row in words, for screen readers: its number, its level, and
   * the start of the record. Spoken when the selection moves, not on scroll.
   */
  const spoken = createMemo(() => {
    const row = selected();
    if (row === null) return "";
    const view = viewOf(row);
    if (!view) return `Row ${count(row + 1)}, loading`;
    const level = levelAt() >= 0 ? levelWord(view.fields[levelAt()]).name : "";
    const record = oneLine(view.text);
    const start = record.length > 200 ? `${record.slice(0, 200)}…` : record;
    const file = view.file === undefined ? "" : `, ${fileName(view.file)}`;
    return `Row ${count(view.row + 1)}${file}${level ? `, ${level}` : ""}: ${start}`;
  });

  return (
    <section
      class="flex min-h-0 flex-1 flex-col overflow-hidden rounded-panel border border-hairline
        bg-layer"
      aria-label="Log lines"
    >
      <div class="sr-only" aria-live="polite" aria-atomic="true">
        {spoken()}
      </div>
      <div class="flex h-11 shrink-0 items-center gap-4 border-b border-hairline px-4">
        <span class="text-body text-ink-2">
          <Show
            when={engine.shown()}
            fallback={
              <>
                <span class="font-medium text-ink">{count(totalRows())}</span> lines
              </>
            }
          >
            <span class="font-medium text-ink">{count(totalRows())}</span>{" "}
            {totalRows() === 1 ? "match" : "matches"} of {count(engine.info()?.rows ?? 0)} lines
          </Show>
        </span>
        <Show when={fieldsWords()}>
          <span
            class="truncate text-body"
            classList={{
              "text-error": engine.fields().status === "failed",
              "text-ink-3": engine.fields().status !== "failed",
            }}
          >
            {fieldsWords()}
          </span>
        </Show>
        <div class="ml-auto">
          <FieldPicker />
        </div>
      </div>
      <div class="flex min-h-0 flex-1">
        <div class="flex min-w-0 flex-1 flex-col">
          <Show when={loadError()}>
            <div class="border-b border-hairline px-4 py-2 text-body text-error" role="alert">
              Some lines couldn't be loaded: {loadError()}
            </div>
          </Show>
          <div
            class="flex h-8 shrink-0 items-center gap-4 border-b border-hairline pr-6 font-mono
              text-log whitespace-pre"
          >
            {/* Each cell is sized in the log font, exactly as the rows' cells are,
                since `ch` is a width in the element's own font; only the label
                inside is set in the interface font. */}
            <span class="w-[3px] shrink-0 self-stretch" />
            <span class="w-[8ch] shrink-0 pr-1 text-right" aria-hidden="true">
              <Label>Row</Label>
            </span>
            <Show when={severalFiles()}>
              <span class="w-[18ch] shrink-0 truncate" aria-hidden="true">
                <Label>File</Label>
              </span>
            </Show>
            <For each={columns()}>
              {(column) => (
                <span class={`${column.width} shrink-0 truncate`}>
                  <button
                    class="max-w-full truncate rounded-sm font-sans text-meta text-ink-3
                      hover:text-ink hover:underline underline-offset-2"
                    classList={{ "text-ink": counted() === asField(column.name) }}
                    title={`Count the values of ${column.name}`}
                    onClick={() => showCounts(asField(column.name))}
                  >
                    {column.name}
                  </button>
                </span>
              )}
            </For>
            <span
              class="min-w-0 flex-1 truncate font-sans text-meta text-ink-3"
              aria-hidden="true"
            >
              <Show when={engine.info()?.header} fallback="Record">
                {(header) => <span class="font-mono text-meta">{oneLine(header())}</span>}
              </Show>
            </span>
          </div>
          <div class="flex min-h-0 flex-1">
            <div
              ref={viewport}
              class="relative min-w-0 flex-1 overflow-hidden font-mono text-log
                outline-none focus-visible:[box-shadow:inset_0_0_0_2px_var(--accent)]"
              tabindex="0"
              onWheel={onWheel}
              onKeyDown={onKey}
              aria-label={
                engine.shown()
                  ? `Matching log lines, ${count(totalRows())} in total`
                  : `Log lines, ${count(totalRows())} in total`
              }
            >
              <Show when={totalRows() === 0 && engine.shown()}>
                <div
                  class="flex h-full items-center justify-center font-sans text-body
                    text-ink-3"
                >
                  No lines match this search. Press Escape in the search field to clear it.
                </div>
              </Show>
              {/* Index keeps one element per on-screen slot and only updates what's
                  inside, so scrolling never rebuilds rows. */}
              <Index each={shownRows()}>
                {(item, i) => (
                  <div
                    class="absolute right-0 left-0 flex h-[24px] cursor-default items-stretch
                      gap-4 whitespace-pre leading-[24px] [contain:strict]"
                    classList={{
                      // A ring as well as a tint, so the selection holds in both
                      // appearances and doesn't rest on colour alone.
                      "bg-accent-soft shadow-[inset_0_0_0_1px_var(--accent)]":
                        selected() === item().row,
                      "hover:bg-[var(--hover-tint)]": selected() !== item().row,
                    }}
                    // A slot's position never changes. Set directly: a constant style
                    // becomes a style="" attribute, which the security policy blocks.
                    ref={(el) => (el.style.top = `${i * ROW_HEIGHT}px`)}
                    onClick={() => {
                      setSelected(item().row);
                      viewport.focus();
                    }}
                    onDblClick={() => {
                      setSelected(item().row);
                      closeCounts();
                      setDetailOpen(true);
                    }}
                  >
                    <span
                      class={`w-[3px] shrink-0 ${levelClass(
                        levelAt() >= 0 ? item().view?.fields[levelAt()] : undefined,
                      )}`}
                    />
                    <span class="w-[8ch] shrink-0 select-none pr-1 text-right text-ink-3">
                      {item().view ? count(item().view!.row + 1) : ""}
                    </span>
                    <Show when={severalFiles()}>
                      <FileCell file={item().view?.file} />
                    </Show>
                    <Cells columns={columns()} fields={item().view?.fields} />
                    <span
                      class="min-w-0 flex-1 truncate pr-4"
                      classList={{
                        "text-ink-2": columns().length > 0 && !!item().view,
                        "text-ink": columns().length === 0 && !!item().view,
                        "text-ink-3": !item().view,
                      }}
                    >
                      {item().view ? oneLine(item().view!.text) : "…"}
                    </span>
                  </div>
                )}
              </Index>
            </div>
            <div
              ref={track}
              class="group relative w-3 shrink-0"
              onPointerDown={onTrackDown}
            >
              <div
                class="absolute right-[3px] left-[3px] cursor-grab rounded-full
                  bg-[var(--thumb)] group-hover:bg-[var(--thumb-hover)]"
                classList={{ invisible: lastTopRow() === 0 }}
                style={{ top: `${thumbTop()}px`, height: `${thumbHeight()}px` }}
                onPointerDown={onThumbDown}
              />
            </div>
          </div>
        </div>
        <Show when={counted() !== null}>
          <CountsPanel />
        </Show>
        <Show when={counted() === null && detailOpen() && selected() !== null}>
          <RecordDetail
            row={viewOf(selected()!)?.row ?? selected()!}
            view={viewOf(selected()!)}
            onClose={() => {
              setDetailOpen(false);
              viewport.focus();
            }}
          />
        </Show>
      </div>
    </section>
  );
}

/**
 * The file a line came from, with several files open: its colour, then its
 * name, so the colour is never the only way to tell.
 */
function FileCell(props: { file: number | undefined }) {
  return (
    <span class="flex w-[18ch] shrink-0 items-center gap-2 font-sans text-meta text-ink-2">
      <Show when={props.file !== undefined}>
        <span class={`size-2 shrink-0 rounded-full ${fileColour(props.file!)}`} />
        <span class="truncate">{fileName(props.file)}</span>
      </Show>
    </span>
  );
}

/** A kept field's name as a search writes it. */
const asField = (name: string) => asWritten(name);

/** A column's name in the header row. */
function Label(props: { children: string }) {
  return <span class="font-sans text-meta text-ink-3">{props.children}</span>;
}

/**
 * A row's kept-field cells. One effect writes every cell, and only what
 * changed: scrolling replaces every row's values each frame, and an effect per
 * cell cost a third more time per frame.
 */
function Cells(props: { columns: Column[]; fields: (string | null)[] | undefined }) {
  // Each cell keeps one text node, and what was last written to it, so an
  // unchanged cell costs a comparison and a changed one a single write.
  const cells: { span: HTMLSpanElement; text: Text; shown: string; cls: string }[] = [];
  /** Writes cell `c` from `fields`, if its span exists and something changed. */
  const write = (c: number, column: Column, fields: (string | null)[] | undefined) => {
    const cell = cells[c];
    if (!cell) return;
    const value = fields?.[c] ?? null;
    const shown = fields ? column.show(value) : "";
    const cls = `${column.width} shrink-0 truncate ${column.tone(value)}`;
    if (cell.shown !== shown) {
      cell.text.data = shown;
      cell.shown = shown;
    }
    if (cell.cls !== cls) {
      cell.span.className = cls;
      cell.cls = cls;
    }
  };
  createRenderEffect(() => {
    const fields = props.fields;
    props.columns.forEach((column, c) => write(c, column, fields));
  });
  // A row slot made while its values are already here (the view grew, say, on
  // coming back from another page) gets its spans after the effect above has
  // run, so each span is written once as it arrives.
  const keep = (span: HTMLSpanElement, c: number) => {
    const text = document.createTextNode("");
    span.append(text);
    cells[c] = { span, text, shown: "", cls: "" };
    untrack(() => {
      const column = props.columns[c];
      if (column) write(c, column, props.fields);
    });
  };
  return (
    <Index each={props.columns}>{(_, c) => <span ref={(el) => keep(el, c)} />}</Index>
  );
}

/** How a kept field shows as a column: its width, its text, and its tone. */
interface Column {
  name: string;
  /** Tailwind classes, sized in characters of the log font. */
  width: string;
  show: (value: string | null) => string;
  tone: (value: string | null) => string;
}

/** A column for a kept field, by how the field is stored. */
function columnFor(field: Candidate): Column {
  const quiet = (value: string | null) => (value === null ? "text-ink-3" : "text-ink");
  const dash = (value: string | null) => value ?? "–";
  switch (field.kind) {
    case 0:
      return {
        name: field.name,
        width: "w-[12ch]",
        show: (v) => (v === null ? "–" : timeOfDay(v)),
        tone: () => "text-ink-2",
      };
    case 1:
      return {
        name: field.name,
        width: "w-[5ch]",
        show: (v) => levelWord(v).name || "–",
        tone: (v) => levelWord(v).text || "text-ink-3",
      };
    // Number columns widen for a long name, such as latency_ms, so the header can be read.
    case 2:
      return {
        name: field.name,
        width: `${numberWidth(field.name, 6)} text-right`,
        show: dash,
        tone: quiet,
      };
    case 3:
      return {
        name: field.name,
        width: `${numberWidth(field.name, 8)} text-right`,
        show: dash,
        tone: quiet,
      };
    default:
      return { name: field.name, width: "w-[16ch]", show: dash, tone: quiet };
  }
}

/** A number column's width: wide enough for its values, and for a name up to 12 characters. */
function numberWidth(name: string, values: 6 | 8): string {
  if (name.length > 10) return "w-[12ch]";
  if (name.length > values) return "w-[10ch]";
  return values === 6 ? "w-[6ch]" : "w-[8ch]";
}

/** Widths a text column can take, two characters apart, written out so the build keeps them. */
const TEXT_WIDTHS = [
  "w-[6ch]", "w-[8ch]", "w-[10ch]", "w-[12ch]", "w-[14ch]", "w-[16ch]",
  "w-[18ch]", "w-[20ch]", "w-[22ch]", "w-[24ch]", "w-[26ch]", "w-[28ch]",
];

/**
 * A text column's width: room for nine in ten of `values` in full, and for
 * its name, between 6 and 28 characters. A few long values are cut short
 * rather than widening the column for everyone.
 */
function textWidth(name: string, values: (string | null)[]): string {
  const lengths = values.map((v) => (v === null ? 1 : v.length)).sort((a, b) => a - b);
  const typical = lengths.length ? lengths[Math.floor(lengths.length * 0.9)]! : 16;
  const chars = Math.min(28, Math.max(6, typical + 1, name.length));
  return TEXT_WIDTHS[Math.ceil((chars - 6) / 2)]!;
}

/**
 * The time of day in a kept timestamp, `HH:MM:SS.mmm` in UTC, or the value as
 * written when it isn't one bytesift can place.
 */
function timeOfDay(value: string): string {
  const digits = /^(\d{9,19})(?:\.\d+)?$/.exec(value.trim());
  if (digits) {
    const n = Number(value);
    const length = digits[1]!.length;
    const ms = length <= 11 ? n * 1000 : length <= 14 ? n : length <= 17 ? n / 1e3 : n / 1e6;
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) return date.toISOString().slice(11, 23);
  }
  const clock = /(\d{2}:\d{2}:\d{2})(?:[.,](\d{1,3}))?/.exec(value);
  if (clock) return `${clock[1]}.${(clock[2] ?? "000").padEnd(3, "0")}`;
  return value;
}

/** Settles new rows in: a short rise and fade on their container, unless motion is reduced. */
function settle(element: HTMLElement | undefined): void {
  if (!element || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const easing = getComputedStyle(document.documentElement).getPropertyValue("--ease-spring");
  element.animate(
    [
      { opacity: 0.35, transform: "translateY(4px)" },
      { opacity: 1, transform: "none" },
    ],
    { duration: 300, easing: easing.trim() || "ease-out" },
  );
}

/** Drops the pages furthest from `nearPage`, in place, down to MAX_CACHED_PAGES. */
function dropFarPages(pages: Map<number, RowView[]>, nearPage: number): void {
  if (pages.size <= MAX_CACHED_PAGES) return;
  const byDistance = [...pages.keys()].sort(
    (a, b) => Math.abs(b - nearPage) - Math.abs(a - nearPage),
  );
  for (const page of byDistance.slice(0, pages.size - MAX_CACHED_PAGES)) pages.delete(page);
}
